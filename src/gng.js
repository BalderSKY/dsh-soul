/**
 * Online Growing Neural Gas (GNG) topology per (scope, branchId) (H-MEM Level 1 Module Capsules).
 * Clusters vectors into functional lobes with zero manual tags, using Store GNG methods
 * when available or an automatic clean in-memory adapter for minimal stores.
 */

import { euclideanDistanceSq, normalizeVec } from './embedder.js'
import { id as makeUuid, oneLine } from './util.js'

function lerpNormalize(a, b, rate) {
  const len = Math.min(a.length, b.length)
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    out[i] = a[i] + rate * (b[i] - a[i])
  }
  return normalizeVec(out)
}

function midpointNormalize(a, b) {
  const len = Math.min(a.length, b.length)
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    out[i] = 0.5 * (a[i] + b[i])
  }
  return normalizeVec(out)
}

function buildLobeLabel(hints = [], fallbackId = 'core') {
  const uniq = []
  for (const h of hints) {
    const clean = oneLine(String(h ?? '')).trim().toLowerCase().replace(/\s+/g, '-').slice(0, 20)
    if (clean && !uniq.includes(clean)) uniq.push(clean)
    if (uniq.length >= 2) break
  }
  return uniq.length > 0 ? `lobe:${uniq.join('/')}` : `lobe:${String(fallbackId).slice(-4)}`
}

function toFloat32(vec) {
  if (!vec) return new Float32Array(0)
  if (vec instanceof Float32Array) return Float32Array.from(vec)
  if (Array.isArray(vec)) return Float32Array.from(vec)
  if (ArrayBuffer.isView(vec) && vec.byteLength > 0 && vec.byteLength % 4 === 0) {
    const aligned = new Uint8Array(vec.byteLength)
    aligned.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength))
    return new Float32Array(aligned.buffer)
  }
  if (vec instanceof ArrayBuffer && vec.byteLength > 0 && vec.byteLength % 4 === 0) {
    return new Float32Array(vec.slice(0))
  }
  return new Float32Array(0)
}

function normUnit(raw) {
  return {
    id: String(raw.id),
    label: String(raw.label ?? `lobe:${String(raw.id).slice(-4)}`),
    vector: toFloat32(raw.vector),
    error: Number(raw.error) || 0,
    memberCount: Number(raw.memberCount ?? raw.member_count) || 0,
    tombstone: Boolean(raw.tombstone),
    createdAt: Number(raw.createdAt ?? raw.created_at) || 0,
    updatedAt: Number(raw.updatedAt ?? raw.updated_at) || 0,
  }
}

function normEdge(raw) {
  return {
    sourceId: String(raw.sourceId ?? raw.source_id),
    targetId: String(raw.targetId ?? raw.target_id),
    age: Number(raw.age) || 0,
    tombstone: Boolean(raw.tombstone),
    updatedAt: Number(raw.updatedAt ?? raw.updated_at) || 0,
  }
}

function createMemoryAdapter() {
  const unitBuckets = new Map()
  const edgeBuckets = new Map()
  const key = (scope, branchId) => `${scope}\0${branchId}`
  const edgeKey = (a, b) => `${a}\0${b}`

  return {
    getGngUnits(scope, branchId = '*') {
      const m = unitBuckets.get(key(scope, branchId))
      if (!m) return []
      return [...m.values()].filter(u => !u.tombstone).map(u => ({ ...u, vector: Float32Array.from(u.vector) }))
    },
    upsertGngUnit(scope, branchId = '*', unit) {
      const k = key(scope, branchId)
      let m = unitBuckets.get(k)
      if (!m) {
        m = new Map()
        unitBuckets.set(k, m)
      }
      const normalized = normUnit(unit)
      m.set(normalized.id, normalized)
    },
    getGngEdges(scope, branchId = '*') {
      const m = edgeBuckets.get(key(scope, branchId))
      if (!m) return []
      return [...m.values()].filter(e => !e.tombstone).map(e => ({ ...e }))
    },
    upsertGngEdge(scope, branchId = '*', edge) {
      const k = key(scope, branchId)
      let m = edgeBuckets.get(k)
      if (!m) {
        m = new Map()
        edgeBuckets.set(k, m)
      }
      const normalized = normEdge(edge)
      m.set(edgeKey(normalized.sourceId, normalized.targetId), normalized)
    },
  }
}

function hasStoreGngApi(store) {
  return Boolean(
    store
    && typeof store.getGngUnits === 'function'
    && typeof store.upsertGngUnit === 'function'
    && typeof store.getGngEdges === 'function'
    && typeof store.upsertGngEdge === 'function',
  )
}

function makeLobeId() {
  return `lobe_${makeUuid().slice(0, 8)}`
}

