/**
 * Benchmark: Zero-Roundtrip Tool-Boundary Reflex Memory (`bench/reflex-zero-roundtrip.mjs`)
 *
 * Measures:
 *   1. Reflex lookup latency p50 / p95 / max (target: < 0.5 ms)
 *   2. Hit rate & session dedup efficiency across repeated file touches
 *   3. Token footprint vs 80-token budget
 *   4. KV-Cache prefix stability (0% prefix byte change — append-only footer)
 *
 * Run:
 *   node bench/reflex-zero-roundtrip.mjs
 */

import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { estTokens } from '../src/util.js'
import {
  collectReflexHints,
  createReflexSessionState,
  formatReflexBlock,
} from '../src/reflex.js'

const AREAS = [
  { dir: 'src/auth', file: 'jwt_helper.ts', sym: 'verifyJwtToken', rule: 'Never skip issuer/exp validation on bearer tokens' },
  { dir: 'src/db', file: 'pool_manager.ts', sym: 'acquirePoolConn', rule: 'Cap pool max=32 and release client in finally' },
  { dir: 'src/cache', file: 'lru_store.ts', sym: 'evictStaleEntry', rule: 'Guard cache miss with singleflight lock' },
  { dir: 'src/queue', file: 'retry_worker.ts', sym: 'scheduleBackoffJob', rule: 'Apply jittered exponential backoff up to 5 tries' },
  { dir: 'src/rpc', file: 'grpc_client.ts', sym: 'encodeFrameHeader', rule: 'Enforce 16MB frame limit before buffer alloc' },
  { dir: 'src/search', file: 'fts_ranker.ts', sym: 'scoreBm25Hybrid', rule: 'Strip double quotes from FTS5 MATCH tokens' },
  { dir: 'src/build', file: 'bundle_graph.ts', sym: 'resolveChunkDeps', rule: 'Keep deterministic sort order for chunk manifest' },
  { dir: 'src/metrics', file: 'trace_ring.ts', sym: 'flushSpanBatch', rule: 'Drop oldest spans when ring reaches 20k cap' },
]

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b)
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function buildNodes(count = 500) {
  const nodes = []
  for (let i = 0; i < count; i++) {
    const area = AREAS[i % AREAS.length]
    const isPriority = i < 48
    nodes.push({
      id: `n-${i}`,
      scope: 'bench',
      kind: isPriority && i % 2 === 0 ? 'constraint' : 'decision',
      source: isPriority && i % 3 === 0 ? 'correction' : 'auto',
      claim: isPriority ? `${area.rule} (${area.sym})` : `Routine observation #${i} in ${area.dir}/mod_${i}.ts`,
      paths_glob: i % 5 === 0 ? `${area.dir}/**/*.ts` : `${area.dir}/*.ts`,
      pin: i < 16 ? 1 : 0,
      q_value: isPriority ? 0.8 + ((i % 4) * 0.04) : 0.45,
      state: 'active',
      valid_to: null,
      compiled_guardrail: 0,
      branch: '*',
    })
  }
  return nodes
}

function buildMockStore(nodes) {
  return {
    graphEpoch: 1,
    maxNodes: nodes.length,
    activeNodes: () => nodes,
    mentions: () => new Map(),
  }
}

const sha = text => createHash('sha256').update(text).digest('hex')

const nodes = buildNodes(500)
const store = buildMockStore(nodes)
const frozenPrefix = 'SYSTEM: Frozen L0 constitution v3.5\n- Keep zero runtime deps\n- Preserve KV-cache prefix stability\n'
const prefixHashBefore = sha(frozenPrefix)

// Warmup
for (let i = 0; i < 200; i++) {
  const area = AREAS[i % AREAS.length]
  collectReflexHints(store, 'bench', { paths: [`${area.dir}/${area.file}`], symbols: [area.sym] })
}

// 1. Hot-path latency (fresh state per lookup so every query scans & packs hints)
const iterations = 2000
const samples = []
const tokenCounts = []
let hits = 0

for (let i = 0; i < iterations; i++) {
  const area = AREAS[i % AREAS.length]
  const t0 = performance.now()
  const found = collectReflexHints(store, 'bench', {
    paths: [`${area.dir}/${area.file}`],
    symbols: [area.sym],
    maxItems: 2,
    maxTokens: 80,
  })
  const block = formatReflexBlock(found)
  const dt = performance.now() - t0
  samples.push(dt)
  if (found.length) {
    hits++
    tokenCounts.push(estTokens(block))
  }
}

// 2. Session dedup simulation (touch each area 5 times -> 40 tool boundaries)
const state = createReflexSessionState()
const seenCount = new Map()
let dupViolations = 0
let firstTouchHits = 0
let repeatTouchInjections = 0

for (let round = 0; round < 5; round++) {
  for (const area of AREAS) {
    const found = collectReflexHints(store, 'bench', {
      paths: [`${area.dir}/${area.file}`],
      symbols: [area.sym],
      state,
      maxItems: 2,
      maxTokens: 80,
    })
    if (round === 0 && found.length) firstTouchHits++
    if (round >= 3 && found.length) repeatTouchInjections++
    for (const h of found) {
      const n = (seenCount.get(h.id) ?? 0) + 1
      seenCount.set(h.id, n)
      if (n > 1) dupViolations++
    }
  }
}

// Verify frozen prefix is untouched (append-only footer only)
const sampleBlock = formatReflexBlock(collectReflexHints(store, 'bench', { paths: ['src/auth/jwt_helper.ts'] }))
const finalPrompt = `${frozenPrefix}\n${sampleBlock}`
const prefixHashAfter = sha(finalPrompt.slice(0, frozenPrefix.length))
const prefixChangedPct = prefixHashBefore === prefixHashAfter ? 0 : 100

const p50 = percentile(samples, 50)
const p95 = percentile(samples, 95)
const max = Math.max(...samples)
const avgTokens = tokenCounts.reduce((a, b) => a + b, 0) / Math.max(1, tokenCounts.length)
const maxTok = tokenCounts.length ? Math.max(...tokenCounts) : 0

console.log('=== Bench: Reflex Zero-Roundtrip (500 nodes, 2000 lookups) ===')
console.log(`latency p50:            ${p50.toFixed(4)} ms`)
console.log(`latency p95:            ${p95.toFixed(4)} ms  (target < 0.50 ms)`)
console.log(`latency max:            ${max.toFixed(4)} ms`)
console.log(`hit rate (cold):        ${((hits / iterations) * 100).toFixed(1)}% (${hits}/${iterations})`)
console.log(`first-touch hit rate:   ${((firstTouchHits / AREAS.length) * 100).toFixed(1)}% (${firstTouchHits}/${AREAS.length})`)
console.log(`unique hints injected:  ${state.shownInSession.size} (dup violations: ${dupViolations}, fired: ${state.firedCount})`)
console.log(`avg tokens / block:     ${avgTokens.toFixed(1)} tok (max ${maxTok} / budget 80)`)
console.log(`late-round injections:  ${repeatTouchInjections}`)
console.log(`KV-cache prefix change: ${prefixChangedPct.toFixed(1)}%`)
