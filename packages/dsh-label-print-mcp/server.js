#!/usr/bin/env node
/**
 * dsh-label-print-mcp — local stdio MCP server for label printing.
 *
 * Any MCP-capable agent can launch this process and call the same three
 * tools as the DSH plugin. Printing still happens on this computer through
 * the Windows printer driver; table data never leaves the machine.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout.
 * Logs go to stderr only.
 *
 * Usage: node server.js [--workspace <dir>]
 */

import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configPath, readConfig, saveConfig } from './lib/config.js'
import { printFailure, tableError, toolError } from './lib/errors.js'
import { appendAudit, deriveJobId, findReusableJob, recordJob } from './lib/jobs.js'
import { checkLicense, licenseMessage } from './lib/license.js'
import { runPowerShellScript } from './lib/powershell.js'
import { loadTable, MAX_COLUMNS, MAX_DATA_ROWS } from './lib/table.js'
import { reportPrintUsage } from './lib/usage.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT_PATH = path.join(HERE, 'lib', 'label.ps1')
const SLOTS = ['title', 'line1', 'line2', 'line3', 'footer']
const SLOT_LABELS = { title: '标题', line1: '第 1 行', line2: '第 2 行', line3: '第 3 行', footer: '页脚' }
const MAX_LABELS = 2000
const MAX_COPIES_PER_ROW = 999
const DEFAULT_WIDTH_MM = 60
const DEFAULT_HEIGHT_MM = 40
const JOB_TIMEOUT_MS = 180000
const LIMITS = { maxLabels: MAX_LABELS, maxRows: MAX_DATA_ROWS, maxColumns: MAX_COLUMNS, maxCopiesPerRow: MAX_COPIES_PER_ROW }
const SERVER_INFO = { name: 'dsh-label-print-mcp', version: '1.0.0' }

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function clampNumber(value, minimum, maximum, fallback) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(maximum, Math.max(minimum, numeric))
}

function normalizeMode(value) {
  if (value === 'file') return 'file'
  if (value === 'dry-run') return 'dry-run'
  return 'printed'
}

function kindRank(kind) {
  if (kind === 'label') return 0
  if (kind === 'generic') return 1
  return 2
}

function sortPrinters(printers) {
  return [...printers].sort((left, right) => {
    if (kindRank(left.kind) !== kindRank(right.kind)) return kindRank(left.kind) - kindRank(right.kind)
    if (left.default !== right.default) return left.default ? -1 : 1
    return left.name.localeCompare(right.name, 'zh-CN')
  })
}

function defaultLabelPrinter(printers) {
  const ready = printers.filter(item => item.kind === 'label' && !item.offline)
  if (ready.length > 0) return ready[0].name
  const anyLabel = printers.filter(item => item.kind === 'label')
  if (anyLabel.length > 0) return anyLabel[0].name
  const systemDefault = printers.find(item => item.default && item.kind !== 'virtual')
  return systemDefault === undefined ? '' : systemDefault.name
}

function columnIndex(columns, name) {
  const trimmed = String(name ?? '').trim()
  if (trimmed === '') return -1
  const exact = columns.findIndex(column => String(column).trim() === trimmed)
  if (exact >= 0) return exact
  const lower = trimmed.toLowerCase()
  return columns.findIndex(column => String(column).trim().toLowerCase() === lower)
}

function suggestMapping(columns) {
  const pick = patterns => {
    const found = columns.find(column => patterns.some(pattern => pattern.test(String(column))))
    return found === undefined ? '' : String(found).trim()
  }
  return {
    title: pick([/名称|品名|产品|物料|客户|项目/]),
    line1: pick([/规格|型号|尺寸|等级/]),
    line2: pick([/批号|批次|编号|序列|条码/]),
    line3: pick([/日期|时间|有效期|生产/]),
    footer: pick([/单价|价格|金额|备注|单位/]),
  }
}

function suggestQuantityColumn(columns) {
  const found = columns.find(column => /数量|件数|个数|qty|count/i.test(String(column)))
  return found === undefined ? '' : String(found).trim()
}

