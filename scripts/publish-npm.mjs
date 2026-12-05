/**
 * Publish both packages to npm with the bundled pnpm.
 *
 * npm requires a scope you own (the current "@local" scope cannot be published),
 * so this script rewrites the package name to @<scope>/<base>, clears the
 * private flag, copies each package into a temp directory, and runs
 * `pnpm publish --access public`.
 *
 * Usage:
 *   NPM_TOKEN=... node scripts/publish-npm.mjs --scope <npm-user-or-org> [--only plugin|mcp] [--dry-run]
 *
 * The token should be an npm Automation token from an account that owns the
 * scope. Publishing is public and cannot be unpublished after 72 hours.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
function option(name) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : undefined
}
function flag(name) {
  return args.includes(name)
}

const SCOPE = option('--scope')
const TOKEN = process.env.NPM_TOKEN
const DRY_RUN = flag('--dry-run')
const ONLY = option('--only') ?? 'all'

if (SCOPE === undefined || SCOPE === '') {
  console.error('缺少 --scope <npm 用户名或组织名>')
  process.exit(1)
}
if (!DRY_RUN && (TOKEN === undefined || TOKEN === '')) {
  console.error('缺少 NPM_TOKEN 环境变量（或加 --dry-run 只检查）')
  process.exit(1)
}

const PNPM = process.env.PNPM_PATH
  ?? 'C:/Users/Lenovo/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs'
const PACKAGES = [
  { dir: 'packages/dsh-label-print', base: 'dsh-label-print' },
  { dir: 'packages/dsh-label-print-mcp', base: 'dsh-label-print-mcp' },
].filter(item => ONLY === 'all' || item.base === `dsh-label-print${ONLY === 'mcp' ? '-mcp' : ''}`)

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'label-print-npm-'))
const npmrc = path.join(tempRoot, '.npmrc')
writeFileSync(npmrc, `//registry.npmjs.org/:_authToken=${TOKEN ?? 'dry-run'}\nregistry=https://registry.npmjs.org/\n`)

let failed = false
for (const item of PACKAGES) {
  const source = path.join(ROOT, item.dir)
  const target = path.join(tempRoot, item.base)
  cpSync(source, target, { recursive: true })
  const manifestPath = path.join(target, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.name = `@${SCOPE}/${item.base}`
  manifest.private = false
  manifest.publishConfig = { access: 'public' }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`发布 ${manifest.name}@${manifest.version}${DRY_RUN ? '（dry-run）' : ''}`)
  if (DRY_RUN) continue

  const result = spawnSync(process.execPath, [PNPM, 'publish', '--access', 'public', '--tag', 'latest', '--no-git-checks'], {
    cwd: target,
    stdio: 'inherit',
    env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc },
  })
  if (result.status !== 0) {
    console.error(`发布失败：${manifest.name}`)
    failed = true
  }
}

rmSync(tempRoot, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
