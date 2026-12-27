import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  EMBEDDING_DIM,
  cosineSimilarity,
  createEmbedder,
  localHashEmbed,
  normalizeVec,
} from '../src/embedder.js'
import { GngTopology } from '../src/gng.js'
import {
  packSubmodularL0,
  pprNormalizedEntropy,
  shouldAbstainPpr,
} from '../src/submodular.js'

function vecNorm(v) {
  let s = 0
  for (let i = 0; i < v.length; i++) s += v[i] * v[i]
  return Math.sqrt(s)
}

function makeMockGngStore() {
  const units = new Map()
  const edges = new Map()
  const bKey = (scope, branchId) => `${scope}\0${branchId}`
  return {
    units,
    edges,
    getGngUnits(scope, branchId = '*') {
      const m = units.get(bKey(scope, branchId))
      if (!m) return []
      return [...m.values()].filter(u => !u.tombstone).map(u => ({ ...u }))
    },
    upsertGngUnit(scope, branchId = '*', unit) {
      const k = bKey(scope, branchId)
      if (!units.has(k)) units.set(k, new Map())
      units.get(k).set(unit.id, { ...unit, vector: Buffer.from(unit.vector.buffer, unit.vector.byteOffset, unit.vector.byteLength) })
    },
    getGngEdges(scope, branchId = '*') {
      const m = edges.get(bKey(scope, branchId))
      if (!m) return []
      return [...m.values()].filter(e => !e.tombstone).map(e => ({ ...e }))
    },
    upsertGngEdge(scope, branchId = '*', edge) {
      const k = bKey(scope, branchId)
      if (!edges.has(k)) edges.set(k, new Map())
      edges.get(k).set(`${edge.sourceId}\0${edge.targetId}`, { ...edge })
    },
  }
}

// ---------------------------------------------------------------------------
// 1. src/embedder.js
// ---------------------------------------------------------------------------

test('localHashEmbed is deterministic, 128d, L2-normalized, and semantically grouped', () => {
  assert.equal(EMBEDDING_DIM, 128)
  const empty = localHashEmbed('')
  assert.equal(empty.length, 128)
  assert.equal(vecNorm(empty), 0)

  const a1 = localHashEmbed('PostgreSQL 连接池上限设置为 20，src/db/pool.js 负责管理')
  const a2 = localHashEmbed('PostgreSQL 连接池上限设置为 20，src/db/pool.js 负责管理')
  assert.ok(a1 instanceof Float32Array)
  assert.equal(a1.length, 128)
  assert.deepEqual(Array.from(a1), Array.from(a2))
  assert.ok(Math.abs(vecNorm(a1) - 1) < 1e-5, `expected unit norm, got ${vecNorm(a1)}`)

  const similar = localHashEmbed('Postgres 连接池配置在 src/db/pool.js，maxPool 限制为 20')
  const unrelated = localHashEmbed('CSS Tailwind 渐变按钮动画圆角与阴影配色方案')
  const simRelated = cosineSimilarity(a1, similar)
  const simUnrelated = cosineSimilarity(a1, unrelated)
  assert.ok(simRelated > simUnrelated + 0.15, `expected related (${simRelated}) >> unrelated (${simUnrelated})`)

  // normalizeVec handles plain arrays and zero/NaN values cleanly.
  const n = normalizeVec([3, 4])
  assert.ok(n instanceof Float32Array)
  assert.ok(Math.abs(n[0] - 0.6) < 1e-5 && Math.abs(n[1] - 0.8) < 1e-5)
  assert.equal(vecNorm(normalizeVec([NaN, Infinity, 0])), 0)
  assert.equal(cosineSimilarity(null, a1), 0)
})

