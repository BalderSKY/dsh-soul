/**
 * Facility-Location Submodular L0 Packer (CELF lazy greedy with token-cost scaling)
 * + PPR Normalized Entropy Abstention Gate.
 * Zero dependencies, deterministic id-ASC tie-breaking, <2ms for 500 candidates.
 */

import { estTokens, terms } from './util.js'

const MAX_TERM_FEATURES = 32
const AGENTS_DUP_JACCARD = 0.75

function compareIdAsc(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeForMatch(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function termJaccardSets(a, b) {
  if (!a.size || !b.size) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let shared = 0
  for (const t of small) if (large.has(t)) shared++
  return shared / (a.size + b.size - shared)
}

function buildAgentsIndex(agentsText) {
  const norm = normalizeForMatch(agentsText)
  if (!norm) return null
  const lines = []
  for (const rawLine of String(agentsText).split(/\r?\n/)) {
    const stripped = rawLine.replace(/^\s*(?:[-*+>#]+|\d+\.)\s+/, '').trim()
    if (stripped.length < 4) continue
    const lineTerms = new Set(terms(stripped, 64))
    if (lineTerms.size > 0) lines.push(lineTerms)
  }
  const fullTerms = lines.length <= 2 ? new Set(terms(norm, 128)) : null
  return { norm, lines, fullTerms }
}

function isCoveredByAgents(claimNorm, candTermList, agentsIndex) {
  if (!agentsIndex || !claimNorm) return false
  if (claimNorm.length >= 4 && agentsIndex.norm.includes(claimNorm)) return true
  if (!candTermList.length) return false
  const candSet = new Set(candTermList)
  if (agentsIndex.fullTerms && termJaccardSets(candSet, agentsIndex.fullTerms) >= AGENTS_DUP_JACCARD) {
    return true
  }
  for (let i = 0; i < agentsIndex.lines.length; i++) {
    if (termJaccardSets(candSet, agentsIndex.lines[i]) >= AGENTS_DUP_JACCARD) return true
  }
  return false
}

function extractTermList(cand) {
  if (cand.terms instanceof Set) {
    const arr = []
    for (const t of cand.terms) {
      arr.push(t)
      if (arr.length >= MAX_TERM_FEATURES) break
    }
    return arr
  }
  if (Array.isArray(cand.terms)) {
    return cand.terms.slice(0, MAX_TERM_FEATURES)
  }
  const text = cand.claim ?? cand.text ?? ''
  return terms(text, MAX_TERM_FEATURES)
}

/** Binary max-heap ordered by gain DESC, id ASC. */
class CelfHeap {
  constructor() {
    this.items = []
  }

  get size() {
    return this.items.length
  }

  _better(a, b) {
    if (a.gain !== b.gain) return a.gain > b.gain
    return a.id < b.id
  }

  push(item) {
    const arr = this.items
    arr.push(item)
    let i = arr.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this._better(arr[i], arr[p])) {
        const tmp = arr[i]
        arr[i] = arr[p]
        arr[p] = tmp
        i = p
      } else break
    }
  }

  pop() {
    const arr = this.items
    const top = arr[0]
    const last = arr.pop()
    if (arr.length > 0) {
      arr[0] = last
      let i = 0
      const len = arr.length
      for (;;) {
        const l = (i << 1) + 1
        const r = l + 1
        let best = i
        if (l < len && this._better(arr[l], arr[best])) best = l
        if (r < len && this._better(arr[r], arr[best])) best = r
        if (best === i) break
        const tmp = arr[i]
        arr[i] = arr[best]
        arr[best] = tmp
        i = best
      }
    }
    return top
  }
}

/**
 * Pack candidates into a token-budgeted L0 set using Facility-Location submodular
 * lazy greedy (CELF) with token-cost scaling and deterministic id-ASC tie-breaking.
 *
 * marginalGain(m | S) = (utility(m) + lambda * sum_u max(0, sim(u, m) - max_{s in S} sim(u, s)))
 *                       / max(1, estTokens(m))^alpha
 *
 * @param {Array<object>} candidates
 * @param {object} [opts]
 * @param {number} [opts.budgetTokens=550]
 * @param {string} [opts.agentsText='']
 * @param {number} [opts.lambda=0.35]
 * @param {number} [opts.alpha=0.65]
 * @param {number} [opts.pinShare=0.6]
 * @returns {{ selected: Array<object>, spentTokens: number, skippedAgentsDup: number, coverage: number }}
 */
export function packSubmodularL0(
  candidates,
  { budgetTokens = 550, agentsText = '', lambda = 0.35, alpha = 0.65, pinShare = 0.6 } = {},
) {
  if (!Array.isArray(candidates) || candidates.length === 0 || budgetTokens <= 0) {
    return { selected: [], spentTokens: 0, skippedAgentsDup: 0, coverage: 0 }
  }

  const agentsIndex = buildAgentsIndex(agentsText)
  let skippedAgentsDup = 0
  const pool = []

  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i]
    if (!raw) continue
    const claim = String(raw.claim ?? raw.text ?? '')
    const claimNorm = agentsIndex ? normalizeForMatch(claim) : ''
    const termList = extractTermList(raw)
    if (agentsIndex && isCoveredByAgents(claimNorm, termList, agentsIndex)) {
      skippedAgentsDup++
      continue
    }
    const rawTokens = Number.isFinite(raw.tokens) ? raw.tokens : estTokens(claim)
    const tokens = Math.max(1, Math.ceil(rawTokens))
    const rawUtil = raw.utility ?? raw.score ?? raw.q_value ?? raw.qValue
    const utility = Number.isFinite(Number(rawUtil)) ? Math.max(0, Number(rawUtil)) : 1
    const isPinned = Boolean(raw.pin === 1 || raw.pin === true || raw.pinned || raw.kind === 'constraint')
    const id = String(raw.id ?? `__idx_${i}`)
    pool.push({ raw, id, tokens, costDenom: Math.pow(tokens, alpha), utility, isPinned, termList })
  }

  const n = pool.length
  if (n === 0) {
    return { selected: [], spentTokens: 0, skippedAgentsDup, coverage: 0 }
  }

  // Deterministic ordering by id ASC before indexing.
  pool.sort((a, b) => compareIdAsc(a.id, b.id))

  // Build integer term IDs and inverted posting lists for fast sparse Jaccard.
  const termToId = new Map()
  const postings = []
  const sizes = new Uint16Array(n)
  const candTermIds = new Array(n)

  for (let i = 0; i < n; i++) {
    const list = pool[i].termList
    const ids = []
    const localSeen = list.length > 8 ? new Set() : null
    for (let j = 0; j < list.length; j++) {
      const t = list[j]
      if (localSeen) {
        if (localSeen.has(t)) continue
        localSeen.add(t)
      }
      let tid = termToId.get(t)
      if (tid === undefined) {
        tid = postings.length
        termToId.set(t, tid)
        postings.push([])
      }
      if (!localSeen && ids.includes(tid)) continue
      ids.push(tid)
      postings[tid].push(i)
    }
    candTermIds[i] = ids
    sizes[i] = ids.length
  }

  // Filter ubiquitous filler terms (df > 50%) from the sparse similarity graph on large pools
  // so common words do not flatten Jaccard similarity or cause O(n^2) posting scans.
  const maxDf = n > 64 ? Math.max(48, n >> 1) : n
  const sparseTermIds = new Array(n)
  const sparseSizes = new Uint16Array(n)
  for (let i = 0; i < n; i++) {
    const rawIds = candTermIds[i]
    if (n <= 64) {
      sparseTermIds[i] = rawIds
      sparseSizes[i] = sizes[i]
      continue
    }
    const kept = []
    for (let j = 0; j < rawIds.length; j++) {
      const tid = rawIds[j]
      if (postings[tid].length <= maxDf) kept.push(tid)
    }
    if (kept.length > 0) {
      sparseTermIds[i] = kept
      sparseSizes[i] = kept.length
    } else {
      sparseTermIds[i] = rawIds
      sparseSizes[i] = sizes[i]
    }
  }

  // Reusable typed-array scratch buffers for zero-allocation neighbor aggregation.
  const curMaxSim = new Float64Array(n)
  const chosen = new Uint8Array(n)
  const seenEpoch = new Uint32Array(n)
  const sharedCounts = new Uint16Array(n)
  const neighborBuf = new Int32Array(n)
  let epoch = 0
  let coverageSum = 0

  const gatherNeighbors = m => {
    epoch++
    if (epoch === 0xffffffff) {
      seenEpoch.fill(0)
      epoch = 1
    }
    let count = 0
    const tids = sparseTermIds[m]
    for (let i = 0; i < tids.length; i++) {
      const list = postings[tids[i]]
      for (let j = 0; j < list.length; j++) {
        const u = list[j]
        if (seenEpoch[u] !== epoch) {
          seenEpoch[u] = epoch
          sharedCounts[u] = 1
          neighborBuf[count++] = u
        } else {
          sharedCounts[u]++
        }
      }
    }
    return count
  }

  const evalGain = m => {
    let covDelta = 0
    const sizeM = sparseSizes[m]
    if (sizeM === 0) {
      // No terms: self-coverage only.
      covDelta = 1 - curMaxSim[m]
    } else if (lambda > 0) {
      const count = gatherNeighbors(m)
      for (let k = 0; k < count; k++) {
        const u = neighborBuf[k]
        const shared = sharedCounts[u]
        const sim = u === m ? 1 : shared / (sparseSizes[u] + sizeM - shared)
        const diff = sim - curMaxSim[u]
        if (diff > 0) covDelta += diff
      }
    }
    return (pool[m].utility + lambda * covDelta) / pool[m].costDenom
  }

  const selectCandidate = m => {
    chosen[m] = 1
    const sizeM = sparseSizes[m]
    if (sizeM === 0) {
      if (1 > curMaxSim[m]) {
        coverageSum += 1 - curMaxSim[m]
        curMaxSim[m] = 1
      }
      return
    }
    const count = gatherNeighbors(m)
    for (let k = 0; k < count; k++) {
      const u = neighborBuf[k]
      const shared = sharedCounts[u]
      const sim = u === m ? 1 : shared / (sparseSizes[u] + sizeM - shared)
      if (sim > curMaxSim[u]) {
        coverageSum += sim - curMaxSim[u]
        curMaxSim[u] = sim
      }
    }
  }

  const selected = []
  let spentTokens = 0

  const runCelfPhase = (indices, phaseBudgetLimit) => {
    if (indices.length === 0 || spentTokens >= phaseBudgetLimit) return
    const heap = new CelfHeap()
    let step = 0
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i]
      if (chosen[idx] || spentTokens + pool[idx].tokens > phaseBudgetLimit) continue
      heap.push({ idx, id: pool[idx].id, gain: evalGain(idx), step })
    }
    while (heap.size > 0 && spentTokens < phaseBudgetLimit) {
      const top = heap.pop()
      if (chosen[top.idx]) continue
      if (spentTokens + pool[top.idx].tokens > phaseBudgetLimit) continue
      if (top.step === step) {
        selectCandidate(top.idx)
        selected.push(pool[top.idx].raw)
        spentTokens += pool[top.idx].tokens
        step++
      } else {
        top.gain = evalGain(top.idx)
        top.step = step
        heap.push(top)
      }
    }
  }

  const pinnedIdx = []
  const regularIdx = []
  for (let i = 0; i < n; i++) {
    if (pool[i].isPinned) pinnedIdx.push(i)
    else regularIdx.push(i)
  }

  // Phase 1: reserve up to pinShare of budgetTokens for pinned/constraint nodes.
  const clampedPinShare = Math.max(0, Math.min(1, Number(pinShare) || 0))
  const pinBudget = Math.floor(budgetTokens * clampedPinShare)
  if (pinnedIdx.length > 0 && pinBudget > 0) {
    runCelfPhase(pinnedIdx, pinBudget)
  }

  // Phase 2: fill remaining budget with diverse non-pinned candidates.
  runCelfPhase(regularIdx, budgetTokens)

  // Phase 3: if budget remains and no regular candidates fit, allow leftover pinned nodes.
  if (pinnedIdx.length > 0 && spentTokens < budgetTokens) {
    runCelfPhase(pinnedIdx, budgetTokens)
  }

  return {
    selected,
    spentTokens,
    skippedAgentsDup,
    coverage: n > 0 ? Math.min(1, Math.max(0, coverageSum / n)) : 0,
  }
}

