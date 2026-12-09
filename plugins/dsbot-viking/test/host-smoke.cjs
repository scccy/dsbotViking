// Run from this directory with ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/host-smoke.cjs.
// Reads only the peer modules from the shipped Desktop app. Does not start DSH or install the bundle.
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { registerHooks } = require('node:module')
const install = process.env.DSH_INSTALL_DIR
if (!process.versions.electron || !install) throw new Error('Run with the installed DS Bot Electron Node runtime')
const peers = new Set(['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-credentials'])
const keys = new Map([...peers].map(name => [name, require.resolve(join(install, 'node_modules', name))]))
const root = pathToFileURL(join(__dirname, '..', 'index.mjs')).href
const hook = registerHooks({ resolve(specifier, context, next) {
  const target = context.parentURL === root ? keys.get(specifier) : undefined
  return target ? next(pathToFileURL(target).href, context) : next(specifier, context)
} })

const profileDir = mkdtempSync(join(tmpdir(), 'dsbot-viking-host-smoke-'))

;(async () => {
  const { apply, inject } = await import(root)
  assert(inject.includes('dsBotPlugins'))
  const tools = new Map()
  let owner
  const config = {
    enabled: true, endpoint: 'http://127.0.0.1:1', account: 'test', sharedRoot: 'viking://resources/team',
    bots: { frontend: { user: 'frontend-user', credential: 'OV_PILOT', projectId: 'a', projectRoot: 'viking://resources/project-a' } },
    provision: { enabled: true, credential: 'OV_ADMIN', bots: ['frontend'] },
  }
  const execSession = { id: 'fresh-session-id', header: { id: 'fresh-session-id' } }
  const groupSession = { id: 'group-session-id', header: { id: 'group-session-id' } }
  const taskSession = { id: 'task-session-id', header: { id: 'task-session-id' } }
  const handlers = new Map()
  let readCredential
  const writtenCredentials = []
  let chatSessionId = execSession.id
  const owned = id => [execSession.id, groupSession.id, taskSession.id].includes(id)
  apply({
    get(name) { return name === 'profileContext' ? { dir: profileDir } : undefined },
    dsBotPlugins: { registerPlugin(desc) { owner = desc; return () => {} } },
    tools: { register(def, options) { tools.set(def.name, { def, options }) } },
    credentials: {
      resolve(ref) { readCredential = ref; return undefined },
      describe() { return { configured: false, writable: true } },
      async set(ref) { writtenCredentials.push(ref) },
    },
    effect(fn) { fn() }, on(name, handler) { handlers.set(name, handler) },
  }, config)
  assert.equal(tools.size, 6)
  const { def, options } = tools.get('dsbot_viking_search')
  assert.deepEqual(def.parameters.required, ['query'])
  assert.equal(options.when({ agent: { session: execSession } }), false)
  const handle = owner.mount({ rt: {
    selfOf: id => owned(id) ? 'frontend' : undefined,
    chatOf: () => chatSessionId,
    groupOwners: new Map([[groupSession.id, { botId: 'frontend', roomId: 'room' }]]),
    taskOwners: new Map([[taskSession.id, { botId: 'frontend', taskId: 't1' }]]),
    groupVaultUnavailable: () => false, redactSecrets: value => value, redactGroupVault: (_sid, value) => value,
    isMain: id => id === 'frontend', botOf: id => id === 'frontend' ? { id } : undefined,
  } })
  assert.equal(options.when({ agent: { session: execSession } }), true)
  await assert.rejects(def.execute({ query: 'contract' }, { agent: { session: execSession } }), /credential unavailable/)
  assert.equal(readCredential, 'OV_PILOT')
  // Automatic recall follows the host ownership gate: a group or task session never
  // resolves a credential or starts a search, even for user-labeled group text.
  const preStep = handlers.get('agent/pre-step')
  assert.equal(typeof preStep, 'function')
  const enter = text => async () => ({ kind: 'enter', startsRequestSeries: true, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
  const signal = new AbortController().signal
  readCredential = undefined
  chatSessionId = groupSession.id
  let decision = await preStep({ agent: { session: groupSession }, signal }, enter('[Group chat "x"] earlier: B owns the blue contract'))
  assert.equal(decision.messages.length, 1)
  assert.equal(readCredential, undefined)
  chatSessionId = taskSession.id
  decision = await preStep({ agent: { session: taskSession }, signal }, enter('earlier: B owns the blue contract'))
  assert.equal(decision.messages.length, 1)
  assert.equal(readCredential, undefined)
  chatSessionId = execSession.id
  decision = await preStep({ agent: { session: execSession }, signal }, enter('what did we decide?'))
  assert.equal(readCredential, 'OV_PILOT')
  assert.equal(decision.messages.length, 1)
  assert.equal(decision.startsRequestSeries, true)
  const provision = tools.get('dsbot_viking_provision')
  assert.equal(Object.hasOwn(provision.def.parameters, 'rotate'), false)
  assert.equal(provision.options.when({ agent: { session: execSession } }), true)
  assert.equal(provision.options.when({ agent: { session: groupSession } }), false)
  assert.equal(provision.options.when({ agent: { session: taskSession } }), false)
  await assert.rejects(provision.def.execute({ action: 'bind', confirm: 'bind' }, { agent: { session: groupSession } }), /Main Bot private chat/)
  assert.deepEqual(writtenCredentials, [])
  handle.dispose()
  assert.equal(options.when({ agent: { session: execSession } }), false)
  assert.equal(provision.options.when({ agent: { session: execSession } }), false)
  console.log('Installed DSH peers: six tool schemas, credential reference, native ownership mount and revoke passed; private-only recall and Main-Bot provisioning gates held (no profile writes)')
})().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => {
  hook.deregister()
  rmSync(profileDir, { recursive: true, force: true })
})
