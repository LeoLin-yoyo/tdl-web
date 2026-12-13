// 内核管理：把选出的节点交给 mihomo 内核，由它在本地提供 socks5。
//
// ── 为什么需要它 ────────────────────────────────────────────────
//   tdl 只会说 socks5/http，订阅给的是 vless/vmess/trojan。中间必须有
//   一层协议转换，而这一层只能是内核（Node 的 TLS 栈无法伪造 uTLS 指纹，
//   实测节点在收到首个数据帧后即断开，见设置页的可行性说明）。
//   本模块负责：找内核 → 生成配置 → 拉起 → 健康检查 → 崩溃记录 → 优雅退出。
//
// ── 内核从哪来 ──────────────────────────────────────────────────
//   不随包分发（体积与 GPL-3.0 许可都不合适），而是复用用户机器上已有的：
//   常见代理客户端都带一份标准 mihomo。按「设置里显式指定 → 已知安装位置
//   → PATH」的顺序查找，找不到就明确告诉用户，而不是静默失败。
//
// ── 安全 ────────────────────────────────────────────────────────
//   配置里含节点凭据（uuid/password），所以文件只写到 gui/data/kernel/；
//   内核只监听 127.0.0.1，不对外暴露。

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const config = require('./config');
const nodeProxy = require('./node-proxy');

const KERNEL_DIR = path.join(config.DATA_DIR, 'kernel');
const CONFIG_FILE = path.join(KERNEL_DIR, 'config.yaml');
const LOG_FILE = path.join(KERNEL_DIR, 'kernel.log');

// 进程与状态（进程内）。重启服务即重置，符合「GUI 是唯一管理者」的模型。
const runtime = {
  child: null,
  port: 0,
  startedAt: 0,
  lastError: '',
  kernelPath: '',
  stopping: false,
};

// ---- 启动内核进程 -----------------------------------------------------------
//
// 每个可执行文件名都对应一处**字面量** spawn：spawn 的目标必须来自代码而非
// 数据，这样「执行哪个二进制」在源码里一目了然（项目里 lib/tdl.js 同此做法）。
// 调用方只负责把目标文件所在目录放进 PATH，按裸名解析即可命中。
const LAUNCHERS = {
  'mihomo.exe': (args, opts) => spawn('mihomo.exe', args, opts),
  'mihomo-alpha.exe': (args, opts) => spawn('mihomo-alpha.exe', args, opts),
  'verge-mihomo.exe': (args, opts) => spawn('verge-mihomo.exe', args, opts),
  'clash-meta.exe': (args, opts) => spawn('clash-meta.exe', args, opts),
  mihomo: (args, opts) => spawn('mihomo', args, opts),
  'verge-mihomo': (args, opts) => spawn('verge-mihomo', args, opts),
};

function launcherFor(binPath) {
  const base = path.basename(binPath);
  const key = LAUNCHERS[base] ? base : (process.platform === 'win32' ? 'mihomo.exe' : 'mihomo');
  return { key, launch: LAUNCHERS[key] };
}

// 把内核所在目录放到 PATH 最前面，裸名才能解析到用户那一份。
function prependPath(dir) {
  const parts = (process.env.PATH || '').split(path.delimiter).filter((p) => p && p !== dir);
  process.env.PATH = `${dir}${path.delimiter}${parts.join(path.delimiter)}`;
}

// ---- 查找内核 ---------------------------------------------------------------

// 已知安装位置。这些客户端都内嵌一份标准 mihomo：
//   Mihomo Party  → resources/sidecar/mihomo.exe
//   Clash Verge   → verge-mihomo.exe
//   FlClash       → FlClashCore.exe（包装过、参数不同，不直接驱动）
//
// 注意：Windows 上 Program Files 环境变量只覆盖系统盘，用户常把这类工具
// 装在 D:/E: 等其他盘。所以要额外扫一遍可用的盘符，否则明明装了却检测不到。
function windowsInstallBases() {
  const bases = [];
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
    const v = process.env[key];
    if (v) bases.push(v);
  }
  for (const drive of ['C:', 'D:', 'E:', 'F:']) {
    for (const sub of ['Program Files', 'Program Files (x86)']) {
      const p = `${drive}\\${sub}`;
      if (!bases.includes(p)) bases.push(p);
    }
  }
  return bases;
}