function extractPositiveScores(scores) {
  const vals = []
  if (!scores) return vals
  if (scores instanceof Map) {
    for (const v of scores.values()) {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) vals.push(n)
    }
    return vals
  }
  if (Array.isArray(scores)) {
    for (let i = 0; i < scores.length; i++) {
      const item = scores[i]
      const n = typeof item === 'object' && item !== null ? Number(item.score) : Number(item)
      if (Number.isFinite(n) && n > 0) vals.push(n)
    }
    return vals
  }
  if (typeof scores === 'object') {
    for (const k of Object.keys(scores)) {
      const n = Number(scores[k])
      if (Number.isFinite(n) && n > 0) vals.push(n)
    }
  }
  return vals
}

/**
 * Normalized Shannon entropy of positive PPR score distribution in [0, 1].
 * Returns 1 when empty or uniform, 0 when concentrated on a single node.
 * @param {Map<string, number> | Record<string, number> | Array<number | { score: number }>} scores
 * @returns {number}
 */
export function pprNormalizedEntropy(scores) {
  const vals = extractPositiveScores(scores)
  const n = vals.length
  if (n === 0) return 1
  if (n === 1) return 0
  let sum = 0
  for (let i = 0; i < n; i++) sum += vals[i]
  if (sum <= 0) return 1
  let h = 0
  for (let i = 0; i < n; i++) {
    const p = vals[i] / sum
    if (p > 0) h -= p * Math.log(p)
  }
  const norm = h / Math.log(n)
  return Math.min(1, Math.max(0, norm))
}

