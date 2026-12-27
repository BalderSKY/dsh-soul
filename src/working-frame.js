import { bounded, estTokens, oneLine, redact } from './util.js'

/**
 * Plane 1 Working State Frame (0-LLM, <= 250 tokens).
 *
 * Deterministically tracks active task goal, dead ends, hypotheses, and touched file surface
 * so dead ends survive compaction 100% without wasting context budget.
 */

export const DEFAULT_MAX_FRAME_TOKENS = 250

const TRIVIAL_GOAL_RE = /^(?:ok|okay|yes|no|y|n|sure|go|go ahead|continue|proceed|thanks|thank you|好的|好|行|嗯|继续|开始|可以|确认|是的|对|收到|没问题|谢谢)[.!！。,\s]*$/i
const DEAD_END_RE = /(?:failed|failure|reverted|rollback|rolled back|didn't work|doesn't work|dead end|aborted|abandon(?:ed)?|cannot|can't|won't work|broken|报错|失败|不行|放弃|回滚|撤回|改回|走不通|不可行|没用|报错了|出错了|异常|无法)/i
const HYPOTHESIS_RE = /(?:hypothes(?:is|es)|suspect(?:ed|ing)?|testing|checking|investigat(?:e|ing)|maybe|might be|try(?:ing)?|let's check|假设|怀疑|推测|猜测|可能|排查|检查|测试|验证|先试|试试|看看是不是)/i
const PATH_RE = /(?:^|[\s`'"([，。；:,])((?:[A-Za-z]:\\|\/)?(?:[\w.@-]+[\\/]){1,}[\w.@-]+\.[A-Za-z0-9]{1,8}|[\w-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json|yml|yaml|md|sql|toml|sh))\b/g
const APPLY_PATCH_FILE_RE = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm

const MAX_ITEM_BYTES = 180
const MAX_GOAL_BYTES = 200

function normText(text, maxBytes = MAX_ITEM_BYTES) {
  return bounded(oneLine(redact(String(text ?? '').trim())).replace(/\s+/g, ' '), maxBytes)
}

function normPath(raw) {
  const s = String(raw ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (!s || s.length < 2 || s.length > 160) return ''
  if (/^https?:\/\//i.test(s)) return ''
  return s
}

function dedupeKey(item) {
  return String(item ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function contentToText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
  }
  return ''
}

function extractPathsFromInput(input) {
  const out = []
  if (!input) return out
  let obj = input
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj) } catch {
      for (const m of obj.matchAll(APPLY_PATCH_FILE_RE)) out.push(normPath(m[1]))
      return out.filter(Boolean)
    }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const key of ['path', 'file_path', 'filePath', 'filename', 'target', 'TargetFile', 'AbsolutePath', 'file']) {
    if (typeof obj[key] === 'string') out.push(normPath(obj[key]))
  }
  for (const key of ['patch', 'diff', 'input']) {
    if (typeof obj[key] === 'string' && obj[key].includes('***')) {
      APPLY_PATCH_FILE_RE.lastIndex = 0
      for (const m of obj[key].matchAll(APPLY_PATCH_FILE_RE)) out.push(normPath(m[1]))
    }
  }
  return out.filter(Boolean)
}

function extractPathsFromText(text) {
  const out = []
  const s = String(text ?? '')
  PATH_RE.lastIndex = 0
  for (const m of s.matchAll(PATH_RE)) {
    const p = normPath(m[1])
    if (p && !p.startsWith('..')) out.push(p)
  }
  return out
}

function splitSentences(text) {
  return String(text ?? '')
    .split(/[\r\n]+|(?<=[。！？!?])\s*|(?<=\.)\s+/)
    .map(s => s.trim())
    .filter(s => s.length >= 4)
}

function isClearGoal(text) {
  const clean = normText(text, MAX_GOAL_BYTES)
  if (clean.length < 4) return false
  if (TRIVIAL_GOAL_RE.test(clean)) return false
  return true
}

/**
 * Create an empty Working State Frame.
 * @param {string | null} [session]
 */
export function emptyWorkingFrame(session = null) {
  return {
    session,
    goal: '',
    dead_ends: [],
    hypotheses: [],
    active_surface: [],
    updated_at: 0,
  }
}

/**
 * Deterministically extract a Working State Frame delta from session events or messages.
 * @param {Array<object>} events
 * @param {{ currentGoal?: string }} [options]
 * @returns {{ goal: string, dead_ends: string[], hypotheses: string[], active_surface: string[] }}
 */
export function extractWorkingFrameDelta(events = [], { currentGoal = '' } = {}) {
  let goal = ''
  const deadEnds = []
  const hypotheses = []
  const surface = []

  const toolCallMeta = new Map() // callId -> { name, paths }

  for (const ev of events ?? []) {
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type ?? '')
    const data = ev.data ?? ev

    // Track tool calls and their touched paths
    if (type === 'tool/call') {
      const name = String(data.name ?? data.tool ?? 'tool')
      const callId = data.callId ?? data.toolCallId ?? data.id ?? null
      const paths = extractPathsFromInput(data.input ?? data.arguments ?? data.args)
      for (const p of paths) surface.push(p)
      if (callId != null) toolCallMeta.set(String(callId), { name, paths })
      continue
    }

    // Track tool results (especially errors -> dead_ends with context)
    if (type === 'tool/result' || data.role === 'tool' || ev.role === 'tool') {
      const msg = data.message ?? data
      const callId = msg.toolCallId ?? msg.callId ?? data.callId ?? null
      const meta = callId != null ? toolCallMeta.get(String(callId)) : null
      const text = contentToText(msg.content ?? msg.text ?? msg.output ?? '')
      for (const p of extractPathsFromText(text)) surface.push(p)
      if (msg.isError || data.isError || ev.isError) {
        const prefix = meta
          ? (meta.paths.length ? `${meta.name}(${meta.paths[0]})` : meta.name)
          : String(msg.tool ?? msg.name ?? data.name ?? 'tool')
        const snippet = normText(text || 'error', 140)
        deadEnds.push(`${prefix}: ${snippet}`)
      }
      continue
    }

    // Handle assistant content arrays with embedded tool_use blocks
    const msg = data.message ?? data
    const role = type === 'user/message' ? 'user'
      : type === 'assistant/message' ? 'assistant'
      : String(msg.role ?? ev.role ?? '')

    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool_use' || block?.type === 'tool_call') {
          const name = String(block.name ?? block.tool ?? 'tool')
          const callId = block.id ?? block.callId ?? null
          const paths = extractPathsFromInput(block.input ?? block.arguments ?? block.args)
          for (const p of paths) surface.push(p)
          if (callId != null) toolCallMeta.set(String(callId), { name, paths })
        }
      }
    }

    const text = contentToText(msg.content ?? msg.text ?? '')
    if (!text) continue

    for (const p of extractPathsFromText(text)) surface.push(p)

    if (role === 'user') {
      if (isClearGoal(text)) {
        goal = normText(text, MAX_GOAL_BYTES)
      }
    }

    for (const sentence of splitSentences(text)) {
      if (DEAD_END_RE.test(sentence)) {
        deadEnds.push(normText(sentence))
      } else if (HYPOTHESIS_RE.test(sentence)) {
        hypotheses.push(normText(sentence))
      }
    }
  }

  return {
    goal: goal || (currentGoal ? normText(currentGoal, MAX_GOAL_BYTES) : ''),
    dead_ends: deadEnds,
    hypotheses,
    active_surface: surface,
  }
}

/**
 * Dedupe and merge a list keeping the most recently seen entries (LRU-style), capped at `maxItems`.
 */
function mergeCappedList(prevList = [], nextList = [], maxItems = 6) {
  const seen = new Map() // key -> canonical string (Map preserves insertion/refresh order)
  for (const raw of [...(prevList ?? []), ...(nextList ?? [])]) {
    const clean = normText(raw)
    if (!clean) continue
    const key = dedupeKey(clean)
    if (seen.has(key)) seen.delete(key) // refresh recency
    seen.set(key, clean)
  }
  const values = [...seen.values()]
  return values.length > maxItems ? values.slice(values.length - maxItems) : values
}

/**
 * Merge a frame delta into the previous Working State Frame.
 * Preserves high-signal dead_ends (LRU/newest), deduplicates, and caps all arrays.
 *
 * @param {object | null | undefined} prev
 * @param {object | null | undefined} delta
 * @param {{ maxDeadEnds?: number, maxHypotheses?: number, maxSurface?: number, now?: number }} [options]
 */
export function mergeWorkingFrame(
  prev,
  delta,
  { maxDeadEnds = 6, maxHypotheses = 4, maxSurface = 8, now = Date.now() } = {},
) {
  const base = prev && typeof prev === 'object' ? prev : emptyWorkingFrame()
  const d = delta && typeof delta === 'object' ? delta : {}
  const goal = (typeof d.goal === 'string' && d.goal.trim())
    ? normText(d.goal, MAX_GOAL_BYTES)
    : (base.goal ? normText(base.goal, MAX_GOAL_BYTES) : '')

  return {
    session: base.session ?? d.session ?? null,
    goal,
    dead_ends: mergeCappedList(base.dead_ends, d.dead_ends, maxDeadEnds),
    hypotheses: mergeCappedList(base.hypotheses, d.hypotheses, maxHypotheses),
    active_surface: mergeCappedList(base.active_surface, d.active_surface, maxSurface),
    updated_at: now,
  }
}

/**
 * Render a compact `[working-state]` markdown block within `maxTokens`.
 * Guarantees `dead_ends` get priority right after the header/goal so they survive compaction 100%.
 *
 * @param {object | null | undefined} frame
 * @param {{ maxTokens?: number }} [options]
 * @returns {string}
 */
export function renderWorkingFrame(frame, { maxTokens = DEFAULT_MAX_FRAME_TOKENS } = {}) {
  if (!frame || typeof frame !== 'object' || maxTokens <= 0) return ''
  const goal = frame.goal ? normText(frame.goal, MAX_GOAL_BYTES) : ''
  const deadEnds = (frame.dead_ends ?? []).map(x => normText(x, 120)).filter(Boolean)
  const hypotheses = (frame.hypotheses ?? []).map(x => normText(x, 100)).filter(Boolean)
  const surface = (frame.active_surface ?? []).map(x => normPath(x)).filter(Boolean)

  if (!goal && !deadEnds.length && !hypotheses.length && !surface.length) return ''

  const lines = ['[working-state]']
  let used = estTokens(lines[0])

  const tryAdd = (line, force = false) => {
    const cost = estTokens(`\n${line}`)
    if (!force && used + cost > maxTokens) return false
    lines.push(line)
    used += cost
    return true
  }

  // Reserve a compact budget for dead_ends so a verbose goal can never evict them.
  const deadEndReserve = deadEnds.length
    ? Math.min(Math.floor(maxTokens * 0.65), deadEnds.reduce((sum, d) => sum + estTokens(`\n  - ${d}`), estTokens('\n- dead_ends:')))
    : 0

  if (goal) {
    let g = goal
    const goalLimit = Math.max(20, maxTokens - used - deadEndReserve - 6)
    while (g.length > 12 && estTokens(`\n- goal: ${g}`) > goalLimit) {
      g = `${g.slice(0, Math.floor(g.length * 0.8)).trimEnd()}...`
    }
    tryAdd(`- goal: ${g}`, lines.length === 1 && !deadEnds.length)
  }

  // Priority 1: dead_ends (newest first in display so every recent failure survives compaction)
  if (deadEnds.length) {
    const ordered = [...deadEnds].reverse()
    const header = '- dead_ends:'
    if (used + estTokens(`\n${header}`) <= maxTokens) {
      lines.push(header)
      used += estTokens(`\n${header}`)
      for (const item of ordered) {
        let entry = item
        const remain = maxTokens - used
        if (remain <= 4) break
        while (entry.length > 10 && estTokens(`\n  - ${entry}`) > remain) {
          entry = `${entry.slice(0, Math.floor(entry.length * 0.78)).trimEnd()}...`
        }
        if (!tryAdd(`  - ${entry}`)) break
      }
    }
  }

  // Priority 2: hypotheses
  if (hypotheses.length) {
    const ordered = [...hypotheses].reverse()
    const header = '- hypotheses:'
    if (used + estTokens(`\n${header}`) + 6 <= maxTokens) {
      const candidateLines = []
      let cost = estTokens(`\n${header}`)
      for (const item of ordered) {
        const line = `  - ${item}`
        const lineCost = estTokens(`\n${line}`)
        if (used + cost + lineCost > maxTokens) break
        candidateLines.push(line)
        cost += lineCost
      }
      if (candidateLines.length) {
        lines.push(header, ...candidateLines)
        used += cost
      }
    }
  }

  // Priority 3: active_surface
  if (surface.length) {
    const chosen = []
    for (const p of [...surface].reverse()) {
      const next = [...chosen, p]
      const line = `- surface: ${next.join(', ')}`
      if (used + estTokens(`\n${line}`) > maxTokens) break
      chosen.push(p)
    }
    if (chosen.length) {
      tryAdd(`- surface: ${chosen.join(', ')}`)
    }
  }

  let out = lines.join('\n')
  if (estTokens(out) > maxTokens) {
    // Hard safety clip on rare estimator boundary rounding
    while (lines.length > 1 && estTokens(out) > maxTokens) {
      lines.pop()
      out = lines.join('\n')
    }
  }
  return out
}
