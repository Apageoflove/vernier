# VERNIER R19 原生预览

桌面与命令行共用一个 Rust 任务循环和独立 SQLite 数据库。运行不需要 Node、Electron、旧服务或本地监听端口。需要可用的 OpenAI Chat Completions 兼容网关才能对话。Linux x86_64 图形入口需要可用的显示器和 OpenGL，命令行可以在无桌面环境运行。

## 上手

解压后在可信的非敏感样例项目中运行以下命令。将路径改为本机实际位置。不要用系统目录、整个主目录或应用安装目录作项目。

~~~sh
export VERNIER_PROJECT="$HOME/example-project"
export VERNIER_HOME="$HOME/.local/share/vernier-native"
export VERNIER_BASE_URL="http://127.0.0.1:3425/v1"
./vernier gui
./vernier-cli models
./vernier-cli ask "$MODEL_ID" "你好"
./vernier-cli sessions
./vernier-cli --help
~~~

目录由网关动态提供。把目录里可用的模型 ID 赋给 MODEL_ID。需要凭证的网关可在启动环境设置 VERNIER_API_KEY，请勿把密钥写进地址或命令行参数。桌面版点击刷新模型后选择。自定义网关会接收对话和经确认的文件。仅在可信环境使用，项目不能包含应用数据目录。敏感信息请勿放入聊天、笔记、日志或导出文件。数据库和导出文字未加密。

- 默认只对话。启用文件工具后，每次读取或写入都需确认。命令行传入 --tools 时要求交互终端。支持单层目录、UTF-8 文件、文件内搜索、精确替换和写入。每个文件上限 256 KiB。不执行任意命令。
- 改动时会重新检查原内容并写后回读。产物库保留文件前后版本，支持最近 100 条中已有文件的撤销。新建文件不自动删除。无法防御恶意并发替换本机文件，写入前应备份项目。
- 右击会话标题可复制 ID、置顶、归档、导出和预览交接。交接包含原始目标及最近轮次的限长节选，发送前可编辑。设置页可导入旧版 zhiheng-chat-text-v1 文字记录，工具授权和密钥不会一并导入。
- 完成仅表示本轮生成已结束。写入后没有执行项目检查时单独提示。审批拒绝、网关错误、输出中断和达到预算有不同状态。停止会等待当前网络读取返回。

图片标注可选择本地 PNG 或 JPEG 进行多处框选。只引用文字时不传图片。附图时只发送选区，需网关与模型支持图片输入。操作系统释放进程锁后，应用下次打开时将未完成轮次标成中断，避免自动重放文件写入。

## 构建

在仓库 rust 目录运行 cargo build --locked -p vernier-native --release。仅命令行可加 --no-default-features。测试运行 cargo test --locked -p vernier-native。中文界面支持 VERNIER_FONT，或把 NotoSansSC.ttf 与可执行文件放在一起。Linux 也会查找常用系统中文字体。分发包内字体使用 SIL Open Font License，见 OFL.txt。

## 迁移范围

本分支保留旧版源码和回归基线。原生版尚未覆盖旧版的插件市场、完整知识索引、浏览器工作台、终端沙箱、多代理调度、自动化、全协议路由和所有历史数据。请保留原数据与可运行版本。不可直接替代生产版本。
