import { createHash } from 'node:crypto'

/**
 * Zero-dep lightweight symbol-block extractor & staleness verifier (<0.5ms).
 *
 * Hashes normalized symbol bodies (comments removed, whitespace trimmed) so editing
 * unrelated lines or comments in the same file never falsely invalidates a memory anchor.
 */

const sha16 = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 16)

function detectLang(filePath, source) {
  const lower = String(filePath ?? '').toLowerCase()
  if (/\.py$/.test(lower)) return 'py'
  if (/\.go$/.test(lower)) return 'go'
  if (/\.rs$/.test(lower)) return 'rs'
  if (/\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts)$/.test(lower)) return 'js'
  // Lightweight content fallback when filePath is omitted
  if (/^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/m.test(source) && !/\bfunction\b/.test(source)) return 'py'
  if (/^\s*func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(/m.test(source)) return 'go'
  if (/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*/m.test(source)) return 'rs'
  return 'js'
}

/**
 * Parse `file:path#symbol`, `path#symbol`, or `file:path` anchors.
 * @param {string} anchor
 * @returns {{ filePath: string, symbolName: string | null }}
 */
export function parseSymbolAnchor(anchor) {
  let raw = String(anchor ?? '').trim()
  if (!raw) return { filePath: '', symbolName: null }
  if (raw.toLowerCase().startsWith('file:')) raw = raw.slice(5)
  raw = raw.replaceAll('\\', '/')
  const hashIdx = raw.indexOf('#')
  if (hashIdx >= 0) {
    const filePath = raw.slice(0, hashIdx).trim()
    const symbolName = raw.slice(hashIdx + 1).trim() || null
    return { filePath, symbolName }
  }
  return { filePath: raw, symbolName: null }
}

