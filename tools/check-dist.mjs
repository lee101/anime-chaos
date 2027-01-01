// The publish artifact is a static game. Workshop code, credentials and jobs stay out.
import assert from 'node:assert/strict'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const files = new Set()
const allowed =
  /^(?:(?:index|studio)\.html|(?:aster|hero)\.vrm|audio\/[\w-]+\.mp3|maps\/[\w-]+\.webp|models\/[\w-]+\.(?:bin|webp)|assets\/[\w.-]+\.(?:js|css))$/
const privateMarker =
  /(?:SIMPLEXGEN|NETWRCK|MANIFOLDGEN)_API_KEY|chaos_art\.py|\/api\/(?:v1\/tools|v1\/vrm|ra2|service)\b|-----BEGIN [\w ]*PRIVATE KEY-----|anime-chaos-release-canary/i

function inspect(name) {
  const path = join('dist', name)
  const info = lstatSync(path)
  assert(!info.isSymbolicLink(), 'No symlinks in release')
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) inspect(name ? name + '/' + entry : entry)
    return
  }
  assert(info.isFile() && info.size && allowed.test(name), 'Unexpected or empty artifact: ' + name)
  const data = readFileSync(path)
  if (/\.(js|css|html)$/.test(name)) {
    assert(!privateMarker.test(data.toString('utf8')), 'Workshop or credential marker in ' + name)
  } else {
    assert(data.equals(readFileSync(join('public', name))), 'Copied asset changed: ' + name)
  }
  files.add(name)
}

inspect('')
for (const asset of [
  'index.html',
  'studio.html',
  'aster.vrm',
  'hero.vrm',
  'models/nacre.bin',
  'models/vesper.bin',
  'models/caldera.bin',
]) {
  assert(files.has(asset), 'Missing ' + asset)
}
for (const path of ['dist/index.html', 'dist/studio.html']) {
  assert(!/(?:src|href)="\//.test(readFileSync(path, 'utf8')), 'Site must run from a subpath')
}
console.log('Static release checks passed for ' + files.size + ' files.')
