import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildRouter } from '../routing.mjs'
import { createRuntime, mountRuntime } from '../runtime.mjs'
import { enqueue } from '../vendor/openviking/shared/pending-queue.mjs'

const A = 'project-a-frontend'
const B = 'project-b-frontend'
const projectA = 'viking://resources/projects/a'
const projectB = 'viking://resources/projects/b'
const group = 'viking://resources/standards'
const account = 'development'
const keyA = 'offline-placeholder-alpha'
const keyB = 'offline-placeholder-bravo'
const session = (id, origin = 'user') => ({ id, header: { id, origin, cwd: '/same/working-directory' } })
const a = session('a-private')
const b = session('b-private')
const newA = session('a-new-private')
const groupA = session('a-group-session')
const rows = {
  'a-bot': { user: A, projectId: 'a', projectRoot: projectA, credential: 'OV_A', sessionIds: [a.id], capture: true, publish: true },
  'b-bot': { user: B, projectId: 'b', projectRoot: projectB, credential: 'OV_B', sessionIds: [b.id], capture: true, publish: true },
}
const config = { endpoint: 'http://127.0.0.1:19330', account, sharedRoot: group, bots: rows }
const msg = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const event = text => ({ type: 'user/message', data: msg(text), time: 1_800_000_000_000 })

async function fake({ keys = { OV_A: keyA, OV_B: keyB }, ids, projectText, allowCapture, bots, extraIdentities = [] } = {}) {
  const identities = new Map([[keyA, { user_id: A, role: 'user' }], [keyB, { user_id: B, role: 'user' }], ['offline-placeholder-admin', { user_id: A, role: 'admin' }], ...extraIdentities])
  const ownerOf = ids ? id => ids.get(id) : undefined
  const stateDir = await mkdtemp(join(tmpdir(), 'dsbot-viking-test-'))
  const calls = []
  const warnings = []
  const docs = new Map([[`${projectA}/api.md`, 'A API agreement'], [`${projectB}/api.md`, 'B API agreement'], [`${group}/style.md`, 'Shared style guide']])
  const memories = new Map()
  const written = new Map()
  const archived = new Map()
  const response = (body, status = 200) => Response.json(body, { status })
  const ok = result => response({ status: 'ok', result })
  const broken = new Set()
  const runtime = createRuntime(bots ? { ...config, bots } : config, { stateDir, ownerOf, projectText, allowCapture, warn: message => warnings.push(message), resolveCredential: name => keys[name],
    async fetchImpl(url, init) {
      assert.equal(init.redirect, 'error')
      assert.deepEqual(Object.keys(init.headers).sort(), ['Accept', 'Authorization', 'Content-Type'])
      const key = init.headers.Authorization.slice(7)
      const identity = identities.get(key)
      const { pathname: path, searchParams } = new URL(url)
      const body = init.body ? JSON.parse(init.body) : undefined
      const user = identity?.user_id
      calls.push({ path, method: init.method, user, body, params: Object.fromEntries(searchParams) })
      if (path === '/health') return identity ? response({ auth_mode: 'api_key', ...identity, account_id: identity.account ?? account }) : response({}, 401)
      if (!identity) return response({}, 401)
      if (path === '/api/v1/search/find') {
        const candidates = [...memories, ...docs].filter(([uri]) => uri.startsWith(`${body.target_uri}/`)).map(([uri, abstract]) => ({ uri, abstract }))
        // Even if a bad backend emits a hit outside the requested root, the plugin drops it.
        candidates.push({ uri: 'viking://resources/unrelated/no.md', abstract: 'MUST NOT LEAK' })
        return ok({ [body.context_type[0] === 'memory' ? 'memories' : 'resources']: candidates })
      }
      if (path === '/api/v1/content/read') return ok(docs.get(searchParams.get('uri')))
      if (path === '/api/v1/content/write') { docs.set(body.uri, body.content); return ok({ uri: body.uri }) }
      if (path === '/api/v1/sessions/history') return ok({ text: (archived.get(`${user}/${body.session}`) ?? []).join('\n') })
      if (path === '/api/v1/sessions') return ok({ session_id: 'explicit-memory' })
      const sessionOp = path.match(/^\/api\/v1\/sessions\/([^/]+)\/(messages(?:\/batch)?|commit)$/)
      if (!sessionOp) return response({}, 404)
      if (broken.has(user)) return response({ error: 'Do not propagate remote error details' }, 503)
      const pathKey = `${user}/${sessionOp[1]}`
      if (sessionOp[2] === 'commit') {
        const collected = written.get(pathKey) ?? []
        archived.set(pathKey, [...(archived.get(pathKey) ?? []), ...collected])
        written.delete(pathKey)
        if (collected.length) memories.set(`viking://user/${user}/memories/contract.md`, collected.join(' '))
        return ok({ task_id: 'mock-extraction' })
      }
      const data = body.messages ?? [body]
      const values = data.map(item => item.content ?? item.parts.map(part => part.text).join(' '))
      written.set(pathKey, [...(written.get(pathKey) ?? []), ...values])
      return ok({ added: data.length })
    },
  })
  return { runtime, ownerOf, calls, warnings, broken, stateDir }
}

