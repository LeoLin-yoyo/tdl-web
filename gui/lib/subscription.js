// 代理订阅：下载 + 识别格式 + 解析成节点清单。
//
// 参考 FlClash（chen08209/FlClash）的做法：它的 Dart 层只做三件事 ——
//   1. 下载订阅（lib/common/request.dart 的 getFileResponseForUrl，读
//      subscription-userinfo / content-disposition 响应头）
//   2. 存成 <id>.yaml
//   3. 交给 Go 内核 mihomo 校验（validateProfile）
// 格式识别与解析全在内核里：Clash 系 YAML 直接读 proxies:，分享链接走
// convert.ConvertsV2Ray。本文件用纯 JS 复刻「下载 + 识别 + 解析」这一段，
// 不引入内核进程：解析结果只是一份清单，要让这些节点真正承载 tdl 流量，
// 还需要一个把节点协议转成 socks5 的内核侧车（见设置页「节点代理」说明）。
//
// 安全：订阅地址由用户填写，服务端会真的发请求 —— 只放行公网 http/https，
// 环回 / 私有 / 链路本地 / 保留地址一律拒绝，跳转逐跳重新校验。

'use strict';

const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const dns = require('node:dns').promises;

const MAX_BYTES = 8 * 1024 * 1024; // 订阅正文上限，防止一个地址把内存吃光
const TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 3;

// 机场普遍按 UA 决定返回哪种格式（浏览器 UA → base64 链接列表，
// 带 clash 字样 → Clash YAML）。这里选后者：YAML 里的名字、类型更完整。
const USER_AGENT = 'tdl-web-gui/1.0 (ClashMeta)';

// ---- 目标校验 --------------------------------------------------------------

