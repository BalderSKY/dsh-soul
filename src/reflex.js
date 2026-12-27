import { bounded, entities, estTokens, oneLine } from './util.js'

const GLOB_CACHE_MAX = 512
const globCache = new Map()
const storeIndexCache = new WeakMap()

/** Normalize a file path or glob pattern to forward slashes without leading "./". */
function normPath(value) {
  let s = String(value ?? '').replaceAll('\\', '/')
  s = s.replace(/\/{2,}/g, '/')
  while (s.startsWith('./')) s = s.slice(2)
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

/** Compile a glob pattern supporting **, *, and ? into a cached RegExp. */
function compileGlob(glob) {
  const norm = normPath(glob)
  if (!norm) return null
  const flags = process.platform === 'win32' ? 'i' : ''
  const cacheKey = `${flags}\u0000${norm}`
  const cached = globCache.get(cacheKey)
  if (cached) return cached

  let re = '^'
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        // Consume any run of consecutive '*' characters.
        while (norm[i + 1] === '*') i++
        if (norm[i + 1] === '/') {
          // "**/": matches zero or more directory segments.
          re += '(?:.*/)?'
          i++
        } else if (re.endsWith('/') && i === norm.length - 1) {
          // Trailing "/**": matches the directory itself or anything under it.
          re = re.slice(0, -1) + '(?:/.*)?'
        } else {
          re += '.*'
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`
    } else {
      re += ch
    }
  }
  re += '$'

  const compiled = new RegExp(re, flags)
  if (globCache.size >= GLOB_CACHE_MAX) globCache.clear()
  globCache.set(cacheKey, compiled)
  return compiled
}

/**
 * Pure JS glob matcher supporting `**`, `*`, and `?` with normalized forward slashes.
 */
export function matchGlob(filePath, glob) {
  if (typeof filePath !== 'string' || typeof glob !== 'string') return false
  const p = normPath(filePath)
  if (!p) return false
  const re = compileGlob(glob)
  if (!re) return false
  return re.test(p)
}

/**
 * Create per-session dedup state for tool-boundary reflex injection.
 */
export function createReflexSessionState() {
  return {
    shownInSession: new Set(),
    firedCount: 0,
  }
}

function isEligiblePriorityNode(node) {
  if (!node || !node.id || !node.claim) return false
  if (node.state !== undefined && node.state !== 'active') return false
  if (node.valid_to != null) return false
  if (node.compiled_guardrail === 1 || node.compiled_guardrail === true) return false
  const q = Number(node.q_value ?? 0.5)
  const isPin = node.pin === 1 || node.pin === true
  const isConstraint = node.kind === 'constraint'
  const isCorrection = node.source === 'correction'
  return isPin || isConstraint || isCorrection || q >= 0.75
}

function branchAllowed(nodeBranch, targetBranch) {
  if (nodeBranch == null || nodeBranch === '' || nodeBranch === '*') return true
  if (!targetBranch || targetBranch === '*') return false
  return nodeBranch === targetBranch
}

function compareHints(a, b) {
  if (a.pinFlag !== b.pinFlag) return b.pinFlag - a.pinFlag
  if (a.ruleFlag !== b.ruleFlag) return b.ruleFlag - a.ruleFlag
  if (a.q !== b.q) return b.q - a.q
  return a.idStr < b.idStr ? -1 : a.idStr > b.idStr ? 1 : 0
}

function extractTouchTerms(paths, symbols) {
  const out = new Set()
  for (const raw of paths) {
    const p = normPath(raw).toLowerCase()
    if (!p) continue
    out.add(p)
    const slash = p.lastIndexOf('/')
    const base = slash >= 0 ? p.slice(slash + 1) : p
    if (base) out.add(base)
    const dot = base.lastIndexOf('.')
    if (dot > 0) {
      const stem = base.slice(0, dot)
      if (stem.length >= 2) out.add(stem)
    }
    for (const e of entities(p)) out.add(e)
  }
  for (const raw of symbols) {
    const s = String(raw ?? '').trim().toLowerCase()
    if (!s) continue
    out.add(s)
    for (const e of entities(s)) out.add(e)
  }
  return out
}

function formatReflexLine(node) {
  const scopeLabel = oneLine(node.paths_glob || (node.source === 'correction' ? 'correction' : node.kind) || 'rule')
  const claim = oneLine(node.claim ?? '')
  const q = Number(node.q_value ?? 0.5).toFixed(2)
  return `[soul-reflex] ${scopeLabel}: ${claim} (id:${node.id}, Q=${q})`
}

function buildEntry(node, mentionList) {
  const q = Number(node.q_value ?? 0.5)
  const pinFlag = (node.pin === 1 || node.pin === true) ? 1 : 0
  const ruleFlag = (node.kind === 'constraint' || node.source === 'correction') ? 1 : 0
  const line = formatReflexLine(node)
  const mentionSet = new Set()
  const rawMentions = mentionList ?? node.mentions ?? null
  if (rawMentions) {
    for (const m of rawMentions) {
      const s = String(m ?? '').toLowerCase()
      if (s) mentionSet.add(s)
    }
  } else {
    for (const e of entities(node.claim)) mentionSet.add(e)
    if (typeof node.anchor === 'string' && node.anchor.startsWith('file:')) {
      for (const e of entities(node.anchor.slice(5))) mentionSet.add(e)
    }
  }
  return {
    node,
    idStr: String(node.id),
    pinFlag,
    ruleFlag,
    q,
    globRe: typeof node.paths_glob === 'string' && node.paths_glob.trim() ? compileGlob(node.paths_glob) : null,
    mentionSet,
    tokens: estTokens(line),
  }
}

function loadStoreEntries(store, scope, branch) {
  if (Array.isArray(store)) {
    const entries = []
    for (let i = 0; i < store.length; i++) {
      const node = store[i]
      if (scope && node?.scope && node.scope !== scope) continue
      if (!isEligiblePriorityNode(node)) continue
      if (!branchAllowed(node.branch, branch)) continue
      entries.push(buildEntry(node, null))
    }
    entries.sort(compareHints)
    return entries
  }

  if (!store || typeof store.activeNodes !== 'function') return []

  const hasEpoch = typeof store.graphEpoch === 'number'
  const cacheKey = `${scope}\u0000${branch}`
  if (hasEpoch) {
    const byKey = storeIndexCache.get(store)
    const cached = byKey?.get(cacheKey)
    if (cached && cached.epoch === store.graphEpoch) return cached.entries
  }

  const limit = Number.isInteger(store.maxNodes) && store.maxNodes > 0 ? Math.max(store.maxNodes * 4, 500) : 2000
  const nodes = store.activeNodes(scope, limit, {
    includeSuperseded: false,
    includeRetired: false,
    branch: branch && branch !== '*' ? branch : null,
  })
  const mentionMap = typeof store.mentions === 'function' ? store.mentions(scope) : null

  const entries = []
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (!isEligiblePriorityNode(node)) continue
    if (!branchAllowed(node.branch, branch)) continue
    const list = mentionMap ? mentionMap.get(node.id) : null
    entries.push(buildEntry(node, list))
  }
  entries.sort(compareHints)

  if (hasEpoch) {
    let byKey = storeIndexCache.get(store)
    if (!byKey) {
      byKey = new Map()
      storeIndexCache.set(store, byKey)
    }
    if (byKey.size >= 32) byKey.clear()
    byKey.set(cacheKey, { epoch: store.graphEpoch, entries })
  }
  return entries
}

/**
 * Collect high-priority, session-deduplicated reflex hints matching touched paths or symbols.
 *
 * Accepts either a `Store` instance (or compatible mock) or a plain array of node objects.
 */
export function collectReflexHints(store, scope, {
  paths = [],
  symbols = [],
  branch = '*',
  state = null,
  maxItems = 2,
  maxTokens = 80,
} = {}) {
  if (maxItems <= 0 || maxTokens <= 0) return []
  const normPaths = []
  for (let i = 0; i < paths.length; i++) {
    const p = normPath(paths[i])
    if (p) normPaths.push(p)
  }
  if (!normPaths.length && !symbols.length) return []

  const entries = loadStoreEntries(store, scope, branch)
  if (!entries.length) return []

  const shown = state?.shownInSession instanceof Set ? state.shownInSession : null
  const touchTerms = extractTouchTerms(normPaths, symbols)
  const selected = []
  let spentTokens = 0

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (shown && shown.has(entry.idStr)) continue

    let matched = false
    if (entry.globRe && normPaths.length) {
      for (let j = 0; j < normPaths.length; j++) {
        if (entry.globRe.test(normPaths[j])) {
          matched = true
          break
        }
      }
    }
    if (!matched && entry.mentionSet.size && touchTerms.size) {
      for (const term of entry.mentionSet) {
        if (touchTerms.has(term)) {
          matched = true
          break
        }
      }
    }
    if (!matched) continue

    const extraNewline = selected.length > 0 ? 1 : 0
    if (spentTokens + extraNewline + entry.tokens > maxTokens) continue

    selected.push(entry.node)
    spentTokens += extraNewline + entry.tokens
    if (selected.length >= maxItems) break
  }

  if (selected.length && state) {
    if (shown) {
      for (const node of selected) shown.add(String(node.id))
    }
    if (typeof state.firedCount === 'number') state.firedCount += 1
  }

  return selected
}

/**
 * Format collected reflex hints as a compact append-only footer block.
 * Returns `''` when there are no hints.
 */
export function formatReflexBlock(hints) {
  if (!Array.isArray(hints) || !hints.length) return ''
  return hints.map(h => bounded(formatReflexLine(h), 400)).join('\n')
}
