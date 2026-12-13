// 节点代理调度器：拉订阅 → 测速 → 选最优 → 定时重测并切换。
//
// 三选一的互斥关系（见 config.js 的 proxyMode）：
//   direct  —— 直接用「连接与存储」里填的 --proxy
//   mtproto —— 用本地 MTProto 桥（lib/mtproto.js）
//   node    —— 用订阅里的节点（本模块）
// 三者同时开启会争抢同一个 --proxy 出口，语义上说不清谁生效，所以配置层
// 只允许一个生效（见 config.save 的 proxyMode 归一化）。
//
// 本模块只做「选哪个节点」，不负责协议转换：最优节点的结果写进
// gui/data/node-proxy.json，同时可由外部内核读取（见 toMihomoProxy）。
// 若用户配置了「节点代理本地端口」（nodeLocalPort），说明外部内核已在
// 该端口提供 socks5，此时 tdl 的 --proxy 直接指向它。

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const subscription = require('./subscription');
const nodeProxy = require('./node-proxy');
const kernel = require('./kernel');

const STATE_FILE = path.join(config.DATA_DIR, 'node-proxy.json');

// 运行时状态（进程内）。持久化的只有「上次选中的节点」，用于重启后立即生效。
const state = {
  running: false,
  timer: null,
  lastRunAt: 0,
  lastError: '',
  kernelError: '',
  results: [],      // [{ name, server, port, type, ok, ms, error }]
  best: null,       // 当前最优节点
  subscribedAt: 0,  // 上次拉订阅的时间
  nodeCount: 0,
};

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}

function saveState(next) {
  try {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
  } catch (e) {
    console.error(`[node-proxy] 写入状态失败：${e.message}`);
  }
}

// 订阅正文里带凭据（uuid/password），内核配置需要完整参数。展示用的
// fetchSubscription 会剥掉这些字段，所以这里用 fetchRaw + detectAndParse。
async function fetchFullNodes(urls, proxy) {
  const all = [];
  const formats = [];
  for (const url of urls) {
    const body = await subscription.fetchRaw(url, { proxy });
    const parsed = subscription.detectAndParse(body);
    formats.push(parsed.format);
    for (const n of parsed.nodes) {
      if (n && n.server && n.port) all.push(n);
    }
  }
  return { nodes: all, formats };
}

// 节点缓存：上次成功解析出的完整节点（含凭据），用于「订阅抓不到时先把
// 内核拉起来」。没有它，用户关掉原代理后就会陷入死锁——抓订阅要出网、
// 出网要内核、起内核要节点。缓存文件只在 gui/data/ 下，不外发。
const NODES_CACHE = path.join(config.DATA_DIR, 'node-cache.json');

function saveNodeCache(nodes) {
  try {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    fs.writeFileSync(NODES_CACHE, JSON.stringify(nodes), { mode: 0o600 });
  } catch (e) { console.warn(`[node-proxy] 节点缓存写入失败：${e.message}`); }
}

function loadNodeCache() {
  try {
    const list = JSON.parse(fs.readFileSync(NODES_CACHE, 'utf8'));
    return Array.isArray(list) ? list.filter((n) => n && n.server && n.port) : [];
  } catch { return []; }
}

// 抓订阅时的出网选择。
//
// 顺序很重要：用户切到「节点代理」通常正是因为原代理已失效，此时用 cfg.proxy
// 去抓订阅会直接 ECONNREFUSED；而订阅站往往也被墙，直连同样不通。唯一可靠的
// 出口是**我们自己已经拉起的内核**。所以：
//   1. 内核在跑 → 用它（这是最可能成功的一条）
//   2. 配置里的代理可用 → 用它
//   3. 否则直连（并让 fetchRaw 自己探测代理可用性）
function subscriptionEgress() {
  const k = kernel.stats();
  if (k.running && k.port) return `socks5://127.0.0.1:${k.port}`;
  const cfg = config.load();
  if (cfg.proxySubUseProxy) return String(cfg.proxy || '');
  return '';
}

