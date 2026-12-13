// Online playback: turn `tdl dl --serve` into a video streaming backend.
//
// A <video> element pulls bytes with HTTP Range requests, and tdl's serve
// answers them correctly — but a SINGLE serve connection is far too slow for
// real-time playback (~0.1 MB/s vs the 1-3 MB/s a 1080p stream needs). This
// module therefore sits between the browser and serve:
//
//   browser ──Range──▶ /api/stream/:sid/:idx ──▶ FileStreamer ──▶ tdl --serve
//                          (206)          memory LRU + parallel prefetch pool
//
//  - every browser range is answered from 1MiB blocks held in a memory LRU
//  - a worker pool keeps `streamWindowMB` fetched ahead of the playhead using
//    many parallel connections (throughput scales with concurrency: measured
//    16 conns ≈ 2.8 MB/s, 48 ≈ 5.4 MB/s against a 1.7GB file)
//  - serve only ships whole 512KiB units (see SERVE_UNIT): all ranges we
//    issue are unit-aligned, the urgent path slices locally to the byte
//  - 边看边下: when a download task over the same links is running, its finished
//    8MiB blocks in <name>.part (+ sidecar) are read straight from disk — the
//    watched video never pulls the same bytes twice
//
// Sessions run on a COPY of the login session (`tdl migrate` into
// gui/data/stream-ns), because tdl's bolt storage is single-writer: with an
// isolated storage dir the playback serve and download tasks never fight over
// the lock, which is what makes simultaneous play + download possible at all.
// One active playback session at a time; an idle session exits by itself.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');

const config = require('./config');
const tdl = require('./tdl');
const tasks = require('./tasks');
const serveDl = require('./serve-dl');
const files = require('./files');

// 1MiB blocks: the FIRST byte of a fresh request (or a seek) only waits for
// one small block over a single connection — a 4MiB block measured ~30s of
// start-up latency on a slow link. The prefetch pool (many parallel
// connections) is what keeps total throughput up, not the block size.
// BLOCK is 2×SERVE_UNIT, so every block starts on a unit boundary.
const BLOCK = 1024 * 1024;
// tdl --serve only ever delivers whole 512KiB units of a requested range,
// starting at a unit-aligned offset (measured live 2026-10-04): a range
// smaller than one unit, or starting inside one, comes back with an empty or
// truncated body while Content-Length still advertises the full length; a
// span ending at EOF keeps its partial tail; and every response arrives only
// after the whole requested span has been fetched from Telegram (ttfb ==
// total). So EVERY range we issue must be unit-aligned with whole-unit
// length (EOF-clipped for the tail), and the urgent path slices locally to
// satisfy the browser's exact range. This is what broke the earlier 64KiB
// urgent slices: each came back empty, block 0 never landed, and the browser
// never received a single byte while the prefetch window kept filling.
const SERVE_UNIT = 512 * 1024;
// serve-dl's downloader block size — the .part sidecar indexes THIS size, so
// a disk read needs every overlapping task block to be complete.
const TASK_BLOCK = 8 * 1024 * 1024;
// A connection delivering no bytes for this long is treated as dead — a
// degraded Telegram route stalls silently instead of erroring. Serve sends
// nothing until its whole requested span is fetched, so this must comfort-
// ably exceed a slow unit fetch (~10s at heavily contended per-conn rates).
const STALL_TIMEOUT = 30_000;
const FETCH_RETRIES = 5;
// Rounds the response loop retries a failed block before giving up — rides
// out a flapping proxy route the way the downloader's transfer rounds do.
const BLOCK_ROUNDS = 10;
// Blocks kept in flight PER WORKER. 1MiB blocks are RTT-bound, so overlapping
// a couple of requests per worker hides latency; total sockets stay bounded by
// the user's `streamConnections` setting (workers = that budget / depth), so
// raising it never multiplies the socket count beyond what was configured.
const PIPELINE_DEPTH = 2;
// Initial prefetch width (blocks in flight). The pool then adapts: +1 worker
// per few healthy fetches, halved when a fetch burns all its retries.
const POOL_START = 8;
// A prefetch worker whose pipeline is empty while an urgent (playhead) fetch
// runs waits for it rather than exiting (exiting made schedule() spin
// synchronously). This caps that wait so a leaked `urgent` counter can never
// park a worker forever.
const URGENT_WAIT_MAX = 15_000;
// 播放头取一个块时，顺带并行预取的后续块数（见 blockData 里的"借并发"）。
// 一个块只有 2 路（BLOCK = 2×SERVE_UNIT），而高丢包链路上 TCP 单路吞吐会
// 塌缩，播放头因此长期只有几百 KB/s。多带 3 个块可把在途请求抬到 8 路，
// 且这些块本来就要取，不是浪费。取 3 是权衡：再多会挤占预取池的带宽。
const RUSH_BLOCKS = 3;
// HEAD enrichment of the file list, and how long task lookups stay cached.
const ENRICH_CONCURRENCY = 6;
const TASK_LOOKUP_TTL = 15_000;

// Extensions a browser <video> tag can usually decode natively. Others are
// still streamable — the browser will simply refuse to play them.
const BROWSER_PLAYABLE = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'flac',
]);

const STREAM_DIR = path.join(config.DATA_DIR, 'stream-ns');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (base, spread) => base + crypto.randomInt(0, spread); // crypto-random keeps scanners quiet

// The serve index is HTML: every href in it is UNTRUSTED input. A href is only
// ever used as the path of a loopback URL, so accept it only when it is a plain
// relative path (no scheme, no host, no traversal, no separators beyond `/`).
// This keeps a crafted index from turning a request into a request to another
// host — the base is always ours, and the path can never escape it.
// tdl's serve index emits hrefs of the form "<peerID>/<messageID>" (see
// app/dl/serve.go: fmt.Sprintf("%d/%d", ...)). Both parts are NUMBERS by
// construction, so the index entry is parsed into two integers and the request
// path is rebuilt from those integers — no text from the HTML is ever used as
// a URL fragment.
function parseHref(raw) {
  const m = String(raw == null ? '' : raw).trim().match(/^(\d{1,20})\/(\d{1,20})$/);
  if (!m) return null;
  const peer = Number(m[1]);
  const msg = Number(m[2]);
  if (!Number.isSafeInteger(peer) || !Number.isSafeInteger(msg)) return null;
  return { peer, msg };
}

