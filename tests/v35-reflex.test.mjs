import test from 'node:test'
import assert from 'node:assert/strict'
import { estTokens } from '../src/util.js'
import {
  collectReflexHints,
  createReflexSessionState,
  formatReflexBlock,
  matchGlob,
} from '../src/reflex.js'
import {
  computeErrorSimHash,
  formatAntibodyHint,
  hammingDistance64,
  matchAntibody,
  normalizeErrorFrame,
  recordAntibody,
} from '../src/antibody.js'

function createMockAntibodyStore(initial = []) {
  const rows = new Map(initial.map(r => [r.id, { ...r }]))
  let clock = 1_800_000_000_000
  return {
    now: () => ++clock,
    listAntibodies: scope => [...rows.values()].filter(r => !scope || r.scope === scope),
    upsertAntibody: (scope, entry) => {
      rows.set(entry.id, { ...entry, scope })
      return entry
    },
    size: () => rows.size,
  }
}

// ---------------------------------------------------------------------------
// 1. matchGlob
// ---------------------------------------------------------------------------

test('matchGlob handles **, *, ?, and Windows slash normalization', () => {
  assert.equal(matchGlob('src/auth/jwt.ts', 'src/auth/*.ts'), true)
  assert.equal(matchGlob('src/auth/sub/jwt.ts', 'src/auth/*.ts'), false)
  assert.equal(matchGlob('src/auth/sub/jwt.ts', 'src/auth/**/*.ts'), true)
  assert.equal(matchGlob('src/auth/jwt.ts', 'src/auth/**/*.ts'), true)
  assert.equal(matchGlob('src\\auth\\sub\\jwt.ts', 'src/auth/**/*.ts'), true)
  assert.equal(matchGlob('./src/auth/jwt.ts', 'src/auth/*.ts'), true)
  assert.equal(matchGlob('src/a.js', 'src/?.js'), true)
  assert.equal(matchGlob('src/ab.js', 'src/?.js'), false)
  assert.equal(matchGlob('src/a/b.js', 'src/?.js'), false)
  assert.equal(matchGlob('README.md', '**/*.md'), true)
  assert.equal(matchGlob('docs/v3/spec.md', '**/*.md'), true)
  assert.equal(matchGlob('src/db/pool.ts', 'src/auth/**'), false)
  assert.equal(matchGlob('src/auth2/jwt.ts', 'src/auth/**'), false)
  assert.equal(matchGlob('src/auth/a/b.ts', 'src/auth/**'), true)
  assert.equal(matchGlob('src/auth', 'src/auth/**'), true)
  assert.equal(matchGlob('src/regex.(test)+[1].js', 'src/regex.(test)+[1].js'), true)
  assert.equal(matchGlob('', 'src/**'), false)
  assert.equal(matchGlob('src/a.js', ''), false)
})

// ---------------------------------------------------------------------------
// 2. collectReflexHints & formatReflexBlock
// ---------------------------------------------------------------------------

test('collectReflexHints filters to high-priority active non-guardrail nodes and sorts deterministically', () => {
  const nodes = [
    { id: 'n-low', scope: 's1', kind: 'progress', source: 'auto', claim: 'Routine note on src/auth/jwt.ts', paths_glob: 'src/auth/*.ts', q_value: 0.5, pin: 0, state: 'active' },
    { id: 'n-guard', scope: 's1', kind: 'constraint', claim: 'Already compiled guardrail for src/auth/jwt.ts', paths_glob: 'src/auth/*.ts', q_value: 0.99, pin: 1, compiled_guardrail: 1, state: 'active' },
    { id: 'n-retired', scope: 's1', kind: 'constraint', claim: 'Retired rule for src/auth/jwt.ts', paths_glob: 'src/auth/*.ts', q_value: 0.95, pin: 1, state: 'retired' },
    { id: 'n-superseded', scope: 's1', kind: 'constraint', claim: 'Superseded rule for src/auth/jwt.ts', paths_glob: 'src/auth/*.ts', q_value: 0.95, pin: 1, valid_to: 12345, state: 'active' },
    { id: 'n-q', scope: 's1', kind: 'decision', claim: 'Use RS256 keys in jwt.ts', paths_glob: 'src/auth/*.ts', q_value: 0.80, pin: 0, state: 'active' },
    { id: 'n-corr', scope: 's1', kind: 'decision', source: 'correction', claim: 'Never skip exp check in verifyJwtToken', q_value: 0.60, pin: 0, state: 'active' },
    { id: 'n-pin', scope: 's1', kind: 'decision', claim: 'Always rotate refresh tokens atomically', paths_glob: 'src/auth/**/*.ts', q_value: 0.70, pin: 1, state: 'active' },
  ]

  const hints = collectReflexHints(nodes, 's1', {
    paths: ['src/auth/jwt.ts'],
    symbols: ['verifyJwtToken'],
    maxItems: 5,
    maxTokens: 200,
  })

  assert.deepEqual(hints.map(h => h.id), ['n-pin', 'n-corr', 'n-q'])
})

