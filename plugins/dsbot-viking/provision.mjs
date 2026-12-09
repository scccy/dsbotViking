// Explicit provisioning of one ordinary OpenViking user per bound DS Bot.
//
// Targets are derived from the same validated Bot bindings the runtime routes
// with, so a Bot can never be provisioned under a credential the runtime does
// not read. The plugin never receives a management key in configuration - only
// a reference name - and resolves it only when a target really needs creating.
// A returned User Key is verified against /health before it is written, then
// re-resolved from the host once after the write. Keys never appear in a
// report, log line or tool result.

import { buildRouter } from './routing.mjs'

const refName = /^[A-Z_][A-Z0-9_]{0,127}$/
const keyShape = /^[^.\s]+\.[^.\s]+\.[^.\s]+$/
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const entry = (target, status) => ({ botId: target.botId, user: target.user, credential: target.credential, status })
const okStatus = new Set(['reused', 'created'])

export function provisionTargets(config) {
  const provision = config?.provision
  if (!isRecord(provision) || provision.enabled !== true) return undefined
  const adminCredential = provision.credential
  if (typeof adminCredential !== 'string' || !refName.test(adminCredential)) {
    throw new Error('Provisioning needs an admin credential reference name')
  }
  const filter = provision.bots
  if (filter !== undefined && (!Array.isArray(filter) || !filter.length || filter.some(botId => typeof botId !== 'string'))) {
    throw new Error('Provisioning bots must be a non-empty list of Bot IDs, or omitted to cover every bound Bot')
  }
  const { bindings } = buildRouter(config)
  // The admin reference must differ from every runtime Bot reference, including
  // Bots this run does not select: a later run must never find one reference
  // that is both a management identity and an ordinary Bot's key slot.
  for (const binding of bindings.values()) {
    if (binding.credential === adminCredential) {
      throw new Error('The admin credential reference must differ from every Bot credential reference')
    }
  }
  const selected = filter === undefined ? [...bindings.keys()] : filter
  const unknown = selected.filter(botId => !bindings.has(botId))
  if (unknown.length) throw new Error(`Provisioning selects Bot IDs that are not bound: ${unknown.join(', ')}`)
  const targets = selected.map(botId => {
    const binding = bindings.get(botId)
    return Object.freeze({ botId, user: binding.user, credential: binding.credential, projectId: binding.projectId })
  })
  if (!targets.length) throw new Error('Provisioning has no bound Bot to prepare')
  return Object.freeze({ adminCredential, targets: Object.freeze(targets) })
}

