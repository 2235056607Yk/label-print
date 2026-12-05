/**
 * Local print-job bookkeeping.
 *
 * `print_labels` is physically irreversible, so a retried call must not send
 * paper twice. Every paper job records a short-lived job entry keyed by a
 * content job id; a repeat inside the reuse window returns the original
 * result instead of printing again. Real prints also append an audit line to
 * the workspace (ARE L2-O1 / L3-O1) — nothing leaves the machine.
 */

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const JOBS_FILE = '.dsh-label-jobs.json'
export const AUDIT_FILE = '.dsh-label-audit.jsonl'
export const REUSE_WINDOW_MS = 5 * 60 * 1000
const MAX_JOBS = 60
const MAX_AUDIT_LINES = 2000

/**
 * Content-derived job id: same table + mapping + data means same job.
 * @param {unknown} parts stable inputs of a print job
 * @returns {string} 16 uppercase hex chars
 */
export function deriveJobId(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16).toUpperCase()
}

function readJson(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? data : null
  }
  catch {
    return null
  }
}

function jobsPath(workspace) {
  return path.join(workspace, JOBS_FILE)
}

/**
 * Find a still-reusable job entry for this id.
 * @param {string} workspace absolute workspace directory
 * @param {string} jobId job id
 * @param {number} [now] epoch milliseconds
 * @returns {object | null} recorded job entry, or null when expired/absent
 */
export function findReusableJob(workspace, jobId, now = Date.now()) {
  if (typeof jobId !== 'string' || jobId === '') return null
  const entry = readJson(jobsPath(workspace))?.[jobId]
  if (entry === undefined || entry === null || typeof entry.at !== 'string') return null
  const at = Date.parse(entry.at)
  if (!Number.isFinite(at) || now - at > REUSE_WINDOW_MS || now - at < 0) return null
  return entry
}

/**
 * Record one completed paper job, pruning entries older than the reuse window.
 * @param {string} workspace absolute workspace directory
 * @param {{ jobId: string, at: string, labels: number, rows: number, printer: string, paper: string }} entry job facts
 */
export function recordJob(workspace, entry) {
  const file = jobsPath(workspace)
  const data = readJson(file) ?? {}
  data[entry.jobId] = entry
  const recent = Object.keys(data)
    .filter(key => Number.isFinite(Date.parse(data[key]?.at)))
    .sort((left, right) => Date.parse(data[right].at) - Date.parse(data[left].at))
    .slice(0, MAX_JOBS)
  const pruned = {}
  for (const key of recent) pruned[key] = data[key]
  writeFileSync(file, JSON.stringify(pruned, null, 2))
}

/**
 * Append one audit line for a real print (local only).
 * @param {string} workspace absolute workspace directory
 * @param {object} entry audit facts (no label text)
 */
export function appendAudit(workspace, entry) {
  const file = path.join(workspace, AUDIT_FILE)
  let lines = []
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
  }
  catch {
    lines = []
  }
  lines.push(JSON.stringify(entry))
  writeFileSync(file, `${lines.slice(-MAX_AUDIT_LINES).join('\n')}\n`)
}