// 只接受公网单播地址：环回、私有、链路本地、CGNAT、组播/保留段全部拒绝，
// 免得一个填错的地址把请求打进内网服务（与 lib/tdlfetch.js 同一套判定）。
function isPublicAddress(ip) {
  if (!ip) return false;
  const v = String(ip).toLowerCase();
  if (v.includes(':')) {
    if (v === '::1' || v === '::') return false;
    if (v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd')) return false;
    if (v.startsWith('ff')) return false;
    const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return isPublicAddress(m[1]);
    return true;
  }
  const parts = v.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false;
  return true;
}

async function assertSafeTarget(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 订阅地址：${u.protocol}`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('订阅地址缺少主机名');
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new Error(`拒绝访问非公网地址：${host}`);
    return host;
  }
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error(`无法解析订阅主机：${host}`);
  for (const a of addrs) {
    if (!isPublicAddress(a.address)) {
      throw new Error(`订阅主机解析到非公网地址，已拒绝：${host} → ${a.address}`);
    }
  }
  return host;
}

// ---- 连接（直连 / 经用户配置的代理） ----------------------------------------

function connectDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`连接超时：${host}:${port}`));
    }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); resolve(sock); });
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

// 顺序读取固定字节数的小工具：握手阶段的数据可能被合并到一个 TCP 包里，
// 不能假设「一次 data 事件正好一步」。
function makeReader(sock) {
  let buf = Buffer.alloc(0);
  let pending = null;
  const pump = () => {
    if (!pending || buf.length < pending.n) return;
    const out = buf.subarray(0, pending.n);
    buf = buf.subarray(pending.n);
    const p = pending;
    pending = null;
    p.resolve(out);
  };
  const onData = (c) => { buf = Buffer.concat([buf, c]); pump(); };
  const onErr = (e) => { if (pending) { const p = pending; pending = null; p.reject(e); } };
  sock.on('data', onData);
  sock.on('error', onErr);
  sock.on('close', () => onErr(new Error('代理连接已关闭')));
  return {
    read: (n) => new Promise((resolve, reject) => { pending = { n, resolve, reject }; pump(); }),
    detach: () => { sock.removeListener('data', onData); sock.removeListener('error', onErr); },
  };
}

function encodeSocksAddr(host, port) {
  const parts = [Buffer.from([0x05, 0x01, 0x00])];
  if (net.isIP(host) === 4) {
    parts.push(Buffer.from([0x01]), Buffer.from(host.split('.').map(Number)));
  } else if (net.isIP(host) === 6) {
    const hex = host.replace(/:/g, '');
    const groups = [];
    for (let i = 0; i < 32; i += 4) groups.push(parseInt(hex.slice(i, i + 4) || '0', 16));
    const b = Buffer.alloc(16);
    groups.forEach((g, i) => b.writeUInt16BE(g, i * 2));
    parts.push(Buffer.from([0x04]), b);
  } else {
    const name = Buffer.from(host, 'utf8');
    parts.push(Buffer.from([0x03, name.length]), name);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  parts.push(portBuf);
  return Buffer.concat(parts);
}

// 经 socks5 / http 代理建立到目标主机的隧道。目标主机名由代理侧解析，
// 本地已经做过一次解析与公网校验（见 assertSafeTarget）。
async function connectViaProxy(proxyUrl, host, port, timeoutMs) {
  const u = new URL(proxyUrl);
  const proto = u.protocol.replace(':', '').toLowerCase();
  const isHttp = proto === 'http' || proto === 'https';
  const pport = Number(u.port) || (isHttp ? 8080 : 1080);
  const sock = await connectDirect(u.hostname.replace(/^\[|\]$/g, ''), pport, timeoutMs);
  const reader = makeReader(sock);
  try {
    if (isHttp) {
      const auth = u.username
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')}\r\n`
        : '';
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
      // 读到空行为止，只看状态码
      let head = '';
      while (!head.includes('\r\n\r\n')) {
        const chunk = await reader.read(1);
        head += chunk.toString('latin1');
        if (head.length > 8192) throw new Error('代理响应异常');
      }
      if (!/^HTTP\/1\.[01] 2\d\d/.test(head)) throw new Error('代理拒绝建立隧道（CONNECT 失败）');
    } else {
      const wantsAuth = !!(u.username || u.password);
      sock.write(Buffer.from(wantsAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
      const [ver, method] = await reader.read(2);
      if (ver !== 0x05) throw new Error('代理不是 socks5 服务');
      if (method === 0x02) {
        const user = Buffer.from(decodeURIComponent(u.username || ''), 'utf8');
        const pass = Buffer.from(decodeURIComponent(u.password || ''), 'utf8');
        sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
        const [, status] = await reader.read(2);
        if (status !== 0x00) throw new Error('代理认证失败');
      } else if (method !== 0x00) {
        throw new Error('代理不接受免认证连接');
      }
      sock.write(encodeSocksAddr(host, port));
      const head = await reader.read(4);
      if (head[1] !== 0x00) throw new Error(`代理连接目标失败（错误码 ${head[1]}）`);
      const atyp = head[3];
      if (atyp === 0x01) await reader.read(4 + 2);
      else if (atyp === 0x04) await reader.read(16 + 2);
      else if (atyp === 0x03) {
        const [len] = await reader.read(1);
        await reader.read(len + 2);
      } else throw new Error('代理返回了无法识别的地址类型');
    }
  } finally {
    reader.detach();
  }
  return sock;
}

function startTls(sock, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const opts = { socket: sock, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] };
    const t = tls.connect(opts, () => { clearTimeout(timer); resolve(t); });
    const timer = setTimeout(() => { t.destroy(); reject(new Error('TLS 握手超时')); }, timeoutMs);
    t.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

// ---- 原始 HTTP/1.1 请求 -----------------------------------------------------
//
// 不走 Node 的 http 客户端，是因为「经代理隧道」这条路径需要直接接管 socket；
// 自己发请求、自己收响应，两条路径共用同一份代码。

// 逐块解 chunked，并报告「是否已读到结束块」—— 只有走到块边界才认，
// 免得正文里恰好出现 "0\r\n\r\n" 就提前收尾。
function dechunk(buf) {
  const out = [];
  let i = 0;
  let done = false;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl < 0) break;
    const size = parseInt(buf.subarray(i, nl).toString('latin1').trim(), 16);
    if (!Number.isFinite(size) || size < 0) break;
    i = nl + 2;
    if (size === 0) { done = true; break; }
    if (i + size > buf.length) break; // 这一块还没收全
    out.push(buf.subarray(i, i + size));
    i += size + 2;
  }
  return { body: Buffer.concat(out), done };
}

