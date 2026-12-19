import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const miniAppPrefix = '/miniapps/';
const revision = '04e2709a3a9722835b217fc37635d5360eb366c8';
const id = 'timezone-guard';
const packageRoot = new URL(`./miniapps/${id}/`, import.meta.url);
const source = `https://github.com/MiniMax-AI/MiniMax-Code-MiniApps/tree/${revision}/plugins/liuchen19960902/${id}`;
const manifest = '.minimax-plugin/plugin.json';
const payload = 'miniapp/miniapp.json';
const client = 'miniapp/client/';

// Pin the reviewed bytes before offering a frame or registering its routes.
const digests = {
  [manifest]: '86fe2eca3caf0cd28a5933d36bdc91bc6ba71beb19c11e91548532e28583df14',
  'package.json': '4c7d440e47ffeffccb58e93804c39425a8a4f457742cac1baa78b81020987c56',
  [payload]: 'd890d05e168e5a41f61ef45f4004961021caaaf2df9774022b19b8c528dcc091',
  LICENSE: '4619e698ec9f4930394589cace6cc5ea693af36f02396ada1cb4de9be39300bc',
  'icon.png': '0fa88a96f55b3602a0a91dc260fd3c4952024daab43c9c7c1fd671fa80b35c4f',
  [`${client}index.html`]: '99a048695b9f6db23eb56b702435aad34d543d0ccad07d2a54dc4a8e05d5304c',
  [`${client}styles.css`]: '900c542c6f6432a89dc5e17340f831fb7b5f273cf2293e55ab79b14ac02bbf7d',
  [`${client}time.js`]: '242eda1b0a4f500ce457cb954b0aca350522670ea74cd13ebbd97183914fab98',
  [`${client}cities.js`]: '33c50f535ae3a565bc1fcb51df59de8159f770ee7d0de65ccf0a073a73266a98',
  [`${client}app.js`]: 'ec8c03338c0d0557fb43e1ed78c8aabc8e56a61c09f938ab0b1cb507d18d4600',
};

type MiniApp = {
  id: string; title: string; description: string; version: string; author: string;
  category: string; exampleQueries: string[]; source: string; license: string;
  icon: string; preview: string;
};
type Asset = { data: Buffer; type: string; policy?: (origin: string) => string };
export type MiniApps = { catalog: MiniApp[]; assets: ReadonlyMap<string, Asset> };

export async function loadMiniApps(): Promise<MiniApps> {
  const assets = new Map<string, Asset>();
  let files: Map<string, Buffer>;
  try {
    files = new Map(await Promise.all(Object.entries(digests).map(async ([path, digest]) => {
      const data = await readFile(new URL(path, packageRoot));
      if (createHash('sha256').update(data).digest('hex') !== digest) throw new Error(`Unverified MiniApp asset ${path}`);
      return [path, data] as const;
    })));
  } catch {
    // A missing or modified package must not prevent the workbench and MCP from opening.
    return { catalog: [], assets };
  }
  const file = (path: string) => files.get(path)!;
  const json = (path: string) => JSON.parse(file(path).toString('utf8'));
  const plugin = json(manifest);
  const { mcode } = json('package.json');
  const { artifacts, surface } = json(mcode.miniApp.slice(2));
  const clientPath = artifacts.client[0].slice(2) + '/';
  const base = `${miniAppPrefix}${plugin.name}`;
  const preview = base + surface.path;
  const icon = `${base}/${plugin.icon}`;
  const html = file(`${clientPath}index.html`);
  const license = `${base}/LICENSE`;
  const scripts = ['time.js', 'cities.js', 'app.js'];
  const css = `${base}/styles.css`;
  const inline = [...html.toString('utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(([, script]) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`);
  assets.set(preview, {
    data: html, type: 'text/html; charset=utf-8',
    policy: origin => `sandbox allow-scripts; default-src 'none'; script-src ${[...scripts.map(script => `${origin}${base}/${script}`), ...inline].join(' ')}; style-src ${origin}${css}; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
  });
  assets.set(icon, { data: file(plugin.icon), type: 'image/png' });
  assets.set(license, { data: file('LICENSE'), type: 'text/plain; charset=utf-8' });
  assets.set(css, { data: file(`${clientPath}styles.css`), type: 'text/css; charset=utf-8' });
  for (const script of scripts) assets.set(`${base}/${script}`, { data: file(clientPath + script), type: 'text/javascript; charset=utf-8' });
  const { name, displayName, description, version, author, category, exampleQueries } = plugin;
  return { catalog: [{ id: name, title: displayName ?? name, description, version, author, category, exampleQueries, source, license, icon, preview }], assets };
}