test('collectReflexHints deduplicates within a session and increments firedCount', () => {
  const nodes = [
    { id: 'r-1', scope: 's1', kind: 'constraint', claim: 'Enforce pool max <= 32', paths_glob: 'src/db/*.ts', q_value: 0.92, pin: 1, state: 'active' },
    { id: 'r-2', scope: 's1', kind: 'decision', source: 'correction', claim: 'Always release client in finally', paths_glob: 'src/db/*.ts', q_value: 0.88, pin: 0, state: 'active' },
    { id: 'r-3', scope: 's1', kind: 'decision', claim: 'Prefer prepared statements in pool.ts', paths_glob: 'src/db/*.ts', q_value: 0.81, pin: 0, state: 'active' },
  ]

  const state = createReflexSessionState()
  assert.equal(state.firedCount, 0)
  assert.equal(state.shownInSession.size, 0)

  const first = collectReflexHints(nodes, 's1', { paths: ['src/db/pool.ts'], state })
  assert.deepEqual(first.map(h => h.id), ['r-1', 'r-2'])
  assert.equal(state.firedCount, 1)
  assert.deepEqual([...state.shownInSession], ['r-1', 'r-2'])

  const second = collectReflexHints(nodes, 's1', { paths: ['src/db/pool.ts'], state })
  assert.deepEqual(second.map(h => h.id), ['r-3'])
  assert.equal(state.firedCount, 2)

  const third = collectReflexHints(nodes, 's1', { paths: ['src/db/pool.ts'], state })
  assert.deepEqual(third, [])
  assert.equal(state.firedCount, 2)
})

test('collectReflexHints respects the 80-token budget and maxItems=2 cap', () => {
  const longClaim = 'Never bypass connection pool backpressure when flushing bulk writes across shards in production clusters during failover windows'
  const nodes = [
    { id: 'b-1', scope: 's1', kind: 'constraint', claim: longClaim, paths_glob: 'src/db/**/*.ts', q_value: 0.95, pin: 1, state: 'active' },
    { id: 'b-2', scope: 's1', kind: 'constraint', claim: longClaim, paths_glob: 'src/db/**/*.ts', q_value: 0.90, pin: 1, state: 'active' },
    { id: 'b-3', scope: 's1', kind: 'constraint', claim: 'Close idle pool sockets', paths_glob: 'src/db/**/*.ts', q_value: 0.85, pin: 0, state: 'active' },
  ]

  const hints = collectReflexHints(nodes, 's1', {
    paths: ['src/db/pool.ts'],
    maxItems: 2,
    maxTokens: 80,
  })
  const block = formatReflexBlock(hints)
  assert.ok(hints.length >= 1 && hints.length <= 2)
  assert.ok(estTokens(block) <= 80, `expected <= 80 tokens, got ${estTokens(block)}: ${block}`)
})

test('collectReflexHints supports branch filtering and Store-like interface with mentions()', () => {
  const rows = [
    { id: 'm-1', scope: 's1', kind: 'decision', claim: 'Use atomic rename for manifest writes', branch: '*', q_value: 0.86, pin: 0, state: 'active' },
    { id: 'm-2', scope: 's1', kind: 'constraint', claim: 'Feature flag must default off', branch: 'feat/x', q_value: 0.90, pin: 1, state: 'active' },
  ]
  const mentionMap = new Map([
    ['m-1', ['manifest', 'writemanifest']],
    ['m-2', ['writemanifest']],
  ])
  const mockStore = {
    graphEpoch: 1,
    maxNodes: 500,
    activeNodes: () => rows,
    mentions: () => mentionMap,
  }

  const mainHints = collectReflexHints(mockStore, 's1', { symbols: ['writeManifest'], branch: '*' })
  assert.deepEqual(mainHints.map(h => h.id), ['m-1'])

  const featHints = collectReflexHints(mockStore, 's1', { symbols: ['writeManifest'], branch: 'feat/x' })
  assert.deepEqual(featHints.map(h => h.id), ['m-2', 'm-1'])
})