function decodeBody(buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
  } catch { /* 头部声明与实际不符时按原文处理 */ }
  return buf;
}

function readResponse(sock, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let headerEnd = -1;
    let headers = {};
    let status = 0;
    let need = -1;
    let chunked = false;
    let settled = false;
    const timer = setTimeout(() => finish(new Error('读取订阅超时')), timeoutMs);

    function finish(err, val) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.destroy();
      if (err) reject(err); else resolve(val);
    }

    function body() {
      const raw = buf.subarray(headerEnd);
      return decodeBody(chunked ? dechunk(raw).body : raw, headers['content-encoding']);
    }

    function check() {
      if (headerEnd < 0) return;
      if (chunked) {
        if (dechunk(buf.subarray(headerEnd)).done) finish(null, { status, headers, body: body() });
        return;
      }
      if (need >= 0 && buf.length - headerEnd >= need) finish(null, { status, headers, body: body() });
    }

    function onData(c) {
      buf = Buffer.concat([buf, c]);
      if (buf.length > MAX_BYTES) return finish(new Error(`订阅内容过大（超过 ${Math.round(MAX_BYTES / 1024 / 1024)}MB）`));
      if (headerEnd < 0) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        headerEnd = i + 4;
        const lines = buf.subarray(0, i).toString('latin1').split('\r\n');
        const m = lines[0].match(/^HTTP\/1\.[01]\s+(\d{3})/);
        if (!m) return finish(new Error('订阅返回了无法识别的响应'));
        status = Number(m[1]);
        for (const line of lines.slice(1)) {
          const k = line.indexOf(':');
          if (k <= 0) continue;
          headers[line.slice(0, k).trim().toLowerCase()] = line.slice(k + 1).trim();
        }
        chunked = /chunked/i.test(headers['transfer-encoding'] || '');
        if (!chunked) need = Number(headers['content-length'] ?? -1);
      }
      check();
    }

    sock.on('data', onData);
    sock.on('error', (e) => finish(e));
    sock.on('end', () => {
      if (headerEnd < 0) return finish(new Error('订阅返回了空响应'));
      finish(null, { status, headers, body: body() });
    });
  });
}

async function httpGet(rawUrl, { proxy = '', timeoutMs = TIMEOUT_MS, redirectsLeft = MAX_REDIRECTS } = {}) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error(`订阅地址不合法：${rawUrl}`); }
  const host = await assertSafeTarget(u);
  const isTls = u.protocol === 'https:';
  const port = Number(u.port) || (isTls ? 443 : 80);

  let sock = proxy
    ? await connectViaProxy(proxy, host, port, timeoutMs)
    : await connectDirect(host, port, timeoutMs);
  if (isTls) sock = await startTls(sock, host, timeoutMs);

  const path = `${u.pathname || '/'}${u.search || ''}`;
  const auth = u.username
    ? `Authorization: Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')}\r\n`
    : '';
  sock.write(
    `GET ${path} HTTP/1.1\r\n`
    + `Host: ${u.host}\r\n`
    + `User-Agent: ${USER_AGENT}\r\n`
    + `Accept: */*\r\n`
    + 'Accept-Encoding: gzip, deflate, br\r\n'
    + `${auth}`
    + 'Connection: close\r\n\r\n',
  );

  const res = await readResponse(sock, timeoutMs);
  if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
    if (redirectsLeft <= 0) throw new Error('订阅地址跳转次数过多');
    const next = new URL(res.headers.location, u).toString();
    return httpGet(next, { proxy, timeoutMs, redirectsLeft: redirectsLeft - 1 });
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`订阅地址返回 HTTP ${res.status}`);
  }
  return res;
}

