import { join } from 'node:path'
import { decode, promptText } from './vendor/openviking/decode.mjs'
import { buildCaptureMessage } from './vendor/openviking/shared/capture-utils.mjs'
import { sendSessionMessages } from './vendor/openviking/shared/batch-send.mjs'
import { commitSession, hasPendingWrites } from './vendor/openviking/shared/pending-queue.mjs'
import { buildRouter } from './routing.mjs'
import { createClientFactory, recallBlock, scopedSearch, readScoped, publishScoped, remember, sessionHistory } from './client.mjs'

const OPS = { search: scopedSearch, read: readScoped, publish: publishScoped, remember, history: sessionHistory }
const CAPTURE_POLICY = { captureToolResults: false, captureAssistantTurns: true, captureMaxLength: 16_000 }

export function createRuntime(config, { ownerOf, resolveCredential, fetchImpl, stateDir, warn = () => {}, allowCapture = () => true, projectText = (_session, text) => text }) {
  const router = buildRouter(config, ownerOf)
  if (router.size && !stateDir) throw new Error('A profile-owned state directory is required')
  const connect = createClientFactory({ resolveCredential, fetchImpl })
  const inFlight = new Map()
  const dirty = new Map()
  let closed = false

  const routeFor = session => closed ? undefined : router.resolve(session)
  const queue = (session, route, work) => {
    const previous = inFlight.get(session.id)
    const task = Promise.resolve(previous).then(async () => {
      // Verify ownership again when a delayed write or close actually runs.
      if (router.resolve(session)?.binding !== route.binding) return
      const client = await connect(route)
      const pendingDir = join(stateDir, route.binding.namespace, route.sessionId)
      const prefix = `/api/v1/sessions/${route.sessionId}`
      const allowed = new Set([`${prefix}/messages`, `${prefix}/messages/batch`, `${prefix}/commit`])
      const request = (path, init) => router.resolve(session)?.binding === route.binding && allowed.has(path) && init?.method === 'POST'
        ? client.request(path, init) : Promise.resolve({ ok: false, status: 403 })
      await work({ ...client, request }, pendingDir)
    }).catch(() => warn('OpenViking capture or commit failed; no identity fallback'))
    inFlight.set(session.id, task)
    void task.then(() => { if (inFlight.get(session.id) === task) inFlight.delete(session.id) })
    return task
  }

  function capture(session, event) {
    const route = routeFor(session)
    if (!route?.binding.capture || !allowCapture(session)) return
    if (event?.type === 'turn/end') return boundary(session, 12)
    if (event?.type === 'compaction/start') return boundary(session, 1)
    if (!['user/message', 'assistant/message'].includes(event?.type)) return
    const decoded = decode({ payload: { event }, cfg: CAPTURE_POLICY })
    if (!decoded.turns.length) return
    return queue(session, route, async (client, pendingDir) => {
      if (!allowCapture(session)) return
      const messages = decoded.turns.flatMap(turn => {
        const plain = turn.payload?.content
        // Keep only literal conversation text: not images, context, reasoning or tool parts.
        const texts = typeof plain === 'string' ? [plain] : Array.isArray(plain)
          ? plain.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text) : []
        const safe = texts.map(text => ({ type: 'text', text: client.redact(projectText(session, text)) }))
        const msg = buildCaptureMessage({ role: turn.role, content: safe }, turn.role, CAPTURE_POLICY)
        if (!msg) return []
        return [{ ...msg, ...(turn.createdAt ? { created_at: turn.createdAt } : {}) }]
      })
      if (!messages.length) return
      const status = await sendSessionMessages(client.request, route.sessionId, messages, { enqueueOnRetryable: true, pendingDir })
      const taken = status.sent + status.queued
      if (taken) dirty.set(route.sessionId, (dirty.get(route.sessionId) ?? 0) + taken)
      if (taken < messages.length) warn('OpenViking did not accept a captured message')
    })
  }

  function boundary(session, threshold = 1, retiring = false) {
    const route = routeFor(session)
    if (!route?.binding.capture) return
    return queue(session, route, async (client, pendingDir) => {
      const count = dirty.get(route.sessionId) ?? 0
      if (count < threshold && !(threshold === 1 && await hasPendingWrites(route.sessionId, { pendingDir }))) return
      const result = await commitSession(client.request, route.sessionId, { keep_recent_count: 0 }, { pendingDir })
      if (result.ok || result.pendingQueued) dirty.delete(route.sessionId)
      if (!result.ok && !result.pendingQueued) warn('OpenViking did not accept a commit')
    }).finally(() => { if (retiring) dirty.delete(route.sessionId) })
  }

  return {
    size: router.size,
    enabled(session, op) {
      const route = routeFor(session)
      return Boolean(route && (op !== 'publish' || route.binding.publish) && (op !== 'remember' || route.binding.capture))
    },
    capture,
    boundary,
    flush(session) { return inFlight.get(session.id) },
    async recall(session, messages, signal) {
      const route = routeFor(session)
      // Automatic recall shares the host ownership gate with automatic capture: only the
      // Bot's own private chat may query. A group or task session is full of text marked
      // as user input, and promptText cannot tell it apart from a private message, so
      // those sessions keep explicit tools only.
      if (!route || !allowCapture(session)) return ''
      try {
        const query = projectText(session, promptText(messages)).slice(0, 4000)
        if (query.length < 3 || signal?.aborted) return ''
        const client = await connect(route, signal)
        const result = await scopedSearch(client, route, { query, limit: 2 })
        return !signal?.aborted && routeFor(session)?.binding === route.binding ? recallBlock(result) : ''
      } catch { return '' }
    },
    async call(op, session, args, signal) {
      const route = routeFor(session)
      if (!route || !Object.hasOwn(OPS, op)) throw new Error('No authorized OpenViking binding for this session')
      const outbound = ['query', 'text', 'content', 'uri', 'id'].filter(key => typeof args[key] === 'string')
      if (outbound.some(key => projectText(session, args[key]) !== args[key])) throw new Error('OpenViking input is blocked by the host secret policy')
      const client = await connect(route, signal)
      if (routeFor(session)?.binding !== route.binding) throw new Error('OpenViking binding changed')
      return OPS[op](client, route, args)
    },
    async close() {
      closed = true
      await Promise.all(inFlight.values())
      dirty.clear()
    },
  }
}

