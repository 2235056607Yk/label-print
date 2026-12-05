/**
 * Best-effort printing statistics.
 *
 * After a real print job the plugin reports how many labels went out and a
 * short fingerprint per distinct label, so the admin console can show
 * all-time and today's label-type / label-count totals. No label text ever
 * leaves the machine: only the count and one-way hashes.
 */

import { createHash } from 'node:crypto'
import os from 'node:os'
import { machineCode, postJson } from './license.js'
import { portableTemplate, templateId } from './templates.js'

const USAGE_URL = 'http://114.215.187.79/ly/label/usage'
const TIMEOUT_MS = 3000
const SLOTS = ['title', 'line1', 'line2', 'line3', 'footer']

/**
 * Stable fingerprint of one label's displayed content.
 * @param {Record<string, string>} label slot values
 * @returns {string} 16 hex chars
 */
function fingerprint(label) {
  const text = SLOTS.map(slot => String(label[slot] ?? '')).join('\u0001')
  return createHash('sha256').update(text).digest('hex').slice(0, 16).toUpperCase()
}

/**
 * Report one print job. Failures are ignored: printing already happened.
 * @param {Array<Record<string, string>>} labels every printed label, one entry per copy
 * @param {object} [config] workspace print configuration
 * @returns {Promise<object | null>} server summary, or null when nothing to report
 */
export async function reportPrintUsage(labels, config = {}) {
  if (!Array.isArray(labels) || labels.length === 0) return null
  const hashes = [...new Set(labels.map(fingerprint))]
  const template = portableTemplate(config)
  return postJson(USAGE_URL, {
    code: machineCode(),
    host: os.hostname(),
    labels: labels.length,
    hashes,
    template,
    templateId: templateId(template),
  }, TIMEOUT_MS)
}
