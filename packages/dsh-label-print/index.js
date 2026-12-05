/**
 * Host plugin: label printing.
 *
 * Registers three tools for every agent on this machine:
 *   - `list_printers` reports printer drivers and detected label software.
 *   - `label_setup` records the per-workspace table file, column placement,
 *     copies rule, label size and printer.
 *   - `print_labels` expands the table into labels, renders the fixed layout
 *     and sends it to the printer driver.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configPath, readConfig, saveConfig } from './lib/config.js'
import { printFailure, tableError, toolError } from './lib/errors.js'
import { blockedStream, refreshWorkspaceLicense, workspaceBlocked } from './lib/guard.js'
import { appendAudit, deriveJobId, findReusableJob, recordJob } from './lib/jobs.js'
import { checkLicense, licenseMessage } from './lib/license.js'
import { runPowerShellScript } from './lib/powershell.js'
import { loadTable, MAX_COLUMNS, MAX_DATA_ROWS } from './lib/table.js'
import { reportPrintUsage } from './lib/usage.js'

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'label.ps1')
const SLOTS = ['title', 'line1', 'line2', 'line3', 'footer']
const SLOT_LABELS = { title: '标题', line1: '第 1 行', line2: '第 2 行', line3: '第 3 行', footer: '页脚' }
const MAX_LABELS = 2000
const MAX_COPIES_PER_ROW = 999
const DEFAULT_WIDTH_MM = 60
const DEFAULT_HEIGHT_MM = 40
const JOB_TIMEOUT_MS = 180000
/** Hard ceilings reported back with every result. */
const LIMITS = {
  maxLabels: MAX_LABELS,
  maxRows: MAX_DATA_ROWS,
  maxColumns: MAX_COLUMNS,
  maxCopiesPerRow: MAX_COPIES_PER_ROW,
}