// 一次完整的选优：拉订阅 → 摊平节点 → 测速 → 排序 → 拉起内核。
async function runOnce({ urls, useProxy, limit = 0, startKernel = true } = {}) {
  const cfg = config.load();
  const list = String(urls == null ? cfg.proxySubscriptions : urls)
    .split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!list.length) throw new Error('未配置订阅地址');

  const dialProxy = useProxy === false ? '' : subscriptionEgress();

  // 订阅抓不到时退回上次缓存的节点：只要缓存里有能用的节点，内核照样能
  // 拉起来承载流量，用户不会因为「订阅站抽风」而整个断网。
  let fullNodes = [];
  let formats = [];
  let staleCache = false;
  try {
    const r = await fetchFullNodes(list, dialProxy);
    fullNodes = r.nodes;
    formats = r.formats;
    if (fullNodes.length) saveNodeCache(fullNodes);
  } catch (e) {
    const cached = loadNodeCache();
    if (!cached.length) throw e; // 没缓存就只能如实报错
    console.warn(`[node-proxy] 订阅抓取失败（${e.message}），改用缓存节点 ${cached.length} 个`);
    fullNodes = cached;
    staleCache = true;
  }
  if (!fullNodes.length) {
    const cached = loadNodeCache();
    if (!cached.length) throw new Error('订阅里没有可用节点');
    fullNodes = cached;
    staleCache = true;
  }

  // 同一 server:port 只测一次（机场常把同一落地机配成多个名字）
  const seen = new Set();
  const nodes = fullNodes.filter((n) => {
    const key = `${n.server}:${n.port}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // limit>0 时只测前 N 个，避免几百个节点测到天荒地老（用户可选）
  const toProbe = limit > 0 ? nodes.slice(0, limit) : nodes;

  const results = await nodeProxy.probeNodes(toProbe, { rounds: 1 });
  const ranked = results
    .map((r) => ({
      name: r.node.name,
      server: r.node.server,
      port: r.node.port,
      type: r.node.type,
      tls: r.node.tls,
      ok: !!r.ok,
      ms: r.ms || 0,
      error: r.error || '',
    }))
    .sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? -1 : 1;
      return a.ms - b.ms;
    });

  const best = ranked.find((r) => r.ok) || null;
  state.results = ranked;
  state.best = best;
  state.lastRunAt = Date.now();
  state.lastError = '';
  state.nodeCount = ranked.length;
  state.subscribedAt = Date.now();

  // 只有「节点代理模式 + 允许自动拉起」才启动内核：其他模式下内核没有意义，
  // 白占一个端口和内存。
  let kernelInfo = null;
  if (startKernel && cfg.proxyMode === 'node' && cfg.kernelAutoStart && best) {
    try {
      kernelInfo = await kernel.start({
        nodes: toProbe,
        best,
        preferredPort: cfg.nodeLocalPort,
      });
      // 端口写回配置：globalArgs 读的就是它，tdl 下一次调用即指向新端口
      if (kernelInfo.port !== cfg.nodeLocalPort) {
        config.save({ nodeLocalPort: kernelInfo.port });
      }
      state.kernelError = '';
    } catch (e) {
      state.kernelError = String(e.message || e);
      console.error(`[node-proxy] 内核启动失败：${state.kernelError}`);
    }
  } else if (cfg.proxyMode !== 'node') {
    // 切到别的模式时把内核停掉，避免残留进程占端口
    kernel.stop();
  }

  saveState({
    best,
    ranked: ranked.slice(0, 50), // 只存前 50，够重启后展示
    at: Date.now(),
    nodeCount: ranked.length,
    kernelPort: kernelInfo ? kernelInfo.port : 0,
    staleCache,
  });
  return { best, ranked, nodeCount: ranked.length, formats, kernel: kernelInfo, staleCache };
}

// 定时任务：按配置的间隔重复 runOnce。
function stop() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  state.running = false;
}

function start() {
  stop();
  const cfg = config.load();
  if (!cfg.nodeAutoSelect) {
    // 不自动选优时也要保证内核在位：用户可能只是关掉了「定时重测」，
    // 但仍希望节点代理承载流量。这里补一次「有配置就起内核」。
    ensureKernel().catch(() => {});
    return;
  }
  const minutes = Math.max(1, Number(cfg.nodeSelectIntervalMin) || 30);
  state.running = true;
  const tick = () => {
    runOnce().catch((e) => {
      state.lastError = String(e.message || e);
      console.error(`[node-proxy] 自动选优失败：${state.lastError}`);
    });
  };
  // 启动时先跑一次（订阅/网络就绪需要时间，稍作延迟）
  setTimeout(tick, 3000);
  state.timer = setInterval(tick, minutes * 60 * 1000);
  console.log(`[node-proxy] 自动选优已启动，间隔 ${minutes} 分钟`);
}

// 不起定时器，只确保内核在跑（用上次选优的结果）。
// 场景：用户关了自动选优，但模式仍是 node —— 流量还得有出口。
async function ensureKernel() {
  const cfg = config.load();
  if (cfg.proxyMode !== 'node' || !cfg.kernelAutoStart) return;
  if (kernel.stats().running) return;

  const saved = loadState();
  if (!saved || !saved.best) return; // 还没选过优，等用户点一次

  const list = String(cfg.proxySubscriptions || '')
    .split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!list.length) return;
  // 用与 runOnce 相同的出网选择；抓不到就退回缓存节点
  let nodes = [];
  try {
    const r = await fetchFullNodes(list, subscriptionEgress());
    nodes = r.nodes;
    if (nodes.length) saveNodeCache(nodes);
  } catch {
    nodes = loadNodeCache();
  }
  if (!nodes.length) return;
  try {
    const info = await kernel.start({ nodes, best: saved.best, preferredPort: cfg.nodeLocalPort });
    if (info.port !== cfg.nodeLocalPort) config.save({ nodeLocalPort: info.port });
  } catch (e) {
    state.kernelError = String(e.message || e);
    console.error(`[node-proxy] 内核启动失败：${state.kernelError}`);
  }
}

// 配置变更后重排定时器（同 lib/mtproto.js 的 sync 模式）。
function sync() {
  const cfg = config.load();
  if (cfg.proxyMode !== 'node') {
    if (state.running) { stop(); console.log('[node-proxy] 自动选优已停止'); }
    // 离开节点模式就把内核停掉，别留着占端口
    if (kernel.stats().running) { kernel.stop(); console.log('[node-proxy] 内核已停止'); }
    return;
  }
  start();
}

function publicState() {
  return {
    running: state.running,
    lastRunAt: state.lastRunAt,
    lastError: state.lastError,
    kernelError: state.kernelError,
    best: state.best,
    // results 只截前 300 条给页面展示；nodeCount 才是真实总数，
    // 页面用前者渲染表格、用后者说明「共多少个」，两者不能混用。
    results: state.results.slice(0, 300),
    nodeCount: state.nodeCount,
    subscribedAt: state.subscribedAt,
    kernel: kernel.stats(),
  };
}

module.exports = {
  runOnce,
  start,
  stop,
  sync,
  ensureKernel,
  publicState,
  STATE_FILE,
};