test('A/B capture and search with distinct users, current history and shared standards', async t => {
  const { runtime, calls } = await fake({ ids: new Map([[a.id, 'a-bot'], [b.id, 'b-bot'], [newA.id, 'a-bot'], [groupA.id, 'a-bot']]) })
  t.after(() => runtime.close())
  await Promise.all([runtime.capture(a, event('A owns the amber contract')), runtime.capture(b, event('B owns the blue contract'))])
  await Promise.all([runtime.boundary(a), runtime.boundary(b)])
  const [aRecall, bRecall] = await Promise.all([runtime.recall(newA, [msg('what is the contract?')]), runtime.recall(b, [msg('what is the contract?')])])
  assert.match(aRecall, /amber contract/)
  assert.match(aRecall, /A API agreement/)
  assert.match(bRecall, /blue contract/)
  assert.match(bRecall, /B API agreement/)
  for (const reply of [aRecall, bRecall]) {
    assert.match(reply, /Shared style guide/)
    assert.doesNotMatch(reply, /MUST NOT LEAK/)
  }
  assert.doesNotMatch(aRecall, /blue contract|B API agreement/)
  assert.doesNotMatch(bRecall, /amber contract|A API agreement/)
  assert.match(await runtime.call('history', a, { session: 'arbitrary-other-session' }), /amber contract/)
  assert.equal(await runtime.call('history', newA, {}), '')
  const reads = calls.filter(call => call.path === '/api/v1/sessions/history')
  assert.notEqual(reads[0].body.session, reads[1].body.session)
  assert.equal(reads[0].user, A)
  assert.notEqual(reads[0].body.session, 'arbitrary-other-session')
  assert.equal(await runtime.call('read', groupA, { uri: `${group}/style.md` }), 'Shared style guide')
})

test('tools cannot read, write or search a different project or user', async t => {
  const { runtime, calls } = await fake()
  t.after(() => runtime.close())
  const forbidden = [`${projectB}/api.md`, `${projectA}-other/api.md`, `${projectA}/../b/api.md`, `${projectA}/%2e%2e/b/api.md`, `viking://user/${B}/memories/x.md`, `viking://~/sessions/x/history/raw.md`]
  for (const uri of forbidden) await assert.rejects(runtime.call('read', a, { uri }), /Viking URI/)
  await assert.rejects(runtime.call('publish', a, { uri: `${group}/style.md`, content: 'Override' }), /outside the allowed tree/)
  await assert.rejects(runtime.call('search', a, { scope: 'global', query: 'contract' }), /Invalid search scope/)
  assert.equal(calls.filter(call => call.path !== '/health').length, 0)
  await runtime.call('publish', a, { uri: `${projectA}/api.md`, content: 'A updated its contract' })
  assert.equal(await runtime.call('read', a, { uri: `${projectA}/api.md` }), 'A updated its contract')
  assert.equal(calls.at(-1).params.raw, 'true')
  assert.match(await runtime.call('remember', a, { text: 'A tool explicitly remembered a fact' }), /mock-extraction/)
  assert.match(JSON.stringify(await runtime.call('search', a, { query: 'what fact', scope: 'memory' })), /explicitly remembered/)
  assert.equal(calls.filter(call => call.path !== '/health').every(call => call.user === A), true)
})

