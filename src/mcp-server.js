/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 server for dsh-soul.
 * Exposes 4 tools (`soul_recall`, `soul_absorb`, `soul_heal`, `soul_fork`)
 * and 1 dynamic resource (`soul://branch/current`) backed by a dsh-soul SQLite Store.
 *
 * Supports both Content-Length framed and newline-delimited JSON-RPC over stdio.
 * CRITICAL: stdout carries strictly JSON-RPC messages. Never log to stdout.
 */

import { Store } from './store.js'
import { rankedRecall } from './graph-search.js'
import { bounded, hash, now as clockNow, oneLine, redactText } from './util.js'

const RESOURCE_URI = 'soul://branch/current'
const ALLOWED_KINDS = new Set(['constraint', 'decision', 'artifact', 'progress'])
const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

const TOOL_DEFS = [
  {
    name: 'soul_recall',
    description: 'Recall relevant memories from the dsh-soul graph using contextualized FTS5 + directed PPR (RRF hybrid search).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Query or keywords to recall' },
        limit: { type: 'number', description: 'Maximum memories to return (default 5)' },
        branch: { type: 'string', description: 'Optional branch scope (defaults to active branch)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_absorb',
    description: 'Record a redacted memory node (decision, constraint, artifact, or progress) in dsh-soul.',
    inputSchema: {
      type: 'object',
      properties: {
        claim: { type: 'string', description: 'Memory claim text to record (redacted before storage)' },
        kind: { type: 'string', enum: ['constraint', 'decision', 'artifact', 'progress'], description: 'Node kind (default decision)' },
        pin: { type: 'boolean', description: 'Whether to pin this node as durable/exempt from pruning' },
        branch: { type: 'string', description: 'Optional branch name (defaults to active branch)' },
        paths_glob: { type: 'string', description: 'Optional file path glob scoping this memory' },
        source: { type: 'string', description: 'Source label (default mcp)' },
      },
      required: ['claim'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_heal',
    description: 'Supersede an outdated memory node with a correction and propagate a stressed wave along derived edges.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'ID of the outdated node to heal' },
        correction: { type: 'string', description: 'Corrected claim text' },
        branch: { type: 'string', description: 'Optional branch name (defaults to target node or active branch)' },
      },
      required: ['nodeId', 'correction'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_fork',
    description: 'Fork an O(1) Copy-on-Write memory branch (paired with Git branches) and switch the active branch.',
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', description: 'New child branch name' },
        parentBranch: { type: 'string', description: 'Parent branch name (default "*")' },
        label: { type: 'string', description: 'Optional human-readable label for the branch' },
      },
      required: ['branch'],
      additionalProperties: false,
    },
  },
]

function branchMetaKey(scope) {
  return `mcp:branches:${scope}`
}

function hasNodeColumn(db, name) {
  try {
    return db.prepare('PRAGMA table_info(node)').all().some(col => col.name === name)
  } catch {
    return false
  }
}

function safeClaimText(raw, limit = 400) {
  return bounded(oneLine(redactText(String(raw ?? '').trim())), limit)
}

function readMetaBranches(store, scope) {
  if (typeof store.readMeta !== 'function') return []
  const raw = store.readMeta(branchMetaKey(scope))
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function listAllBranches(store, scope) {
  if (typeof store.listBranches === 'function') {
    const rows = store.listBranches(scope)
    if (Array.isArray(rows) && rows.length) return rows
  }
  const metaBranches = readMetaBranches(store, scope)
  if (metaBranches.some(b => b?.branch_id === '*')) return metaBranches
  return [{ scope, branch_id: '*', parent_branch_id: null, label: 'root', created_at: 0 }, ...metaBranches]
}

function sanitizeBranch(value, fallback = '*') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed || fallback
}

