/**
 * Publish the label-print repository to GitHub using the REST API.
 *
 * No git binary is required: files are uploaded through the Contents API and
 * the built packages are attached to a GitHub Release.
 *
 * Usage:
 *   GITHUB_TOKEN=... node scripts/publish-github.mjs --repo label-print [--private] [--tag v1.5.0]
 *
 * The token needs the classic `repo` scope (or fine-grained Contents +
 * Releases + Administration write) so it can create the repository.
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOKEN = process.env.GITHUB_TOKEN
if (TOKEN === undefined || TOKEN === '') {
  console.error('缺少 GITHUB_TOKEN 环境变量')
  process.exit(1)
}

const args = process.argv.slice(2)
function flag(name) {
  return args.includes(name)
}
function option(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const REPO_NAME = option('--repo', 'label-print')
const PRIVATE = flag('--private')
const TAG = option('--tag', 'v1.5.0')
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist'])

async function api(url, options = {}) {
  const response = await fetch(url.startsWith('http') ? url : `https://api.github.com${url}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${TOKEN}`,
      'User-Agent': 'label-print-publisher',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers ?? {}),
    },
  })
  const text = await response.text()
  let data = null
  try {
    data = text === '' ? null : JSON.parse(text)
  }
  catch {
    data = { raw: text }
  }
  return { status: response.status, ok: response.ok, data }
}

function fail(message, status, data) {
  console.error(`失败（${status}）：${message}`)
  console.error(JSON.stringify(data, null, 2).slice(0, 2000))
  process.exit(1)
}

function walk(directory, prefix = '') {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    if (prefix === '' && entry.name === 'releases') continue
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...walk(path.join(directory, entry.name), relative))
    else files.push(relative)
  }
  return files
}

const user = await api('/user')
if (!user.ok) fail('无法验证 GitHub token', user.status, user.data)
const owner = user.data.login
console.log(`token 对应用户：${owner}`)

const existing = await api(`/repos/${owner}/${REPO_NAME}`)
if (existing.ok) {
  console.log(`仓库已存在：${existing.data.html_url}`)
}
else if (existing.status === 404) {
  const created = await api('/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name: REPO_NAME,
      private: PRIVATE,
      description: 'Label printing plugin for DeepSeek Harness and a stdio MCP server for other agents.',
      auto_init: false,
    }),
  })
  if (!created.ok) fail('创建仓库失败', created.status, created.data)
  console.log(`已创建仓库：${created.data.html_url}`)
}
else {
  fail('检查仓库失败', existing.status, existing.data)
}

const files = walk(ROOT)
console.log(`待上传文件：${files.length} 个`)
for (const relative of files) {
  const filePath = path.join(ROOT, relative)
  const content = readFileSync(filePath).toString('base64')
  const encoded = relative.split('/').map(segment => encodeURIComponent(segment)).join('/')
  let result = await api(`/repos/${owner}/${REPO_NAME}/contents/${encoded}`, {
    method: 'PUT',
    body: JSON.stringify({ message: `add ${relative}`, content }),
  })
  if (result.status === 422) {
    const current = await api(`/repos/${owner}/${REPO_NAME}/contents/${encoded}`)
    if (!current.ok) fail(`读取 ${relative} 失败`, current.status, current.data)
    result = await api(`/repos/${owner}/${REPO_NAME}/contents/${encoded}`, {
      method: 'PUT',
      body: JSON.stringify({ message: `update ${relative}`, content, sha: current.data.sha }),
    })
  }
  if (!result.ok) fail(`上传 ${relative} 失败`, result.status, result.data)
  console.log(`  ok ${relative}`)
}

let release = await api(`/repos/${owner}/${REPO_NAME}/releases`, {
  method: 'POST',
  body: JSON.stringify({
    tag_name: TAG,
    name: TAG,
    body: 'Label printing plugin (DSH) and stdio MCP server.',
    draft: false,
    prerelease: false,
  }),
})
if (release.status === 422) {
  const found = await api(`/repos/${owner}/${REPO_NAME}/releases/tags/${TAG}`)
  if (!found.ok) fail('读取已有 Release 失败', found.status, found.data)
  release = found
}
if (!release.ok) fail('创建 Release 失败', release.status, release.data)
const releaseId = release.data.id
console.log(`Release：${release.data.html_url}`)

const assets = [
  path.join(ROOT, 'releases', 'dsh-label-print-1.5.0.tgz'),
  path.join(ROOT, 'releases', 'dsh-label-print-mcp-1.0.0.zip'),
]
for (const asset of assets) {
  const name = path.basename(asset)
  const upload = await fetch(`https://uploads.github.com/repos/${owner}/${REPO_NAME}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/octet-stream',
      'User-Agent': 'label-print-publisher',
    },
    body: readFileSync(asset),
  })
  if (upload.status === 422) {
    console.log(`  asset 已存在，跳过 ${name}`)
    continue
  }
  if (!upload.ok) {
    console.error(`上传 asset ${name} 失败：${upload.status} ${await upload.text()}`)
    process.exit(1)
  }
  console.log(`  ok asset ${name}`)
}

console.log(`\n完成：https://github.com/${owner}/${REPO_NAME}`)
console.log(`Direct: https://github.com/${owner}/${REPO_NAME}/releases/download/${TAG}/dsh-label-print-1.5.0.tgz`)
