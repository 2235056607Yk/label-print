/**
 * Reads the first (or a named) worksheet of an .xlsx/.xlsm workbook into a
 * plain string matrix. The reader is dependency-free: it unzips the package in
 * memory and walks the machine-generated OOXML with regular expressions.
 */

import { decodeXmlText, openZip } from './zip.js'

const BUILTIN_DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])
const BUILTIN_PERCENT_FORMAT_IDS = new Set([9, 10])

function attrValue(source, name) {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(source)
  return match === null ? undefined : match[1]
}

function collectTextRuns(xml) {
  const parts = []
  const regex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
  let match
  while ((match = regex.exec(xml)) !== null) parts.push(decodeXmlText(match[1]))
  return parts.join('')
}

function readSharedStrings(zip) {
  const xml = zip.text('xl/sharedStrings.xml')
  if (xml === null) return []
  const strings = []
  const regex = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g
  let match
  while ((match = regex.exec(xml)) !== null) strings.push(collectTextRuns(match[1]))
  return strings
}

function isDateFormatCode(code) {
  if (typeof code !== 'string') return false
  const stripped = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '')
  return /[ymdhs]/i.test(stripped)
}

function readStyleFormats(zip) {
  const dateStyles = new Set()
  const percentStyles = new Set()
  const xml = zip.text('xl/styles.xml')
  if (xml === null) return { dateStyles, percentStyles }
  const customFormats = new Map()
  const numFmtRegex = /<numFmt\b([^>]*?)\/?>/g
  let match
  while ((match = numFmtRegex.exec(xml)) !== null) {
    const id = Number(attrValue(match[1], 'numFmtId'))
    const code = attrValue(match[1], 'formatCode')
    if (Number.isInteger(id) && typeof code === 'string') {
      customFormats.set(id, decodeXmlText(code))
    }
  }
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)
  if (cellXfs === null) return { dateStyles, percentStyles }
  const xfRegex = /<xf\b([^>]*?)\/?>/g
  let index = 0
  while ((match = xfRegex.exec(cellXfs[1])) !== null) {
    const id = Number(attrValue(match[1], 'numFmtId') ?? '0')
    const custom = customFormats.get(id)
    if (BUILTIN_DATE_FORMAT_IDS.has(id) || isDateFormatCode(custom)) dateStyles.add(index)
    if (BUILTIN_PERCENT_FORMAT_IDS.has(id) || (typeof custom === 'string' && custom.includes('%'))) percentStyles.add(index)
    index++
  }
  return { dateStyles, percentStyles }
}

function normalizeTarget(target) {
  if (target.startsWith('/')) return target.slice(1)
  if (target.startsWith('xl/')) return target
  return `xl/${target.replace(/^\.\//, '')}`
}

function readSheets(zip) {
  const targets = new Map()
  const rels = zip.text('xl/_rels/workbook.xml.rels')
  if (rels !== null) {
    const regex = /<Relationship\b([^>]*?)\/?>/g
    let match
    while ((match = regex.exec(rels)) !== null) {
      const id = attrValue(match[1], 'Id')
      const target = attrValue(match[1], 'Target')
      if (id !== undefined && target !== undefined) targets.set(id, normalizeTarget(target))
    }
  }
  const sheets = []
  const workbook = zip.text('xl/workbook.xml')
  if (workbook !== null) {
    const regex = /<sheet\b([^>]*?)\/?>/g
    let match
    while ((match = regex.exec(workbook)) !== null) {
      const name = decodeXmlText(attrValue(match[1], 'name') ?? `Sheet${sheets.length + 1}`)
      const relId = attrValue(match[1], 'r:id')
      const target = relId === undefined ? undefined : targets.get(relId)
      sheets.push({ name, path: target ?? `xl/worksheets/sheet${sheets.length + 1}.xml` })
    }
  }
  if (sheets.length === 0) {
    for (let index = 1; index <= 64; index++) {
      const candidate = `xl/worksheets/sheet${index}.xml`
      if (zip.has(candidate)) sheets.push({ name: `Sheet${index}`, path: candidate })
    }
  }
  return sheets
}

function columnIndexFromLetters(letters) {
  let index = 0
  for (const char of letters) index = index * 26 + (char.charCodeAt(0) - 64)
  return index - 1
}

