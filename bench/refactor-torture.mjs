/**
 * dsh-soul v3.5 "Refactor Torture Test" Benchmark
 *
 * Adapted from dsh-neuro-spore/bench/refactor-torture.mjs, measuring:
 *   1. Post-refactor stale rule quarantine + 2-hop stressed wave (0 quarantined leaked, downstream warned).
 *   2. Unrelated-line symbol edits vs target-symbol edits (0% false stale on unrelated edits).
 *   3. Working-frame dead_end survival through compaction (100% preserved within 250 tokens).
 */

import { performance } from 'node:perf_hooks'
import { Store } from '../src/store.js'
import { estTokens } from '../src/util.js'
import {
  isGuardedConflict,
  propagateSelfHealWave,
  formatStressedPrefix,
} from '../src/healer.js'
import {
  DEFAULT_MAX_FRAME_TOKENS,
  emptyWorkingFrame,
  extractWorkingFrameDelta,
  mergeWorkingFrame,
  renderWorkingFrame,
} from '../src/working-frame.js'
import { symbolHashFor, verifySymbolStaleness } from '../src/symbol-hash.js'

function ensureV11StatusCols(store) {
  const cols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
  if (!cols.has('status')) store.db.exec("ALTER TABLE node ADD COLUMN status TEXT DEFAULT 'healthy'")
  if (!cols.has('stress_reason')) store.db.exec('ALTER TABLE node ADD COLUMN stress_reason TEXT')
}