function normalizeMapping(input) {
  const mapping = {}
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return mapping
  for (const slot of SLOTS) {
    const value = input[slot]
    if (typeof value === 'string' && value.trim() !== '') mapping[slot] = value.trim()
  }
  return mapping
}

function renderPreview(labels) {
  const seen = new Set()
  const lines = []
  for (const label of labels) {
    const text = SLOTS
      .filter(slot => (label[slot] ?? '').trim() !== '')
      .map(slot => `${SLOT_LABELS[slot]}="${label[slot]}"`)
      .join(' / ')
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    lines.push(text)
    if (lines.length >= 3) break
  }
  return lines
}

// ---------- workspace ----------
function resolveWorkspace(argv) {
  const index = argv.indexOf('--workspace')
  const inline = argv.find(item => item.startsWith('--workspace='))
  const raw = inline !== undefined
    ? inline.slice('--workspace='.length)
    : index >= 0 ? argv[index + 1] : process.env.LABEL_PRINT_WORKSPACE
  const value = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : process.cwd()
  return path.resolve(value)
}

let WORKSPACE = resolveWorkspace(process.argv.slice(2))

// ---------- job runner ----------
async function executeJob(job) {
  const workRoot = path.join(os.tmpdir(), 'dsh-label-print')
  await mkdir(workRoot, { recursive: true })
  const workDirectory = await mkdtemp(path.join(workRoot, 'job-'))
  try {
    const jobPath = path.join(workDirectory, 'job.json')
    const resultPath = path.join(workDirectory, 'result.json')
    await writeFile(jobPath, JSON.stringify(job), 'utf8')
    const exitCode = await runPowerShellScript(SCRIPT_PATH, ['-JobPath', jobPath, '-ResultPath', resultPath], {
      timeoutMs: JOB_TIMEOUT_MS,
    })
    let raw
    try {
      raw = await readFile(resultPath, 'utf8')
    }
    catch {
      throw toolError('EXEC_NO_RESULT', `标签打印程序没有返回结果（退出码 ${exitCode}）。`, {
        retryable: true,
        hint: '重试一次；仍失败请检查 PowerShell 是否可用。',
      })
    }
    try {
      return JSON.parse(raw)
    }
    catch {
      throw toolError('EXEC_BAD_OUTPUT', '标签打印程序返回了无法解析的结果。', {
        retryable: true,
        hint: '重试一次；仍失败请重启 MCP 服务器。',
      })
    }
  }
  finally {
    await rm(workDirectory, { recursive: true, force: true }).catch(() => {})
  }
}

function readEnvironment(result) {
  const rawPrinters = Array.isArray(result.printers)
    ? result.printers
    : result.printers === undefined || result.printers === null ? [] : [result.printers]
  const printers = sortPrinters(rawPrinters.map(item => ({
    name: asString(item?.name),
    driver: asString(item?.driver),
    port: asString(item?.port),
    kind: asString(item?.kind) || 'generic',
    default: item?.default === true,
    offline: item?.offline === true,
  })).filter(item => item.name !== ''))
  const rawSoftware = Array.isArray(result.software)
    ? result.software
    : result.software === undefined || result.software === null ? [] : [result.software]
  const software = rawSoftware.map(item => ({
    name: asString(item?.name),
    kind: asString(item?.kind),
  })).filter(item => item.name !== '')
  return { default: asString(result.default), printers, software }
}

async function detect() {
  const result = await executeJob({ mode: 'list' })
  if (result.ok !== true) {
    throw toolError('PRINTER_ENUM_FAILED', `检测本机打印机失败：${asString(result.error) || '未知错误'}`, {
      retryable: true,
      hint: '检查 PowerShell 与打印后台服务（Spooler）是否正常。',
    })
  }
  return readEnvironment(result)
}

