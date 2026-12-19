/** Kickoff prompts inserted by the /build (0→1) and /change (1→n) composer commands. */

export const BUILD_KICKOFF = [
  "按 0→1 流程从零做一个新项目：spec → plan → scaffold → slices → tests → verify。",
  "",
  "目标：<一两句话说清要做什么、给谁用>",
  "功能：",
  "- <功能 1，以及它的验收标准>",
  "非目标：<明确不做的>",
  "技术栈和约束：<语言、框架、运行环境；没有要求就写“你来选并说明理由”>",
  "完成标准：<能判定通过或失败的检查，例如“npm test 全部通过、启动后访问 / 返回 200”>",
  "",
  "先把 spec 写进 docs/spec.md 并列出你替我做的默认选择，再用 plan 切片（第一个切片是脚手架），逐个切片实现并补测试，最后用 verify 按验收标准验证。",
].join("\n");

export const CHANGE_KICKOFF = [
  "按 1→n 流程修改现有项目：explore → plan → implement → regression → review。",
  "",
  "目标：<要改成什么样、为什么>",
  "范围：<涉及的模块或文件；不确定就写“你来找”>",
  "不要动：<必须保持不变的行为、接口或文件>",
  "完成标准：<能判定通过或失败的检查，例如新测试先失败后通过、原有测试套件没有新失败>",
  "",
  "先摸清相关代码并记录基线测试结果，再规划改动（写清每个切片负责的文件），实现后用 verify 做回归验证（验收标准加“与基线相比没有新失败”），改动较大时再用 review 审查。",
].join("\n");

/** Kickoff prompt inserted by the /video composer command; the marker switches the video suite on for the conversation. */
export const VIDEO_KICKOFF = [
  "【视频任务】请用 video-director 子代理来做这个视频。",
  "",
  "要做什么：<一两句话说清内容；给口播视频配动画时附上视频，写“给我做这个视频的动画”>",
  "时长：<例如 12 秒；不写就按原视频长度>",
  "画幅：<16:9 横屏 / 9:16 竖屏（抖音）/ 1:1>",
  "风格偏好：<例如 科技感、手绘、黏土、和我以前的视频一致；不确定就写“给我 A/B/C 三种选”>",
  "预算：<例如 0（只用代码）或 最多 20 元>",
  "",
  "先给我看预览卡（风格帧、动画小样、镜头表和预算），我确认后再正式制作。",
].join("\n");