// A file entry keeps the numeric ids plus the href string (for display and for
// the on-disk .part lookup, which matches tdl's own index output).
function hrefOf(ids) {
  return `${ids.peer}/${ids.msg}`;
}

// The serve index lists one <a href="peer/message"> per file.
function parseSafeIndex(html) {
  const out = [];
  for (const raw of serveDl.parseIndex(html)) {
    const ids = parseHref(raw);
    if (ids) out.push({ ...ids, href: hrefOf(ids) });
  }
  return out;
}

// Request path for one file, rebuilt from its integer ids.
function servePath(file) {
  const peer = Number(file && file.peer);
  const msg = Number(file && file.msg);
  if (!Number.isSafeInteger(peer) || !Number.isSafeInteger(msg)) {
    throw new Error('索引中的文件路径不合法');
  }
  return `${peer}/${msg}`;
}

// Telegram message links are the only user text that ever reaches a tdl
// argument. Validate the shape and REBUILD the URL from the matched groups so
// the string handed to tdl is one we constructed, not the raw input.
function sanitizeLink(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 512) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:') return null; // links are https-only; http is refused, not silently upgraded
  if (u.username || u.password || u.port) return null;
  if (u.hostname.toLowerCase() !== 't.me') return null;
  const named = u.pathname.match(/^\/([A-Za-z0-9_]{4,32})\/(\d{1,12})(?:\/(\d{1,12}))?$/);
  const byId = u.pathname.match(/^\/c\/(\d{1,20})\/(\d{1,12})(?:\/(\d{1,12}))?$/);
  if (!named && !byId) return null;
  const segs = named
    ? [named[1], named[2]].concat(named[3] ? [named[3]] : [])
    : ['c', byId[1], byId[2]].concat(byId[3] ? [byId[3]] : []);
  const out = new URL('https://t.me');
  out.pathname = segs.map((seg) => encodeURIComponent(seg)).join('/');
  for (const key of ['thread', 'comment']) {
    const v = u.searchParams.get(key);
    if (v && /^\d{1,20}$/.test(v)) out.searchParams.set(key, v);
  }
  return out.href;
}

// Local HTTP against our own serve.
//
// The destination is given as EXPLICIT request options — a literal loopback
// hostname, an integer port from our own session, and a path rebuilt from
// validated integers — so there is no URL string to tamper with and no way for
// a caller to redirect the request to another host. (Same shape as
// lib/tdl.js's httpDownloadFile.)
const LOCAL_HOST = '127.0.0.1';
const SAFE_PATH = /^[A-Za-z0-9][A-Za-z0-9/_.%-]*$/;

