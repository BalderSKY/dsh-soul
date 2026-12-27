import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import { estTokens } from '../src/util.js'
import {
  SCOPED_EXCEPTION_RE,
  NEGATION_REPLACE_RE,
  STRESSED_BADGE,
  isGuardedConflict,
  broadcastStressedWave,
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
import {
  parseSymbolAnchor,
  extractSymbolHashes,
  symbolHashFor,
  verifySymbolStaleness,
} from '../src/symbol-hash.js'

const ensureV11StatusCols = store => {
  const cols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
  if (!cols.has('status')) store.db.exec("ALTER TABLE node ADD COLUMN status TEXT DEFAULT 'healthy'")
  if (!cols.has('stress_reason')) store.db.exec('ALTER TABLE node ADD COLUMN stress_reason TEXT')
}

describe('healer: 3+1 guardrails', () => {
  it('exports required regexes and stressed badge', () => {
    assert.ok(SCOPED_EXCEPTION_RE instanceof RegExp)
    assert.ok(NEGATION_REPLACE_RE instanceof RegExp)
    assert.equal(STRESSED_BADGE, '[已存疑·待核实源码]')
    assert.equal(formatStressedPrefix({ status: 'stressed' }), '[已存疑·待核实源码] ')
    assert.equal(formatStressedPrefix({ status: 'healthy' }), '')
    assert.equal(formatStressedPrefix(null), '')
  })

  it('guardrail 1 (authority): non-constraint/non-correction cannot quarantine pinned/constraint rules', () => {
    const pinnedRule = { id: 'p1', kind: 'constraint', pin: 1, claim: '必须使用 pnpm 管理依赖' }
    const decisionOverride = { id: 'd1', kind: 'decision', source: 'agent', claim: '改用 npm 管理依赖' }
    const g1 = isGuardedConflict(decisionOverride, pinnedRule)
    assert.equal(g1.blocked, true)
    assert.equal(g1.reason, 'authority_guardrail')

    const constraintOverride = { id: 'c2', kind: 'constraint', claim: '不再使用 pnpm，改用 npm 管理依赖' }
    assert.equal(isGuardedConflict(constraintOverride, pinnedRule).blocked, false)

    const correctionOverride = { id: 'c3', kind: 'decision', source: 'correction', claim: '不再使用 pnpm，改用 npm' }
    assert.equal(isGuardedConflict(correctionOverride, pinnedRule).blocked, false)
  })

  it('guardrail 2 (scoped exception): scoped exceptions do not nuke global rules unless deprecating', () => {
    const globalRule = { id: 'r1', kind: 'decision', claim: '序列化统一使用 JSON.stringify' }
    const scopedZh = { id: 'e1', kind: 'decision', claim: '仅在热循环中临时使用手动拼接避免 JSON.stringify 开销' }
    const scopedEn = { id: 'e2', kind: 'decision', claim: 'workaround: bypass JSON.stringify only in hot loop' }
    assert.deepEqual(isGuardedConflict(scopedZh, globalRule), { blocked: true, reason: 'scoped_exception' })
    assert.deepEqual(isGuardedConflict(scopedEn, globalRule), { blocked: true, reason: 'scoped_exception' })

    const explicitDeprecate = { id: 'e3', kind: 'decision', claim: '临时切到 msgpack，以后不再使用 JSON.stringify' }
    assert.equal(isGuardedConflict(explicitDeprecate, globalRule).blocked, false)
  })

  it('guardrail 3 (same-polarity agreement): two deprecations of same entity agree', () => {
    const oldDep = { id: 'a1', kind: 'decision', claim: '已弃用 axios，改用 fetch 请求 API' }
    const newDep = { id: 'a2', kind: 'decision', claim: '不再使用 axios，切换到原生 fetch' }
    const g3 = isGuardedConflict(newDep, oldDep)
    assert.equal(g3.blocked, true)
    assert.equal(g3.reason, 'same_polarity_agreement')
  })

  it('guardrail 4 (same-turn non-self-quarantine): matching turn/sourceTurnId/sameTurnKey does not self-quarantine', () => {
    const a = { id: 't1', kind: 'decision', claim: '默认使用 axios', sourceTurnId: 'turn-7' }
    const b = { id: 't2', kind: 'decision', claim: '不再使用 axios，改用 fetch', sourceTurnId: 'turn-7' }
    assert.deepEqual(isGuardedConflict(b, a), { blocked: true, reason: 'same_turn' })

    const c = { id: 't3', kind: 'decision', claim: '默认使用 axios', turn: 12, session: 's1' }
    const d = { id: 't4', kind: 'decision', claim: '不再使用 axios，改用 fetch', turn: 12, session: 's1' }
    assert.deepEqual(isGuardedConflict(d, c), { blocked: true, reason: 'same_turn' })

    const e = { id: 't5', kind: 'decision', claim: '默认使用 axios', myTurnTag: 'tx-99' }
    const f = { id: 't6', kind: 'decision', claim: '不再使用 axios，改用 fetch', myTurnTag: 'tx-99' }
    assert.deepEqual(isGuardedConflict(f, e, { sameTurnKey: 'myTurnTag' }), { blocked: true, reason: 'same_turn' })
    // Different turn allowed
    const g = { id: 't7', kind: 'decision', claim: '不再使用 axios，改用 fetch', sourceTurnId: 'turn-8' }
    assert.equal(isGuardedConflict(g, a).blocked, false)
  })
})

describe('healer: 2-hop self-heal wave', () => {
  it('propagates stressed wave up to 2 hops on derived & derived_from edges and stops at hop 3', () => {
    const store = new Store(':memory:')
    ensureV11StatusCols(store)
    const scope = 'project:wave'
    store.recordNodes(scope, {
      nodes: [
        { id: 'root', kind: 'decision', claim: 'HTTP 客户端使用 axios', q_value: 0.9 },
        { id: 'hop1', kind: 'decision', claim: 'axios 拦截器注入 TraceId', q_value: 0.8 },
        { id: 'hop2', kind: 'decision', claim: '重试策略依赖 axios-retry', q_value: 0.8 },
        { id: 'hop3', kind: 'decision', claim: '监控看板统计 axios-retry 失败率', q_value: 0.8 },
      ],
      edges: [
        { src: 'hop1', dst: 'root', rel: 'derived' },
        { src: 'hop2', dst: 'hop1', rel: 'derived_from' },
        { src: 'hop3', dst: 'hop2', rel: 'derived' },
      ],
    })

    const res = broadcastStressedWave(store, scope, ['root'], '上游变更', { maxHops: 2 })
    assert.deepEqual(res.stressedIds.sort(), ['hop1', 'hop2'])
    assert.equal(res.hops.hop1, 1)
    assert.equal(res.hops.hop2, 2)
    assert.equal(res.hops.hop3, undefined)

    const hop1 = store.nodeRow('hop1')
    const hop2 = store.nodeRow('hop2')
    const hop3 = store.nodeRow('hop3')
    assert.equal(hop1.status, 'stressed')
    assert.equal(hop2.status, 'stressed')
    assert.equal(hop1.state, 'active')
    assert.equal(hop2.state, 'active')
    assert.match(hop1.stress_reason, /上游变更: root \(hop 1\)/)
    assert.match(hop2.stress_reason, /上游变更: hop1 \(hop 2\)/)
    assert.ok(hop1.q_value < 0.8)
    assert.ok(hop3.status !== 'stressed')
    store.close()
  })

  it('prefers quarantining upstream roots and stresses downstream contradicted nodes', () => {
    const store = new Store(':memory:')
    ensureV11StatusCols(store)
    const scope = 'project:root-pref'
    store.recordNodes(scope, {
      nodes: [
        { id: 'old-root', kind: 'decision', claim: 'HTTP 请求统一使用 axios', q_value: 0.9 },
        { id: 'old-child', kind: 'decision', claim: 'axios 拦截器注入 Bearer Token', q_value: 0.85 },
        { id: 'old-grand', kind: 'decision', claim: 'axios 重试退避 timeout=3000', q_value: 0.8 },
        { id: 'new-rule', kind: 'constraint', claim: '不再使用 axios，全面迁移到 fetch' },
      ],
      edges: [
        { src: 'old-child', dst: 'old-root', rel: 'derived' },
        { src: 'old-grand', dst: 'old-child', rel: 'derived' },
      ],
    })

    const out = propagateSelfHealWave(
      store,
      scope,
      store.nodeRow('new-rule'),
      [store.nodeRow('old-root'), store.nodeRow('old-child')],
      { maxHops: 2 },
    )
    assert.deepEqual(out.quarantinedIds, ['old-root'])
    assert.deepEqual(out.stressedIds.sort(), ['old-child', 'old-grand'])
    assert.ok(out.edges.some(e => e.src === 'new-rule' && e.dst === 'old-root' && e.rel === 'supersedes'))
    assert.ok(out.edges.some(e => e.src === 'new-rule' && e.dst === 'old-root' && e.rel === 'contradicts'))

    const activeIds = store.activeNodes(scope).map(n => n.id)
    assert.ok(!activeIds.includes('old-root'))
    assert.ok(activeIds.includes('old-child'))
    assert.ok(activeIds.includes('old-grand'))
    assert.equal(store.nodeRow('old-root').status, 'quarantined')
    assert.equal(store.nodeRow('old-child').status, 'stressed')
    assert.equal(store.nodeRow('old-grand').status, 'stressed')
    store.close()
  })

  it('works cleanly on a pure v10 store without status/stress_reason columns', () => {
    const store = new Store(':memory:')
    const scope = 'project:v10-fallback'
    store.recordNodes(scope, {
      nodes: [
        { id: 'r', kind: 'decision', claim: '使用 moment.js', q_value: 0.8 },
        { id: 'c', kind: 'decision', claim: '日期格式化封装 moment.js', q_value: 0.8 },
        { id: 'n', kind: 'decision', claim: '不再使用 moment.js，改用 dayjs' },
      ],
      edges: [{ src: 'c', dst: 'r', rel: 'derived' }],
    })
    const out = propagateSelfHealWave(store, scope, store.nodeRow('n'), [store.nodeRow('r')])
    assert.deepEqual(out.quarantinedIds, ['r'])
    assert.deepEqual(out.stressedIds, ['c'])
    assert.ok(store.nodeRow('r').valid_to != null)
    assert.ok(store.nodeRow('c').q_value < 0.8)
    store.close()
  })
})

describe('working-frame: extract, merge, render <= 250 tokens', () => {
  it('extracts goal, dead_ends, hypotheses, and active_surface deterministically', () => {
    const events = [
      { type: 'user/message', data: { message: { role: 'user', content: 'Fix SQLite lock contention in src/store.js' } } },
      { type: 'tool/call', data: { callId: 'c1', name: 'edit_file', input: { Path: 'src/store.js' } } },
      { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'SQLITE_BUSY: database is locked' }] } } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: 'Tried disabling WAL but that failed. Hypothesis: busy_timeout was too low in src/store.js.' } } },
      { type: 'user/message', data: { message: { role: 'user', content: '继续' } } },
    ]
    const delta = extractWorkingFrameDelta(events)
    assert.match(delta.goal, /SQLite lock contention/)
    assert.ok(delta.dead_ends.some(d => d.includes('SQLITE_BUSY')))
    assert.ok(delta.dead_ends.some(d => /failed/i.test(d)))
    assert.ok(delta.hypotheses.some(h => /Hypothesis/i.test(h)))
    assert.ok(delta.active_surface.includes('src/store.js'))
  })

  it('merges with deduplication, LRU capping, and renders within 250-token cap keeping dead_ends', () => {
    let frame = emptyWorkingFrame('sess-1')
    frame = mergeWorkingFrame(frame, {
      goal: 'Refactor HTTP client from axios to fetch without breaking retries or telemetry headers',
      dead_ends: [
        'DEAD_END_1: global proxy agent failed on Node 24 undici',
        'DEAD_END_2: wrapping fetch with axios-retry报错',
        'DEAD_END_3: disabling keep-alive caused socket hangup不行',
        'DEAD_END_4: polyfilling AbortSignal.timeout reverted',
        'DEAD_END_5: custom retry loop dropped idempotency key',
        'DEAD_END_6: synchronous fallback abandoned',
        'DEAD_END_7: newest dead end must survive',
      ],
      hypotheses: ['Checking undici dispatcher timeout settings', 'Testing AbortController cleanup', 'h3', 'h4', 'h5'],
      active_surface: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js', 'src/g.js', 'src/h.js', 'src/i.js'],
    }, { now: 1000 })

    assert.equal(frame.dead_ends.length, 6)
    assert.equal(frame.hypotheses.length, 4)
    assert.equal(frame.active_surface.length, 8)
    assert.ok(!frame.dead_ends.some(d => d.includes('DEAD_END_1')))
    assert.ok(frame.dead_ends.some(d => d.includes('DEAD_END_7')))

    const rendered = renderWorkingFrame(frame, { maxTokens: DEFAULT_MAX_FRAME_TOKENS })
    assert.ok(rendered.startsWith('[working-state]'))
    assert.ok(estTokens(rendered) <= DEFAULT_MAX_FRAME_TOKENS, `tokens=${estTokens(rendered)}`)
    assert.ok(rendered.includes('DEAD_END_7'))
    assert.ok(rendered.includes('dead_ends:'))
  })

  it('returns empty string for an empty frame', () => {
    assert.equal(renderWorkingFrame(emptyWorkingFrame('s')), '')
  })
})

