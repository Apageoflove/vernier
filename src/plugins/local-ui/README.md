# 本地页面与窗口辅助

[返回 VERNIER](../../../README.md) · [打开样页源码](demo.html) · [运行测试](#运行测试)

在 `main` 分支的工作台里，点左侧的 **Modules** 打开插件市场。R17 中文界面里，这个按钮叫 **插件**。想看一份 HTML 草稿，搜 **本地页面辅助**。想读写记事本里的文字，搜 **选定窗口辅助**。每张卡片单独授权，关掉对应的面板就能停止。

第一次用，建议拿随附的样页试一遍。它只有一个标题输入框和一个复选框，不需要账号。

## 试读本地样页

本机需要带 Tk 的 Python 3、Python 版 Playwright 和 Chromium。工作台找不到它们时，可在启动前用 `HARNESS_PYTHON` 指定 Python 解释器，用 `HARNESS_LOCAL_UI_CHROMIUM` 指定 Chromium headless shell 的可执行文件。

1. 展开 **本地页面辅助**，点 **信任并安装**。卡片显示「已启用」后，点 **授权本地样页 5 分钟**，保持弹出的面板打开。
2. 点 **发现授权工具**，列表里应能看到 `page_screenshot`。再点 **读取授权页面**，在返回的内容里找 `Title` 和 `Reviewed`。
3. 点 **查看授权页面截图**，对照一下输入框和复选框的位置。
4. 点 **撤销本次授权**。截图会从卡片里消失，旧连接也会失效。想再试一次，重新授权即可。

换成自己的文件时，点 **选择本地 HTML 授权**。只接受单个 `.html` 或 `.htm` 文件，最大 2,000,000 字节。页面在临时浏览器里打开，脚本、外部资源、Service Worker 和表单提交均被禁用。如果打开后只剩空白，先检查正文是否依赖 JavaScript。

### 填写成功，表单发出去了吗？

没有。`page_fill` 改的是临时页面里的值，不会写回原文件。`page_click` 可以勾选 `Reviewed`，遇到原生提交按钮会拦住这次点击。

| 操作 | 返回的 `status` | `submission` |
| --- | --- | --- |
| 填写草稿 | `draft_filled` | `not_started` |
| 点击普通控件 | `control_clicked` | `not_started` |
| 点击表单提交控件 | `submission_blocked` | `not_started` |
| 执行时出错 | `action_failed` | `unconfirmed` |

这两个工具都把 JSON 写在 MCP 响应的 `content[0].text` 里。最后两种情况还会返回 `isError: true`。遇到超时，先重读页面确认当前状态，尤其别把刚勾上的复选框又点回去。

## 选定一个编辑器窗口

桌面操作会改动编辑器里的文字。第一次请新建一份空白文档。安装 **选定窗口辅助** 后，点 **打开窗口授权面板**，把光标放进编辑区，再按对应的快捷键。

| 系统 | 支持的窗口 | 选定窗口 |
| --- | --- | --- |
| Windows | 系统记事本，窗口里只有一个可见、可编辑的多行文本控件 | <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>F8</kbd> |
| Linux X11 | gedit 或 Mousepad 的多行编辑区 | <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>8</kbd> |

**看一眼面板上的窗口标题。** 每次读取或插入文字前，插件都会重新检查目标。切换窗口、另存为或标题变化后，如果操作被拒绝，请回到编辑器重新选定。终端、系统提权提示和工作台的审批窗口都不能选。

要立即停止，按 <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Esc</kbd>，也可以点面板上的 **立即停止**。系统快捷键被占用时，桌面服务不会启动。

<details>
<summary><strong>系统依赖与单独启动面板</strong></summary>

- **Windows**　窗口操作依赖 pywin32 和 psutil。此前在 Windows 上验证过的版本为 Playwright 1.58.0、pywin32 308、psutil 5.9.0。
- **Linux**　图形面板需要 Tk。选定窗口还需要 X11、EWMH、AT-SPI、`python3-pyatspi` 和 `python3-xlib`。只识别 `/usr/bin/gedit` 和 `/usr/bin/mousepad`，暂不支持原生 Wayland 桌面。

在图形会话里进入本目录，运行下面任意一条命令即可。Linux 上可将 `python` 换成 `python3`。要指定浏览器，请在第一条命令后追加 `--chromium` 和可执行文件的完整路径。

```sh
python -B panel.py --page demo.html --minutes 5
python -B panel.py --desktop
```

单独启动适合检查面板和依赖。要在工作台里调用工具，请从插件卡片授权。

</details>

<details>
<summary><strong>哪段代码控制授权？</strong></summary>

[catalog-entries.ts](catalog-entries.ts) 注册两张卡片。[sessions.ts](sessions.ts) 启动 [Python 面板](panel.py)，通过匿名管道接收本次连接信息。每个面板使用随机的 IPv4 回环端口和临时 Bearer 令牌，有效期为 1 到 10 分钟。工作台界面只拿到授权版本号和工具结果。

已有主会话时，授权只对当前会话有效。从空白工作台发起的授权只能在工作台使用。关闭面板、到期、停用或卸载插件都会结束相应授权。要查工具调用和返回值，见 [MCP 宿主](../../chat/mcp-host.ts)、[消息处理](transport.py)和[页面操作](local_page.py)。

</details>

## 运行测试

以下命令从仓库根目录运行。先按[源码说明](../../../README.md#从源码运行)准备 Node.js 和 Pi，并将 `HARNESS_LOCAL_UI_CHROMIUM` 设为本机 headless shell 的完整路径。

**检查页面和 Windows 窗口。** 在 PowerShell 中执行。窗口测试会短暂打开两个测试窗口，只适用于 Windows。

```powershell
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local\ui-tests"
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $env:HARNESS_DATA_ROOT "tmp"
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
python -B src/plugins/local-ui/smoke-browser.py --chromium "$env:HARNESS_LOCAL_UI_CHROMIUM"
python -B src/plugins/local-ui/smoke-windows.py
```

- [页面测试](smoke-browser.py)会新建带提交按钮的临时表单，检查上表四种结果。最后应看到 `receiver POST count = 0`。
- [窗口测试](smoke-windows.py)在自己的窗口中读写文字，模拟前台窗口和记事本路径。真实记事本、物理按键和 Linux X11 窗口选择仍需在对应桌面上手动验证。

### 检查工作台里的两个入口

[local-ui-live.mjs](../../../tests/plugins/local-ui-live.mjs) 还沿用旧界面里的「设置 → 插件市场」，直接运行会在隐藏的标题处超时。手动复查时从左侧 **Modules** 进入即可。

如果要在本地适配这份测试，改动集中在两处。打开市场时点 `#btn-plugins`。安装后等卡片显示「已启用」，只有卡片处于折叠状态时才点标题。随后检查样页截图、撤销后的旧连接和授权令牌。窗口辅助只测到工具发现和撤销。

这份测试另需 Node 版 Playwright。`HARNESS_PLAYWRIGHT_ROOT` 应指向 `playwright/` 的上级目录，`playwright/node_modules/` 下要有 `@playwright/test` 和 `playwright`。调整入口后，在上面的 PowerShell 窗口运行 `node tests/plugins/local-ui-live.mjs`。