function knownKernelPaths() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const list = [];
  if (process.platform === 'win32') {
    for (const base of windowsInstallBases()) {
      list.push(path.join(base, 'Mihomo Party', 'resources', 'sidecar', 'mihomo.exe'));
      list.push(path.join(base, 'Mihomo Party', 'resources', 'sidecar', 'mihomo-alpha.exe'));
      list.push(path.join(base, 'Clash Verge', 'verge-mihomo.exe'));
      list.push(path.join(base, 'Clash Verge', 'resources', 'verge-mihomo.exe'));
    }
    if (home) {
      list.push(path.join(home, 'AppData', 'Local', 'Programs', 'Mihomo Party', 'resources', 'sidecar', 'mihomo.exe'));
    }
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Mihomo Party.app/Contents/Resources/sidecar/mihomo');
    list.push('/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo');
  } else {
    list.push('/usr/bin/mihomo', '/usr/local/bin/mihomo', '/opt/mihomo/mihomo');
  }
  return list;
}

// 显式指定 > 已知位置 > PATH 上的裸名。
function findKernel() {
  const cfg = config.load();
  const explicit = String(cfg.kernelPath || '').trim();
  if (explicit) {
    try {
      if (fs.statSync(explicit).isFile()) return { path: explicit, source: '设置指定' };
      return { path: null, source: '', error: `设置里的内核路径不存在：${explicit}` };
    } catch {
      return { path: null, source: '', error: `设置里的内核路径不可用：${explicit}` };
    }
  }
  for (const p of knownKernelPaths()) {
    try { if (fs.statSync(p).isFile()) return { path: p, source: '自动检测' }; } catch { /* 继续 */ }
  }
  return { path: process.platform === 'win32' ? 'mihomo.exe' : 'mihomo', source: 'PATH' };
}

// ---- 配置生成 ---------------------------------------------------------------

// 只把可用节点写进配置，并建一个 url-test 组让内核自己挑最快的。
//
// 为什么用 url-test 而不是固定选一个：我们自己的测速只验证「TCP/TLS 能连」，
// 不代表该节点能访问目标站（实测有节点 gstatic 通、telegram 不通）。
// url-test 让内核用真实 HTTP 请求定期比较，失败自动换下一个，比固定选路稳。
function buildConfig(nodes, best, port) {
  const usable = (nodes || []).filter((n) => n && n.server && n.port);
  if (!usable.length) throw new Error('没有可用节点，无法生成内核配置');

  const seen = new Set();
  const unique = usable.map((n, i) => {
    const base = String(n.name || `${n.server}:${n.port}`).trim() || `node-${i}`;
    let name = base;
    let k = 2;
    while (seen.has(name)) name = `${base}#${k++}`;
    seen.add(name);
    return { ...n, name };
  });

  // 把程序测出的最优节点排在最前：url-test 平手时优先用它
  const bestNode = best
    ? unique.find((n) => n.server === best.server && n.port === best.port)
    : null;
  const ordered = bestNode
    ? [bestNode, ...unique.filter((n) => n !== bestNode)]
    : unique;

  const lines = [
    '# 由 tdl Web GUI 生成 —— 请勿手工编辑，每次选优都会覆盖',
    `mixed-port: ${port}`,
    'allow-lan: false',
    'bind-address: 127.0.0.1',
    // 控制接口：设置页用它读取「当前选了哪个节点、转发量多少」。
    // 只绑环回，且不设 secret —— 本机 GUI 自己用，端口也随机。
    `external-controller: 127.0.0.1:${port + 1}`,
    // 必须用 rule 模式：global 模式下 mihomo 会忽略 rules，全部走第一个
    // 出站；一旦那个出站不可用，部分版本会静默回退直连——实测表现为
    // 「能上网但出口是本机 IP」，看起来像成功，其实流量根本没进隧道。
    'mode: rule',
    'log-level: warning',
    'ipv6: false',
    'proxies:',
  ];
  for (const n of ordered) lines.push(nodeProxy.toMihomoProxy(n));
  lines.push('proxy-groups:');
  // url-test：内核用真实请求定期比较节点，自动切到最快的可用项。
  // 比固定选一个稳——我们自己的测速只验证 TCP/TLS 能连，不代表能访问目标站。
  lines.push('  - name: AUTO');
  lines.push('    type: url-test');
  lines.push('    url: https://www.gstatic.com/generate_204');
  lines.push('    interval: 300');
  lines.push('    tolerance: 50');
  lines.push('    lazy: false');
  lines.push('    proxies:');
  for (const n of ordered) lines.push(`      - ${JSON.stringify(n.name)}`);
  lines.push('rules:');
  // 所有流量都走 AUTO；不写 DIRECT 兜底规则，避免「节点全挂时静默直连」
  lines.push('  - MATCH,AUTO');
  lines.push('');
  return lines.join('\n');
}

// ---- 进程管理 ---------------------------------------------------------------

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

// 挑空闲端口：优先用户指定的，被占用就顺延（不打断用户已有客户端）。
async function pickPort(preferred) {
  const start = Number(preferred) || 0;
  if (start > 0 && await portFree(start)) return start;
  for (let p = 17890; p < 17960; p++) {
    if (await portFree(p)) return p;
  }
  throw new Error('找不到可用的本地端口');
}