test('unassigned session, subagents, spoofed descriptors and stale pilot fallback make no request', async t => {
  const { runtime, calls } = await fake({ ids: new Map([[b.id, 'b-bot'], ['a-sub', 'a-bot']]) })
  t.after(() => runtime.close())
  for (const unknown of [a, session('a-sub', 'subagent'), { ...b, header: a.header }, { ...a, botId: 'a-bot' }]) {
    assert.equal(await runtime.recall(unknown, [msg('find this fact')]), '')
    await runtime.capture(unknown, event('do not capture this'))
    await assert.rejects(runtime.call('search', unknown, { query: 'any private info', botId: 'a-bot' }), /No authorized/)
  }
  assert.deepEqual(calls, [])
})

test('mismatched, privileged or missing User Keys fail before reading or writing', async t => {
  for (const key of [keyB, 'offline-placeholder-admin', undefined]) {
    const { runtime, calls } = await fake({ keys: { OV_A: key } })
    t.after(() => runtime.close())
    await assert.rejects(runtime.call('search', a, { query: 'find secret data' }), /credential unavailable|could not verify/)
    await runtime.capture(a, event('do not send this content'))
    assert(calls.every(call => call.path === '/health'))
  }
})

test('automatic capture skips group transcripts, tool results and synthetic context; host redacts known secrets', async t => {
  const { runtime, calls } = await fake({ ids: new Map([[a.id, 'a-bot'], [groupA.id, 'a-bot']]), allowCapture: input => input.id === a.id,
    projectText: (_session, text) => text.replaceAll('known-vault-value', '[host redacted]') })
  t.after(() => runtime.close())
  await runtime.capture(groupA, event('mixed group transcript'))
  await runtime.capture(a, { type: 'tool/result', data: { message: msg('tool output') } })
  await runtime.capture(a, { type: 'user/message', data: { ...msg('synthetic injected reference'), source: { kind: 'plugin:openviking-memory' } } })
  assert.deepEqual(calls, [])
  await assert.rejects(runtime.call('publish', groupA, { uri: `${projectA}/api.md`, content: 'known-vault-value' }), /secret policy/)
  await runtime.capture(a, event(`User said known-vault-value and ${keyA}`))
  const out = calls.find(call => call.path.endsWith('/messages/batch'))
  assert.match(JSON.stringify(out.body), /host redacted.*\[redacted\]/)
  assert.doesNotMatch(JSON.stringify(out.body), /known-vault-value|offline-placeholder-alpha/)
})

test('the existing offline queue never replays a failed A write as B or into another A session', async t => {
  const { runtime, calls, broken, stateDir } = await fake()
  t.after(() => runtime.close())
  const route = buildRouter(config).resolve(a)
  const pendingDir = join(stateDir, route.binding.namespace, route.sessionId)
  assert.equal((await enqueue('addMessage', 'stray-session', { role: 'user', content: 'stray secret' }, { pendingDir })).ok, true)
  broken.add(A)
  await runtime.capture(a, event('A offline message'))
  await runtime.capture(b, event('B online message'))
  await runtime.boundary(b)
  broken.delete(A)
  await runtime.boundary(a)
  assert(calls.filter(call => call.user === B).every(call => !JSON.stringify(call.body ?? {}).includes('A offline message')))
  assert(calls.filter(call => call.user === A).every(call => !call.path.includes('stray-session')))
  assert.match(await runtime.call('history', a, {}), /A offline message/)
})

test('reject ambiguous config or unsafe endpoints at activation', () => {
  assert.throws(() => buildRouter({ ...config, endpoint: 'http://ov.example.com' }), /HTTPS/)
  assert.throws(() => buildRouter({ ...config, bots: { ...rows, 'b-bot': { ...rows['b-bot'], user: A } } }), /distinct/)
  assert.throws(() => buildRouter({ ...config, bots: { ...rows, 'b-bot': { ...rows['b-bot'], projectRoot: `${projectA}/b` } } }), /disjoint/)
  assert.throws(() => buildRouter({ ...config, bots: { ...rows, 'b-bot': { ...rows['b-bot'], sessionIds: [a.id] } } }), /exactly one/)
})

