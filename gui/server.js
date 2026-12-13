// tdl Web GUI server — static SPA + JSON API + SSE events.
// Node built-ins only (plus node-pty via lib/tdl.js).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./lib/config');
const tdl = require('./lib/tdl');
const tasks = require('./lib/tasks');
const login = require('./lib/login');
const chats = require('./lib/chats');
const files = require('./lib/files');
const desktop = require('./lib/desktop');
const db = require('./lib/db');
const stream = require('./lib/stream');
const resolve = require('./lib/resolve');
const tdlfetch = require('./lib/tdlfetch');
const auth = require('./lib/auth');
const qrrender = require('./lib/qrrender');
const office = require('./lib/office');
const subscription = require('./lib/subscription');
const nodeScheduler = require('./lib/node-scheduler');
const kernel = require('./lib/kernel');

// 认证初始化：迁移旧账号 / 按环境变量引导建号。
// 返回是否需要登录 —— 只有 data/auth.json 存在且有值时才需要（见 lib/auth.js）。
const authRequired = auth.init();

// In-flight auto-download state, polled by the settings page.
let tdlFetchJob = null;

// ---- resolve the tdl executable and make it resolvable by bare name -------
//
// Re-runnable: changing the tdl path on the settings page (or finishing an
// auto-download) calls this again so the new binary is picked up without a
// server restart.
function resolveTdl() {
  const found = config.locateTdl();
  global.TDL_PATH = found || (process.platform === 'win32' ? 'tdl.exe' : 'tdl');
  if (found) {
    const dir = path.dirname(found);
    // The pty starts tdl by bare name; PATH of THIS process is what the OS
    // searches, so put the configured directory first.
    const parts = (process.env.PATH || '').split(path.delimiter).filter((p) => p && p !== dir);
    process.env.PATH = `${dir}${path.delimiter}${parts.join(path.delimiter)}`;
  } else {
    console.warn('[tdl-gui] 未找到 tdl，将依赖 PATH 查找。可在设置页指定 tdl 路径，或使用自动下载。');
  }
  return found;
}
resolveTdl();

const PUBLIC_DIR = path.join(__dirname, 'public');
const HOST = process.env.TDL_GUI_HOST || '127.0.0.1';
const PORT = Number(process.env.TDL_GUI_PORT) || 8560;

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
};

// ---- helpers ---------------------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// 请求体上限。JSON 请求都很小，但「上传」要收 base64 后的整个文件内容
// （base64 比原始字节大 4/3），所以上传单独放宽。
// 前端允许上传到 64MB，对应 base64 约 85.4MB，取 96MB 留余量；
// 其余接口仍旧 1MB —— 不设限会让一个畸形请求把内存吃光。
const BODY_LIMIT_DEFAULT = 1024 * 1024;
const BODY_LIMIT_UPLOAD = 96 * 1024 * 1024;