function formatExcelDate(serial) {
  if (!Number.isFinite(serial) || serial <= 0 || serial > 2958465) return ''
  const whole = Math.floor(serial)
  const fraction = serial - whole
  const date = new Date(Date.UTC(1899, 11, 30) + whole * 86400000)
  const time = date.getTime()
  if (!Number.isFinite(time)) return ''
  const year = date.getUTCFullYear()
  if (year < 1900 || year > 9999) return ''
  const pad = value => String(value).padStart(2, '0')
  const base = `${year}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
  if (fraction <= 0.0001) return base
  const totalMinutes = Math.round(fraction * 1440)
  return `${base} ${pad(Math.floor(totalMinutes / 60) % 24)}:${pad(totalMinutes % 60)}`
}

function formatPercent(numeric) {
  const scaled = Math.round(numeric * 10000) / 100
  return `${String(scaled)}%`
}

function readCellValue(attributes, content, sharedStrings, formats) {
  const type = attrValue(attributes, 't')
  const styleIndex = Number(attrValue(attributes, 's') ?? '-1')
  if (type === 'inlineStr') {
    const inline = /<is(?:\s[^>]*)?>([\s\S]*?)<\/is>/.exec(content)
    return inline === null ? '' : collectTextRuns(inline[1])
  }
  const valueMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(content)
  if (valueMatch === null) return ''
  const raw = decodeXmlText(valueMatch[1])
  if (type === 's') {
    const index = Number(raw)
    return Number.isInteger(index) && sharedStrings[index] !== undefined ? sharedStrings[index] : ''
  }
  if (type === 'str') return raw
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE'
  if (type === 'e') return raw
  if (type === 'd') return raw.replace('T', ' ').slice(0, 16)
  const numeric = Number(raw)
  if (!Number.isFinite(numeric)) return raw
  if (formats.dateStyles.has(styleIndex)) {
    const formatted = formatExcelDate(numeric)
    if (formatted !== '') return formatted
  }
  if (formats.percentStyles.has(styleIndex)) return formatPercent(numeric)
  return String(numeric)
}

function parseSheetRows(xml, sharedStrings, formats) {
  const rows = []
  const rowRegex = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g
  let rowMatch
  while ((rowMatch = rowRegex.exec(xml)) !== null) {
    const inner = rowMatch[2] ?? ''
    const cells = []
    let fallbackColumn = 0
    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cellMatch
    while ((cellMatch = cellRegex.exec(inner)) !== null) {
      const attributes = cellMatch[1] ?? ''
      const content = cellMatch[2] ?? ''
      const reference = attrValue(attributes, 'r')
      let column = fallbackColumn
      if (reference !== undefined) {
        const letters = /^([A-Z]+)/.exec(reference)
        if (letters !== null) column = columnIndexFromLetters(letters[1])
      }
      fallbackColumn = column + 1
      const value = readCellValue(attributes, content, sharedStrings, formats)
      while (cells.length < column) cells.push('')
      cells[column] = value
    }
    rows.push(cells)
  }
  return rows
}

/**
 * Read one worksheet.
 * @param {Buffer} buffer workbook bytes
 * @param {{ sheet?: string | number }} [options] worksheet name or 1-based index
 * @returns {{ name: string, sheetNames: string[], rows: string[][] }}
 */
export function readWorkbook(buffer, options = {}) {
  const zip = openZip(buffer)
  const sharedStrings = readSharedStrings(zip)
  const formats = readStyleFormats(zip)
  const sheets = readSheets(zip)
  if (sheets.length === 0) throw new Error('工作簿里没有工作表')
  const requested = options.sheet === undefined || options.sheet === null ? '' : String(options.sheet).trim()
  let selected
  if (requested === '') {
    selected = sheets[0]
  }
  else if (/^\d+$/.test(requested)) {
    const index = Number(requested) - 1
    if (index < 0 || index >= sheets.length) {
      throw new Error(`没有第 ${requested} 个工作表（共 ${sheets.length} 个）`)
    }
    selected = sheets[index]
  }
  else {
    const exact = sheets.find(item => item.name === requested)
    const loose = exact ?? sheets.find(item => item.name.toLowerCase().includes(requested.toLowerCase()))
    if (loose === undefined) {
      throw new Error(`找不到工作表「${requested}」；可用工作表：${sheets.map(item => item.name).join('、')}`)
    }
    selected = loose
  }
  const xml = zip.text(selected.path)
  if (xml === null) throw new Error(`工作表「${selected.name}」的数据缺失`)
  return {
    name: selected.name,
    sheetNames: sheets.map(item => item.name),
    rows: parseSheetRows(xml, sharedStrings, formats),
  }
}
