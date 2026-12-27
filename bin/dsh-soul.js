#!/usr/bin/env node
/**
 * dsh-soul CLI:
 *   dsh-soul mcp      --db <path> [--scope <scope>] [--branch <branch>]
 *   dsh-soul snapshot --db <path> --out <dest>
 *   dsh-soul status   --db <path> [--scope <scope>]
 *   dsh-soul --help | -h
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Store } from '../src/store.js'
import { createMcpServer } from '../src/mcp-server.js'

function parseFlags(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h') {
      flags.help = true
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(arg)
    }
  }
  return { flags, positional }
}

function printHelp() {
  console.log([
    'dsh-soul CLI (v3.5.0)',
    '',
    'Usage:',
    '  dsh-soul mcp      --db <path> [--scope <scope>] [--branch <branch>]',
    '  dsh-soul snapshot --db <path> --out <dest>',
    '  dsh-soul status   --db <path> [--scope <scope>]',
    '  dsh-soul --help | -h',
  ].join('\n'))
}

function requireFlag(flags, key) {
  const value = flags[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Missing required flag: --${key} <value>`)
  }
  return value.trim()
}

function hasNodeColumn(db, name) {
  try {
    return db.prepare('PRAGMA table_info(node)').all().some(col => col.name === name)
  } catch {
    return false
  }
}

function snapshotDatabase(store, destPath) {
  if (!destPath || destPath === ':memory:') {
    throw new Error('Snapshot destination must be a file path (not ":memory:")')
  }
  if (typeof store.snapshotTo === 'function') {
    return store.snapshotTo(destPath)
  }
  const absDest = resolve(destPath)
  mkdirSync(dirname(absDest), { recursive: true })
  const escaped = absDest.replaceAll("'", "''")
  store.db.exec(`VACUUM INTO '${escaped}'`)
  return absDest
}

async function main() {
  const { flags, positional } = parseFlags(process.argv.slice(2))
  const cmd = positional[0] || ''

  if (flags.help || cmd === 'help' || (!cmd && positional.length === 0)) {
    printHelp()
    return
  }

  if (cmd === 'mcp') {
    const dbPath = requireFlag(flags, 'db')
    const scope = typeof flags.scope === 'string' && flags.scope.trim() ? flags.scope.trim() : 'default'
    const branch = typeof flags.branch === 'string' && flags.branch.trim() ? flags.branch.trim() : '*'
    const server = createMcpServer({ dbPath, scope, branch })
    const stdio = server.startStdio(process.stdin, process.stdout)
    const shutdown = async () => {
      await stdio.stop()
      server.close()
      process.exit(0)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    return
  }

  if (cmd === 'snapshot') {
    const dbPath = requireFlag(flags, 'db')
    const outPath = requireFlag(flags, 'out')
    if (!existsSync(dbPath)) {
      throw new Error(`Database not found: ${dbPath}`)
    }
    const store = new Store(dbPath)
    try {
      const dest = snapshotDatabase(store, outPath) || resolve(outPath)
      console.log(JSON.stringify({ ok: true, db: resolve(dbPath), out: dest }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  if (cmd === 'status') {
    const dbPath = requireFlag(flags, 'db')
    const scope = typeof flags.scope === 'string' && flags.scope.trim() ? flags.scope.trim() : 'default'
    if (!existsSync(dbPath)) {
      throw new Error(`Database not found: ${dbPath}`)
    }
    const store = new Store(dbPath, { readOnly: true })
    try {
      const schemaVersion = store.db.prepare('PRAGMA user_version').get()?.user_version ?? 0
      const hasStatus = hasNodeColumn(store.db, 'status')
      const counts = store.db.prepare(`
        SELECT
          COUNT(*) AS total,
          COUNT(CASE WHEN state = 'active' AND valid_to IS NULL THEN 1 END) AS active,
          COUNT(CASE WHEN state = 'active' AND valid_to IS NULL AND pin = 1 THEN 1 END) AS pinned,
          ${hasStatus ? "COUNT(CASE WHEN state = 'active' AND valid_to IS NULL AND status = 'stressed' THEN 1 END)" : '0'} AS stressed
        FROM node
        WHERE scope = ?
      `).get(scope)

      let branches = [{ scope, branch_id: '*', parent_branch_id: null, label: 'root', created_at: 0 }]
      if (typeof store.listBranches === 'function') {
        const rows = store.listBranches(scope)
        if (Array.isArray(rows) && rows.length) branches = rows
      } else if (typeof store.readMeta === 'function') {
        const raw = store.readMeta(`mcp:branches:${scope}`)
        if (raw) {
          try {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed) && parsed.length) branches = [...branches, ...parsed]
          } catch { /* ignore malformed meta */ }
        }
      }

      console.log(JSON.stringify({
        db: resolve(dbPath),
        scope,
        schemaVersion,
        counts: {
          active: counts?.active ?? 0,
          pinned: counts?.pinned ?? 0,
          stressed: counts?.stressed ?? 0,
          total: counts?.total ?? 0,
        },
        stats: store.memoryStats(scope),
        branches,
      }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  console.error(`Unknown command: ${cmd}`)
  printHelp()
  process.exitCode = 1
}

main().catch(err => {
  console.error(err?.message || err)
  process.exit(1)
})