// ---- 解析：Clash / mihomo YAML ----------------------------------------------

function unquote(v) {
  const s = String(v).trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

function splitInlineList(v) {
  const body = v.slice(1, -1).trim();
  if (!body) return [];
  return body.split(',').map((x) => unquote(x.trim())).filter((x) => x !== '');
}

// 流式映射 `{name: a, type: ss, port: 1}` —— 机场导出的 YAML 里很常见，
// 一整个节点压在一行里。只按顶层逗号切分（引号内的逗号不动）。
function splitTopLevel(body) {
  const parts = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      cur += c;
      if (c === quote && body[i - 1] !== '\\') quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseFlowMapping(v) {
  const body = v.slice(1, -1).trim();
  if (!body) return {};
  const obj = {};
  for (const part of splitTopLevel(body)) {
    const k = part.indexOf(':');
    if (k < 0) continue;
    obj[unquote(part.slice(0, k))] = parseScalar(part.slice(k + 1));
  }
  return obj;
}

function parseScalar(raw) {
  const v = String(raw).trim();
  if (!v) return '';
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) return v.slice(1, -1);
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1);
  if (v.startsWith('{') && v.endsWith('}')) return parseFlowMapping(v);
  if (v.startsWith('[') && v.endsWith(']')) return splitInlineList(v);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

function toRows(lines) {
  const rows = [];
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^ */)[0].length;
    rows.push({ indent, text: line.slice(indent).replace(/\s+$/, '') });
  }
  return rows;
}

// 只覆盖订阅里真正会出现的 YAML 子集：映射、序列、内联列表、标量。
function parseMapping(rows, i, indent) {
  const obj = {};
  while (i < rows.length) {
    const row = rows[i];
    if (row.indent !== indent) break;
    const m = row.text.match(/^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:]+):(?:\s+(.*))?$/);
    if (!m) { i++; continue; }
    const key = unquote(m[1]);
    const raw = (m[2] || '').trim();
    if (raw) { obj[key] = parseScalar(raw); i++; continue; }
    const next = rows[i + 1];
    if (!next || next.indent <= indent) { obj[key] = ''; i++; continue; }
    const r = next.text.startsWith('-') ? parseSequence(rows, i + 1, next.indent) : parseMapping(rows, i + 1, next.indent);
    obj[key] = r.value;
    i = r.i;
  }
  return { value: obj, i };
}

function parseSequence(rows, i, indent) {
  const arr = [];
  while (i < rows.length) {
    const row = rows[i];
    if (row.indent !== indent || !row.text.startsWith('-')) break;
    const afterDash = row.text.slice(1);
    const rest = afterDash.trim();
    if (!rest) {
      const next = rows[i + 1];
      if (!next || next.indent <= indent) { arr.push(null); i++; continue; }
      const r = next.text.startsWith('-') ? parseSequence(rows, i + 1, next.indent) : parseMapping(rows, i + 1, next.indent);
      arr.push(r.value);
      i = r.i;
      continue;
    }
    // 流式写法 `- {a: 1, b: 2}`：整行就是一个值，不会有续行
    if (rest.startsWith('{') && rest.endsWith('}')) { arr.push(parseFlowMapping(rest)); i++; continue; }
    if (!/^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:]+):(\s|$)/.test(rest)) {
      arr.push(parseScalar(rest));
      i++;
      continue;
    }
    // `- key: value` 开头的一项：key 的列 = 短横线列 + 1 + 短横线后的空格数，
    // 续行与它同列。按这个列位置建映射，后面的行才判得对。
    const childIndent = indent + 1 + (afterDash.length - afterDash.trimStart().length);
    const itemRows = [{ indent: childIndent, text: rest }];
    i++;
    while (i < rows.length && rows[i].indent > indent) { itemRows.push(rows[i]); i++; }
    arr.push(parseMapping(itemRows, 0, childIndent).value);
  }
  return { value: arr, i };
}

