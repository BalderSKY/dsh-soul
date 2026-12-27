/**
 * Zero-dep 128-dim L2-normalized local hash embedder with optional
 * Ollama / OpenAI HTTP endpoint and automatic offline fallback.
 */

import { entities, NODE_TERMS, terms } from './util.js'

export const EMBEDDING_DIM = 128

const CODE_PATH_RE = /(?:^|[\s(`'"])((?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|sql|py|go|rs|md|css|html|toml|env))(?=$|[\s)`'",:;。，；#])/gm
const ROOT_CONFIG_RE = /\b(package\.json|tsconfig\.json|cordis\.patch\.yml|Cargo\.toml|pyproject\.toml|docker-compose\.ya?ml|Dockerfile)\b/gi
const SYMBOL_REF_RE = /\b([A-Z][A-Za-z0-9_]*\.[a-zA-Z_][A-Za-z0-9_]*)\b/g
const FILE_ANCHOR_RE = /\bfile:([a-zA-Z0-9_./\\#-]+)/gi

function fnv1a(str, seed = 0x811c9dc5) {
  let h = seed >>> 0
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

function extractAnchors(text) {
  const s = String(text ?? '')
  const out = new Set()
  const norm = a => a.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/[),;:。，；]+$/, '').toLowerCase()
  for (const m of s.matchAll(CODE_PATH_RE)) out.add(norm(m[1]))
  for (const m of s.matchAll(ROOT_CONFIG_RE)) out.add(norm(m[1]))
  for (const m of s.matchAll(SYMBOL_REF_RE)) out.add(norm(m[1]))
  for (const m of s.matchAll(FILE_ANCHOR_RE)) out.add(norm(m[1]))
  return [...out].slice(0, 24)
}

/**
 * Normalize a vector to unit L2 length (returns a new Float32Array).
 * @param {Float32Array | ArrayLike<number>} vec
 * @returns {Float32Array}
 */
export function normalizeVec(vec) {
  if (!vec || !vec.length) return new Float32Array(0)
  const out = vec instanceof Float32Array ? Float32Array.from(vec) : Float32Array.from(vec)
  let normSq = 0
  for (let i = 0; i < out.length; i++) {
    const v = out[i]
    if (!Number.isFinite(v)) {
      out[i] = 0
      continue
    }
    normSq += v * v
  }
  if (normSq > 1e-12) {
    const inv = 1 / Math.sqrt(normSq)
    for (let i = 0; i < out.length; i++) out[i] *= inv
  }
  return out
}

/**
 * Cosine similarity between two vectors.
 * @param {Float32Array | ArrayLike<number> | null} a
 * @param {Float32Array | ArrayLike<number> | null} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || !a.length || !b.length) return 0
  const len = Math.min(a.length, b.length)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom > 1e-12 ? dot / denom : 0
}

/**
 * Squared Euclidean distance between two vectors.
 * @param {Float32Array | ArrayLike<number> | null} a
 * @param {Float32Array | ArrayLike<number> | null} b
 * @returns {number}
 */
export function euclideanDistanceSq(a, b) {
  if (!a || !b || !a.length || !b.length) return Infinity
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    const d = a[i] - b[i]
    sum += d * d
  }
  return sum
}

/**
 * Deterministic L2-normalized local hash embedding vector.
 * Combines word/CJK terms, entities, path/code anchors, and char 3-grams (<1ms, air-gapped).
 * @param {string} text
 * @param {number} [dim=EMBEDDING_DIM]
 * @returns {Float32Array}
 */
export function localHashEmbed(text, dim = EMBEDDING_DIM) {
  const size = Number.isInteger(dim) && dim > 0 ? dim : EMBEDDING_DIM
  const vec = new Float32Array(size)
  if (!text) return vec
  const raw = String(text)
  const lower = raw.toLowerCase()

  const addFeature = (feat, weight) => {
    const h1 = fnv1a(feat, 0x811c9dc5)
    const h2 = fnv1a(feat, 0x9e3779b1)
    const idx1 = h1 % size
    const sign1 = (h1 & 0x80000000) === 0 ? 1 : -1
    vec[idx1] += sign1 * weight

    const idx2 = h2 % size
    const sign2 = (h2 & 0x40000000) === 0 ? 1 : -1
    vec[idx2] += sign2 * weight * 0.5
  }

  for (const tok of terms(raw, NODE_TERMS)) addFeature(`t:${tok}`, 1.2)
  for (const ent of entities(raw, 32)) addFeature(`e:${ent}`, 2.1)
  for (const anc of extractAnchors(raw)) addFeature(`a:${anc}`, 2.4)

  // Character 3-grams capture morphology and CJK similarity robustly.
  const compact = lower.replace(/\s+/g, ' ').trim()
  const limit = Math.min(compact.length - 2, 160)
  for (let i = 0; i < limit; i++) {
    const tri = compact.slice(i, i + 3)
    if (tri.trim().length < 2) continue
    addFeature(`g:${tri}`, 0.25)
  }

  return normalizeVec(vec)
}

function isValidVector(out) {
  if (!out || typeof out.length !== 'number' || out.length === 0) return false
  for (let i = 0; i < out.length; i++) {
    if (!Number.isFinite(out[i])) return false
  }
  return true
}

/**
 * Create an embedder supporting:
 * - default offline `local-hash` (0 deps, <1ms, air-gapped)
 * - optional `ollama` / `openai` compatible HTTP endpoint with timeout & fallback
 * - optional custom function or `{ embed(text), embedSync?(text) }` object
 * Always exposes `{ mode, dim, embedSync(text), embed(text) }`.
 *
 * @param {object | Function | null} [options]
 */
export function createEmbedder(options = null) {
  if (typeof options === 'function') {
    return {
      mode: 'custom',
      dim: EMBEDDING_DIM,
      embedSync: text => localHashEmbed(text, EMBEDDING_DIM),
      async embed(text) {
        try {
          const out = await options(text)
          if (isValidVector(out)) return normalizeVec(out)
        } catch {
          // graceful fallback to local-hash
        }
        return localHashEmbed(text, EMBEDDING_DIM)
      },
    }
  }

  if (options && typeof options.embed === 'function') {
    const dim = Number.isInteger(options.dim) && options.dim > 0 ? options.dim : EMBEDDING_DIM
    return {
      mode: options.mode || 'custom',
      dim,
      embedSync: typeof options.embedSync === 'function'
        ? text => {
          try {
            const out = options.embedSync(text)
            if (isValidVector(out)) return normalizeVec(out)
          } catch {
            // fallback
          }
          return localHashEmbed(text, dim)
        }
        : text => localHashEmbed(text, dim),
      async embed(text) {
        try {
          const out = await options.embed(text)
          if (isValidVector(out)) return normalizeVec(out)
        } catch {
          // fallback
        }
        return localHashEmbed(text, dim)
      },
    }
  }

  const opts = options && typeof options === 'object' ? options : {}
  const dim = Number.isInteger(opts.dim) && opts.dim > 0 ? opts.dim : EMBEDDING_DIM
  const endpoint = typeof opts.endpoint === 'string' && opts.endpoint.trim()
    ? opts.endpoint.trim().replace(/\/+$/, '')
    : null
  const model = typeof opts.model === 'string' && opts.model.trim()
    ? opts.model.trim()
    : 'bge-small-zh-v1.5'
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : ''
  const provider = opts.provider || (endpoint?.includes(':11434') ? 'ollama' : 'openai')
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 2500

  if (!endpoint) {
    return {
      mode: 'local-hash',
      dim,
      embedSync: text => localHashEmbed(text, dim),
      async embed(text) {
        return localHashEmbed(text, dim)
      },
    }
  }

  return {
    mode: provider,
    dim,
    endpoint,
    model,
    embedSync: text => localHashEmbed(text, dim),
    async embed(text) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        if (provider === 'ollama') {
          const res = await fetch(`${endpoint}/api/embeddings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model, prompt: String(text) }),
            signal: controller.signal,
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const data = await res.json()
          if (isValidVector(data?.embedding)) return normalizeVec(data.embedding)
        } else {
          const headers = { 'content-type': 'application/json' }
          if (apiKey) headers.authorization = `Bearer ${apiKey}`
          const res = await fetch(`${endpoint}/v1/embeddings`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model, input: String(text) }),
            signal: controller.signal,
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const data = await res.json()
          const vec = data?.data?.[0]?.embedding
          if (isValidVector(vec)) return normalizeVec(vec)
        }
      } catch {
        // Automatic fallback to offline local-hash embedder.
      } finally {
        clearTimeout(timer)
      }
      return localHashEmbed(text, dim)
    },
  }
}