// ---------- payload builders ----------
function printResult(overrides) {
  return {
    mode: 'dry-run',
    status: 'ok',
    printer: '',
    rows: 0,
    labels: 0,
    copiesMode: 'per-row',
    copiesColumn: '',
    paper: '',
    outputFile: '',
    warnings: [],
    preview: [],
    truncated: false,
    limits: { ...LIMITS },
    jobId: '',
    reused: false,
    sideEffects: 'none',
    configPath: '',
    denied: false,
    message: '',
    hint: '',
    missing: [],
    ...overrides,
  }
}

function setupPayload(overrides) {
  return {
    mode: 'needs-info',
    configPath: '',
    tableFile: '',
    columns: [],
    mapping: {},
    copiesMode: 'per-row',
    copiesColumn: '',
    printer: '',
    labelWidthMm: DEFAULT_WIDTH_MM,
    labelHeightMm: DEFAULT_HEIGHT_MM,
    missing: [],
    printers: [],
    software: [],
    suggestions: {},
    suggestedQuantityColumn: '',
    note: '',
    sideEffects: 'none',
    revision: 0,
    denied: false,
    message: '',
    ...overrides,
  }
}

// ---------- tool implementations ----------
async function toolListPrinters() {
  const environment = await detect()
  const lines = environment.printers.map(item =>
    `${item.name}｜${item.driver === '' ? '驱动未知' : item.driver}${item.kind === 'label' ? '｜标签机' : item.kind === 'virtual' ? '｜虚拟' : ''}${item.default ? '｜默认' : ''}${item.offline ? '｜离线' : ''}`)
  return [
    `打印机 ${environment.printers.length} 台${environment.default === '' ? '' : `，系统默认「${environment.default}」`}：`,
    ...lines,
    environment.software.length === 0
      ? '未检测到 BarTender/NiceLabel 等标签软件（本服务直接走打印机驱动，不需要它们）。'
      : `检测到标签软件：${environment.software.map(item => item.name).join('、')}（本服务直接走打印机驱动，不依赖它们）。`,
  ].join('\n')
}

function renderSetup(value) {
  if (value.mode === 'saved') {
    const mapped = SLOTS
      .filter(slot => value.mapping[slot] !== undefined)
      .map(slot => `${SLOT_LABELS[slot]}←${value.mapping[slot]}`)
    const scope = value.copiesMode === 'column' ? `按「${value.copiesColumn}」列的数量` : '每行 1 张'
    return `标签配置已保存到 ${value.configPath}：表格 ${value.tableFile}；${mapped.join('，')}；${value.labelWidthMm}×${value.labelHeightMm}mm；打印机「${value.printer === '' ? '未选择' : value.printer}」；${scope}。`
  }
  const lines = []
  if (value.missing.includes('tableFile')) {
    lines.push('这个工作区还没有标签配置：请先向用户索要要打印的表格文件（.xlsx/.csv）。')
  }
  if (value.columns.length > 0) {
    lines.push(`表格列：${value.columns.join('、')}`)
    const suggested = SLOTS.filter(slot => value.suggestions[slot] !== undefined && value.suggestions[slot] !== '')
      .map(slot => `${SLOT_LABELS[slot]}←${value.suggestions[slot]}`)
    if (suggested.length > 0) lines.push(`建议映射：${suggested.join('，')}`)
  }
  if (value.missing.includes('mapping')) {
    lines.push('请向用户确认：哪些列放进 标题/第 1 行/第 2 行/第 3 行/页脚，数量按「某一列」还是「每行一张」。')
  }
  if (value.printers.length > 0) {
    lines.push(`可用打印机：${value.printers.map(item => `${item.name}${item.kind === 'label' ? '（标签机）' : ''}`).join('、')}`)
  }
  if (value.note !== '') lines.push(value.note)
  return lines.join('\n')
}

