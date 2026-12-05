/**
 * Turns the many shapes a "table" arrives in — inline rows, CSV/TSV text,
 * Markdown tables, delimited files, .xlsx workbooks — into one normalized
 * header + body matrix of strings.
 */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { readWorkbook } from './xlsx.js'

const MAX_DATA_ROWS = 20000
const MAX_COLUMNS = 40

function cellToString(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  try {
    return JSON.stringify(value)
  }
  catch {
    return String(value)
  }
}

function normalizeRows(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('rows 必须是二维数组，例如 [["列1","列2"],["值1","值2"]]')
  }
  return rows.map((row, index) => {
    if (!Array.isArray(row)) {
      throw new Error(`rows 第 ${index + 1} 项不是数组：rows 必须是二维数组，例如 [["列1","列2"],["值1","值2"]]`)
    }
    return row.map(cellToString)
  })
}

function trimMatrix(matrix) {
  let width = 0
  for (const row of matrix) width = Math.max(width, row.length)
  if (width === 0) return []
  const padded = matrix.map((row) => {
    const copy = row.slice()
    while (copy.length < width) copy.push('')
    return copy
  })
  let lastRow = padded.length - 1
  while (lastRow >= 0 && padded[lastRow].every(cell => cell.trim() === '')) lastRow--
  const rows = padded.slice(0, lastRow + 1)
  if (rows.length === 0) return []
  let lastColumn = width - 1
  while (lastColumn >= 0 && rows.every(row => (row[lastColumn] ?? '').trim() === '')) lastColumn--
  return rows.map(row => row.slice(0, lastColumn + 1))
}

function countDelimiter(line, delimiter) {
  let count = 0
  let quoted = false
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (char === '"') quoted = !quoted
    else if (char === delimiter && !quoted) count++
  }
  return count
}

function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== '').slice(0, 10)
  if (lines.length === 0) return ','
  let best = ','
  let bestScore = 0
  for (const candidate of ['\t', ',', ';', '|']) {
    const counts = lines.map(line => countDelimiter(line, candidate))
    const minimum = Math.min(...counts)
    if (minimum > bestScore) {
      bestScore = minimum
      best = candidate
    }
  }
  if (bestScore > 0) return best
  let bestTotal = -1
  for (const candidate of ['\t', ',', ';', '|']) {
    const total = lines.reduce((sum, line) => sum + countDelimiter(line, candidate), 0)
    if (total > bestTotal) {
      bestTotal = total
      best = candidate
    }
  }
  return best
}

function parseDelimited(text, delimiter) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index++
        }
        else {
          quoted = false
        }
      }
      else {
        field += char
      }
      continue
    }
    if (char === '"' && field === '') {
      quoted = true
      continue
    }
    if (char === delimiter) {
      row.push(field)
      field = ''
      continue
    }
    if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      continue
    }
    if (char === '\r') continue
    field += char
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.map(cells => cells.map(cell => cell.trim()))
}

