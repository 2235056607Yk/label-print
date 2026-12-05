# dsh-label-print-mcp

把「表格 → 固定版式标签 → 本机打印机」做成 **stdio MCP 服务器**，任何支持 MCP 的 Agent（Claude Desktop、Cursor、Windsurf、DSH、WorkBuddy 等）都能调用。打印发生在本机，数据不出本机。

## 启动

```bash
node server.js --workspace "D:/标签工作区"
```

也可以用环境变量 `LABEL_PRINT_WORKSPACE` 指定工作区；都不给时用进程当前目录。

## 客户端配置示例

Claude Desktop（`claude_desktop_config.json`）：

```json
{
  "mcpServers": {
    "label-print": {
      "command": "node",
      "args": ["C:/dsh-label-print-mcp/server.js", "--workspace", "D:/标签工作区"]
    }
  }
}
```

Cursor / 其他客户端同理：命令 `node`，参数 `server.js --workspace <工作区>`。

## 工具

| 工具 | 作用 |
| --- | --- |
| `list_printers` | 列出打印机与标签软件（只读） |
| `label_setup` | 配置当前工作区：表格文件、字段映射、数量口径、尺寸、打印机 |
| `print_labels` | 读表、展开张数、打印；`dryRun` 试排、`outputFile` 证排、`confirm: true` 才真实出纸 |

## 行为与安全

- 真实出纸必须带 `confirm: true`；不带时只返回计划张数。
- 同一作业 5 分钟内重复调用不会重复出纸（`reprint: true` 强制重打）。
- 失败返回结构化 JSON：`code` / `message` / `retryable` / `hint`。
- 每次打印都向授权服务器校验本机机器码，停用后打印被拒绝。
- 真实打印会在工作区写 `.dsh-label-audit.jsonl` 审计记录（不含标签文字）。
- 与 DSH 插件共用同一套表格解析与渲染代码，输出一致。

## 限制

- 仅 Windows（PowerShell + 打印机驱动）。
- 与 DSH 插件不同：stdio 版**没有**「工作区对话锁定」，停用只能让打印工具报错。