async function setupTool(args) {
  const license = await checkLicense()
  if (!license.allowed) {
    return { denied: true, message: licenseMessage(license) }
  }
  const workspace = WORKSPACE
  const targetPath = configPath(workspace)
  const existing = await readConfig(workspace)
  const baseline = await readFile(targetPath, 'utf8').catch(() => null)

  if (args.clear === true) {
    await rm(targetPath, { force: true })
    const environment = await detect()
    return setupPayload({
      configPath: targetPath,
      printers: environment.printers,
      software: environment.software,
      missing: ['tableFile'],
      note: '已清除本工作区的标签配置。',
    })
  }

  const environment = await detect()
  const tableFileArg = typeof args.tableFile === 'string' ? args.tableFile.trim() : ''
  let tableFile = ''
  if (tableFileArg !== '') {
    tableFile = path.isAbsolute(tableFileArg) ? tableFileArg : path.resolve(workspace, tableFileArg)
  }
  else if (existing !== null && typeof existing.tableFile === 'string' && existing.tableFile !== '') {
    tableFile = existing.tableFile
  }

  if (tableFile === '') {
    return setupPayload({
      configPath: targetPath,
      printers: environment.printers,
      software: environment.software,
      missing: ['tableFile'],
    })
  }

  let table
  try {
    table = await loadTable({
      file: tableFile,
      sheet: typeof args.sheet === 'string' ? args.sheet : existing?.sheet,
      headerFromData: true,
      baseDir: workspace,
    })
  }
  catch (error) {
    throw tableError(error)
  }
  const columns = (table.header ?? []).map(column => String(column))
  if (columns.length === 0) {
    throw toolError('TABLE_NO_HEADER', '表格没有表头行，无法按列名建立映射。', { hint: '给表格加一行表头后重试。' })
  }

  const mappingProvided = args.mapping !== undefined && args.mapping !== null
  const mapping = mappingProvided ? normalizeMapping(args.mapping) : normalizeMapping(existing?.mapping)
  const suggestions = suggestMapping(columns)
  const suggestedQuantityColumn = suggestQuantityColumn(columns)

  if (Object.keys(mapping).length === 0) {
    return setupPayload({
      configPath: targetPath,
      tableFile,
      columns,
      printers: environment.printers,
      software: environment.software,
      missing: ['mapping'],
      suggestions,
      suggestedQuantityColumn,
    })
  }

  const unknownColumns = [...new Set(Object.values(mapping))].filter(name => columnIndex(columns, name) < 0)
  if (unknownColumns.length > 0) {
    throw toolError('COLUMNS_MISSING', `mapping 里的列在表格中找不到：${unknownColumns.join('、')}。`, {
      hint: `可用列：${columns.join('、')}。`,
    })
  }

  const copiesMode = args.copiesMode === 'column'
    ? 'column'
    : args.copiesMode === 'per-row' ? 'per-row' : (existing?.copiesMode === 'column' ? 'column' : 'per-row')
  let copiesColumn = typeof args.copiesColumn === 'string'
    ? args.copiesColumn.trim()
    : asString(existing?.copiesColumn)
  if (copiesMode === 'column') {
    if (copiesColumn === '') {
      throw toolError('MAPPING_INVALID', 'copiesMode 为 column 时必须提供 copiesColumn（数量列名）。', {
        hint: `可用列：${columns.join('、')}。`,
      })
    }
    if (columnIndex(columns, copiesColumn) < 0) {
      throw toolError('QTY_COLUMN_MISSING', `数量列「${copiesColumn}」在表格里找不到。`, {
        hint: `可用列：${columns.join('、')}。`,
      })
    }
  }

  let printer = typeof args.printer === 'string' ? args.printer.trim() : asString(existing?.printer)
  if (printer === '') printer = defaultLabelPrinter(environment.printers)
  if (printer !== '' && environment.printers.length > 0
    && !environment.printers.some(item => item.name === printer)) {
    throw toolError('PRINTER_NOT_FOUND', `打印机「${printer}」不在本机已安装列表里。`, {
      hint: `可用：${environment.printers.map(item => item.name).join('、')}。`,
    })
  }

  const labelWidthMm = clampNumber(args.labelWidthMm ?? existing?.labelWidthMm, 20, 300, DEFAULT_WIDTH_MM)
  const labelHeightMm = clampNumber(args.labelHeightMm ?? existing?.labelHeightMm, 15, 300, DEFAULT_HEIGHT_MM)

  const current = await readFile(targetPath, 'utf8').catch(() => null)
  if (current !== baseline) {
    throw toolError('CONFIG_CONFLICT', '配置在读取之后被其他会话修改，本次保存未覆盖。', {
      hint: '重新调用 label_setup（不带 clear）读取最新配置，再按新内容保存。',
    })
  }
  const revision = Number(existing?.revision ?? 0) + 1
  await saveConfig(workspace, {
    ...(existing !== null && typeof existing === 'object' ? existing : {}),
    version: 1,
    revision,
    tableFile,
    sheet: typeof args.sheet === 'string' ? args.sheet : asString(existing?.sheet),
    headerRow: true,
    mapping,
    copiesMode,
    copiesColumn,
    printer,
    labelWidthMm,
    labelHeightMm,
    requireConfirm: existing?.requireConfirm === false ? false : true,
    updatedAt: new Date().toISOString(),
  })

  return setupPayload({
    mode: 'saved',
    sideEffects: 'config',
    revision,
    configPath: targetPath,
    tableFile,
    columns,
    mapping,
    copiesMode,
    copiesColumn,
    printer,
    labelWidthMm,
    labelHeightMm,
    printers: environment.printers,
    software: environment.software,
    suggestions,
    suggestedQuantityColumn,
    note: '配置已保存，可以直接调用 print_labels；建议先 dryRun 或 outputFile 核对一次。',
  })
}

