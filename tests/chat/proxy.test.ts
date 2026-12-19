/** Proxy setting validation, Windows registry parsing and per-target proxy selection. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bypassed, envProxy, maskProxyUrl, parseRegQuery, parseWindowsProxyServer, proxyForTarget, validateProxySetting, type SystemProxy } from "../../src/chat/proxy.ts";

test("validateProxySetting accepts the three modes and rejects bad URLs", () => {
  assert.deepEqual(validateProxySetting({ mode: "system" }), { mode: "system", url: "", magpie: false });
  assert.deepEqual(validateProxySetting({ mode: "none", url: "" }), { mode: "none", url: "", magpie: false });
  assert.deepEqual(validateProxySetting({ mode: "custom", url: "http://127.0.0.1:7890/" }), { mode: "custom", url: "http://127.0.0.1:7890", magpie: false });
  assert.deepEqual(validateProxySetting({ mode: "custom", url: "socks://u:p@127.0.0.1:1080", magpie: true }), { mode: "custom", url: "socks5://u:p@127.0.0.1:1080", magpie: true });
  assert.equal(validateProxySetting({ mode: "custom", url: "https://proxy.corp:8443" }).url, "https://proxy.corp:8443");
  const bad: Array<[unknown, RegExp]> = [
    [{ mode: "custom", url: "" }, /需要填写地址/], [{ mode: "custom", url: "ftp://x:1" }, /只支持/], [{ mode: "custom", url: "127.0.0.1:7890" }, /只支持|合法/],
    [{ mode: "custom", url: "http://h:1/path" }, /路径/], [{ mode: "auto" }, /代理模式/], [{ mode: "none", magpie: "yes" }, /布尔/], [{ mode: "none", extra: 1 }, /未知字段/], [null, /对象/],
  ];
  for (const [input, message] of bad) assert.throws(() => validateProxySetting(input), message, JSON.stringify(input));
  assert.equal(maskProxyUrl("http://user:secret@h:1"), "http://user:***@h:1");
});

test("Windows ProxyServer and reg query output parse into per-scheme proxies", () => {
  assert.deepEqual(parseWindowsProxyServer("127.0.0.1:58080", "localhost;<local>"), { source: "registry", http: "http://127.0.0.1:58080", https: "http://127.0.0.1:58080", socks: null, bypass: ["localhost", "<local>"], server: "127.0.0.1:58080" });
  const split = parseWindowsProxyServer("http=h:1;https=h:2;socks=s:3");
  assert.equal(split.http, "http://h:1");
  assert.equal(split.https, "http://h:2");
  assert.equal(split.socks, "socks5://s:3");
  const reg = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:58080\r\n    ProxyOverride    REG_SZ    *.local;<local>\r\n";
  assert.equal(parseRegQuery(reg).https, "http://127.0.0.1:58080");
  assert.deepEqual(parseRegQuery(reg).bypass, ["*.local", "<local>"]);
  assert.equal(parseRegQuery(reg.replace("0x1", "0x0")).source, "none");
  assert.equal(envProxy({ HTTPS_PROXY: "http://e:1", NO_PROXY: "corp.example" }).https, "http://e:1");
  assert.equal(envProxy({}).source, "none");
});

test("proxyForTarget honours mode, loopback, bypass lists and scheme", () => {
  const system: SystemProxy = { source: "registry", http: "http://p:1", https: "http://p:2", socks: null, bypass: ["*.corp", "<local>", "10.*"], server: "" };
  const sys = validateProxySetting({ mode: "system" });
  assert.equal(proxyForTarget("https://api.deepseek.com/models", sys, system), "http://p:2");
  assert.equal(proxyForTarget("http://lan.example/v1", sys, system), "http://p:1");
  assert.equal(proxyForTarget("https://git.corp/v1", sys, system), null);
  assert.equal(proxyForTarget("http://myhost/v1", sys, system), null, "<local> bypasses dotless names");
  assert.equal(proxyForTarget("http://10.1.2.3/v1", sys, system), null);
  assert.equal(proxyForTarget("http://127.0.0.1:3425/v1", sys, system), null, "loopback is direct by default");
  assert.equal(proxyForTarget("http://127.0.0.1:3425/v1", validateProxySetting({ mode: "custom", url: "http://c:9" }), system, true), "http://c:9");
  assert.equal(proxyForTarget("https://api.deepseek.com", validateProxySetting({ mode: "none" }), system), null);
  assert.equal(proxyForTarget("https://api.deepseek.com", sys, { ...system, source: "none" }), null);
  assert.equal(bypassed("API.Corp.example", ["corp.example"]), true);
  assert.equal(bypassed("x.example", ["*"]), true);
});

test("installFetchRouter sends only mapped URLs through the proxy", async (t) => {
  const { createServer, request } = await import("node:http");
  const { connect } = await import("node:net");
  let received: { method?: string; marker?: string; body: string } | undefined;
  const target = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { method: req.method, marker: String(req.headers['x-test-marker'] ?? ''), body: Buffer.concat(chunks).toString() };
    res.writeHead(200, { 'content-type':'application/json' }); res.end('{"via":"target"}');
  });
  let proxied = 0;
  const proxy = createServer((req, res) => {
    proxied += 1;
    const upstream = request(req.url!, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    req.pipe(upstream);
  });
  proxy.on("connect", (req, socket, head) => {
    proxied += 1;
    const [host, port] = String(req.url).split(":");
    const up = connect(Number(port), host, () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(socket); socket.pipe(up); });
    up.on("error", () => socket.destroy());
  });
  const { listenLoopback } = await import("../../src/workbench/server.ts");
  // Windows also allocates ports rejected by Fetch. Register each close before attempting the next bind.
  for (const server of [target, proxy]) {
    await listenLoopback(server, 0);
    t.after(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }));
  }
  const targetUrl = `http://127.0.0.1:${(target.address() as { port: number }).port}/v1/models`;
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const { installFetchRouter, uninstallFetchRouter } = await import("../../src/chat/proxy.ts");
  const original = globalThis.fetch;
  try {
    installFetchRouter((url) => (url.includes("/v1/models") ? proxyUrl : null));
    assert.deepEqual(await (await fetch(targetUrl)).json(), { via: "target" });
    assert.equal(proxied, 1, "the mapped URL went through the proxy");
    await (await fetch(targetUrl.replace("/v1/models", "/other"))).text();
    assert.equal(proxied, 1, "other URLs use the original fetch");
    const post = new Request(targetUrl, { method: 'POST', headers: {'x-test-marker':'fixture'}, body:'body marker' });
    await (await fetch(post)).text();
    assert.deepEqual(received, {method:'POST', marker:'fixture', body:'body marker'});
    assert.equal(proxied, 2, 'Request objects also use the configured proxy');
  } finally {
    uninstallFetchRouter();
    assert.equal(globalThis.fetch, original);
  }
});
