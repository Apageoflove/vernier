# VERNIER 代码导读

## R17 使用入口

|我想做什么|从哪里开始|要核对什么|
|---|---|---|
|配置模型|设置 → 模型 → 自定义服务商|先保存服务与协议，手动选择和允许 Auto 使用分别管理。网关只使用已开放的候选|
|查明选择原因|对话末尾的运行说明、Console 与用量记录|把主模型和各子任务分开看。套餐、免费、按量资格，健康度与实际费用分别核对|
|调字体或语言|侧栏 Aa，或设置 → 通用|字号可选 11 到 20 px。语言切换即时生效，Bot 可单独选主模型|
|继续较早的工作|任务图 → 查看旧轮，或通过会话索引跳转|核对工作树、登记的合并关系和当前活动节点。手动浏览后可再开启跟随|
|撤销或下载交付物|当前答复中的产物链接或撤销入口|先核对差异、快照和后续编辑，保存副本使用独立路径。外部服务的修改需另查|
|排查语音|设置 → 语音输入|区分握手、实际上传和剩余额度。连接通过不能证明免费额度可用|
|研究与校验|paper-research、evidence-audit 及本地核验适配器|证据须有可定位来源。工具可报告缺口，不能保证每条事实成立|
|不调用模型的日常工具|插件 → 周计划、番茄钟、磁盘占用|数据受当前配置隔离。目录统计在用户选定范围内执行|

[完整架构](architecture.md) · [R17 发行与核验](release-r17.md) · [离线回归和提示词评测](../scripts/eval/README.md)

## 运行前的边界

公开便携包使用内置分类图标。它不包含账号、密钥、模型权重、第三方执行器或开发机的历史目录。某些 Windows 命令需要可验证的隔离后端。全部权限仍受项目范围、显式拒绝和工具能力约束。外部搜索、语音和生成可能计费，先确认对应服务、预算和数据接收方。

普通 Auto 在每次分配时检查授权、资源与能力。历史成本与独立验收参与判断，不能用单次选择推导长期收益。自适应跨来源接力的宿主授权条件见架构第 5 至 8 节。R6 的默认行为只作版本沿革参考。

## 一条消息从哪里开始

在浏览器里发消息时，输入框由 `presentation/Composer.svelte` 渲染。工作台通过 `src/workbench/server.ts` 提供本机入口，`src/chat/http.ts` 处理会话请求。跟踪一轮执行可以从 `src/chat/engine.ts` 开始，模型目录和服务商配置见 `src/chat/models.ts`，权限判断见 `src/chat/permissions.ts`。

排查一次任务时，先确认会话和轮次，再查下面三处。

| 要查的内容 | 入口 |
| --- | --- |
| 哪些要求还没完成 | `src/chat/requirements-ledger.ts` |
| 哪一步使用了模型，输入和输出各有多少 | `src/phase2/usage-ledger.ts` |
| 界面如何汇总本轮的记录 | `presentation/session-receipts.ts` |

模型没有返回用量、没有可用单价、没有真正派发子任务，三者的含义不同。排查费用时先核对请求和币种，再看展示汇率。界面上的估价只能用来比较，实际支出以服务商账单为准。

## 本地依赖

工作台可以在没有模型的情况下启动。要发起推理，在设置里配置服务商，或启动本机 Magpie。默认网关为 `http://127.0.0.1:3425`，可用 `HARNESS_MAGPIE_URL` 指定其他地址。网关不可用时，先确认地址和端口，再检查已配置的模型列表。

本地向量检索另需模型和原生库。受信任的运行目录通过 `HARNESS_KNOWLEDGE_VECTOR_ROOT` 指定，目录下的 `model/` 存放模型和分词器，`node_modules/` 存放 ONNX Runtime 和分词器库。模型版本、文件大小、哈希和依赖版本见 `src/chat/knowledge-vector.ts`。精排模型单独配置，见 `src/chat/knowledge-rerank.ts`。公开仓库不带模型权重。

## 改界面

