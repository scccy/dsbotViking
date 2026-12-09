// Offline checks for explicit OpenViking user provisioning. Targets come from the
// same validated Bot bindings the runtime routes with, a populated credential slot
// is never overwritten, and a fresh key is verified before it is written.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createProvisioner, provisionTargets } from '../provision.mjs'

const account = 'development'
const adminKey = 'development.root.admin-secret'
const base = {
  endpoint: 'http://127.0.0.1:19331',
  account,
  sharedRoot: 'viking://resources/standards',
  bots: {
    'a-bot': { user: 'project-a-frontend', credential: 'OV_A', projectId: 'a', projectRoot: 'viking://resources/projects/a' },
    'b-bot': { user: 'project-b-frontend', credential: 'OV_B', projectId: 'b', projectRoot: 'viking://resources/projects/b' },
  },
}
const config = (provision = {}) => ({ ...base, provision: { enabled: true, credential: 'OV_ADMIN_KEY', ...provision } })

function server({ existingUsers = [], wrongIdentityFor = null, registerStatus = null, saveFails = 0, writable = true, dropSaved = false, resolveThrowsFor = [], describeThrows = false, saveThenThrow = false, onRegister = null, fillOnFail = null, healthStatus = null, configuredWithoutValue = [] } = {}) {
  const users = new Map()
  for (const user of existingUsers) users.set(user, { key: `development.${user}.seeded` })
  const credentials = new Map()
  const events = []
  const calls = []
  let saveAttempts = 0
  const issued = []
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, async text() { return body === undefined ? '' : JSON.stringify(body) } })
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url)
    const key = init.headers.Authorization.slice(7)
    calls.push({ path: pathname, method: init.method })
    if (pathname === '/health') {
      events.push({ type: 'health', key })
      if (healthStatus !== null) return reply(healthStatus)
      const parts = key.split('.')
      if (parts.length !== 3 || parts[0] !== account) return reply(401, {})
      const record = users.get(parts[1])
      if (!record || record.key !== key) return reply(401, {})
      if (wrongIdentityFor === parts[1]) {
        return reply(200, { status: 'ok', auth_mode: 'api_key', account_id: 'someone-else', user_id: parts[1], role: 'user' })
      }
      return reply(200, { status: 'ok', auth_mode: 'api_key', account_id: account, user_id: parts[1], role: 'user' })
    }
    if (pathname === `/api/v1/admin/accounts/${account}/users` && init.method === 'POST') {
      if (key !== adminKey) return reply(401, {})
      const body = JSON.parse(init.body)
      if (users.has(body.user_id)) return reply(409, { error: 'exists' })
      if (registerStatus !== null) return reply(registerStatus, { error: 'refused' })
      issued.push(body.user_id)
      const newKey = `development.${body.user_id}.token${issued.length}`
      users.set(body.user_id, { key: newKey })
      onRegister?.(body.user_id, newKey, credentials)
      return reply(200, { status: 'ok', result: { account_id: account, user_id: body.user_id, user_key: newKey } })
    }
    return reply(404, {})
  }
  let adminResolves = 0
  const provisioner = createProvisioner(config(), {
    resolveCredential: async ref => {
      if (ref === 'OV_ADMIN_KEY') { adminResolves += 1; return adminKey }
      if (resolveThrowsFor.includes(ref)) throw new Error('credential store unreadable')
      return credentials.get(ref)
    },
    saveCredential: async (ref, value) => {
      saveAttempts += 1
      events.push({ type: 'save', ref })
      if (saveThenThrow) { credentials.set(ref, value); throw new Error('write reported as failed') }
      if (saveAttempts <= saveFails) {
        if (fillOnFail === ref) credentials.set(ref, 'development.project-a-frontend.concurrent')
        throw new Error('credential store refused the write')
      }
      if (dropSaved) return
      credentials.set(ref, value)
    },
    describeCredential: async ref => {
      if (describeThrows) throw new Error('credential store describe failed')
      return { configured: credentials.has(ref) || configuredWithoutValue.includes(ref), writable }
    },
    fetchImpl,
  })
  return { provisioner, credentials, events, calls, users, issued, adminResolves: () => adminResolves }
}

test('targets come from the runtime bindings, never from a second provision list', () => {
  const targets = provisionTargets(config({ bots: ['a-bot'] }))
  assert.deepEqual(targets.targets.map(entry => [entry.botId, entry.user, entry.credential]), [['a-bot', 'project-a-frontend', 'OV_A']])
  assert.throws(() => provisionTargets(config({ bots: ['missing-bot'] })), /not bound/)
  assert.throws(() => provisionTargets(config({ credential: 'OV_A' })), /must differ/)
  assert.throws(() => provisionTargets(config({ credential: 'lowercase' })), /admin credential reference/)
  assert.throws(() => provisionTargets(config({ bots: { 'a-bot': 'OV_A' } })), /Bot IDs/)
  assert.throws(() => provisionTargets(config({ bots: [] })), /non-empty list of Bot IDs/)
  const outside = { ...config({ bots: ['a-bot'] }), bots: { ...base.bots, 'b-bot': { ...base.bots['b-bot'], credential: 'OV_ADMIN_KEY' } } }
  assert.throws(() => provisionTargets(outside), /must differ/)
})