export class GngTopology {
  /**
   * @param {object | null} store Store implementing GNG CRUD methods, or minimal/null store.
   * @param {object} [opts]
   */
  constructor(store, opts = {}) {
    this.store = hasStoreGngApi(store) ? store : createMemoryAdapter()
    this.usingMemoryAdapter = this.store !== store
    this.maxUnits = Number(opts.maxUnits) || 24
    this.maxAge = Number(opts.maxAge) || 25
    this.splitInterval = Number(opts.splitInterval) || 6
    this.epsB = Number(opts.epsB) || 0.22
    this.epsN = Number(opts.epsN) || 0.06
    this.alpha = Number(opts.alpha) || 0.5
    this.beta = Number(opts.beta) || 0.995
    this._obsCounts = new Map()
  }

  _now() {
    return typeof this.store._now === 'function' ? this.store._now() : Date.now()
  }

  _getUnits(scope, branchId) {
    return (this.store.getGngUnits(scope, branchId) ?? [])
      .map(normUnit)
      .filter(u => !u.tombstone && u.vector.length > 0)
  }

  _getEdges(scope, branchId) {
    return (this.store.getGngEdges(scope, branchId) ?? [])
      .map(normEdge)
      .filter(e => !e.tombstone)
  }

  _putEdge(scope, branchId, edge, existingEdges) {
    // Reuse existing orientation if (targetId, sourceId) is already stored.
    const reversed = existingEdges?.find(
      e => e.sourceId === edge.targetId && e.targetId === edge.sourceId,
    )
    const sourceId = reversed ? reversed.sourceId : edge.sourceId
    const targetId = reversed ? reversed.targetId : edge.targetId
    this.store.upsertGngEdge(scope, branchId, {
      sourceId,
      targetId,
      age: edge.age,
      tombstone: Boolean(edge.tombstone),
      updatedAt: edge.updatedAt,
    })
  }