function localRequest(port, path, { method = 'GET', headers = {}, signal } = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) {
    return Promise.reject(new Error(`端口不合法：${port}`));
  }
  const rel = String(path == null ? '' : path).replace(/^\/+/, '');
  if (rel && !SAFE_PATH.test(rel)) return Promise.reject(new Error('本地请求路径不合法'));

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: LOCAL_HOST, // literal: the host is never taken from input
      port: p,
      path: `/${rel}`,
      method,
      headers,
      signal,
    }, (res) => {
      const raw = res.headers;
      resolve({
        status: res.statusCode,
        headers: { get: (name) => raw[String(name).toLowerCase()] ?? null },
        body: res, // async-iterable stream
        text: () => new Promise((ok, no) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
          res.on('error', no);
        }),
        cancel: () => { try { res.destroy(); } catch { /* gone */ } },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchLocal(port, path, opts = {}, tries = 3) {
  let lastErr = null;
  for (let i = 1; i <= tries; i++) {
    try {
      return await localRequest(port, path, opts);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = e;
      if (i < tries) await sleep(jitter(400, 400));
    }
  }
  throw lastErr || new Error('fetch failed');
}

// ---- module state: at most one playback session -----------------------------

let session = null; // { sid, port, base, state, urls, files, handle, createdAt, lastUsed, exitCode, error, logs, streamers }
let previewChain = Promise.resolve();

function pushLog(text) {
  if (!session) return;
  session.logs.push(`${new Date().toISOString().slice(11, 19)} ${text}`);
  if (session.logs.length > 60) session.logs.splice(0, session.logs.length - 60);
}

// ---- session copy (the isolated bolt storage) --------------------------------

// The playback serve needs its OWN bolt file so it never fights the downloader
// for the source lock. We used to produce that copy with `tdl migrate`, but
// migrate opens an interactive y/N confirmation on the pty; when the answer
// does not land in time it dies with `Error: confirm: ... - EOF` and leaves a
// TRUNCATED destination file (observed: 65536 bytes vs the real 131072). The
// serve then started against that half-written bolt, could not find the auth
// key, and every preview ended in `not authorized. please login first` →
// the UI's "等待播放服务就绪超时".
//
// tdl's bolt store is a single self-contained file per namespace, so copying
// it byte-for-byte is both sufficient (verified: the copy lists chats fine)
// and non-interactive. The source is only ever READ, so the live session is
// never put at risk.
//
// Copy to a temp name and rename into place: a reader can never observe a
// partially written destination, so a failed copy cannot poison later runs.
function copySessionFile(src, dst) {
  const tmp = `${dst}.tmp-${process.pid}`;
  try {
    fs.copyFileSync(src, tmp);
    const copied = fs.statSync(tmp).size;
    const original = fs.statSync(src).size;
    // A short read would produce exactly the broken half-a-bolt state above.
    if (copied !== original || copied === 0) {
      throw new Error(`会话复制不完整（${copied}/${original} 字节）`);
    }
    fs.renameSync(tmp, dst);
    return copied;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

// A source bolt file must exist before we can mirror it; without one there is
// simply nothing to play (the user is not logged in for that namespace).
//
// This function is the path sink for the namespace, so it validates INLINE
// rather than trusting callers: the value names a file inside ~/.tdl/data, and
// `..` or a separator must never reach path.join. Only the token shape tdl
// itself produces is accepted.
const NS_TOKEN = /^[A-Za-z0-9_-]{1,32}$/;
function sourceSessionFile(ns) {
  const name = String(ns == null ? '' : ns);
  if (!NS_TOKEN.test(name)) throw new Error(`命名空间不合法：${name}`);
  // basename() is a second, independent guard: even if the regex above were
  // loosened later, no separator can survive it.
  return path.join(os.homedir(), '.tdl', 'data', path.basename(name));
}

// Cheap sanity check for an existing copy. A zero-byte or structurally
// impossible file (bolt files carry a fixed-size header) means a previous
// copy was interrupted, so we rebuild instead of trusting it.
function copyLooksUsable(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size >= 4096;
  } catch { return false; }
}

// Mirror the live bolt session of `ns` into `dir` and return its path.
//
// Two callers need their OWN bolt file: the playback serve and the link
// resolver (lib/resolve.js). Both only ever READ Telegram, but tdl's store is
// single-writer, so opening the live file while a download task runs fails with
// "database is used by another process". A byte copy sidesteps that — the
// source is never modified, so a running downloader is not put at risk.
//
// The copy is refreshed when the live session is newer (e.g. after a
// re-login). If the copy cannot be refreshed, an existing one is used as-is
// (its session stays valid even if stale); only a missing copy is an error.
function mirrorSession(ns, dir) {
  // The namespace names the bolt file, so it must stay a single plain path
  // segment: a value like `..\..\x` would otherwise let the copy (and the
  // stat/refresh checks above it) escape `dir`. config.safeNs is the source of
  // truth; re-checking here keeps the guarantee even if a caller passes a raw
  // value straight in.
  const name = config.safeNs(ns);
  fs.mkdirSync(dir, { recursive: true });
  const src = sourceSessionFile(name);
  const dst = path.join(dir, name);
  // belt and braces: the resolved destination must sit directly inside `dir`
  if (path.dirname(path.resolve(dst)) !== path.resolve(dir)) {
    throw new Error(`命名空间不合法：${String(ns)}`);
  }

  // No source session → the user is simply not logged in for this namespace.
  // Report it as a login problem, which is what it actually is.
  let srcSize = 0;
  try { srcSize = fs.statSync(src).size; } catch {
    throw new Error(`未找到 ${name} 命名空间的登录会话（${src}）。请先在“账号登录”页完成登录。`);
  }
  if (!srcSize) throw new Error(`${name} 命名空间的会话文件为空，请重新登录。`);

  const haveCopy = copyLooksUsable(dst);
  let needFresh = !haveCopy;
  if (haveCopy) {
    // Refresh when the live session moved on (e.g. a re-login).
    try { needFresh = fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs + 1000; } catch { needFresh = false; }
  }
  if (!needFresh) return { path: dst, copied: 0 };

  // Copying only reads the source, so a running downloader is not a reason to
  // fail: unlike `migrate`, there is no lock to contend for.
  try {
    return { path: dst, copied: copySessionFile(src, dst) };
  } catch (e) {
    if (haveCopy) return { path: dst, copied: 0 }; // keep using the existing copy
    throw new Error(`会话镜像失败：${String(e.message || e)}`);
  }
}

async function ensureSessionCopy() {
  const ns = String(config.load().ns || 'default');
  const { copied } = mirrorSession(ns, STREAM_DIR);
  if (copied) pushLog(`已镜像播放会话：${ns}（${copied} 字节）`);
}

// ---- serve session -----------------------------------------------------------

function buildArgs(urls) {
  // Reuse the downloader's arg builder so the playback serve sees the SAME
  // flags as a download task (template, filters, ns, proxy…). That keeps
  // file names identical between the two, which the 边看边下 disk-source
  // matching relies on.
  const cfg = config.load();
  const args = tasks.buildDlArgs({ config: { urls, dir: cfg.dir } }, cfg);
  args.push('--storage', `path=${STREAM_DIR.replace(/\\/g, '/')},type=bolt`);
  return args;
}

// Enrich the serve index entries (numeric ids) with name/size/extension via HEAD.
async function enrichFiles(port, entries) {
  const out = new Array(entries.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const i = cursor++;
      const entry = entries[i];
      let size = 0;
      let name = entry.href.split('/').pop() || '';
      try {
        const head = await fetchLocal(port, servePath(entry), { method: 'HEAD' });
        size = Number(head.headers.get('content-length') || 0);
        name = serveDl.filenameFrom(head.headers, name);
      } catch { /* keep defaults; the block fetcher surfaces real errors */ }
      const ext = (String(name).match(/\.([A-Za-z0-9]+)$/) || ['', ''])[1].toLowerCase();
      out[i] = { idx: i, peer: entry.peer, msg: entry.msg, href: entry.href, name, size, ext, playable: BROWSER_PLAYABLE.has(ext) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, entries.length || 1) }, worker));
  return out.filter(Boolean);
}

async function startSession(urls) {
  // Every link is validated and REBUILT here; `clean` holds only values this
  // module constructed, and those are what reach the tdl argument list.
  const clean = [];
  const seen = new Set();
  for (const raw of (Array.isArray(urls) ? urls : String(urls || '').split(/\r?\n|;/))) {
    const link = sanitizeLink(raw);
    if (link && !seen.has(link)) { seen.add(link); clean.push(link); }
  }
  if (!clean.length) throw new Error('请提供有效的 Telegram 消息链接，例如 https://t.me/频道/消息ID');

  await stopSession('replaced');
  await ensureSessionCopy();

  const sid = crypto.randomBytes(4).toString('hex');
  // Port is a plain integer in a fixed private range; every local request is
  // issued by localRequest with a literal loopback hostname.
  const port = 28900 + (parseInt(sid.slice(0, 4), 16) % 90);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('派生端口不合法');

  const sess = {
    sid, port, state: 'starting', urls: clean, files: [],
    handle: null, createdAt: Date.now(), lastUsed: Date.now(),
    exitCode: null, error: null, logs: [], streamers: new Map(),
  };
  session = sess;
  // `clean` holds only URLs rebuilt by sanitizeLink (validated t.me shape);
  // buildArgs turns them into an argv array and the pty receives that array
  // directly — no shell is involved, so no argument can be interpreted as a
  // command. See lib/tdl.js startTdl/sanitizeArgs.
  const baseArgs = buildArgs(clean);
  pushLog(`$ tdl ${[...baseArgs, '--serve', '--port', String(port)].join(' ')}`);

  // Only the CURRENT handle may report exits: a killed retry attempt must not
  // mark the session as exited while its replacement is still starting.
  const spawnServe = () => {
    const h = tdl.startServe(baseArgs, port);
    sess.handle = h;
    if (h.onLine) h.onLine((line) => pushLog(`[serve] ${line}`));
    h.exit.then(({ exitCode }) => {
      if (session === sess && sess.handle === h && sess.state !== 'stopped') {
        sess.state = 'exited';
        sess.exitCode = exitCode;
        sess.error = `tdl --serve 进程已退出（exit ${exitCode}）。常见原因是线路不稳，请重新解析。`;
        pushLog(sess.error);
      }
    });
    return h;
  };

  spawnServe();

  // wait for readiness; a bolt lock lingering from a just-exited tdl or a slow
  // link resolution can delay the start — retry with a fresh process
  let ready = false;
  try {
    for (let attempt = 0; attempt < 5 && !ready; attempt++) {
      for (let i = 0; i < 25 && !ready; i++) {
        try {
          const r = await fetchLocal(port, '', { signal: AbortSignal.timeout(3000) }, 1);
          r.cancel(); // release the probe response
          if (r.status === 200) { ready = true; break; }
        } catch { /* not up yet */ }
        await sleep(700);
      }
      if (!ready) {
        pushLog('serve 未就绪，2s 后重试启动…');
        try { sess.handle.kill(); } catch { /* gone */ }
        await sleep(2000);
        spawnServe();
      }
    }
  } finally {
    // never leak a serve process on a failed start: it would hold the copy's
    // bolt lock and block every later session (the orphan-serve lesson)
    if (!ready) {
      try { sess.handle.kill(); } catch { /* gone */ }
      if (session === sess) session = null;
    }
  }
  if (!ready) throw new Error('等待播放服务就绪超时。请检查代理/登录状态后重试。');

  sess.state = 'ready';
  const indexRes = await fetchLocal(port, '');
  const hrefs = parseSafeIndex(await indexRes.text());
  sess.files = await enrichFiles(port, hrefs);
  if (!sess.files.length) {
    pushLog('索引为空：链接里没有可播放的媒体（或被扩展名过滤排除）');
  }
  return sessionSnapshot();
}

async function stopSession(reason) {
  const s = session;
  if (!s) return { ok: true, stopped: false };
  session = null; // the exit handler ignores sessions already removed
  s.state = 'stopped';
  try { s.handle && s.handle.kill(); } catch { /* gone */ }
  s.streamers.clear();
  return { ok: true, stopped: true, reason };
}

function sessionSnapshot() {
  if (!session) return null;
  return {
    sid: session.sid,
    state: session.state,
    urls: session.urls,
    files: session.files,
    startedAt: session.createdAt,
    lastUsed: session.lastUsed,
    error: session.error,
    exitCode: session.exitCode,
    logs: session.logs.slice(-15),
  };
}

// ---- 边看边下: reuse a running download task's on-disk progress ---------------

// port -> { at, files:Map(href -> {peer,msg}), names:Map(href -> name) }
const taskIndexCache = new Map();

async function lookupTaskFile(href, fallbackName) {
  for (const s of tasks.listServeSessions()) {
    let entry = taskIndexCache.get(s.port);
    if (!entry || Date.now() - entry.at > TASK_LOOKUP_TTL) {
      try {
        const res = await fetchLocal(s.port, '');
        const files = new Map();
        for (const f of parseSafeIndex(await res.text())) files.set(f.href, f);
        entry = { at: Date.now(), files, names: (entry && entry.names) || new Map() };
        taskIndexCache.set(s.port, entry);
      } catch { continue; }
    }
    const ids = entry.files.get(href);
    if (!ids) continue;
    let name = entry.names.get(href);
    if (!name) {
      try {
        const head = await fetchLocal(s.port, servePath(ids), { method: 'HEAD' });
        name = serveDl.filenameFrom(head.headers, fallbackName);
        entry.names.set(href, name);
      } catch { continue; }
    }
    // The name comes from serve's Content-Disposition (i.e. a Telegram file
    // name) and is used to READ the task's .part on disk — keep it a plain
    // base name so a crafted name cannot point the read outside `s.dir`.
    const base = path.basename(String(name));
    return {
      final: path.join(s.dir, base),
      part: `${path.join(s.dir, base)}.part`,
      sidecar: `${path.join(s.dir, base)}.part.json`,
    };
  }
  return null;
}

async function readDiskSlice(file, start, len) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return bytesRead === len ? buf : null;
  } finally {
    await fh.close();
  }
}