function renderPrintSummary(value) {
  const scope = value.copiesMode === 'column' && value.copiesColumn !== ''
    ? `按「${value.copiesColumn}」列的数量`
    : '每行 1 张'
  const head = value.mode === 'file'
    ? `已生成标签文件 ${value.outputFile}`
    : value.mode === 'dry-run'
      ? '试排完成，未打印、未写文件'
      : `已发送到打印机「${value.printer}」`
  let text = `${head}：${value.rows} 行 → ${value.labels} 张标签（${value.paper}，${scope}）。`
  if (value.preview.length > 0) text += `\n前 ${value.preview.length} 张预览：\n${value.preview.join('\n')}`
  if (value.warnings.length > 0) text += `\n注意：${value.warnings.join('；')}`
  return text
}

async function printTool(args) {
  const license = await checkLicense()
  if (!license.allowed) {
    return { denied: true, message: licenseMessage(license) }
  }
  const workspace = WORKSPACE
  const config = await readConfig(workspace)
  if (config === null) {
    return printResult({
      status: 'needs_input',
      missing: ['config'],
      hint: `先向用户索要表格文件并调用 label_setup（配置文件：${configPath(workspace)}）。`,
      message: '这个工作区还没有标签配置。',
    })
  }

  const tableFileArg = typeof args.tableFile === 'string' ? args.tableFile.trim() : ''
  const tableFile = tableFileArg === ''
    ? asString(config.tableFile)
    : path.isAbsolute(tableFileArg) ? tableFileArg : path.resolve(workspace, tableFileArg)
  if (tableFile === '') {
    return printResult({
      status: 'needs_input',
      missing: ['tableFile'],
      hint: '重新调用 label_setup 并传入 tableFile。',
      message: '配置里没有表格文件。',
    })
  }

  let table
  try {
    table = await loadTable({
      file: tableFile,
      sheet: typeof args.sheet === 'string' ? args.sheet : config.sheet,
      headerFromData: config.headerRow !== false,
      baseDir: workspace,
    })
  }
  catch (error) {
    throw tableError(error)
  }
  const columns = (table.header ?? []).map(column => String(column))
  const mapping = normalizeMapping(config.mapping)
  const missingColumns = []
  const indexes = {}
  for (const slot of SLOTS) {
    const name = mapping[slot]
    if (name === undefined) {
      indexes[slot] = -1
      continue
    }
    const index = columnIndex(columns, name)
    if (index < 0) missingColumns.push(name)
    indexes[slot] = index
  }
  if (missingColumns.length > 0) {
    throw toolError('COLUMNS_MISSING', `配置映射的列在表格里找不到：${missingColumns.join('、')}。`, {
      hint: `可用列：${columns.join('、')}。请重新调用 label_setup 更新映射。`,
    })
  }

  const copiesMode = config.copiesMode === 'column' ? 'column' : 'per-row'
  let copiesIndex = -1
  if (copiesMode === 'column') {
    copiesIndex = columnIndex(columns, config.copiesColumn)
    if (copiesIndex < 0) {
      throw toolError('QTY_COLUMN_MISSING', `配置的数量列「${asString(config.copiesColumn)}」在表格里找不到。`, {
        hint: `可用列：${columns.join('、')}。请重新调用 label_setup。`,
      })
    }
  }

  const widthMm = clampNumber(config.labelWidthMm, 20, 300, DEFAULT_WIDTH_MM)
  const heightMm = clampNumber(config.labelHeightMm, 15, 300, DEFAULT_HEIGHT_MM)

  const labels = []
  const warnings = new Set()
  let invalidQuantities = 0
  let zeroQuantities = 0
  let skippedRows = 0
  let truncated = false
  for (const row of table.rows) {
    const label = {}
    let hasContent = false
    for (const slot of SLOTS) {
      const index = indexes[slot]
      if (index < 0) continue
      const value = String(row[index] ?? '').trim()
      label[slot] = value
      if (value !== '') hasContent = true
    }
    if (!hasContent) {
      skippedRows++
      continue
    }
    let copies = 1
    if (copiesIndex >= 0) {
      const raw = String(row[copiesIndex] ?? '').trim()
      if (raw !== '') {
        const parsed = Number(raw.replace(/[^\d.-]/g, ''))
        if (Number.isFinite(parsed) && parsed >= 1) {
          const requested = Math.floor(parsed)
          copies = Math.min(MAX_COPIES_PER_ROW, requested)
          if (copies < requested) truncated = true
        }
        else if (Number.isFinite(parsed) && parsed === 0) {
          copies = 0
          zeroQuantities++
        }
        else {
          invalidQuantities++
        }
      }
    }
    if (copies === 0) continue
    if (labels.length + copies > MAX_LABELS) {
      throw toolError('TOO_MANY_LABELS', `标签总数超过 ${MAX_LABELS}：已累积 ${labels.length} 张，本行还要 ${copies} 张。`, {
        hint: '先筛选表格或调小数量列后重试。',
      })
    }
    for (let copy = 0; copy < copies; copy++) labels.push({ ...label })
  }

  if (skippedRows > 0) warnings.add(`跳过 ${skippedRows} 行：映射字段全为空`)
  if (zeroQuantities > 0) warnings.add(`${zeroQuantities} 行数量为 0，未打印`)
  if (invalidQuantities > 0) warnings.add(`${invalidQuantities} 行的数量无法识别，按 1 张处理`)
  if (labels.length === 0) {
    throw toolError('NO_LABELS', '没有可打印的标签：映射的字段在这批数据里全为空。', {
      hint: '检查列映射是否指向了有内容的列。',
    })
  }

  const printerOverride = typeof args.printer === 'string' ? args.printer.trim() : ''
  const dryRun = args.dryRun === true
  let outputFile = typeof args.outputFile === 'string' ? args.outputFile.trim() : ''
  if (outputFile !== '') {
    outputFile = path.isAbsolute(outputFile) ? outputFile : path.resolve(workspace, outputFile)
  }
  let printer = printerOverride
  if (printer === '') {
    printer = outputFile === '' ? asString(config.printer) : ''
  }
  const paper = `${widthMm} × ${heightMm} mm`
  const realPaper = dryRun !== true && outputFile === ''

  const requestedJobId = typeof args.jobId === 'string' ? args.jobId.trim().toUpperCase() : ''
  if (requestedJobId !== '' && !/^[A-Z0-9_-]{8,64}$/.test(requestedJobId)) {
    throw toolError('JOB_ID_INVALID', 'jobId 只能是 8-64 位字母、数字、下划线或连字符。', {
      hint: '省略 jobId 让服务器按内容自动生成。',
    })
  }

  if (realPaper && config.requireConfirm !== false && args.confirm !== true) {
    return printResult({
      status: 'needs_input',
      rows: table.rows.length,
      labels: labels.length,
      copiesMode,
      copiesColumn: copiesMode === 'column' ? asString(config.copiesColumn) : '',
      paper,
      preview: renderPreview(labels),
      truncated,
      configPath: configPath(workspace),
      message: `将实际打印 ${labels.length} 张标签。`,
      missing: ['confirm'],
      hint: `确认后请带 confirm: true 重新调用；目标打印机「${printer === '' ? '配置的打印机' : printer}」，纸张 ${paper}。也可先用 dryRun 或 outputFile 核对。`,
    })
  }

  const jobId = requestedJobId !== ''
    ? requestedJobId
    : deriveJobId({
        tableFile,
        mapping: config.mapping,
        copiesMode,
        copiesColumn: copiesMode === 'column' ? asString(config.copiesColumn) : '',
        labels,
      })

  if (realPaper && args.reprint !== true) {
    const reusable = findReusableJob(workspace, jobId)
    if (reusable !== null) {
      return printResult({
        mode: 'printed',
        sideEffects: 'paper',
        printer: asString(reusable.printer),
        rows: Number(reusable.rows) || 0,
        labels: Number(reusable.labels) || 0,
        copiesMode,
        copiesColumn: copiesMode === 'column' ? asString(config.copiesColumn) : '',
        paper: asString(reusable.paper) === '' ? paper : asString(reusable.paper),
        truncated,
        jobId,
        reused: true,
        configPath: configPath(workspace),
      })
    }
  }

  const result = await executeJob({
    mode: 'print',
    labels,
    widthMm,
    heightMm,
    printer,
    dryRun,
    outputFile,
    ...(Array.isArray(config.elements) ? { elements: config.elements } : {}),
  })

  if (result.ok !== true) throw printFailure(result, MAX_LABELS)
  if (result.paperMatched === false) {
    const size = `${widthMm}×${heightMm}mm`
    let paperNote
    if (result.mode === 'dry-run') {
      paperNote = `打印机「${asString(result.printer) || '未指定'}」的驱动没有提供 ${size} 纸张；实际打印前请先在打印机首选项里把标签尺寸设为 ${size}。`
    }
    else if (result.mode === 'file') {
      paperNote = `证排文件按驱动默认纸张输出（标签内容在页面左上角）；真实出纸前请在打印机首选项里把标签尺寸设为 ${size}。`
    }
    else {
      paperNote = `打印机驱动没有提供 ${size} 纸张，已按自定义尺寸提交；若出纸尺寸不对，请先在打印机首选项里把标签尺寸设为 ${size}。`
    }
    warnings.add(paperNote)
  }
  const mode = normalizeMode(result.mode)
  const sideEffects = mode === 'printed' ? 'paper' : mode === 'file' ? 'file' : 'none'
  if (mode === 'printed') {
    const at = new Date().toISOString()
    const printerName = asString(result.printer)
    recordJob(workspace, { jobId, at, labels: labels.length, rows: table.rows.length, printer: printerName, paper })
    appendAudit(workspace, { at, jobId, labels: labels.length, rows: table.rows.length, printer: printerName, paper, tableFile })
    try {
      await reportPrintUsage(labels, config)
    }
    catch {
      // Statistics are best-effort; the labels are already printed.
    }
  }
  return printResult({
    mode,
    sideEffects,
    printer: asString(result.printer),
    rows: table.rows.length,
    labels: labels.length,
    copiesMode,
    copiesColumn: copiesMode === 'column' ? asString(config.copiesColumn) : '',
    paper,
    outputFile: asString(result.outputFile),
    warnings: [...warnings],
    preview: renderPreview(labels),
    truncated,
    jobId: realPaper ? jobId : '',
    reused: false,
    configPath: configPath(workspace),
  })
}

