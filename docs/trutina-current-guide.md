# 默认分支代码导读

Windows R17 包和默认分支的版本不同。使用预览版请查看 [R17 开发指南](https://github.com/Apageoflove/vernier/blob/c77651ea4a5858b9961a29a4729e213c1575c980/docs/trutina-current-guide.md)、[架构与验收手册](architecture.md) 及[发行说明](release-r17.md)。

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