function readBody(req, limit = BODY_LIMIT_DEFAULT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Normalize a request path and pin it inside baseDir. Returns null on escape.
function pinPath(baseDir, rel) {
  if (typeof rel !== 'string') return null;
  const clean = rel.split(/[\\/]+/).filter((seg) => seg && seg !== '.' && seg !== '..');
  const target = path.resolve(baseDir, ...clean);
  if (target !== baseDir && !target.startsWith(baseDir + path.sep)) return null;
  return target;
}

// 静态资源的版本号：取 public 目录下最新改动时间。
//
// ES module 的 import 图会被浏览器整个缓存，改完前端常常要用户手动强刷才生效
// （调试期间就反复遇到：磁盘与公网返回的都已是新代码，浏览器里跑的还是旧的）。
// html 里给入口脚本挂上这个版本号，脚本一改 URL 就变，模块链自然整体重新加载，
// 不必再指望用户去按 Ctrl+Shift+R。
let staticVersion = '0';
function refreshStaticVersion() {
  const walk = (dir, newest) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return newest; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) newest = walk(p, newest);
      else {
        try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch { /* gone */ }
      }
    }
    return newest;
  };
  staticVersion = String(Math.floor(walk(PUBLIC_DIR, 0)));
}
refreshStaticVersion();

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const target = pinPath(PUBLIC_DIR, rel);
  if (!target) return sendJson(res, 403, { error: 'forbidden' });
  fs.readFile(target, (err, data) => {
    if (err) {
      // SPA fallback for extension-less routes
      if (!path.extname(target)) {
        return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, idx) => {
          if (e2) return sendJson(res, 404, { error: 'not found' });
          res.writeHead(200, { 'Content-Type': STATIC_TYPES['.html'], 'Cache-Control': 'no-cache' });
          res.end(tagEntryScript(idx.toString('utf8')));
        });
      }
      return sendJson(res, 404, { error: 'not found' });
    }
    const type = STATIC_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream';
    // index.html 里把入口脚本的 URL 改成带版本号的，模块图随之整体失效重载
    if (target.endsWith('index.html')) {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(tagEntryScript(data.toString('utf8')));
    }
    // JS 模块：把内部相对 import 也打上版本号，绕开 Cloudflare 的 4 小时缓存
    if (target.endsWith('.js')) {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(tagModuleImports(data.toString('utf8')));
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// 给 index.html 的入口模块打上版本号（见 staticVersion 的说明）。
// 原先只处理了 /js/main.js，漏了样式表：CSS 没有版本号 → 改了 style.css
// （如播放器浮动窗/最大化的样式）浏览器仍用旧副本，表现为「JS 是新的、
// 按钮出来了，但点击没反应 / 样式错乱」。这里把样式表一并挂上版本号。
function tagEntryScript(html) {
  return html
    .replace(/(src="\/js\/main\.js)(["'])/g, `$1?v=${staticVersion}$2`)
    .replace(/(href="\/css\/[^"?]+\.css)(["'])/g, `$1?v=${staticVersion}$2`);
}

// Cloudflare 会给静态资源补上 max-age=14400（实测响应头如此），把源站的
// no-cache 顶掉 —— 于是改完前端要等 4 小时才生效，调试期间被这个坑了很久
// （磁盘、公网 curl 都是新代码，浏览器里跑的还是旧的）。
// 这里给 JS 内部所有相对 import 也挂上版本号：条目 URL 一变，整张模块图
// 都会按新 URL 重新取，绕开边缘缓存。只在文本里做字面替换，不改变语义。
function tagModuleImports(src) {
  return src.replace(
    /\b(from\s*|import\s*\(|import\s*)(["'])(\.{1,2}\/[^"']+\.js)\2/g,
    (_m, kw, q, spec) => `${kw}${q}${spec}?v=${staticVersion}${q}`,
  );
}

// ---- SSE -------------------------------------------------------------------

const sseClients = new Set();

function sseBroadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

tasks.onEvent((event, data) => sseBroadcast(event, data));
login.onEvent((event, data) => sseBroadcast(event, data));

// ---- cached tdl version ----------------------------------------------------

let versionCache = { at: 0, text: '未知' };
async function tdlVersion(force = false) {
  if (!force && versionCache.text !== '未知' && Date.now() - versionCache.at < 3600000) return versionCache.text;
  const res = await tdl.collect(['version'], { timeoutMs: 30000 });
  const m = (res.stdout || '').match(/Version:\s*(\S+)/);
  versionCache = { at: Date.now(), text: m ? m[1] : `未知(${res.exitCode})` };
  return versionCache.text;
}
tdlVersion().catch(() => {});

// Re-verify the remembered login in the background so the UI can show the real
// account state right after a restart. Deferred: the queue is busy with the
// version call, and tdl is single-writer.
setTimeout(() => { login.detectLogin().catch(() => {}); }, 3000);

// ---- MTProto bridge lifecycle -------------------------------------------------
//
// The bridge mirrors the saved settings: enabled + valid links → listening on
// mtprotoPort, otherwise stopped. Resynced at boot and after every settings
// save (same hot-apply pattern as resolveTdl). No credentials here: links
// come from the user's saved config at runtime.
const mtproto = require('./lib/mtproto');
let mtprotoKey = '';
function syncMtprotoBridge() {
  const cfg = config.load();
  const links = cfg.mtprotoEnabled ? mtproto.parseLinks(cfg.mtprotoLinks) : [];
  const key = JSON.stringify(links.map((l) => [l.server, l.port, [...l.secret16]])) + `@${cfg.mtprotoPort}`;
  if (key === mtprotoKey) return Promise.resolve();
  mtprotoKey = key;
  if (!links.length) {
    mtproto.stopBridge();
    console.log('[mtproto] 桥已停止');
    return Promise.resolve();
  }
  return mtproto.startBridge(cfg.mtprotoPort, links)
    .then(() => { console.log(`[mtproto] 桥已启动 socks5://127.0.0.1:${cfg.mtprotoPort}，${links.length} 条链接`); })
    .catch((e) => { console.error(`[mtproto] ${e.message}`); });
}
setTimeout(() => { syncMtprotoBridge(); }, 1500);
// 节点代理自动选优：与 MTProto 桥同样的启动期恢复
setTimeout(() => { try { nodeScheduler.sync(); } catch (e) { console.error(`[node-proxy] ${e.message}`); } }, 4000);

// ---- API router --------------------------------------------------------------

async function api(req, res, pathname, searchParams) {
  const p = pathname;
  const method = req.method;

  // ---- 认证接口（无需会话即可访问，见 lib/auth.js 的 PUBLIC_PATHS） ----

  if (method === 'GET' && p === '/api/auth/status') {
    const cookies = auth.parseCookies(req);
    const token = cookies[auth.sessionCookieName()];
    const v = auth.verifySession(token);
    // required = 是否需要登录（即认证是否已启用）。未启用时前端直接放行进主界面。
    const required = auth.isConfigured();
    return sendJson(res, 200, {
      required,
      configured: required,
      authenticated: required ? v.ok : true,
      username: v.ok ? v.username : null,
      csrf: v.ok ? auth.csrfTokenFor(token) : null,
    });
  }

  // 启用认证：未启用时任何人可调用（本地自用场景下由设置页触发）；
  // 已启用后只允许已登录的管理员改密码。
  if (method === 'POST' && p === '/api/auth/setup') {
    if (auth.isConfigured()) {
      const token = auth.parseCookies(req)[auth.sessionCookieName()];
      if (!auth.verifySession(token).ok) {
        return sendJson(res, 401, { error: 'unauthorized', message: '已启用认证，请先登录' });
      }
    }
    const body = await readBody(req);
    try {
      auth.setAccount(body.username, body.password);
    } catch (e) {
      return sendJson(res, 400, { error: 'invalid', message: String(e.message || e) });
    }
    // 建号即吊销旧会话，并直接给当前请求签发新会话，省去再登一次
    const { token, exp } = auth.issueSession(auth.accountUsername());
    const secure = auth.isSecureRequest(req);
    res.setHeader('Set-Cookie', auth.buildSessionCookie(token, exp, secure));
    return sendJson(res, 200, {
      ok: true,
      required: true,
      username: auth.accountUsername(),
      csrf: auth.csrfTokenFor(token),
      expiresAt: exp,
    });
  }

  // 关闭认证：删掉 data/auth.json，回到本地单机免登录模式（需已登录）
  if (method === 'POST' && p === '/api/auth/disable') {
    if (auth.isConfigured()) {
      const token = auth.parseCookies(req)[auth.sessionCookieName()];
      if (!auth.verifySession(token).ok) {
        return sendJson(res, 401, { error: 'unauthorized', message: '请先登录再关闭认证' });
      }
    }
    auth.removeAccount();
    const secure = auth.isSecureRequest(req);
    res.setHeader('Set-Cookie', auth.buildLogoutCookie(secure));
    return sendJson(res, 200, { ok: true, required: false });
  }

  if (method === 'POST' && p === '/api/auth/login') {
    const ip = auth.clientIp(req);
    const locked = auth.isLockedOut(ip);
    if (locked > 0) {
      return sendJson(res, 429, {
        error: 'too many attempts',
        message: `尝试次数过多，请在 ${locked} 秒后重试`,
        retryAfter: locked,
      });
    }
    if (!auth.isConfigured()) {
      return sendJson(res, 409, { error: 'not configured', message: '管理员账号尚未设置' });
    }
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    // 用户名与密码都校验，但对外统一报“用户名或密码错误”，不泄露哪个错了。
    // 注意：用户名必须与库里已设置的管理员账号严格比对 —— 早先这里只判了
    // `username.length > 0`，等于「非空即通过」，于是 admin / 任意字符串
    // 配上正确密码都能登录，密码校验形同虚设。
    const okUser = auth.verifyUsername(username);
    const okPass = auth.verifyPassword(password);
    if (!okUser || !okPass) {
      const rec = auth.recordFail(ip);
      const left = Math.max(0, auth.MAX_FAILS - rec.count);
      return sendJson(res, 401, {
        error: 'invalid credentials',
        message: left > 0 ? `用户名或密码错误，还可尝试 ${left} 次` : '错误次数过多，账号已临时锁定',
      });
    }
    auth.clearFails(ip);
    // 会话里记录的是真实的账号名，而不是用户随便填的字符串
    const { token, exp } = auth.issueSession(auth.accountUsername());
    const secure = auth.isSecureRequest(req);
    res.setHeader('Set-Cookie', auth.buildSessionCookie(token, exp, secure));
    return sendJson(res, 200, {
      ok: true,
      username,
      csrf: auth.csrfTokenFor(token),
      expiresAt: exp,
    });
  }

  if (method === 'POST' && p === '/api/auth/logout') {
    // 吊销该用户全部会话（无状态令牌必须显式作废，否则旧 Cookie 在过期前仍有效）
    auth.revokeAllSessions();
    const secure = auth.isSecureRequest(req);
    res.setHeader('Set-Cookie', auth.buildLogoutCookie(secure));
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && p === '/api/version') {
    return sendJson(res, 200, { version: versionCache.text, tdlPath: global.TDL_PATH });
  }
  if (method === 'GET' && p === '/api/status') {
    return sendJson(res, 200, {
      version: versionCache.text,
      config: config.load(),
      // 下载表单要用「经服务器模式换算后的目录」，见下方 configPayload 的说明
      downloadDefaults: config.downloadDefaults(),
      login: login.publicState(),
      queue: tdl.queueInfo(),
      sse: sseClients.size,
    });
  }
  // 除了原始配置，一并下发 downloadDefaults()：
  // 它是「经过服务器模式换算后的生效值」。前端若直接读 config.dir，
  // 在服务器模式下会拿到下载目录而不是受管目录，新建下载任务的表单
  // 就会预填错误的路径 —— 服务端与界面必须用同一个真相来源。
  const configPayload = () => ({
    config: config.load(),
    downloadDefaults: config.downloadDefaults(),
  });
  if (method === 'GET' && p === '/api/config') {
    return sendJson(res, 200, configPayload());
  }
  if (method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    const next = config.save(body.config || {});
    // a changed tdl path must take effect immediately, not after a restart
    resolveTdl();
    syncMtprotoBridge(); // the MTProto bridge follows the saved settings too
    nodeScheduler.sync(); // 节点代理的自动选优定时器同样跟随设置
    return sendJson(res, 200, {
      ...configPayload(),
      tdlPath: global.TDL_PATH,
      tdlFound: !!config.locateTdl(),
    });
  }
  // ---- MTProto bridge (lib/mtproto.js) ----
  if (method === 'GET' && p === '/api/mtproto/stats') {
    return sendJson(res, 200, { stats: mtproto.stats() });
  }
  if (method === 'POST' && p === '/api/mtproto/test') {
    // handshake probe for ONE link the user pasted (parsed + private-host
    // guarded in lib/mtproto.js); raw TCP to a public MTProto server only
    const body = await readBody(req);
    try {
      const link = mtproto.parseLink(body.link || '');
      return sendJson(res, 200, { ok: true, result: await mtproto.testLink(link) });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String(e.message || e) });
    }
  }
  // ---- 节点代理：订阅解析（lib/subscription.js）----
  //
  // 服务端会真的去请求用户填的订阅地址，所以目标校验在 lib/subscription.js
  // 里做（只放行公网 http/https，逐跳重校验）。返回的只是展示用的清单：
  // 凭据字段（uuid/password）不下发到页面。
  if (method === 'POST' && p === '/api/proxy/subscription') {
    const body = await readBody(req);
    const cfg = config.load();
    const urls = String(body.urls == null ? cfg.proxySubscriptions : body.urls)
      .split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (!urls.length) return sendJson(res, 400, { error: '请先填写订阅地址' });
    if (urls.length > 10) return sendJson(res, 400, { error: '一次最多解析 10 个订阅地址' });
    // 订阅站通常自身也需要翻墙才能访问；useProxy 默认跟随配置
    const useProxy = body.useProxy == null ? !!cfg.proxySubUseProxy : !!body.useProxy;
    const proxy = useProxy ? String(cfg.proxy || '') : '';
    const results = [];
    for (const url of urls) {
      try {
        results.push({ url, ok: true, ...(await subscription.fetchSubscription(url, { proxy })) });
      } catch (e) {
        results.push({ url, ok: false, error: String(e.message || e) });
      }
    }
    const total = results.reduce((n, r) => n + (r.ok ? r.count : 0), 0);
    return sendJson(res, 200, { results, total, useProxy, proxy });
  }
  // ---- 节点代理：测速选优（lib/node-scheduler.js）----
  //
  // 「测速」只做 TCP/TLS 连通性与延迟，不解析协议；「自动选优」由调度器
  // 按 nodeSelectIntervalMin 定时重跑并切换最优节点。
  if (method === 'POST' && p === '/api/proxy/nodes/probe') {
    const body = await readBody(req);
    const cfg = config.load();
    try {
      const r = await nodeScheduler.runOnce({
        urls: body.urls,
        useProxy: body.useProxy,
        limit: body.limit == null ? cfg.nodeProbeLimit : Number(body.limit),
      });
      return sendJson(res, 200, {
        ok: true,
        best: r.best,
        nodeCount: r.nodeCount,
        ranked: r.ranked.slice(0, 300),
      });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String(e.message || e) });
    }
  }
  if (method === 'GET' && p === '/api/proxy/nodes/state') {
    return sendJson(res, 200, nodeScheduler.publicState());
  }
  // 内核探测：设置页用来提示「本机有没有可用的 mihomo」
  if (method === 'GET' && p === '/api/proxy/kernel/status') {
    const live = await kernel.liveStatus();
    return sendJson(res, 200, { ...live, detected: kernel.findKernel() });
  }
  // 手动重启内核（改完节点/订阅后不必等下一轮自动选优）
  if (method === 'POST' && p === '/api/proxy/kernel/restart') {
    try {
      await nodeScheduler.runOnce({});
      return sendJson(res, 200, { ok: true, state: nodeScheduler.publicState() });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String(e.message || e) });
    }
  }
  if (method === 'POST' && p === '/api/proxy/kernel/stop') {
    kernel.stop();
    return sendJson(res, 200, { ok: true, state: nodeScheduler.publicState() });
  }
  // 立即应用当前选中的节点（把状态落盘并让调度器重排定时器）
  if (method === 'POST' && p === '/api/proxy/nodes/apply') {
    const cfg = config.load();
    nodeScheduler.sync();
    return sendJson(res, 200, {
      ok: true,
      proxyMode: cfg.proxyMode,
      nodeLocalPort: cfg.nodeLocalPort,
      state: nodeScheduler.publicState(),
    });
  }
  // ---- tdl auto-download (lib/tdlfetch.js) ----
  if (method === 'GET' && p === '/api/tdl/status') {
    return sendJson(res, 200, { ...tdlfetch.status(), current: global.TDL_PATH });
  }
  if (method === 'POST' && p === '/api/tdl/download') {
    if (tdlFetchJob) return sendJson(res, 200, { error: '已有下载任务在进行中', ...tdlFetchJob });
    tdlFetchJob = { phase: 'query', message: '准备中…', startedAt: Date.now() };
    tdlfetch.downloadLatest({ onProgress: (p) => { tdlFetchJob = { ...tdlFetchJob, ...p }; } })
      .then((r) => {
        tdlFetchJob = { phase: 'done', message: `已安装 ${r.version || ''}`.trim(), path: r.path, finishedAt: Date.now() };
        resolveTdl(); // pick the fresh binary up at once
      })
      .catch((e) => {
        tdlFetchJob = { phase: 'error', message: String(e.message || e), finishedAt: Date.now() };
      });
    return sendJson(res, 200, { ok: true, started: true });
  }
  if (method === 'GET' && p === '/api/tdl/download') {
    return sendJson(res, 200, tdlFetchJob || { phase: 'idle' });
  }
  if (method === 'GET' && p === '/api/chats') {
    try {
      const r = await chats.listChats({ refresh: searchParams.get('refresh') === '1' });
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 200, { data: null, error: String(e.message || e) });
    }
  }

  if (method === 'GET' && p === '/api/tasks') {
    return sendJson(res, 200, { tasks: tasks.publicList() });
  }
  // 解析粘贴的链接里到底包含哪些资源（相册会展开成多个），供下载页勾选。
  // 走独立的会话副本，不占用下载任务的 bolt 锁。
  if (method === 'POST' && p === '/api/tasks/resolve') {
    const body = await readBody(req);
    const r = await resolve.resolve(body.text || body.urls || '');
    return sendJson(res, 200, r);
  }
  if (method === 'POST' && p === '/api/tasks') {
    const body = await readBody(req);
    const r = tasks.create(String(body.type || ''), body.config || {});
    return sendJson(res, r.error ? 400 : 200, r);
  }
  let m = p.match(/^\/api\/tasks\/([0-9a-f]+)\/cancel$/);
  if (method === 'POST' && m) return sendJson(res, 200, tasks.cancel(m[1]));
  m = p.match(/^\/api\/tasks\/([0-9a-f]+)\/pause$/);
  if (method === 'POST' && m) return sendJson(res, 200, await tasks.pause(m[1]));
  m = p.match(/^\/api\/tasks\/([0-9a-f]+)\/resume$/);
  if (method === 'POST' && m) return sendJson(res, 200, tasks.resume(m[1]));
  m = p.match(/^\/api\/tasks\/([0-9a-f]+)$/);
  if (method === 'GET' && m) {
    const t = tasks.get(m[1]);
    return t ? sendJson(res, 200, { task: t }) : sendJson(res, 404, { error: '任务不存在' });
  }
  if (method === 'DELETE' && m) return sendJson(res, 200, tasks.remove(m[1]));

  // ---- online playback (lib/stream.js) ----
  if (method === 'POST' && p === '/api/stream/preview') {
    const body = await readBody(req);
    const urls = Array.isArray(body.urls) ? body.urls : String(body.urls || '').split(/\r?\n/);
    return sendJson(res, 200, await stream.preview(urls));
  }
  if (method === 'GET' && p === '/api/stream/state') {
    return sendJson(res, 200, stream.state());
  }
  if (method === 'POST' && p === '/api/stream/stop') {
    const body = await readBody(req);
    return sendJson(res, 200, stream.stop(body.sid || ''));
  }
  // live buffering stats for the player HUD (session lookup only — no
  // outbound request, so nothing here is user-controlled beyond the key)
  m = p.match(/^\/api\/stream\/([0-9a-f]+)\/(\d+)\/stats$/);
  if (method === 'GET' && m) {
    return sendJson(res, 200, stream.stats(m[1], m[2]));
  }
  m = p.match(/^\/api\/stream\/([0-9a-f]+)\/(\d+)$/);
  if (m && (method === 'GET' || method === 'HEAD')) {
    return stream.handlePlay(req, res, m[1], m[2]);
  }

  if (method === 'GET' && p === '/api/login') {
    return sendJson(res, 200, login.publicState());
  }
  // 二维码图片：服务端把 tdl 的方块字符矩阵渲染成 PNG，
  // 避免依赖客户端等宽字体（字体缺失会导致矩阵错位、扫不出来）
  if (method === 'GET' && p === '/api/login/qr.png') {
    const st = login.publicState();
    if (!st || !st.qrText) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('no qr');
    }
    const png = await qrrender.renderQrPng(st.qrText, 6);
    if (!png) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('render failed');
    }
    const buf = Buffer.from(png, 'base64');
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    return res.end(buf);
  }
  if (method === 'POST' && p === '/api/login/verify') {
    // re-check the remembered session against tdl (used by the login page)
    const st = await login.detectLogin({ force: searchParams.get('force') === '1' });
    return sendJson(res, 200, st);
  }
  if (method === 'GET' && p === '/api/desktop') {
    // list desktop-client accounts with human-readable names (needs network)
    const cfg = config.load();
    const dir = searchParams.get('dir') || '';
    const passcode = searchParams.get('passcode') || '';
    const r = await desktop.listAccounts(dir, passcode, cfg.proxy);
    return sendJson(res, 200, { ...r, detected: desktop.detect(), hasTool: desktop.hasTool() });
  }

  // ---- persisted form drafts (survive page refresh) ----
  if (method === 'GET' && p === '/api/forms') {
    const key = searchParams.get('key');
    if (key) return sendJson(res, 200, { key, data: db.getForm(key) });
    return sendJson(res, 200, { error: 'missing key' });
  }
  if (method === 'POST' && p === '/api/forms') {
    const body = await readBody(req);
    const key = String(body.key || '');
    if (!key) return sendJson(res, 400, { error: 'missing key' });
    db.setForm(key, body.data || {});
    return sendJson(res, 200, { ok: true });
  }

  // ---- value history for dropdowns (e.g. previously used download dirs) ----
  if (method === 'GET' && p === '/api/recent') {
    const kind = searchParams.get('kind') || '';
    if (!kind) return sendJson(res, 400, { error: 'missing kind' });
    return sendJson(res, 200, { values: db.listRecent(kind, 30) });
  }
  if (method === 'POST' && p === '/api/login') {
    const body = await readBody(req);
    const r = login.start(body);
    return sendJson(res, r.error ? 400 : 200, r);
  }
  if (method === 'POST' && p === '/api/login/input') {
    const body = await readBody(req);
    return sendJson(res, 200, login.submitInput(String(body.value || '')));
  }
  if (method === 'POST' && p === '/api/login/cancel') {
    return sendJson(res, 200, login.cancel());
  }

  if (method === 'GET' && p === '/api/files') {
    return sendJson(res, 200, files.list(searchParams.get('path') || '.'));
  }

  // ---- 文件管理 API（增删改查 / 文本编辑 / 上传）---------------------------
  //
  // 全部为写操作，走 POST（GET 不产生副作用，防 CSRF 的既有设计）；
  // CSRF 令牌校验由上层统一门禁处理，这里只管业务。
  if (method === 'GET' && p === '/api/files/storage') {
    return sendJson(res, 200, config.storageOverview());
  }
  // Office 预览依赖（LibreOffice）是否就绪 —— 设置页据此提示用户
  if (method === 'GET' && p === '/api/files/capabilities') {
    const lo = office.available();
    return sendJson(res, 200, {
      libreoffice: lo.ok,
      libreofficePath: lo.path || '',
      libreofficeHint: lo.hint || '',
      officeExt: [...office.OFFICE_EXT],
    });
  }
  // Office 在线预览：把文档转成 PDF 再交给浏览器内置阅读器。
  // 转换依赖 LibreOffice（soffice）。没装时返回明确的不可用原因，
  // 前端据此降级为「下载后本地查看」，而不是给一个空白框。
  if (method === 'GET' && p === '/api/files/office') {
    const sub = String(searchParams.get('path') || '');
    return sendJson(res, 200, await office.convert(sub));
  }
  if (method === 'GET' && p === '/api/files/text') {
    return sendJson(res, 200, files.readText(String(searchParams.get('path') || '')));
  }
  if (method === 'POST' && p === '/api/files/mkdir') {
    const b = await readBody(req);
    const parent = String(b.path || '.');
    const name = String(b.name || '');
    const sub = files.joinSafe(parent, name);
    if (!sub) return sendJson(res, 400, { error: '目录名非法（不能含 / \\ 或特殊字符）' });
    return sendJson(res, 200, files.mkdir(sub));
  }
  if (method === 'POST' && p === '/api/files/rename') {
    const b = await readBody(req);
    return sendJson(res, 200, files.rename(String(b.path || ''), String(b.name || '')));
  }
  if (method === 'POST' && p === '/api/files/move') {
    const b = await readBody(req);
    return sendJson(res, 200, files.transfer(String(b.path || ''), String(b.dir || '.'), true));
  }
  if (method === 'POST' && p === '/api/files/copy') {
    const b = await readBody(req);
    return sendJson(res, 200, files.transfer(String(b.path || ''), String(b.dir || '.'), false));
  }
  if (method === 'POST' && p === '/api/files/delete') {
    const b = await readBody(req);
    // 默认进回收站（可恢复）；只有显式 hard=true 才真删
    return sendJson(res, 200, files.remove(String(b.path || ''), b.hard === true));
  }
  if (method === 'POST' && p === '/api/files/text') {
    const b = await readBody(req);
    return sendJson(res, 200, files.writeText(String(b.path || ''), b.content));
  }
  if (method === 'POST' && p === '/api/files/upload') {
    let b;
    try {
      b = await readBody(req, BODY_LIMIT_UPLOAD);
    } catch (e) {
      // 不要直接断开连接 —— 前端只会看到「网络错误」，不知道是文件太大。
      return sendJson(res, 413, {
        error: '文件过大',
        message: `上传内容超过 ${Math.round(BODY_LIMIT_UPLOAD / 1024 / 1024)}MB 上限，请改用其他方式放入目录`,
      });
    }
    const dir = String(b.dir || '.');
    const name = files.safeName(String(b.name || ''));
    if (!name) return sendJson(res, 400, { error: '文件名非法' });
    const sub = files.joinSafe(dir, name);
    if (!sub) return sendJson(res, 400, { error: '路径非法' });
    let buf;
    try {
      buf = Buffer.from(String(b.data || ''), 'base64');
    } catch { return sendJson(res, 400, { error: '内容解码失败' }); }
    if (!buf.length) return sendJson(res, 400, { error: '空文件' });
    return sendJson(res, 200, files.saveUpload(sub, buf));
  }

  if (method === 'GET' && p === '/api/files/raw') {
    const sub = String(searchParams.get('path') || '');
    if (sub.includes('..')) return sendJson(res, 400, { error: 'illegal path' });
    const info = files.statSafe(sub);
    if (!info || !info.st.isFile()) return sendJson(res, 404, { error: '文件不存在' });
    const ext = path.extname(info.target).toLowerCase();
    const type = files.MIME[ext] || 'application/octet-stream';
    const inline = searchParams.get('inline') === '1'
      && (type.startsWith('image/') || type.startsWith('video/') || type.startsWith('audio/') || type === 'application/pdf');
    // header values must never contain CR/LF
    const fname = path.basename(info.target).replace(/[\r\n"\\]/g, '_');
    const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fname)}`;
    const size = info.st.size;
    const range = inline ? req.headers.range : null;
    if (typeof range === 'string' && /^\s*bytes=\d*-\d*\s*$/.test(range)) {
      const parts = range.replace(/bytes=/, '').split('-');
      let start = parts[0] ? parseInt(parts[0], 10) : 0;
      let end = parts[1] ? parseInt(parts[1], 10) : size - 1;
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= size) end = size - 1;
      if (start > end) { start = 0; end = size - 1; }
      res.writeHead(206, {
        'Content-Type': type, 'Content-Disposition': disposition,
        'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(info.target, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': type, 'Content-Disposition': disposition,
      'Content-Length': size, 'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(info.target).pipe(res);
    return;
  }

  if (method === 'GET' && p === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('event: hello\ndata: {"ok":true}\n\n');
    sseClients.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 20000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }

  return sendJson(res, 404, { error: 'unknown API' });
}

// ---- server ------------------------------------------------------------------

const server = http.createServer((req, res) => {
  let pathname = '/';
  let searchParams = new URLSearchParams();
  try {
    // fixed base avoids trusting the Host header
    const u = new URL(req.url, 'http://localhost');
    pathname = u.pathname;
    searchParams = u.searchParams;
  } catch {
    return sendJson(res, 400, { error: 'bad request' });
  }
  // ---- 访问认证门禁（在路由分发之前统一拦截） ----
  // 逻辑：/api/* 未登录返回 401 JSON；页面请求未登录则跳转登录页。
  // 登录接口与登录页自身放行（见 lib/auth.js 的 PUBLIC_PATHS）。
  const isApi = pathname.startsWith('/api/');
  // 登录页及其所需静态资源需放行（见 auth.isPublicStatic），
  // 否则未登录时样式/脚本被拦，登录页无法正常工作。
  const isPublicAsset = auth.isPublicStatic(pathname);

  if (!isPublicAsset) {
    const denied = auth.guard(req, res, pathname, req.method || 'GET');
    if (denied) {
      if (isApi) {
        res.writeHead(denied.status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(denied.body));
      } else {
        // 页面请求：跳到登录页，并带上原目标便于登录后返回
        res.writeHead(302, {
          'Location': '/login.html',
          'Cache-Control': 'no-store',
        });
        res.end();
      }
      return;
    }
  }

  if (isApi) {
    api(req, res, pathname, searchParams).catch((e) => {
      try { sendJson(res, 500, { error: String(e.message || e) }); } catch { /* headed out */ }
    });
    return;
  }
  serveStatic(res, pathname);
});

// 临时诊断：记录浏览器实际请求的静态资源 URL（含版本号），
// 用来确认前端缓存问题究竟出在哪一环。可通过 TDLWEB_REQLOG=0 关闭。
if (process.env.TDLWEB_REQLOG !== '0') {
  server.on('request', (req) => {
    if (req.url && (req.url.includes('.js') || req.url.includes('.html'))) {
      console.log(`[req] ${req.url}`);
    }
  });
}

server.listen(PORT, HOST, () => {
  const cfg = config.load();
  console.log('==============================================');
  console.log('  tdl Web GUI 已启动');
  console.log(`  地址: http://${HOST}:${PORT}`);
  console.log(`  tdl:  ${global.TDL_PATH}`);
  console.log(`  代理: ${cfg.proxy || '（未设置，请在设置页配置）'}`);
  console.log(`  下载目录: ${cfg.dir}`);
  if (authRequired) {
    console.log(`  访问认证: 已启用（账号文件 ${auth.AUTH_FILE}）`);
  } else {
    console.log('  访问认证: 未启用 —— 本地单机模式，直接访问无需登录');
    console.log('           如需公网/多人使用，在设置页启用，或放好 data/auth.json');
  }
  console.log('==============================================');
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

process.on('SIGINT', () => { console.log('\n[tdl-gui] bye'); process.exit(0); });
process.on('SIGTERM', () => process.exit(0));