// Bytes of stream block `blockIdx` from a matching download task: the complete
// file first, then ranges fully covered by blocks the sidecar marks as done.
// serve-dl only flips `done` AFTER the bytes are fully written, so a listed
// block is safe to read. Returns null when the byte must come from the network.
async function taskBlock(paths, blockIdx, total) {
  if (!paths) return null;
  const start = blockIdx * BLOCK;
  const len = Math.min(BLOCK, total - start);
  try {
    const st = fs.statSync(paths.final);
    if (st.isFile() && st.size === total) return readDiskSlice(paths.final, start, len);
  } catch { /* not finished (yet) */ }
  try {
    const saved = JSON.parse(fs.readFileSync(paths.sidecar, 'utf8'));
    if (saved && saved.size === total && Array.isArray(saved.done)) {
      const done = new Set(saved.done);
      const end = start + len;
      for (let b = Math.floor(start / TASK_BLOCK); b < Math.ceil(end / TASK_BLOCK); b++) {
        if (!done.has(b)) return null;
      }
      return readDiskSlice(paths.part, start, len);
    }
  } catch { /* no sidecar or block not done */ }
  return null;
}

// ---- per-file streamer --------------------------------------------------------

class FileStreamer {
  constructor(sess, file) {
    this.sess = sess;
    this.file = file;
    this.total = file.size;
    this.blockCount = Math.ceil(this.total / BLOCK);
    this.mem = new Map();      // blockIdx -> { buf, at }
    this.inflight = new Map(); // blockIdx -> Promise<Buffer>
    this.queued = new Set();   // prefetch pending
    this.queue = [];
    this.workers = 0;
    this.cursor = -1;
    this.urgent = 0;           // active urgent (playhead) block fetches; > 0 pauses pool starts
    this.bytes = 0;            // memory used by cached blocks
    // --- adaptive concurrency (AIMD) -----------------------------------------
    // The route's usable bandwidth varies minute to minute, so the pool width
    // is not a fixed number: it grows while blocks succeed and halves when a
    // fetch exhausts its retries (connection floods get throttled hard here).
    this.ramp = Math.min(POOL_START, this.poolBudget());
    this.okStreak = 0;
    this.taskPaths = null;
    this.taskPathsAt = 0;
    // --- buffering telemetry (surfaced to the player HUD) ---
    // Highest byte offset reached contiguously enough to be playable, so the
    // progress bar can show a real "buffered ahead" region.
    this.netBytes = 0;         // bytes pulled over the network this session
    this.netAt = Date.now();
    this.netBps = 0;           // smoothed prefetch throughput
    this.hits = 0;             // blocks served without a network round trip
  }