  /**
   * Observe a vector on (scope, branchId), updating units, edges, aging, and splitting.
   * @param {string} scope
   * @param {string} branchId
   * @param {Float32Array | number[]} vector
   * @param {string[]} [hintTerms=[]]
   * @returns {{ lobeId: string | null, runnerUpId: string | null, distance: number, unitCount: number, splitCreated: boolean }}
   */
  observe(scope, branchId, vector, hintTerms = []) {
    const s = scope || 'default'
    const b = branchId || '*'
    if (!vector || !vector.length) {
      return { lobeId: null, runnerUpId: null, distance: 0, unitCount: 0, splitCreated: false }
    }
    const x = normalizeVec(vector)
    const units = this._getUnits(s, b)
    const edges = this._getEdges(s, b)
    const ts = this._now()

    if (units.length === 0) {
      const id = makeLobeId()
      this.store.upsertGngUnit(s, b, {
        id,
        label: buildLobeLabel(hintTerms, id),
        vector: x,
        error: 0,
        memberCount: 1,
        tombstone: false,
        createdAt: ts,
        updatedAt: ts,
      })
      return { lobeId: id, runnerUpId: null, distance: 0, unitCount: 1, splitCreated: false }
    }

    if (units.length === 1) {
      const existing = units[0]
      const dist = euclideanDistanceSq(x, existing.vector)
      if (dist > 0.35 && this.maxUnits >= 2) {
        const id = makeLobeId()
        this.store.upsertGngUnit(s, b, {
          id,
          label: buildLobeLabel(hintTerms, id),
          vector: x,
          error: dist * 0.5,
          memberCount: 1,
          tombstone: false,
          createdAt: ts,
          updatedAt: ts,
        })
        this._putEdge(s, b, { sourceId: existing.id, targetId: id, age: 0, tombstone: false, updatedAt: ts }, edges)
        return { lobeId: id, runnerUpId: existing.id, distance: dist, unitCount: 2, splitCreated: true }
      }
      const moved = lerpNormalize(existing.vector, x, this.epsB)
      this.store.upsertGngUnit(s, b, {
        ...existing,
        vector: moved,
        error: existing.error + dist,
        memberCount: existing.memberCount + 1,
        tombstone: false,
        updatedAt: ts,
      })
      return { lobeId: existing.id, runnerUpId: null, distance: dist, unitCount: 1, splitCreated: false }
    }

    // 1. Find winner s1 and runner-up s2.
    const ranked = units
      .map(u => ({ unit: u, dist: euclideanDistanceSq(x, u.vector) }))
      .sort((a, b) => a.dist - b.dist || (a.unit.id < b.unit.id ? -1 : 1))
    const s1 = ranked[0].unit
    const s2 = ranked[1].unit
    const d1 = ranked[0].dist

    // 2. Build adjacency for s1.
    const adj = new Map()
    for (const u of units) adj.set(u.id, [])
    for (const e of edges) {
      if (adj.has(e.sourceId)) adj.get(e.sourceId).push(e)
      if (adj.has(e.targetId)) adj.get(e.targetId).push(e)
    }

    // 3. Increment age of edges connected to s1 and prune expired edges.
    const unitMap = new Map(units.map(u => [u.id, u]))
    const s1NeighborIds = new Set()
    const deadNeighborCandidates = new Set()
    for (const e of adj.get(s1.id) ?? []) {
      const otherId = e.sourceId === s1.id ? e.targetId : e.sourceId
      const newAge = e.age + 1
      if (newAge > this.maxAge) {
        this.store.upsertGngEdge(s, b, { ...e, age: newAge, tombstone: true, updatedAt: ts })
        deadNeighborCandidates.add(otherId)
      } else {
        this.store.upsertGngEdge(s, b, { ...e, age: newAge, tombstone: false, updatedAt: ts })
        s1NeighborIds.add(otherId)
      }
    }

    // 4. Move winner s1 and its topological neighbors toward x.
    s1.error += d1
    s1.memberCount += 1
    s1.vector = lerpNormalize(s1.vector, x, this.epsB)
    s1.updatedAt = ts
    this.store.upsertGngUnit(s, b, s1)

    for (const nId of s1NeighborIds) {
      const nu = unitMap.get(nId)
      if (!nu) continue
      nu.vector = lerpNormalize(nu.vector, x, this.epsN)
      nu.updatedAt = ts
      this.store.upsertGngUnit(s, b, nu)
    }

    // 5. Connect or refresh edge (s1, s2) with age = 0.
    this._putEdge(s, b, { sourceId: s1.id, targetId: s2.id, age: 0, tombstone: false, updatedAt: ts }, edges)

    // 6. Prune isolated units created by edge expiration.
    if (deadNeighborCandidates.size > 0) {
      const liveEdges = this._getEdges(s, b)
      const deg = new Map()
      for (const e of liveEdges) {
        deg.set(e.sourceId, (deg.get(e.sourceId) ?? 0) + 1)
        deg.set(e.targetId, (deg.get(e.targetId) ?? 0) + 1)
      }
      for (const candId of deadNeighborCandidates) {
        if ((deg.get(candId) ?? 0) === 0 && unitMap.has(candId)) {
          const dead = unitMap.get(candId)
          this.store.upsertGngUnit(s, b, { ...dead, tombstone: true, updatedAt: ts })
          unitMap.delete(candId)
        }
      }
    }

    // 7. Periodic error-driven split.
    const countKey = `${s}\0${b}`
    const obsCount = (this._obsCounts.get(countKey) ?? 0) + 1
    this._obsCounts.set(countKey, obsCount)

    let splitCreated = false
    if (obsCount % this.splitInterval === 0 && unitMap.size < this.maxUnits) {
      const liveUnits = [...unitMap.values()]
      const liveEdges = this._getEdges(s, b)
      let q = liveUnits[0]
      for (const u of liveUnits) {
        if (u.error > q.error) q = u
      }

      let f = null
      for (const e of liveEdges) {
        const otherId = e.sourceId === q.id ? e.targetId : (e.targetId === q.id ? e.sourceId : null)
        if (!otherId) continue
        const cand = unitMap.get(otherId)
        if (cand && (!f || cand.error > f.error)) f = cand
      }

      if (q && f && q.error > 0.15) {
        const rId = makeLobeId()
        const rVec = midpointNormalize(q.vector, f.vector)
        q.error *= this.alpha
        f.error *= this.alpha
        const rErr = 0.5 * (q.error + f.error)
        this.store.upsertGngUnit(s, b, { ...q, updatedAt: ts })
        this.store.upsertGngUnit(s, b, { ...f, updatedAt: ts })
        this.store.upsertGngUnit(s, b, {
          id: rId,
          label: buildLobeLabel(hintTerms, rId),
          vector: rVec,
          error: rErr,
          memberCount: 1,
          tombstone: false,
          createdAt: ts,
          updatedAt: ts,
        })
        this._putEdge(s, b, { sourceId: q.id, targetId: f.id, age: 0, tombstone: true, updatedAt: ts }, liveEdges)
        this._putEdge(s, b, { sourceId: q.id, targetId: rId, age: 0, tombstone: false, updatedAt: ts }, liveEdges)
        this._putEdge(s, b, { sourceId: rId, targetId: f.id, age: 0, tombstone: false, updatedAt: ts }, liveEdges)
        splitCreated = true
      }
    }

    // 8. Periodic global error decay.
    if (obsCount % 4 === 0) {
      for (const u of this._getUnits(s, b)) {
        if (u.error > 0.001) {
          this.store.upsertGngUnit(s, b, { ...u, error: u.error * this.beta, updatedAt: ts })
        }
      }
    }

    const liveCount = this._getUnits(s, b).length
    return {
      lobeId: s1.id,
      runnerUpId: s2.id,
      distance: d1,
      unitCount: liveCount,
      splitCreated,
    }
  }