test('two Bots get verified users and keys, and a fresh key is checked before it is stored', async () => {
  const { provisioner, credentials, events, issued } = server()
  const out = await provisioner.run({ botExists: () => true })
  assert.equal(out.ok, true)
  assert.deepEqual(out.report.map(entry => entry.status), ['created', 'created'])
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.token1')
  assert.equal(credentials.get('OV_B'), 'development.project-b-frontend.token2')
  assert.deepEqual(issued, ['project-a-frontend', 'project-b-frontend'])
  for (const [user, ref] of [['project-a-frontend', 'OV_A'], ['project-b-frontend', 'OV_B']]) {
    const saved = events.findIndex(event => event.type === 'save' && event.ref === ref)
    const verified = events.slice(0, saved).some(event => event.type === 'health' && event.key.startsWith(`development.${user}.`))
    assert.ok(verified, `${user} must be verified before its own write`)
  }
  assert.doesNotMatch(JSON.stringify(out), /development\.project-[ab]-frontend\.token/)
})

test('a repeated run reuses bindings without touching the admin credential', async () => {
  const { provisioner, calls, adminResolves } = server()
  await provisioner.run({ botExists: () => true })
  calls.length = 0
  const again = await provisioner.run({ botExists: () => true })
  assert.deepEqual(again.report.map(entry => entry.status), ['reused', 'reused'])
  assert.equal(again.ok, true)
  assert.ok(calls.every(call => call.path === '/health'))
  assert.equal(adminResolves(), 1, 'the admin reference is resolved only for the run that created users')
})

test('a populated slot with the wrong identity is reported and left untouched', async () => {
  const { provisioner, credentials, calls } = server({ wrongIdentityFor: 'project-a-frontend' })
  credentials.set('OV_A', 'development.project-a-frontend.stale')
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['conflict'])
  assert.equal(out.ok, false)
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.stale')
  assert.equal(calls.filter(call => call.method === 'POST').length, 0)
})

test('an unreachable server leaves the stored credential in place', async () => {
  const { provisioner, credentials } = server()
  credentials.set('OV_A', 'development.project-a-frontend.stale')
  const unreachable = createProvisioner(config(), {
    resolveCredential: async ref => ref === 'OV_ADMIN_KEY' ? adminKey : credentials.get(ref),
    saveCredential: async () => { throw new Error('must not write') },
    describeCredential: async ref => ({ configured: credentials.has(ref), writable: true }),
    fetchImpl: async () => { throw new Error('offline') },
  })
  const out = await unreachable.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['verification-unavailable'])
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.stale')
})

test('an existing same-name user is never claimed automatically', async () => {
  const { provisioner, credentials, calls } = server({ existingUsers: ['project-a-frontend'] })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['needs-manual-binding'])
  assert.equal(out.ok, false)
  assert.equal(credentials.has('OV_A'), false)
  assert.equal(calls.filter(call => call.method === 'GET').length, 0, 'the account must not be listed')
})

test('a key that answers for another identity is never written', async () => {
  const { provisioner, credentials, events } = server({ wrongIdentityFor: 'project-a-frontend' })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['identity-mismatch'])
  assert.equal(credentials.has('OV_A'), false)
  assert.equal(events.filter(event => event.type === 'save').length, 0)
})

test('a failed first write is retried with the same verified in-memory key', async () => {
  const { provisioner, credentials, calls, issued } = server({ saveFails: 1 })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['created'])
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.token1')
  assert.deepEqual(issued, ['project-a-frontend'])
  assert.equal(calls.filter(call => call.method === 'POST').length, 1)
})

test('a key that never reaches the store is reported, not silently replaced', async () => {
  const { provisioner, credentials } = server({ saveFails: 2 })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['key-lost'])
  assert.equal(credentials.has('OV_A'), false)
})

test('a stored key the host cannot read back afterwards is reported', async () => {
  const { provisioner } = server({ dropSaved: true })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['stored-unverified'])
})

test('concurrent runs serialize per slot and never register the same user twice', async () => {
  const { provisioner, calls } = server()
  const [first, second] = await Promise.all([
    provisioner.run({ botExists: () => true, only: ['a-bot'] }),
    provisioner.run({ botExists: () => true, only: ['a-bot'] }),
  ])
  assert.deepEqual([first.report[0].status, second.report[0].status].sort(), ['created', 'reused'])
  assert.equal(calls.filter(call => call.method === 'POST').length, 1)
})

test('a read-only credential store stops the run before any account change', async () => {
  const { provisioner, calls } = server({ writable: false })
  const out = await provisioner.run({ botExists: () => true })
  assert.equal(out.reason, 'credential-store-readonly')
  assert.equal(calls.length, 0)
})

