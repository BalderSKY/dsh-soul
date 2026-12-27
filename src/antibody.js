import { bounded, id as makeId, oneLine, redact } from './util.js'
import { matchGlob } from './reflex.js'

const FNV_OFFSET_64 = 0xcbf29ce484222325n
const FNV_PRIME_64 = 0x100000001b3n
const MASK_64 = 0xffffffffffffffffn

const ERROR_KEYWORDS = new Set([
  'error', 'typeerror', 'referenceerror', 'syntaxerror', 'rangeerror', 'urierror',
  'evalerror', 'aggregateerror', 'assertionerror', 'exception', 'traceback',
  'fatal', 'panic', 'failed', 'failure', 'cannot', 'undefined', 'null',
  'enoent', 'eacces', 'eexist', 'econnrefused', 'econnreset', 'etimedout',
  'eaddrinuse', 'epipe', 'enotfound', 'sqlite_error', 'sqlite_busy', 'sqlite_constraint',
])

const ANSI_OSC_RE = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g
const TIME_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g
const EPOCH_RE = /\b\d{10,13}\b/g
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi
const WIN_TEMP_RE = /[A-Za-z]:\/Users\/[^/\s]+\/AppData\/Local\/Temp\/[^\s/)]+\/?/gi
const UNIX_TEMP_RE = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s/]+\/?/gi
const PID_RE = /\bpid[=:\s]+\d+\b/gi
const DURATION_MS_RE = /\b\d+(?:\.\d+)?\s*ms\b/gi
const NOISE_KV_RE = /\b(?:req|request|trace|span|corr|uuid|pid|ptr|addr|ref|session)[=:\s]+<(?:uuid|hex|n|ts|ms)>/gi
const PLACEHOLDER_RE = /<(?:ts|uuid|hex|n|ms|tmp)>/g
const LINE_COL_RE = /(?<=[A-Za-z0-9_.\-/]):\d+(?::\d+)?\b/g
const LINE_WORD_RE = /\bline\s+\d+(?:,\s*col(?:umn)?\s+\d+)?\b/gi
const DECORATION_RE = /^[\s^~=\-*_.,:;()[\]{}|/]+$/

function clampQ(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0.85
  return Math.max(0.05, Math.min(1.0, n))
}

function fnv1a64(text) {
  let h = FNV_OFFSET_64
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i))
    h = (h * FNV_PRIME_64) & MASK_64
  }
  return h
}

function popcount32(x) {
  x = x - ((x >>> 1) & 0x55555555)
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

/**
 * Normalize an error message/stack trace by stripping ANSI escapes, line:col numbers,
 * hex/memory addresses, timestamps, UUIDs, and temp directory prefixes while preserving
 * error types and key stack frames.
 */
export function normalizeErrorFrame(rawText) {
  let s = String(rawText ?? '')
  if (!s.trim()) return ''

  s = s
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ISO_TS_RE, '<ts>')
    .replace(TIME_RE, '<ts>')
    .replace(UUID_RE, '<uuid>')
    .replace(HEX_ADDR_RE, '<hex>')
    .replace(PID_RE, '<n>')
    .replace(DURATION_MS_RE, '<ms>')
    .replace(EPOCH_RE, '<ts>')
    .replaceAll('\\', '/')
    .replace(/\/{2,}/g, '/')
    .replace(WIN_TEMP_RE, '')
    .replace(UNIX_TEMP_RE, '')
    .replace(NOISE_KV_RE, '')
    .replace(PLACEHOLDER_RE, '')
    .replace(LINE_WORD_RE, 'line')
    .replace(LINE_COL_RE, '')

  const rawLines = s.split(/\r?\n/)
  const headers = []
  const userFrames = []
  const otherFrames = []

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].replace(/\s+/g, ' ').trim()
    if (!line || DECORATION_RE.test(line)) continue
    if (/^at\s+/.test(line) || /^File\s+"/.test(line)) {
      if (line.includes('node:internal/') || line.includes('/node_modules/')) {
        if (otherFrames.length < 2) otherFrames.push(line)
      } else if (userFrames.length < 4) {
        userFrames.push(line)
      }
    } else if (headers.length < 3) {
      headers.push(line)
    }
  }

  const kept = headers.concat(userFrames.length ? userFrames : otherFrames)
  return kept.join('\n').toLowerCase()
}