test('createEmbedder supports local-hash, custom fn/object, and HTTP fallback', async () => {
  const local = createEmbedder()
  assert.equal(local.mode, 'local-hash')
  assert.equal(local.dim, 128)
  const syncVec = local.embedSync('auth token rotation in src/auth.js')
  const asyncVec = await local.embed('auth token rotation in src/auth.js')
  assert.deepEqual(Array.from(syncVec), Array.from(asyncVec))

  // Custom function success and failure fallback
  const fnOk = createEmbedder(async () => [3, 4, 0])
  assert.equal(fnOk.mode, 'custom')
  const okVec = await fnOk.embed('hello')
  assert.equal(okVec.length, 3)
  assert.ok(Math.abs(vecNorm(okVec) - 1) < 1e-5)

  const fnFail = createEmbedder(async () => { throw new Error('boom') })
  const fbVec = await fnFail.embed('fallback query')
  assert.deepEqual(Array.from(fbVec), Array.from(localHashEmbed('fallback query')))

  // Custom object
  const objEmb = createEmbedder({
    mode: 'mock-obj',
    dim: 4,
    embedSync: () => [0, 2, 0, 0],
    embed: async () => [0, 0, 5, 0],
  })
  assert.equal(objEmb.mode, 'mock-obj')
  assert.ok(Math.abs(objEmb.embedSync('x')[1] - 1) < 1e-5)
  assert.ok(Math.abs((await objEmb.embed('x'))[2] - 1) < 1e-5)

  // HTTP endpoint fallback on unreachable port (fast timeout)
  const httpEmb = createEmbedder({
    endpoint: 'http://127.0.0.1:1',
    provider: 'ollama',
    timeoutMs: 120,
  })
  assert.equal(httpEmb.mode, 'ollama')
  const httpFb = await httpEmb.embed('air-gapped fallback')
  assert.equal(httpFb.length, 128)
  assert.deepEqual(Array.from(httpFb), Array.from(localHashEmbed('air-gapped fallback')))
})

// ---------------------------------------------------------------------------
// 2. src/gng.js
// ---------------------------------------------------------------------------

test('GngTopology grows, splits, ranks topLobes, and summarizes with in-memory adapter', () => {
  const gng = new GngTopology({}, { maxUnits: 8, splitInterval: 4, maxAge: 10 })
  assert.equal(gng.usingMemoryAdapter, true)

  const authVecs = [
    localHashEmbed('JWT auth login verify src/auth/jwt.js'),
    localHashEmbed('OAuth session token refresh src/auth/session.js'),
    localHashEmbed('RBAC permission middleware src/auth/rbac.js'),
  ]
  const dbVecs = [
    localHashEmbed('PostgreSQL pool migration index src/db/pool.js'),
    localHashEmbed('SQLite WAL vacuum checkpoint src/db/store.js'),
    localHashEmbed('Redis cache lock TTL src/db/cache.js'),
  ]

  const assignedAuth = authVecs.map(v => gng.assignLobe('proj', '*', v, ['auth', 'jwt']))
  const assignedDb = dbVecs.map(v => gng.assignLobe('proj', '*', v, ['db', 'pool']))
  assert.ok(assignedAuth.every(Boolean))
  assert.ok(assignedDb.every(Boolean))

  // Feed additional divergent points to trigger periodic split.
  const uiVecs = [
    localHashEmbed('React canvas drag resize animation src/ui/canvas.tsx'),
    localHashEmbed('CSS grid responsive dark theme src/ui/theme.css'),
    localHashEmbed('WebGL shader bloom particle fps src/ui/render.ts'),
    localHashEmbed('Tailwind button modal focus aria src/ui/modal.tsx'),
  ]
  let sawSplit = false
  let lastCount = 0
  for (const v of [...authVecs, ...dbVecs, ...uiVecs]) {
    const res = gng.observe('proj', '*', v, ['ui', 'canvas'])
    if (res.splitCreated) sawSplit = true
    lastCount = res.unitCount
  }
  assert.ok(sawSplit, 'expected GNG to split into additional lobes')
  assert.ok(lastCount >= 3, `expected >= 3 lobes, got ${lastCount}`)

  const top = gng.topLobes('proj', '*', localHashEmbed('JWT login src/auth/jwt.js'), 2)
  assert.equal(top.length, 2)
  assert.ok(top[0].score >= top[1].score)
  assert.ok(typeof top[0].id === 'string' && typeof top[0].label === 'string')
  assert.ok(typeof top[0].memberCount === 'number')

  const authLobe = top[0].id
  const otherLobe = top[1].id
  assert.notEqual(authLobe, otherLobe)

  const nodes = [
    { id: 'n1', lobe_id: authLobe, claim: 'JWT auth expires in 15m', pin: 1, q_value: 0.9 },
    { id: 'n2', lobe_id: authLobe, claim: 'Session refresh rotates token', pin: 0, q_value: 0.8 },
    { id: 'n3', lobe_id: otherLobe, claim: 'Postgres pool max is 20', pin: 0, q_value: 0.7 },
    { id: 'n4', lobe_id: otherLobe, claim: 'Archived old rule', state: 'retired' },
  ]
  const memberSet = gng.lobeNodeIds(nodes, [authLobe])
  assert.deepEqual([...memberSet].sort(), ['n1', 'n2'])

  const summaries = gng.lobeSummaries('proj', '*', nodes, { maxPerLobe: 1 })
  assert.equal(summaries.length, 2)
  const authSummary = summaries.find(s => s.lobeId === authLobe)
  assert.ok(authSummary)
  assert.equal(authSummary.nodeCount, 2)
  assert.equal(authSummary.sampleClaims.length, 1)
  assert.equal(authSummary.sampleClaims[0], 'JWT auth expires in 15m')
  const otherSummary = summaries.find(s => s.lobeId === otherLobe)
  assert.equal(otherSummary.nodeCount, 1)
})