function parseClashYaml(text) {
  const lines = text.split(/\r?\n/);
  let start = -1;
  let inline = '';
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^proxies:\s*(.*)$/);
    if (m) { start = i; inline = m[1].trim(); break; }
  }
  if (start < 0) return null;
  if (inline === '[]') return [];
  if (inline) return null; // 极少见的内联写法，交给调用方报不支持
  const block = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    // 顶格的 `- ` 也是本段的序列项：机场导出的配置常把列表项与 key 同列
    // （YAML 合法），只有「顶格且不是短横线」才是下一个顶层键。
    if (/^\S/.test(line) && !/^-(\s|$)/.test(line)) break;
    block.push(line);
  }
  const rows = toRows(block);
  if (!rows.length) return [];
  const r = parseSequence(rows, 0, rows[0].indent);
  return Array.isArray(r.value) ? r.value.filter((x) => x && typeof x === 'object') : [];
}

// ---- 解析：分享链接 ---------------------------------------------------------

function decodeBase64(text) {
  const compact = String(text).replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) return null;
  const norm = compact.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  try {
    const buf = Buffer.from(padded, 'base64');
    const s = buf.toString('utf8');
    return s.includes('\uFFFD') ? null : s;
  } catch { return null; }
}

function hostPortOf(host, port) {
  return { server: String(host || '').replace(/^\[|\]$/g, ''), port: Number(port) || 0 };
}

function parseSsLink(rest, name) {
  // SIP002：ss://base64(method:password)@host:port ，或整段 base64 的旧写法
  let method = '';
  let password = '';
  let hostport = '';
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const cred = rest.slice(0, at);
    hostport = rest.slice(at + 1);
    const decoded = decodeBase64(cred) || cred;
    const sep = decoded.indexOf(':');
    if (sep < 0) return null;
    method = decoded.slice(0, sep);
    password = decoded.slice(sep + 1);
  } else {
    const decoded = decodeBase64(rest);
    if (!decoded) return null;
    const at2 = decoded.lastIndexOf('@');
    if (at2 < 0) return null;
    const cred = decoded.slice(0, at2);
    hostport = decoded.slice(at2 + 1);
    const sep = cred.indexOf(':');
    if (sep < 0) return null;
    method = cred.slice(0, sep);
    password = cred.slice(sep + 1);
  }
  const hp = hostport.replace(/\/.*$/, '').split(':');
  const port = hp.pop();
  return { name, type: 'ss', ...hostPortOf(hp.join(':'), port), cipher: method, password };
}

function parseSsrLink(rest, name) {
  const decoded = decodeBase64(rest.split('/?')[0]);
  if (!decoded) return null;
  const seg = decoded.split(':');
  if (seg.length < 6) return null;
  const port = seg[1];
  return { name, type: 'ssr', server: seg[0], port: Number(port) || 0, cipher: seg[3], protocol: seg[2], obfs: seg[4] };
}

function parseVmessLink(rest, name) {
  const decoded = decodeBase64(rest);
  if (!decoded) return null;
  let json;
  try { json = JSON.parse(decoded); } catch { return null; }
  return {
    name: String(json.ps || name || ''),
    type: 'vmess',
    server: String(json.add || ''),
    port: Number(json.port) || 0,
    uuid: String(json.id || ''),
    network: String(json.net || 'tcp'),
    tls: /tls|reality/i.test(String(json.tls || '')),
    servername: String(json.sni || json.host || ''),
    'ws-opts': json.net === 'ws' ? {
      path: String(json.path || '/'),
      headers: json.host ? { Host: String(json.host) } : {},
    } : undefined,
  };
}