test('formatReflexBlock returns empty string for empty hints and compact lines otherwise', () => {
  assert.equal(formatReflexBlock([]), '')
  assert.equal(formatReflexBlock(null), '')
  const out = formatReflexBlock([
    { id: 'n-1', kind: 'constraint', paths_glob: 'src/auth/*.ts', claim: 'Verify\nissuer claim', q_value: 0.92 },
  ])
  assert.equal(out, '[soul-reflex] src/auth/*.ts: Verify issuer claim (id:n-1, Q=0.92)')
})

// ---------------------------------------------------------------------------
// 3. normalizeErrorFrame, computeErrorSimHash, hammingDistance64
// ---------------------------------------------------------------------------

test('normalizeErrorFrame strips ANSI, line:col, hex addresses, timestamps, UUIDs, and temp paths', () => {
  const rawA = [
    '\x1b[31m2026-12-27T12:01:02.345Z TypeError: Cannot read properties of undefined (reading \'token\')\x1b[0m',
    '    req=550e8400-e29b-41d4-a716-446655440000 ptr=0x7fff5fbff8c0 pid=4321 128ms',
    '    at verifyJwt (/tmp/run-12345/src/auth/jwt.js:42:13)',
  ].join('\n')

  const rawB = [
    '\x1b[1;31m2026-12-28T09:59:59.999Z TypeError: Cannot read properties of undefined (reading \'token\')\x1b[0m',
    '    req=123e4567-e89b-12d3-a456-426614174000 ptr=0x0000deadbeef pid=9876 512ms',
    '    at verifyJwt (C:\\Users\\dev\\AppData\\Local\\Temp\\run-99999\\src\\auth\\jwt.js:188:27)',
  ].join('\n')

  const normA = normalizeErrorFrame(rawA)
  const normB = normalizeErrorFrame(rawB)
  assert.equal(normA, normB)
  assert.ok(!normA.includes('\x1b'))
  assert.ok(!normA.includes(':42:13'))
  assert.ok(!normA.includes('0x7fff'))
  assert.ok(!normA.includes('550e8400'))
  assert.ok(normA.includes('typeerror'))
  assert.ok(normA.includes('verifyjwt'))
})

test('computeErrorSimHash is stable across noisy runs and separates distinct errors', () => {
  const errA1 = '2026-12-27T10:00:01Z Error: SQLITE_BUSY: database is locked\n    at Store.recordNodes (src/store.js:612:19)'
  const errA2 = '2026-12-27T18:45:22Z Error: SQLITE_BUSY: database is locked\n    at Store.recordNodes (src/store.js:704:8)'
  const errB = 'SyntaxError: Unexpected token } in JSON at position 42\n    at parseConfig (src/config.js:19:5)'

  const hA1 = computeErrorSimHash(errA1)
  const hA2 = computeErrorSimHash(errA2)
  const hB = computeErrorSimHash(errB)

  assert.equal(typeof hA1.hi, 'number')
  assert.equal(typeof hA1.lo, 'number')
  assert.equal(hA1.hi, hA1.hi | 0)
  assert.equal(hA1.lo, hA1.lo | 0)
  assert.equal(hA1.hex.length, 16)
  assert.equal(typeof hA1.bigint, 'bigint')

  assert.equal(hammingDistance64(hA1.hi, hA1.lo, hA2.hi, hA2.lo), 0)
  const distAB = hammingDistance64(hA1.hi, hA1.lo, hB.hi, hB.lo)
  assert.ok(distAB >= 12, `expected distinct errors to be far apart, got distance ${distAB}`)
})