async function main() {
  const store = new Store(':memory:')
  ensureV11StatusCols(store)
  const scope = 'project:refactor-torture'

  // --- Scenario 1: Post-Refactor Stale Rule Quarantine + 2-Hop Wave ----------
  store.recordNodes(scope, {
    nodes: [
      { id: 'axios-root', kind: 'decision', claim: 'HTTP 请求统一使用 axios 客户端 src/http/client.ts', q_value: 0.9 },
      { id: 'axios-h1', kind: 'decision', claim: 'axios 拦截器自动注入 X-Trace-Id 与 Bearer Token', q_value: 0.85 },
      { id: 'axios-h2', kind: 'decision', claim: '业务层重试策略依赖 axios-retry 并设定 timeout=3000', q_value: 0.8 },
      { id: 'pinned-sec', kind: 'constraint', pin: 1, claim: '所有 HTTP 请求必须校验 TLS 证书并携带 X-Trace-Id', q_value: 1.0 },
      { id: 'new-fetch', kind: 'constraint', claim: '架构重构：不再使用 axios，全面迁移到原生 fetch API src/http/client.ts', q_value: 0.95 },
    ],
    edges: [
      { src: 'axios-h1', dst: 'axios-root', rel: 'derived' },
      { src: 'axios-h2', dst: 'axios-h1', rel: 'derived' },
    ],
  })

  // Guardrail check: non-constraint cannot quarantine pinned-sec
  const rogue = { id: 'rogue', kind: 'decision', claim: '临时跳过 TLS 证书校验' }
  const guardrailBlocked = isGuardedConflict(rogue, store.nodeRow('pinned-sec')).blocked

  const tWave0 = performance.now()
  const wave = propagateSelfHealWave(
    store,
    scope,
    store.nodeRow('new-fetch'),
    [store.nodeRow('axios-root'), store.nodeRow('axios-h1')],
    { maxHops: 2 },
  )
  const waveMs = performance.now() - tWave0

  const activeAfter = store.activeNodes(scope)
  const quarantinedLeaked = activeAfter.filter(n => n.id === 'axios-root').length
  const stressedWarned = activeAfter.filter(n => formatStressedPrefix(n).length > 0).length

  // --- Scenario 2: Symbol-Hash Unrelated vs Target Edits ---------------------
  const baseSrc = `
export function alpha(a, b) {
  return a + b
}

export async function fetchUser(id) {
  const res = await fetch('/api/users/' + id)
  return res.json()
}

export const formatMoney = (cents) => {
  return '$' + (cents / 100).toFixed(2)
}

export class OrderService {
  submit(order) {
    return order.id
  }
}
`
  const trials = 50
  let falseStale = 0
  let trueStale = 0
  const alphaHash = symbolHashFor(baseSrc, 'alpha', 'src/service.js')
  const fetchHash = symbolHashFor(baseSrc, 'fetchUser', 'src/service.js')

  const tSym0 = performance.now()
  for (let i = 0; i < trials; i++) {
    const unrelatedEdited = baseSrc
      .replace('return a + b', `// untouched comment ${i}\n  return a + b`)
      .replace('return order.id', `return order.id + '${i}'`)
    if (verifySymbolStaleness('file:src/service.js#alpha', alphaHash, unrelatedEdited).stale) {
      falseStale++
    }
    const targetEdited = baseSrc.replace("'/api/users/'", `'/api/v${i + 2}/users/'`)
    if (verifySymbolStaleness('file:src/service.js#fetchUser', fetchHash, targetEdited).stale) {
      trueStale++
    }
  }
  const symAvgMs = (performance.now() - tSym0) / (trials * 2)

  // --- Scenario 3: Working-Frame Dead-End Survival Through Compaction --------
  const deadEndMarkers = [
    'DEAD_END_PROXY: global undici proxy failed with ECONNREFUSED',
    'DEAD_END_RETRY: axios-retry wrapper报错 TypeError',
    'DEAD_END_TIMEOUT: disabling keepAlive caused hang不行',
    'DEAD_END_ABORT: AbortSignal polyfill reverted',
  ]
  const events = [
    { type: 'user/message', data: { message: { role: 'user', content: 'Migrate src/http/client.ts from axios to native fetch without losing retry semantics' } } },
    ...deadEndMarkers.map((m, i) => ({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: `${m}. Checking src/http/retry_${i}.ts next.` } },
    })),
    { type: 'tool/call', data: { callId: 'tc1', name: 'edit_file', input: { Path: 'src/http/client.ts' } } },
  ]
  const delta = extractWorkingFrameDelta(events)
  const frame = mergeWorkingFrame(emptyWorkingFrame('torture-sess'), delta)
  const rendered = renderWorkingFrame(frame, { maxTokens: DEFAULT_MAX_FRAME_TOKENS })
  const frameTokens = estTokens(rendered)
  const survived = deadEndMarkers.filter(m => rendered.includes(m.split(':')[0])).length
  const survivalRate = survived / deadEndMarkers.length

  store.close()

  console.log('\n=== dsh-soul v3.5 Refactor Torture Benchmark ===\n')
  console.table([
    {
      Scenario: '1. Post-Refactor Stale Rule + 2-Hop Wave',
      Metric: `${quarantinedLeaked} quarantined leaked, ${stressedWarned} stressed warned`,
      Detail: `guardrailBlocked=${guardrailBlocked}, waveMs=${waveMs.toFixed(3)}ms, quarantined=${wave.quarantinedIds.length}`,
    },
    {
      Scenario: '2. Symbol-Hash Precision (50x2 edits)',
      Metric: `${((falseStale / trials) * 100).toFixed(1)}% false stale, ${((trueStale / trials) * 100).toFixed(1)}% true stale`,
      Detail: `avg=${symAvgMs.toFixed(3)}ms/check (target < 0.5ms)`,
    },
    {
      Scenario: '3. Working-Frame Dead-End Survival',
      Metric: `${(survivalRate * 100).toFixed(1)}% (${survived}/${deadEndMarkers.length})`,
      Detail: `tokens=${frameTokens}/${DEFAULT_MAX_FRAME_TOKENS}`,
    },
  ])

  if (quarantinedLeaked !== 0 || stressedWarned < 2 || !guardrailBlocked) process.exit(1)
  if (falseStale !== 0 || trueStale !== trials) process.exit(1)
  if (survivalRate !== 1 || frameTokens > DEFAULT_MAX_FRAME_TOKENS) process.exit(1)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