function stripBraceComments(code, lang = 'js') {
  let out = ''
  const len = code.length
  let i = 0
  let quote = ''
  while (i < len) {
    const ch = code[i]
    const next = code[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < len) {
        out += code[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = ''
      i++
      continue
    }
    if (ch === '"' || (lang === 'js' && ch === '`') || (ch === "'" && !(lang === 'rs' && /[A-Za-z_]/.test(next ?? '') && code[i + 2] !== "'"))) {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < len && code[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function stripPyComments(code) {
  const lines = code.split(/\r?\n/)
  const out = []
  for (const line of lines) {
    let quote = ''
    let cut = line.length
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (quote) {
        if (ch === '\\') { i++; continue }
        if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"') { quote = ch; continue }
      if (ch === '#') { cut = i; break }
    }
    const trimmed = line.slice(0, cut).trim()
    if (trimmed) out.push(trimmed)
  }
  return out.join('\n')
}

function normalizeBody(body, lang) {
  if (lang === 'py') return stripPyComments(body)
  return stripBraceComments(body, lang)
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .join('\n')
}

/**
 * Find the matching closing brace index starting from `openBraceIdx`, ignoring strings and comments.
 */
function findMatchingBrace(source, openBraceIdx, lang = 'js') {
  const len = source.length
  let depth = 0
  let quote = ''
  for (let i = openBraceIdx; i < len; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || (lang === 'js' && ch === '`') || (ch === "'" && !(lang === 'rs' && /[A-Za-z_]/.test(next ?? '') && source[i + 2] !== "'"))) {
      quote = ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return len - 1
}

function extractBraceBlock(source, startIdx, namePos, lang = 'js') {
  // Look for the opening `{` of the symbol body (skipping `{ ... }` destructuring inside parameter lists if needed)
  let parenDepth = 0
  let quote = ''
  const len = source.length
  let i = namePos
  for (; i < len; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || (lang === 'js' && ch === '`') || (ch === "'" && !(lang === 'rs' && /[A-Za-z_]/.test(next ?? '') && source[i + 2] !== "'"))) {
      quote = ch
      continue
    }
    if (ch === '/' && next === '/') { while (i < len && source[i] !== '\n') i++; continue }
    if (ch === '/' && next === '*') { i += 2; while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++; i++; continue }
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '{' && parenDepth === 0) {
      const end = findMatchingBrace(source, i, lang)
      return source.slice(startIdx, end + 1)
    } else if (ch === ';' && parenDepth === 0) {
      return source.slice(startIdx, i + 1)
    } else if (ch === '\n' && parenDepth === 0) {
      // Single-line expression arrow fn without braces
      const rest = source.slice(i + 1)
      if (!/^\s*\{/.test(rest) && source.slice(namePos, i).includes('=>')) {
        return source.slice(startIdx, i)
      }
    }
  }
  return source.slice(startIdx)
}

function extractPythonSymbols(source, map) {
  const lines = source.split(/\r?\n/)
  const re = /^([ \t]*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)\b/
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re)
    if (!m) continue
    const indent = m[1].replaceAll('\t', '    ').length
    const name = m[3]
    let end = i + 1
    while (end < lines.length) {
      const ln = lines[end]
      if (!ln.trim() || ln.trim().startsWith('#')) {
        end++
        continue
      }
      const lineIndent = (ln.match(/^[ \t]*/) ?? [''])[0].replaceAll('\t', '    ').length
      if (lineIndent <= indent) break
      end++
    }
    const raw = lines.slice(i, end).join('\n')
    const norm = normalizeBody(raw, 'py')
    map.set(name, sha16(norm))
  }
}

const JS_SYMBOL_RE = /^(?:[ \t]*)(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b)/gm
const GO_SYMBOL_RE = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/gm
const RS_SYMBOL_RE = /^(?:[ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?(?:(fn)\s+([A-Za-z_]\w*)|(struct)\s+([A-Za-z_]\w*)|(impl)(?:<[^>]*>)?\s+(?:([A-Za-z_][\w:]*)(?:<[^>]*>)?\s+for\s+)?([A-Za-z_][\w:]*))/gm

/**
 * Extract a Map<symbolName, sha256Prefix16> for all top-level/declared symbols in `source`.
 * Supports JS/TS, Python, Go, and Rust.
 *
 * @param {string} source
 * @param {string} [filePath]
 * @returns {Map<string, string>}
 */
export function extractSymbolHashes(source, filePath = '') {
  const src = String(source ?? '')
  const map = new Map()
  if (!src) return map
  const lang = detectLang(filePath, src)

  if (lang === 'py') {
    extractPythonSymbols(src, map)
    return map
  }

  if (lang === 'go') {
    GO_SYMBOL_RE.lastIndex = 0
    for (const m of src.matchAll(GO_SYMBOL_RE)) {
      const name = m[1]
      const block = extractBraceBlock(src, m.index, m.index + m[0].length - 1, 'go')
      map.set(name, sha16(normalizeBody(block, 'go')))
    }
    return map
  }

  if (lang === 'rs') {
    RS_SYMBOL_RE.lastIndex = 0
    for (const m of src.matchAll(RS_SYMBOL_RE)) {
      const isImpl = m[5] === 'impl'
      const baseName = m[2] ?? m[4] ?? m[7]
      if (!baseName) continue
      const block = extractBraceBlock(src, m.index, m.index + m[0].length, 'rs')
      const h = sha16(normalizeBody(block, 'rs'))
      if (isImpl) {
        const key = m[6] ? `${m[6]} for ${m[7]}` : `impl:${m[7]}`
        map.set(key, h)
        if (!map.has(m[7])) map.set(m[7], h)
      } else {
        map.set(baseName, h)
      }
    }
    return map
  }

  // JS / TS
  JS_SYMBOL_RE.lastIndex = 0
  for (const m of src.matchAll(JS_SYMBOL_RE)) {
    const name = m[1] ?? m[2] ?? m[3] ?? m[4]
    if (!name) continue
    const block = extractBraceBlock(src, m.index, m.index + m[0].length, 'js')
    map.set(name, sha16(normalizeBody(block, 'js')))
  }
  return map
}

/**
 * Compute the 16-hex SHA-256 prefix for a single symbol in `source`, or null if missing.
 * @param {string} source
 * @param {string} symbolName
 * @param {string} [filePath]
 * @returns {string | null}
 */
export function symbolHashFor(source, symbolName, filePath = '') {
  if (!symbolName) return null
  return extractSymbolHashes(source, filePath).get(symbolName) ?? null
}

/**
 * Verify whether an anchored symbol (or whole file if no `#symbol`) is stale compared to `storedHash`.
 * Editing unrelated lines or comments in the same file MUST return `stale: false`.
 *
 * @param {string} anchor
 * @param {string | null | undefined} storedHash
 * @param {string} currentSource
 * @returns {{ stale: boolean, currentHash: string | null, reason: string }}
 */
export function verifySymbolStaleness(anchor, storedHash, currentSource) {
  const { filePath, symbolName } = parseSymbolAnchor(anchor)
  const src = String(currentSource ?? '')
  if (!symbolName) {
    const lang = detectLang(filePath, src)
    const currentHash = src ? sha16(normalizeBody(src, lang)) : null
    if (!storedHash) return { stale: false, currentHash, reason: 'no_stored_hash' }
    if (!currentHash) return { stale: true, currentHash: null, reason: 'source_missing' }
    return currentHash === storedHash
      ? { stale: false, currentHash, reason: 'match' }
      : { stale: true, currentHash, reason: 'hash_mismatch' }
  }

  const currentHash = symbolHashFor(src, symbolName, filePath)
  if (!storedHash) return { stale: false, currentHash, reason: 'no_stored_hash' }
  if (currentHash === null) return { stale: true, currentHash: null, reason: 'symbol_missing' }
  return currentHash === storedHash
    ? { stale: false, currentHash, reason: 'match' }
    : { stale: true, currentHash, reason: 'hash_mismatch' }
}
