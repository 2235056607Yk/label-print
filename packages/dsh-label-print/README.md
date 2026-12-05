# dsh-label-print

DSH Host 插件：把表格按**固定版式**打成标签，通过本机已安装的打印机驱动输出。版式由插件定义，所以同一份表格在不同电脑上输出一致，不依赖 BarTender、NiceLabel 之类的标签软件（只借用它们的打印机驱动）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `list_printers` | 列出打印机（名称、驱动、端口、标签机/普通/虚拟、默认、离线），并检测本机是否装了 BarTender/NiceLabel 等标签软件 |
| `label_setup` | 记录**每个工作区**的配置：表格文件、列→标签位置映射、数量口径、标签尺寸、打印机 |
| `print_labels` | 按配置读表、逐行填充、展开张数并打印；`dryRun` 试排、`outputFile` 出证排文件；真实出纸需 `confirm: true`，同一作业 5 分钟内重复调用不会重复出纸（`reprint: true` 强制重打） |

## 工作流

1. **第一次在工作区使用**：智能体调用 `label_setup`（可只传 `tableFile`），工具返回表格列名、建议映射、数量列建议和可用打印机；智能体据此向用户确认「哪一列放哪个位置、数量按列还是每行一张、用哪台打印机」。
2. 再调用一次 `label_setup` 并带上 `mapping` / `copiesMode` / `copiesColumn` / `printer`，配置写入工作区根目录的 `.label-print.json`。
3. `print_labels` 先 `dryRun` 核对行数、张数和前 3 张内容，需要证排时加 `outputFile` 生成文件；确认后加 `confirm: true` 真实出纸。重复调用同一作业 5 分钟内会自动去重。

## 版式

固定 5 个位置，默认 60×40mm、边距 2.5mm：

| 位置 | 默认字号 | 说明 |
| --- | --- | --- |
| `title` | 10pt 加粗 | 顶部标题，通常放产品名/客户名 |
| `line1`–`line3` | 9pt | 明细行，按标签高度均分 |
| `footer` | 8pt | 底部一行，通常放价格/备注 |

文字自动换行，超出所在区域截断并加省略号；中文用微软雅黑（缺失时回退等线/宋体/Segoe UI/Arial）。

高级用法：在 `.label-print.json` 里手写 `elements` 数组可以按毫米坐标覆盖上面 5 个位置，`print_labels` 会原样传给渲染器：

```json
"elements": [
  { "slot": "title", "xMm": 3, "yMm": 2, "widthMm": 54, "heightMm": 7, "fontPt": 10, "bold": true, "align": "left" }
]
```

## 数量口径

- `copiesMode: "per-row"`：每行数据打 1 张。
- `copiesMode: "column"`：按 `copiesColumn` 指定列的数值决定张数；数值为 0 的行跳过，非法值按 1 张并给出提示。
- 单次上限 2000 张标签、每行最多 999 张。

## 安全与幂等（v1.4）

### 1.4.1 修复

- 未确认时返回的计划张数现与实际计划一致；jobId 在确认前即校验格式。

### 真实出纸先确认

- 真实出纸（既不是 `dryRun`，也没有 `outputFile`）必须带 `confirm: true`；不带时只返回「将实际打印 N 张」和确认提示，**不出纸**。
- 工作区配置里写 `"requireConfirm": false` 可关闭这项确认（例如无人值守产线）；默认开启。

### 幂等与重打

- 每个出纸作业都有 `jobId`：传了就用（8–64 位字母/数字/下划线/连字符），没传就按「表格 + 映射 + 数据 + 张数」内容哈希自动生成。
- 同一 `jobId` 在 **5 分钟**内重复调用直接返回上次结果（`reused: true`），**不会重复出纸**——这是用来兜住智能体重试的。
- 确实要再打一份（补打、卡纸）传 `reprint: true`。

### 结构化错误

失败时错误消息是一段 JSON：`code`、`message`、`retryable`、`retryAfterMs`（可选）、`hint`。常用错误码：