export function mountRuntime(ctx, runtime, defineTool, createUserMessage) {
  if (!runtime.size) return
  const str = (description, required = false) => ({ type: 'string', description, ...(required ? { required: true } : {}) })
  const int = (description) => ({ type: 'integer', description })
  const specs = {
    search: ['Search this Bot’s memory, its project documents, or shared group standards.', { query: str('Search phrase', true), scope: str('all (default), memory, project, or group'), limit: int('Hits per scope, 1–8') }],
    read: ['Read a memory or resource in the allowed trees as stored text.', { uri: str('Exact Viking URI', true), offset: int('First line, zero-based'), limit: int('Number of lines, 1–100') }],
    publish: ['Write or replace a Markdown document under the current project resource tree.', { uri: str('Exact project Markdown URI', true), content: str('Complete Markdown, up to 16,000 characters', true) }],
    remember: ['Ask OpenViking to extract an explicitly selected fact into this Bot’s private memory.', { text: str('Fact to remember; do not include credentials', true) }],
    history: ['Look up this current session’s stored OpenViking history.', { action: str('overview (default), search, or read'), query: str('Search phrase for search'), id: str('Record ID for read'), offset: int('Character offset for read'), limit: int('Max records or characters') }],
  }
  for (const [op, [description, parameters]] of Object.entries(specs)) {
    ctx.tools.register(defineTool({
      name: `dsbot_viking_${op}`, description, parameters,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        const value = await runtime.call(op, exec.agent?.session, args, exec.signal)
        return typeof value === 'string' ? value : JSON.stringify(value)
      },
    }), { when: ({ agent }) => runtime.enabled(agent?.session, op) })
  }
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    const context = await runtime.recall(agent.session, decision.messages, signal)
    if (!context || signal.aborted) return decision
    const message = createUserMessage({ content: [{ type: 'text', text: context }], source: { kind: 'plugin:openviking-memory', plugin: 'openviking-memory', form: 'recall' } })
    return { ...decision, messages: [...decision.messages, message] }
  }, { prepend: true })
  const open = new Map()
  const started = new WeakSet()
  const end = agent => {
    const session = agent.session
    if (open.get(session.id) !== agent) return
    open.delete(session.id)
    return runtime.boundary(session, 1, true)
  }
  ctx.on('agent/created', ({ agent }) => {
    if (started.has(agent)) return undefined
    started.add(agent)
    open.set(agent.session.id, agent)
    agent.ctx.effect(() => () => end(agent), 'dsbotViking.commitSession')
    return undefined
  })
  ctx.on('session/event', (session, event) => { void runtime.capture(session, event) })
  ctx.on('session/flush', async session => { await runtime.flush(session) })
  ctx.effect(() => async () => {
    await Promise.all([...open.values()].map(end))
    await runtime.close()
  }, 'dsbotViking.finish')
}