/**
 * Compute a deterministic 64-bit SimHash over normalized error tokens and bigram shingles
 * using 64-bit FNV-1a, split into signed 32-bit `hi`/`lo` integers for SQLite storage.
 */
export function computeErrorSimHash(rawText) {
  const norm = normalizeErrorFrame(rawText)
  if (!norm) {
    return { hi: 0, lo: 0, hex: '0000000000000000', bigint: 0n }
  }

  const tokens = norm.match(/[a-z0-9_./<>-]+/g) ?? []
  if (!tokens.length) {
    return { hi: 0, lo: 0, hex: '0000000000000000', bigint: 0n }
  }

  const acc = new Int32Array(64)
  let featureCount = 0
  const addFeature = (feature, weight) => {
    featureCount++
    const h = fnv1a64(feature)
    const lo = Number(h & 0xffffffffn) | 0
    const hi = Number((h >> 32n) & 0xffffffffn) | 0
    for (let b = 0; b < 32; b++) {
      acc[b] += ((lo >>> b) & 1) ? weight : -weight
      acc[b + 32] += ((hi >>> b) & 1) ? weight : -weight
    }
  }

  const limit = Math.min(tokens.length, 96)
  for (let i = 0; i < limit; i++) {
    const tok = tokens[i]
    if (tok === '<ts>' || tok === '<hex>' || tok === '<uuid>' || tok === '<ms>' || tok === '<n>' || tok === '<tmp>') continue
    const isKey = i < 6 || ERROR_KEYWORDS.has(tok) || tok.startsWith('err_')
    addFeature(`u:${tok}`, isKey ? 2 : 1)
    if (i + 1 < limit) {
      const next = tokens[i + 1]
      if (next !== '<ts>' && next !== '<hex>' && next !== '<uuid>' && next !== '<ms>' && next !== '<n>') {
        addFeature(`b:${tok} ${next}`, 1)
      }
    }
  }

  if (featureCount === 0) {
    return { hi: 0, lo: 0, hex: '0000000000000000', bigint: 0n }
  }

  let lo = 0
  let hi = 0
  for (let b = 0; b < 32; b++) {
    if (acc[b] >= 0) lo |= (1 << b)
    if (acc[b + 32] >= 0) hi |= (1 << b)
  }
  lo |= 0
  hi |= 0

  const bigint = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)
  const hex = bigint.toString(16).padStart(16, '0')
  return { hi, lo, hex, bigint }
}

/**
 * Compute exact Hamming distance (0..64) between two 64-bit hashes represented as
 * signed or unsigned 32-bit `(hi, lo)` pairs using branch-free SWAR popcount.
 */
export function hammingDistance64(hiA, loA, hiB, loB) {
  return popcount32((hiA ^ hiB) >>> 0) + popcount32((loA ^ loB) >>> 0)
}

function listFromSource(storeOrList, scope) {
  if (Array.isArray(storeOrList)) return storeOrList
  if (storeOrList && typeof storeOrList.listAntibodies === 'function') {
    return storeOrList.listAntibodies(scope) ?? []
  }
  return []
}

/**
 * Scan stored antibodies for SimHash matches within `maxDistance` Hamming bits.
 * Optimized for <0.3ms scans across 10,000 rows using inline 32-bit SWAR popcount.
 */
