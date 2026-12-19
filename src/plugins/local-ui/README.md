# 本地 UI 辅助

`panel.py` 是用户在图形会话中直接启动的授权面板。每次随机分配 IPv4 回环端口和 Bearer 令牌，允许 1–10 分钟访问。关闭窗口、停止或到期后必须重新启动。浏览器和桌面分别启动，计时与目标均由面板掌管。

## 工作台入口

打开 **设置 → 插件市场 → 本地页面辅助 → 信任并安装**，再展开卡片，点击 **授权本地样页 5 分钟** 或 **选择本地 HTML 授权**。点击 **读取授权页面** 可经 MCP host 读取页面；**发现授权工具** 列出可用工具。**撤销本次授权** 会关闭面板服务，旧连接随即失效。已有主会话时授权绑定到当前会话；空白工作台的授权仅用于工作台操作。桌面入口位于同一市场的 **选定窗口辅助** 卡片。

授权凭证经子进程匿名管道传入宿主内存。工作台接收授权版本号与工具结果。插件持久化目录只保存安装、启停状态及其版本。本机 Python 需安装下述运行依赖；`HARNESS_LOCAL_UI_CHROMIUM` 可指定已安装的 headless shell。

`--page` 可指定用户选定的单文件 HTML（最大 2 MB）。建议使用 Playwright 配套的 Chromium headless shell。独立临时配置随进程关闭，内存中模拟文档响应，禁用页面脚本、子资源网络、表单提交和 Service Worker。支持按角色及标签填写、点击、读取无障碍树、返回视口 JPEG。组件无遥测上报接口，启动时关闭后台网络，并将浏览器网络代理指向不可用的回环端口。页面预览仅适用于独立静态文档。

桌面用户将文本编辑器置于前台，在 Linux X11 按 **Ctrl+Alt+8**，在 Windows 按 **Ctrl+Alt+F8** 选定，面板显示其标题。每次读文档或插入文本都复查目标，文档标题或焦点变更后需要重新确认。Windows 支持系统记事本中唯一可见且可编辑的多行普通文本控件。标题、进程身份、控件、顶层窗口和前台条件共同约束操作。Trutina 主窗口、审批窗口、终端和 UAC 均不在可选范围。按 **Ctrl+Alt+Esc** 结束桌面授权，或点击面板停止按钮。快捷键注册失败会阻止服务启动。

## Linux 入口和运行依赖

Linux 同样可运行 `python3 -B panel.py --page demo.html --chromium /path/to/chrome-headless-shell`。图形面板需要 Tk。`python3 -B panel.py --desktop` 需要 X11、EWMH、AT-SPI、系统 `python3-pyatspi` 和 `python3-xlib`，目标为 `/usr/bin/gedit` 或 `/usr/bin/mousepad` 中获得焦点的多行可编辑文本。Wayland 原生桌面尚未接入。

使用环境已安装的 Python/Tk、Playwright（Apache-2.0）、Windows pywin32（PSF/BSD 类许可）与 psutil（BSD-3-Clause）。Linux 桌面通过系统的 pyatspi 与 python-xlib（LGPL 系列）访问系统服务。没有随插件复制第三方二进制。Windows 本机验证版本为 Playwright 1.58.0、pywin32 308、psutil 5.9.0。

## 宿主集成

内置 catalog 加载 `catalog-entries.ts` 的 browser、computer 卡片。市场服务通过 `sessions.ts` 管理子进程和会话授权，通过现有 `McpHost.run` 执行发现、预览及已审批的聊天工具调用。停止、到期或面板关闭会终止该授权。卸载或停用插件会清除该插件的面板。桌面安装包现有资源规则覆盖此目录及工作台界面。

## 操作回执

`page_fill`、`page_click` 返回的 MCP 文本内容是 JSON。`draft_filled` 表示页面内已填写草稿，`control_clicked` 表示普通控件已点击，两者的 `submission` 均为 `not_started`。点击原生表单提交控件返回 `isError: true`、`submission_blocked` 和 `not_started`。操作执行异常返回 `isError: true`、`action_failed` 和 `unconfirmed`。当前隔离页面没有发起提交或确认服务收件的能力。

`smoke-browser.py` 生成本地表单，经真实面板和 MCP host 核对四种回执、填写后的快照和勾选状态，并断言独立回环接收器的 POST 计数为零。

## 最小回归

Windows 在上述环境运行 `python -B smoke-browser.py --chromium <headless-shell绝对路径>` 和 `python -B smoke-windows.py`。浏览器测试使用真实授权面板、现有 MCP host 以及随附的无账号 HTML。Windows 原生测试仅创建并销毁自己的两个窗口，注入模拟前台与系统记事本路径，真实执行文本控件读写、注册系统热键、向自己的热键窗口投递停止消息并测试到期。物理按键和真实用户记事本未验收。Linux 的源码已做语法检查，尚待在图形会话复跑浏览器用例并人工验收 X11 窗口选择、停止和撤销。

在项目根目录加载 `F:\harness\tools\env.ps1` 并将 `HARNESS_LOCAL_UI_CHROMIUM` 指向测试用 headless shell，运行 `node tests/plugins/local-ui-live.mjs`。Windows 实测经过工作台设置和插件市场，验证两个入口、样页快照、撤销后旧端点与旧版本拒绝访问，并检查实际面板令牌没有出现在浏览器 DOM、存储、控制台、市场 API 响应及测试运行目录。模型目录、聊天会话列表和事件源使用离线替身。桌面卡片实测至工具发现与撤销，真实用户窗口和账号未参与。Linux X11 图形验收仍待复跑。
