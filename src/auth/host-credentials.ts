import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function unescapeDoubleQuoted(inner: string): string {
  return inner.replace(/\\(.)/g, (_m, ch: string) => {
    if (ch === 'n') return '\n'
    if (ch === 'r') return '\r'
    if (ch === 't') return '\t'
    return ch
  })
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1))
  }
  return trimmed
}

function endsWithUnescapedChar(text: string, target: string): boolean {
  if (!text.endsWith(target)) return false
  let backslashes = 0
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) {
    backslashes++
  }
  return backslashes % 2 === 0
}

/**
 * Safely parses the `refs:` mapping from DSH's v1 `.credentials.yaml` file.
 * Supports single-line scalars as well as multi-line double-quoted (including
 * `\` line continuations) and single-quoted YAML scalars. Never logs secret values.
 */
export function loadHostDshCredentials(
  filePath = path.join(os.homedir(), '.dsh', '.credentials.yaml'),
): Record<string, string> {
  let content: string
  try {
    if (!fs.existsSync(filePath)) return {}
    content = fs.readFileSync(filePath, 'utf8')
  } catch {
    return {}
  }

  const out: Record<string, string> = {}
  const lines = content.split(/\r?\n/)
  let inRefs = false

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      inRefs = /^refs:\s*$/.test(rawLine.trimEnd())
      continue
    }
    if (!inRefs) continue

    const match = rawLine.match(/^  ([A-Za-z_][A-Za-z0-9_]*):\s*(.+?)\s*$/)
    if (!match) continue
    const key = match[1]!
    const initial = match[2]!.trimEnd()

    if (initial.startsWith('"') && !(initial.length >= 2 && endsWithUnescapedChar(initial, '"'))) {
      let acc = initial
      while (i + 1 < lines.length) {
        const nextTrimmed = lines[++i]!.trim()
        if (endsWithUnescapedChar(acc, '\\')) {
          acc = acc.slice(0, -1) + nextTrimmed
        } else {
          acc = acc + ' ' + nextTrimmed
        }
        if (acc.length >= 2 && endsWithUnescapedChar(acc, '"')) break
      }
      out[key] = unquoteYamlScalar(acc)
      continue
    }

    if (initial.startsWith("'") && !(initial.length >= 2 && initial.endsWith("'"))) {
      let acc = initial
      while (i + 1 < lines.length) {
        const nextTrimmed = lines[++i]!.trim()
        acc = acc + ' ' + nextTrimmed
        if (nextTrimmed.endsWith("'") && !nextTrimmed.endsWith("''")) break
      }
      out[key] = unquoteYamlScalar(acc)
      continue
    }

    const value = unquoteYamlScalar(initial)
    if (value) out[key] = value
  }
  return out
}