test('GngTopology persists cleanly through a mock store with Buffer vectors and branch isolation', () => {
  const store = makeMockGngStore()
  const gng = new GngTopology(store, { splitInterval: 3 })
  assert.equal(gng.usingMemoryAdapter, false)

  const v1 = localHashEmbed('database connection pool postgres')
  const v2 = localHashEmbed('frontend css layout flexbox')
  const r1 = gng.observe('proj', 'main', v1, ['db'])
  const r2 = gng.observe('proj', 'main', v2, ['ui'])
  assert.notEqual(r1.lobeId, r2.lobeId)
  assert.equal(r2.unitCount, 2)

  // Branch isolation: feat branch starts empty.
  assert.deepEqual(gng.topLobes('proj', 'feat', v1, 2), [])
  const topMain = gng.topLobes('proj', 'main', v1, 1)
  assert.equal(topMain.length, 1)
  assert.equal(topMain[0].id, r1.lobeId)
  assert.ok(topMain[0].score > 0.7)
})

// ---------------------------------------------------------------------------
// 3. src/submodular.js
// ---------------------------------------------------------------------------

test('packSubmodularL0 enforces AGENTS.md dedup, diversity, pinShare, budget, and determinism', () => {
  const agentsText = [
    '# Project Rules',
    '- Never commit API keys or private tokens to git history',
    '- Always run node --test before pushing to main',
  ].join('\n')

  const candidates = [
    // Exact/near AGENTS.md duplicates -> must be skipped
    { id: 'dup1', claim: 'Never commit API keys or private tokens to git history', utility: 2.0 },
    { id: 'dup2', claim: 'Always run node --test before pushing to main branch', utility: 1.8 },
    // Pinned constraints
    { id: 'p1', claim: 'PostgreSQL pool size must stay below 20 connections', kind: 'constraint', pin: 1, utility: 1.5 },
    { id: 'p2', claim: 'SQLite uses WAL mode with synchronous NORMAL', kind: 'constraint', pin: 1, utility: 1.4 },
    // Redundant cluster around Redis
    { id: 'r1', claim: 'Redis distributed lock timeout is 5000ms for checkout', utility: 1.0 },
    { id: 'r2', claim: 'Redis distributed lock timeout is 5000ms for checkout service', utility: 0.99 },
    { id: 'r3', claim: 'Redis distributed lock timeout is 5000ms during checkout flow', utility: 0.98 },
    // Distinct topic
    { id: 'o1', claim: 'GraphQL pagination enforces cursor limit of 50 items', utility: 0.95 },
    { id: 'o2', claim: 'Canvas WebGL renderer caps pixel ratio at 2.0 on retina displays', utility: 0.92 },
  ]

  const res1 = packSubmodularL0(candidates, { budgetTokens: 120, agentsText, lambda: 0.5, pinShare: 0.6 })
  const res2 = packSubmodularL0([...candidates].reverse(), { budgetTokens: 120, agentsText, lambda: 0.5, pinShare: 0.6 })

  assert.equal(res1.skippedAgentsDup, 2)
  assert.ok(res1.spentTokens <= 120)
  assert.ok(res1.coverage > 0 && res1.coverage <= 1)

  // Deterministic across input permutations
  assert.deepEqual(res1.selected.map(c => c.id), res2.selected.map(c => c.id))
  assert.equal(res1.spentTokens, res2.spentTokens)

  const ids = res1.selected.map(c => c.id)
  assert.ok(!ids.includes('dup1') && !ids.includes('dup2'))
  assert.ok(ids.includes('p1') && ids.includes('p2'), 'pinned constraints should be prioritized')
  // Diversity: distinct topics (o1, o2) are picked before near-duplicate Redis entries (r2, r3).
  const firstRedis = ids.findIndex(id => id.startsWith('r'))
  const secondRedis = ids.findIndex((id, i) => i > firstRedis && id.startsWith('r'))
  assert.ok(firstRedis >= 0 && secondRedis > ids.indexOf('o1') && secondRedis > ids.indexOf('o2'),
    `expected distinct topics before duplicate Redis cluster, got ids=${ids.join(',')}`)
})

