# VERNIER

适用于 Linux 和 Windows 的本地编程工作台。你可以在一段对话里推进任务，查看每轮文件差异和用量，在任务图中回到较早的步骤，并在核对快照后撤销改动。

**[Windows x64 预览版与校验文件](https://github.com/Apageoflove/vernier/releases)** · [R17 旧版](https://github.com/Apageoflove/vernier/releases/tag/v0.1.15-r17-windows) · [稳定版下载](https://github.com/Apageoflove/vernier/releases/latest)

## Windows R18.1

- 明确要求新建一个文件时，工作台会核对写入工具的成功记录和实际文件内容。指定内容、额外测试和其他交付要求仍需逐项核验。
- 长对话裁剪、分段续写和记忆向量计算使用 Rust 加速。退出托盘后用 `VERNIER.exe --vernier-typescript` 可单次切回 TypeScript。
- 升级前请退出旧版并备份实际数据目录。解压到新目录，保留旧版作为回退。新目录使用独立数据，在设置中核对路径。不要同时打开使用同一数据目录的两个版本。

[完整架构与验收手册](docs/architecture.md) · [版本边界](docs/release-r17.md) · [开发指南](docs/trutina-current-guide.md) · [离线评测](scripts/eval/README.md) · [反馈问题](https://github.com/Apageoflove/vernier/issues)

## Linux R18.1 测试版

[Linux x64 下载与更新说明](https://github.com/Apageoflove/vernier/releases/tag/v0.1.17-r18.1-linux) · [Rust 构建步骤](rust/NOTES.txt) · [工作台操作说明](docs/trutina-current-guide.md)

- 在会话菜单中选择「在新会话中接续」，核对目标、修正、错误和检查记录。接续资料单独保存，确认后再发送。也可复制会话 ID 或导出文字。
- 在聊天中选中文字，或在图片预览中框选多处，添加意见并写入草稿。结束后默认收起运行过程。暂停卡片列出原因，点击验收状态可查看判断依据。
- 在插件市场查看用量、执行轨迹与文件时间线。知识库管理输入资料，产物库管理会话插件的输出。
- Linux x64 桌面包默认启用 Rust 快速配置。下面的源码方式也支持其他架构，运行前请核对 Node.js 和依赖兼容性。

## R17 可以先试什么

- **从上次工作继续。** 任务图连接同一会话的多个轮次、已登记的工作树和合并记录。展开折叠节点查看细节，缩小窗口时可最小化任务图。
- **看清模型与成本。** Auto 按实际授权池筛选候选。点击运行说明查看主会话与子任务的选择依据。费用估算、授权预占和账单分开核对。
- **边写边问。** Bot 在编程界面的右侧打开，主模型可以单独选。完成后的执行步骤默认收起。侧栏 Aa 可调字号，设置中切换中英文。
- **核对再交付。** 查看产物、保存副本、审查变更并在撤销前检查冲突。历史回归脚本可以离线验证已修复的问题。

![VERNIER 桌面工作台，左侧为项目和会话列表，右侧为当前对话](docs/workbench.png)

## 快速开始

1. 下载 `VERNIER-Windows-x64-R18.1.zip` 并核对同名 SHA-256 文件，将整个压缩包解压到可写目录。建议使用短路径，例如 `D:\Apps`。
2. 双击 `VERNIER.exe`。保留同目录下的 DLL 和 `resources` 文件夹。
3. 点击左下角的设置按钮，进入 **模型 → 自定义服务商**。添加服务地址，按需填写 API Key，选择默认模型。
4. 点击 **选择项目文件夹**，打开本地项目并新建对话。

桌面版自带运行环境。使用 Git 工作树和部分撤销功能时需要安装 Git。关闭窗口后，程序可能仍在后台运行，右键单击系统托盘图标即可退出。

### 模型接入

可以接入 OpenAI 兼容接口、Anthropic、DeepSeek 和本机 Ollama。使用 Magpie 时，VERNIER 会从 `http://127.0.0.1:3425` 自动读取模型列表。

程序不附带模型或服务额度。选用云端服务时，对话和相关代码片段会发送给该服务商。首次试用时，建议选择 **询问** 权限模式。

## 工作台

| 功能 | 用法 |
| --- | --- |
| 文件审查 | 按轮次查看差异，核对命令输出，选择需要撤销的改动。 |
| 任务分工 | 在任务图中查看依赖关系，用 `@subagent:debug` 或 `@subagent:review` 指定排查或审查角色。 |
| 运行记录 | 在 Console 中查看工具调用、执行结果和模型用量。配置单价后可估算缺少报价的请求。 |
| 项目规则 | 将项目约定写入 `.harness/rules.md`。项目专用角色放在 `.harness/agents/`。 |

默认数据目录是程序旁的 `trutina-data`。旧版配置或目录权限可能影响实际位置。升级前请退出程序并备份数据，解压新版时使用新目录。

## 从源码运行

### Linux 工作台

下面是从 R18 分支运行浏览器工作台的方法。使用源码模式无需安装桌面版。默认走 TypeScript 路径，构建原生模块后可启用 Rust 快速配置。

使用 Bash、Git、Node.js 24.16 或更高版本以及 npm。这里启动浏览器工作台，页面顶部的 Windows 压缩包只适用于 Windows。建议先在用户主目录中用一个空目录试跑。

```bash
mkdir -p "$HOME/vernier-r18"
cd "$HOME/vernier-r18" &&
git clone --single-branch --branch codex/vernier-r18-linux https://github.com/Apageoflove/vernier.git &&
cd vernier
```

在克隆出的 `vernier` 目录里执行下面的命令。把 Pi 安装到相邻目录，并保留它自己的嵌套依赖。无需 sudo，也不修改系统的全局 npm 目录。

```bash
pi="$PWD/../pi-agent/npm-global"
mkdir -p "$pi" &&
npm install --prefix "$pi" --install-strategy=nested --ignore-scripts --no-save --package-lock=false @earendil-works/pi-coding-agent@1.6.0 &&
test -f "$pi/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js" &&
HARNESS_DATA_ROOT="$HOME/vernier-r18/data" node src/cli.ts workbench
```

在同一台电脑的浏览器里打开终端打印的本机地址。链接含有会话凭证，请勿转发。先确认页面能打开，再按需配置模型。按 `Ctrl+C` 停止服务。再次启动时在仓库目录运行 `HARNESS_DATA_ROOT="$HOME/vernier-r18/data" node src/cli.ts workbench`。

用独立目录运行离线测试，检查 Bash 权限、需求记录、命令调度和用量统计。Linux 实机结果待验证。

```bash
(
  export HARNESS_DATA_ROOT="$HOME/vernier-r18/test-data"
  export HARNESS_TRUTINA_OFFLINE=1 HARNESS_MAGPIE_URL=http://127.0.0.1:1
  export TMPDIR="$HARNESS_DATA_ROOT/tmp"
  mkdir -p "$TMPDIR" &&
  node --test tests/chat/permissions-linux.test.ts tests/chat/ledger.test.ts tests/chat/supervisor-plan.test.ts tests/chat/usage.test.ts
)
```

### Windows 工作台

发布包使用 0.1.15。仓库保留与离线工具固定摘要一致的开发配方 0.1.0，直接运行源码不会变更已安装的桌面版。

开发环境需要 Node.js 24.16 或更高版本、npm 和 Git。在 Windows PowerShell 中进入一个新的、可写的非系统盘目录，执行以下命令。

```powershell
git clone --branch codex/vernier-r17-windows https://github.com/Apageoflove/vernier.git
Set-Location vernier
npm install --global --prefix "..\pi-agent\npm-global" --ignore-scripts "@earendil-works/pi-coding-agent@1.6.0"
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local"
node src/cli.ts workbench
```

用浏览器打开终端输出的本机链接。链接包含会话凭证，请勿分享。按 `Ctrl+C` 停止服务。

后端从仓库旁的 `pi-agent\npm-global` 加载 Pi。前端构建产物已提交到 `workbench/`，修改 Svelte 组件后才需要重新构建。

### 测试

在仓库根目录运行以下命令，检查会话恢复、技能导入和工作台脚本加载。

```powershell
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local\tests"
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $env:HARNESS_DATA_ROOT "tmp"
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
node --test tests/chat/idle-resume.test.ts tests/chat/github-skill.test.ts tests/workbench/frontend-syntax.test.ts
```

更多构建选项和测试依赖见[代码导读](docs/trutina-current-guide.md)。

## 许可

项目采用 [Apache License 2.0](LICENSE)。第三方组件的来源和许可见 [NOTICE](NOTICE)。
