import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, settings } from '../index.js'
import { Store } from '../src/store.js'
import {
  capture, supersedeConflicts, healNode, verifyArtifacts, verifyTouchedFiles,
  attributeTurnReward, buildFrozenL0, autoPromoteMergedBranch, readSourceFile, fileFingerprint,
} from '../src/memory.js'
import { rankedRecall } from '../src/graph-search.js'
import { runDream } from '../src/dream.js'
import { skeletonSummarize, compactionWorkingState } from '../src/compaction.js'
import { formatRecall, formatMemRevs, formatMemRevDiff, formatBranches } from '../src/format.js'
import { localHashEmbed } from '../src/embedder.js'
import { GngTopology } from '../src/gng.js'
import { symbolHashFor } from '../src/symbol-hash.js'
import { recordAntibody } from '../src/antibody.js'
import { emptyWorkingFrame, mergeWorkingFrame } from '../src/working-frame.js'
import { projectScope } from '../src/util.js'

function makeTmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-v35-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeMockCtx() {
  const handlers = new Map()
  const commands = new Map()
  const tools = new Map()
  const sections = new Map()
  const services = new Map()
  const events = []
  return {
    handlers,
    commands,
    tools,
    sections,
    services,
    events,
    on(event, fn) {
      let list = handlers.get(event)
      if (!list) handlers.set(event, list = [])
      list.push(fn)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(event, payload) { events.push({ event, payload }) },
    get(key) { return services.get(key) },
    set(key, val) { services.set(key, val) },
    provide(key, val) {
      services.set(key, val)
      return () => services.delete(key)
    },
    systemPrompt: {
      section(opts) {
        sections.set(opts.name, opts)
        return () => sections.delete(opts.name)
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    commandsMap: commands,
    commands: {
      register(def) {
        commands.set(def.name, def)
        return () => commands.delete(def.name)
      },
    },
  }
}

test('Predictive Coding Admission Gate folds redundant claims into support++ (opt-out supported)', t => {
  const dir = makeTmpDir(t)
  const store = new Store(join(dir, 'gate.sqlite'))
  try {
    const scope = 'proj-gate'
    store.recordNodes(scope, {
      nodes: [{
        id: 'dec-orig',
        kind: 'decision',
        claim: '决定使用 SQLite WAL 模式存储本地记忆图数据',
        q_value: 0.8,
        branch: '*',
      }],
    })

    // Exact duplicate decision claim folds into existing node instead of inserting a second row.
    const dupEvent = [{
      type: 'assistant/message',
      seq: 10,
      data: { message: { content: [{ type: 'text', text: '决定使用 SQLite WAL 模式存储本地记忆图数据。' }] } },
    }]
    const foldedRes = capture(store, scope, dupEvent, { session: 's1', turn: 2 })
    assert.equal(foldedRes.nodes, 0)
    assert.equal(foldedRes.folded, 1)
    const after = store.nodeRow('dec-orig')
    assert.equal(after.support, 2)
    assert.equal(after.hits, 1)

    // With admissionGate: false, capture proceeds to write normally.
    const optOutRes = capture(store, scope, dupEvent, { session: 's1', turn: 3, admissionGate: false })
    assert.equal(optOutRes.nodes, 1)
    assert.equal(optOutRes.folded, 0)
  } finally {
    store.close()
  }
})

test('2-hop Self-Heal Wave + guardrails via supersedeConflicts and healNode', t => {
  const dir = makeTmpDir(t)
  const store = new Store(join(dir, 'heal.sqlite'))
  try {
    const scope = 'proj-heal'
    store.recordNodes(scope, {
      nodes: [
        { id: 'rule-pin', kind: 'constraint', claim: '必须使用 pnpm 安装依赖', pin: 1, q_value: 0.9, turn: 1 },
        { id: 'root-dec', kind: 'decision', claim: '决定使用 Redis 作为会话缓存', q_value: 0.8, turn: 1 },
        { id: 'hop1', kind: 'decision', claim: '基于 Redis 缓存配置 ttl=300', q_value: 0.8, turn: 2 },
        { id: 'hop2', kind: 'progress', claim: '已实现 Redis 缓存过期监控脚本', q_value: 0.7, turn: 3 },
      ],
      edges: [
        { src: 'hop1', dst: 'root-dec', rel: 'derived', w: 1 },
        { src: 'hop2', dst: 'hop1', rel: 'derived', w: 1 },
      ],
    })

    // Authority guardrail blocks a plain decision from superseding a pinned constraint.
    const blockedEdges = supersedeConflicts(store, scope, [{
      id: 'dec-weak',
      kind: 'decision',
      claim: '改用 npm 安装依赖',
      source: 'assistant',
      turn: 5,
    }])
    assert.equal(blockedEdges.length, 0)
    assert.equal(store.nodeRow('rule-pin').valid_to, null)

    // Explicit healNode propagates 2-hop stressed wave along reverse derived edges.
    const healed = healNode(store, scope, 'root-dec', '改用 SQLite 内存表作为会话缓存，不再使用 Redis')
    assert.equal(healed.ok, true)
    assert.ok(healed.quarantinedIds.includes('root-dec'))
    assert.ok(healed.stressedIds.includes('hop1'))
    assert.ok(healed.stressedIds.includes('hop2'))
    assert.equal(store.nodeRow('hop1').status, 'stressed')
    assert.equal(store.nodeRow('hop2').status, 'stressed')

    // Recall & format surface [已存疑·待核实源码] badge.
    const rec = rankedRecall(store, scope, 'Redis 缓存 ttl')
    const hop1Item = rec.items.find(i => i.id === 'hop1')
    assert.ok(hop1Item)
    assert.equal(hop1Item.status, 'stressed')
    assert.equal(hop1Item.badge, '[已存疑·待核实源码]')
    const md = formatRecall({ query: 'Redis', hits: rec.items })
    assert.ok(md.includes('[已存疑·待核实源码]'))
  } finally {
    store.close()
  }
})

test('Symbol-level staleness keeps unrelated edits fresh and marks edited symbols stale', async t => {
  const dir = makeTmpDir(t)
  const filePath = join(dir, 'src', 'math.js')
  mkdirSync(join(dir, 'src'), { recursive: true })
  const initialSource = [
    'export function alpha(x) {',
    '  return x + 1',
    '}',
    '',
    'export function beta(y) {',
    '  return y * 2',
    '}',
    '',
  ].join('\n')
  writeFileSync(filePath, initialSource, 'utf8')

  const alphaHash = symbolHashFor(initialSource, 'alpha', 'src/math.js')
  assert.ok(alphaHash)

  const store = new Store(join(dir, 'sym.sqlite'))
  try {
    const scope = 'proj-sym'
    store.recordNodes(scope, {
      nodes: [{
        id: 'sym-alpha',
        kind: 'artifact',
        claim: 'src/math.js#alpha 已实现',
        anchor: 'file:src/math.js#alpha',
        hash: fileFingerprint(dir, 'src/math.js'),
        symbol_hash: alphaHash,
      }],
    })

    // Unrelated edit to beta() -> alpha() MUST stay fresh in both verifyArtifacts and verifyTouchedFiles.
    const betaEdited = initialSource.replace('return y * 2', 'return y * 3 + 1')
    writeFileSync(filePath, betaEdited, 'utf8')
    const stale1 = verifyArtifacts(store, scope, rel => fileFingerprint(dir, rel), {
      readSource: rel => readSourceFile(dir, rel),
    })
    assert.deepEqual(stale1, [])
    assert.equal(store.nodeRow('sym-alpha').state, 'active')

    const touched1 = await verifyTouchedFiles(store, scope, ['src/math.js'], dir)
    assert.deepEqual(touched1.staleArtifacts, [])
    assert.equal(store.nodeRow('sym-alpha').state, 'active')

    // Now edit alpha() itself -> MUST go stale!
    const alphaEdited = betaEdited.replace('return x + 1', 'return x + 42')
    writeFileSync(filePath, alphaEdited, 'utf8')
    const stale2 = verifyArtifacts(store, scope, rel => fileFingerprint(dir, rel), {
      readSource: rel => readSourceFile(dir, rel),
    })
    assert.deepEqual(stale2, ['sym-alpha'])
    assert.equal(store.nodeRow('sym-alpha').state, 'stale')
  } finally {
    store.close()
  }
})

test('localHashEmbed -> node_vec + GNG lobe assignment + Auto-Dream lobe summary & mem_rev rollback', async t => {
  const dir = makeTmpDir(t)
  const store = new Store(join(dir, 'topo.sqlite'))
  try {
    const scope = 'proj-topo'
    const events = [{
      type: 'assistant/message',
      seq: 1,
      data: { message: { content: [{ type: 'text', text: '决定在 src/auth/jwt.js 中使用 RS256 签名验证令牌' }] } },
    }, {
      type: 'assistant/message',
      seq: 2,
      data: { message: { content: [{ type: 'text', text: '决定在 src/auth/oauth.js 中配置 OAuth2 刷新令牌轮换' }] } },
    }]
    const cap = capture(store, scope, events, { session: 's1', turn: 1, embedTopology: true })
    assert.ok(cap.nodes >= 1)

    const vecs = store.listNodeVecs(scope)
    assert.ok(vecs.length >= 1)
    assert.equal(vecs[0].dim, 128)

    const lobes = store.getGngUnits(scope, '*')
    assert.ok(lobes.length >= 1)

    // Verify 3-channel recall with localHashEmbed works cleanly.
    const rr = rankedRecall(store, scope, 'jwt auth token', { allowEmbed: true })
    assert.equal(rr.mode, 'rrf-3ch')
    assert.ok(rr.nodes.length >= 1)

    // Run Auto-Dream and verify lobeSummaries + mem_rev snapshot are recorded.
    store.recordNodes(scope, {
      nodes: [{
        id: 'noise-bad',
        kind: 'procedural',
        claim: 'bad retry procedure that fails repeatedly',
        q_value: 0.15,
        harmful: 4,
      }],
    })
    const dreamRes = await runDream({ store, scope, branch: '*', now: store.now() })
    assert.equal(dreamRes.ok, true)
    assert.ok(dreamRes.memRev?.id)
    assert.ok(dreamRes.stage1.lobeSummaries.length >= 1)
    assert.equal(store.nodeRow('noise-bad').state, 'retired')

    // Rollback the Dream revision -> noise-bad returns to active!
    const revs = store.listMemRevs(scope, 10)
    assert.ok(revs.length >= 1)
    const rb = store.rollbackMemRev(scope, dreamRes.memRev.id)
    assert.equal(rb.ok, true)
    assert.equal(store.nodeRow('noise-bad').state, 'active')
  } finally {
    store.close()
  }
})

test('Citation-Aware MemRL rewards cited nodes and applies gentle irrelevance decay at shown>=5 cited===0', t => {
  const dir = makeTmpDir(t)
  const store = new Store(join(dir, 'cite.sqlite'))
  try {
    const scope = 'proj-cite'
    store.recordNodes(scope, {
      nodes: [
        { id: 'n-cited', kind: 'decision', claim: '决定在 src/cache/lru.js 使用 LRU 缓存策略', q_value: 0.5 },
        { id: 'n-ignored', kind: 'decision', claim: '决定在 src/legacy/xml.js 保留 XML 导出器', q_value: 0.6 },
      ],
    })

    for (let i = 0; i < 5; i++) {
      attributeTurnReward(store, scope, {
        recalled: ['n-cited', 'n-ignored'],
        used: [],
        entities: ['src/cache/lru.js'],
        citationText: 'Updated src/cache/lru.js with bounded LRU cache strategy',
        testTransition: i === 4 ? 'fail_to_pass' : null,
        complete: true,
      })
    }

    assert.ok(store.nodeRow('n-cited').q_value > 0.7)
    assert.ok(store.nodeRow('n-ignored').q_value < 0.6)
    assert.equal(store.nodeRow('n-ignored').state, 'active') // never deleted!
  } finally {
    store.close()
  }
})

test('working_frame dead_ends survive compaction via src/compaction.js', t => {
  const dir = makeTmpDir(t)
  const cwd = join(dir, 'repo')
  mkdirSync(cwd, { recursive: true })
  const store = new Store(join(dir, 'wf.sqlite'))
  try {
    const scope = projectScope({ id: 's-wf', header: { cwd } })
    const frame = mergeWorkingFrame(emptyWorkingFrame('s-wf'), {
      goal: 'Fix SQLite lock contention',
      dead_ends: ['Tried PRAGMA synchronous=OFF which corrupted WAL recovery'],
      hypotheses: ['Increase busy_timeout to 5000ms'],
      active_surface: ['src/store.js'],
    })
    store.upsertWorkingFrame(scope, 's-wf', frame)

    const agent = { session: { id: 's-wf', header: { cwd } } }
    const workingState = compactionWorkingState(agent, { store })
    assert.ok(workingState.includes('[working-state]'))
    assert.ok(workingState.includes('synchronous=OFF'))

    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `Turn ${i}: investigated database lock behavior and transaction retry logic ${'x'.repeat(240)}` }],
    }))
    const compacted = skeletonSummarize({ messages }, { workingState })
    const out = compacted.summary[0].text
    assert.ok(out.includes('synchronous=OFF'))
    assert.ok(out.includes('[working-state]'))
  } finally {
    store.close()
  }
})