test('a missing admin reference fails only the targets that need creating', async () => {
  const { provisioner, credentials } = server()
  credentials.set('OV_A', 'development.project-a-frontend.kept')
  const out = await createProvisioner(config(), {
    resolveCredential: async ref => ref === 'OV_ADMIN_KEY' ? undefined : credentials.get(ref),
    saveCredential: async () => { throw new Error('must not write') },
    describeCredential: async ref => ({ configured: credentials.has(ref), writable: true }),
    fetchImpl: async () => new Response(JSON.stringify({ status: 'ok', auth_mode: 'api_key', account_id: account, user_id: 'project-a-frontend', role: 'user' }), { status: 200 }),
  }).run({ botExists: () => true })
  assert.deepEqual(out.report.map(entry => entry.status), ['reused', 'admin-credential-unavailable'])
  assert.equal(out.ok, false)
})

test('unknown and unconfigured Bot IDs are reported before any request', async () => {
  const { provisioner, calls } = server()
  const notConfigured = await provisioner.run({ only: ['zzz'], botExists: () => true })
  assert.equal(notConfigured.reason, 'bot-not-configured')
  const notABot = await provisioner.run({ botExists: () => false })
  assert.equal(notABot.reason, 'unknown-bot')
  assert.equal(calls.length, 0)
})

test('a failed read is not an empty slot: nothing is created or written', async () => {
  const { provisioner, credentials, calls, adminResolves } = server({ resolveThrowsFor: ['OV_A'] })
  credentials.set('OV_A', 'development.project-a-frontend.old')
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['credential-unreadable'])
  assert.equal(out.ok, false)
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.old')
  assert.equal(calls.filter(call => call.method === 'POST').length, 0)
  assert.equal(adminResolves(), 0)
})

test('an unreadable credential store blocks creation even with an empty-looking slot', async () => {
  const { provisioner, calls } = server({ describeThrows: true })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['credential-store-unreadable'])
  assert.equal(calls.filter(call => call.method === 'POST').length, 0)
})

test('a configured slot that cannot be resolved stops provisioning before registration', async () => {
  const { provisioner, calls, adminResolves } = server({ configuredWithoutValue: ['OV_A'] })
  assert.deepEqual((await provisioner.status()).map(entry => entry.status), ['conflict', 'unbound'])
  const out = await provisioner.run({ only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['conflict'])
  assert.equal(calls.length, 0)
  assert.equal(adminResolves(), 0)
})

test('a slot filled by another entry after registration is kept, never overwritten', async () => {
  const { provisioner, credentials, events } = server({
    onRegister: (_user, _key, store) => { store.set('OV_A', 'development.project-a-frontend.other-admin') },
  })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['conflict'])
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.other-admin')
  assert.equal(events.filter(event => event.type === 'save').length, 0)
})

test('a slot filled between a failed write and its retry is kept', async () => {
  const { provisioner, credentials, events } = server({ saveFails: 1, fillOnFail: 'OV_A' })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['conflict'])
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.concurrent')
  assert.equal(events.filter(event => event.type === 'save').length, 1)
})

test('a write that reports failure but landed the same key counts once as success', async () => {
  const { provisioner, credentials } = server({ saveThenThrow: true })
  const out = await provisioner.run({ botExists: () => true, only: ['a-bot'] })
  assert.deepEqual(out.report.map(entry => entry.status), ['created'])
  assert.equal(credentials.get('OV_A'), 'development.project-a-frontend.token1')
})

test('status reports an unreadable slot without guessing', async () => {
  const { provisioner } = server({ resolveThrowsFor: ['OV_A'] })
  const out = await provisioner.status()
  assert.deepEqual(out.map(entry => entry.status), ['unreadable', 'unbound'])
})

test('Bot Settings status only opens the selected credential slot', async () => {
  const { provisioner, credentials, events } = server()
  credentials.set('OV_B', 'development.project-b-frontend.stored')
  assert.deepEqual((await provisioner.status(undefined, 'a-bot')).map(entry => [entry.botId, entry.status]), [['a-bot', 'unbound']])
  assert.deepEqual(events, [])
})

test('status distinguishes an invalid binding from an unavailable identity check', async () => {
  const { provisioner, credentials, events } = server({ healthStatus: 503 })
  credentials.set('OV_A', 'malformed-key')
  credentials.set('OV_B', 'development.project-b-frontend.stored')
  const out = await provisioner.status()
  assert.deepEqual(out.map(entry => entry.status), ['conflict', 'verification-unavailable'])
  assert.deepEqual(events.map(event => event.type), ['health'])
})

test('provisioning stays off unless explicitly enabled', () => {
  assert.equal(createProvisioner(base, { resolveCredential: async () => undefined, saveCredential: async () => {} }), undefined)
  assert.equal(createProvisioner(config({ enabled: false }), { resolveCredential: async () => undefined, saveCredential: async () => {} }), undefined)
})