export function createProvisioner(config, { resolveCredential, saveCredential, describeCredential, fetchImpl = fetch, timeoutMs = 5000 }) {
  const spec = provisionTargets(config)
  if (!spec) return undefined
  const base = String(config.endpoint).replace(/\/$/, '')
  const account = config.account
  const locks = new Map()

  async function call(bearer, path, init = {}) {
    let signal = AbortSignal.timeout(timeoutMs)
    if (init.signal) signal = AbortSignal.any([init.signal, signal])
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method: init.method ?? 'GET',
        body: init.body,
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      })
      const text = await response.text()
      let json
      try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
      return { ok: response.ok, status: response.status, json }
    } catch {
      // Never surface a URL, header or body detail: it may echo a credential.
      return { ok: false, status: 0, json: undefined }
    }
  }

  // 'ok' | 'mismatch' | 'unreachable': unreachable means the server could not be
  // asked, mismatch means it answered for a different account, user or role.
  async function verify(user, key, signal) {
    const out = await call(key, '/health', { signal })
    if (out.status === 0 || out.status === 429 || out.status >= 500) return 'unreachable'
    if (!out.ok || !isRecord(out.json)) return 'mismatch'
    const who = out.json
    if (who.auth_mode !== 'api_key') return 'mismatch'
    return who.account_id === account && who.user_id === user && who.role === 'user' ? 'ok' : 'mismatch'
  }

  // A reader that never mistakes a failed read for an empty slot.
  async function readSlot(target) {
    try {
      const value = await resolveCredential(target.credential)
      if (typeof value === 'string' && value.length > 0) return { state: 'value', value }
      return { state: value === undefined ? 'empty' : 'unreadable' }
    } catch {
      return { state: 'unreadable' }
    }
  }

  // A missing resolution also needs an explicit empty, writable description.
  async function emptySlotBlocker(target) {
    if (typeof describeCredential !== 'function') return 'credential-store-unreadable'
    try {
      const info = await describeCredential(target.credential)
      if (info?.configured === true) return 'conflict'
      if (info?.configured !== false) return 'credential-store-unreadable'
      if (info.writable !== true) return 'credential-store-readonly'
    } catch {
      return 'credential-store-unreadable'
    }
  }

  async function register(user, adminKey, signal) {
    const adminBase = `/api/v1/admin/accounts/${encodeURIComponent(account)}`
    const out = await call(adminKey, `${adminBase}/users`, {
      method: 'POST', body: JSON.stringify({ user_id: user, role: 'user' }), signal,
    })
    if (out.status === 409) return { status: 'exists' }
    if (!out.ok) return { status: out.status === 0 ? 'admin-unreachable' : `register-failed-${out.status}` }
    const key = out.json?.result?.user_key
    if (typeof key !== 'string' || !keyShape.test(key)) return { status: 'key-not-exposed' }
    return { status: 'created', key }
  }

  // One provisioning pass per credential slot: a concurrent run waits, then
  // re-reads the slot instead of racing a second registration.
  function withLock(credential, work) {
    const previous = locks.get(credential) ?? Promise.resolve()
    const next = previous.then(work, work)
    locks.set(credential, next.then(() => undefined, () => undefined))
    return next
  }

  async function createBinding(target, { signal, adminKey }) {
    const blocker = await emptySlotBlocker(target)
    if (blocker) return entry(target, blocker)
    const admin = await adminKey()
    if (typeof admin !== 'string' || !admin) return entry(target, 'admin-credential-unavailable')
    const created = await register(target.user, admin, signal)
    // A same-name identity is somebody else's until an administrator binds it:
    // never read the account's plaintext keys and never rotate on the model's word.
    if (created.status === 'exists') return entry(target, 'needs-manual-binding')
    if (created.status !== 'created') return entry(target, created.status)
    // Verify the fresh key before it is stored, so a mislabeled identity can
    // never overwrite a working binding.
    const before = await verify(target.user, created.key, signal)
    if (before === 'unreachable') return entry(target, 'verification-unavailable')
    if (before === 'mismatch') return entry(target, 'identity-mismatch')
    // The provider has no atomic set-if-absent. Recheck the slot before each
    // write and always confirm that the host resolves the key issued this run.
    for (let attempt = 0; attempt < 2; attempt++) {
      const fresh = await readSlot(target)
      if (fresh.state === 'unreadable') return entry(target, 'credential-unreadable')
      if (fresh.state === 'value') return confirmStored(target, fresh, created.key, signal)
      const blocked = await emptySlotBlocker(target)
      if (blocked) return entry(target, blocked)
      try {
        await saveCredential(target.credential, created.key)
      } catch {
        continue
      }
      return confirmStored(target, await readSlot(target), created.key, signal)
    }
    const stored = await readSlot(target)
    if (stored.state === 'empty') return entry(target, 'key-lost')
    return confirmStored(target, stored, created.key, signal)
  }

  async function confirmStored(target, stored, key, signal) {
    if (stored.state !== 'value') return entry(target, 'stored-unverified')
    if (stored.value !== key) return entry(target, 'conflict')
    return entry(target, await verify(target.user, stored.value, signal) === 'ok' ? 'created' : 'stored-unverified')
  }

  async function provisionOne(target, { signal, adminKey }) {
    const slot = await readSlot(target)
    // A failed read is not an empty slot: never create against unknown state.
    if (slot.state === 'unreadable') return entry(target, 'credential-unreadable')
    if (slot.state === 'value') {
      if (!keyShape.test(slot.value)) return entry(target, 'conflict')
      const verdict = await verify(target.user, slot.value, signal)
      if (verdict === 'ok') return entry(target, 'reused')
      if (verdict === 'unreachable') return entry(target, 'verification-unavailable')
      return entry(target, 'conflict')
    }
    return await createBinding(target, { signal, adminKey })
  }

  return Object.freeze({
    size: spec.targets.length,
    adminCredential: spec.adminCredential,
    targets: spec.targets,
    async status(signal, onlyBotId) {
      const out = []
      for (const target of spec.targets) {
        if (onlyBotId !== undefined && target.botId !== onlyBotId) continue
        const slot = await readSlot(target)
        if (slot.state === 'unreadable') { out.push(entry(target, 'unreadable')); continue }
        if (slot.state === 'empty') {
          const blocker = await emptySlotBlocker(target)
          const status = blocker === 'credential-store-unreadable' ? 'unreadable' : blocker ?? 'unbound'
          out.push(entry(target, status))
          continue
        }
        const verdict = keyShape.test(slot.value) ? await verify(target.user, slot.value, signal) : 'mismatch'
        const status = { ok: 'bound', mismatch: 'conflict', unreachable: 'verification-unavailable' }[verdict]
        out.push(entry(target, status))
      }
      return out
    },
    async run({ only = [], signal, botExists = () => true } = {}) {
      const configured = new Set(spec.targets.map(target => target.botId))
      const unconfigured = only.filter(botId => !configured.has(botId))
      if (unconfigured.length) {
        return { ok: false, reason: 'bot-not-configured', report: unconfigured.map(botId => ({ botId, user: '', credential: '', status: 'not-configured' })) }
      }
      const requested = only.length ? spec.targets.filter(target => only.includes(target.botId)) : spec.targets
      const unknown = requested.filter(target => !botExists(target.botId))
      if (unknown.length) return { ok: false, reason: 'unknown-bot', report: unknown.map(target => entry(target, 'not-a-bot')) }
      if (typeof describeCredential === 'function') {
        for (const target of requested) {
          let info
          try { info = await describeCredential(target.credential) } catch { info = undefined }
          // A read-only slot would leave a fresh user with a key nobody holds.
          if (info?.writable === false) {
            return { ok: false, reason: 'credential-store-readonly', report: requested.map(target => entry(target, 'credential-store-readonly')) }
          }
        }
      }
      // The admin reference is resolved lazily: a run that only reuses working
      // bindings never touches a management credential.
      let admin
      const adminKey = async () => {
        if (admin === undefined) {
          try { admin = await resolveCredential(spec.adminCredential) } catch { admin = undefined }
        }
        return admin
      }
      const report = []
      for (const target of requested) {
        report.push(await withLock(target.credential, () => provisionOne(target, { signal, adminKey })))
      }
      return { ok: report.every(item => okStatus.has(item.status)), report }
    },
  })
}