  /**
   * Return top k closest functional lobes for queryVec.
   * @param {string} scope
   * @param {string} branchId
   * @param {Float32Array | number[]} queryVec
   * @param {number} [k=2]
   * @returns {Array<{ id: string, label: string, score: number, memberCount: number }>}
   */
  topLobes(scope, branchId, queryVec, k = 2) {
    if (!queryVec || !queryVec.length || k <= 0) return []
    const s = scope || 'default'
    const b = branchId || '*'
    const units = this._getUnits(s, b)
    if (units.length === 0) return []
    const q = normalizeVec(queryVec)

    return units
      .map(u => {
        const distSq = euclideanDistanceSq(q, u.vector)
        const score = Math.max(0, 1 - distSq * 0.5)
        return {
          id: u.id,
          label: u.label,
          score,
          memberCount: u.memberCount,
        }
      })
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, k)
  }

  /**
   * Observe vector and return the assigned lobe id.
   * @param {string} scope
   * @param {string} branchId
   * @param {Float32Array | number[]} vector
   * @param {string[]} [hintTerms=[]]
   * @returns {string | null}
   */
  assignLobe(scope, branchId, vector, hintTerms = []) {
    return this.observe(scope, branchId, vector, hintTerms).lobeId
  }

  /**
   * Collect node IDs belonging to any of the given lobeIds.
   * @param {Array<object>} nodes
   * @param {Iterable<string | object>} lobeIds
   * @returns {Set<string>}
   */
  lobeNodeIds(nodes, lobeIds) {
    const target = new Set()
    for (const item of lobeIds ?? []) {
      const id = typeof item === 'string' ? item : (item?.id ?? item?.lobeId)
      if (id) target.add(String(id))
    }
    const out = new Set()
    if (target.size === 0 || !Array.isArray(nodes)) return out
    for (const n of nodes) {
      const lid = n?.lobe_id ?? n?.lobeId
      if (lid && target.has(String(lid)) && n.id != null) out.add(String(n.id))
    }
    return out
  }

  /**
   * Summarize active nodes grouped by GNG lobe for progressive disclosure.
   * @param {string} scope
   * @param {string} branchId
   * @param {Array<object>} nodes
   * @param {{ maxPerLobe?: number }} [opts]
   * @returns {Array<{ lobeId: string, label: string, nodeCount: number, sampleClaims: string[], nodeIds: string[] }>}
   */
  lobeSummaries(scope, branchId, nodes, { maxPerLobe = 4 } = {}) {
    if (!Array.isArray(nodes) || nodes.length === 0) return []
    const s = scope || 'default'
    const b = branchId || '*'
    const unitMap = new Map(this._getUnits(s, b).map(u => [u.id, u]))
    const groups = new Map()

    for (const n of nodes) {
      if (!n || n.state === 'retired' || n.valid_to != null) continue
      if (n.status === 'archived' || n.status === 'quarantined') continue
      const lid = n.lobe_id ?? n.lobeId
      if (!lid) continue
      const lobeId = String(lid)
      let arr = groups.get(lobeId)
      if (!arr) {
        arr = []
        groups.set(lobeId, arr)
      }
      arr.push(n)
    }

    const out = []
    for (const [lobeId, list] of groups.entries()) {
      list.sort((a, b) => {
        const pinDiff = (b.pin ? 1 : 0) - (a.pin ? 1 : 0)
        if (pinDiff) return pinDiff
        const qDiff = (Number(b.q_value ?? b.qValue ?? 0.5)) - (Number(a.q_value ?? a.qValue ?? 0.5))
        if (qDiff) return qDiff
        const idA = String(a.id ?? '')
        const idB = String(b.id ?? '')
        return idA < idB ? -1 : idA > idB ? 1 : 0
      })
      const unit = unitMap.get(lobeId)
      const label = unit?.label ?? `lobe:${lobeId.slice(-4)}`
      const sampleClaims = list
        .slice(0, Math.max(0, maxPerLobe))
        .map(n => oneLine(n.claim ?? ''))
        .filter(Boolean)
      const nodeIds = list.map(n => String(n.id)).filter(Boolean)
      out.push({ lobeId, label, nodeCount: list.length, sampleClaims, nodeIds })
    }

    out.sort((a, b) => b.nodeCount - a.nodeCount || (a.lobeId < b.lobeId ? -1 : a.lobeId > b.lobeId ? 1 : 0))
    return out
  }
}