function tailLog(n = 20) {
  try {
    const text = fs.readFileSync(LOG_FILE, 'utf8');
    return text.split('\n').filter((l) => l.trim()).slice(-n).join('\n');
  } catch { return ''; }
}

function stop() {
  const child = runtime.child;
  runtime.stopping = true;
  runtime.child = null;
  runtime.startedAt = 0;
  if (!child) return;
  try { child.kill(); } catch { /* 已退出 */ }
  setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, 2000);
}

function portAccepts(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

// 拉起内核并等它真的能接受连接。
async function start({ nodes, best, preferredPort }) {
  stop();
  const kernel = findKernel();
  if (!kernel.path) throw new Error(kernel.error || '未找到 mihomo 内核');

  const port = await pickPort(preferredPort);
  fs.mkdirSync(KERNEL_DIR, { recursive: true });
  const cfgText = buildConfig(nodes, best, port);
  fs.writeFileSync(CONFIG_FILE, cfgText, { mode: 0o600 });

  const { key, launch } = launcherFor(kernel.path);
  const isBare = !path.isAbsolute(kernel.path);
  if (!isBare) prependPath(path.dirname(path.resolve(kernel.path)));
  else if (process.env.PATH) prependPath(path.dirname(process.execPath));

  const logFd = fs.openSync(LOG_FILE, 'a');
  let child;
  try {
    child = launch(['-d', KERNEL_DIR, '-f', CONFIG_FILE], {
      cwd: KERNEL_DIR,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      shell: false,
    });
  } catch (e) {
    try { fs.closeSync(logFd); } catch { /* 已关 */ }
    throw new Error(`无法启动内核（${key}）：${e.message}`);
  }
  // 子进程已继承该 fd，父进程这份可以关掉
  try { fs.closeSync(logFd); } catch { /* 已关 */ }

  const exited = new Promise((resolve) => {
    child.once('exit', (code, sig) => resolve({ code, sig }));
    child.once('error', (e) => resolve({ error: e.message }));
  });

  runtime.child = child;
  runtime.port = port;
  runtime.startedAt = Date.now();
  runtime.lastError = '';
  runtime.kernelPath = kernel.path;
  runtime.stopping = false;

  const ready = await Promise.race([
    (async () => {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (!runtime.child) return { ok: false, error: '内核已退出' };
        if (await portAccepts(port)) return { ok: true };
      }
      return { ok: false, error: '内核启动超时（端口未就绪）' };
    })(),
    exited.then((r) => ({ ok: false, error: r.error || `内核启动后立即退出（code ${r.code}）` })),
  ]);

  if (!ready.ok) {
    const detail = tailLog(12);
    stop();
    runtime.lastError = ready.error;
    throw new Error(`${ready.error}${detail ? `\n${detail}` : ''}`);
  }

  // 崩溃只记录，不自动重启：自动重启容易变成死循环，交给下一次选优/手动重载
  child.once('exit', (code) => {
    if (runtime.stopping || runtime.child !== child) return;
    runtime.child = null;
    runtime.lastError = `内核异常退出（code ${code}）`;
    console.error(`[kernel] ${runtime.lastError}`);
  });

  console.log(`[kernel] 已启动：${kernel.path}（${kernel.source}）→ socks5://127.0.0.1:${port}`);
  return { port, kernel: kernel.path, source: kernel.source };
}

function stats() {
  return {
    running: !!runtime.child,
    port: runtime.port,
    controlPort: runtime.port ? runtime.port + 1 : 0,
    pid: runtime.child ? runtime.child.pid : 0,
    startedAt: runtime.startedAt,
    lastError: runtime.lastError,
    kernelPath: runtime.kernelPath,
    logTail: runtime.lastError ? tailLog(12) : '',
  };
}

// 问内核「现在实际在用哪个节点」。这是判断「节点代理是否真的在工作」的
// 唯一可信依据——我们自己的测速只代表能连，内核的 now 才是真正在跑的。
async function liveStatus() {
  const st = stats();
  if (!st.running || !st.controlPort) return { ...st, proxy: null };
  const ctl = `http://127.0.0.1:${st.controlPort}`;
  const get = async (p) => {
    const res = await fetch(ctl + p, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`内核接口 ${p} 返回 ${res.status}`);
    return res.json();
  };
  try {
    // AUTO 组的 now 就是内核当前选中的节点
    const group = await get('/proxies/AUTO');
    return { ...st, proxy: { name: group.now, type: group.type, all: group.all || [] } };
  } catch (e) {
    return { ...st, proxy: null, controlError: String(e.message || e) };
  }
}

module.exports = {
  start,
  stop,
  stats,
  liveStatus,
  findKernel,
  buildConfig,
  pickPort,
  portAccepts,
  KERNEL_DIR,
  CONFIG_FILE,
};
