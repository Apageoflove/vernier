import { localUiEntries } from './local-ui/catalog-entries.ts';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverMediaTools } from '../chat/media-tools.ts';
import type { McpEndpoint } from '../chat/mcp-host.ts';
import { whichSync } from '../platform.ts';

export type Config = Record<string, string>;
type Field = { key: string; label: string; secret?: boolean; optional?: boolean };
type Entry = { id: string; title: string; source: string; detail: string; fields: Field[]; endpoint(config: Config): McpEndpoint };
const token: Field = { key: 'token', label: '访问令牌', secret: true };
const script = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const local = (id: string, title: string, source: string, detail: string): Entry => ({
  id, title, source, detail, fields: [{ key: 'url', label: '本地 MCP 地址，或已安装 stdio 服务的 JSON 参数数组（首项为程序绝对路径）' }],
  endpoint: ({ url }) => {
    if (url?.startsWith('[')) {
      const argv: unknown = JSON.parse(url);
      if (!Array.isArray(argv) || !argv.length || !argv.every(v=>typeof v==='string') || !isAbsolute(argv[0])) throw new Error('需要程序绝对路径和参数数组');
      return { command: binary(argv[0],title), args: argv.slice(1) };
    }
    const u = new URL(url!);
    if (!['127.0.0.1','[::1]','localhost'].includes(u.hostname)) throw new Error('请输入回环 MCP 地址');
    return { url: u.href };
  },
});
const adapter = (id: string, title: string, source: string, detail: string, fields: Field[], env: (config: Config) => Config = () => ({})): Entry => ({
  id, title, source, detail, fields, endpoint: config => ({ command: process.execPath, args: [script('./adapter.mjs'), id], env: env(config) }),
});
function binary(path: string | undefined, label: string) {
  if (!path || !existsSync(path)) throw new Error(`尚未安装或找到 ${label}`);
  return path;
}
export const catalog: Entry[] = [
  { id: 'github', title: 'GitHub', source: 'github/github-mcp-server', detail: '官方远程只读 MCP；需要细粒度 PAT。工具按服务端授权范围发现。', fields: [token], endpoint: c => ({ url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: `Bearer ${c.token}`, 'X-MCP-Readonly': 'true' } }) },
  adapter('lark','飞书','larksuite/cli','用官方 CLI 检查身份、向指定会话发送文本；需要先在所填配置目录完成登录。', [{key:'home',label:'已登录的飞书 CLI 配置目录（LARKSUITE_CLI_CONFIG_DIR）'}], c => ({ LARK_BIN: binary(whichSync(['lark-cli']) ?? 'E:/agent/lark-cli/node_modules/@larksuite/cli/bin/lark-cli.exe','lark-cli'), LARKSUITE_CLI_CONFIG_DIR:c.home! })),
  adapter('gmail','Gmail','Google Gmail REST API','使用用户提供的 OAuth access token 列出收件箱、发送纯文本邮件。令牌过期需重新填写。',[token], c => ({ ACCOUNT_TOKEN:c.token! })),
  adapter('outlook','Outlook','Microsoft Graph v1.0','使用委派 OAuth access token 列出收件箱、发送纯文本邮件。需要 Mail.Read 或 Mail.Send。',[token], c => ({ ACCOUNT_TOKEN:c.token! })),
  { id:'qq-mail',title:'QQ 邮箱',source:'QQ 邮箱 IMAP/SMTP',detail:'使用 TLS 列出收件箱邮件编号、发送纯文本邮件。请开启 IMAP/SMTP 并生成授权码。',fields:[{key:'address',label:'QQ 邮箱地址'},{key:'token',label:'邮箱授权码',secret:true}],endpoint:c=>({ command:binary(discoverMediaTools().python?.path ?? whichSync(['python3','python']) ?? undefined,'Python 3'),args:['-I','-B',script('./qq-mail.py')],env:{MAIL_ADDRESS:c.address!,ACCOUNT_TOKEN:c.token!} }) },
  adapter('ffmpeg','FFmpeg','执衡 / FFmpeg','本机 ffmpeg 裁剪视频为 MP4，ffprobe 查看媒体信息；目标文件必须尚不存在。',[],()=>{const m=discoverMediaTools();return { FFMPEG:binary(m.ffmpeg?.path,'ffmpeg'), FFPROBE:binary(m.ffprobe?.path,'ffprobe') };}),
  local('godot','Godot','Coding-Solo/godot-mcp','需要 Godot 4 和已部署的 Godot MCP 服务或已安装的 stdio MCP 程序。'),
  local('unity','Unity','CoplayDev/unity-mcp','需要 Unity Editor、编辑器插件以及本机 MCP 服务。'),
  local('blender','Blender','ahujasid/blender-mcp','需要 Blender addon 和已部署的 MCP 服务或已安装的 stdio MCP 程序。'),
  local('capcut','剪映草稿','pyJianYingDraft / VectCutAPI','使用已部署的草稿 MCP。加密草稿需要上游支持；建议 CapCut 或剪映 ≤5.9。'),
  local('yuque','语雀','yuque/yuque-mcp-server','在本机服务配置语雀 Token。'),
  local('notion','Notion','makenotion/notion-mcp-server','在本机服务配置 Integration Token。'),
  local('minimax','MiniMax 多模态','MiniMax-AI/MiniMax-MCP','在本机服务配置 API Key；调用可能计费。'),
  ...localUiEntries,
  local('devtools','前端调试','ChromeDevTools/chrome-devtools-mcp','需要本机已部署的 DevTools MCP 和调试浏览器。'),
];