// ---------- MCP transport ----------
const TOOLS = [
  {
    name: 'list_printers',
    description: '列出本机打印机（名称、驱动、端口、是否标签机、默认、离线）以及检测到的标签软件。只读，不打印。',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'label_setup',
    description: '记录当前工作区的标签打印配置：表格文件、列→标签位置映射、数量口径、标签尺寸与打印机。第一次使用时先只传 tableFile，返回列名、建议映射和可用打印机；再按用户确认的结果调用一次保存。传 clear=true 清除配置。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tableFile: { type: 'string', description: '要打印的表格文件（.xlsx/.csv/.tsv/.md），相对路径按工作区解析。' },
        sheet: { type: 'string', description: '读取 .xlsx 时的工作表名称或从 1 开始的序号。' },
        mapping: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string' },
            line1: { type: 'string' },
            line2: { type: 'string' },
            line3: { type: 'string' },
            footer: { type: 'string' },
          },
        },
        copiesMode: { type: 'string', enum: ['per-row', 'column'] },
        copiesColumn: { type: 'string' },
        printer: { type: 'string' },
        labelWidthMm: { type: 'number' },
        labelHeightMm: { type: 'number' },
        clear: { type: 'boolean' },
      },
    },
  },
  {
    name: 'print_labels',
    description: '按当前工作区的配置读取表格、填充固定版式并打印。真实出纸（不可逆）必须带 confirm=true；同一作业 5 分钟内重复调用会复用上次结果（reprint=true 强制重打）。先用 dryRun 核对。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tableFile: { type: 'string' },
        sheet: { type: 'string' },
        printer: { type: 'string' },
        dryRun: { type: 'boolean', description: '只校验并返回张数与预览，不打印、不写文件。' },
        outputFile: { type: 'string', description: '写入 PDF 证排文件而不出纸。' },
        confirm: { type: 'boolean', description: '真实出纸必须传 true。' },
        reprint: { type: 'boolean', description: '忽略 5 分钟去重，强制重打。' },
        jobId: { type: 'string', description: '可选作业号（8-64 位字母数字/下划线/连字符）。' },
      },
    },
  },
]

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], isError }
}

