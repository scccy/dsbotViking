// Packaging checks that do not need npm, the network, or a live profile.
// They guard what `npm pack --dry-run --ignore-scripts` must keep shipping:
// runtime modules, the loader patch, locale, icon, license and the exact
// upstream vendor extracts recorded in NOTICE.md.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const text = rel => readFileSync(join(root, rel), 'utf8')
const exists = rel => { try { return statSync(join(root, rel)).isFile() } catch { return false } }
const pkg = JSON.parse(text('package.json'))

// sha256 of the unmodified Apache-2.0 extracts from @openviking/dsh-memory-plugin@1.0.2.
const VENDOR = {
  'vendor/openviking/LICENSE': '4d1f5066d5b9623cc083f88af9fa11867eaebbd11c8d8115432234f155376e74',
  'vendor/openviking/decode.mjs': '98edfa0d93079ddde4097cad4aee71749e9d2e6325e857d04da1b8465a69d77c',
  'vendor/openviking/shared/batch-send.mjs': 'a1aee3286f69a2026e33c23d5234248072ccc57945f77c706b91e52948f0bebb',
  'vendor/openviking/shared/capture-utils.mjs': '61049424ed9269ab879caf23023334be8c09d27c1ea4e2a34288d385a98e0521',
  'vendor/openviking/shared/input-filters.mjs': '4162ac48f2f69ae66d92bbf78e06991d18c6cb3b5c82f4cf630a6bc928b3ded9',
  'vendor/openviking/shared/pending-queue.mjs': 'aa716d3ba0af527026237a6b6cc3f35638966311477f47e1d52f91e40fc9694e',
  'vendor/openviking/shared/retryable.mjs': 'b7c3accdb21dc30ef47461b6140aac0723cb0f5456d5e1f35b31bff6939258d8',
}

function packed(rel) {
  return (pkg.files ?? []).some(entry => {
    const clean = entry.replace(/\/$/, '')
    if (clean.includes('*')) return new RegExp(`^${clean.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`).test(rel)
    return rel === clean || rel.startsWith(`${clean}/`)
  })
}

function importsOf(rel) {
  const body = text(rel)
  const found = []
  for (const match of body.matchAll(/(?:from\s+|import\s*\()\s*'(\.[^']+)'/g)) found.push(match[1])
  return found
}

test('package metadata points at files that exist and ships what it declares', () => {
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'Apache-2.0')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(exists(pkg.main), 'main must exist')
  assert.ok(exists(pkg.dsh.bundle.patch.replace('./', '')), 'loader patch must exist')
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (target.includes('*')) {
      const dir = dirname(target.replace('./', ''))
      assert.ok(readdirSync(join(root, dir)).length > 0, `${key} matches no files`)
    } else {
      assert.ok(exists(target.replace('./', '')), `${key} points at a missing file`)
    }
  }
  const shipped = ['index.mjs', 'runtime.mjs', 'routing.mjs', 'client.mjs', 'provision.mjs', 'cordis.patch.yml',
    'locale/zh.json', 'locale/en.json', 'icon.svg', 'README.md', 'NOTICE.md', 'LICENSE',
    'examples/pilot.json', ...Object.keys(VENDOR)]
  for (const rel of shipped) {
    assert.ok(exists(rel), `${rel} is missing on disk`)
    assert.ok(packed(rel), `${rel} would be dropped from the tarball`)
  }
})

test('every shipped module resolves its own relative imports', () => {
  const walk = dir => readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
  const sources = walk('vendor/openviking').concat(['index.mjs', 'runtime.mjs', 'routing.mjs', 'client.mjs', 'provision.mjs'])
  for (const rel of sources) {
    for (const specifier of importsOf(rel)) {
      const target = resolve(dirname(join(root, rel)), specifier)
      assert.ok(statSync(target, { throwIfNoEntry: false })?.isFile(), `${rel} imports missing ${specifier}`)
    }
  }
})

test('loader patch inserts the same entry the module expects', () => {
  const patch = text('cordis.patch.yml')
  assert.match(patch, /- insert:/)
  assert.match(patch, /id:\s*dsbot-viking\b/)
  assert.match(patch, new RegExp(`name:\\s*'?${pkg.name.replace('/', '\\/')}'?`))
  assert.match(patch, /config:\s*\n\s*enabled:\s*false/)
  const index = text('index.mjs')
  assert.match(index, /export const name = 'dsbot-viking'/)
  assert.match(index, /if \(config\.enabled !== true\) return/)
})

test('both locales describe the plugin with the same keys', () => {
  const zh = JSON.parse(text('locale/zh.json'))
  const en = JSON.parse(text('locale/en.json'))
  assert.deepEqual(Object.keys(zh.meta).sort(), Object.keys(en.meta).sort())
  for (const body of [zh, en]) {
    assert.ok(body.meta.title.trim().length > 0)
    assert.ok(body.meta.description.trim().length > 0)
  }
})

test('vendored upstream extracts are byte-identical to 1.0.2 and stay self-contained', () => {
  for (const [rel, expected] of Object.entries(VENDOR)) {
    const actual = createHash('sha256').update(readFileSync(join(root, rel))).digest('hex')
    assert.equal(actual, expected, `${rel} drifted from the upstream extract`)
  }
  for (const rel of Object.keys(VENDOR).filter(path => path.endsWith('.mjs'))) {
    for (const specifier of importsOf(rel)) {
      const target = resolve(dirname(join(root, rel)), specifier)
      assert.ok(String(target).startsWith(join(root, 'vendor', 'openviking')), `${rel} reaches outside the vendor tree`)
    }
  }
})

test('the example config carries credential names, never values or real hosts', () => {
  const pilot = JSON.parse(text('examples/pilot.json'))
  assert.equal(pilot.enabled, false)
  assert.equal(pilot.ownerMode, 'host')
  assert.match(pilot.endpoint, /\.invalid$/)
  for (const bot of Object.values(pilot.bots)) {
    assert.match(bot.credential, /^[A-Z][A-Z0-9_]*$/)
    assert.ok(!('key' in bot) && !('token' in bot) && !('apiKey' in bot))
    assert.equal(bot.capture, false)
    assert.equal(bot.publish, false)
  }
})

test('shipped text carries no local absolute paths', () => {
  const files = ['index.mjs', 'runtime.mjs', 'routing.mjs', 'client.mjs', 'README.md', 'NOTICE.md', 'examples/pilot.json', 'cordis.patch.yml']
  for (const rel of files) assert.doesNotMatch(text(rel), /\/Users\/[^'"\s]+/, `${rel} leaks a local path`)
})