export function matchAntibody(storeOrList, scope, rawError, {
  paths = [],
  maxDistance = 4,
  limit = 1,
} = {}) {
  if (limit <= 0) return []
  const list = listFromSource(storeOrList, scope)
  if (!list.length) return []

  const sig = computeErrorSimHash(rawError)
  const sigHi = sig.hi | 0
  const sigLo = sig.lo | 0
  const hasPaths = Array.isArray(paths) && paths.length > 0
  const hits = []

  for (let i = 0; i < list.length; i++) {
    const row = list[i]
    const rHi = row.err_sig_hi !== undefined ? row.err_sig_hi : row.errSigHi
    const rLo = row.err_sig_lo !== undefined ? row.err_sig_lo : row.errSigLo

    let x = ((sigHi ^ rHi) >>> 0)
    x = x - ((x >>> 1) & 0x55555555)
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
    let d = Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
    if (d > maxDistance) continue

    let y = ((sigLo ^ rLo) >>> 0)
    y = y - ((y >>> 1) & 0x55555555)
    y = (y & 0x33333333) + ((y >>> 2) & 0x33333333)
    d += Math.imul((y + (y >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
    if (d > maxDistance) continue

    let pathMatch = false
    if (hasPaths && row.paths_glob) {
      for (let j = 0; j < paths.length; j++) {
        if (matchGlob(paths[j], row.paths_glob)) {
          pathMatch = true
          break
        }
      }
    }

    hits.push({ ...row, distance: d, pathMatch })
  }

  if (!hits.length) return []

  hits.sort((a, b) =>
    (a.distance - b.distance)
    || ((b.pathMatch ? 1 : 0) - (a.pathMatch ? 1 : 0))
    || ((Number(b.q_value ?? 0)) - (Number(a.q_value ?? 0)))
    || ((Number(b.hits ?? 0)) - (Number(a.hits ?? 0))))

  return hits.slice(0, limit)
}

/**
 * Record a new error antibody or reinforce an existing one when Hamming distance <= 2
 * on the same `pathsGlob`.
 */
export function recordAntibody(store, scope, {
  errorText,
  rootCause,
  fixRecipe,
  pathsGlob = null,
  gitSha = null,
  qValue = 0.85,
} = {}) {
  if (!store || typeof store.upsertAntibody !== 'function') {
    throw new Error('recordAntibody requires a store with upsertAntibody(scope, entry)')
  }

  const sig = computeErrorSimHash(errorText)
  const normGlob = pathsGlob ?? null
  const cleanRoot = bounded(oneLine(redact(String(rootCause ?? '').trim())), 600)
  const cleanFix = bounded(oneLine(redact(String(fixRecipe ?? '').trim())), 600)
  const existingList = listFromSource(store, scope)
  const now = typeof store.now === 'function' ? store.now() : Date.now()

  let best = null
  let bestDist = 3
  for (let i = 0; i < existingList.length; i++) {
    const row = existingList[i]
    if ((row.paths_glob ?? null) !== normGlob) continue
    const d = hammingDistance64(sig.hi, sig.lo, row.err_sig_hi, row.err_sig_lo)
    if (d <= 2 && (d < bestDist || (d === bestDist && (row.hits ?? 0) > (best?.hits ?? 0)))) {
      best = row
      bestDist = d
    }
  }

  if (best) {
    const updated = {
      ...best,
      scope,
      err_sig_hi: best.err_sig_hi,
      err_sig_lo: best.err_sig_lo,
      paths_glob: normGlob,
      root_cause: best.root_cause || cleanRoot,
      fix_recipe: cleanFix || best.fix_recipe,
      git_sha: gitSha ?? best.git_sha ?? null,
      q_value: Math.max(clampQ(best.q_value ?? 0.85), clampQ(qValue)),
      hits: Number(best.hits ?? 0) + 1,
      updated_at: now,
    }
    store.upsertAntibody(scope, updated)
    return { ...updated, reinforced: true, distance: bestDist }
  }

  const entry = {
    id: makeId(),
    scope,
    err_sig_hi: sig.hi,
    err_sig_lo: sig.lo,
    paths_glob: normGlob,
    root_cause: cleanRoot,
    fix_recipe: cleanFix,
    git_sha: gitSha ?? null,
    q_value: clampQ(qValue),
    hits: 1,
    updated_at: now,
  }
  store.upsertAntibody(scope, entry)
  return { ...entry, reinforced: false, distance: 0 }
}

/**
 * Format a matched antibody as a compact tool-boundary hint line.
 */
export function formatAntibodyHint(match) {
  if (!match) return ''
  const dist = match.distance ?? 0
  const q = Number(match.q_value ?? 0.85).toFixed(2)
  const cause = oneLine(match.root_cause ?? '')
  const fix = oneLine(match.fix_recipe ?? '')
  const body = fix ? `${cause} -> Fix: ${fix}` : cause
  return bounded(`[soul-antibody] (dist=${dist}, Q=${q}) ${body}`, 400)
}