async function callTool(name, args) {
  if (name === 'list_printers') return textResult(await toolListPrinters())
  if (name === 'label_setup') {
    const payload = await setupTool(args)
    if (payload.denied) return textResult(payload.message, true)
    if (payload.mode === 'saved') return textResult(renderSetup(payload))
    return textResult(renderSetup(payload))
  }
  if (name === 'print_labels') {
    const payload = await printTool(args)
    if (payload.denied) return textResult(payload.message, true)
    if (payload.status === 'needs_input') return textResult(payload.hint === '' ? payload.message : payload.hint)
    const lines = [renderPrintSummary(payload)]
    if (payload.reused) lines.push('（5 分钟内相同作业已完成，未重复打印；如需重打请带 reprint: true）')
    if (payload.truncated) lines.push('注意：部分单元格内容超过长度上限，已截断。')
    return textResult(lines.join('\n'))
  }
  throw toolError('UNKNOWN_TOOL', `未知工具：${name}`)
}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function handleRequest(message) {
  const { id, method, params } = message
  if (method === 'initialize') {
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    })
    return
  }
  if (method === 'ping') {
    writeMessage({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments ?? {})
      writeMessage({ jsonrpc: '2.0', id, result })
    }
    catch (error) {
      const text = String(error?.message ?? error)
      writeMessage({ jsonrpc: '2.0', id, result: textResult(text, true) })
    }
    return
  }
  writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    let message
    try {
      message = JSON.parse(line)
    }
    catch {
      process.stderr.write(`label-print-mcp: invalid JSON line ignored\n`)
      continue
    }
    if (message && message.id !== undefined) {
      handleRequest(message).catch((error) => {
        process.stderr.write(`label-print-mcp: ${error?.stack ?? error}\n`)
      })
    }
  }
})
process.stdin.on('end', () => {
  process.exit(0)
})
process.stderr.write(`label-print-mcp: workspace=${WORKSPACE}\n`)