| 错误码 | 含义 | 可重试 |
| --- | --- | --- |
| `LICENSE_PAUSED` / `LICENSE_UNREACHABLE` | 授权被停用 / 连不上授权服务器 | 否 / 是 |
| `TABLE_MISSING` / `TABLE_TOO_LARGE` / `SHEET_MISSING` | 表格路径、大小或工作表问题 | 否 |
| `COLUMNS_MISSING` / `QTY_COLUMN_MISSING` | 配置映射的列在表格里找不到 | 否 |
| `PRINTER_UNAVAILABLE` / `PRINTER_NONE` | 打印机不可用 / 本机没有打印机 | 是 / 否 |
| `CONFIG_CONFLICT` | 配置在保存前被其他会话改动 | 是（重读后） |
| `PRINT_FAILED` / `EXEC_NO_RESULT` | 打印驱动异常 / PowerShell 无结果 | 是 |

### 结果状态字段

`print_labels` 结果新增：`status`（`ok` / `needs_input`）、`sideEffects`（`none` / `paper` / `file`）、`truncated`（单元格截断或张数封顶）、`limits`（单次上限）、`jobId`、`reused`、`missing`、`hint`。工作区没有配置或缺表格时返回 `status: "needs_input"`，而不是直接报错。

`label_setup` 结果新增 `sideEffects`（`none` / `config`）和 `revision`（配置版本号，保存失败冲突时用于判断）。

### 本地审计

- 每次真实出纸在**工作区**追加一行 `.dsh-label-audit.jsonl`：时间、`jobId`、张数、行数、打印机、纸张、表格路径；不写标签文字，不上传。
- 作业去重记录在同目录 `.dsh-label-jobs.json`（最多 60 条，5 分钟窗口）。

### 发版自检

```bash
pnpm verify        # 等价于 node scripts/verify.mjs
```

包含静态检查（清单、语言包、全部 JS 语法）、单元检查（结构化错误、作业去重、工作区判定），以及一次**不出纸**的真实往返（配置 → 试排 → 确认闸门）。任何一项失败即以非零退出，不应发版。

## 打印机与纸张

- `label_setup` 不传 `printer` 时：优先选本机标签机（驱动/名称匹配 Zebra、TSC、Godex、Argox、Brother、HPRT、Xprinter 等），没有则退回系统默认打印机。
- 纸张尺寸先在本机驱动的 `PaperSizes` 里找 ±1.5mm 内的匹配项；找不到时按自定义尺寸提交，并在结果里提示「若出纸尺寸不对，请先在打印机首选项里把标签尺寸设成 N×Nmm」。
- `outputFile` 证排走 PDF 虚拟打印机（驱动不支持自定义标签尺寸时，PDF 页会是驱动默认纸张，如 A4，标签内容仍在页面左上角）。真实出纸请用标签打印机驱动。

## 多机部署

插件装在每台电脑的 DSH profile 里，装一次即可让该机**所有智能体**调用，和 MCP 服务器对本机客户端的效果相同，但少一个常驻进程和端口/命令配置：

- 本地目录安装：`plugin_manager` 的 `install_bundle` 传包目录；
- 团队分发：把包发到 npm 私服或打成 tgz，各机器 `install_bundle` 或加到 profile 依赖。

如果以后还要给非 DSH 客户端（Claude Desktop、Cursor 等）复用，或需要一台中心机统一出标签，再把同一份渲染逻辑包一层 MCP 服务器即可——本插件的表格解析、配置、驱动调用都不依赖 DSH 专属 API。

## 从链接安装（给其他电脑）

分发包是 npm 兼容的 `.tgz`，DSH 可以直接从 https 链接安装（本机的 `dsh-bili-scroll` 就是用 tgz 链接装的）。把一个可下载地址给对方的 DSH 即可：

1. 把 `dsh-label-print-<版本>.tgz` 放到能公网或内网下载的地址（只保留当前版本，旧版必须删除）：
2. 对方对 DSH 说：「帮我安装 `https://你的域名/dsh-label-print-1.0.0.tgz`」；
3. agent 会执行 `plugin_manager` 的 `install_bundle`（target 就是这个 URL），装好后新开会话；
4. 对方先 `list_printers` 确认标签打印机，再在自己的工作区跑 `label_setup` 完成首次配置。

注意：MCP 那种「远程服务地址」（如 `flower.fde.fan/mcp`）不能直接用于本插件——打印必须发生在对方电脑上，所以这里分发的是**安装包地址**，不是远程服务地址。对方机器仍需是 Windows 且装有标签打印机驱动。

## 授权与停用

