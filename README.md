<p align="center">
  <img src="desktop/assets/icon.png" width="80" height="80" alt="">
</p>
<h1 align="center">VERNIER</h1>
<p align="center">
  和模型一起写代码的本地工作台。<br>
  随时回看每一轮的改动和测试输出。
</p>
<p align="center">
  <strong><a href="https://github.com/Apageoflove/vernier/releases/download/v0.1.15-r17-windows/VERNIER-Windows-x64-R17.zip">下载 Windows x64 便携版 · R17</a></strong><br>
  <a href="https://github.com/Apageoflove/vernier/releases/download/v0.1.15-r17-windows/VERNIER-Windows-x64-R17.zip.sha256">SHA-256</a>
  &nbsp;·&nbsp; <a href="https://github.com/Apageoflove/vernier/releases/tag/v0.1.15-r17-windows">发行说明</a>
  &nbsp;·&nbsp; <a href="https://github.com/Apageoflove/vernier/releases/tag/v0.1.17-r18.1-linux">Linux 预发布版</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/workbench-r17-dark.png">
  <img src="docs/workbench-r17-light.png" width="100%" alt="VERNIER R17 新对话窗口，左下角是设置，输入框上方可选择项目文件夹">
</picture>

## 第一次打开

1. **解压整个 ZIP。** [核对校验值](docs/release-r17.md)后，解压到一个新的可写目录，双击 `VERNIER.exe`。请把旁边的 DLL 和 `resources` 文件夹留在原处。
2. **接入自己的模型。** 在左下角打开 **设置 → 模型**，找到 **自定义服务商**，点 **添加服务商**。填好服务地址和所需的 API Key，再选默认模型。可以用 OpenAI 兼容接口、Anthropic、DeepSeek 或本机 Ollama。
3. **打开项目。** 点 **选择项目文件夹**，选一个熟悉的仓库。第一次用，建议把权限设为 **询问**。

桌面包自带运行环境，模型和额度需要自己准备。使用云端模型时，服务商会收到对话和请求中包含的代码。使用本机 Magpie 时，工作台默认从 `http://127.0.0.1:3425` 读取模型列表。

## 从一个小改动开始

假设导出的 CSV 在表头下面多了一行空白。先让模型找出写文件的那几行代码。

> 找到写 CSV 的地方，告诉我表头和第一条数据分别在哪儿写入。先别改文件。

确认位置后，在同一段对话里接着说。

> 加一个能复现空行的测试。先跑一次，看它怎么失败，再修好它，重跑同一个测试。

展开这一轮的执行记录，看看同一个测试有没有从失败变成通过。再打开文件差异，检查表头和第一条数据之间究竟删掉了什么。要撤销改动，先核对范围和冲突。使用 Git 工作树和部分撤销功能需要安装 Git。

> **R17 已知问题**　有时单个文件已经写好，任务仍显示「未完成」。先打开文件看一眼，免得重复执行。

<details>
<summary><strong>查历史、看用量，或单独问 Bot</strong></summary>

- **找某一次修改**　从会话索引回到那一轮。任务图能看到前后几轮的关系，也会列出已登记的工作树。
- **查模型和用量**　打开「中台」（Console）查看工具调用和用量。选了 Auto，可以展开运行说明查看选用模型的原因。界面显示的是估算费用，实际扣费以服务商账单为准。
- **单独问 Bot**　在编程窗口右侧打开 Bot，它可以单独选模型。要请另一个角色审查改动，在对话里用 `@subagent:review`。
- **保存项目约定**　反复用到的约定可以写进 `.harness/rules.md`，项目专用角色放在 `.harness/agents/`。

</details>

## 下载与升级

从系统托盘退出 VERNIER，确认数据目录后再备份。便携版默认放在程序旁的 `trutina-data`，改过位置的以实际目录为准。新版请解压到新目录，避免两个实例同时写同一份数据。

| 版本 | 下载与说明 |
| --- | --- |
| Windows x64 · **R17**（0.1.15） | [便携包与校验文件](https://github.com/Apageoflove/vernier/releases/tag/v0.1.15-r17-windows) · [升级步骤与测试记录](docs/release-r17.md) |
| Linux x86_64 · R18.1 预发布 | [安装方式、系统要求与校验值](https://github.com/Apageoflove/vernier/releases/tag/v0.1.17-r18.1-linux) |
| 早期版本 | [Windows 0.1.0](https://github.com/Apageoflove/vernier/releases/tag/v0.1.0) · [Linux R2](https://github.com/Apageoflove/vernier/releases/tag/v0.1.1-r2-linux) · [全部版本](https://github.com/Apageoflove/vernier/releases) |

## 从源码运行

**`main` 保留的是 0.1.0 的代码。** 要运行 Windows R17 对应的源码，请检出 [R17 发布标签](https://github.com/Apageoflove/vernier/tree/v0.1.15-r17-windows)。历史回归会读取旧提交，需要完整克隆。GitHub 下载的源码压缩包不含这些记录。

准备 Git、Node.js 24.16 或更高版本和 npm。在一个空的可写目录中打开 PowerShell，运行下面的命令。它会启动浏览器版工作台。

```powershell
git clone --branch v0.1.15-r17-windows https://github.com/Apageoflove/vernier.git vernier-r17
Set-Location vernier-r17
npm install --global --prefix "..\pi-agent\npm-global" --ignore-scripts "@earendil-works/pi-coding-agent@1.6.0"
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local"
node src/cli.ts workbench
```

打开终端打印的本机地址。链接里有会话凭证，请勿转发。按 <kbd>Ctrl</kbd> + <kbd>C</kbd> 停止服务。Pi 安装在仓库旁的 `pi-agent\npm-global`，移动仓库时请保留这个相对位置。

<details>
<summary><strong>运行 main 分支和基础测试</strong></summary>

克隆时去掉 `--branch v0.1.15-r17-windows`，将目录名 `vernier-r17` 换成 `vernier`。安装 Pi 的命令相同。前端已构建好，修改 Svelte 组件后才需要[重新构建](docs/trutina-current-guide.md)。

在仓库根目录另开一个 PowerShell 窗口，检查会话恢复、技能导入和工作台脚本加载。测试使用独立目录，不需要模型密钥。

```powershell
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local\tests"
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $env:HARNESS_DATA_ROOT "tmp"
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
node --test tests/chat/idle-resume.test.ts tests/chat/github-skill.test.ts tests/workbench/frontend-syntax.test.ts
```

</details>

- **R17**　[架构](docs/architecture.md) · [开发指南](https://github.com/Apageoflove/vernier/blob/v0.1.15-r17-windows/docs/trutina-current-guide.md) · [历史回归](https://github.com/Apageoflove/vernier/blob/v0.1.15-r17-windows/scripts/eval/README.md) · [源码审阅](https://github.com/Apageoflove/vernier/pull/6)
- **main**　[代码导读](docs/trutina-current-guide.md) · [提示词评测](scripts/eval/README.md) · [本地页面与窗口辅助](src/plugins/local-ui/README.md)

---

[反馈问题](https://github.com/Apageoflove/vernier/issues) · [私下报告安全问题](SECURITY.md) · [Apache 2.0](LICENSE) · [第三方许可](NOTICE)
