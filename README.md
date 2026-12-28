# VERNIER

VERNIER 是一款本地编程工作台。你可以在对话里追踪一项任务的多轮修改，查看子代理的工作和文件差异，核对工具调用、用量与验收结果。

## 选择版本

|平台|下载|说明|
|---|---|---|
|Windows x64 预览版 **R18.1 · 0.1.18**|[下载 ZIP](https://github.com/Apageoflove/vernier/releases/download/v0.1.18-r18.1-windows/VERNIER-Windows-x64-R18.1.zip) · [SHA-256](https://github.com/Apageoflove/vernier/releases/download/v0.1.18-r18.1-windows/VERNIER-Windows-x64-R18.1.zip.sha256)|[发行记录](https://github.com/Apageoflove/vernier/releases/tag/v0.1.18-r18.1-windows) · [对应源码](https://github.com/Apageoflove/vernier/tree/6657e2fc67ff787627ebdbe42d345a6c86501829)|
|Windows x64 稳定版|[下载 ZIP](https://github.com/Apageoflove/vernier/releases/latest/download/VERNIER-Windows-x64.zip)|[稳定版说明](https://github.com/Apageoflove/vernier/releases/latest) · 默认分支保留稳定版代码|
|Linux x64 测试版 R2|[下载 tar.gz](https://github.com/Apageoflove/vernier/releases/download/v0.1.1-r2-linux/VERNIER-Linux-x64.tar.gz)|[安装和已知限制](https://github.com/Apageoflove/vernier/releases/tag/v0.1.1-r2-linux)|

## Windows R18.1 更新

在会话菜单中选择「在新会话中接续」，可以先核对目标、修正和检查记录，再继续工作。文字和图片都支持添加标注。简单的单文件写入会核对工具回执与实际文件，修正文件已保存却显示未完成的问题。

Windows 预览版使用 Rust 加速长对话裁剪、分段续写和记忆向量计算。如需回退，请先从托盘退出，再运行 `VERNIER.exe --vernier-typescript`。升级前请备份实际数据目录，将完整 ZIP 解压到新目录。

[本版验证结果和已知限制](https://github.com/Apageoflove/vernier/releases/tag/v0.1.18-r18.1-windows) · [源码审阅](https://github.com/Apageoflove/vernier/pull/15) · [下载旧版 R17](https://github.com/Apageoflove/vernier/releases/tag/v0.1.15-r17-windows)

## R17 更新

在编程窗口使用独立的 Bot 主模型。按会话索引回到历史轮次，查看同一会话与已登记工作树的任务图。完成后展开执行过程，核对模型选择、用量和文件变更。可直接调整字号与界面语言，预览交付物并保存副本。

Auto 会检查服务商开放范围、额度和授权。跨来源接力、外部检索和执行工具仍有各自的权限边界。预览版没有附带模型、密钥或服务额度。

[完整技术架构与验收手册](docs/architecture.md) · [升级及核验](docs/release-r17.md) · [R17 开发指南](https://github.com/Apageoflove/vernier/blob/c77651ea4a5858b9961a29a4729e213c1575c980/docs/trutina-current-guide.md) · [历史回归](https://github.com/Apageoflove/vernier/blob/c77651ea4a5858b9961a29a4729e213c1575c980/scripts/eval/README.md) · [源码审阅](https://github.com/Apageoflove/vernier/pull/6) · [反馈问题](https://github.com/Apageoflove/vernier/issues)

![VERNIER 桌面工作台，左侧为项目和会话列表，右侧为当前对话](docs/workbench.png)

## 快速开始

1. 按上表选择预览版或稳定版，核对下载文件，将整个压缩包解压到可写目录。建议使用短路径，例如 `D:\Apps`。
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

如需 R18.1，请使用下列命令检出发布标签，按 [R18.1 说明](https://github.com/Apageoflove/vernier/blob/6657e2fc67ff787627ebdbe42d345a6c86501829/README.md) 准备依赖。要运行历史对照，请保留完整 Git 历史。

```powershell
git clone --branch v0.1.18-r18.1-windows https://github.com/Apageoflove/vernier.git vernier-r18.1
```

### 默认分支的稳定版

开发环境需要 Node.js 24.16 或更高版本、npm 和 Git。在 Windows PowerShell 中进入一个新的、可写的非系统盘目录，执行以下命令。

```powershell
git clone https://github.com/Apageoflove/vernier.git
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