// vless / trojan / ss 等 URL 形式的链接：把建隧道要用的参数一并带出来，
// 否则解析结果只能用于展示，无法真正拨号。
function parseUrlLink(scheme, u, name) {
  const type = scheme === 'hy2' ? 'hysteria2' : scheme === 'socks5h' ? 'socks5' : scheme;
  const q = u.searchParams;
  const security = String(q.get('security') || '').toLowerCase();
  const net = String(q.get('type') || 'tcp').toLowerCase();
  const node = {
    name: name || String(q.get('remarks') || ''),
    type,
    ...hostPortOf(u.hostname, u.port),
    tls: scheme === 'https' ? true : (security === 'tls' || security === 'reality' || q.get('tls') === '1'),
  };
  if (u.username) node.uuid = decodeURIComponent(u.username);
  if (u.password) node.password = decodeURIComponent(u.password);
  if (security === 'reality') {
    node['reality-opts'] = { 'public-key': String(q.get('pbk') || ''), 'short-id': String(q.get('sid') || '') };
  }
  if (q.get('sni') || q.get('host')) node.servername = String(q.get('sni') || q.get('host'));
  if (q.get('fp')) node['client-fingerprint'] = String(q.get('fp'));
  if (q.get('alpn')) node.alpn = String(q.get('alpn')).split(',').filter(Boolean);
  if (q.get('flow')) node.flow = String(q.get('flow'));
  node.network = net;
  if (net === 'ws' || net === 'httpupgrade') {
    node['ws-opts'] = {
      path: String(q.get('path') || '/'),
      headers: q.get('host') ? { Host: String(q.get('host')) } : {},
    };
  } else if (net === 'grpc') {
    node['grpc-opts'] = { 'grpc-service-name': String(q.get('serviceName') || '') };
  }
  return node;
}

function parseShareLink(line) {
  const m = String(line).trim().match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  let rest = m[2];
  let name = '';
  const hash = rest.indexOf('#');
  if (hash >= 0) {
    try { name = decodeURIComponent(rest.slice(hash + 1)); } catch { name = rest.slice(hash + 1); }
    rest = rest.slice(0, hash);
  }

  if (scheme === 'ss') return parseSsLink(rest, name);
  if (scheme === 'ssr') return parseSsrLink(rest, name);
  if (scheme === 'vmess') return parseVmessLink(rest, name);
  if (scheme === 'vless' || scheme === 'trojan' || scheme === 'hysteria' || scheme === 'hysteria2'
    || scheme === 'hy2' || scheme === 'tuic' || scheme === 'anytls' || scheme === 'socks' || scheme === 'socks5'
    || scheme === 'socks5h' || scheme === 'http' || scheme === 'https') {
    let u;
    try { u = new URL(`${scheme}://${rest}`); } catch { return null; }
    return parseUrlLink(scheme, u, name);
  }
  return null;
}

function parseShareLinks(text) {
  const nodes = [];
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.includes('://')) continue;
    const node = parseShareLink(t);
    if (node && node.server) nodes.push(node);
  }
  return nodes;
}

// ---- 解析：sing-box / Xray JSON ---------------------------------------------

function parseJsonConfig(text) {
  let json;
  try { json = JSON.parse(text); } catch { return null; }
  const list = Array.isArray(json.outbounds) ? json.outbounds
    : Array.isArray(json.proxies) ? json.proxies
      : Array.isArray(json.servers) ? json.servers
        : null;
  if (!list) return null;
  const nodes = [];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const type = String(o.type || o.protocol || '');
    const server = String(o.server || o.address || (Array.isArray(o.vnext) && o.vnext[0] && o.vnext[0].address) || '');
    const port = Number(o.server_port || o.port || (Array.isArray(o.vnext) && o.vnext[0] && o.vnext[0].port) || 0);
    // 只保留真实节点：selector/urltest/direct/block 这类是策略组，不是节点
    if (!server || !type || /^(selector|urltest|direct|block|dns|reject)$/i.test(type)) continue;
    nodes.push({ name: String(o.tag || o.name || ''), type, server, port });
  }
  return nodes;
}