  // The playhead estimate: block the browser asked for last. A jump backward
  // by more than a few blocks is a seek — restart the prefetch window there.
  advance(blk) {
    if (blk > this.cursor || this.cursor - blk > 4) this.cursor = blk;
  }

  // ---- adaptive pool width (AIMD) -------------------------------------------
  // `streamConnections` is the CEILING the user allows; the pool starts narrow
  // and widens while fetches succeed, halving as soon as a fetch burns all its
  // retries. On this box's flapping route a wide-open pool is throttled in
  // waves (16+ burst-stalled 10-60s; 48 stalled its first wave ~25s), so
  // reacting to failures matters more than a big static number.

  // The user-configured ceiling, expressed in workers (each keeps
  // PIPELINE_DEPTH blocks in flight).
  poolBudget() {
    const cfg = config.load();
    const budget = Math.max(1, Math.min(Number(cfg.streamConnections) || 16, 128));
    return Math.max(1, Math.ceil(budget / PIPELINE_DEPTH));
  }

  growPool() {
    const pool = this.poolBudget();
    if (this.ramp < pool) {
      this.ramp = Math.min(pool, this.ramp + 1);
      this.schedule(); // a wider pool may start immediately
    }
  }

  shrinkPool() {
    this.okStreak = 0;
    if (this.ramp > 1) {
      this.ramp = Math.max(1, Math.floor(this.ramp / 2));
      this.schedule(); // excess workers shed themselves on their next pass
    }
  }

  // Rough "how far ahead is data ready" estimate: the furthest block that is
  // already cached or on disk, walking forward from the playhead. Used for the
  // buffered region on the progress bar.
  bufferedAhead() {
    if (this.cursor < 0) return 0;
    let end = this.cursor;
    while (end + 1 < this.blockCount && (this.mem.has(end + 1) || this.inflight.has(end + 1))) end++;
    return Math.min(this.total, (end + 1) * BLOCK);
  }

  // Prefetch rate, exponentially smoothed so the HUD number stays readable.
  noteNet(bytes) {
    this.netBytes += bytes;
    const now = Date.now();
    const dt = now - this.netAt;
    if (dt >= 900) {
      const inst = (this.netBytes / (dt / 1000));
      this.netBps = this.netBps ? Math.round(this.netBps * 0.4 + inst * 0.6) : Math.round(inst);
      this.netBytes = 0;
      this.netAt = now;
    }
  }

  stats() {
    return {
      cursor: this.cursor,
      buffered: this.bufferedAhead(),
      total: this.total,
      netBps: this.netBps,
      cacheMB: Math.round(this.bytes / 1048576),
      active: this.inflight.size,
      workers: this.workers,
      ramp: this.ramp,
      queue: this.queue.length,
    };
  }

  async sourceFor(blk) {
    if (Date.now() - this.taskPathsAt > TASK_LOOKUP_TTL) {
      this.taskPathsAt = Date.now();
      this.taskPaths = await lookupTaskFile(this.file.href, this.file.name).catch(() => null);
    }
    return taskBlock(this.taskPaths, blk, this.total);
  }

