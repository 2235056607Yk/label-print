# label-print

表格 → 固定版式标签 → 本机打印机。两种形态，同一套渲染逻辑：

| 包 | 形态 | 给谁用 |
| --- | --- | --- |
| `packages/dsh-label-print` | DeepSeek Harness Host 插件 | DSH Agent |
| `packages/dsh-label-print-mcp` | stdio MCP 服务器 | 任何支持 MCP 的 Agent（Claude Desktop、Cursor、Windsurf、WorkBuddy…） |

打印始终发生在本机，表格数据不出本机。

## 快速安装

**DSH 插件**：把 tgz 地址交给 DSH 的 `plugin_manager`（`install_bundle`）：

```text
帮我安装 http://114.215.187.79/ly/plugin/label
```

**stdio MCP**：下载解压后，在 MCP 客户端里加一个本地服务器：

```json
{
  "mcpServers": {
    "label-print": {
      "command": "node",
      "args": ["<解压目录>/server.js", "--workspace", "<工作区绝对路径>"]
    }
  }
}
```

## 特性

- 固定 5 位置版式（标题 / 3 行 / 页脚），60×40mm 默认，跨机器输出一致；
- 自动发现标签打印机，优先标签机；
- 数量口径：每行一张，或按数量列展开；
- 真实出纸需 `confirm: true`；同一作业 5 分钟内去重，`reprint: true` 强制重打；
- 结构化错误（`code` / `retryable` / `hint`）；
- 机器码授权：被停用后打印被拒绝；DSH 插件版还会锁定该工作区对话；
- 模板归档：同一工作区模板累计出纸超过 50 张后，A1 控制台可看到模板卡片与复刻提示词。

## 目录

- `packages/dsh-label-print`：插件源码（含 `lib/label.ps1` 渲染器与 `pnpm verify` 自检）；
- `packages/dsh-label-print-mcp`：stdio 服务器源码；
- `releases/`：可直接下载的安装包；
- `scripts/`：GitHub / npm 发布脚本。

## 限制

- 仅 Windows（PowerShell + 打印机驱动）；
- DSH 插件版与 MCP 版的差异：MCP 版没有「工作区对话锁定」，停用只能让打印工具报错；
- 不渲染条码/二维码。