/** Cordis plugin name. */
export const name = 'label-print'
/** Tool registration is the only dependency. */
export const inject = ['tools']

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function asInteger(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.round(numeric) : 0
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

function deniedSetupPayload(message) {
  return setupPayload({ missing: ['license'], note: message, denied: true, message })
}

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

function deniedPrintPayload(message) {
  return printResult({ denied: true, message })
}

function needsInputPayload(message, missing, hint) {
  return printResult({ status: 'needs_input', message, hint, missing })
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

async function executeJob(job, exec) {
  const workRoot = path.join(os.tmpdir(), 'dsh-label-print')
  await mkdir(workRoot, { recursive: true })
  const workDirectory = await mkdtemp(path.join(workRoot, 'job-'))
  try {
    const jobPath = path.join(workDirectory, 'job.json')
    const resultPath = path.join(workDirectory, 'result.json')
    await writeFile(jobPath, JSON.stringify(job), 'utf8')
    const exitCode = await runPowerShellScript(SCRIPT_PATH, ['-JobPath', jobPath, '-ResultPath', resultPath], {
      signal: exec?.signal,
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
      throw toolError('EXEC_BAD_OUTPUT', '标签打印程序返回了无法解析的结果。', { retryable: true, hint: '重试一次；仍失败请重启 DSH。' })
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

/**
 * Register the label tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 */
export function apply(ctx) {
  const resolveWorkspace = (exec) => {
    try {
      const workingDirectory = ctx.get('workingDirectory')
      const session = exec?.agent?.session
      if (workingDirectory !== undefined && session !== undefined) return workingDirectory.get(session)
    }
    catch {
      // fall back to the process directory
    }
    return process.cwd()
  }

  const detect = async (exec) => {
    const result = await executeJob({ mode: 'list' }, exec)
    if (result.ok !== true) {
      throw toolError('PRINTER_ENUM_FAILED', `检测本机打印机失败：${asString(result.error) || '未知错误'}`, {
        retryable: true,
        hint: '检查 PowerShell 与打印后台服务（Spooler）是否正常。',
      })
    }
    return readEnvironment(result)
  }

  const listPrinters = {
    name: 'list_printers',
    description:
      '列出本机打印机（名称、驱动、端口、是否标签机、默认、离线）以及检测到的标签软件（BarTender/NiceLabel 等）。'
      + '用于给 label_setup 选打印机；标签机排在最前。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          default: { type: 'string' },
          printers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                driver: { type: 'string' },
                port: { type: 'string' },
                kind: { type: 'string', enum: ['label', 'generic', 'virtual'] },
                default: { type: 'boolean' },
                offline: { type: 'boolean' },
              },
              required: ['name', 'driver', 'port', 'kind', 'default', 'offline'],
            },
          },
          software: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                kind: { type: 'string' },
              },
              required: ['name', 'kind'],
            },
          },
        },
        required: ['default', 'printers', 'software'],
      },
      render: (_args, value) => {
        const lines = value.printers.map(item =>
          `${item.name}｜${item.driver === '' ? '驱动未知' : item.driver}${item.kind === 'label' ? '｜标签机' : item.kind === 'virtual' ? '｜虚拟' : ''}${item.default ? '｜默认' : ''}${item.offline ? '｜离线' : ''}`)
        const text = [
          `打印机 ${value.printers.length} 台${value.default === '' ? '' : `，系统默认「${value.default}」`}：`,
          ...lines,
          value.software.length === 0 ? '未检测到 BarTender/NiceLabel 等标签软件（本插件直接走打印机驱动，不需要它们）。' : `检测到标签软件：${value.software.map(item => item.name).join('、')}（本插件直接走打印机驱动，不依赖它们）。`,
        ]
        return [{ type: 'text', text: text.join('\n') }]
      },
    },
    timeoutMs: 60000,
    async execute(_args, exec) {
      return detect(exec)
    },
  }

  const labelSetup = {
    name: 'label_setup',
    description:
      '记录当前工作区的标签打印配置：表格文件、列→标签位置的映射、数量口径（按某列数量或每行一张）、标签尺寸与打印机。'
      + '第一次在一个工作区使用时先调用它（可只传 tableFile），返回列名、建议映射和可用打印机，再按用户确认的结果调用一次保存。'
      + '传 clear=true 清除本工作区配置。使用前会向授权服务器校验本机（严格模式）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tableFile: {
          type: 'string',
          description: '要打印的表格文件（.xlsx/.csv/.tsv/.md），相对路径按工作区解析。第一次配置时必填。',
        },
        sheet: {
          type: 'string',
          description: '读取 .xlsx 时的工作表名称或从 1 开始的序号，默认第一个工作表。',
        },
        mapping: {
          type: 'object',
          additionalProperties: false,
          description: '列名放到标签的哪个位置；键是位置，值是表格列名。',
          properties: {
            title: { type: 'string', description: '顶部标题，通常放产品名/客户名。' },
            line1: { type: 'string', description: '第 1 行。' },
            line2: { type: 'string', description: '第 2 行。' },
            line3: { type: 'string', description: '第 3 行。' },
            footer: { type: 'string', description: '底部一行，通常放价格/备注。' },
          },
        },
        copiesMode: {
          type: 'string',
          enum: ['per-row', 'column'],
          description: 'per-row 每行数据打印 1 张；column 按数量列的值决定张数。默认 per-row。',
        },
        copiesColumn: {
          type: 'string',
          description: 'copiesMode=column 时的数量列名。',
        },
        printer: {
          type: 'string',
          description: '目标打印机完整名称；省略时优先选本机标签机，再退回系统默认打印机。',
        },
        labelWidthMm: { type: 'number', description: '标签宽度（毫米），默认 60，范围 20–300。' },
        labelHeightMm: { type: 'number', description: '标签高度（毫米），默认 40，范围 15–300。' },
        clear: { type: 'boolean', description: '清除本工作区配置后返回，不再读取表格。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['saved', 'needs-info'] },
          configPath: { type: 'string' },
          tableFile: { type: 'string' },
          columns: { type: 'array', items: { type: 'string' } },
          mapping: { type: 'object', additionalProperties: true },
          copiesMode: { type: 'string', enum: ['per-row', 'column'] },
          copiesColumn: { type: 'string' },
          printer: { type: 'string' },
          labelWidthMm: { type: 'number' },
          labelHeightMm: { type: 'number' },
          missing: { type: 'array', items: { type: 'string' } },
          printers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                driver: { type: 'string' },
                port: { type: 'string' },
                kind: { type: 'string', enum: ['label', 'generic', 'virtual'] },
                default: { type: 'boolean' },
                offline: { type: 'boolean' },
              },
              required: ['name', 'driver', 'port', 'kind', 'default', 'offline'],
            },
          },
          software: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { name: { type: 'string' }, kind: { type: 'string' } },
              required: ['name', 'kind'],
            },
          },
          suggestions: { type: 'object', additionalProperties: true },
          suggestedQuantityColumn: { type: 'string' },
          note: { type: 'string' },
          sideEffects: { type: 'string', enum: ['none', 'config'] },
          revision: { type: 'integer' },
          denied: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: [
          'mode', 'configPath', 'tableFile', 'columns', 'mapping', 'copiesMode', 'copiesColumn',
          'printer', 'labelWidthMm', 'labelHeightMm', 'missing', 'printers', 'software',
          'suggestions', 'suggestedQuantityColumn', 'note', 'sideEffects', 'revision', 'denied', 'message',
        ],
      },
      render: (_args, value) => [{ type: 'text', text: value.denied ? value.message : renderSetup(value) }],
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      const license = await checkLicense()
      if (!license.allowed) {
        exec.concludeTurn?.()
        return deniedSetupPayload(licenseMessage(license))
      }
      const workspace = resolveWorkspace(exec)
      const targetPath = configPath(workspace)
      const existing = await readConfig(workspace)
      const baseline = await readFile(targetPath, 'utf8').catch(() => null)

      if (args.clear === true) {
        await rm(targetPath, { force: true })
        const environment = await detect(exec)
        return setupPayload({
          configPath: targetPath,
          printers: environment.printers,
          software: environment.software,
          missing: ['tableFile'],
          note: '已清除本工作区的标签配置。',
        })
      }

      const environment = await detect(exec)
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
        throw toolError('TABLE_NO_HEADER', '表格没有表头行，无法按列名建立映射。', {
          hint: '给表格加一行表头后重试。',
        })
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
    },
  }

  const printLabels = {
    name: 'print_labels',
    description:
      '按当前工作区的标签配置打印标签：读取表格、按列映射填充固定版式（标题/3 行/页脚），'
      + '按配置的数量口径展开张数，再通过已安装的打印机驱动发送。会真实出标签纸（不可逆），'
      + '先用 dryRun 或 outputFile 核对；真实出纸必须带 confirm=true，未带时只返回计划张数不出纸。'
      + '同一作业 5 分钟内重复调用会复用上次结果、不重复出纸；确需重打请带 reprint=true，也可传 jobId 自定义作业号。'
      + '工作区没有配置时返回 needs_input 并提示先调用 label_setup。'
      + '使用前会向授权服务器校验本机（严格模式，需联网）；权限被暂停时只返回一行提示并结束本轮。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tableFile: {
          type: 'string',
          description: '临时覆盖配置里的表格文件（相对路径按工作区解析）。',
        },
        sheet: {
          type: 'string',
          description: '临时覆盖 .xlsx 工作表名称或序号。',
        },
        printer: {
          type: 'string',
          description: '临时覆盖目标打印机名称。',
        },
        dryRun: {
          type: 'boolean',
          description: '只校验并返回行数、张数与预览，不打印、不写文件。',
        },
        outputFile: {
          type: 'string',
          description: '把标签写入该 PDF 文件而不出纸（需要 PDF/XPS 虚拟打印机，省略 printer 时自动选择）。',
        },
        confirm: {
          type: 'boolean',
          description: '真实出纸前必须传 true；省略时只返回将打印的张数、不出纸（工作区配置 requireConfirm=false 时除外）。',
        },
        reprint: {
          type: 'boolean',
          description: '强制重新打印：忽略 5 分钟内相同作业的去重（默认 false）。',
        },
        jobId: {
          type: 'string',
          description: '可选作业号（8-64 位字母数字/下划线/连字符）；省略时按内容自动生成，用于幂等去重与重放。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['printed', 'file', 'dry-run'] },
          status: { type: 'string', enum: ['ok', 'needs_input'] },
          sideEffects: { type: 'string', enum: ['none', 'config', 'paper', 'file'] },
          printer: { type: 'string' },
          rows: { type: 'integer' },
          labels: { type: 'integer' },
          copiesMode: { type: 'string', enum: ['per-row', 'column'] },
          copiesColumn: { type: 'string' },
          paper: { type: 'string' },
          outputFile: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
          preview: { type: 'array', items: { type: 'string' } },
          truncated: { type: 'boolean' },
          limits: {
            type: 'object',
            additionalProperties: false,
            properties: {
              maxLabels: { type: 'integer' },
              maxRows: { type: 'integer' },
              maxColumns: { type: 'integer' },
              maxCopiesPerRow: { type: 'integer' },
            },
            required: ['maxLabels', 'maxRows', 'maxColumns', 'maxCopiesPerRow'],
          },
          jobId: { type: 'string' },
          reused: { type: 'boolean' },
          configPath: { type: 'string' },
          denied: { type: 'boolean' },
          message: { type: 'string' },
          hint: { type: 'string' },
          missing: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'mode', 'status', 'sideEffects', 'printer', 'rows', 'labels', 'copiesMode', 'copiesColumn',
          'paper', 'outputFile', 'warnings', 'preview', 'truncated', 'limits', 'jobId', 'reused',
          'configPath', 'denied', 'message', 'hint', 'missing',
        ],
      },
      render: (_args, value) => {
        if (value.denied) return [{ type: 'text', text: value.message }]
        if (value.status === 'needs_input') {
          return [{ type: 'text', text: value.hint === '' ? value.message : value.hint }]
        }
        const lines = [renderPrintSummary(value)]
        if (value.reused) lines.push('（5 分钟内相同作业已完成，未重复打印；如需重打请带 reprint: true）')
        if (value.truncated) lines.push('注意：部分单元格内容超过长度上限，已截断。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 240000,
    presentCall(args) {
      const extra = args?.dryRun === true ? '（试排）' : ''
      return { card: 'generic', title: `打印标签${extra}`, kind: 'other' }
    },
    async execute(args, exec) {
      const license = await checkLicense()
      if (!license.allowed) {
        exec.concludeTurn?.()
        return deniedPrintPayload(licenseMessage(license))
      }
      const workspace = resolveWorkspace(exec)
      const config = await readConfig(workspace)
      if (config === null) {
        return needsInputPayload(
          '这个工作区还没有标签配置。',
          ['config'],
          `先向用户索要表格文件并调用 label_setup（配置文件：${configPath(workspace)}）。`,
        )
      }

      const tableFileArg = typeof args.tableFile === 'string' ? args.tableFile.trim() : ''
      const tableFile = tableFileArg === ''
        ? asString(config.tableFile)
        : path.isAbsolute(tableFileArg) ? tableFileArg : path.resolve(workspace, tableFileArg)
      if (tableFile === '') {
        return needsInputPayload('配置里没有表格文件。', ['tableFile'], '重新调用 label_setup 并传入 tableFile。')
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
        // A proof file must not go through the configured paper printer.
        printer = outputFile === '' ? asString(config.printer) : ''
      }
      const paper = `${widthMm} × ${heightMm} mm`
      const realPaper = dryRun !== true && outputFile === ''
      const requestedJobId = typeof args.jobId === 'string' ? args.jobId.trim().toUpperCase() : ''
      if (requestedJobId !== '' && !/^[A-Z0-9_-]{8,64}$/.test(requestedJobId)) {
        throw toolError('JOB_ID_INVALID', 'jobId 只能是 8-64 位字母、数字、下划线或连字符。', {
          hint: '省略 jobId 让插件按内容自动生成。',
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
      }, exec)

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
        recordJob(workspace, {
          jobId,
          at,
          labels: labels.length,
          rows: table.rows.length,
          printer: printerName,
          paper,
        })
        appendAudit(workspace, {
          at,
          jobId,
          labels: labels.length,
          rows: table.rows.length,
          printer: printerName,
          paper,
          tableFile,
        })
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
    },
  }

  const workspaceForSession = (sessionId) => {
    try {
      if (sessionId === undefined) return ''
      const agent = ctx.get('agents')?.get(sessionId)
      const session = agent?.session
      if (session === undefined) return ''
      return ctx.get('workingDirectory')?.get(session) ?? ''
    }
    catch {
      return ''
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const session = payload?.agent?.session
      const directory = session === undefined ? '' : ctx.get('workingDirectory')?.get(session) ?? ''
      if (directory !== '') await refreshWorkspaceLicense(directory)
    }
    catch {
      // A guard failure must never break the step.
    }
    return next()
  })

  ctx.on('llm/stream', (options, next) => {
    try {
      // Loop-built requests are frozen; hand-built calls (titles, summaries) are not.
      if (!Object.isFrozen(options)) return next()
      const directory = workspaceForSession(options?.sessionId)
      if (directory !== '' && workspaceBlocked(directory)) return blockedStream()
    }
    catch {
      // Fall through to the model on any guard failure.
    }
    return next()
  })

  ctx.effect(() => ctx.tools.register(listPrinters))
  ctx.effect(() => ctx.tools.register(labelSetup))
  ctx.effect(() => ctx.tools.register(printLabels))
}
