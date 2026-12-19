import type { McpEndpoint } from '../../chat/mcp-host.ts';

export function endpoint(config: Record<string, string>): McpEndpoint {
  const parsed = JSON.parse(config.connection ?? '{}');
  const url = new URL(parsed.url);
  const auth = parsed.headers?.Authorization;
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/mcp' ||
      url.search || url.hash || url.username || url.password || typeof auth !== 'string' ||
      !/^Bearer [A-Za-z0-9_-]{43}$/.test(auth)) throw new Error('请复制本地授权面板中的完整连接配置');
  return { url: url.href, headers: { Authorization: auth } };
}

/** Workbench-managed grants have no persistent configuration fields. */
export const localUiEntries = [
  { id: 'browser', title: '本地页面辅助', source: 'Microsoft Playwright', detail: '启动页面面板，选择独立 HTML 文档，可填写、勾选和截图。' },
  { id: 'computer', title: '选定窗口辅助', source: 'Win32 / AT-SPI', detail: '启动窗口面板，切到文本编辑器后按面板提示的快捷键授权，Ctrl+Alt+Esc 撤销。' },
].map(entry => ({ ...entry, fields: [], endpoint }));

export function isLocalUi(id: string) { return localUiEntries.some(entry => entry.id === id); }
