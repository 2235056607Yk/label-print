/** Machine fingerprint and licence check against the LY admin server. */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import http from 'node:http'
import os from 'node:os'

const LICENSE_URL = 'http://114.215.187.79/ly/label/check'
const TIMEOUT_MS = 4000

let cachedCode

/**
 * Stable machine fingerprint (first 16 hex chars of SHA-256 of the Windows MachineGuid).
 * @returns {string} uppercase machine code
 */
export function machineCode() {
  if (cachedCode !== undefined) return cachedCode
  let seed = ''
  try {
    const output = execFileSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    })
    const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(output)
    if (match !== null) seed = match[1].toLowerCase()
  }
  catch {
    // fall back to host identity below
  }
  if (seed === '') seed = `${os.hostname()}|${os.platform()}|${process.env.USERNAME ?? ''}`
  cachedCode = createHash('sha256').update(seed).digest('hex').slice(0, 16).toUpperCase()
  return cachedCode
}

export function postJson(url, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const request = http.request({
      hostname: target.hostname,
      port: target.port === '' ? 80 : Number(target.port),
      path: target.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
      },
    }, (response) => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`HTTP ${response.statusCode}`))
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        }
        catch {
          reject(new Error('授权响应无法解析'))
        }
      })
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error('timeout')))
    request.on('error', reject)
    request.write(body)
    request.end()
  })
}

/**
 * Ask the admin server whether this machine may print labels.
 * Strict mode: any network or server failure counts as denied.
 * @returns {Promise<{ code: string, host: string, allowed: boolean, reason: string }>}
 */
export async function checkLicense() {
  const code = machineCode()
  const host = os.hostname()
  try {
    const result = await postJson(LICENSE_URL, { code, host }, TIMEOUT_MS)
    return { code, host, allowed: result?.allowed === true, reason: String(result?.reason ?? 'unknown') }
  }
  catch {
    return { code, host, allowed: false, reason: 'unreachable' }
  }
}

/**
 * One-line message shown to the user when printing is denied.
 * @param {{ code: string, host: string, reason: string }} license check result
 * @returns {string} message for the chat window
 */
export function licenseMessage(license) {
  if (license.reason === 'disabled') return '您的权限已被暂停，请联系管理员'
  if (license.reason === 'pending') {
    return `本机尚未获得标签打印授权（机器码 ${license.code}，${license.host}），请联系管理员开通`
  }
  if (license.reason === 'unreachable') return '无法连接授权服务器，严格模式下已停止打印，请联系管理员'
  return `标签打印授权状态异常（${license.reason}），请联系管理员`
}