- 每次 label_setup / print_labels 都会先向 http://114.215.187.79/ly/label/check 校验本机机器码（严格模式：连不上服务器即拒绝）。
- 本机机器码第一次出现时状态是「待批准」，在站点首页右上角「退出」下方的**标签打印授权**页（仅 A1 总控可见）里点「允许」。
- 点「停用」后，对方下一次打印会看到一行「您的权限已被暂停，请联系管理员」，并**结束当轮对话**，不会继续找别的打印方式。
- 这个校验挡住的是普通使用者；会改代码的人仍可绕过本地校验。

### 工作区锁定

- 工作区里存在 `.label-print.json` 即视为"用过插件的标签工作区"，与该机器授权绑定。
- 一旦该机器被停用，这个工作区的**每一次模型请求**都会被拦截：不调用模型，只回一行「您的权限已被暂停，请联系管理员」，因此对方无法再规划任何打印方案。
- 授权状态按工作区缓存 30 秒；停用后最多 30 秒内生效。
- 没有 `.label-print.json` 的普通工作区不受影响。

## 打印统计

- 每次**真实出纸**（mode = printed）后，插件上报：本次张数 + 本次涉及的标签指纹（标签五个位置内容拼起来的 SHA-256 前 16 位，单向、不可还原）。
- 不上报标签文字、表格内容、文件路径或打印机名。
- 服务器按机器累计，并在标签打印授权页对每台机器展示：累计标签种类/张数、当日标签种类/张数；点机器码左侧三角展开。
- 当日按东八区计算；只保留最近 90 天明细。
- PDF 证排（outputFile）与试排（dryRun）不计入。

## 模板归档

- 同一工作区的版式配置（尺寸、字段映射、数量口径、自定义元素）保持不变并累计**真实出纸超过 50 张**后，插件自动把该模板快照上报给授权站点。
- 模板只包含版式规则和列名，**不含表格路径、打印机名称、表格内容或标签文字**。
- A1 在「标签打印授权」页展开机器码，可看到模板卡片：尺寸、映射、累计张数、打印次数、归档时间，并可一键复制「复刻提示词」或「模板 JSON」。
- 复刻提示词会要求在新电脑上先 `list_printers` 选本机打印机，再 `label_setup` 保存配置，并先 `dryRun` 核对；原电脑的路径和打印机名不会被沿用。
- 阈值按模板累计张数计算：达到 50 张时归档一次，之后继续打印只更新累计张数。
## 能力与授权矩阵

| 能力 | 工具 | 副作用 | 授权要求 |
| --- | --- | --- | --- |
| 查询打印机 | `list_printers` | 无 | 插件已加载 |
| 配置工作区 | `label_setup` | 写/删 `.label-print.json` | 机器授权 + 工作区可写 |
| 试排 / 证排 | `print_labels`（`dryRun` / `outputFile`） | 无纸；证排写文件 | 机器授权 |
| 真实出纸 | `print_labels`（`confirm: true`） | 纸张（不可逆） | 机器授权 + A1 控制台白名单 + 工作区锁定 |

治理要点：机器码白名单由 A1 在站点「标签打印授权」维护；停用后该工作区所有对话只回一行提示；出纸必须显式确认，重复调用 5 分钟内自动去重；真实打印有本地审计记录。

## 已知限制（v1）

- 不含条码/二维码渲染；标签版式为标题 + 3 行 + 页脚。
- 不驱动 BarTender 的 `.btw` 模板（要的是跨机器一致，模板需要每台机器都放一份）。
- 仅 Windows；非 Windows 环境工具直接报错。
- 打印结果是「已发送到打印队列」，不代表纸张已经出来。

## 结构

- `index.js`：三个工具、参数校验、配置读写、表格→标签展开、确认/幂等/去重流程。
- `lib/label.ps1`：GDI+ 标签版式渲染与打印（纯 ASCII 源码，避免 PowerShell 5.1 编码问题）。
- `lib/config.js`：工作区 `.label-print.json` 读写。
- `lib/errors.js`：结构化错误（`code`/`retryable`/`hint`）与表格/打印失败分类。
- `lib/jobs.js`：作业幂等记录与本地审计日志。
- `lib/templates.js`：可复刻模板快照（脱敏：不含路径/打印机/数据）与复刻提示词。
- `lib/table.js`、`lib/xlsx.js`、`lib/zip.js`：表格与 xlsx 解析（无第三方依赖）。
- `lib/powershell.js`：调用 PowerShell 脚本。
- `scripts/verify.mjs`：发版前自检（静态 + 单元 + 不出纸往返）。