test('packSubmodularL0 packs 500 candidates cleanly under tight latency budget', () => {
  const topics = ['postgres', 'redis', 'graphql', 'sqlite', 'canvas', 'oauth', 'worker', 'docker', 'metrics', 'billing']
  const candidates = Array.from({ length: 500 }, (_, i) => {
    const t = topics[i % topics.length]
    return {
      id: `c_${String(i).padStart(4, '0')}`,
      claim: `${t} module rule variant ${i % 17} handles retry timeout and schema validation`,
      utility: 0.5 + (i % 10) * 0.05,
      pin: i % 50 === 0 ? 1 : 0,
    }
  })

  // Warm up JIT once, then measure median of 3 runs.
  packSubmodularL0(candidates, { budgetTokens: 550 })
  const times = []
  let out
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now()
    out = packSubmodularL0(candidates, { budgetTokens: 550 })
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  assert.ok(out.selected.length > 0)
  assert.ok(out.spentTokens <= 550)
  assert.ok(times[1] < 25, `expected fast packing on 500 candidates, median=${times[1].toFixed(2)}ms`)
})

test('pprNormalizedEntropy and shouldAbstainPpr detect uniform noise vs sharp signal', () => {
  assert.equal(pprNormalizedEntropy([]), 1)
  assert.equal(pprNormalizedEntropy([0.8]), 0)
  assert.ok(Math.abs(pprNormalizedEntropy([1, 1, 1, 1]) - 1) < 1e-9)
  assert.ok(pprNormalizedEntropy([0.9, 0.05, 0.05]) < 0.45)

  // Map and plain object inputs
  assert.ok(Math.abs(pprNormalizedEntropy(new Map([['a', 1], ['b', 1], ['c', 1]])) - 1) < 1e-9)
  assert.ok(Math.abs(pprNormalizedEntropy({ a: 2, b: 2 }) - 1) < 1e-9)

  const emptyGate = shouldAbstainPpr([])
  assert.equal(emptyGate.abstain, true)
  assert.equal(emptyGate.reason, 'empty')

  const smallGate = shouldAbstainPpr([0.5, 0.5], { minCount: 3 })
  assert.equal(smallGate.abstain, false)
  assert.equal(smallGate.reason, 'below_min_count')

  const flatGate = shouldAbstainPpr([0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1])
  assert.equal(flatGate.abstain, true)
  assert.equal(flatGate.reason, 'high_entropy')

  const sharpGate = shouldAbstainPpr([0.7, 0.1, 0.08, 0.06, 0.06])
  assert.equal(sharpGate.abstain, false)
  assert.equal(sharpGate.reason, 'confident')
  assert.ok(sharpGate.topMass > 0.65)
})
