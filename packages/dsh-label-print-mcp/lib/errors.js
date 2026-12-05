/**
 * Structured tool errors (ARE L2-C2): every failure carries a stable code,
 * whether a retry can help, an optional retry delay, and a next-step hint.
 * The message text stays human-readable; the code/hint live in the JSON body
 * so an agent can branch on them without guessing from Chinese prose.
 */

const TABLE_RULES = [
  [/找不到表格文件/, 'TABLE_MISSING', '检查路径是否正确；相对路径按工作区解析。'],
  [/不是文件/, 'TABLE_NOT_A_FILE', '请传表格文件（.xlsx/.csv/.tsv/.md），不要传文件夹。'],
  [/超过 \d+ MB/, 'TABLE_TOO_LARGE', '请先筛选表格或另存为更小的文件。'],
  [/\.xls 旧格式/, 'TABLE_FORMAT_UNSUPPORTED', '用 Excel/WPS 另存为 .xlsx 后再传。'],
  [/不是有效的 xlsx/, 'TABLE_FORMAT_UNSUPPORTED', '用 Excel/WPS 另存为 .xlsx 后再传。'],
  [/表格内容为空/, 'TABLE_EMPTY', '检查文件是否为空，或工作表是否选错。'],
  [/只有表头/, 'TABLE_NO_ROWS', '表格只有表头，没有数据行。'],
  [/找不到工作表/, 'SHEET_MISSING', '检查 sheet 名称或序号。'],
  [/没有工作表/, 'SHEET_MISSING', '工作簿里没有可读的工作表。'],
  [/列数过多/, 'TABLE_TOO_MANY_COLUMNS', '请先删掉无关列再另存。'],
  [/数据行过多/, 'TABLE_TOO_MANY_ROWS', '请先筛选数据后再另存。'],
]

/**
 * Build a structured Error whose message is a compact JSON payload.
 * @param {string} code stable machine code
 * @param {string} message human-readable summary
 * @param {{ retryable?: boolean, retryAfterMs?: number, hint?: string, details?: unknown }} [options] extra facts
 * @returns {Error} error carrying the structured payload
 */
export function toolError(code, message, options = {}) {
  const payload = { code: String(code), message: String(message), retryable: options.retryable === true }
  if (Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0) {
    payload.retryAfterMs = Math.round(options.retryAfterMs)
  }
  if (typeof options.hint === 'string' && options.hint !== '') payload.hint = options.hint
  if (options.details !== undefined) payload.details = options.details
  return new Error(JSON.stringify(payload))
}

/**
 * Map a table-loading failure to a structured error.
 * @param {unknown} error thrown by the table loader
 * @returns {Error} structured error
 */
export function tableError(error) {
  const message = String(error?.message ?? error ?? '未知错误')
  for (const [pattern, code, hint] of TABLE_RULES) {
    if (pattern.test(message)) return toolError(code, message, { hint })
  }
  return toolError('TABLE_INVALID', message, { hint: '检查表格格式与内容后重试。' })
}

/**
 * Map a failed print job to a structured error.
 * @param {object} result PowerShell job result
 * @param {number} maxLabels per-call label ceiling
 * @returns {Error} structured error
 */
export function printFailure(result, maxLabels) {
  const error = String(result?.error ?? '未知错误')
  const phase = String(result?.phase ?? '')
  if (/no printer is installed/i.test(error)) {
    return toolError('PRINTER_NONE', '本机没有安装任何打印机，无法打印标签。', {
      hint: '先在本机安装打印机驱动，再用 list_printers 确认。',
    })
  }
  if (/printer not available/i.test(error)) {
    return toolError('PRINTER_UNAVAILABLE', `打印机不可用：${error}`, {
      retryable: true,
      hint: '检查打印机是否开机/脱机、名称是否正确；可用 list_printers 重新确认。',
    })
  }
  if (/print-to-file/i.test(error)) {
    return toolError('OUTPUT_FILE_FAILED', `写入打印文件失败：${error}`, {
      retryable: true,
      hint: '确认输出目录可写、文件没有被其他程序占用。',
    })
  }
  if (/not a PDF\/XPS virtual printer/i.test(error)) {
    return toolError('NO_PDF_PRINTER', 'outputFile 需要 PDF/XPS 虚拟打印机。', {
      hint: '省略 printer 让插件自动选择，或安装 Microsoft Print to PDF。',
    })
  }
  if (/too many labels/i.test(error)) {
    return toolError('TOO_MANY_LABELS', `一次最多打印 ${maxLabels} 张标签，请先筛选表格。`, {
      hint: '减少行数或每行数量后重试。',
    })
  }
  if (/no labels to print/i.test(error)) {
    return toolError('NO_LABELS', '映射的字段在这批数据里全为空，没有可打印的标签。', {
      hint: '检查列映射是否指向了有内容的列。',
    })
  }
  return toolError('PRINT_FAILED', `打印标签失败${phase === '' ? '' : `（${phase}）`}：${error}`, {
    retryable: true,
    hint: '可重试一次；仍失败请检查打印机驱动，或改用 outputFile 证排。',
  })
}