test('DSH registrations use exec.agent.session and preserve pre-step decision fields', async t => {
  const { runtime } = await fake()
  t.after(() => runtime.close())
  const hooks = new Map(), tools = new Map()
  mountRuntime({ tools: { register(tool, options) { tools.set(tool.name, { tool, options }) } }, on(name, fn) { hooks.set(name, fn) }, effect() {} },
    runtime, identity => identity, message => ({ ...message, role: 'user' }))
  const { tool, options } = tools.get('dsbot_viking_search')
  assert.equal(options.when({ agent: { session: a } }), true)
  assert.equal(options.when({ agent: { session: session('other') } }), false)
  assert.match(await tool.execute({ query: 'look for api' }, { agent: { id: 'b-bot', session: a } }), /A API agreement/)
  const controller = new AbortController()
  const decision = await hooks.get('agent/pre-step')({ agent: { session: a }, signal: controller.signal }, () => ({ kind: 'enter', messages: [msg('use API contract')], startsRequestSeries: true }))
  assert.equal(decision.startsRequestSeries, true)
  assert.match(decision.messages.at(-1).content[0].text, /A API agreement/)
  assert.doesNotMatch(decision.messages.at(-1).content[0].text, /B API agreement/)
})

test('automatic recall only runs in the Bot private chat, never from group or task text marked as user', async t => {
  const groupText = '[Group chat "dsbotOpenviking插件二开"] earlier: B owns the blue contract'
  const taskSession = session('a-task-session')
  const ids = new Map([[a.id, 'a-bot'], [newA.id, 'a-bot'], [groupA.id, 'a-bot'], [taskSession.id, 'a-bot']])
  const { runtime, calls } = await fake({ ids, allowCapture: input => input.id === a.id || input.id === newA.id })
  t.after(() => runtime.close())
  assert.equal(await runtime.recall(groupA, [msg(groupText)]), '')
  assert.equal(await runtime.recall(taskSession, [msg('earlier: B owns the blue contract')]), '')
  assert.deepEqual(calls, [], 'a group or task session must not reach health or search')
  // Explicit tools keep their existing authorization inside a group session.
  assert.match(JSON.stringify(await runtime.call('search', groupA, { query: 'style' })), /Shared style guide/)
  assert.ok(calls.length > 0 && calls.every(call => call.user === A))
  assert.doesNotMatch(JSON.stringify(await runtime.call('search', groupA, { query: 'blue' })), /blue contract/)
  // The Bot private chat keeps automatic recall.
  calls.length = 0
  await runtime.capture(a, event('A owns the amber contract'))
  await runtime.boundary(a)
  assert.match(await runtime.recall(newA, [msg('what is the contract?')]), /amber contract/)
  assert.ok(calls.some(call => call.path === '/api/v1/search/find'))
})

test('a wrong account is refused before any search, read or write', async t => {
  const wrongKey = 'offline-placeholder-wrong-account'
  const { runtime, calls } = await fake({ keys: { OV_A: wrongKey }, extraIdentities: [[wrongKey, { user_id: A, role: 'user', account: 'another-team' }]] })
  t.after(() => runtime.close())
  await assert.rejects(runtime.call('search', a, { query: 'find secret data' }), /could not verify/)
  await assert.rejects(runtime.call('read', a, { uri: `${projectA}/api.md` }), /could not verify/)
  assert.ok(calls.length > 0 && calls.every(call => call.path === '/health'))
})

test('a second Bot in the same project reads project resources but not the first Bot private memory', async t => {
  const a2 = session('a2-private')
  const bots = {
    'a-bot': rows['a-bot'],
    'a2-bot': { user: 'project-a-backend', projectId: 'a', projectRoot: projectA, credential: 'OV_A2', sessionIds: [a2.id], capture: false, publish: false },
  }
  const { runtime, calls } = await fake({ bots, keys: { OV_A: keyA, OV_A2: 'offline-placeholder-charlie' },
    ids: new Map([[a.id, 'a-bot'], [a2.id, 'a2-bot']]),
    extraIdentities: [['offline-placeholder-charlie', { user_id: 'project-a-backend', role: 'user' }]] })
  t.after(() => runtime.close())
  await runtime.capture(a, event('A keeps the amber contract in private memory'))
  await runtime.boundary(a)
  const shared = JSON.stringify(await runtime.call('search', a2, { query: 'contract', scope: 'memory' }))
  assert.doesNotMatch(shared, /amber contract/, 'a colleague must not read the first Bot private memory')
  assert.equal(await runtime.call('read', a2, { uri: `${projectA}/api.md` }), 'A API agreement')
  await assert.rejects(runtime.call('publish', a2, { uri: `${projectA}/notes.md`, content: 'peer write' }), /Publish is disabled/)
})