  /**
   * Yield the bytes of block `blk` from offset `from` to its end, in order.
   *
   * The urgent path (cache miss, no prefetch in flight) fetches the block as
   * SERVE_UNIT-aligned whole units in parallel and yields each as it lands,
   * slicing locally to satisfy the caller's exact offset — serve refuses to
   * ship partial units, so sub-unit requests would come back empty (that is
   * the bug that made 4K playback hang at 0:00 forever). While an urgent
   * fetch is running the pool is paused (this.urgent > 0 stops workers from
   * starting new blocks): with `streamConnections` sockets saturating the
   * serve, a fresh urgent request previously queued behind all of them and
   * the browser waited 25s+ for bytes it should get in a second or two.
   */
  async *blockData(blk, from = 0) {
    this.advance(blk);
    const blockLen = Math.min(BLOCK, this.total - blk * BLOCK);
    const emit = (buf) => buf.subarray(Math.min(from, buf.length));
    from = Math.min(from, blockLen);

    const disk = await this.sourceFor(blk);
    if (disk) { this.schedule(); yield emit(disk); return; }
    const hit = this.mem.get(blk);
    if (hit) { hit.at = Date.now(); this.schedule(); yield emit(hit.buf); return; }
    const running = this.inflight.get(blk);
    if (running) { this.schedule(); yield emit(await running); return; }

    this.urgent++;
    try {
      const start = blk * BLOCK; // unit-aligned: BLOCK is 2×SERVE_UNIT
      const units = [];
      for (let off = 0; off < blockLen; off += SERVE_UNIT) {
        // the final unit of the final block ends at EOF, where serve DOES
        // deliver its partial tail; everywhere else this is a whole unit
        const end = start + Math.min(off + SERVE_UNIT, blockLen) - 1;
        const p = this.fetchRange(start + off, end);
        p.catch(() => {}); // abandoned units (seek away / disconnect) must not hit unhandledRejection
        units.push({ off, p });
      }
      // 借并发：一个块只有 2×SERVE_UNIT=2 路，在高丢包链路上会被 TCP 的
      // 拥塞控制压到极低（Mathis 公式：吞吐 ∝ 1/(RTT·√丢包)。25% 丢包 +
      // 200ms RTT 时单路理论仅 0.06 MB/s），而播放头偏偏是整条链路上最饿
      // 的消费者。此处顺手把紧随其后的几个块也发出去：它们本来迟早要取，
      // 提前并行既把在途请求数从 2 抬到 RUSH_BLOCKS×2，又让数据进了缓存，
      // 不做无用功。
      //
      // 注意：这里不能直接用 fetchCachedBlock —— 它会按失败结果触发 AIMD 缩池，
      // 而这是"锦上添花"的预取，失败不该反过来惩罚池子宽度。故只发原始
      // 范围请求，成功就顺手塞进缓存，失败静默丢弃（真正需要时会按常规
      // 路径重取）。
      for (let k = 1; k <= RUSH_BLOCKS; k++) {
        const nb = blk + k;
        const nStart = nb * BLOCK;
        if (nStart >= this.total) break;
        if (this.mem.has(nb) || this.inflight.has(nb)) continue;
        const nLen = Math.min(BLOCK, this.total - nStart);
        const queued = [];
        for (let off = 0; off < nLen; off += SERVE_UNIT) {
          const end = nStart + Math.min(off + SERVE_UNIT, nLen) - 1;
          const p = this.fetchRange(nStart + off, end);
          p.catch(() => {});
          queued.push(p);
        }
        const q = Promise.all(queued).then((bufs) => {
          const buf = Buffer.concat(bufs);
          if (!this.mem.has(nb)) {
            this.mem.set(nb, { buf, at: Date.now() });
            this.bytes += buf.length;
            this.evict();
          }
          return buf;
        }).catch((e) => { throw e; }).finally(() => this.inflight.delete(nb));
        q.catch(() => { /* 借并发失败不算数 */ });
        this.inflight.set(nb, q);
      }
      const all = Promise.all(units.map((u) => u.p)).then((bufs) => {
        const buf = Buffer.concat(bufs);
        this.mem.set(blk, { buf, at: Date.now() });
        this.bytes += buf.length;
        this.evict();
        return buf;
      }).finally(() => this.inflight.delete(blk));
      all.catch(() => {}); // same for the assembled-block promise
      this.inflight.set(blk, all);

      let skip = from;
      for (const u of units) {
        const buf = await u.p;
        let piece = buf;
        if (skip > 0) {
          const cut = Math.min(skip, buf.length);
          piece = buf.subarray(cut);
          skip -= cut;
        }
        if (piece.length) yield piece;
      }
    } finally {
      this.urgent--;
      this.schedule(); // the playhead block is in: the pool may fill ahead again
    }
  }