test('Reflex injection & SimHash antibody end-to-end on mock tools/post-execute', async t => {
  const dir = makeTmpDir(t)
  const cwd = join(dir, 'repo')
  mkdirSync(cwd, { recursive: true })
  const dbPath = join(dir, 'reflex.sqlite')
  const ctx = makeMockCtx()
  const stop = apply(ctx, { mode: 'auto', database: dbPath, profile: 'test-v35' })
  try {
    const scope = projectScope({ id: 's-rf', header: { cwd } })
    stop.store.recordNodes(scope, {
      nodes: [{
        id: 'rf-rule',
        kind: 'constraint',
        claim: '修改 src/db/ 下文件时必须使用参数化 SQL 查询',
        paths_glob: 'src/db/**',
        pin: 1,
        q_value: 0.95,
      }],
    })
    recordAntibody(stop.store, scope, {
      errorText: 'SQLITE_BUSY: database is locked at src/db/client.js:42:9',
      rootCause: 'Missing busy_timeout pragma',
      fixRecipe: 'Set PRAGMA busy_timeout = 5000 before writes',
      pathsGlob: 'src/db/client.js',
    })

    const handlers = ctx.handlers.get('tools/post-execute') ?? []
    assert.ok(handlers.length >= 1)
    const exec = {
      name: 'bash',
      args: { path: 'src/db/client.js' },
      agent: { session: { id: 's-rf', header: { cwd } } },
    }
    const result = {
      isError: true,
      content: [{ type: 'text', text: 'SQLITE_BUSY: database is locked at src/db/client.js:88:12 pid=9999' }],
    }
    const decision = await handlers[0](exec, result, async () => ({ kind: 'accept', content: result.content }))
    const combined = decision.content.map(c => c.text).join('\n')
    assert.ok(combined.includes('[soul-reflex]'))
    assert.ok(combined.includes('参数化 SQL'))
    assert.ok(combined.includes('[soul-antibody]'))
    assert.ok(combined.includes('busy_timeout'))

    // Second touch of the same file does NOT duplicate the reflex hint.
    const decision2 = await handlers[0](exec, { isError: false, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'ok' }] }))
    const combined2 = decision2.content.map(c => c.text).join('\n')
    assert.ok(!combined2.includes('[soul-reflex]'))
  } finally {
    await stop()
  }
})

