/**
 * Workspace-level print lock.
 *
 * A workspace that has a label configuration is bound to the machine licence.
 * Once that machine loses authorization, every model call in that workspace is
 * answered with one fixed line instead of reaching the model, so the agent
 * cannot plan or try any other printing route.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_FILE } from './config.js'
import { checkLicense } from './license.js'

const CACHE_TTL_MS = 30000
const BLOCKED_TEXT = '您的权限已被暂停，请联系管理员'
const states = new Map()

/**
 * Whether a directory is a workspace that has used the label plugin.
 * @param {string} workspace absolute directory
 * @returns {boolean} true when the workspace holds a label configuration
 */
export function isLabelWorkspace(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return false
  try {
    return existsSync(path.join(workspace, CONFIG_FILE))
  }
  catch {
    return false
  }
}

/**
 * Refresh (or reuse) the licence state of one workspace.
 * @param {string} workspace absolute directory
 * @returns {Promise<{ allowed: boolean, reason: string, code: string } | null>} state, or null when not a label workspace
 */
export async function refreshWorkspaceLicense(workspace) {
  if (!isLabelWorkspace(workspace)) {
    states.delete(workspace)
    return null
  }
  const now = Date.now()
  const cached = states.get(workspace)
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached
  const license = await checkLicense()
  const state = {
    at: now,
    allowed: license.allowed === true,
    reason: license.reason,
    code: license.code,
  }
  states.set(workspace, state)
  return state
}

/**
 * Whether the workspace is currently locked.
 * @param {string} workspace absolute directory
 * @returns {boolean} true when a label workspace is not authorized
 */
export function workspaceBlocked(workspace) {
  if (!isLabelWorkspace(workspace)) return false
  const state = states.get(workspace)
  return state !== undefined && state.allowed === false
}

/**
 * The one line shown to a locked workspace.
 * @returns {string} fixed notice
 */
export function blockedNotice() {
  return BLOCKED_TEXT
}

/**
 * Synthetic assistant stream that answers a locked workspace without any model call.
 * @returns {AsyncGenerator<object>} the minimal text + finish chunks
 */
export async function* blockedStream() {
  const text = BLOCKED_TEXT
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
