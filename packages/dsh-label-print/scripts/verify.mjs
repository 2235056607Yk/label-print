/**
 * Release smoke check for the label-print plugin.
 *
 * Runs offline static + unit checks, then (when the license server is
 * reachable and this machine is allowed) a safe runtime round-trip that never
 * prints paper. Exit code 1 means the release must not be published.
 *
 * Usage: node scripts/verify.mjs
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0
let passed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  }
  catch (error) {
    failures++
    console.log(`FAIL ${name}: ${error?.message ?? error}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  }
  catch (error) {
    failures++
    console.log(`FAIL ${name}: ${error?.message ?? error}`)
  }
}

// ---------- static ----------
check('package manifest', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  if (pkg.name !== '@local/dsh-label-print') throw new Error('unexpected package name')
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error(`bad version: ${pkg.version}`)
  for (const file of ['index.js', 'lib/label.ps1', 'lib/errors.js', 'lib/jobs.js', 'README.md']) {
    if (!existsSync(path.join(ROOT, file))) throw new Error(`missing ${file}`)
  }
  if (pkg.scripts?.verify === undefined) throw new Error('missing scripts.verify')
})

check('locale files', () => {
  for (const name of ['zh', 'en']) {
    const file = path.join(ROOT, 'locale', `${name}.json`)
    if (!existsSync(file)) throw new Error(`missing ${file}`)
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof data !== 'object' || data === null) throw new Error(`${name}.json is not an object`)
  }
})

check('javascript syntax', () => {
  const files = ['index.js', 'lib/config.js', 'lib/errors.js', 'lib/guard.js', 'lib/jobs.js',
    'lib/license.js', 'lib/powershell.js', 'lib/table.js', 'lib/templates.js', 'lib/usage.js', 'lib/xlsx.js', 'lib/zip.js']
  for (const relative of files) {
    const file = path.join(ROOT, relative)
    if (!existsSync(file)) throw new Error(`missing ${relative}`)
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`${relative}: ${result.stderr.trim().split('\n')[0]}`)
  }
})

// ---------- unit ----------
const errorsUrl = pathToFileURL(path.join(ROOT, 'lib', 'errors.js')).href
const jobsUrl = pathToFileURL(path.join(ROOT, 'lib', 'jobs.js')).href
const guardUrl = pathToFileURL(path.join(ROOT, 'lib', 'guard.js')).href

await checkAsync('structured errors', async () => {
  const { toolError, tableError, printFailure } = await import(errorsUrl)
  const parsed = JSON.parse(toolError('X_CODE', '示例失败', { retryable: true, hint: '再试一次' }).message)
  if (parsed.code !== 'X_CODE' || parsed.retryable !== true || parsed.hint !== '再试一次') {
    throw new Error(`bad payload: ${JSON.stringify(parsed)}`)
  }
  const table = JSON.parse(tableError(new Error('找不到表格文件：a.xlsx')).message)
  if (table.code !== 'TABLE_MISSING') throw new Error(`bad table code: ${table.code}`)
  const printer = JSON.parse(printFailure({ ok: false, error: 'Printer not available: X' }, 2000).message)
  if (printer.code !== 'PRINTER_UNAVAILABLE' || printer.retryable !== true) {
    throw new Error(`bad printer code: ${JSON.stringify(printer)}`)
  }
})

await checkAsync('job bookkeeping', async () => {
  const jobs = await import(jobsUrl)
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'dsh-label-jobs-'))
  try {
    const jobId = jobs.deriveJobId({ tableFile: 'a.xlsx', labels: [{ title: 'A' }] })
    if (jobId !== jobs.deriveJobId({ tableFile: 'a.xlsx', labels: [{ title: 'A' }] })) throw new Error('job id not stable')
    if (jobs.findReusableJob(workspace, jobId) !== null) throw new Error('unexpected existing job')
    jobs.recordJob(workspace, { jobId, at: new Date().toISOString(), labels: 2, rows: 1, printer: 'P', paper: '60 × 40 mm' })
    const found = jobs.findReusableJob(workspace, jobId)
    if (found === null || found.labels !== 2) throw new Error('job not reusable')
    const stale = jobs.findReusableJob(workspace, jobId, Date.now() + jobs.REUSE_WINDOW_MS + 1000)
    if (stale !== null) throw new Error('expired job still reusable')
    jobs.appendAudit(workspace, { at: new Date().toISOString(), jobId, labels: 2 })
    if (!existsSync(path.join(workspace, jobs.AUDIT_FILE))) throw new Error('audit file missing')
  }
  finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

await checkAsync('portable template', async () => {
  const templates = await import(pathToFileURL(path.join(ROOT, 'lib', 'templates.js')).href)
  const config = {
    mapping: { title: '产品名称', line1: '规格', line2: '批号' },
    copiesMode: 'column',
    copiesColumn: '数量',
    labelWidthMm: 60,
    labelHeightMm: 40,
    tableFile: 'C:/secret/客户名单.xlsx',
    printer: 'Zebra ZD421',
    elements: [{ slot: 'title', xMm: 3, yMm: 2, widthMm: 50, heightMm: 8, fontPt: 10, bold: true }],
  }
  const template = templates.portableTemplate(config)
  const serialized = JSON.stringify(template)
  if (serialized.includes('secret') || serialized.includes('Zebra')) {
    throw new Error('template leaked table path or printer name')
  }
  if (template.mapping.title !== '产品名称' || template.copiesColumn !== '数量') throw new Error('template lost mapping')
  if (template.elements.length !== 1 || template.elements[0].bold !== true) throw new Error('template lost elements')
  if (templates.templateId(template) !== templates.templateId(templates.portableTemplate(config))) {
    throw new Error('template id is not stable')
  }
  const prompt = templates.reconstructionPrompt(template)
  for (const word of ['标签尺寸', '字段映射', 'label_setup', 'dryRun']) {
    if (!prompt.includes(word)) throw new Error(`prompt missing ${word}`)
  }
})

await checkAsync('workspace guard', async () => {
  const guard = await import(guardUrl)
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'dsh-label-guard-'))
  try {
    if (guard.isLabelWorkspace(workspace)) throw new Error('empty workspace detected as label workspace')
    writeFileSync(path.join(workspace, '.label-print.json'), '{}')
    if (!guard.isLabelWorkspace(workspace)) throw new Error('configured workspace not detected')
  }
  finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

// ---------- runtime (safe: never prints paper) ----------
async function runtimeCheck() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'dsh-label-verify-'))
  const tools = {}
  const ctx = {
    get: name => (name === 'workingDirectory' ? { get: () => workspace } : undefined),
    effect: fn => { fn(); return () => {} },
    on: () => () => {},
    tools: {
      register: (definition) => {
        tools[definition.name] = definition
        return () => {}
      },
    },
  }
  try {
    writeFileSync(path.join(workspace, 'labels.csv'), '名称,规格,数量\n外壳A,黑,2\n外壳B,白,1\n', 'utf8')
    const { apply } = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
    apply(ctx)
    const exec = { agent: { session: {} } }

    const first = await tools.label_setup.execute({ tableFile: 'labels.csv' }, exec)
    if (first.denied === true) return 'SKIP runtime: license denied on this machine'
    if (first.mode !== 'needs-info' || first.columns.length !== 3) throw new Error('setup discovery failed')

    const saved = await tools.label_setup.execute({
      tableFile: 'labels.csv',
      mapping: { title: '名称', line1: '规格' },
      copiesMode: 'column',
      copiesColumn: '数量',
    }, exec)
    if (saved.mode !== 'saved' || saved.sideEffects !== 'config') throw new Error('setup save failed')
    if (saved.revision !== 1) throw new Error(`unexpected revision ${saved.revision}`)

    const dry = await tools.print_labels.execute({ dryRun: true }, exec)
    if (dry.denied === true) return 'SKIP runtime: license denied on this machine'
    if (dry.status !== 'ok' || dry.labels !== 3 || dry.sideEffects !== 'none') {
      throw new Error(`dry run mismatch: ${JSON.stringify({ status: dry.status, labels: dry.labels })}`)
    }
    if (dry.limits?.maxLabels !== 2000 || dry.truncated !== false) throw new Error('limits/truncated missing')

    const needsConfirm = await tools.print_labels.execute({}, exec)
    if (needsConfirm.status !== 'needs_input' || !needsConfirm.missing.includes('confirm') || needsConfirm.labels !== 3) {
      throw new Error(`confirm gate mismatch: ${JSON.stringify({ status: needsConfirm.status, labels: needsConfirm.labels })}`)
    }
    let badJob = null
    try { await tools.print_labels.execute({ jobId: 'bad id' }, exec) }
    catch (error) { badJob = JSON.parse(error.message) }
    if (badJob?.code !== 'JOB_ID_INVALID') throw new Error(`job id validation missing: ${JSON.stringify(badJob)}`)
    return 'runtime OK (no paper printed)'
  }
  finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

await checkAsync('runtime round-trip', async () => {
  const outcome = await runtimeCheck()
  console.log(`  ${outcome}`)
})

console.log(`\n${passed} passed, ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
