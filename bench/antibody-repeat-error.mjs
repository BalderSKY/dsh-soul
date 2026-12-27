/**
 * Benchmark: 64-bit SimHash Error Antibody Scan (`bench/antibody-repeat-error.mjs`)
 *
 * Measures:
 *   1. Scan latency over 10,000 antibodies p50 / p95 / max (target: < 0.30 ms)
 *   2. Exact recall accuracy on noisy repeat errors (timestamps, ANSI, line:col, UUIDs, temp paths)
 *   3. False-positive rate on unrelated error signatures
 *
 * Run:
 *   node bench/antibody-repeat-error.mjs
 */

import { performance } from 'node:perf_hooks'
import {
  computeErrorSimHash,
  formatAntibodyHint,
  matchAntibody,
} from '../src/antibody.js'

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b)
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

// Deterministic PRNG (mulberry32) for reproducible benchmarks.
function makeRng(seed = 0x5f3759df) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0)
  }
}

const KNOWN_ERRORS = [
  {
    id: 'ab-sqlite-busy',
    paths_glob: 'src/store.js',
    root_cause: 'Concurrent writer without WAL busy_timeout',
    fix_recipe: 'Enable PRAGMA busy_timeout=5000 and journal_mode=WAL',
    base: 'Error: SQLITE_BUSY: database is locked\n    at Store.recordNodes (src/store.js:612:19)',
    noisy: '\x1b[31m2026-12-27T14:22:11.981Z Error: SQLITE_BUSY: database is locked\x1b[0m\n    req=550e8400-e29b-41d4-a716-446655440000 0x7fff1234abcd\n    at Store.recordNodes (/tmp/ci-9876/src/store.js:704:8)',
  },
  {
    id: 'ab-econnrefused',
    paths_glob: 'src/db/*.js',
    root_cause: 'Postgres service not listening on localhost:5432',
    fix_recipe: 'Start postgres service before running integration suite',
    base: 'Error: connect ECONNREFUSED 127.0.0.1:5432\n    at TCPConnectWrap.afterConnect (src/db/pool.js:42:11)',
    noisy: '2026-12-28T03:09:45.100Z Error: connect ECONNREFUSED 127.0.0.1:5432\n    pid=22145 310ms\n    at TCPConnectWrap.afterConnect (C:\\Users\\ci\\AppData\\Local\\Temp\\run-42\\src\\db\\pool.js:98:4)',
  },
  {
    id: 'ab-jwt-undef',
    paths_glob: 'src/auth/*.ts',
    root_cause: 'Missing Authorization header parsed without null guard',
    fix_recipe: 'Return 401 before invoking verifyJwtToken on empty header',
    base: 'TypeError: Cannot read properties of undefined (reading \'split\')\n    at extractBearer (src/auth/jwt_helper.ts:18:24)',
    noisy: '\x1b[1;31m2026-12-27T21:11:00.004Z TypeError: Cannot read properties of undefined (reading \'split\')\x1b[0m\n    ptr=0xdeadbeef\n    at extractBearer (src/auth/jwt_helper.ts:31:9)',
  },
  {
    id: 'ab-enoent-manifest',
    paths_glob: 'src/build/*.js',
    root_cause: 'Manifest read executed before build artifact directory created',
    fix_recipe: 'Call mkdirSync(dir, { recursive: true }) before reading manifest',
    base: 'Error: ENOENT: no such file or directory, open \'dist/manifest.json\'\n    at loadManifest (src/build/bundle.js:88:12)',
    noisy: '2026-12-27T08:00:00Z Error: ENOENT: no such file or directory, open \'dist/manifest.json\'\n    uuid=123e4567-e89b-12d3-a456-426614174000\n    at loadManifest (src/build/bundle.js:112:3)',
  },
]

const UNRELATED_ERRORS = [
  'RangeError: Maximum call stack size exceeded\n    at recurse (src/parser/ast.js:12:3)',
  'SyntaxError: Unexpected end of JSON input\n    at JSON.parse (src/config/loader.js:7:1)',
  'AssertionError: expected 404 to equal 200\n    at testHealth (tests/http.test.mjs:33:10)',
  'Error: ERR_MODULE_NOT_FOUND Cannot find package \'zod\'\n    at resolve (src/cli/main.js:1:1)',
]

const rng = makeRng()
const DB_SIZE = 10_000
const antibodies = []

for (let i = 0; i < DB_SIZE - KNOWN_ERRORS.length; i++) {
  antibodies.push({
    id: `noise-${i}`,
    scope: 'bench',
    err_sig_hi: rng() | 0,
    err_sig_lo: rng() | 0,
    paths_glob: i % 3 === 0 ? 'src/other/*.js' : null,
    root_cause: `Noise cause ${i}`,
    fix_recipe: `Noise fix ${i}`,
    q_value: 0.5 + ((i % 5) * 0.08),
    hits: 1 + (i % 7),
  })
}

for (const k of KNOWN_ERRORS) {
  const sig = computeErrorSimHash(k.base)
  antibodies.push({
    id: k.id,
    scope: 'bench',
    err_sig_hi: sig.hi,
    err_sig_lo: sig.lo,
    paths_glob: k.paths_glob,
    root_cause: k.root_cause,
    fix_recipe: k.fix_recipe,
    q_value: 0.90,
    hits: 3,
  })
}

// Warmup
for (let i = 0; i < 50; i++) {
  matchAntibody(antibodies, 'bench', KNOWN_ERRORS[i % KNOWN_ERRORS.length].noisy, { maxDistance: 4, limit: 1 })
}

// Benchmark 500 scans across 10,000 antibodies
const iterations = 500
const samples = []
let tp = 0
for (let i = 0; i < iterations; i++) {
  const target = KNOWN_ERRORS[i % KNOWN_ERRORS.length]
  const t0 = performance.now()
  const res = matchAntibody(antibodies, 'bench', target.noisy, {
    paths: [target.paths_glob.replace('*', 'file')],
    maxDistance: 4,
    limit: 1,
  })
  samples.push(performance.now() - t0)
  if (res.length && res[0].id === target.id) tp++
}

let fp = 0
for (const u of UNRELATED_ERRORS) {
  const res = matchAntibody(antibodies, 'bench', u, { maxDistance: 4, limit: 1 })
  if (res.length) fp++
}

const p50 = percentile(samples, 50)
const p95 = percentile(samples, 95)
const max = Math.max(...samples)
const sampleHint = formatAntibodyHint(matchAntibody(antibodies, 'bench', KNOWN_ERRORS[0].noisy, { paths: ['src/store.js'] })[0])

console.log(`=== Bench: Antibody Repeat Error Scan (${DB_SIZE} antibodies, ${iterations} scans) ===`)
console.log(`scan p50:               ${p50.toFixed(4)} ms`)
console.log(`scan p95:               ${p95.toFixed(4)} ms  (target < 0.30 ms)`)
console.log(`scan max:               ${max.toFixed(4)} ms`)
console.log(`noisy repeat hit rate:  ${((tp / iterations) * 100).toFixed(1)}% (${tp}/${iterations})`)
console.log(`unrelated false pos:    ${((fp / UNRELATED_ERRORS.length) * 100).toFixed(1)}% (${fp}/${UNRELATED_ERRORS.length})`)
console.log(`sample hint:            ${sampleHint}`)
