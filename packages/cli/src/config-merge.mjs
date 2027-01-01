import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

// Zero-dependency fail-closed config mergers (JSON, JSONC, YAML, TOML)
// and hardened atomic filesystem helpers for ~/.402index and client configs.

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// =========================================================================
// Hardened Filesystem Primitives
// =========================================================================

export function assertNotSymlink(filePath) {
  let st
  try {
    st = lstatSync(filePath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read or write symlink target: ${filePath}`)
  }
  return st
}

export function ensurePrivateDir(dirPath) {
  assertNotSymlink(dirPath)
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  chmodSync(dirPath, 0o700)
}

export function atomicWriteFile(filePath, content, { mode = 0o600, rejectSymlink = true } = {}) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  if (rejectSymlink) {
    assertNotSymlink(filePath)
  }

  const tmpName = `.${basename(filePath)}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  const tmpPath = join(dir, tmpName)

  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode })
    chmodSync(tmpPath, mode)
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export function writeBackupAndAtomic(filePath, newContent, { mode = 0o600 } = {}) {
  const existingStat = assertNotSymlink(filePath)
  const backupPath = `${filePath}.402index.bak`
  const backupStat = assertNotSymlink(backupPath)
  if (backupStat !== null && !backupStat.isFile()) {
    throw new Error(`Refusing to overwrite non-regular backup file: ${backupPath}`)
  }

  if (existingStat !== null) {
    if (!existingStat.isFile()) {
      throw new Error(`Refusing to read or write non-regular file: ${filePath}`)
    }
    const existingContent = readFileSync(filePath, 'utf8')
    atomicWriteFile(backupPath, existingContent, { mode: 0o600, rejectSymlink: true })
  }

  atomicWriteFile(filePath, newContent, { mode, rejectSymlink: true })
  return { backupCreated: existingStat !== null, backupPath }
}

export function credentialsPath(homeDir) {
  return join(homeDir, '.402index', 'credentials.json')
}

export function saveCredentials(homeDir, credentials) {
  const dir = join(homeDir, '.402index')
  ensurePrivateDir(dir)
  const filePath = credentialsPath(homeDir)
  assertNotSymlink(filePath)
  const payload = `${JSON.stringify(credentials, null, 2)}\n`
  atomicWriteFile(filePath, payload, { mode: 0o600, rejectSymlink: true })
  return filePath
}

export function readCredentials(homeDir) {
  const filePath = credentialsPath(homeDir)
  const st = assertNotSymlink(filePath)
  if (!st) return null
  if (!st.isFile()) {
    throw new Error(`Refusing to read non-regular credentials file: ${filePath}`)
  }
  const raw = readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(raw)
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid credentials format in ${filePath}`)
  }
  return parsed
}

// =========================================================================
// 1. JSON Merger
// =========================================================================

export function mergeJsonConfig(existingText, topKey, entryKey, entryValue) {
  const trimmed = existingText.trim()
  let root
  if (!trimmed) {
    root = {}
  } else {
    try {
      root = JSON.parse(existingText)
    } catch (err) {
      throw new Error(`Malformed JSON config: ${err.message}`)
    }
    if (!isPlainObject(root)) {
      throw new Error('JSON config root must be an object')
    }
  }

  if (root[topKey] === undefined) {
    root[topKey] = {}
  } else if (!isPlainObject(root[topKey])) {
    throw new Error(`JSON config "${topKey}" must be an object`)
  }

  root[topKey][entryKey] = entryValue
  return `${JSON.stringify(root, null, 2)}\n`
}

// =========================================================================
// 2. JSONC Merger (preserves comments, handles trailing commas, fail-closed)
// =========================================================================

function tokenizeJsonc(text) {
  const tokens = []
  let i = 0
  const n = text.length

  while (i < n) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    // Line comment
    if (ch === '/' && text[i + 1] === '/') {
      const start = i
      i += 2
      while (i < n && text[i] !== '\n') i += 1
      tokens.push({ type: 'comment', start, end: i })
      continue
    }
    // Block comment
    if (ch === '/' && text[i + 1] === '*') {
      const start = i
      i += 2
      let closed = false
      while (i + 1 < n) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2
          closed = true
          break
        }
        i += 1
      }
      if (!closed) {
        throw new Error('Malformed JSONC: unterminated block comment')
      }
      tokens.push({ type: 'comment', start, end: i })
      continue
    }
    // String
    if (ch === '"') {
      const start = i
      i += 1
      let closed = false
      while (i < n) {
        const c = text[i]
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '"') {
          i += 1
          closed = true
          break
        }
        if (c === '\n' || c === '\r') {
          throw new Error('Malformed JSONC: unterminated string literal')
        }
        i += 1
      }
      if (!closed) {
        throw new Error('Malformed JSONC: unterminated string literal')
      }
      const raw = text.slice(start, i)
      let value
      try {
        value = JSON.parse(raw)
      } catch (err) {
        throw new Error(`Malformed JSONC string: ${err.message}`)
      }
      tokens.push({ type: 'string', value, raw, start, end: i })
      continue
    }
    // Punctuators
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 })
      i += 1
      continue
    }
    // Numbers / literals
    const start = i
    while (i < n && !/[\s{}[\]:,"/]/.test(text[i])) {
      i += 1
    }
    const raw = text.slice(start, i)
    if (!raw) {
      throw new Error(`Malformed JSONC: unexpected character "${ch}" at offset ${start}`)
    }
    tokens.push({ type: 'literal', raw, start, end: i })
  }

  return tokens
}

function stripJsoncToJson(text) {
  const tokens = tokenizeJsonc(text)
  const codeTokens = tokens.filter((t) => t.type !== 'comment')
  let out = ''
  for (let i = 0; i < codeTokens.length; i++) {
    const tok = codeTokens[i]
    const next = codeTokens[i + 1]
    // Drop trailing commas before } or ]
    if (tok.type === 'punct' && tok.value === ',' && next && next.type === 'punct' && (next.value === '}' || next.value === ']')) {
      continue
    }
    out += text.slice(tok.start, tok.end)
  }
  return out
}

function parseJsoncValueEnd(codeTokens, idx) {
  const tok = codeTokens[idx]
  if (!tok) throw new Error('Malformed JSONC: unexpected end of input')
  if (tok.type === 'string' || tok.type === 'literal') {
    return { nextIdx: idx + 1, start: tok.start, end: tok.end }
  }
  if (tok.type === 'punct' && (tok.value === '{' || tok.value === '[')) {
    const open = tok.value
    const close = open === '{' ? '}' : ']'
    let depth = 1
    let i = idx + 1
    while (i < codeTokens.length && depth > 0) {
      const t = codeTokens[i]
      if (t.type === 'punct') {
        if (t.value === open) depth += 1
        else if (t.value === close) depth -= 1
      }
      i += 1
    }
    if (depth !== 0) {
      throw new Error(`Malformed JSONC: unclosed "${open}"`)
    }
    return { nextIdx: i, start: tok.start, end: codeTokens[i - 1].end }
  }
  throw new Error(`Malformed JSONC: unexpected token at offset ${tok.start}`)
}

function inspectJsoncObject(codeTokens, openIdx) {
  if (!codeTokens[openIdx] || codeTokens[openIdx].type !== 'punct' || codeTokens[openIdx].value !== '{') {
    throw new Error('Malformed JSONC: expected object')
  }
  const props = []
  let i = openIdx + 1
  while (i < codeTokens.length) {
    const tok = codeTokens[i]
    if (tok.type === 'punct' && tok.value === '}') {
      return { openTok: codeTokens[openIdx], closeTok: tok, props, closeIdx: i }
    }
    if (tok.type !== 'string') {
      throw new Error(`Malformed JSONC: expected property name at offset ${tok.start}`)
    }
    const key = tok.value
    const colon = codeTokens[i + 1]
    if (!colon || colon.type !== 'punct' || colon.value !== ':') {
      throw new Error(`Malformed JSONC: expected ":" after "${key}"`)
    }
    const valIdx = i + 2
    const valSpan = parseJsoncValueEnd(codeTokens, valIdx)
    let hasTrailingComma = false
    let nextI = valSpan.nextIdx
    if (codeTokens[nextI] && codeTokens[nextI].type === 'punct' && codeTokens[nextI].value === ',') {
      hasTrailingComma = true
      nextI += 1
    }
    props.push({
      key,
      keyTok: tok,
      valIdx,
      valStart: valSpan.start,
      valEnd: valSpan.end,
      hasTrailingComma,
    })
    i = nextI
  }
  throw new Error('Malformed JSONC: unclosed object')
}

function indentBlock(str, spaces) {
  const pad = ' '.repeat(spaces)
  return str
    .split('\n')
    .map((line, idx) => (idx === 0 ? line : `${pad}${line}`))
    .join('\n')
}

function detectLineIndent(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  let indent = 0
  while (lineStart + indent < text.length && text[lineStart + indent] === ' ') {
    indent += 1
  }
  return indent
}

function insertJsoncProperty(text, objInfo, key, valueObj) {
  const closePos = objInfo.closeTok.start
  const closeIndent = detectLineIndent(text, closePos)
  const propIndent =
    objInfo.props.length > 0
      ? detectLineIndent(text, objInfo.props[0].keyTok.start)
      : closeIndent + 2
  const formattedVal = indentBlock(JSON.stringify(valueObj, null, 2), propIndent)
  const propPad = ' '.repeat(propIndent)
  const closePad = ' '.repeat(closeIndent)

  if (objInfo.props.length === 0) {
    const inner = `\n${propPad}${JSON.stringify(key)}: ${formattedVal}\n${closePad}`
    return text.slice(0, objInfo.openTok.end) + inner + text.slice(closePos)
  }

  const lastProp = objInfo.props[objInfo.props.length - 1]
  // Insert comma right after last property's value if it has no trailing comma
  let beforeClose = text.slice(0, closePos)
  if (!lastProp.hasTrailingComma) {
    beforeClose = `${text.slice(0, lastProp.valEnd)},${text.slice(lastProp.valEnd, closePos)}`
  }
  const suffix = text.slice(closePos)
  // Keep any comments that appeared before closePos intact, then append the new property right before }
  const trimmedEnd = beforeClose.replace(/[ \t]+$/, '')
  const needsNewline = !trimmedEnd.endsWith('\n')
  const prefix = needsNewline ? `${trimmedEnd}\n` : trimmedEnd
  return `${prefix}${propPad}${JSON.stringify(key)}: ${formattedVal}\n${closePad}${suffix}`
}

export function mergeJsoncConfig(existingText, topKey, entryKey, entryValue) {
  const trimmed = existingText.trim()
  if (!trimmed) {
    return `${JSON.stringify({ [topKey]: { [entryKey]: entryValue } }, null, 2)}\n`
  }

  // Fail-closed validation via stripped JSON.parse
  const stripped = stripJsoncToJson(existingText)
  let parsed
  try {
    parsed = JSON.parse(stripped)
  } catch (err) {
    throw new Error(`Malformed JSONC config: ${err.message}`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error('JSONC config root must be an object')
  }
  if (parsed[topKey] !== undefined && !isPlainObject(parsed[topKey])) {
    throw new Error(`JSONC config "${topKey}" must be an object`)
  }

  const codeTokens = tokenizeJsonc(existingText).filter((t) => t.type !== 'comment')
  const rootInfo = inspectJsoncObject(codeTokens, 0)
  const topProp = rootInfo.props.find((p) => p.key === topKey)

  let updated
  if (!topProp) {
    updated = insertJsoncProperty(existingText, rootInfo, topKey, { [entryKey]: entryValue })
  } else {
    const sectionInfo = inspectJsoncObject(codeTokens, topProp.valIdx)
    const entryProp = sectionInfo.props.find((p) => p.key === entryKey)
    if (entryProp) {
      const propIndent = detectLineIndent(existingText, entryProp.keyTok.start)
      const formattedVal = indentBlock(JSON.stringify(entryValue, null, 2), propIndent)
      updated = `${existingText.slice(0, entryProp.valStart)}${formattedVal}${existingText.slice(entryProp.valEnd)}`
    } else {
      updated = insertJsoncProperty(existingText, sectionInfo, entryKey, entryValue)
    }
  }

  // Post-merge fail-closed self-check
  const verified = JSON.parse(stripJsoncToJson(updated))
  if (!isPlainObject(verified) || !isPlainObject(verified[topKey]) || !isPlainObject(verified[topKey][entryKey])) {
    throw new Error('JSONC post-merge verification failed')
  }
  return updated.endsWith('\n') ? updated : `${updated}\n`
}

// =========================================================================
// 3. TOML Merger (for ~/.codex/config.toml)
// =========================================================================

function escapeTomlString(str) {
  return JSON.stringify(String(str))
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : escapeTomlString(key)
}

function parseTomlHeaderPath(inner) {
  const parts = []
  let i = 0
  const s = inner.trim()
  if (!s) throw new Error('Malformed TOML: empty table header')

  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1
    if (i >= s.length) break
    let seg = ''
    if (s[i] === '"' || s[i] === "'") {
      const quote = s[i]
      i += 1
      let closed = false
      while (i < s.length) {
        const ch = s[i]
        if (quote === '"' && ch === '\\') {
          if (i + 1 >= s.length) throw new Error('Malformed TOML: invalid escape in header')
          seg += s[i + 1]
          i += 2
          continue
        }
        if (ch === quote) {
          i += 1
          closed = true
          break
        }
        seg += ch
        i += 1
      }
      if (!closed) throw new Error('Malformed TOML: unclosed quote in table header')
    } else {
      const start = i
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i += 1
      seg = s.slice(start, i)
      if (!seg) throw new Error(`Malformed TOML: invalid table header segment in [${inner}]`)
    }
    parts.push(seg)
    while (i < s.length && /\s/.test(s[i])) i += 1
    if (i < s.length) {
      if (s[i] !== '.') throw new Error(`Malformed TOML: expected "." in table header [${inner}]`)
      i += 1
      if (i >= s.length) throw new Error(`Malformed TOML: trailing "." in table header [${inner}]`)
    }
  }
  return parts
}

function stripTomlCommentAndCheckQuotes(line, state) {
  let i = 0
  while (i < line.length) {
    if (state.multilineQuote) {
      const q3 = state.multilineQuote
      if (q3 === '"""' && line[i] === '\\') {
        i += 2
        continue
      }
      if (line.startsWith(q3, i)) {
        state.multilineQuote = null
        i += 3
        continue
      }
      i += 1
      continue
    }

    const ch = line[i]
    if (ch === '#') {
      return line.slice(0, i)
    }
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multilineQuote = line.slice(i, i + 3)
      i += 3
      continue
    }
    if (ch === '"' || ch === "'") {
      const q = ch
      i += 1
      let closed = false
      while (i < line.length) {
        if (q === '"' && line[i] === '\\') {
          i += 2
          continue
        }
        if (line[i] === q) {
          i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) {
        throw new Error('Malformed TOML: unterminated string literal')
      }
      continue
    }
    if (ch === '[' || ch === '{') {
      state.bracketDepth += 1
    } else if (ch === ']' || ch === '}') {
      state.bracketDepth -= 1
      if (state.bracketDepth < 0) {
        throw new Error('Malformed TOML: unexpected closing bracket/brace')
      }
    }
    i += 1
  }
  return line
}

function findTomlEquals(line) {
  let inQuote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuote) {
      if (inQuote === '"' && ch === '\\') {
        i += 1
        continue
      }
      if (ch === inQuote) {
        inQuote = null
      }
      continue
    }
    if (ch === '#') return -1
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    if (ch === '=') return i
  }
  return -1
}

function validateAndParseTomlSections(existingText) {
  const lines = existingText.split(/\r?\n/)
  const state = { multilineQuote: null, bracketDepth: 0 }
  const sections = [] // { path: string[], startLine: number, endLine: number }
  const statements = [] // { fullPath: string[], sectionPath: string[], startLine: number, endLine: number }
  let currentSection = { path: [], startLine: 0 }
  let activeStatement = null

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]
    const wasInMultiline = Boolean(state.multilineQuote) || state.bracketDepth > 0

    if (!wasInMultiline) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.startsWith('#')) {
        continue
      }
      // Table header or array-of-tables header
      if (trimmed.startsWith('[')) {
        const isArray = trimmed.startsWith('[[')
        const closeToken = isArray ? ']]' : ']'
        // Find closing token outside quotes
        let inQuote = null
        let closeIdx = -1
        for (let i = isArray ? 2 : 1; i < trimmed.length; i++) {
          const ch = trimmed[i]
          if (inQuote) {
            if (inQuote === '"' && ch === '\\') {
              i += 1
              continue
            }
            if (ch === inQuote) inQuote = null
            continue
          }
          if (ch === '"' || ch === "'") {
            inQuote = ch
            continue
          }
          if (isArray && ch === ']' && trimmed[i + 1] === ']') {
            closeIdx = i
            break
          }
          if (!isArray && ch === ']') {
            closeIdx = i
            break
          }
        }
        if (closeIdx === -1) {
          throw new Error(`Malformed TOML: unclosed table header on line ${idx + 1}`)
        }
        const afterClose = trimmed.slice(closeIdx + closeToken.length).trim()
        if (afterClose && !afterClose.startsWith('#')) {
          throw new Error(`Malformed TOML: unexpected trailing characters after table header on line ${idx + 1}`)
        }
        const inner = trimmed.slice(isArray ? 2 : 1, closeIdx)
        const path = parseTomlHeaderPath(inner)
        currentSection.endLine = idx
        sections.push(currentSection)
        currentSection = { path, startLine: idx, endLine: lines.length }
        continue
      }

      // Must be key = value (split at first '=' outside quotes)
      const eqIdx = findTomlEquals(rawLine)
      if (eqIdx === -1) {
        throw new Error(`Malformed TOML: expected key = value on line ${idx + 1}`)
      }
      const keyPart = rawLine.slice(0, eqIdx).trim()
      if (!keyPart) {
        throw new Error(`Malformed TOML: empty key on line ${idx + 1}`)
      }
      const parsedKeyPath = parseTomlHeaderPath(keyPart)
      const fullPath = [...currentSection.path, ...parsedKeyPath]
      const valPart = rawLine.slice(eqIdx + 1)
      const strippedVal = stripTomlCommentAndCheckQuotes(valPart, state).trim()
      if (!strippedVal && !state.multilineQuote && state.bracketDepth === 0) {
        throw new Error(`Malformed TOML: missing value for "${keyPart}" on line ${idx + 1}`)
      }

      // Fail closed if root defines mcp_servers as an inline table (bare or quoted)
      if (fullPath.length === 1 && fullPath[0] === 'mcp_servers') {
        throw new Error('Unsupported inline mcp_servers table in TOML; refusing to overwrite')
      }

      const stmt = {
        fullPath,
        sectionPath: currentSection.path,
        startLine: idx,
        endLine: idx + 1,
      }
      statements.push(stmt)
      if (state.multilineQuote || state.bracketDepth > 0) {
        activeStatement = stmt
      }
      continue
    }

    // Continuation of multiline string / array / inline table
    stripTomlCommentAndCheckQuotes(rawLine, state)
    if (activeStatement) {
      activeStatement.endLine = idx + 1
      if (!state.multilineQuote && state.bracketDepth === 0) {
        activeStatement = null
      }
    }
  }

  if (state.multilineQuote) {
    throw new Error('Malformed TOML: unterminated multiline string')
  }
  if (state.bracketDepth !== 0) {
    throw new Error('Malformed TOML: unclosed bracket or brace')
  }

  currentSection.endLine = lines.length
  sections.push(currentSection)
  return { lines, sections, statements }
}

export function mergeTomlMcpServer(existingText, serverName, { url, headers }) {
  const headerEntries = Object.entries(headers || {})
    .map(([k, v]) => `${formatTomlKey(k)} = ${escapeTomlString(v)}`)
    .join(', ')
  const blockLines = [
    `[mcp_servers.${formatTomlKey(serverName)}]`,
    `url = ${escapeTomlString(url)}`,
    `http_headers = { ${headerEntries} }`,
  ]

  if (!existingText.trim()) {
    return `${blockLines.join('\n')}\n`
  }

  const { lines, sections, statements } = validateAndParseTomlSections(existingText)

  // Drop trailing empty element caused by final newline so line slicing is clean
  const hasTrailingEmpty = lines.length > 0 && lines[lines.length - 1] === ''
  const cleanLines = hasTrailingEmpty ? lines.slice(0, -1) : lines.slice()
  const lastLineCount = cleanLines.length

  const isTargetPath = (path) =>
    path.length >= 2 && path[0] === 'mcp_servers' && path[1] === serverName

  const matchingSections = sections.filter((s) => isTargetPath(s.path))
  const matchingStatements = statements.filter(
    (st) => isTargetPath(st.fullPath) && !isTargetPath(st.sectionPath)
  )

  const removeRanges = []

  // Trim trailing blank and comment-only lines from removed section ranges so comments
  // preceding neighboring sections and trailing EOF comments are preserved.
  for (const s of matchingSections) {
    let end = Math.min(s.endLine, lastLineCount)
    while (end > s.startLine + 1) {
      const prev = cleanLines[end - 1].trim()
      if (prev === '' || prev.startsWith('#')) {
        end -= 1
      } else {
        break
      }
    }
    removeRanges.push({ start: s.startLine, end })
  }

  for (const st of matchingStatements) {
    removeRanges.push({ start: st.startLine, end: Math.min(st.endLine, lastLineCount) })
  }

  if (matchingSections.length === 0) {
    // Filter out any dotted/inline target statements, then append [mcp_servers.<name>] at EOF
    // so sibling keys inside [mcp_servers] are never moved into [mcp_servers.<name>].
    const out = []
    for (let i = 0; i < cleanLines.length; i++) {
      const inRange = removeRanges.some((r) => i >= r.start && i < r.end)
      if (!inRange) out.push(cleanLines[i])
    }
    while (out.length > 0 && out[out.length - 1].trim() === '') {
      out.pop()
    }
    if (out.length > 0) out.push('')
    out.push(...blockLines)
    return `${out.join('\n')}\n`
  }

  // Replace the first matching section in place and remove any nested/duplicate sections or dotted/inline statements
  const firstStart = matchingSections[0].startLine
  const out = []
  let inserted = false

  for (let i = 0; i < cleanLines.length; i++) {
    const inRange = removeRanges.find((r) => i >= r.start && i < r.end)
    if (inRange) {
      if (!inserted && i === firstStart) {
        out.push(...blockLines)
        inserted = true
      }
      continue
    }
    // Ensure a blank line between our inserted block and the next non-blank line
    if (
      inserted &&
      out.length > 0 &&
      out[out.length - 1] === blockLines[blockLines.length - 1] &&
      cleanLines[i].trim() !== ''
    ) {
      out.push('')
    }
    out.push(cleanLines[i])
  }

  // Collapse accidental triple blank lines at splice boundaries
  const collapsed = []
  for (const l of out) {
    if (l.trim() === '' && collapsed.length >= 2 && collapsed[collapsed.length - 1].trim() === '') {
      continue
    }
    collapsed.push(l)
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1].trim() === '') {
    collapsed.pop()
  }

  return `${collapsed.join('\n')}\n`
}

// =========================================================================
// 4. YAML Merger (for ~/.hermes/config.yaml)
// =========================================================================

function countLeadingSpaces(line) {
  let i = 0
  while (i < line.length && line[i] === ' ') i += 1
  return i
}

function unquoteYamlKey(rawKey) {
  const k = rawKey.trim()
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return k.slice(1, -1)
  }
  return k
}

const YAML_BLOCK_SCALAR_RE = /^[|>](?:[1-9][+-]?|[+-]?[1-9]?)$/

function advanceYamlInlineState(val, state) {
  for (let i = 0; i < val.length; i++) {
    const ch = val[i]
    if (state.quote === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') state.quote = null
      continue
    }
    if (state.quote === "'") {
      if (ch === "'" && val[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === "'") state.quote = null
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(val[i - 1]))) {
      break
    }
    if (ch === '"') state.quote = '"'
    else if (ch === "'") state.quote = "'"
    else if (ch === '{') state.braceDepth += 1
    else if (ch === '}') {
      state.braceDepth -= 1
      if (state.braceDepth < 0) throw new Error('Malformed YAML: unmatched "}"')
    } else if (ch === '[') state.bracketDepth += 1
    else if (ch === ']') {
      state.bracketDepth -= 1
      if (state.bracketDepth < 0) throw new Error('Malformed YAML: unmatched "]"')
    }
  }
}

function stripYamlInlineComment(val) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < val.length; i++) {
    const ch = val[i]
    if (inDouble) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'" && val[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(val[i - 1]))) {
      return val.slice(0, i).trim()
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
  }
  return val.trim()
}

function parseYamlKeyLine(trimmed) {
  // Match key: [value] supporting quoted or plain keys
  let i = 0
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const q = trimmed[0]
    i = 1
    let closed = false
    while (i < trimmed.length) {
      if (q === '"' && trimmed[i] === '\\') {
        i += 2
        continue
      }
      if (trimmed[i] === q) {
        i += 1
        closed = true
        break
      }
      i += 1
    }
    if (!closed || trimmed[i] !== ':') return null
    if (i + 1 < trimmed.length && !/\s/.test(trimmed[i + 1])) return null
    return {
      key: unquoteYamlKey(trimmed.slice(0, i)),
      rest: trimmed.slice(i + 1).trim(),
    }
  }
  const m = /^([^:#\s][^:]*?)\s*:(?:\s+(.*)|\s*)$/.exec(trimmed)
  if (!m) return null
  return { key: m[1].trim(), rest: (m[2] || '').trim() }
}

function isPlainYamlScalarStart(strippedVal) {
  if (!strippedVal) return false
  const first = strippedVal[0]
  return first !== '"' && first !== "'" && first !== '{' && first !== '[' && first !== '|' && first !== '>'
}

// Shared fail-closed YAML line-state scanner used by both validateYamlDocument and mergeYamlMcpServer.
function scanYamlDocument(lines) {
  const records = new Array(lines.length)
  const inlineState = { quote: null, braceDepth: 0, bracketDepth: 0 }
  let blockScalarIndent = null
  let plainScalarIndent = null
  let sawTopLevelKey = false
  let allowIndent0Seq = false
  let inIndent0Seq = false

  function consumeValue(rawVal, ownerIndent) {
    const stripped = stripYamlInlineComment(rawVal)
    if (YAML_BLOCK_SCALAR_RE.test(stripped)) {
      blockScalarIndent = ownerIndent
      return stripped
    }
    advanceYamlInlineState(rawVal, inlineState)
    if (
      inlineState.quote === null &&
      inlineState.braceDepth === 0 &&
      inlineState.bracketDepth === 0 &&
      isPlainYamlScalarStart(stripped)
    ) {
      plainScalarIndent = ownerIndent
    }
    return stripped
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*\t/.test(line)) {
      throw new Error(`Malformed YAML: tab indentation on line ${i + 1}`)
    }
    const indent = countLeadingSpaces(line)
    const trimmed = line.trim()

    // Active multiline quoted string or multiline flow collection
    if (inlineState.quote !== null || inlineState.braceDepth > 0 || inlineState.bracketDepth > 0) {
      advanceYamlInlineState(line, inlineState)
      records[i] = { lineIdx: i, indent, kind: 'continuation' }
      continue
    }

    // Active block scalar (blank lines stay inside; non-blank lines with indent <= blockScalarIndent end it)
    if (blockScalarIndent !== null) {
      if (!trimmed || indent > blockScalarIndent) {
        records[i] = { lineIdx: i, indent, kind: 'continuation' }
        continue
      }
      blockScalarIndent = null
    }

    // Blank or comment-only line (outside block scalar / multiline quotes / flow collections)
    if (!trimmed || trimmed.startsWith('#')) {
      records[i] = { lineIdx: i, indent, kind: 'blank', isComment: trimmed.startsWith('#') }
      continue
    }

    // Active multiline plain scalar continuation (indented strictly deeper than owner)
    if (plainScalarIndent !== null) {
      if (indent > plainScalarIndent) {
        advanceYamlInlineState(trimmed, inlineState)
        records[i] = { lineIdx: i, indent, kind: 'continuation' }
        continue
      }
      plainScalarIndent = null
    }

    if (indent === 0 && (trimmed === '---' || trimmed === '...')) {
      allowIndent0Seq = false
      inIndent0Seq = false
      records[i] = { lineIdx: i, indent: 0, kind: 'doc_marker' }
      continue
    }

    if (indent === 0) {
      if (trimmed.startsWith('- ') || trimmed === '-') {
        if (!sawTopLevelKey) {
          throw new Error('YAML config root must be a mapping, not a sequence')
        }
        if (!allowIndent0Seq) {
          throw new Error(`Malformed YAML: unexpected top-level sequence item on line ${i + 1}`)
        }
        inIndent0Seq = true
        let restCol = indent + 1
        while (restCol < line.length && line[restCol] === ' ') restCol += 1
        let itemRest = line.slice(restCol).trim()
        while (itemRest === '-' || itemRest.startsWith('- ')) {
          restCol += 1
          while (restCol < line.length && line[restCol] === ' ') restCol += 1
          itemRest = line.slice(restCol).trim()
        }
        const nestedMap = itemRest ? parseYamlKeyLine(itemRest) : null
        if (nestedMap) {
          consumeValue(nestedMap.rest, restCol)
        } else if (itemRest) {
          consumeValue(itemRest, indent)
        }
        records[i] = { lineIdx: i, indent: 0, kind: 'sequence' }
        continue
      }

      const parsed = parseYamlKeyLine(trimmed)
      if (!parsed) {
        throw new Error(`Malformed YAML: expected top-level key: value on line ${i + 1}`)
      }
      sawTopLevelKey = true
      inIndent0Seq = false
      const strippedRest = consumeValue(parsed.rest, indent)
      allowIndent0Seq = strippedRest === ''
      records[i] = {
        lineIdx: i,
        indent: 0,
        kind: 'mapping',
        key: parsed.key,
        rest: strippedRest,
      }
      continue
    }

    // Indented line (indent > 0)
    if (!sawTopLevelKey) {
      throw new Error(`Malformed YAML: unexpected indentation on line ${i + 1}`)
    }
    if (trimmed.startsWith('- ') || trimmed === '-') {
      let restCol = indent + 1
      while (restCol < line.length && line[restCol] === ' ') restCol += 1
      let itemRest = line.slice(restCol).trim()
      while (itemRest === '-' || itemRest.startsWith('- ')) {
        restCol += 1
        while (restCol < line.length && line[restCol] === ' ') restCol += 1
        itemRest = line.slice(restCol).trim()
      }
      const nestedMap = itemRest ? parseYamlKeyLine(itemRest) : null
      if (nestedMap) {
        consumeValue(nestedMap.rest, restCol)
      } else if (itemRest) {
        consumeValue(itemRest, indent)
      }
      records[i] = { lineIdx: i, indent, kind: 'sequence' }
      continue
    }

    const parsed = parseYamlKeyLine(trimmed)
    if (!parsed) {
      throw new Error(`Malformed YAML: invalid mapping line ${i + 1}`)
    }
    if (!inIndent0Seq) {
      allowIndent0Seq = false
    }
    const strippedRest = consumeValue(parsed.rest, indent)
    records[i] = {
      lineIdx: i,
      indent,
      kind: 'mapping',
      key: parsed.key,
      rest: strippedRest,
    }
  }

  if (inlineState.quote !== null) {
    throw new Error('Malformed YAML: unterminated quoted string')
  }
  if (inlineState.braceDepth !== 0 || inlineState.bracketDepth !== 0) {
    throw new Error('Malformed YAML: unclosed flow collection')
  }

  return records
}

function validateYamlDocument(lines) {
  return scanYamlDocument(lines)
}

function formatYamlServerBlock(serverName, { url, headers }, baseIndent) {
  const p0 = ' '.repeat(baseIndent)
  const p1 = ' '.repeat(baseIndent + 2)
  const p2 = ' '.repeat(baseIndent + 4)
  const keyStr = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName)
  const out = [
    `${p0}${keyStr}:`,
    `${p1}url: ${JSON.stringify(String(url))}`,
    `${p1}headers:`,
  ]
  for (const [k, v] of Object.entries(headers || {})) {
    const hk = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)
    out.push(`${p2}${hk}: ${JSON.stringify(String(v))}`)
  }
  return out
}

export function mergeYamlMcpServer(existingText, topKey, serverName, { url, headers }) {
  if (!existingText.trim()) {
    return `${topKey}:\n${formatYamlServerBlock(serverName, { url, headers }, 2).join('\n')}\n`
  }

  const rawLines = existingText.split(/\r?\n/)
  const hasTrailingEmpty = rawLines.length > 0 && rawLines[rawLines.length - 1] === ''
  const lines = hasTrailingEmpty ? rawLines.slice(0, -1) : rawLines.slice()

  const records = validateYamlDocument(lines)

  // Find all top-level occurrences of topKey using shared scanner state
  const topMatches = records.filter(
    (rec) => rec.kind === 'mapping' && rec.indent === 0 && rec.key === topKey
  )

  if (topMatches.length > 1) {
    throw new Error(`Malformed YAML: duplicate top-level key "${topKey}"`)
  }

  if (topMatches.length === 0) {
    const out = lines.slice()
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
    out.push(`${topKey}:`)
    out.push(...formatYamlServerBlock(serverName, { url, headers }, 2))
    return `${out.join('\n')}\n`
  }

  const match = topMatches[0]
  // Validate inline value on topKey line
  const isEmptyOrNull =
    match.rest === '' || match.rest === '{}' || match.rest === 'null' || match.rest === '~'
  if (!isEmptyOrNull) {
    throw new Error(`YAML "${topKey}" must be a block mapping (got inline value "${match.rest}")`)
  }

  // Find extent of the topKey block (up to next top-level mapping key, doc marker, or EOF)
  let blockEnd = lines.length
  for (let i = match.lineIdx + 1; i < lines.length; i++) {
    const rec = records[i]
    if (rec.kind === 'blank' || rec.kind === 'continuation') continue
    if (rec.indent === 0 && (rec.kind === 'mapping' || rec.kind === 'doc_marker')) {
      blockEnd = i
      break
    }
  }

  // Back up over trailing blank/comment lines that visually precede the next top-level section
  let contentEnd = blockEnd
  while (contentEnd > match.lineIdx + 1) {
    const rec = records[contentEnd - 1]
    if (rec.kind === 'blank' && (!rec.isComment || rec.indent === 0)) {
      contentEnd -= 1
    } else {
      break
    }
  }

  // Upgrade `mcp_servers: {}` / `null` / `~` to `mcp_servers:`
  const updatedLines = lines.slice()
  if (match.rest !== '') {
    updatedLines[match.lineIdx] = `${topKey}:`
  }

  // Detect child indent, reject sequence-typed topKey, and locate existing serverName child block
  let childIndent = null
  let existingChildStart = -1
  let existingChildEnd = -1

  for (let i = match.lineIdx + 1; i < contentEnd; i++) {
    const rec = records[i]
    if (rec.kind === 'blank' || rec.kind === 'continuation') continue
    if (rec.kind === 'sequence' && (rec.indent === 0 || childIndent === null || rec.indent === childIndent)) {
      throw new Error(`YAML "${topKey}" must be a mapping, not a sequence`)
    }
    if (childIndent === null) {
      childIndent = rec.indent
    }
    if (rec.indent === childIndent && rec.kind === 'mapping' && rec.key === serverName) {
      if (existingChildStart !== -1) {
        throw new Error(`Malformed YAML: duplicate "${serverName}" under "${topKey}"`)
      }
      existingChildStart = i
      // Find end of this child block using shared scanner records
      let j = i + 1
      while (j < contentEnd) {
        const r2 = records[j]
        if (r2.kind !== 'blank' && r2.kind !== 'continuation' && r2.indent <= childIndent) {
          break
        }
        j += 1
      }
      // Trim trailing blank lines or comments at <= childIndent (belonging to next sibling)
      while (j > i + 1) {
        const prevRec = records[j - 1]
        if (prevRec.kind === 'blank' && (!prevRec.isComment || prevRec.indent <= childIndent)) {
          j -= 1
        } else {
          break
        }
      }
      existingChildEnd = j
    }
  }

  const effectiveIndent = childIndent ?? 2
  const serverBlock = formatYamlServerBlock(serverName, { url, headers }, effectiveIndent)

  if (existingChildStart !== -1) {
    updatedLines.splice(existingChildStart, existingChildEnd - existingChildStart, ...serverBlock)
  } else {
    updatedLines.splice(contentEnd, 0, ...serverBlock)
  }

  return `${updatedLines.join('\n')}\n`
}
