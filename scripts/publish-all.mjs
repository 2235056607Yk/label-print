/**
 * Interactive one-shot publisher: GitHub + npm.
 *
 * Run it in a terminal and paste the tokens when prompted; they are only kept
 * in this process's memory and are never written to disk or printed back.
 *
 * Usage:
 *   node scripts/publish-all.mjs
 */

import { spawnSync } from 'node:child_process'
import readline from 'node:readline'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function ask(question, fallback = '') {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      rl.close()
      resolve(value)
    }
    rl.on('close', () => finish(fallback))
    rl.question(question, (answer) => {
      const value = answer.trim()
      finish(value === '' ? fallback : value)
    })
  })
}

function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question)
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    rl._writeToOutput = () => {}
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      process.stdout.write('\n')
      rl.close()
      resolve(value)
    }
    rl.on('close', () => finish(''))
    rl.question('', (answer) => finish(answer.trim()))
  })
}

console.log('=== label-print 发布向导 ===')
console.log('GitHub token 在 https://github.com/settings/tokens 生成（classic，勾 repo）。')
console.log('npm token 在 https://www.npmjs.com/settings/<你的用户名>/tokens 生成（Automation）。')
console.log('两个都可以直接回车跳过。\n')

const githubToken = await askHidden('GitHub token（直接回车跳过 GitHub）：')
let repo = ''
let visibility = 'y'
if (githubToken !== '') {
  repo = await ask('GitHub 仓库名（回车用 label-print）：', 'label-print')
  visibility = await ask('仓库公开吗？输入 n 表示私有（回车=公开）：', 'y')
}

const npmToken = await askHidden('npm token（直接回车跳过 npm）：')
let scope = ''
if (npmToken !== '') {
  scope = await ask('npm 用户名/组织（scope，例如 ly2235056607）：', '')
}

let githubOk = null
let npmOk = null

if (githubToken === '' || repo === '') {
  console.log('\n跳过 GitHub。')
}
else {
  console.log(`\n--- 上传到 GitHub：${repo} ---`)
  const args = [path.join(ROOT, 'scripts', 'publish-github.mjs'), '--repo', repo]
  if (visibility.toLowerCase() === 'n') args.push('--private')
  const result = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env: { ...process.env, GITHUB_TOKEN: githubToken },
  })
  githubOk = result.status === 0
}

if (npmToken === '' || scope === '') {
  console.log('\n跳过 npm。')
}
else {
  console.log(`\n--- 发布到 npm：@${scope} ---`)
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'publish-npm.mjs'), '--scope', scope], {
    stdio: 'inherit',
    env: { ...process.env, NPM_TOKEN: npmToken },
  })
  npmOk = result.status === 0
}

console.log('\n=== 结果 ===')
if (githubOk === null) console.log('GitHub：跳过')
else console.log(githubOk ? 'GitHub：成功（仓库地址见上方）' : 'GitHub：失败（看上方错误）')
if (npmOk === null) console.log('npm：跳过')
else console.log(npmOk ? 'npm：成功' : 'npm：失败（看上方错误）')

console.log('\n提示：发布完成后，如果 token 是临时创建的，建议立刻到对应网站删除该 token。')