test('hammingDistance64 is exact on edge bit patterns', () => {
  assert.equal(hammingDistance64(0, 0, 0, 0), 0)
  assert.equal(hammingDistance64(-1, -1, 0, 0), 64)
  assert.equal(hammingDistance64(-1, 0, 0, 0), 32)
  assert.equal(hammingDistance64(0, -1, 0, 0), 32)
  assert.equal(hammingDistance64(0x55555555, 0x55555555, ~0x55555555, ~0x55555555), 64)
  assert.equal(hammingDistance64(0x80000000 | 0, 0x00000001, 0, 0), 2)
  assert.equal(hammingDistance64(0x12345678, 0x9abcdef0 | 0, 0x12345679, 0x9abcdef1 | 0), 2)
})

// ---------------------------------------------------------------------------
// 4. recordAntibody, matchAntibody, formatAntibodyHint
// ---------------------------------------------------------------------------

test('recordAntibody creates new entries and reinforces nearby matches on the same pathsGlob', () => {
  const store = createMockAntibodyStore()
  const err1 = '2026-12-27T01:00:00Z Error: ECONNREFUSED 127.0.0.1:5432\n    at connectPool (src/db/pool.js:40:12)'
  const err2 = '2026-12-27T02:30:00Z Error: ECONNREFUSED 127.0.0.1:5432\n    at connectPool (src/db/pool.js:55:4)'

  const first = recordAntibody(store, 's1', {
    errorText: err1,
    rootCause: 'Postgres container not started',
    fixRecipe: 'Run docker compose up -d postgres',
    pathsGlob: 'src/db/*.js',
    gitSha: 'abc123',
    qValue: 0.85,
  })
  assert.equal(first.reinforced, false)
  assert.equal(first.hits, 1)
  assert.equal(store.size(), 1)

  const second = recordAntibody(store, 's1', {
    errorText: err2,
    rootCause: 'Duplicate description',
    fixRecipe: 'Start local postgres service before tests',
    pathsGlob: 'src/db/*.js',
    qValue: 0.90,
  })
  assert.equal(second.reinforced, true)
  assert.equal(second.id, first.id)
  assert.equal(second.hits, 2)
  assert.equal(second.fix_recipe, 'Start local postgres service before tests')
  assert.equal(second.q_value, 0.90)
  assert.equal(store.size(), 1)

  // Different pathsGlob creates a distinct antibody instead of merging.
  const third = recordAntibody(store, 's1', {
    errorText: err2,
    rootCause: 'Redis port closed',
    fixRecipe: 'Start redis-server',
    pathsGlob: 'src/cache/*.js',
  })
  assert.equal(third.reinforced, false)
  assert.equal(store.size(), 2)
})

test('matchAntibody ranks by distance ASC, pathMatch boost, q_value DESC, hits DESC', () => {
  const err = 'TypeError: pool.connect is not a function\n    at runQuery (src/db/client.js:22:7)'
  const sig = computeErrorSimHash(err)
  const list = [
    { id: 'ab-far', err_sig_hi: sig.hi ^ 0b111, err_sig_lo: sig.lo, paths_glob: 'src/db/*.js', root_cause: 'far', fix_recipe: 'f1', q_value: 0.99, hits: 50 },
    { id: 'ab-lowq', err_sig_hi: sig.hi, err_sig_lo: sig.lo, paths_glob: 'src/other/*.js', root_cause: 'other path', fix_recipe: 'f2', q_value: 0.95, hits: 10 },
    { id: 'ab-path', err_sig_hi: sig.hi, err_sig_lo: sig.lo, paths_glob: 'src/db/*.js', root_cause: 'exact path', fix_recipe: 'f3', q_value: 0.85, hits: 2 },
    { id: 'ab-miss', err_sig_hi: sig.hi ^ 0xff, err_sig_lo: sig.lo, paths_glob: 'src/db/*.js', root_cause: 'too far', fix_recipe: 'f4', q_value: 0.99, hits: 99 },
  ]

  const matches = matchAntibody(list, 's1', err, {
    paths: ['src/db/client.js'],
    maxDistance: 4,
    limit: 5,
  })
  assert.deepEqual(matches.map(m => m.id), ['ab-path', 'ab-lowq', 'ab-far'])
  assert.equal(matches[0].distance, 0)
  assert.equal(matches[0].pathMatch, true)

  const hint = formatAntibodyHint(matches[0])
  assert.equal(hint, '[soul-antibody] (dist=0, Q=0.85) exact path -> Fix: f3')
  assert.equal(formatAntibodyHint(null), '')
})