describe('symbol-hash: multi-language extraction & staleness', () => {
  it('parses symbol anchors cleanly', () => {
    assert.deepEqual(parseSymbolAnchor('file:src/store.js#recordNodes'), { filePath: 'src/store.js', symbolName: 'recordNodes' })
    assert.deepEqual(parseSymbolAnchor('src/util.js#estTokens'), { filePath: 'src/util.js', symbolName: 'estTokens' })
    assert.deepEqual(parseSymbolAnchor('file:src/util.js'), { filePath: 'src/util.js', symbolName: null })
    assert.deepEqual(parseSymbolAnchor('file:C:\\repo\\src\\a.js#run'), { filePath: 'C:/repo/src/a.js', symbolName: 'run' })
  })

  it('extracts JS/TS symbols and keeps unrelated edits non-stale', () => {
    const v1 = `
// header comment
export function alpha(x) {
  return x + 1
}

export async function beta(y) {
  // inner comment
  return y * 2
}

export const gamma = (z) => {
  return z - 3
}

export class Service {
  run() { return 42 }
}
`
    const hashes = extractSymbolHashes(v1, 'src/mod.js')
    assert.equal(hashes.get('alpha').length, 16)
    assert.equal(hashes.get('beta').length, 16)
    assert.equal(hashes.get('gamma').length, 16)
    assert.equal(hashes.get('Service').length, 16)

    const alphaHash = symbolHashFor(v1, 'alpha', 'src/mod.js')
    // Edit unrelated function beta + add comment inside alpha
    const v2 = v1
      .replace('// header comment', '// updated header comment\nconst unrelated = 999')
      .replace('return y * 2', 'return y * 200 + 1')
      .replace('return x + 1', '// harmless comment\n  return x + 1')

    const resUnrelated = verifySymbolStaleness('file:src/mod.js#alpha', alphaHash, v2)
    assert.equal(resUnrelated.stale, false)
    assert.equal(resUnrelated.reason, 'match')

    // Edit beta -> beta MUST be stale
    const betaHash = symbolHashFor(v1, 'beta', 'src/mod.js')
    const resTarget = verifySymbolStaleness('file:src/mod.js#beta', betaHash, v2)
    assert.equal(resTarget.stale, true)
    assert.equal(resTarget.reason, 'hash_mismatch')

    // Delete gamma -> symbol_missing
    const gammaHash = symbolHashFor(v1, 'gamma', 'src/mod.js')
    const v3 = v1.replace(/export const gamma[\s\S]*?\n\}/, '')
    assert.deepEqual(verifySymbolStaleness('src/mod.js#gamma', gammaHash, v3), {
      stale: true,
      currentHash: null,
      reason: 'symbol_missing',
    })
  })

  it('extracts Python, Go, and Rust symbols accurately', () => {
    const py = `
def compute(a, b):
    # ignore comment
    return a + b

class Worker:
    def run(self):
        return 1
`
    const pyHashes = extractSymbolHashes(py, 'app/main.py')
    assert.equal(pyHashes.get('compute').length, 16)
    assert.equal(pyHashes.get('Worker').length, 16)
    const pyUnrelated = py.replace('return 1', 'return 2')
    assert.equal(verifySymbolStaleness('app/main.py#compute', pyHashes.get('compute'), pyUnrelated).stale, false)
    assert.equal(verifySymbolStaleness('app/main.py#Worker', pyHashes.get('Worker'), pyUnrelated).stale, true)

    const go = `
package main

func Add(a int, b int) int {
  return a + b
}

func (s *Server) Start(port int) error {
  return nil
}
`
    const goHashes = extractSymbolHashes(go, 'cmd/server.go')
    assert.equal(goHashes.get('Add').length, 16)
    assert.equal(goHashes.get('Start').length, 16)
    const goUnrelated = go.replace('return nil', 'return errBad')
    assert.equal(verifySymbolStaleness('cmd/server.go#Add', goHashes.get('Add'), goUnrelated).stale, false)
    assert.equal(verifySymbolStaleness('cmd/server.go#Start', goHashes.get('Start'), goUnrelated).stale, true)

    const rs = `
pub struct Config {
  pub port: u16,
}

impl Config {
  pub fn default_port() -> u16 { 8080 }
}

pub fn borrow_name<'a>(name: &'a str) -> &'a str {
  name
}
`
    const rsHashes = extractSymbolHashes(rs, 'src/lib.rs')
    assert.equal(rsHashes.get('Config').length, 16)
    assert.equal(rsHashes.get('impl:Config').length, 16)
    assert.equal(rsHashes.get('borrow_name').length, 16)
    const rsUnrelated = rs.replace('8080', '9090')
    assert.equal(verifySymbolStaleness('src/lib.rs#borrow_name', rsHashes.get('borrow_name'), rsUnrelated).stale, false)
    assert.equal(verifySymbolStaleness('src/lib.rs#Config', rsHashes.get('Config'), rsUnrelated).stale, false)
    assert.equal(verifySymbolStaleness('src/lib.rs#impl:Config', rsHashes.get('impl:Config'), rsUnrelated).stale, true)
  })
})
