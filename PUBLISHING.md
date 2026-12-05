# 发布到 GitHub 与 npm

这台机器没有安装 git / gh / npm，但 Node 与 pnpm 随 DSH 自带，GitHub API 也可达，所以发布走 HTTP：

## 一、GitHub

```bash
GITHUB_TOKEN=ghp_xxx node scripts/publish-github.mjs --repo label-print
```

- 需要 classic token 的 `repo` 权限（fine-grained 则需要 Contents + Releases + Administration 写权限）；
- 脚本会自动：创建仓库（若不存在）→ 上传全部源码 → 创建 Release `v1.5.0` → 把两个安装包作为 Release 附件上传；
- 默认**公开**仓库；加 `--private` 则私有（私有仓库的下载链接需要登录，不适合直接分发）；
- 完成后打印仓库地址与直链。

如果不想给 token：也可以用 GitHub 网页手动上传 `label-print-repo` 目录，或把 `releases/` 里的两个包放到任意 Release。

## 二、npm

npm 不允许发布 `@local` 这个 scope，需要你自己的 npm 用户名或组织名：

```bash
NPM_TOKEN=npm_xxx node scripts/publish-npm.mjs --scope <你的npm用户名或组织>
```

- 脚本会把包名改写为 `@<scope>/dsh-label-print` 与 `@<scope>/dsh-label-print-mcp`，去掉 `private`，并用 pnpm 发布；
- token 用 npm 的 **Automation** token；
- 发布后：
  - MCP 服务器：`npx @<scope>/dsh-label-print-mcp --workspace <目录>` 可直接作为 MCP 命令；
  - DSH 插件：仍建议用 `install_bundle` 装 tgz（npm 包也能被 `install_bundle` 识别为包名，取决于 DSH 版本）；
- npm 包一旦发布，72 小时后不可删除，只可弃用（deprecate）。

## 三、替代方案（不需要 npm 账号）

GitHub Release 的附件本身就是 tgz / zip，DSH 与其他 Agent 都能直接从 Release 链接安装：

```text
https://github.com/<owner>/label-print/releases/download/v1.5.0/dsh-label-print-1.5.0.tgz
```

所以 npm 只是「更方便」，不是必须。