function formatNodeLine(node, score = null, stressedPrefix = '') {
  const status = node.status ?? (node.state === 'active' ? 'healthy' : node.state)
  const meta = [`kind=${node.kind}`, `status=${status}`, `branch=${node.branch ?? '*'}`]
  if (node.pin) meta.push('pinned')
  if (score !== null && Number.isFinite(score)) meta.push(`score=${Number(score).toFixed(4)}`)
  return `- [${node.id}] (${meta.join(', ')}) ${stressedPrefix}${node.claim}`
}

function stressedPrefixFor(node, healer) {
  if (typeof healer?.formatStressedPrefix === 'function') return healer.formatStressedPrefix(node)
  return node?.status === 'stressed' ? '[已存疑·待核实源码] ' : ''
}

function parseFramedMessages(state) {
  const messages = []
  while (state.buffer.length > 0) {
    // Trim leading CRLF between messages when not inside a body.
    let start = 0
    while (start < state.buffer.length && (state.buffer[start] === 0x0d || state.buffer[start] === 0x0a)) {
      start++
    }
    if (start > 0) {
      state.buffer = state.buffer.subarray(start)
      if (state.buffer.length === 0) break
    }

    const headPreview = state.buffer.subarray(0, Math.min(state.buffer.length, 32)).toString('ascii')
    if (/^content-length\s*:/i.test(headPreview) || /^content-type\s*:/i.test(headPreview)) {
      let sepIdx = state.buffer.indexOf('\r\n\r\n')
      let sepLen = 4
      if (sepIdx === -1) {
        sepIdx = state.buffer.indexOf('\n\n')
        sepLen = 2
      }
      if (sepIdx === -1) break
      const headerText = state.buffer.subarray(0, sepIdx).toString('ascii')
      const match = headerText.match(/content-length\s*:\s*(\d+)/i)
      if (!match) {
        state.buffer = state.buffer.subarray(sepIdx + sepLen)
        state.framing = 'content-length'
        messages.push({ parseError: true })
        continue
      }
      const len = Number(match[1])
      const bodyStart = sepIdx + sepLen
      if (state.buffer.length < bodyStart + len) break
      const raw = state.buffer.subarray(bodyStart, bodyStart + len).toString('utf8')
      state.buffer = state.buffer.subarray(bodyStart + len)
      state.framing = 'content-length'
      messages.push({ raw })
      continue
    }

    const nlIdx = state.buffer.indexOf(0x0a)
    if (nlIdx === -1) break
    const raw = state.buffer.subarray(0, nlIdx).toString('utf8').trim()
    state.buffer = state.buffer.subarray(nlIdx + 1)
    if (!raw) continue
    state.framing = 'ndjson'
    messages.push({ raw })
  }
  return messages
}

/**
 * Create a zero-dependency MCP JSON-RPC 2.0 server backed by a dsh-soul Store.
 */
