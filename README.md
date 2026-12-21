# VERNIER

把编程对话、文件改动和命令输出放在同一个工作台里。关掉窗口再回来，选中项目和上次的对话，就能接着看哪一步跑过、改了什么、还有什么没做。

**[下载 Windows 免安装版（x64）](https://github.com/Apageoflove/vernier/releases/latest/download/VERNIER-Windows-x64.zip)** · [版本说明和校验值](https://github.com/Apageoflove/vernier/releases/latest) · [代码导读](docs/trutina-current-guide.md)

下载后先把整个 ZIP 解压到可写目录，再双击 `VERNIER.exe`。启动无需另装 Node.js、npm 或 Git。请保留旁边的 `resources` 文件夹和 DLL。Git 工作树和部分撤销功能需要本机安装 Git。

首次使用请在设置里添加模型服务，或连接本机 Magpie。压缩包不含模型权重和 API 密钥。关闭窗口后程序可能留在托盘，右键托盘图标可完全退出。

![VERNIER 在新建工作区中的初始界面](docs/workbench.png)

## 从一个小任务开始

选一个有 Git 记录的项目，在设置里接入模型。第一次运行可以先把权限调到“询问”，试试这条消息。

> 找出这个项目里解析命令行参数的地方。列出缺少参数时的行为和对应测试，先别改文件。

点开工具记录可以看它读了哪些文件、执行了哪些命令。确认方案后，让它补一个边界用例，再从变更面板逐个检查文件。想知道模型在什么地方花了时间和额度，可以打开这轮的运行明细。服务商没有给出价格时，配置单价后可以看估算值。

长任务可以先在任务图里检查分工。在输入框里用 `@subagent:debug` 排查原因，用 `@subagent:review` 审查改动。子任务会单独调用模型。

## 从源码运行工作台

准备 Node.js 24.16 或更高版本、npm 和 Git。打开 PowerShell，进入一个新的、可写的非系统盘目录。

```powershell
git clone https://github.com/Apageoflove/vernier.git
Set-Location vernier
npm install --global --prefix "..\pi-agent\npm-global" --ignore-scripts "@earendil-works/pi-coding-agent@1.6.0"
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local"
node src/cli.ts workbench
```

打开终端打印的本机链接。链接里有访问凭证，请勿转发或截屏分享。按 Ctrl+C 停止工作台。下次在新终端启动时，重新执行最后两行即可。

- Pi 安装在仓库旁边的 `pi-agent\npm-global`。保留这层目录，后端按相对路径加载它。使用 GitHub 的 Source code 压缩包时，先进入解压出的仓库目录，从安装 Pi 那一行开始执行。
- 初次打开显示“暂无可用模型”时，进入模型设置，填写自己的服务地址和凭证。使用本机 Magpie 时，默认读取 `http://127.0.0.1:3425`。
- 工作台在本机运行。对话和文件片段可能发给选定的模型服务，听写会向配置的语音服务发送音频。只在受信任的项目中启用命令执行和插件。
- [桌面开发、界面构建与向量检索](docs/trutina-current-guide.md)另有依赖。

## 许可

项目原创部分采用 [Apache License 2.0](LICENSE)。随附组件和改编内容保留各自的[版权与许可说明](NOTICE)。
