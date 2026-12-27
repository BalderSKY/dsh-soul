import { entities as extractEntities, terms as extractTerms, hash } from './util.js'

/**
 * Self-Heal Wave, conflict guardrails, and stressed badge formatting.
 *
 * Adapted from dsh-neuro-spore's healer to dsh-soul's SQLite node/edge schema.
 * Works seamlessly against both v11 stores (with `status`, `stress_reason`, `setNodeStatus`)
 * and v10 stores (graceful SQL / `setNodeStaleCheck` fallback).
 */

export const NEGATION_REPLACE_RE = /(不再使用|弃用|废弃|禁用|禁止使用|替换为|替换成|改为|改用|切换到|迁移到|替代|取代|推翻|instead of|replace[sd]?|migrat(?:e|ed|ing)\s+from|switch(?:ed)?\s+to|deprecat(?:e|ed)|do not use|don't use|no longer|ban(?:ned)?|forbid(?:den)?|drop(?:ped)?|remove[sd]?)/i
export const SCOPED_EXCEPTION_RE = /(仅在|只在|除了|特例|临时|热循环中|调试时|测试中|only\s+(?:in|for|when)|except\s+(?:in|for|when)|hot\s+loop|temporary|temporarily|workaround)/i
export const STRESSED_BADGE = '[已存疑·待核实源码]'

const EXPLICIT_DEPRECATION_RE = /(不再|弃用|废弃|deprecated?|no longer|迁移到|migrat(?:e|ed|ing))/i

function nodeText(node) {
  return String(node?.claim ?? node?.content ?? '')
}

function isAuthoritativeNode(node) {
  if (!node) return false
  return node.pin === 1 || node.pin === true || node.kind === 'constraint' || node.kind === 'axiom'
}

function canOverrideAuthority(node) {
  if (!node) return false
  if (isAuthoritativeNode(node)) return true
  const src = String(node.source ?? '').toLowerCase()
  return src === 'correction' || src === 'user_correction'
}

function entitiesOfNode(node) {
  const out = new Set()
  if (Array.isArray(node?.entities)) {
    for (const e of node.entities) {
      const s = String(e ?? '').trim().toLowerCase()
      if (s.length >= 2) out.add(s)
    }
  }
  const text = nodeText(node)
  for (const e of extractEntities(text)) {
    const s = String(e ?? '').trim().toLowerCase()
    if (s.length >= 2) out.add(s)
  }
  if (out.size === 0) {
    for (const t of extractTerms(text, 32)) {
      const s = String(t ?? '').trim().toLowerCase()
      if (s.length >= 2) out.add(s)
    }
  }
  return out
}

function hasEntityOverlap(a, b) {
  const setA = entitiesOfNode(a)
  const setB = entitiesOfNode(b)
  for (const item of setA) {
    if (setB.has(item)) return true
  }
  // Fallback for very short ascii tokens like `v1`/`v2` or `db`
  const textB = nodeText(b).toLowerCase()
  for (const tok of nodeText(a).toLowerCase().match(/[a-z0-9_.-]{2,}/g) ?? []) {
    if (textB.includes(tok) && !/^(?:do|not|use|from|with|that|this|into|the|and|for|are|was|were|now|instead|replace|switch|migrate|deprecate|banned|dropped|removed)$/.test(tok)) {
      return true
    }
  }
  return false
}

function readNodeColumns(db) {
  if (!db || typeof db.prepare !== 'function') return new Set()
  try {
    return new Set(db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
  } catch {
    return new Set()
  }
}

function fetchNode(store, nodeId) {
  if (!store || !nodeId) return null
  if (typeof store.nodeRow === 'function') return store.nodeRow(nodeId)
  if (typeof store.getNode === 'function') return store.getNode(nodeId)
  if (store.db) {
    try {
      return store.db.prepare('SELECT * FROM node WHERE id=?').get(nodeId) ?? null
    } catch {
      return null
    }
  }
  return null
}

function fetchEdges(store, scope) {
  if (!store) return []
  if (typeof store.edgesForScope === 'function') return store.edgesForScope(scope) ?? []
  if (typeof store.getEdges === 'function') return store.getEdges(scope) ?? []
  if (store.db) {
    try {
      return store.db.prepare('SELECT id, src, dst, rel, w, created FROM edge WHERE scope=?').all(scope)
    } catch {
      return []
    }
  }
  return []
}

function edgeEndpoints(edge) {
  const rel = String(edge?.rel ?? edge?.relation ?? '')
  const src = edge?.src ?? edge?.sourceId ?? null
  const dst = edge?.dst ?? edge?.targetId ?? null
  return { src, dst, rel }
}

function isDerivedRel(rel) {
  return rel === 'derived' || rel === 'derived_from'
}

function isActiveNode(node) {
  if (!node) return false
  if (node.state === 'retired' || node.state === 'tombstoned' || node.state === 'archived' || node.state === 'quarantined') return false
  if (node.status === 'archived' || node.status === 'quarantined') return false
  if (node.valid_to != null) return false
  return true
}

function applyStressedStatus(store, node, reason, confidenceFactor, now) {
  const cols = readNodeColumns(store.db)
  if (typeof store.setNodeStatus === 'function') {
    store.setNodeStatus(node.id, 'stressed', reason)
  } else if (store.db && cols.has('status')) {
    if (cols.has('stress_reason')) {
      store.db.prepare('UPDATE node SET status=?, stress_reason=?, seen=? WHERE id=?').run('stressed', reason, now, node.id)
    } else {
      store.db.prepare('UPDATE node SET status=?, seen=? WHERE id=?').run('stressed', now, node.id)
    }
  } else if (typeof store.setNodeStaleCheck === 'function') {
    store.setNodeStaleCheck(node.id, 1)
  } else if (store.db && cols.has('stale_check')) {
    store.db.prepare('UPDATE node SET stale_check=1, seen=? WHERE id=?').run(now, node.id)
  }

  // Gently scale q_value (and confidence if present) without deleting or retiring the node.
  const hasQ = node.q_value != null && Number.isFinite(Number(node.q_value))
  const nextQ = hasQ ? Math.max(0.05, Number(node.q_value) * confidenceFactor) : null
  if (nextQ !== null) {
    if (typeof store.updateNodeUtility === 'function') {
      store.updateNodeUtility(node.id, { q_value: nextQ })
    } else if (store.db && cols.has('q_value')) {
      store.db.prepare('UPDATE node SET q_value=? WHERE id=?').run(nextQ, node.id)
    }
  }
  if (node.confidence != null && Number.isFinite(Number(node.confidence)) && store.db && cols.has('confidence')) {
    const nextConf = Math.max(0.2, Number(node.confidence) * confidenceFactor)
    store.db.prepare('UPDATE node SET confidence=? WHERE id=?').run(nextConf, node.id)
  }
  if (typeof store.bump === 'function') store.bump()
  if (typeof store.graphEpoch === 'number') store.graphEpoch++
}

function applyQuarantinedStatus(store, scope, oldNode, newNode, now) {
  const cols = readNodeColumns(store.db)
  const reason = `已被新节点 ${newNode.id} 推翻`
  if (typeof store.setNodeStatus === 'function') {
    store.setNodeStatus(oldNode.id, 'quarantined', reason)
  } else if (store.db && cols.has('status')) {
    if (cols.has('stress_reason')) {
      store.db.prepare('UPDATE node SET status=?, stress_reason=?, seen=? WHERE id=?').run('quarantined', reason, now, oldNode.id)
    } else {
      store.db.prepare('UPDATE node SET status=?, seen=? WHERE id=?').run('quarantined', now, oldNode.id)
    }
  }
  if (typeof store.supersede === 'function') {
    store.supersede(oldNode.id, now, newNode.id)
  } else if (store.db && cols.has('valid_to')) {
    if (cols.has('superseded_by')) {
      store.db.prepare('UPDATE node SET valid_to=COALESCE(valid_to, ?), superseded_by=COALESCE(superseded_by, ?), seen=? WHERE id=? AND scope=?')
        .run(now, newNode.id, now, oldNode.id, scope)
    } else {
      store.db.prepare('UPDATE node SET valid_to=COALESCE(valid_to, ?), seen=? WHERE id=? AND scope=?')
        .run(now, now, oldNode.id, scope)
    }
  }
  const hasQ = oldNode.q_value != null && Number.isFinite(Number(oldNode.q_value))
  const minQ = hasQ ? Math.min(Number(oldNode.q_value), 0.05) : 0.05
  if (typeof store.updateNodeUtility === 'function') {
    store.updateNodeUtility(oldNode.id, { q_value: minQ })
  } else if (store.db && cols.has('q_value')) {
    store.db.prepare('UPDATE node SET q_value=? WHERE id=?').run(minQ, oldNode.id)
  }
  if (typeof store.bump === 'function') store.bump()
  if (typeof store.graphEpoch === 'number') store.graphEpoch++
}

function linkEdge(store, scope, src, dst, rel, now) {
  if (!src || !dst || src === dst) return null
  if (typeof store.link === 'function') {
    store.link(scope, { src, dst, rel, delta: 1.0, cap: 5, mode: 'max' })
  } else if (store.db) {
    try {
      const edgeId = hash(`${scope}\u0000${src}\u0000${dst}\u0000${rel}`)
      store.db.prepare('INSERT OR IGNORE INTO edge(id,scope,src,dst,rel,w,created) VALUES (?,?,?,?,?,?,?)')
        .run(edgeId, scope, src, dst, rel, 1.0, now)
    } catch { /* ignore */ }
  }
  return { src, dst, rel }
}

/**
 * Evaluate the 3+1 self-heal conflict guardrails before allowing `newNode` to quarantine `candidate`.
 *
 * Guardrail 1 (authority): non-constraint/non-correction cannot silently quarantine pinned/constraint rules.
 * Guardrail 2 (scoped exception): scoped exceptions ("only in hot loop", "workaround", etc.)
 *   do not nuke global rules unless explicitly deprecating them.
 * Guardrail 3 (same-polarity agreement): two statements both deprecating/migrating the same entity
 *   agree rather than conflict.
 * Guardrail 4 (same-turn non-self-quarantine): matching `sameTurnKey`, `sourceTurnId`, or `turn`
 *   does not self-quarantine.
 *
 * @param {object} newNode
 * @param {object} candidate
 * @param {{ sameTurnKey?: string }} [options]
 * @returns {{ blocked: boolean, reason: string | null }}
 */
export function isGuardedConflict(newNode, candidate, { sameTurnKey = null } = {}) {
  if (!newNode || !candidate) return { blocked: true, reason: 'missing_node' }
  if (newNode.id && candidate.id && newNode.id === candidate.id) {
    return { blocked: true, reason: 'same_node' }
  }

  // Guardrail 4: same-turn non-self-quarantine
  if (sameTurnKey) {
    const a = newNode[sameTurnKey]
    const b = candidate[sameTurnKey]
    if (a !== undefined && a !== null && a === b) {
      return { blocked: true, reason: 'same_turn' }
    }
  }
  if (newNode.sameTurnKey != null && candidate.sameTurnKey != null && newNode.sameTurnKey === candidate.sameTurnKey) {
    return { blocked: true, reason: 'same_turn' }
  }
  if (newNode.sourceTurnId != null && candidate.sourceTurnId != null && newNode.sourceTurnId === candidate.sourceTurnId) {
    return { blocked: true, reason: 'same_turn' }
  }
  if (newNode.turn != null && candidate.turn != null && newNode.turn === candidate.turn) {
    if (newNode.session == null || candidate.session == null || newNode.session === candidate.session) {
      return { blocked: true, reason: 'same_turn' }
    }
  }

  // Guardrail 1: authority
  if (isAuthoritativeNode(candidate) && !canOverrideAuthority(newNode)) {
    return { blocked: true, reason: 'authority_guardrail' }
  }

  const newText = nodeText(newNode)
  const oldText = nodeText(candidate)

  // Guardrail 2: scoped exception
  if (SCOPED_EXCEPTION_RE.test(newText) && !EXPLICIT_DEPRECATION_RE.test(newText)) {
    return { blocked: true, reason: 'scoped_exception' }
  }

  // Guardrail 3: same-polarity agreement
  if (NEGATION_REPLACE_RE.test(newText) && NEGATION_REPLACE_RE.test(oldText) && hasEntityOverlap(newNode, candidate)) {
    return { blocked: true, reason: 'same_polarity_agreement' }
  }

  return { blocked: false, reason: null }
}

/**
 * Broadcast a 2-hop `stressed` warning wave along reverse `derived` / `derived_from` edges.
 * Edge convention: `child --derived--> parent` (or `child --derived_from--> parent`).
 *
 * @param {object} store
 * @param {string} scope
 * @param {string[]} rootIds
 * @param {string} reasonPrefix
 * @param {{ maxHops?: number, now?: number, confidenceFactor?: number }} [options]
 * @returns {{ stressedIds: string[], hops: Record<string, number> }}
 */
export function broadcastStressedWave(
  store,
  scope,
  rootIds,
  reasonPrefix = '上游认知已被推翻',
  { maxHops = 2, now = Date.now(), confidenceFactor = 0.7 } = {},
) {
  const roots = new Set((rootIds ?? []).filter(Boolean))
  if (roots.size === 0 || !store || maxHops <= 0) {
    return { stressedIds: [], hops: {} }
  }

  // Reverse adjacency: parent -> [children derived from parent]
  const dependents = new Map()
  for (const edge of fetchEdges(store, scope)) {
    const { src, dst, rel } = edgeEndpoints(edge)
    if (!isDerivedRel(rel) || !src || !dst) continue
    let list = dependents.get(dst)
    if (!list) {
      list = []
      dependents.set(dst, list)
    }
    list.push(src)
  }

  const visited = new Set(roots)
  const queue = [...roots].map(id => ({ id, depth: 0 }))
  const stressedIds = []
  const hops = {}

  while (queue.length > 0) {
    const { id, depth } = queue.shift()
    if (depth >= maxHops) continue
    for (const childId of dependents.get(id) ?? []) {
      if (visited.has(childId)) continue
      visited.add(childId)
      const child = fetchNode(store, childId)
      if (!isActiveNode(child)) continue
      const hop = depth + 1
      const reason = `${reasonPrefix}: ${id} (hop ${hop})`
      applyStressedStatus(store, child, reason, confidenceFactor, now)
      stressedIds.push(child.id)
      hops[child.id] = hop
      queue.push({ id: child.id, depth: hop })
    }
  }

  return { stressedIds, hops }
}

/**
 * Quarantine upstream contradicted roots, wire `supersedes` and `contradicts` edges,
 * and broadcast a 2-hop `stressed` wave to downstream derived dependents.
 *
 * If contradicted node B is derived from contradicted node A, B is kept active and
 * marked `stressed` via the wave instead of blindly quarantined.
 *
 * @param {object} store
 * @param {string} scope
 * @param {object} newNode
 * @param {object[]} contradictedNodes
 * @param {{ now?: number, maxHops?: number }} [options]
 * @returns {{ quarantinedIds: string[], stressedIds: string[], edges: Array<{src: string, dst: string, rel: string}> }}
 */
export function propagateSelfHealWave(
  store,
  scope,
  newNode,
  contradictedNodes,
  { now = Date.now(), maxHops = 2 } = {},
) {
  const candidates = (contradictedNodes ?? []).filter(n => n && n.id && !isGuardedConflict(newNode, n).blocked)
  if (!candidates.length || !store) {
    return { quarantinedIds: [], stressedIds: [], edges: [] }
  }

  const candSet = new Set(candidates.map(n => n.id))
  const derivedParents = new Map() // childId -> parentId[]
  for (const edge of fetchEdges(store, scope)) {
    const { src, dst, rel } = edgeEndpoints(edge)
    if (!isDerivedRel(rel) || !src || !dst) continue
    let list = derivedParents.get(src)
    if (!list) {
      list = []
      derivedParents.set(src, list)
    }
    list.push(dst)
  }

  const hasContradictedAncestor = nodeId => {
    const seen = new Set([nodeId])
    const queue = [{ id: nodeId, depth: 0 }]
    while (queue.length > 0) {
      const { id, depth } = queue.shift()
      if (depth >= maxHops) continue
      for (const pId of derivedParents.get(id) ?? []) {
        if (seen.has(pId)) continue
        seen.add(pId)
        if (candSet.has(pId)) return true
        queue.push({ id: pId, depth: depth + 1 })
      }
    }
    return false
  }

  const rootContradictions = candidates.filter(n => !hasContradictedAncestor(n.id))
  const quarantineTargets = rootContradictions.length > 0 ? rootContradictions : candidates

  const quarantinedIds = []
  const edges = []

  for (const oldNode of quarantineTargets) {
    applyQuarantinedStatus(store, scope, oldNode, newNode, now)
    const sup = linkEdge(store, scope, newNode.id, oldNode.id, 'supersedes', now)
    if (sup) edges.push(sup)
    const con = linkEdge(store, scope, newNode.id, oldNode.id, 'contradicts', now)
    if (con) edges.push(con)
    quarantinedIds.push(oldNode.id)
  }

  const { stressedIds } = broadcastStressedWave(
    store,
    scope,
    quarantinedIds,
    '上游认知已被推翻',
    { maxHops, now },
  )

  return { quarantinedIds, stressedIds, edges }
}

/**
 * Return the stressed warning badge prefix when a node is marked `stressed`.
 * @param {object} node
 * @returns {string}
 */
export function formatStressedPrefix(node) {
  return node?.status === 'stressed' ? `${STRESSED_BADGE} ` : ''
}
