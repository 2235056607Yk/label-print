/** Runs the bundled Windows PowerShell scripts that talk to the print spooler. */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const SYSTEM_ROOT = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
const WINDOWS_POWERSHELL = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/**
 * Locate the Windows PowerShell executable used for printing.
 * @returns {string | null} absolute path, a bare command name, or null off Windows
 */
export function resolvePowerShell() {
  if (process.platform !== 'win32') return null
  if (existsSync(WINDOWS_POWERSHELL)) return WINDOWS_POWERSHELL
  return 'powershell.exe'
}

/**
 * Run one bundled script and wait for it to finish.
 * @param {string} scriptPath absolute path of the .ps1 file
 * @param {string[]} args script arguments
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options] cancellation and budget
 * @returns {Promise<number>} the process exit code
 */
export function runPowerShellScript(scriptPath, args, options = {}) {
  const executable = resolvePowerShell()
  if (executable === null) return Promise.reject(new Error('当前系统不是 Windows，无法调用打印机'))
  const { signal } = options
  const timeoutMs = options.timeoutMs ?? 180000
  if (signal?.aborted) return Promise.reject(new Error('打印已取消'))
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const child = spawn(
      executable,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { windowsHide: true, stdio: 'ignore' },
    )
    const settle = (error, code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve(code)
      else reject(error)
    }
    const onAbort = () => {
      try { child.kill() } catch { /* already gone */ }
      settle(new Error('打印已取消'))
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      settle(new Error('调用打印程序超时'))
    }, timeoutMs)
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', error => settle(error))
    child.on('close', code => settle(undefined, code ?? -1))
  })
}
