// 节点代理：测速选优 + 自动切换。
//
// ── 为什么不是「自己实现协议」 ──────────────────────────────────
//   tdl 只会说 socks5/http，而机场订阅给的是 vless/vmess/trojan 等协议，
//   两者之间必须有一层协议转换。这一层在 FlClash 里是它内嵌的 mihomo
//   内核（Go 二进制）。本项目没有这样的内核，在 Node 里自研也只对
//   vless+ws 这类简单组合勉强可行——实测本机订阅的 378 个节点全部要求
//   `fp=chrome`（uTLS 指纹伪装），Node 的 TLS 栈无法伪造浏览器指纹，
//   握手后节点立即断开。所以「真正承载流量」这一步交给外部内核去做。
//
// ── 本模块负责什么 ────────────────────────────────────────────
//   1. 对每个节点做延迟探测（TCP 连通 + TLS 握手耗时）
//   2. 按延迟排序，选出最优节点
//   3. 按用户设定的间隔自动重测并切换
//   4. 把结果写成 mihomo 风格的配置片段，供外部内核使用
//
//   探测只做「连得上、多快」，不解析协议——这正是能纯 Node 完成、
//   又对用户有实际价值的部分（看清哪条线最快）。

'use strict';

const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns').promises;

const { isPublicAddress } = require('./subscription');

const PROBE_TIMEOUT_MS = 5000;
const MAX_PARALLEL = 8;

// 域名节点需要先解析再校验（机场常用 CDN 域名做中转）。
async function resolveNodeHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').trim();
  if (!h) throw new Error('节点缺少服务器地址');
  if (net.isIP(h)) {
    if (!isPublicAddress(h)) throw new Error(`非公网地址：${h}`);
    return h;
  }
  const addrs = await dns.lookup(h, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error(`域名无法解析：${h}`);
  for (const a of addrs) {
    if (!isPublicAddress(a.address)) throw new Error(`解析到非公网地址：${h} → ${a.address}`);
  }
  return h;
}

// 单个节点的一次探测：TCP 建连 +（TLS 节点）握手，返回毫秒数。
// 只验证「这条线路能不能通、有多快」，不建立完整隧道。
function probeOnce(node) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    let timer = null;
    let sock = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch { /* gone */ }
      resolve(result);
    };
    timer = setTimeout(() => done({ ok: false, error: '超时', ms: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS);

    sock = net.connect({ host: node.server, port: node.port });
    sock.once('connect', () => {
      if (!node.tls) return done({ ok: true, ms: Date.now() - t0 });
      // TLS 节点再握一次手，才能反映真实可用性（很多节点 TCP 通但 TLS 被墙）。
      // 证书校验保持开启：证书对不上的节点本来就不该被算作「可用」。
      const t = tls.connect({
        socket: sock,
        servername: net.isIP(node.servername || '') ? undefined : (node.servername || node.server),
        rejectUnauthorized: true,
      }, () => {
        const ms = Date.now() - t0;
        try { t.destroy(); } catch { /* gone */ }
        done({ ok: true, ms });
      });
      t.once('error', (e) => done({ ok: false, error: e.message, ms: Date.now() - t0 }));
    });
    sock.once('error', (e) => done({ ok: false, error: e.message, ms: Date.now() - t0 }));
  });
}

// 并发受限地跑完一批任务。
async function runPool(items, worker, limit = MAX_PARALLEL) {
  const results = new Array(items.length);
  let next = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

// 对一批节点测速。rounds>1 时同一节点测多次取最快值，减少抖动误判。
async function probeNodes(nodes, { rounds = 1 } = {}) {
  const list = nodes.filter((n) => n && n.server && n.port);
  const results = await runPool(list, async (node) => {
    let best = null;
    for (let r = 0; r < rounds; r++) {
      const res = await probeOnce(node);
      if (res.ok && (!best || !best.ok || res.ms < best.ms)) best = res;
      if (!res.ok && !best) best = res;
    }
    return { node, ...best };
  });
  return results;
}

// 从测速结果里挑最优：先按可用性，再按延迟。
function pickBest(results) {
  const ok = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
  return ok.length ? ok[0] : null;
}

// 生成 mihomo 配置片段（proxies 段的一条），供外部内核加载。
// 敏感值（uuid/password）照原样写入——该文件只落在本机 data/ 目录，
// 不经过网络、也不下发给浏览器。
function toMihomoProxy(node) {
  const q = (v) => JSON.stringify(String(v));
  const lines = [
    `  - name: ${q(node.name || `${node.server}:${node.port}`)}`,
    `    type: ${node.type}`,
    `    server: ${node.server}`,
    `    port: ${node.port}`,
  ];
  if (node.uuid) lines.push(`    uuid: ${node.uuid}`);
  if (node.password) lines.push(`    password: ${q(node.password)}`);
  if (node.cipher) lines.push(`    cipher: ${node.cipher}`);
  if (node.tls) lines.push('    tls: true');
  if (node.servername) lines.push(`    servername: ${node.servername}`);
  if (node['client-fingerprint']) lines.push(`    client-fingerprint: ${node['client-fingerprint']}`);
  if (node.network && node.network !== 'tcp') lines.push(`    network: ${node.network}`);
  const ws = node['ws-opts'];
  if (ws) {
    lines.push('    ws-opts:');
    if (ws.path) lines.push(`      path: ${q(ws.path)}`);
    const h = ws.headers || {};
    if (h.Host) { lines.push('      headers:'); lines.push(`        Host: ${h.Host}`); }
  }
  if (node['skip-cert-verify']) lines.push('    skip-cert-verify: true');
  return lines.join('\n');
}

module.exports = {
  probeNodes,
  probeOnce,
  pickBest,
  runPool,
  resolveNodeHost,
  toMihomoProxy,
  PROBE_TIMEOUT_MS,
};
