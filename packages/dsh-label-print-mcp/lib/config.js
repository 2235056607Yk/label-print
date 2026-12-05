/** Per-workspace label configuration stored beside the workspace root. */

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const CONFIG_FILE = '.label-print.json'

/**
 * Absolute path of the workspace configuration file.
 * @param {string} workspaceDirectory workspace root
 * @returns {string} path of the JSON configuration
 */
export function configPath(workspaceDirectory) {
  return path.join(workspaceDirectory, CONFIG_FILE)
}

/**
 * Read the workspace configuration, if any.
 * @param {string} workspaceDirectory workspace root
 * @returns {Promise<object | null>} parsed configuration or null
 */
export async function readConfig(workspaceDirectory) {
  try {
    const text = await readFile(configPath(workspaceDirectory), 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  }
  catch {
    return null
  }
}

/**
 * Persist the workspace configuration.
 * @param {string} workspaceDirectory workspace root
 * @param {object} config complete configuration document
 * @returns {Promise<string>} the written path
 */
export async function saveConfig(workspaceDirectory, config) {
  const target = configPath(workspaceDirectory)
  await writeFile(target, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return target
}