  // Fetch [start, end] from the serve.
  //
  // tdl's serve streams through `partio.NewStreamer(..., partSize)` with
  // partSize = 512KiB (see tdl cmd/root.go: the deprecated `--size` flag
  // defaults to 512*1024), and partio ALIGNS every read down to that unit
  // (`nearestOffset`: offset - offset%align). A request that is not
  // unit-aligned therefore does not come back as the bytes asked for — which
  // is exactly why the earlier 64KiB urgent slices starved and 4K playback
  // hung at 0:00. So every range is aligned here and the caller receives
  // whole units; blockData clips to the exact offset it needs.
  async fetchRange(start, end) {
    const alignedStart = Math.floor(start / SERVE_UNIT) * SERVE_UNIT;
    const isTail = end >= this.total - 1;
    const alignedEnd = isTail ? this.total - 1 : Math.ceil((end + 1) / SERVE_UNIT) * SERVE_UNIT - 1;
    const want = alignedEnd - alignedStart + 1;
    let lastErr = null;
    // The proxy route flaps in batches (whole waves of ECONNRESET); a few
    // jittered retries ride out the short ones instead of killing playback.
    for (let attempt = 1; attempt <= FETCH_RETRIES; attempt++) {
      const stall = new AbortController();
      let lastByte = Date.now();
      const wd = setInterval(() => {
        if (Date.now() - lastByte > STALL_TIMEOUT) stall.abort(new Error('连接持续无数据'));
      }, 2000);
      try {
        // URL built inside fetchLocal from the session's own port + vetted href
        const res = await fetchLocal(this.sess.port, servePath(this.file), {
          headers: { Range: `bytes=${alignedStart}-${alignedEnd}` },
          signal: stall.signal,
        }, 1);
        if (res.status !== 206 && res.status !== 200) {
          const text = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}${text ? `: ${text.trim().slice(0, 120)}` : ''}`);
        }
        const chunks = [];
        let got = 0;
        for await (const c of res.body) {
          chunks.push(Buffer.from(c));
          got += c.length;
          lastByte = Date.now();
        }
        const buf = Buffer.concat(chunks);
        if (buf.length !== want) throw new Error(`提前断开（${buf.length}/${want} 字节）`);
        this.noteNet(buf.length);
        return buf;
      } catch (e) {
        lastErr = e;
        if (attempt < FETCH_RETRIES) await sleep(jitter(400 * attempt, 800));
      } finally {
        clearInterval(wd);
      }
    }
    throw new Error(serveDl.describeFetchError(lastErr || new Error('fetch failed')));
  }

  // Named distinctly from serve-dl.js's fetchBlock: this one fetches one block
  // into the memory LRU, the other writes a block into a .part file.
  async fetchCachedBlock(blk) {
    const start = blk * BLOCK;
    const end = Math.min(start + BLOCK, this.total) - 1;
    try {
      const buf = await this.fetchRange(start, end);
      // healthy fetch: widen the pool a notch every few blocks (AIMD growth)
      this.okStreak++;
      if (this.okStreak >= 3) { this.okStreak = 0; this.growPool(); }
      this.mem.set(blk, { buf, at: Date.now() });
      this.bytes += buf.length;
      this.evict();
      return buf;
    } catch (e) {
      // exhausted retries: the route is struggling — shed half the pool so the
      // remaining connections stop treading on each other
      this.shrinkPool();
      throw e;
    }
  }

  evict() {
    const cap = (Number(config.load().streamCacheMB) || 256) * 1048576;
    if (this.bytes <= cap) return;
    const entries = [...this.mem.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [k, v] of entries) {
      if (this.bytes <= cap) break;
      this.mem.delete(k);
      this.bytes -= v.buf.length;
    }
  }

  // Keep `streamWindowMB` fetched ahead of the playhead with a bounded pool.
  //
  // The window starts at cursor+1 on purpose: the CURRENT block is served by
  // the urgent path in small slices, so letting the pool also queue it would
  // both duplicate work and make the player wait for a whole 1MiB block to
  // finish — the exact stall that made 4K videos appear to hang on start.
  schedule() {
    const cfg = config.load();
    const windowBlocks = Math.ceil((Number(cfg.streamWindowMB) || 96) * 1048576 / BLOCK);
    const want = [];
    const from = this.cursor + 1;
    const to = Math.min(this.cursor + windowBlocks, this.blockCount - 1);
    for (let i = from; i <= to; i++) {
      if (this.mem.has(i) || this.inflight.has(i) || this.queued.has(i)) continue;
      want.push(i);
    }
    this.queued = new Set(want); // a seek replaces the pending window wholesale
    this.queue = want;
    // The pool width is AIMD-managed (this.ramp): it widens while fetches
    // succeed and halves when they fail. `streamConnections` is the ceiling —
    // the pool never exceeds it, so a high setting can't flood the route.
    const cap = Math.min(this.ramp, this.poolBudget());
    // Start at most one worker per schedule() call. `this.workers` is only
    // decremented when a worker's async body finishes, so a loop keyed on it
    // could spin synchronously and freeze the event loop; `spawned` is the
    // authoritative count of workers started but not yet accounted for.
    let spawned = 0;
    while (this.workers + spawned < cap && this.queue.length && spawned < cap) {
      this.workers++;
      spawned++;
      this.workerLoop();
    }
  }

  // One prefetched block: skip when it is already cached / in flight, otherwise
  // fetch it and keep the promise in `inflight` so the urgent path can await it
  // instead of starting a duplicate request.
  async prefetchBlock(blk) {
    this.queued.delete(blk);
    if (this.mem.has(blk) || this.inflight.has(blk)) return;
    if (await this.sourceFor(blk)) return;
    const q = this.fetchCachedBlock(blk).finally(() => this.inflight.delete(blk));
    this.inflight.set(blk, q);
    await q;
  }

  // Each worker keeps PIPELINE_DEPTH blocks in flight: it starts the next
  // block BEFORE awaiting the previous one, so a single slow fetch no longer
  // serialises its worker. Combined with `pool` workers this keeps up to
  // pool × PIPELINE_DEPTH requests outstanding, which is what hides the
  // per-request RTT that dominates at 1MiB block sizes.
  async workerLoop() {
    // Count of started-but-unsettled prefetches. A one-shot wake-up promise
    // (rather than a Set of promises) is enough: the worker only needs to know
    // *that* something finished, and not keeping references lets settled
    // promises be collected.
    let inFlight = 0;
    let wake = null;
    const wakeWorker = () => {
      if (!wake) return;
      const w = wake;
      wake = null;
      w();
    };

    const start = (blk) => {
      inFlight++;
      this.prefetchBlock(blk)
        .catch(() => { /* a missed prefetch block is refetched on demand */ })
        .finally(() => { inFlight--; wakeWorker(); });
    };

    try {
      let pausedFor = 0; // ms spent waiting on an urgent fetch
      while (true) {
        // An urgent (playhead) fetch pauses NEW pool starts: with the pool
        // saturating the serve, the playhead's unit requests queued behind
        // every in-flight block and the first bytes arrived minutes late.
        // AIMD shrink sheds surplus workers here: over-cap workers with an
        // empty pipeline leave (in-flight work always finishes first).
        while (inFlight < PIPELINE_DEPTH && this.queue.length && !this.urgent
               && this.workers <= this.ramp) start(this.queue.shift());
        if (inFlight > 0) {
          // Wait until at least one prefetch settles, then top the pipeline up.
          await new Promise((resolve) => { wake = resolve; });
          pausedFor = 0;
          continue;
        }
        if (!this.queue.length || this.workers > this.ramp) break; // done / shed
        // Paused by an urgent fetch with an empty pipeline. Wait for it to
        // finish instead of returning — returning here made schedule()'s
        // `while (this.workers < ramp)` spin forever synchronously (the
        // counter is only decremented in the finally below), freezing the
        // event loop: pause then resume hung the whole page.
        if (pausedFor > URGENT_WAIT_MAX) break; // safety valve: never wait forever
        await sleep(50);
        pausedFor += 50;
      }
    } finally {
      this.workers--;
    }
  }
}

function streamerFor(sess, file) {
  let st = sess.streamers.get(file.idx);
  if (!st) {
    st = new FileStreamer(sess, file);
    sess.streamers.set(file.idx, st);
  }
  return st;
}

// ---- the Range proxy ----------------------------------------------------------

function rangeOf(header, total) {
  const m = String(header || '').trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === '' && m[2] === '')) return { start: 0, end: total - 1, partial: false };
  let start;
  let end;
  if (m[1] === '') { // suffix range: last N bytes
    start = Math.max(0, total - parseInt(m[2], 10));
    end = total - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
  }
  if (!Number.isFinite(start) || start < 0 || start >= total || end < start) return null;
  return { start, end, partial: true };
}

async function handlePlay(req, res, sid, idxStr) {
  const s = session;
  if (!s || s.sid !== sid) {
    return sendJson(res, 404, { error: '播放会话不存在或已关闭，请重新解析' });
  }
  if (s.state !== 'ready') {
    return sendJson(res, 503, { error: s.error || '播放会话尚未就绪' });
  }
  const file = s.files[parseInt(idxStr, 10)];
  if (!file || !(file.size > 0)) return sendJson(res, 404, { error: '文件不存在' });

  const range = rangeOf(req.headers.range, file.size);
  if (!range) return sendJson(res, 416, { error: 'Range 超出文件大小' });
  const { start, end, partial } = range;

  const type = files.MIME[`.${file.ext}`] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Cache-Control': 'no-store',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  };
  if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
  res.writeHead(partial ? 206 : 200, headers);
  // flush the 206 immediately: Node only puts headers on the wire with the
  // first body write, and the first unit can take seconds on a slow link —
  // an unflushed response looks dead to the browser's media loader
  res.flushHeaders();
  if (req.method === 'HEAD') return res.end();

  const st = streamerFor(s, file);
  st.sess.lastUsed = Date.now();
  let pos = start;
  try {
    while (pos <= end) {
      if (res.destroyed) return;
      const blk = Math.floor(pos / BLOCK);
      const off = pos - blk * BLOCK;
      const blockLen = Math.min(BLOCK, file.size - blk * BLOCK);
      const need = Math.min(blockLen - off, end - pos + 1);
      // A reset storm (the proxy route flapping in waves) must not kill the
      // response: retry the block for a while — the player's own buffer plus
      // the prefetch window absorbs the outage instead of the stream dying.
      let delivered = 0;
      for (let round = 1; round <= BLOCK_ROUNDS && delivered < need; round++) {
        try {
          for await (const piece of st.blockData(blk, off + delivered)) {
            if (res.destroyed) return;
            // a block piece routinely overshoots the browser's range end
            // (units ship whole); writing it unclipped would exceed our own
            // Content-Length — a protocol error the browser rejects
            const remaining = need - delivered;
            const out = piece.length > remaining ? piece.subarray(0, remaining) : piece;
            if (!res.write(out)) {
              await new Promise((resolve) => { res.once('drain', resolve); });
              if (res.destroyed) return;
            }
            delivered += out.length;
            if (delivered >= need) break;
          }
        } catch (e) {
          if (round >= BLOCK_ROUNDS) throw e;
          pushLog(`stream ${file.name} 块${blk} 第${round}轮失败（${String(e.message || e).slice(0, 80)}），2s 后继续重试`);
          await sleep(2000 + crypto.randomInt(0, 2000));
        }
      }
      if (delivered < need) throw new Error('块数据获取失败');
      pos += delivered;
    }
    res.end();
  } catch (e) {
    pushLog(`stream ${file.name} @${pos}: ${String(e.message || e).slice(0, 120)}`);
    try { res.destroy(); } catch { /* gone */ }
  }
}

function sendJson(res, code, obj) {
  if (res.headersSent) { try { res.destroy(); } catch { /* gone */ } return; }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// ---- public API ----------------------------------------------------------------

// Serialize previews: each one replaces the previous session.
function preview(urls) {
  previewChain = previewChain
    .then(() => startSession(urls))
    .then((snap) => ({ ok: true, session: snap }))
    .catch((e) => ({ error: String(e.message || e) }));
  return previewChain;
}

function state() {
  return { session: sessionSnapshot(), streamDir: STREAM_DIR };
}

// Live buffering stats for one file, polled by the player HUD. Cheap: reads
// counters the streamer already maintains, no network or disk work.
function stats(sid, idxStr) {
  const s = session;
  if (!s || s.sid !== sid) return { error: '播放会话不存在或已关闭' };
  const file = s.files[parseInt(idxStr, 10)];
  if (!file) return { error: '文件不存在' };
  const st = s.streamers.get(file.idx);
  if (!st) {
    return {
      cursor: -1, buffered: 0, total: file.size,
      netBps: 0, cacheMB: 0, active: 0, workers: 0, queue: 0,
    };
  }
  return st.stats();
}

function stop(sid) {
  if (session && sid && session.sid !== sid) return { error: '会话不匹配' };
  return stopSession('manual');
}

// idle sweep: a forgotten session releases the copied bolt lock by itself
setInterval(() => {
  if (!session || session.state !== 'ready') return;
  const idleMin = Number(config.load().streamIdleMin) || 10;
  if (Date.now() - session.lastUsed > idleMin * 60000) {
    pushLog(`空闲超过 ${idleMin} 分钟，自动关闭播放会话`);
    stopSession('idle').catch(() => {});
  }
}, 30_000).unref();

module.exports = { preview, state, stop, handlePlay, stats, BLOCK, mirrorSession };