test('COW forkBranch / discardBranch, /soul commands, and experimental.guardrailCompile', async t => {
  const dir = makeTmpDir(t)
  const cwd = join(dir, 'repo')
  mkdirSync(cwd, { recursive: true })
  const dbPath = join(dir, 'cmd.sqlite')
  const ctx = makeMockCtx()
  const stop = apply(ctx, {
    mode: 'auto',
    database: dbPath,
    profile: 'test-v35-cmd',
    experimental: { guardrailCompile: true },
  })
  try {
    assert.equal(settings({ profile: 'x' }).experimental.guardrailCompile, false)
    assert.equal(stop.config.experimental.guardrailCompile, true)

    const agent = { session: { id: 's-cmd', header: { cwd } } }
    const soul = ctx.commandsMap.get('soul')
    assert.ok(soul)

    // /soul fork & /soul discard
    const forked = await soul.handler({ agent, rawInput: 'fork feat-x Experimental refactor' })
    assert.equal(forked.kind, 'success')
    assert.ok(forked.text.includes('feat-x'))

    const scope = projectScope({ id: 's-cmd', header: { cwd } })
    stop.store.recordNodes(scope, {
      nodes: [
        { id: 'fx-node', kind: 'decision', claim: 'feat-x temporary cache flag', branch: 'feat-x' },
        { id: 'gr-node', kind: 'constraint', claim: '必须使用 pnpm 执行脚本命令', pin: 1, q_value: 0.95, branch: '*' },
      ],
    })
    assert.equal(stop.store.nodeRow('fx-node').branch, 'feat-x')

    const discarded = await soul.handler({ agent, rawInput: 'discard feat-x' })
    assert.equal(discarded.kind, 'success')
    assert.equal(stop.store.nodeRow('fx-node'), null)

    // /soul dream with guardrailCompile: true compiles deterministic rule & excludes from L0.
    const dreamOut = await soul.handler({ agent, rawInput: 'dream' })
    assert.equal(dreamOut.kind, 'success')
    assert.ok(dreamOut.text.includes('Memory revision'))
    assert.equal(stop.store.nodeRow('gr-node').compiled_guardrail, 1)
    const l0 = buildFrozenL0(stop.store, scope)
    assert.ok(!l0.nodeIds.includes('gr-node'))

    // /soul log
    const logOut = await soul.handler({ agent, rawInput: 'log 5' })
    assert.equal(logOut.kind, 'success')
    assert.ok(logOut.text.includes('Memory Revisions'))

    // /soul snapshot
    const snapPath = join(dir, 'snap.sqlite')
    const snapOut = await soul.handler({ agent, rawInput: `snapshot ${snapPath}` })
    assert.equal(snapOut.kind, 'success')
    assert.ok(existsSync(snapPath))

    // /soul heal
    stop.store.recordNodes(scope, {
      nodes: [{ id: 'old-fact', kind: 'decision', claim: '决定使用 webpack 打包前端代码', q_value: 0.8 }],
    })
    const healOut = await soul.handler({ agent, rawInput: 'heal old-fact 改用 vite 打包前端代码' })
    assert.equal(healOut.kind, 'success')
    assert.ok(healOut.text.includes('quarantined=1'))

    // Pure git reflog merge detection helper
    const fakeGitDir = join(dir, 'fake-git')
    mkdirSync(join(fakeGitDir, 'logs'), { recursive: true })
    writeFileSync(
      join(fakeGitDir, 'logs', 'HEAD'),
      '0000 1111 dev <d@e> 1 +0000\tmerge feat-merged: Fast-forward\n',
      'utf8',
    )
    stop.store.recordNodes(scope, {
      nodes: [{ id: 'm-hi', kind: 'decision', claim: 'merged high q fact', branch: 'feat-merged', q_value: 0.85 }],
    })
    const promoted = autoPromoteMergedBranch(stop.store, scope, fakeGitDir, 'main')
    assert.deepEqual(promoted.promoted, ['m-hi'])
    assert.equal(stop.store.nodeRow('m-hi').branch, '*')
  } finally {
    await stop()
  }
})