修改 `presentation/` 下的组件后，在仓库根目录运行以下命令。前两条安装锁定的开发依赖并生成资源，最后一条只比较文件内容。

```powershell
npm ci --prefix presentation --ignore-scripts
node scripts/build-presentation.mjs
node scripts/build-presentation.mjs --check
```

`workbench/` 同时包含手写脚本和构建输出。请从 Svelte 源文件修改 `presentation.js`、`workspace.js` 和同名 CSS。插件列表用内置分类图标，公开源码不附带各服务的商标图片。

## Windows 桌面端

用与工作台相同的 Node 和 Pi 目录，在仓库根目录执行 `npm ci --prefix desktop` 和 `npm start --prefix desktop`。开发模式使用 `desktop/.dev-data`，也可以事先设置 `HARNESS_DESKTOP_DEV_DATA`。安装器、旧版本升级和快照恢复依赖特定目录及签名检查，无法通过开发模式验证。

部分文件和包名保留 Trutina，便于沿用现有的数据格式和工具。不要把开发运行目录指向正在使用的桌面数据目录。

## 运行一组基础测试

从仓库根目录运行，使用独立的测试数据目录。以下检查覆盖模型选择、工作台脚本加载、会话恢复和 GitHub 技能导入，不需要模型密钥。

```powershell
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local\tests"
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $env:HARNESS_DATA_ROOT "tmp"
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
node --test tests/m1/model-id-guard.test.ts tests/workbench/frontend-syntax.test.ts tests/chat/idle-resume.test.ts tests/chat/github-skill.test.ts
```

完整回归还依赖本地浏览器、向量运行库、Windows 隔离工具、文件链接权限和特定磁盘布局。请先检查测试中的固定路径。不要直接在个人工作目录里运行快照恢复、安装或升级脚本。

Windows 的内存索引监视器只附源码。在已配置 Roslyn 的开发者终端中，可从仓库根目录运行下列命令。没有监视器时索引会重新核对文件。

```powershell
csc /deterministic+ /optimize+ /target:exe /platform:anycpu /out:src\chat\memory-index-notify.exe src\chat\memory-index-notify.cs
```

旧安装器会验证 `desktop/package-lock.json` 的完整哈希，因此这份锁文件保留了生成时的 `UNLICENSED` 元数据。当前源代码的许可见根目录 `LICENSE` 与 `NOTICE`。

## R6 直连与额度（历史记录）

在桌面设置的模型页可以导入自定义服务商并手动选择。模型名保留供应商后面的完整路径。改动服务地址或接口协议后需要重新填写密钥。旧授权不能用于新连接。首次测试建议选询问权限，在独立目录中打开预览版。

桌面默认 Auto 保持原行为。直接使用自定义模型不要求启用自动接力。宿主需要完全关闭网关目录与健康探测时，可以为 `createChatStack` 传入第四个参数 `{ directOnly: true }`。使用动态发现时，`refreshImports` 可按宿主提供的目录范围刷新。仅保存服务不会授权把用户项目自动交给其他接收端。

受控路由在任务边界评估复杂度、上下文、历史验收、缓存、交接及返工成本。影子观察不多发推理请求。主线试用还需宿主签发绑定会话、项目、正文摘要、请求 ID、模型、价格及额度的许可。独立额度、共享资金池、凭据和服务可以分别隔离。接力需要明确的目的端授权。发生拒绝后，单靠 HTTP 错误码不能认定零消费。未决费用和写入必须先核实。

预览版的 Windows 文件版本与打包时的应用版本为 0.1.2，目录内的 VERNIER-BUILD.json 记录源码提交。公共源码保留原有本地构建配方及锁文件。自动路由的实际通过率、速度和最终账单需要另做真实配对验证。

可从 `tests/chat/direct-stack.test.ts` 查看完整宿主接入例子，协议、计费和拒绝边界见 `tests/chat/direct-engine.test.ts` 和 `tests/chat/direct-route.test.ts`。测试中的服务运行在本机回环端口。