// ---- 对外入口 ---------------------------------------------------------------

function detectAndParse(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const trimmed = text.trim();
  if (!trimmed) return { format: 'empty', nodes: [] };

  if (/^[{\[]/.test(trimmed)) {
    const nodes = parseJsonConfig(trimmed);
    if (nodes && nodes.length) return { format: 'json', nodes };
  }
  if (/(^|\n)proxies\s*:/.test(trimmed)) {
    const nodes = parseClashYaml(trimmed);
    if (nodes) return { format: 'clash-yaml', nodes };
  }
  // 机场最常见的形态：base64 包一层链接列表
  const decoded = decodeBase64(trimmed);
  if (decoded && decoded.includes('://')) {
    const nodes = parseShareLinks(decoded);
    if (nodes.length) return { format: 'share-links', nodes };
  }
  if (trimmed.includes('://')) {
    const nodes = parseShareLinks(trimmed);
    if (nodes.length) return { format: 'share-links', nodes };
  }
  return { format: 'unknown', nodes: [] };
}

// 前端只需要展示用得到的字段；uuid/password 这类凭据不下发到页面。
function publicNode(n) {
  return {
    name: String(n.name || ''),
    type: String(n.type || ''),
    server: String(n.server || ''),
    port: Number(n.port) || 0,
    tls: !!n.tls,
  };
}

// 抓订阅并解析成展示用清单（凭据字段不下发）。同样带退避重试。
async function fetchSubscription(url, { proxy = '', attempts = 3 } = {}) {
  const body = await fetchRaw(url, { proxy, attempts });
  const parsed = detectAndParse(body);
  const nodes = parsed.nodes.map(publicNode).filter((n) => n.server);
  const types = {};
  for (const n of nodes) types[n.type || '?'] = (types[n.type || '?'] || 0) + 1;
  return {
    url,
    format: parsed.format,
    count: nodes.length,
    types,
    bytes: body.length,
    userinfo: '',
    nodes: nodes.slice(0, 2000),
  };
}

// 判断一个代理地址当前是否可用（TCP 能连上就算）。
// 抓订阅时用来避免「代理挂了还硬用它」——那会让订阅拉不到、
// 进而内核也起不来，用户看到的就是「下载速度 0」。
function proxyReachable(proxyUrl, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(proxyUrl); } catch { return resolve(false); }
    const port = Number(u.port) || (/^https?:$/.test(u.protocol) ? 8080 : 1080);
    const sock = net.connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* gone */ }
      resolve(ok);
    };
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    setTimeout(() => finish(false), timeoutMs);
  });
}

// 带重试的订阅抓取。机场/订阅站经常抽风（实测同一地址会随机超时或 502），
// 单次失败就报错会让「自动选优」频繁落空，所以这里做指数退避重试。
//
// 代理回退：配置里的代理可能已经关了（用户关掉 Clash/FlClash 很常见）。
// 此时继续拿它去连只会一路 ECONNREFUSED，而订阅站往往是能直连的。
// 所以先探一下代理端口，不通就直连重试一轮。
async function fetchRaw(url, { proxy = '', attempts = 3 } = {}) {
  let useProxy = proxy;
  if (useProxy && !(await proxyReachable(useProxy))) {
    console.warn(`[subscription] 代理 ${useProxy} 不可用，改为直连抓取订阅`);
    useProxy = '';
  }
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await httpGet(url, { proxy: useProxy });
      return res.body;
    } catch (e) {
      lastErr = e;
      // 第一轮失败且原本在用代理：可能是代理临时抖动，退回直连再试
      if (i === 0 && useProxy) {
        useProxy = '';
        continue;
      }
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      }
    }
  }
  throw lastErr || new Error('订阅抓取失败');
}

module.exports = {
  fetchSubscription,
  fetchRaw,
  detectAndParse,
  parseClashYaml,
  parseShareLinks,
  isPublicAddress,
  MAX_BYTES,
};