function cleanMarkdownCell(cell) {
  return cell
    .trim()
    .replace(/`/g, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/^\*(.*?)\*$/, '$1')
}

function parseMarkdownRow(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells = []
  let current = ''
  for (let index = 0; index < trimmed.length; index++) {
    const char = trimmed[index]
    if (char === '\\' && trimmed[index + 1] === '|') {
      current += '|'
      index++
      continue
    }
    if (char === '|') {
      cells.push(current)
      current = ''
      continue
    }
    current += char
  }
  cells.push(current)
  return cells.map(cleanMarkdownCell)
}

function looksLikeMarkdown(text) {
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== '').slice(0, 6)
  return lines.some(line => /^\s*\|.*\|\s*$/.test(line))
}

function parseMarkdownTable(text) {
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('|')) continue
    const trimmed = line.trim()
    if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-')) continue
    const cells = parseMarkdownRow(line)
    if (cells.length === 1 && cells[0] === '') continue
    rows.push(cells)
  }
  return rows
}

function decodeText(buffer, encoding) {
  if (typeof encoding === 'string' && encoding.trim() !== '') {
    try {
      return new TextDecoder(encoding.trim()).decode(buffer)
    }
    catch {
      // fall through to detection
    }
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    try { return new TextDecoder('utf-16le').decode(buffer) } catch { /* fall through */ }
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    try { return new TextDecoder('utf-16be').decode(buffer) } catch { /* fall through */ }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  }
  catch {
    // not valid UTF-8; Chinese spreadsheets are often GB18030
  }
  try {
    return new TextDecoder('gb18030').decode(buffer)
  }
  catch {
    return new TextDecoder('latin1').decode(buffer)
  }
}

function parseTextTable(content) {
  if (looksLikeMarkdown(content)) return parseMarkdownTable(content)
  return parseDelimited(content, detectDelimiter(content))
}

async function readTableFile(filePath, options) {
  let info
  try {
    info = await stat(filePath)
  }
  catch {
    throw new Error(`找不到表格文件：${filePath}`)
  }
  if (!info.isFile()) throw new Error(`不是文件：${filePath}`)
  if (info.size > 40 * 1024 * 1024) throw new Error('表格文件超过 40 MB，请先缩小范围')
  const extension = path.extname(filePath).toLowerCase()
  const buffer = await readFile(filePath)
  if (extension === '.xlsx' || extension === '.xlsm') {
    return normalizeRows(readWorkbook(buffer, { sheet: options.sheet }).rows)
  }
  if (extension === '.xls') {
    throw new Error('.xls 旧格式不受支持：请在 Excel/WPS 中另存为 .xlsx 或 .csv 后再打印')
  }
  const content = decodeText(buffer, options.encoding)
  if (extension === '.md' || extension === '.markdown') return normalizeRows(parseMarkdownTable(content))
  if (extension === '.csv') return normalizeRows(parseDelimited(content, detectDelimiter(content)))
  if (extension === '.tsv') return normalizeRows(parseDelimited(content, '\t'))
  return normalizeRows(parseTextTable(content))
}

/**
 * Normalize any supported table source into a header row plus body rows.
 * @param {object} options table source and layout options
 * @returns {Promise<{ header: string[] | null, rows: string[][], source: string }>}
 */
export async function loadTable(options) {
  let matrix
  let source
  if (Array.isArray(options.rows)) {
    matrix = normalizeRows(options.rows)
    source = 'rows'
  }
  else if (typeof options.text === 'string' && options.text.trim() !== '') {
    matrix = normalizeRows(parseTextTable(options.text))
    source = 'text'
  }
  else if (typeof options.file === 'string' && options.file.trim() !== '') {
    const resolved = path.isAbsolute(options.file) ? options.file : path.resolve(options.baseDir ?? process.cwd(), options.file)
    matrix = await readTableFile(resolved, options)
    source = resolved
  }
  else {
    throw new Error('缺少表格数据：请提供 rows、text 或 file 之一')
  }

  const trimmed = trimMatrix(matrix)
  if (trimmed.length === 0) throw new Error('表格内容为空')
  const dataWidth = trimmed.reduce((max, row) => Math.max(max, row.length), 0)
  const declaredColumns = Array.isArray(options.columns) ? options.columns.map(cellToString) : []
  let width = Math.max(dataWidth, declaredColumns.length)
  if (width > MAX_COLUMNS) throw new Error(`列数过多（${width} 列），单次最多读取 ${MAX_COLUMNS} 列`)

  let header = null
  if (declaredColumns.length > 0) {
    header = declaredColumns.slice()
    while (header.length < width) header.push('')
  }
  let rows = trimmed
  if (header === null && options.headerFromData !== false) {
    header = rows[0].slice()
    rows = rows.slice(1)
  }
  if (rows.length === 0) throw new Error('表格只有表头，没有数据行')
  if (rows.length > MAX_DATA_ROWS) {
    throw new Error(`数据行过多（${rows.length} 行），单次最多读取 ${MAX_DATA_ROWS} 行；请先筛选或拆分表格`)
  }
  return { header, rows, source }
}

export { MAX_COLUMNS, MAX_DATA_ROWS }