/**
 * Abstention gate for flat/noisy PPR score distributions.
 * @param {Map<string, number> | Record<string, number> | Array<number | { score: number }>} scores
 * @param {object} [opts]
 * @param {number} [opts.maxEntropy=0.92]
 * @param {number} [opts.minTopMass=0.08]
 * @param {number} [opts.minCount=3]
 * @returns {{ abstain: boolean, entropy: number, topMass: number, reason: string }}
 */
export function shouldAbstainPpr(
  scores,
  { maxEntropy = 0.92, minTopMass = 0.08, minCount = 3 } = {},
) {
  const vals = extractPositiveScores(scores)
  const n = vals.length
  if (n === 0) {
    return { abstain: true, entropy: 1, topMass: 0, reason: 'empty' }
  }
  let sum = 0
  let maxVal = 0
  for (let i = 0; i < n; i++) {
    sum += vals[i]
    if (vals[i] > maxVal) maxVal = vals[i]
  }
  const topMass = sum > 0 ? maxVal / sum : 0
  const entropy = pprNormalizedEntropy(vals)

  if (n < minCount) {
    return { abstain: false, entropy, topMass, reason: 'below_min_count' }
  }
  if (entropy > maxEntropy) {
    return { abstain: true, entropy, topMass, reason: 'high_entropy' }
  }
  if (topMass < minTopMass) {
    return { abstain: true, entropy, topMass, reason: 'low_top_mass' }
  }
  return { abstain: false, entropy, topMass, reason: 'confident' }
}