export function createMcpServer({
  dbPath = null,
  scope = 'default',
  branch = '*',
  name = 'dsh-soul',
  version = '3.5.0',
  store = null,
} = {}) {
  if (!store && !dbPath) {
    throw new Error('createMcpServer requires either dbPath or store')
  }
  const ownsStore = !store
  const activeStore = store ?? new Store(dbPath, { rankedRecall: true })
  let activeBranch = sanitizeBranch(branch, '*')
  let healerPromise = null
  let activeStop = null

  const loadHealer = async () => {
    if (!healerPromise) {
      healerPromise = import('./healer.js').catch(() => null)
    }
    return healerPromise
  }

  const buildBranchResource = () => {
    const hasStatus = hasNodeColumn(activeStore.db, 'status')
    const hasStressReason = hasNodeColumn(activeStore.db, 'stress_reason')
    const branchFilter = activeBranch !== '*' ? "AND branch IN ('*', ?)" : "AND branch = '*'"
    const params = activeBranch !== '*' ? [scope, activeBranch] : [scope]

    const countsRow = activeStore.db.prepare(`
      SELECT
        COUNT(*) AS total,
        COUNT(CASE WHEN state = 'active' AND valid_to IS NULL THEN 1 END) AS active,
        COUNT(CASE WHEN state = 'active' AND valid_to IS NULL AND pin = 1 THEN 1 END) AS pinned,
        ${hasStatus ? "COUNT(CASE WHEN state = 'active' AND valid_to IS NULL AND status = 'stressed' THEN 1 END)" : '0'} AS stressed
      FROM node
      WHERE scope = ? ${branchFilter}
    `).get(...params)

    const recentRows = activeStore.db.prepare(`
      SELECT id, kind, claim, branch, pin, state, valid_to, q_value, seen
        ${hasStatus ? ', status' : ''}
        ${hasStressReason ? ', stress_reason' : ''}
      FROM node
      WHERE scope = ? AND state = 'active' AND valid_to IS NULL ${branchFilter}
      ORDER BY pin DESC, seen DESC
      LIMIT 10
    `).all(...params)

    const branches = listAllBranches(activeStore, scope)
    return {
      scope,
      branch: activeBranch,
      counts: {
        active: countsRow?.active ?? 0,
        pinned: countsRow?.pinned ?? 0,
        stressed: countsRow?.stressed ?? 0,
        total: countsRow?.total ?? 0,
      },
      branches,
      recentNodes: recentRows.map(row => ({
        id: row.id,
        kind: row.kind,
        claim: row.claim,
        branch: row.branch ?? '*',
        pin: Boolean(row.pin),
        status: hasStatus ? (row.status ?? 'healthy') : 'healthy',
        stress_reason: hasStressReason ? (row.stress_reason ?? null) : null,
        q_value: row.q_value ?? 0.5,
        seen: row.seen,
      })),
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params } = msg
    const hasId = id !== undefined && id !== null

    const ok = result => (hasId ? { jsonrpc: '2.0', id, result } : null)
    const err = (code, message) => (hasId ? { jsonrpc: '2.0', id, error: { code, message } } : null)

    try {
      if (method === 'initialize') {
        const protocolVersion = typeof params?.protocolVersion === 'string'
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION
        return ok({
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: { name, version },
        })
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null
      }

      if (method === 'ping') {
        return ok({})
      }

      if (method === 'tools/list') {
        return ok({ tools: TOOL_DEFS })
      }

      if (method === 'resources/list') {
        return ok({
          resources: [{
            uri: RESOURCE_URI,
            name: 'Current dsh-soul Branch',
            description: 'Active, pinned, and stressed counts, branch list, and recent key nodes for the current branch.',
            mimeType: 'application/json',
          }],
        })
      }

      if (method === 'resources/read') {
        const uri = params?.uri
        if (uri !== RESOURCE_URI) return err(-32002, `Resource not found: ${uri}`)
        return ok({
          contents: [{
            uri: RESOURCE_URI,
            mimeType: 'application/json',
            text: JSON.stringify(buildBranchResource(), null, 2),
          }],
        })
      }

      if (method === 'tools/call') {
        const toolName = params?.name
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}

        if (toolName === 'soul_recall') {
          const query = String(args.query ?? '').trim()
          if (!query) return err(-32602, 'query must be a non-empty string')
          const rawLimit = Number(args.limit)
          const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 5
          const targetBranch = sanitizeBranch(args.branch, activeBranch)
          const healer = await loadHealer()

          let mode = 'rrf-2ch'
          let entries = []
          try {
            const res = rankedRecall(activeStore, scope, query, {
              limit,
              branch: targetBranch,
              includeSuperseded: false,
              includeRetired: false,
            })
            mode = res.mode ?? 'rrf-2ch'
            entries = (res.items ?? []).map(item => ({
              node: item.node,
              score: item.finalScore ?? item.score ?? null,
            }))
          } catch {
            mode = 'searchNodes-fallback'
            const rows = activeStore.searchNodes(scope, query, limit, {
              branch: targetBranch,
              includeSuperseded: false,
              includeRetired: false,
            })
            entries = rows.map(node => ({ node, score: null }))
          }

          if (!entries.length) {
            return ok({
              content: [{ type: 'text', text: 'No matching dsh-soul memories found.' }],
              isError: false,
            })
          }

          const lines = entries.map(({ node, score }) =>
            formatNodeLine(node, score, stressedPrefixFor(node, healer)))
          return ok({
            content: [{
              type: 'text',
              text: `Found ${entries.length} memory node(s) on branch "${targetBranch}" (${mode}):\n${lines.join('\n')}`,
            }],
            isError: false,
          })
        }

        if (toolName === 'soul_absorb') {
          const rawClaim = String(args.claim ?? '').trim()
          if (!rawClaim) return err(-32602, 'claim must be a non-empty string')
          const claim = safeClaimText(rawClaim, 400)
          const kind = ALLOWED_KINDS.has(args.kind) ? args.kind : 'decision'
          const pin = Boolean(args.pin)
          const targetBranch = sanitizeBranch(args.branch, activeBranch)
          const pathsGlob = typeof args.paths_glob === 'string' && args.paths_glob.trim()
            ? bounded(oneLine(args.paths_glob.trim()), 200)
            : null
          const source = typeof args.source === 'string' && args.source.trim()
            ? bounded(oneLine(args.source.trim()), 64)
            : 'mcp'

          const nodeId = hash(`${scope}\u0000${targetBranch}\u0000${kind}\u0000${claim}`).slice(0, 16)
          const node = {
            id: nodeId,
            kind,
            claim,
            branch: targetBranch,
            paths_glob: pathsGlob,
            pin,
            source,
          }
          activeStore.recordNodes(scope, { nodes: [node] })
          return ok({
            content: [{
              type: 'text',
              text: `Absorbed node ${nodeId} (${kind}${pin ? ', pinned' : ''}) on branch "${targetBranch}": ${claim}`,
            }],
            isError: false,
          })
        }

        if (toolName === 'soul_heal') {
          const nodeId = String(args.nodeId ?? '').trim()
          const rawCorrection = String(args.correction ?? '').trim()
          if (!nodeId || !rawCorrection) return err(-32602, 'nodeId and correction must be non-empty strings')

          const oldNode = activeStore.nodeRow(nodeId)
          if (!oldNode || oldNode.scope !== scope) {
            return err(-32000, `Node not found: ${nodeId}`)
          }

          const correction = safeClaimText(rawCorrection, 400)
          const targetBranch = typeof args.branch === 'string' && args.branch.trim()
            ? args.branch.trim()
            : (oldNode.branch ?? activeBranch)
          const ts = typeof activeStore.now === 'function' ? activeStore.now() : clockNow()
          const newId = hash(`${scope}\u0000${targetBranch}\u0000${oldNode.kind}\u0000${correction}`).slice(0, 16)
          const newNode = {
            id: newId,
            kind: oldNode.kind,
            claim: correction,
            anchor: oldNode.anchor ?? null,
            paths_glob: oldNode.paths_glob ?? null,
            branch: targetBranch,
            pin: Boolean(oldNode.pin),
            source: 'correction',
          }

          activeStore.recordNodes(scope, {
            nodes: [newNode],
            edges: [{ src: newId, dst: nodeId, rel: 'supersedes', w: 1 }],
          })
          activeStore.supersede(nodeId, ts, newId)

          const healer = await loadHealer()
          let quarantinedIds = [nodeId]
          let stressedIds = []
          if (typeof healer?.propagateSelfHealWave === 'function') {
            const wave = healer.propagateSelfHealWave(activeStore, scope, newNode, [oldNode], { now: ts })
            quarantinedIds = wave?.quarantinedIds ?? quarantinedIds
            stressedIds = wave?.stressedIds ?? []
          } else if (typeof activeStore.setNodeStatus === 'function') {
            activeStore.setNodeStatus(nodeId, 'quarantined', `superseded_by:${newId}`)
          } else if (hasNodeColumn(activeStore.db, 'status')) {
            const hasReason = hasNodeColumn(activeStore.db, 'stress_reason')
            if (hasReason) {
              activeStore.db.prepare("UPDATE node SET status='quarantined', stress_reason=? WHERE id=?")
                .run(`superseded_by:${newId}`, nodeId)
            } else {
              activeStore.db.prepare("UPDATE node SET status='quarantined' WHERE id=?").run(nodeId)
            }
          }

          return ok({
            content: [{
              type: 'text',
              text: `Healed ${nodeId} -> ${newId} (quarantined: ${quarantinedIds.length}, stressed: ${stressedIds.length})`,
            }],
            isError: false,
          })
        }

        if (toolName === 'soul_fork') {
          const targetBranch = String(args.branch ?? '').trim()
          if (!targetBranch) return err(-32602, 'branch must be a non-empty string')
          const parentBranch = sanitizeBranch(args.parentBranch, '*')
          const label = args.label === null || args.label === undefined
            ? null
            : bounded(oneLine(String(args.label).trim()), 120) || null

          let created = null
          if (typeof activeStore.forkBranch === 'function') {
            created = activeStore.forkBranch(scope, targetBranch, parentBranch, label)
          } else {
            const existing = readMetaBranches(activeStore, scope)
            const entry = {
              scope,
              branch_id: targetBranch,
              parent_branch_id: parentBranch,
              label,
              created_at: typeof activeStore.now === 'function' ? activeStore.now() : clockNow(),
            }
            const next = existing.filter(b => b?.branch_id !== targetBranch)
            next.push(entry)
            activeStore.writeMeta(branchMetaKey(scope), JSON.stringify(next))
            created = entry
          }

          activeBranch = targetBranch
          return ok({
            content: [{
              type: 'text',
              text: `Forked branch "${targetBranch}" from "${parentBranch}"${label ? ` (${label})` : ''} and switched active branch.`,
            }],
            isError: false,
            branch: created,
          })
        }

        return err(-32601, `Unknown tool: ${toolName}`)
      }

      if (!hasId) return null
      return err(-32601, `Method not found: ${method}`)
    } catch (e) {
      return err(-32000, String(e?.message || e))
    }
  }

  function startStdio(input = process.stdin, output = process.stdout) {
    const state = { buffer: Buffer.alloc(0), framing: 'ndjson' }
    let chain = Promise.resolve()
    let closed = false

    const writeResponse = obj => {
      const json = JSON.stringify(obj)
      if (state.framing === 'content-length') {
        const bytes = Buffer.byteLength(json, 'utf8')
        output.write(`Content-Length: ${bytes}\r\n\r\n${json}`)
      } else {
        output.write(`${json}\n`)
      }
    }

    const enqueueRaw = item => {
      chain = chain.then(async () => {
        if (item.parseError) {
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }
        let msg
        try {
          msg = JSON.parse(item.raw)
        } catch {
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }
        const res = await handleMessage(msg)
        if (res) writeResponse(res)
      }).catch(e => {
        process.stderr.write(`[dsh-soul mcp] ${e?.message || e}\n`)
      })
    }

    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      state.buffer = state.buffer.length ? Buffer.concat([state.buffer, buf]) : buf
      for (const item of parseFramedMessages(state)) enqueueRaw(item)
    }

    const onEnd = () => {
      const rest = state.buffer.toString('utf8').trim()
      state.buffer = Buffer.alloc(0)
      if (rest) enqueueRaw({ raw: rest })
    }

    const stop = async () => {
      if (closed) return
      closed = true
      input.off?.('data', onData)
      input.off?.('end', onEnd)
      await chain
    }

    input.on('data', onData)
    input.on('end', onEnd)
    activeStop = stop
    return { stop }
  }

  function close() {
    const stopping = activeStop
    activeStop = null
    if (stopping) stopping().catch(() => {})
    if (ownsStore) activeStore.close()
  }

  return { handleMessage, startStdio, close }
}
