import { createHash } from 'node:crypto'

const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const ref = /^[A-Z_][A-Z0-9_]{0,127}$/
const segment = /^[\p{L}\p{N}_~. ()-]+$/u
const hex = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function assert(check, message) {
  if (!check) throw new Error(message)
}

export function canonicalUri(uri, user) {
  assert(typeof uri === 'string' && uri.length <= 2048 && uri.startsWith('viking://'), 'Invalid Viking URI')
  const parts = uri.slice(9).replace(/\/$/, '').split('/')
  assert(parts.every(value => segment.test(value) && value === value.trim() && value !== '.' && value !== '..'), 'Invalid Viking URI segment')
  if (parts[0] === '~') parts.splice(0, 1, 'user', user)
  return `viking://${parts.join('/')}`
}

const under = (uri, root) => uri === root || uri.startsWith(`${root}/`)

function endpointUrl(endpoint) {
  let url
  try { url = new URL(endpoint) } catch { throw new Error('Configure a valid OpenViking endpoint') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  assert((url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) && !url.username && !url.password && !url.search && !url.hash,
    'OpenViking requires HTTPS (HTTP allowed only on loopback), without inline credentials, query, or hash')
  return url.href.replace(/\/$/, '')
}

export function buildRouter(input, ownerOf) {
  assert(record(input), 'Invalid plugin configuration')
  assert(record(input.bots ?? {}), 'bots must be a map')
  const bindings = new Map()
  const identities = new Set()
  const secrets = new Set()
  const sessions = new Map()
  const projects = new Map()
  const rows = Object.entries(input.bots ?? {})
  if (!rows.length) return { resolve: () => undefined, size: 0 }
  const endpoint = endpointUrl(input.endpoint)
  const account = input.account
  assert(typeof account === 'string' && id.test(account), 'Configure one OpenViking account')
  const sharedRoot = canonicalUri(input.sharedRoot)
  assert(sharedRoot.startsWith('viking://resources/'), 'sharedRoot must be a directory under viking://resources')
  for (const [botId, row] of rows) {
    assert(id.test(botId) && record(row), 'Invalid Bot binding')
    const { user, credential, projectId } = row
    assert(typeof user === 'string' && id.test(user) && typeof credential === 'string' && ref.test(credential), 'A Bot needs an OpenViking user and a credential reference name')
    assert(typeof projectId === 'string' && id.test(projectId), 'A Bot needs a fixed projectId')
    assert(!identities.has(user) && !secrets.has(credential), 'Each Bot must have a distinct OpenViking user and credential reference')
    identities.add(user)
    secrets.add(credential)
    const projectRoot = canonicalUri(row.projectRoot, user)
    assert(projectRoot.startsWith('viking://resources/') && !under(projectRoot, sharedRoot) && !under(sharedRoot, projectRoot), 'Project and group resource trees must not overlap')
    for (const [existingId, root] of projects) {
      if (existingId === projectId) assert(root === projectRoot, 'Bots in one project must share the same project root')
      else assert(!under(projectRoot, root) && !under(root, projectRoot), 'Different projects must have disjoint resource roots')
    }
    projects.set(projectId, projectRoot)
    assert(Array.isArray(row.sessionIds ?? []), 'sessionIds must be an array')
    for (const sessionId of row.sessionIds ?? []) {
      assert(typeof sessionId === 'string' && id.test(sessionId) && !sessions.has(sessionId), 'A pilot session must have exactly one Bot binding')
      sessions.set(sessionId, botId)
    }
    const memoryRoot = `viking://user/${user}/memories`
    bindings.set(botId, Object.freeze({ botId, endpoint, account, user, credential, projectId, projectRoot, sharedRoot, memoryRoot,
      capture: row.capture === true, publish: row.publish === true,
      namespace: hex([endpoint, account, user, botId, projectId]) }))
  }
  return {
    size: bindings.size,
    bindings,
    resolve(session) {
      if (typeof session?.id !== 'string' || !id.test(session.id) || session.header?.id !== session.id || session.header.origin === 'subagent') return
      // If a trusted owner resolver exists, it is authoritative; never fall back on a miss.
      const botId = ownerOf ? ownerOf(session.id) : sessions.get(session.id)
      const binding = bindings.get(botId)
      if (!binding) return
      return { binding, sessionId: `dsv-${hex([binding.namespace, session.id]).slice(0, 40)}` }
    },
  }
}

export function rootsFor(binding, scope = 'all') {
  const { memoryRoot, projectRoot, sharedRoot } = binding
  if (scope === 'all') return [memoryRoot, projectRoot, sharedRoot]
  if (scope === 'memory') return [memoryRoot]
  if (scope === 'project') return [projectRoot]
  if (scope === 'group') return [sharedRoot]
  throw new Error('Invalid search scope')
}

export function scopedUri(binding, uri, mode = 'read') {
  const value = canonicalUri(uri, binding.user)
  const roots = mode === 'publish' ? [binding.projectRoot] : rootsFor(binding)
  assert(roots.some(root => value !== root && under(value, root)), 'Viking URI is outside the allowed tree or is a root directory')
  if (mode === 'publish') assert(binding.publish && value.endsWith('.md'), 'Publish is disabled or target is not Markdown')
  return value
}

export function isHitInRoot(binding, candidate, root) {
  try { return under(canonicalUri(candidate, binding.user), root) } catch { return false }
}
