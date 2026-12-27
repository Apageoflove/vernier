/* Translate only application-owned labels. Never walk transcripts, files, user input, or model output. */
(() => {
  const H=window.H;
  const labels=new Map(`设置|Settings
偏好设置|Preferences
模型与执行|Models & execution
知识与自动化|Knowledge & automation
扩展|Extensions
系统|System
网页|Web
前进|Forward
后退|Back
重新载入|Reload
网页地址|Web address
关闭网页|Close page
https:// 或 localhost|https:// or localhost
搜索会话|Search chats
工作台|Workspace
插件|Plugins
产物库|Artifacts
打开网页预览|Open web preview
打开网页|Open page
打开项目开发服务或 HTTPS 网页|Preview a local server or an HTTPS page
浏览器打开 ↗|Open externally ↗
定位文件|Reveal in folder
下载副本|Save a copy
查看执行过程|Show steps
收起执行过程|Hide steps
查看执行过程与异常|Show steps and issues
通用|General
界面语言|Language
立即生效。不会翻译你的消息、文件或模型回复。|Changes take effect immediately. Messages, files, and model replies stay in their original language.
外观和输入习惯。|Choose how the workspace looks and how you send messages.
外观|Appearance
工作台视图|Workspace layout
切换到经典视图|Switch to classic view
切换到新版视图|Switch to the new layout
主题|Theme
跟随系统|System
深色|Dark
浅色|Light
主页动态背景|Home screen animation
界面字号|Text size
字体大小|Font size
恢复默认字号|Reset to default
常用字号|Font size presets
调整字号|Adjust text size
选择字号|Choose text size
字号预览|Text preview
调整到你觉得舒适的大小，松开滑块后自动保存。|Choose a comfortable size. Release the slider to save.
减小字号|Decrease font size
增大字号|Increase font size
小号|Small
标准|Standard
大号|Large
特大|Extra large
对话正文|Chat
代码|Code
已回答 · 未独立核验|Answered · Not independently verified
未交付 · 未验收|Not delivered · Awaiting verification
验收失败|Verification failed
已核验|Verified
审批/回答|Both
待回答|Reply
等你决定 · 待审批|Your decision · Approval requested
等你决定 · 待回答|Your decision · Reply requested
等你决定 · 待审批、待回答|Your decision · Approval and reply requested
输入|Input
发送方式|Send shortcut
Enter 发送，Shift+Enter 换行|Enter to send, Shift+Enter for a new line
Ctrl+Enter 发送，Enter 换行|Ctrl+Enter to send, Enter for a new line
运行中发送|While a task is running
引导：插入到当前运行中|Steer the current run
排队：本轮结束后再处理|Queue for the next turn
每次发送前仍可在输入框上方临时切换。|You can override this above the message box before sending.
引导时待批的操作|Pending approvals when steering
作废|Cancel
保留|Keep
作废会在引导送达前取消仍待确认的操作。选择保留后，原操作仍可点击。|Cancel withdraws pending requests before the new instructions arrive. Keep leaves them open for review.
对话与运行|Chats and runs
计划审批|Plan approval
用 /plan 建立只读计划，批准后再执行。|Use /plan to draft a read-only plan. Execution starts after approval.
定向澄清|Quick replies
点击澄清选项直接回答对应问题，保留输入框草稿。|Answer a clarification with one click without losing your draft.
会话状态|Chat status
显示会话当前的运行或待处理状态。|Show which chats are running or need attention.
队列条|Message queue
在输入框上方管理尚未消费的排队和引导消息。|Manage queued messages and pending instructions above the composer.
任务监视器|Run monitor
把待办面板切换为本轮运行记录。|Show activity for this turn in place of the task list.
专家卡片|Specialist cards
在同一张 SubAgent 卡片展开过程与报告，仅影响显示。|Show each specialist’s progress and report in a single card. This only affects the layout.
交付与审查|Delivery and review
本轮改动审查|Review changes
在轮次中打开该轮记录的文件差异。|Open a turn’s file changes directly from the conversation.
交付证据|Delivery evidence
在完成或中断的轮次中展开查看改动和验证记录。|Inspect changes and verification records for completed or interrupted turns.
用量|Usage
显示币种|Display currency
仅换算界面金额，≈ 表示换算或估算。汇率手动设置，CSV 保留原币。|Converted and estimated amounts are marked ≈. Set the exchange rate manually. CSV exports keep the original currency.
单轮预算（tokens）|Token budget per turn
0 表示关闭。达到预算后，下次请求前等待确认。已发出的请求可能超过预算。|Set to 0 for no limit. At the limit, new requests wait for approval. Requests already in flight may exceed the budget.
上下文|Context
提示词缓存分层|Layered prompt caching
分层构建普通对话的提示词。缓存读写量以轮次用量记录为准。|Build chat prompts in layers. See each turn’s usage for recorded cache reads and writes.
自动压缩上下文|Compact context automatically
接近上下文窗口上限时自动压缩旧内容。|Summarize earlier messages when the context window is nearly full.
触发阈值（%）|Compact at (%)
通用预设与恢复|General presets and restore
从已保存的外观、输入、预算和压缩设置创建。恢复前会列出差异，不包含权限、审批或密钥。|Save appearance, input, budget, and compaction preferences. Review changes before restoring. Permissions, approvals, and keys are excluded.
用已保存设置替换|Replace with saved settings
搜索设置|Search settings
关闭设置|Close settings
模型|Models
语音输入|Voice input
用量中心|Usage and costs
权限|Permissions
子代理|Subagents
最小化任务图|Minimize task graph
还原任务图|Restore task graph
回到子代理顶部|Jump to first step
跳到最新记录|Jump to latest step
回顶部|Back to top
到末尾|Go to end
任务图|Task graph
实时运行图|Live
手动编排并行图|Plan parallel work
跟随中|Following
跟随进度|Follow progress
回到最新|Go live
本会话|This chat
整个项目|Project
跟随最新轮次|Follow latest turn
最新轮次|Latest turn
回看轮次|Review a turn
全图概览|Overview
展开当前轮|Show turn details
同时展开此轮调用|Show calls alongside this turn
收起此轮调用|Collapse these calls
适应画布|Fit to view
只读回看|Read-only replay
返回实时|Go live
包含本项目其他会话与已登记的工作树|Include project chats and tracked worktrees
更早记录|Load earlier turns
监督策略|Supervision
学习与记忆|Learning and memory
技能|Skills
钩子|Hooks
定时任务|Schedules
机器人|Bots
存储|Storage
关于|About
插件与 MCP|Plugins and MCP
独立插件设置|Standalone plugins
已保存，外观或输入设置已更新。|Preferences saved.
已保存，后续操作使用新设置。|Saved. New actions will use these settings.
当前设置尚未保存，放弃修改？|Discard unsaved settings?
工作台侧栏|Workspace sidebar
工作台导航|Workspace navigation
新对话|New chat
模式|Mode
编程模式|Coding
打开 Bot 侧栏|Open Bot sidebar
搜索对话|Search chats
连接中|Connecting
已连接|Connected
未连接|Disconnected
项目|Projects
今天|Today
昨天|Yesterday
最近一周|Previous 7 days
更早|Earlier
收起侧栏|Collapse sidebar
展开侧栏|Expand sidebar
切换详情面板|Toggle details
详情面板|Details panel
详情视图|Detail views
收起面板|Close panel
对话|Chat
中台|Console
变更|Changes
文件|Files
待办|Tasks
运行|Run
调研|Research
已完成|Completed
已暂停|Paused
已停止|Stopped
未开始|Not started
进行中|In progress
待审批|Awaiting approval
等待回复|Waiting for reply
错误|Error
正在读取…|Loading…
读取中…|Loading…
最近一轮|Latest turn
项目事项|Project tasks
本地更新|Local updates
知识库|Knowledge base
发送|Send
停止|Stop
重试|Retry
继续|Continue
消息输入|Message
给 VERNIER 发消息，@ 引用文件，/ 使用命令|Message VERNIER. Type @ for files or / for commands.
新建项目|New project
新建会话|New chat
选择项目文件夹|Choose a project folder
选择项目|Choose project
快速切换|Quick switch
回到底部|Scroll to bottom
默认模型|Default model
刷新模型列表|Refresh models
自定义服务商|Custom providers
添加服务商|Add provider
重新读取|Reload
已停用|Disabled
测试连接|Test connection
复制配置|Duplicate configuration
编辑|Edit
删除|Delete
保存|Save
取消|Cancel
关闭|Close
开启|On
测试连通性|Test connection
正在测试…|Testing…
网络代理|Network proxy
代理地址|Proxy URL
Magpie 网关也走代理|Use the proxy for Magpie
Magpie 通常在本机运行，默认直连。|Magpie usually runs locally and uses a direct connection by default.
当前会话|Current chat
默认权限|Default permissions
命令白名单|Allowed commands
受保护目录|Protected folders
无|None
命令行|Shell
Bash 需要本机存在 Git Bash。|Bash requires a local installation of Git Bash.
选角色与配模型|Roles and models
会话并行上限|Concurrent tasks per chat
子代理如何运行|How subagents work
子代理列表|Subagents
当前会话记录|Current chat history
运行目录占用|Runtime disk usage
检查点保留|Checkpoint retention
自动清理归档满 30 天的检查点|Remove checkpoints 30 days after archiving
每小时检查。清理后，这些轮次将无法撤销。|Checked hourly. Turns cannot be undone once their checkpoints are removed.
已归档会话|Archived chats
清理检查点|Remove checkpoints
应用标识|Application
版本|Version
严格模式|Strict mode
打开严格模式工作台|Open the strict mode workspace
开源许可|Open-source licenses
语音输入与流量监控|Voice input and usage
请在 VERNIER 本机桌面中配置语音输入。|Set up voice input in the VERNIER desktop app.
语音识别服务|Speech recognition
接口协议|Protocol
百炼实时识别|Bailian real-time recognition
自定义 · OpenAI 兼容转写|Custom OpenAI-compatible transcription
语音模型 ID|Speech model ID
完整转写地址|Transcription endpoint
实时服务地址|Streaming endpoint
新密钥|New API key
保存服务并加密密钥|Save service and encrypt key
导入环境变量|Import from environment
移除密钥|Remove key
流量与计费时长|Data and billable time
计费方案|Billing plan
免费上限 · 秒|Free allowance (seconds)
到期日|Expires on
保存语音设置|Save voice settings
识别与输入|Recognition and input
语音快捷键|Dictation shortcut
保存识别偏好|Save recognition preferences
状态|Status
助手模式|Assistant mode
编程数据访问|Access to coding data
仅摘要|Summaries only
完整只读|Full read-only access
排除的项目及子目录|Excluded projects and subfolders
每日简报|Daily briefing
立即生成|Generate now
基本|Basics
启用机器人|Enable bot
名称|Name
人格|Persona
项目目录|Project folder
管理 Bot|Manage Bot
查看|View
移除|Remove
复制|Copy
添加|Add
刷新|Refresh
恢复|Restore
归档|Archive
永久删除|Delete permanently
搜索…|Search…
搜索选项|Search options
没有匹配项|No matches
搜索模型|Search models
自动选择|Automatic
套餐额度|Plan allowance
免费|Free
按量付费|Pay as you go
仅手动（默认）|Manual only (default)
优化草稿|Refine prompt
撤销优化|Undo refinement
原稿|Original
补充要求（选填，将与原稿一起提交）|Additional requirements (optional, sent with the original)
例如：我想自己动手做，请只给思路和验证方法。|For example, I want to do the work myself. Give me guidance and a way to check my results.
润色方向|Writing style
表达清晰|Improve clarity
更简洁|Make concise
突出验收标准|Highlight success criteria
优化模型|Refinement model
请选择模型|Choose a model
发送内容与可选上下文|What gets sent and optional context
附上项目与会话摘要（可编辑）|Include the project and chat summary (editable)
生成建议|Generate suggestion
重新生成建议|Generate again
核对修改|Review changes
1 / 2　设置要求|1 / 2　Set requirements
2 / 2　核对修改|2 / 2　Review changes
选一个模型生成提示词建议，满意后再放回输入框。不会自动发送。|Choose a model to refine your prompt. Review the result before applying it. Nothing is sent to the chat automatically.
建议可以直接编辑。应用只会替换输入框里的文字，发送前还可以撤销。|Edit the suggestion directly. Applying it only updates the message box. You can undo it before sending.
原稿与补充要求|Original and requirements
优化建议|Suggestion
（可编辑）|(editable)
与原稿的差异|Compare with original
应用到草稿|Apply to draft
返回对比|Back to comparison
调整要求|Edit requirements
本地编辑（免费）|Edit locally for free
编辑和应用不调用模型|Editing and applying use no model calls
每次生成可能计费|Each generation may incur charges
请先选择模型 · 每次生成可能计费|Choose a model first. Each generation may incur charges.
本地草稿|Local draft
模型未返回本次用量。|The model did not report usage.
对比版本|Versions
平衡|Balanced
均衡|Balanced
深入|Deep
快速|Fast
更多操作|More actions
项目设置|Project settings
本机对话|Local chat
消息渠道|Channels
关注任务|Watch tasks
助手对话|Assistant chats
暂无可用模型|No models available
未配置|Not configured
配置|Configure
运行中|Running
打开|Open
保存设置|Save settings
已保存|Saved
￥ 人民币|¥ Chinese yuan
$ 美元|$ US dollar
自建项目|Custom presets
创建第一项|Create your first preset
恢复范围|Restore options
全部预设字段|All preferences
比较默认值|Compare with defaults
名称（必填）|Name (required)
新建|Create
新对话默认使用|Default for new chats
跟随系统代理|Use system proxy
不使用|Off
自定义|Custom
Auto 使用 Magpie 中已勾选的模型，以及下方单独授权的其他中转和厂商直连模型。优先使用套餐额度，其次免费，最后按量付费。|Auto uses models enabled in Magpie and the gateways and direct providers you authorize below. It uses your plan allowance first, then free models, then metered options.
可添加其他中转或厂商直连。填写接口地址和密钥，在第 3 步选择模型及 Auto 计费方式。|Enter a gateway or provider URL and API key, then select models and billing preferences in step 3.
只用于自定义服务商（测试连接、获取模型和对话）。本机和局域网地址始终直连。|Only applies to custom providers. Local and LAN connections always bypass the proxy.
录音仅在主动听写时发送到你选择的语音服务。本机不保存录音。|Audio goes to your chosen provider only during dictation. No recordings are saved on this device.
导出 CSV|Export CSV
规则|Rules
请求|Requests
所选范围暂无用量记录|No usage recorded for this range
时间范围|Date range
近 53 周|Last 53 weeks
通道|Channel
全部|All
费用|Cost
缺价|Price missing
未上报|Not reported
缓存读取|Cache reads
推理 Token|Reasoning tokens
已含在输出中|Included in output
请求数|Requests
每日 Token 趋势|Daily token usage
通道占比|Usage by channel
Agent → 模型|Agents by model
会话授权只作用于当前会话。默认档位用于新对话。|Chat permissions apply to this chat only. New chats use your default.
本项目的授权与学习偏好|Project permissions and learning preferences
撤销本会话授权|Revoke permissions for this chat
询问|Ask first
改文件和运行白名单外的命令前都先确认。|Ask before editing files or running commands outside the allowlist.
自动编辑|Allow edits
项目内改文件直接执行，白名单外的命令先确认。|Allow edits in this project. Ask before running commands outside the allowlist.
减少确认|Fewer prompts
普通编辑和通过检查的命令直接运行，前序失败可能触发确认。|Allow routine edits and checked commands. A failed step may trigger a prompt.
全部权限|Full access
允许匹配前缀的命令直接运行。保存前请检查每一项。|Commands with these prefixes can run without confirmation. Review every entry before saving.
添加命令前缀|Add command prefix
撤回修改|Discard changes
保存修改|Save changes
系统固定目录受保护，无法移除。下方可以追加绝对路径。|System folders are always protected. Add absolute paths below to protect other folders.
当前只保护系统固定目录|Only system folders are protected
添加保护目录|Protect a folder
让模型把独立的子任务交给隔离的子会话处理。|Delegate independent tasks to separate sessions.
角色副本|Custom roles
内置来源|Built-in role
副本说明（必填）|Description (required)
启用子代理|Enable subagents
关闭后模型只能自己完成全部工作。|When off, the main model handles all work itself.
完成前强制验证|Require verification before completion
内置 · 默认开启|Built in · Enabled by default
· 可自动选型或沿用对话模型|· Use Auto or the chat model
模型来源：跟随对话模型，未指定时使用宿主默认|Uses the chat model or the host default when none is selected
跟随对话模型|Use chat model
· 建议用便宜快速的模型|· A fast, lower-cost model is recommended
配置监督子任务的路由、资源上限和写入授权。|Manage routing, resource limits, and write access for supervised tasks.
全局策略|Global policy
白名单为空，暂时无法派发监督子任务。|Add an allowed model before assigning supervised tasks.
执行模式|Execution mode
锁定（默认）|Locked (default)
添加模型|Add model
选择要加入白名单的模型|Choose a model to allow
模型白名单|Allowed models
T1 模型|Tier 1 model
T2 模型|Tier 2 model
T3 模型|Tier 3 model
独立核验模型族|Independent reviewer family
最大并行数|Maximum parallel tasks
会话 Token 预算|Chat token budget
单个子任务最长时长（毫秒）|Task timeout (ms)
会话费用上限（USD，可选）|Chat spending limit (USD, optional)
保存监督策略|Save supervision policy
监督策略预设|Supervision presets
当前编程对话的写入授权|Write access for this coding chat
请先打开一个已有项目的编程对话。写入授权只能由你在此设置。|Open a coding chat in an existing project. Only you can grant write access here.
学习与授权|Learning and approval
长期记忆|Long-term memory
全局和共享记忆需人工确认|Require approval for global and shared memories
自动回顾与预算|Automatic reviews and budget
只在用户纠正时自动复盘|Review only when I make a correction
后台回顾|Background review
每轮记忆预算（估算 tokens）|Memory budget per turn (estimated tokens)
回顾使用的模型|Review model
定期回顾间隔（轮）|Review interval (turns)
本项目离线故障提案|Offline incident suggestions
当前对话的记忆建议|Memory suggestions for this chat
回顾记录|Review history
立即回顾|Review now
还没有回顾记录。|No reflections yet.
记忆条目|Memories
撤销上次修改|Undo last change
关于你|About you
还没有条目。|No entries yet.
环境与约定|Environment and conventions
高级：直接编辑文件|Advanced file editing
保存文件|Save file
从其他工具导入|Import from another tool
扫描|Scan
来源类型|Source type
来源目录|Source folder
技能如何运行|How skills run
导入技能|Import skill
GitHub 链接、目录或 ZIP 的本机路径|GitHub URL or local path to a folder or ZIP
扫描并导入|Scan and import
只导入你信任的公开仓库。下载所选目录并校验文件，安装时不执行脚本。|Only import trusted public repositories. Files are checked on download. Installation does not run scripts.
可选路由复核模型|Optional routing reviewer
关闭（使用本地匹配）|Off (match locally)
查重|Check for duplicates
已启用|Enabled
用户钩子|User hooks
触发事件|Trigger
添加钩子组|Add hook group
尚未设置用户钩子。选择触发事件以添加钩子组。|Choose a trigger to add your first hook group.
信任并保存|Trust and save
编辑高级 JSON|Edit raw JSON
当前项目|Current project
工具与扩展|Tools and extensions
最近运行|Recent runs
当前会话无可核记录。|No verifiable events in this chat.
新建任务|New task
启用定时任务|Enable scheduled tasks
还没有定时任务。|No scheduled tasks yet.
机器人未启用|Bots are disabled
机器人已关闭 · 私聊只读 · 群聊只读|Bots off · Direct messages and groups are read-only
同时推送到机器人渠道|Also send to bot channels
还没有运行过|No runs yet
导入 MausBot 角色|Import a MausBot persona
选择 MausBot 数据目录|Choose a MausBot data folder
选择文件|Choose file
未选择文件|No file selected
请选择|Select an option
粘贴单个角色|Paste one persona
预览到表单|Preview in form
选择|Choose
访问权限|Access
只读（推荐）|Read-only (recommended)
启用飞书|Enable Feishu
允许的用户|Allowed users
启用Telegram|Enable Telegram
代理|Proxy
保存并应用|Save and apply
密钥只保存在本机，保持打码值即可沿用。|Keys stay on this device. Leave masked values unchanged to keep using them.
界面配色、字号体系与交互参考|Color, type, and interaction references
记忆与技能学习流程参考|Memory and skill learning references
Markdown 解析|Markdown parser
HTML 清理|HTML sanitization
代码高亮|Syntax highlighting
设置分类|Settings categories
没有匹配的分类|No matching settings
Obsidian 笔记关联|Explore Obsidian links
字号|Text size
单轮预算|Turn budget
上下文压缩组|Context compaction
自动压缩|Automatic compaction
压缩阈值|Compaction threshold
架构设计|Architecture
素材生成|Asset creation
需求简报|Requirements brief
故障定位|Debugging
深度研究|Deep research
项目文档|Project documentation
文字编辑|Editing
代码探索|Code exploration
前端体验|Frontend UX
游戏开发|Game development
通用任务|General purpose
功能实现|Implementation
逻辑分析|Logic analysis
工程维护|Maintenance
动效编程|Animation
并行编排|Orchestration
性能分析|Performance analysis
计划拆解|Planning
质量审查|Quality assurance
代码重构|Refactoring
资料研究|Research
代码审查|Code review
脚本创作|Scriptwriting
安全审计|Security audit
技术写作|Technical writing
测试设计|Test design
独立核验|Independent verification
视频导演|Video direction
视觉设计|Visual design
视觉实现|Visual implementation
视觉验收|Visual review
重新读取目标后，普通编辑不因前序工具报错单独确认。宿主强制审批继续生效。|After rereading the file, a previous tool error alone won’t trigger confirmation for routine edits. Mandatory approvals still apply.
保存内置角色的来源、正文指纹、工具与技能清单和说明。副本是草稿，不会加入可派发角色或修改内置文件。|Save the built-in role’s source, content fingerprint, tools, skills and description as a draft. The draft cannot receive assignments or change the original.
启用角色只让它可以接任务，实际派给谁看本轮记录。角色固定模型优先，其次是手动配置。都未指定时，Auto 按子代理能力和任务匹配模型，手动模式沿用父会话或宿主默认。|Enabling a role makes it available. The turn log shows who actually ran. A model pinned by the role takes priority over a manual choice. Otherwise Auto matches the task to the agent’s capabilities. Manual mode inherits the parent chat or host default.
监督子任务另按监督策略升档。主对话中断后，可在出现“使用备用模型”时选择接续模型。|Supervised tasks follow their own escalation policy. If the main chat stops, choose a fallback when the option appears.
一轮改了 3 个以上文件、公共接口、持久化数据或安全逻辑时，没拿到 verify 的 PASS 就提醒模型运行一次 verify，并把本轮标为“未验证”。|After changes to more than three files, a public API, persistent data or security logic, remind the model to run verify once and mark the turn unverified unless verify reports PASS.
默认 8。会话满额时，新的 Agent 委派立即返回错误，已有任务继续运行。并行写入最多 3 个，且文件归属不能重叠。|Default limit of 8 per chat. At capacity, new assignments fail immediately and existing tasks keep running. Up to three agents may edit separate files at once.
Auto 可以直接调度子代理。用 @subagent:implement 点名，追加 @subagent:test-writer 让同一位子代理兼顾测试。主模型通过 Agent 工具委派任务时也使用同一份角色定义。子会话从角色定义、工作目录和委派说明开始，主模型需交代目标、背景、范围和验收条件。子代理不能直接查看主对话历史、询问用户或再次委派。|Auto can delegate directly. Use @subagent:implement to select a role and add @subagent:test-writer to give the same agent both duties. The Agent tool uses the same definitions. Include the goal, context, scope and acceptance criteria. Subagents start with the role, working directory and assignment. They cannot read the main chat, ask you questions or delegate further.
基础工具来自角色定义，shell 使用设置中的终端。子代理权限最多与主对话相同。询问模式会移除 edit 和 write。只读轮次和未获完全权限的项目角色仅保留 read、grep、find 和 ls。并行写入必须声明各自负责的文件。|Roles define the initial tools. Shell commands use the configured terminal. Agents cannot exceed the parent chat’s permissions. Ask mode removes edit and write. Read-only turns and project roles without full access keep only read, grep, find and ls. Parallel writers must declare their files.
对话卡片显示运行状态、模型和委派原因。打开卡片查看执行步骤。子代理报告返回主模型，由主模型作出最终判断和回复。|Cards show status, model and reason for delegation. Open a card to see individual steps. The main model reviews each report and gives the final answer.
默认分工为 T1 探索、T2 写入、T3 核验。锁定时保持所选档位。自动模式下，失败信号、白名单和预算都允许时，每个子任务最多升一档，T3 已到顶。主会话的备用模型只用于接续对话。|T1 explores, T2 writes and T3 verifies. Locked mode keeps the chosen tier. Auto may move each task up one tier if failures, the allowlist and budget justify it. T3 is the highest tier. The main fallback is reserved for resuming the chat.
每行填写一个完整的模型 ID，区分大小写。跟随对话模型时，该模型也必须在白名单内。|Enter one full, case-sensitive model ID per line. An inherited chat model must also be on the list.
每行填写白名单模型 ID、一个空格和模型族。指向同一模型族的别名使用同一名称。|Enter an allowed model ID followed by a space and the model family. Use the same family name for aliases.
按预留额度派发，按供应商返回的实际用量结算。1 至 1,000,000。|Reserve tokens before dispatch. Settle against usage reported by the provider. Range 1 to 1,000,000.
留空表示不设费用上限。设置上限后，费用无法估算时将阻止派发。|Leave blank for no spending cap. When a cap is set, missing cost estimates prevent dispatch.
以已保存的全局策略建立快照，不包含会话写入授权。载入后仍需核对并保存监督策略。|Capture the saved global policy without chat-specific write permissions. Review and save the supervision policy after loading.
开启回顾后，偏好、纠正和工具使用可触发后台模型请求。关闭人工确认后，新建议可直接生效，替代已有记忆仍需审批。|When reflection is on, preferences, corrections and tool use may trigger background model requests. Without manual review, new suggestions can take effect immediately. Replacing a memory still needs approval.
打开本人的项目对话后，可在这里查看离线提案。|Open one of your project chats to see offline proposals.
打开对话后可查看其记忆建议。|Open a chat to see its memory suggestions.
条目之间用单独一行的 § 分隔。保存前的内容可以撤销。|Separate entries with § on its own line. You can restore the version from before the last save.
USER.md（关于你）|USER.md (about you)
MEMORY.md（环境与约定）|MEMORY.md (environment and conventions)
停用自动触发后仍可用 /skill 指定技能。近 30 天触发数来自路由选中记录，调用和激活可在「技能使用」核对。|Use /skill to invoke a skill even when automatic activation is off. The 30-day count reflects router selections. Check Skill usage for calls and activations.
智驾 bad case 自动归类：按感知+定位失效分类体系（漏检、误检、跟踪断裂、ID 跳变、尺寸朝向误差、速度估计误差、遮挡截断、定位漂移、重定位失败、地图不一致、时间同步、标定问题）给 CSV/JSON 里的描述文本归类，统计各类占比并输出待人工复核清单。|Classify driving perception and localization incidents from CSV or JSON descriptions. Summarize error rates and flag cases for review, including missed detections, tracking, calibration, timing and map alignment.
停用|Disable
关闭自动触发|Disable automatic activation
查看 SKILL.md|View SKILL.md
触发词|Trigger phrases
保存触发词|Save triggers
对比两个版本或两次路测的指标与事件（CSV/JSONL）：指标差异表（基线 vs 候选、差值、变化率）、事件的新增/消失/次数变化与首现时序偏移，输出差异报告和 Top-N 回归项。|Compare two road tests or releases using CSV or JSONL. Report metric deltas, new and missing events, frequency changes and shifts in first occurrence.
智驾感知/定位结果表（Excel/CSV）分组统计：按场景、天气、时段、版本算召回率、精确率、误检、漏检与漏检率，带 Wilson 置信区间和样本量提示，可对比两个版本的指标差异。|Group perception and localization results by scenario, weather, time or release. Compare recall, precision and error rates with Wilson intervals and sample size warnings.
为可运行同一评估命令的优化建立基线，用固定预算迭代并根据真实指标保留改进。|Establish a reproducible baseline, iterate within a fixed budget and keep only measured improvements.
开启自动触发|Enable automatic activation
把模糊目标整理成可复述、可验收的任务，并按可观察结果验证。|Turn an open-ended goal into a clear task with observable acceptance criteria.
复核子任务的产物、终态与实报用量。|Check each delegated task’s artifacts, final status and reported usage.
根据脚本规划视频镜头的表现方式、首帧、审查与预算边界。|Plan shot composition, opening frames, review and budget limits from a video script.
去掉中文回答和文档里的空话、套话和模板化表达，让文字自然，保留事实与确定程度。|Edit Chinese prose for clarity while preserving facts and the original level of certainty.
为明确的跨会话接手续作生成可复用的项目交接，按项目检索记忆并在需要时提出待审状态更新。|Prepare a handoff across chats, retrieve project memories and propose updates for review.
创建技能|New skill
创建|Create
回收站|Trash
暂无可恢复的技能|No skills to restore
刷新记录|Refresh history
内置保护|Built-in safeguards
完工声明检查|Completion claims
宿主默认|Host default
核对实跑证据 · 无可核记录|Check execution evidence · No records
完成前验证|Pre-completion checks
子代理设置开启|Enabled in Subagents
高风险编辑轮次独立验证 · 无可核记录|Independent review of high-risk edits · No records
工具循环与熔断|Tool loops and circuit breakers
宿主自动|Managed by host
重复调用、缺少进展或连续失败时停下 · 无可核记录|Stop on repeated calls, stalled progress or consecutive failures · No records
子代理停机补证|Missing subagent evidence
缺少必要证据时要求补充一次 · 无可核记录|Request missing evidence once · No records
操作权限|Action permissions
宿主权限策略|Host permission policy
高风险操作审批 · 无可核记录|Approval for high-risk actions · No records
学习反问|Learning prompts
项目状态未知|Unknown project state
编辑轮次命中学习目标时询问 · 无可核记录|Ask a question when edits match a learning goal · No records
最近结果仅取当前会话可核实的记录。最近轮次核验 · 无可核记录|Only verifiable events from this chat are shown. Latest turn check · No records
回复结束时的可选检查|Optional checks at the end of a reply
验证检查 · 未配置 · 无可核记录|Verification · Not configured · No records
账本检查 · 未配置 · 无可核记录|Ledger · Not configured · No records
设置跨项目生效。脚本会收到事件与相应数据，只信任已核对的内容。|These settings apply across projects. Scripts receive event data. Only trust scripts you have reviewed.
会话开始 (SessionStart)|Chat starts (SessionStart)
打开本地项目对话后可核对该项目的配置和运行记录。|Open a local project chat to inspect its settings and history.
只读轮次、子代理、机器人和定时任务不运行自定义脚本。安装扩展不会自动信任脚本。|Read-only turns, subagents, bots and schedules do not run custom scripts. Installing an extension does not automatically trust its scripts.
仅核对当前会话最近 32 轮和日志末尾 256 KiB，最多 20 条。较早记录可能不全。|Shows up to 20 entries from the last 32 turns and the final 256 KiB of the log. Earlier records may be incomplete.
仅摘要可阅读项目、标题、请求开头、改动与结论。完整只读还包括最近几轮原文。助手无法改文件和运行命令，密钥样式的内容会隐藏。|Summary access includes the project, title, opening request, changes and conclusions. Full read-only access includes recent turns. The assistant cannot edit files or run commands. Potential secrets are hidden.
只读取所选配置。任务需单独导入，初始为暂停。不会导入密钥或接收名单。|Only selected settings are read. Import tasks separately. Imported tasks start paused. Keys and recipient lists are excluded.
需要开工规格、红灯基线和独立验收的任务，请使用原来的严格模式工作台。|Use the strict workspace for tasks requiring a written specification, a failing baseline and independent verification.
图标为本项目自绘。第三方许可文本见 workbench/vendor/。|Icons were drawn for this project. Third-party licenses are in workbench/vendor/.
发送者需要通过配对和渠道名单检查。消息会发回外部聊天。Bot 空间按项目与成员隔离，按只读权限处理。只允许在已配对的私聊中查看派发记录。|Senders must be paired and approved for the channel. Replies go back to the external chat. Bot spaces are read-only and isolated by project and member. Assignment history is available only in paired direct messages.
检索论文与会议录、整理科研早报、精读原文并按页提取图文证据。Find papers and proceedings, prepare a reading brief or inspect PDF figures.|Find papers and proceedings, prepare a reading brief or inspect PDF figures.
逐条检查事实与引用，标记无法溯源、断章取义、数字及版本冲突。Trace claims to primary evidence and flag unsupported conclusions.|Trace claims to primary evidence and flag unsupported conclusions.`.split('\n').map(row=>row.split('|')));
  const chrome='.change-receipt,.rewind-sheet,#pane-site,.turn-steps,.sidebar-top,.sidebar-foot,.sidebar-navigation,.mode-switch,#btn-new,#search,.panel-tabs,.topbar-actions,#chat-tab,#automation-tab,#btn-toggle-right,#to-bottom,.composer-bar,#composer-tools,dialog.settings,.prompt-draft-dialog,.hs-search,.hs-empty,[data-ui-label],#btn-composer-tools,#btn-send,#btn-stop';
  const skip='pre,code,[contenteditable],.conv,.model-row,.hs-olabel,.hs-label:not(.placeholder),.detail-pre,.file-name,.owner-memory-entries .set-row,[data-user-content],.terminal,.markdown';
  const uiText='.hs-label.placeholder,.uc-note,.uc-metric dt,.uc-metric dd,.set-content .muted,.set-card li,.set-card,.set-status,.set-nav-empty,.set-card strong,.set-card small,.set-card p,.set-card dt,.set-card span,.set-card div,.set-content>p,button,label,.field-label,.set-row-label,.set-desc,.field-hint,.set-head,h1,h2,h3,h4,summary,legend,option,.optimize-intro,.intent-badge,.optimize-details,.set-row-text,.intent-models,.hs-empty,#conn-text,[data-ui-label]';
  const saved=new WeakMap();
  let en=false;
  function english(key){
    if(/^受阻 \d+( 项)?$/.test(key))return key.replace('受阻 ','Blocked · ').replace(' 项','');
    if(/^系统代理：.*（Windows 设置）$/.test(key))return key.replace('系统代理：','System proxy · ').replace('（Windows 设置）',' (Windows settings)');
    if(/^简报时间（[^）]+）$/.test(key))return key.replace('简报时间（','Digest time (').replace('）',')');
    if(/^定义中的工具：/.test(key))return key.replace('定义中的工具：','Declared tools · ').replaceAll('、',', ').replace('（运行时按权限规则筛选）',' (subject to runtime permissions)');
    if(/^过去 7 天已记录的复盘消耗 [\d,]+ tokens$/.test(key))return key.replace('过去 7 天已记录的复盘消耗','Reflection usage in the last 7 days ·');
    if(/^(USER|MEMORY)\.md · [\d/]+ 字$/.test(key))return key.replace(' 字',' characters');
    if(/^技能（\d+）$/.test(key))return key.replace('技能（','Skills (').replace('）',')');
    if(/^\/[\w-]+ · bundled · /.test(key))return key.split(' · ').map(x=>labels.get(x)??x).join(' · ');
    if(/ · 近 30 天触发 \d+ 次$/.test(key))return key.replace('智驾数据','Driving data').replace('实施与验收','Implementation and verification').replace('内嵌专家','Built-in experts').replace('项目协作','Collaboration').replace('科研','Research').replace(/近 30 天触发 (\d+) 次$/,'Selections in the last 30 days · $1');
    if(/^(默认值，尚未保存|已保存) · .* · 白名单 /.test(key))return key.replace('默认值，尚未保存','Unsaved defaults').replace('已保存','Saved').replace('锁定','Locked').replace('自动','Auto').replace('白名单','Allowed models').replace(' 个模型','').replace('并行','Concurrency').replace('会话','Chat').replace('单任务','Per task').replace(' 秒',' seconds').replace('未设费用上限','No spending cap');

    if(/^版本 \d/.test(key))return key.replace('版本','Version');
    if(/^共 \d+ 个可用模型$/.test(key))return key.replace(/^共 (\d+) 个可用模型$/,'Available models · $1');
    if(/^当前会话记录 \d+ 次$/.test(key))return key.replace(/^当前会话记录 (\d+) 次$/,'Recorded in this chat · $1');
    if(/^(已安装|能力图鉴) · \d+$/.test(key))return key.replace('已安装','Installed').replace('能力图鉴','Role guide');
    if(/^(SQLite 数据库及日志|会话记录|撤销检查点|Shell 快照|其他)　[\d,]+ 字节$/.test(key))
      return key.replace('SQLite 数据库及日志','SQLite and logs').replace('会话记录','Chat history').replace('撤销检查点','Undo checkpoints').replace('Shell 快照','Shell snapshots').replace('其他','Other').replace('字节','bytes');
    const suffix=key.match(/ (\((?:Ctrl|Esc|Alt|Enter|Shift)[^)]*\))$/)?.[0]||'';
    return labels.get(key)??(suffix&&labels.has(key.slice(0,-suffix.length))?labels.get(key.slice(0,-suffix.length))+suffix:key);
  }
  function translate(el){
    if(!el.isConnected||el.closest(skip))return;
    const scoped=el.closest(chrome);
    if(!scoped&&!el.matches('#composer :is(button,input,textarea,[role="button"]),#input,.topbar button'))return;
    const apply=(node,attr,raw)=>{
      if(!raw)return;
      const before=saved.get(node);
      const prev=before?.get(attr);
      if(prev&&raw===prev.after&&en)return;
      const original=prev&&raw===prev.after?prev.before:raw;
      const key=original.trim();
      const next=en?original.replace(key,()=>english(key)):original;
      if(next===raw)return;
      if(en){
        const map=before||new Map();map.set(attr,{before:original,after:next});saved.set(node,map);
      }else before?.delete(attr);
      if(attr)node.setAttribute(attr,next);else node.nodeValue=next;
    };
    for(const attr of ['aria-label','title','placeholder','data-label'])apply(el,attr,el.getAttribute(attr));
    if(scoped&&el.matches(uiText)&&!el.matches('textarea,input,option[value*="/"]'))
      for(const node of el.childNodes)if(node.nodeType===3)apply(node,'',node.nodeValue);
  }
  const controls=uiText+',input,textarea,[title],[aria-label],[placeholder],[data-label]';
  function scan(root){
    if(!root?.isConnected||root.nodeType!==1||root.closest(skip))return;
    translate(root);
    for(const el of root.querySelectorAll(controls))translate(el);
  }
  const updates=new MutationObserver(records=>{
    if(!en)return;
    for(const row of records){
      if(row.type==='attributes')translate(row.target);
      else if(row.type==='characterData') {if(row.target.parentElement)translate(row.target.parentElement);}
      else for(const node of row.addedNodes){
        if(node.nodeType===3)translate(row.target);else scan(node);
      }
    }
  });
  H.locale={english, text:label=>en?english(label):label, use(language){
    const next=language==='en';
    if(next===en)return;
    en=next;updates.disconnect();
    document.documentElement.lang=en?'en':'zh-CN';
    scan(document.body);
    if(en)updates.observe(document.body,{childList:true,characterData:true,subtree:true,attributes:true,attributeFilter:['aria-label','title','placeholder','data-label']});
    window.dispatchEvent(new Event('vernier-language'));
  }};
})();
