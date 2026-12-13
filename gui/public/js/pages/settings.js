// Settings: 分「通用设置」与「代理管理」两个分页。
//
// 代理管理收拢所有出网相关配置：
//   - 连接与存储（tdl 的 --proxy / --ns / --ntp / 重连退避）
//   - MTProto 代理桥接（实验）
//   - 节点代理：机场订阅解析（参考 FlClash 的订阅处理方式）
// 其余（文件服务、tdl 路径、性能、下载默认、播放、认证、关于）留在通用设置。

import { api, esc, store, registerRoute, toast, fmtTime, setCsrfToken, fmtBytes } from '../app.js';

// 分页只切 class，不重新渲染 —— 否则用户在某个分页里填了一半的内容会被清掉。
// 初始分页由路由决定（#/settings → 通用设置，#/settings/proxy → 代理管理），
// 不放在模块级变量里：那样同 hash 再次进入页面时会沿用上次停留的分页。
async function render(view, opts = {}) {
  const cfg = store.config || {};
  const activeTab = opts.tab || 'general';

  // 把存量的「GB 数」还原成最顺眼的单位：2048 → 2 TB、512 → 512 GB、
  // 0.5 → 512 MB。后端只存 GB，这里纯粹是展示层换算，不动数据格式。
  const quotaInit = (() => {
    const gb = Number(cfg.managedQuotaGB) || 0;
    if (gb <= 0) return { value: 0, unit: 'GB' };
    if (gb >= 1024 && gb % 1024 === 0) return { value: gb / 1024, unit: 'TB' };
    if (gb < 1) return { value: Math.round(gb * 1024 * 100) / 100, unit: 'MB' };
    return { value: gb, unit: 'GB' };
  })();

  view.innerHTML = `
    <div class="tabs" id="set-tabs" role="tablist">
      <button class="tab" data-tab="general" role="tab">通用设置</button>
      <button class="tab" data-tab="proxy" role="tab">代理管理</button>
    </div>

    <div class="tab-panel" data-panel="general">
      <div class="card" id="storage-card">
        <h2>文件服务（服务器模式）</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          下载的文件落在远端服务器上，本地拿不到。开启<strong>服务器模式</strong>后，下载与
          「文件」页都收拢到同一个<strong>受管目录</strong>里：下载表单填的路径一律当作
          <strong>相对受管目录</strong>的路径，文件页的增删改查也限定在这个目录内，并可对
          整个目录设容量上限。
        </div>
        <label class="check-row" style="font-size:13.5px">
          <input type="checkbox" id="st-servermode" ${cfg.serverMode ? 'checked' : ''}>
          启用服务器模式（下载路径改为相对受管目录，文件操作限定在受管目录内）
        </label>
        <div class="grid c2" style="margin-top:12px">
          <div class="field"><label>受管目录（留空＝自动创建 gui/data/managed）</label>
            <input type="text" id="st-manageddir" value="${esc(cfg.managedDir || '')}" placeholder="留空则自动创建，例如 /data/share">
            <span class="hint">填任意可写目录路径即可接管；不填则程序自行创建默认目录</span></div>
          <div class="field"><label>目录容量上限（0＝不限制）</label>
            <div class="quota-row">
              <input type="number" id="st-quota" value="${quotaInit.value}" min="0" step="any">
              <select id="st-quota-unit">
                <option value="0.0009765625" ${quotaInit.unit === 'MB' ? 'selected' : ''}>MB</option>
                <option value="1" ${quotaInit.unit === 'GB' ? 'selected' : ''}>GB</option>
                <option value="1024" ${quotaInit.unit === 'TB' ? 'selected' : ''}>TB</option>
              </select>
            </div>
            <span class="hint">超过上限后不再写入新文件（受管目录自身容量，与机器剩余空间取更严者）</span></div>
        </div>
        <button class="btn primary" id="st-save">保存文件服务设置</button>

        <h2 style="font-size:13.5px;margin:22px 0 10px">容量使用情况</h2>
        <div id="st-usage"><div class="empty"><span class="spin">◐</span> 读取中…</div></div>

        <h2 style="font-size:13.5px;margin:22px 0 10px">文档在线预览能力</h2>
        <div id="st-cap"><div class="empty"><span class="spin">◐</span> 检测中…</div></div>
      </div>

      <div class="grid c2">
        <div class="card">
          <h2>tdl 可执行文件</h2>
          <div class="hint muted small" style="margin-bottom:10px">
            留空则自动查找（gui/tdl/ → 项目目录 → 同级发布目录 → PATH）。装在其他位置、或不是 Windows 时，在这里填可执行文件的完整路径。
          </div>
          <div class="field"><label>tdl 路径（可执行文件完整路径，留空=自动查找）</label>
            <input type="text" id="s-tdlpath" value="${esc(cfg.tdlPath || '')}" placeholder="例如 D:\\tools\\tdl\\tdl.exe">
            <span class="hint">当前使用：<span class="mono" id="s-tdlcur">检测中…</span></span></div>
          <div style="margin-top:6px">
            <button class="btn primary" id="s-save-tdl">保存路径</button>
            <button class="btn" id="s-tdl-dl">自动下载 tdl</button>
            <button class="btn" id="s-tdl-refresh">重新检测</button>
          </div>
          <div class="hint muted small" id="s-tdl-info" style="margin-top:8px">—</div>
        </div>

        <div class="card">
          <h2>性能默认值</h2>
          <div class="grid c3">
          <div class="field"><label>单文件线程 -t</label>
            <input type="number" id="s-threads" value="${cfg.threads ?? 4}" min="1" max="64">
            <span class="hint">tdl 自身的分块数</span></div>
          <div class="field"><label>并发任务 -l</label><input type="number" id="s-limit" value="${cfg.limit ?? 2}" min="1" max="32"></div>
          <div class="field"><label>任务间隔(秒)</label><input type="number" id="s-delay" value="${cfg.delay ?? 0}" min="0"></div>
        </div>
        <div class="grid c2">
          <div class="field"><label>下载并发连接数（每文件）</label>
            <input type="number" id="s-connections" value="${cfg.connections ?? 48}" min="1" max="64">
            <span class="hint">决定单文件速度，越大越快（实测 1→0.1、8→1.2、16→2.8、48→5.4 MB/s）；建议 32–48</span></div>
          <div class="field"><label>同时下载的文件数</label>
            <input type="number" id="s-fileconc" value="${cfg.fileConcurrency ?? 3}" min="1" max="16">
            <span class="hint">多链接时多个文件同时下载，避免都排在第一个大文件后面；总连接数会分摊到这些文件</span></div>
        </div>
        <button class="btn primary" id="s-save">保存性能设置</button>
        <span class="hint muted small" style="margin-left:8px">保存到 SQLite（app_state）与 gui/data/gui-config.json</span>
        </div>
      </div>

      <div class="card">
        <h2>下载默认设置</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          这些选项统一在这里配置，下载页不再重复出现；每次新建下载任务都会自动套用（任务本身仍可覆盖）。
        </div>
        <div class="grid c2">
          <div class="field"><label>文件名模板 --template</label>
            <input type="text" id="s-template" value="${esc(cfg.template || '')}"></div>
          <div class="field"><label>下载目录 --dir（默认值，也是文件页根目录）</label>
            <input type="text" id="s-dir" value="${esc(cfg.dir || '')}"></div>
        </div>
        <div class="grid c2">
          <div class="field"><label>仅包含扩展名 --include（逗号分隔，可空）</label>
            <input type="text" id="s-include" value="${esc(cfg.include || '')}" placeholder="mp4, mkv"></div>
          <div class="field"><label>排除扩展名 --exclude（可空）</label>
            <input type="text" id="s-exclude" value="${esc(cfg.exclude || '')}" placeholder="png, jpg"></div>
        </div>
        <div class="grid c2">
          <div>
            <label class="check-row"><input type="checkbox" id="s-group" ${cfg.group ? 'checked' : ''}> 自动识别相册/分组消息 --group</label>
            <label class="check-row"><input type="checkbox" id="s-skip-same" ${cfg.skipSame ? 'checked' : ''}> 跳过同名同大小文件 --skip-same</label>
            <label class="check-row"><input type="checkbox" id="s-rewrite-ext" ${cfg.rewriteExt ? 'checked' : ''}> 按文件头修正扩展名 --rewrite-ext</label>
          </div>
          <div>
            <label class="check-row"><input type="checkbox" id="s-takeout" ${cfg.takeout ? 'checked' : ''}> Takeout 会话（更低限流）--takeout</label>
            <label class="check-row"><input type="checkbox" id="s-desc" ${cfg.desc ? 'checked' : ''}> 从新到旧下载 --desc</label>
          </div>
        </div>
        <button class="btn primary" id="s-save-dl">保存下载默认设置</button>
      </div>

      <div class="card">
        <h2>在线播放</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          播放由本地多连接预取池供流（单连接只有 ~0.1 MB/s，跑不动视频）。并发数是<strong>上限</strong>：预取池会自适应——
          线路健康时自动加到上限，取流失败时自动减半（连接太多反而会被线路限流）。
        </div>
        <div class="grid c2">
          <div class="field"><label>播放预取连接数（上限）</label>
            <input type="number" id="s-streamconn" value="${cfg.streamConnections ?? 24}" min="1" max="128">
            <span class="hint">预取池的自适应上限；4K 建议 24 以上，线路差时池会自动收窄</span></div>
          <div class="field"><label>预取窗口（MB）</label>
            <input type="number" id="s-streamwin" value="${cfg.streamWindowMB ?? 256}" min="8" max="4096">
            <span class="hint">保持播放头前方这么多数据已取回；4K 建议 256MB 以上</span></div>
          <div class="field"><label>内存缓存上限（MB）</label>
            <input type="number" id="s-streamcache" value="${cfg.streamCacheMB ?? 512}" min="32" max="8192">
            <span class="hint">已取块驻留内存的总量，拖回进度条时秒响应</span></div>
          <div class="field"><label>空闲自动关闭（分钟）</label>
            <input type="number" id="s-streamidle" value="${cfg.streamIdleMin ?? 10}" min="1" max="240">
            <span class="hint">无播放请求达到该时长后关闭播放会话并释放资源</span></div>
        </div>
        <button class="btn primary" id="s-save-stream">保存在线播放设置</button>
      </div>

      <div class="card">
        <h2>访问认证</h2>
        <div class="hint muted small" style="margin-bottom:12px" id="auth-state">检测中…</div>
        <div id="auth-body"></div>
      </div>

      <div class="card">
        <h2>关于</h2>
        <div class="muted small" style="line-height:2.1">
          tdl 版本 <b style="color:var(--text)">${esc(store.version || '…')}</b>（CLI 单文件，GUI 不修改它）<br>
          tdl 路径 <b style="color:var(--text)" class="mono">${esc((await api('/api/version')).tdlPath || '')}</b><br>
          会话/数据目录 <b style="color:var(--text)">~/.tdl</b>（与 CLI 共享，登录后所有任务可用）<br>
          执行模型：所有 tdl 调用经<strong>串行队列</strong>（bolt 数据库单写者）；下载/转发的内部并发由 -t/-l 控制<br>
          启动参数：环境变量 <span class="mono">TDL_GUI_PORT / TDL_GUI_HOST / TDL_GUI_TDL_PATH</span>
        </div>
      </div>
    </div>

    <div class="tab-panel" data-panel="proxy">
      <div class="card">
        <h2>代理模式（三选一）</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          tdl 只有<strong>一条</strong> <span class="mono">--proxy</span> 出口，下面三个来源同时开启会互相覆盖，
          所以这里必须选定<strong>一个</strong>生效——这也是为什么它们是单选项而不是复选框。
          切换模式后保存即生效，其余两块的配置会保留但不再接管流量。
        </div>
        <div class="proxy-mode-row">
          <label class="mode-opt">
            <input type="radio" name="proxyMode" value="direct" ${(cfg.proxyMode || 'direct') === 'direct' ? 'checked' : ''}>
            <span class="mode-name">直连代理</span>
            <span class="mode-desc">用下面「连接与存储」里填的 socks5/http 代理（默认）</span>
          </label>
          <label class="mode-opt">
            <input type="radio" name="proxyMode" value="mtproto" ${cfg.proxyMode === 'mtproto' ? 'checked' : ''}>
            <span class="mode-name">MTProto 桥</span>
            <span class="mode-desc">经本地桥直连 MTProto 代理服务器（实验）</span>
          </label>
          <label class="mode-opt">
            <input type="radio" name="proxyMode" value="node" ${cfg.proxyMode === 'node' ? 'checked' : ''}>
            <span class="mode-name">节点代理</span>
            <span class="mode-desc">用机场订阅里选出的最优节点</span>
          </label>
        </div>
        <div class="hint muted small" id="mode-current" style="margin-top:10px"></div>
      </div>

      <div class="card">
        <h2>连接与存储</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          这里填的 <span class="mono">--proxy</span> 在<strong>直连代理</strong>模式下生效；切到 MTProto 桥或节点代理后，
          它不再接管 tdl 流量，但仍被用作「抓订阅 / 拉节点」时的出口（订阅站通常自身也需要翻墙）。
        </div>
        <div class="grid c2">
          <div class="field"><label>代理 --proxy（socks5/http，改后保存即对后续任务生效）</label>
            <input type="text" id="s-proxy" value="${esc(cfg.proxy || '')}" placeholder="socks5://127.0.0.1:7890"></div>
          <div class="field"><label>默认命名空间 --ns</label>
            <input type="text" id="s-ns" value="${esc(cfg.ns || 'default')}"></div>
          <div class="field"><label>NTP 服务器 --ntp（可空）</label>
            <input type="text" id="s-ntp" value="${esc(cfg.ntp || '')}"></div>
          <div class="field"><label>重连退避上限（秒）--reconnect-timeout</label>
            <input type="number" id="s-reconnect" value="${cfg.reconnectTimeout ?? 300}" min="0"></div>
        </div>
        <button class="btn primary" id="s-save-conn">保存连接设置</button>
      </div>

      <div class="card" id="mtproto-card">
        <h2>MTProto 代理（实验）</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          tdl 原生只支持 socks5/http 代理；启用后会在本地起一个桥接服务（socks5://127.0.0.1:下方端口），
          把所有 tdl 流量经 MTProto 协议直连代理服务器——<strong>不经过上面填的 --proxy</strong>，适合机场线路不稳时换路。
          链接一行一条，支持 https://t.me/proxy?... 或 tg://proxy?... 格式，多条自动轮询分流。
        </div>
        <div class="hint small" id="mtp-mode-hint" style="margin-bottom:10px"></div>
        <div class="field" style="margin-top:8px"><label>代理链接（每行一条）</label>
          <textarea id="mtp-links" rows="3" placeholder="https://t.me/proxy?server=…&port=443&secret=…">${esc(cfg.mtprotoLinks || '')}</textarea></div>
        <div class="grid c2">
          <div class="field"><label>本地桥接端口</label>
            <input type="number" id="mtp-port" value="${cfg.mtprotoPort ?? 8565}" min="1024" max="65535"></div>
          <div class="field"><label>桥状态</label><div class="hint" id="mtp-status">检测中…</div></div>
        </div>
        <div style="margin-top:8px">
          <button class="btn primary" id="mtp-save">保存</button>
          <button class="btn" id="mtp-test">测试连接</button>
          <span class="hint muted small" id="mtp-test-out" style="margin-left:8px"></span>
        </div>
      </div>

      <div class="card" id="node-card">
        <h2>节点代理（订阅解析 · 自动选优）</h2>
        <div class="hint muted small" style="margin-bottom:12px">
          填入机场订阅地址，服务端抓取后解析成节点清单，并对每个节点测速，自动选中延迟最低的那个。
          解析方式参照 <a href="https://github.com/chen08209/FlClash" target="_blank" rel="noopener">FlClash</a>：
          先下载订阅正文，再按内容判断格式——Clash/mihomo YAML 直接读 <span class="mono">proxies:</span>，
          机场常见的 base64 链接列表按 <span class="mono">ss/ssr/vmess/vless/trojan/hysteria2/tuic</span> 逐条拆解，
          sing-box / Xray 的 JSON 配置读 <span class="mono">outbounds</span>。
        </div>
        <div class="field"><label>订阅地址（每行一条，http/https）</label>
          <textarea id="sub-urls" rows="3" placeholder="https://example.com/api/v1/client/subscribe?token=…">${esc(cfg.proxySubscriptions || '')}</textarea></div>
        <label class="check-row"><input type="checkbox" id="sub-useproxy" ${cfg.proxySubUseProxy ? 'checked' : ''}>
          抓订阅时套用上面的 --proxy（订阅站通常自身也需要翻墙）</label>

        <div class="grid c2" style="margin-top:10px">
          <div class="field"><label>自动选优</label>
            <label class="check-row"><input type="checkbox" id="sub-autoselect" ${cfg.nodeAutoSelect ? 'checked' : ''}>
              定时重新测速并自动切换到最优节点</label>
            <span class="hint">开启后按下方间隔自动重跑，无需手动点</span></div>
          <div class="field"><label>选优间隔（分钟）</label>
            <input type="number" id="sub-interval" value="${cfg.nodeSelectIntervalMin ?? 30}" min="1" max="1440">
            <span class="hint">太短会持续打满连接，也容易被机场判定为滥用；建议 30–120</span></div>
        </div>
        <div class="grid c2">
          <div class="field"><label>每次最多测多少个节点（0＝全部）</label>
            <input type="number" id="sub-limit" value="${cfg.nodeProbeLimit ?? 60}" min="0" max="2000">
            <span class="hint">订阅节点很多时限制数量能显著缩短耗时；按订阅顺序取前 N 个</span></div>
          <div class="field"><label>本地内核 socks5 端口（0＝自动分配）</label>
            <input type="number" id="sub-localport" value="${cfg.nodeLocalPort ?? 0}" min="0" max="65535">
            <span class="hint">程序拉起内核后会自动回填实际端口，tdl 的 --proxy 指向它</span></div>
        </div>
        <div class="grid c2">
          <div class="field"><label>内核可执行文件（留空＝自动检测）</label>
            <input type="text" id="sub-kernelpath" value="${esc(cfg.kernelPath || '')}" placeholder="例如 D:\\Program Files\\Mihomo Party\\resources\\sidecar\\mihomo.exe">
            <span class="hint">自动检测 Mihomo Party / Clash Verge 等自带的内核</span></div>
          <div class="field"><label>自动拉起内核</label>
            <label class="check-row"><input type="checkbox" id="sub-kernelauto" ${cfg.kernelAutoStart ? 'checked' : ''}>
              节点代理模式下自动启动内核承载流量</label>
            <span class="hint">关掉则只做测速，不接管 tdl 的流量</span></div>
        </div>

        <div style="margin-top:10px">
          <button class="btn primary" id="sub-parse">解析并测速</button>
          <button class="btn" id="sub-save">保存设置</button>
          <button class="btn" id="sub-kernel-restart">重启内核</button>
          <span class="hint muted small" id="sub-out" style="margin-left:8px"></span>
        </div>
        <div id="sub-kernel" style="margin-top:12px"></div>
        <div id="sub-best" style="margin-top:12px"></div>
        <div id="sub-result" style="margin-top:14px"></div>
      </div>

      <div class="card" id="node-feasible-card">
        <h2>关于「节点代理」的可行性（含实测结论）</h2>
        <div class="muted small" style="line-height:1.95">
          <p style="margin:0 0 10px">
            FlClash 是 <strong>Flutter/Dart</strong> 写的界面，但它<strong>不自己解析订阅</strong>：
            Dart 层只负责下载订阅正文、读 <span class="mono">subscription-userinfo</span> 响应头、存成 YAML，
            真正的格式识别与节点解析都在它内嵌的 Go 内核
            <a href="https://github.com/MetaCubeX/mihomo" target="_blank" rel="noopener">mihomo</a> 里
            （<span class="mono">convert.ConvertsV2Ray</span> 等）。
          </p>
          <p style="margin:0 0 10px">
            <strong style="color:var(--ok)">现在已能真正承载流量</strong>：程序会自动检测本机的 mihomo 内核
            （Mihomo Party / Clash Verge 都自带一份），用它加载订阅节点、在本地开一个 socks5 端口，
            再让 tdl 的 <span class="mono">--proxy</span> 指向该端口。整条链路：<br>
            订阅 → 解析 → 测速选优 → 生成内核配置 → 拉起内核 → tdl 经内核出网。
            即使本机的 FlClash/Clash 关着也不影响——内核由本程序自己拉起。
          </p>
          <p style="margin:0 0 10px">
            <strong style="color:var(--fail)">为什么不在 Node 里自己实现协议</strong>：我按 Xray 规范写过完整的
            VLESS-over-WS-over-TLS 客户端并逐字段核对，但本机订阅的 378 个节点全部要求
            <span class="mono">fp=chrome</span>（uTLS 浏览器指纹伪装）。WS 升级能成功，
            发出首个数据帧后节点立即断开。即使把 Node 的 TLS 参数调到最接近 Chrome 也无济于事——
            uTLS 伪造的是握手字节级特征，Node 的 TLS 栈没有这个能力。所以协议转换交给内核，
            这也是 FlClash 自己的做法。
          </p>
          <p style="margin:0">
            <strong>两个关键设置</strong>：<br>
            ① <strong>内核可执行文件</strong>——留空则自动检测；装的是绿色版或自定义路径时在这里指定。<br>
            ② <strong>自动拉起内核</strong>——关掉后本页只做测速，不接管 tdl 流量（tdl 仍用「连接与存储」里的代理）。
          </p>
        </div>
      </div>
    </div>`;

  // ---- 分页切换 -------------------------------------------------------------
  const tabs = view.querySelector('#set-tabs');
  const panels = [...view.querySelectorAll('.tab-panel')];
  function showTab(name) {
    tabs.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    panels.forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  }
  tabs.querySelectorAll('.tab').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });
  showTab(activeTab);

  async function saveConfig(patch, btn) {
    if (btn) { btn.disabled = true; }
    try {
      const r = await api('/api/config', { method: 'POST', body: { config: patch } });
      store.config = r.config;
      // 保存后生效目录可能已变（如刚开启服务器模式），同步刷新
      store.downloadDefaults = r.downloadDefaults || null;
      toast('已保存', 'ok');
      return r;
    } catch (e) {
      toast(e.message, 'error');
      return null;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---- 文件服务（服务器模式 / 受管目录 / 容量）----------------------------
  const usageBox = view.querySelector('#st-usage');

  // 把字节数显示成带单位、带两位小数的可读形式
  function gb(n) {
    const v = Number(n) || 0;
    if (v >= 1024 ** 4) return `${(v / 1024 ** 4).toFixed(2)} TB`;
    if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(2)} GB`;
    if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${v} B`;
  }

  async function drawUsage() {
    let st;
    try {
      st = await api('/api/files/storage');
    } catch (e) {
      usageBox.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const pct = (a, b) => (b > 0 ? Math.min(100, (a / b) * 100) : 0);
    const bar = (p, cls) => `
      <div class="usage-bar"><div class="usage-fill ${cls || ''}" style="width:${p.toFixed(1)}%"></div></div>`;

    const disk = st.disk || {};
    const diskPct = pct(disk.used, disk.total);
    const quotaPct = st.quotaBytes > 0 ? st.quotaUsedPct : 0;

    usageBox.innerHTML = `
      <div class="grid c2">
        <div class="usage-panel">
          <div class="usage-title">机器磁盘（<span class="mono">${esc(disk.path || '')}</span>）</div>
          ${bar(diskPct, diskPct > 90 ? 'danger' : '')}
          <div class="usage-nums">
            已用 <b>${gb(disk.used)}</b> ／ 可用 <b style="color:var(--ok)">${gb(disk.free)}</b> ／ 总计 <b>${gb(disk.total)}</b>
            <span class="muted">（${diskPct.toFixed(1)}%）</span>
          </div>
        </div>
        <div class="usage-panel">
          <div class="usage-title">受管目录（<span class="mono">${esc(st.managedDir || '')}</span>）</div>
          ${st.serverMode
            ? (st.quotaBytes > 0
              ? bar(quotaPct, quotaPct > 90 ? 'danger' : '')
              : bar(0))
            : ''}
          <div class="usage-nums">
            已用 <b>${gb(st.managedUsed)}</b>（${st.managedFiles} 个文件）
            ${st.quotaBytes > 0
              ? `／ 上限 <b>${st.quotaGB} GB</b> <span class="muted">（${quotaPct.toFixed(1)}%）</span>`
              : '／ <span class="muted">未设置容量上限</span>'}
          </div>
        </div>
      </div>
      <div class="hint muted small" style="margin-top:10px">
        ${st.serverMode
          ? `服务器模式<strong style="color:var(--ok)">已启用</strong>：下载与文件操作都收拢在受管目录内，填写相对路径即可。
             ${st.quotaBytes > 0 && st.managedUsed >= st.quotaBytes ? '<strong style="color:var(--fail)">已超出容量上限，新增文件会被拒绝。</strong>' : ''}`
          : `服务器模式<strong>未启用</strong>：文件页根目录＝下载目录 <span class="mono">${esc(st.downloadDir || '')}</span>。`}
      </div>`;
  }

  view.querySelector('#st-save').onclick = async () => {
    const btn = view.querySelector('#st-save');
    // 把「数值 + 单位」换算成后端统一的 GB 再提交。
    // 单位下拉的 value 就是「1 个单位等于多少 GB」：MB=1/1024、GB=1、TB=1024。
    const unitGB = Number(view.querySelector('#st-quota-unit').value) || 1;
    const amount = Number(view.querySelector('#st-quota').value) || 0;
    // 换算精度与后端一致（6 位小数 ≈ 1 KB），小于 1KB 的输入才视为无效。
    let gb = 0;
    if (amount > 0) {
      gb = Math.round(amount * unitGB * 1e6) / 1e6;
      if (gb <= 0) { toast('容量上限太小（不足 1KB），请调大或用更大的单位', 'error'); return; }
    }
    const r = await saveConfig({
      serverMode: view.querySelector('#st-servermode').checked,
      managedDir: view.querySelector('#st-manageddir').value.trim(),
      managedQuotaGB: gb,
    }, btn);
    if (r) await drawUsage();
  };

  await drawUsage();

  // ---- 文档在线预览能力（要不要装 LibreOffice）----------------------------
  const capBox = view.querySelector('#st-cap');
  async function drawCap() {
    let c;
    try {
      c = await api('/api/files/capabilities');
    } catch (e) {
      capBox.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const ext = (c.officeExt || []).map((e) => `.${e}`).join(' ');
    capBox.innerHTML = `
      <div class="usage-panel">
        <div class="usage-nums">
          <div style="margin-bottom:6px">
            <b>LibreOffice</b>：
            ${c.libreoffice
              ? `<span style="color:var(--ok)">已就绪</span> <span class="muted mono">${esc(c.libreofficePath)}</span>`
              : `<span style="color:#ff8a65">未安装</span>`}
          </div>
          ${c.libreoffice ? '' : `<div class="hint muted small" style="margin-bottom:8px">${esc(c.libreofficeHint)}</div>`}
          <div class="hint muted small" style="margin-bottom:6px">
            支持在线预览：${esc(ext)}<br>
            未安装时，这些格式仍可下载后本地查看，其他功能不受影响。
          </div>
          <button class="btn sm" id="st-cap-refresh">重新检测</button>
        </div>
      </div>`;
    capBox.querySelector('#st-cap-refresh').onclick = drawCap;
  }
  await drawCap();

  // ---- tdl path / auto-download -------------------------------------------
  const tdlCur = view.querySelector('#s-tdlcur');
  const tdlInfo = view.querySelector('#s-tdl-info');

  async function refreshTdlStatus() {
    try {
      const st = await api('/api/tdl/status');
      tdlCur.textContent = st.current || '未找到';
      tdlCur.style.color = st.hasTdl ? 'var(--text)' : '#e0a24a';
      tdlInfo.textContent = `自动下载目录：${st.autoDir}　目标包：${st.target}`
        + (st.installed ? `　已下载：${st.installed}` : '');
    } catch (e) {
      tdlInfo.textContent = `检测失败：${e.message}`;
    }
  }
  refreshTdlStatus();

  view.querySelector('#s-save-tdl').onclick = async () => {
    const r = await saveConfig({ tdlPath: view.querySelector('#s-tdlpath').value.trim() }, view.querySelector('#s-save-tdl'));
    if (r) {
      await refreshTdlStatus();
      // reload the status chip so the version/tdl path reflect the new binary
      toast(r.tdlFound ? `tdl 已切换：${r.tdlPath}` : '已保存，但该路径下没找到 tdl 可执行文件', r.tdlFound ? 'ok' : 'error');
    }
  };
  view.querySelector('#s-tdl-refresh').onclick = refreshTdlStatus;

  view.querySelector('#s-tdl-dl').onclick = async () => {
    const btn = view.querySelector('#s-tdl-dl');
    btn.disabled = true;
    btn.textContent = '下载中…';
    try {
      await api('/api/tdl/download', { method: 'POST', body: {} });
      // poll the job until it settles
      for (let i = 0; i < 300; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const job = await api('/api/tdl/download');
        if (job.phase === 'done') { toast(`tdl 下载完成：${job.path}`, 'ok'); break; }
        if (job.phase === 'error') { toast(`下载失败：${job.message}`, 'error'); break; }
        btn.textContent = job.phase === 'extract' ? '解压中…' : '下载中…';
        tdlInfo.textContent = job.message || '…';
      }
      await refreshTdlStatus();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '自动下载 tdl';
    }
  };

  // 性能默认值：只提交性能相关字段，出网配置在「代理管理」里单独保存
  view.querySelector('#s-save').onclick = () => saveConfig({
    threads: Number(view.querySelector('#s-threads').value) || 4,
    limit: Number(view.querySelector('#s-limit').value) || 2,
    delay: Number(view.querySelector('#s-delay').value) || 0,
    connections: Number(view.querySelector('#s-connections').value) || 48,
    fileConcurrency: Number(view.querySelector('#s-fileconc').value) || 3,
  }, view.querySelector('#s-save'));

  // ---- 代理模式（三选一）----------------------------------------------------
  //
  // 三个来源共用 tdl 的唯一 --proxy 出口，所以配置层只允许一个生效。
  // 这里切换单选后立即保存：模式决定「谁接管流量」，延迟保存会让用户以为
  // 已经切过去了、实际还在走旧线路。
  const modeHint = view.querySelector('#mode-current');
  const modeDesc = {
    direct: '当前生效：<strong style="color:var(--text)">直连代理</strong> —— tdl 使用「连接与存储」里填的 --proxy。',
    mtproto: '当前生效：<strong style="color:var(--text)">MTProto 桥</strong> —— tdl 指向本地桥端口，--proxy 不参与。',
    node: '当前生效：<strong style="color:var(--text)">节点代理</strong> —— tdl 指向本地内核端口（未配置端口时退回 --proxy）。',
  };
  function refreshModeHint(mode) {
    modeHint.innerHTML = modeDesc[mode] || modeDesc.direct;
    const mpHint = view.querySelector('#mtp-mode-hint');
    if (mpHint) {
      mpHint.innerHTML = mode === 'mtproto'
        ? '<strong style="color:var(--ok)">当前生效</strong>：保存后桥会启动并接管 tdl 流量。'
        : '<span style="color:var(--warn)">未生效</span>：上面的代理模式不是「MTProto 桥」，下面的链接只保存不接管流量。';
    }
  }
  refreshModeHint(cfg.proxyMode || 'direct');

  view.querySelectorAll('input[name=proxyMode]').forEach((el) => {
    el.onchange = async () => {
      const r = await saveConfig({ proxyMode: el.value });
      if (r) {
        refreshModeHint(r.config.proxyMode);
        // MTProto 桥的启停跟着模式走，刷新一次状态
        setTimeout(refreshMtpStatus, 900);
      }
    };
  });

  // ---- 连接与存储 -----------------------------------------------------------
  view.querySelector('#s-save-conn').onclick = () => saveConfig({
    proxy: view.querySelector('#s-proxy').value.trim(),
    ns: view.querySelector('#s-ns').value.trim() || 'default',
    ntp: view.querySelector('#s-ntp').value.trim(),
    reconnectTimeout: Number(view.querySelector('#s-reconnect').value) || 0,
  }, view.querySelector('#s-save-conn'));

  view.querySelector('#s-save-stream').onclick = () => saveConfig({
    streamConnections: Number(view.querySelector('#s-streamconn').value) || 24,
    streamWindowMB: Number(view.querySelector('#s-streamwin').value) || 256,
    streamCacheMB: Number(view.querySelector('#s-streamcache').value) || 512,
    streamIdleMin: Number(view.querySelector('#s-streamidle').value) || 10,
  }, view.querySelector('#s-save-stream'));

  view.querySelector('#s-save-dl').onclick = () => saveConfig({
    dir: view.querySelector('#s-dir').value.trim(),
    template: view.querySelector('#s-template').value,
    include: view.querySelector('#s-include').value.trim(),
    exclude: view.querySelector('#s-exclude').value.trim(),
    group: view.querySelector('#s-group').checked,
    skipSame: view.querySelector('#s-skip-same').checked,
    rewriteExt: view.querySelector('#s-rewrite-ext').checked,
    takeout: view.querySelector('#s-takeout').checked,
    desc: view.querySelector('#s-desc').checked,
  }, view.querySelector('#s-save-dl'));

  // ---- MTProto 代理 ----------------------------------------------------------
  const mtpStatus = view.querySelector('#mtp-status');
  async function refreshMtpStatus() {
    try {
      const r = await api('/api/mtproto/stats');
      const s = r.stats || {};
      mtpStatus.innerHTML = s.running
        ? `运行中 · ${s.links} 条链接 · 活跃连接 ${s.active} · 已中转 ${fmtBytes(s.down + s.up)}`
        : '未运行（未启用或没有合法链接）';
    } catch { mtpStatus.textContent = '状态未知'; }
  }
  refreshMtpStatus();

  view.querySelector('#mtp-save').onclick = () => {
    // 不再提交 mtprotoEnabled：桥是否接管流量由「代理模式」决定，
    // 这里只保存链接与端口。
    saveConfig({
      mtprotoLinks: view.querySelector('#mtp-links').value.trim(),
      mtprotoPort: Number(view.querySelector('#mtp-port').value) || 8565,
    }, view.querySelector('#mtp-save'));
    setTimeout(refreshMtpStatus, 800);
  };

  view.querySelector('#mtp-test').onclick = async () => {
    const out = view.querySelector('#mtp-test-out');
    const btn = view.querySelector('#mtp-test');
    const lines = view.querySelector('#mtp-links').value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (!lines.length) { out.textContent = '请先填写至少一条链接'; return; }
    btn.disabled = true;
    out.textContent = `正在测试 ${lines.length} 条链接…`;
    const results = [];
    for (const line of lines) {
      let host = line;
      try { host = new URL(line).searchParams.get('server') || line; } catch { /* keep raw */ }
      try {
        const r = await api('/api/mtproto/test', { method: 'POST', body: { link: line } });
        results.push(r.ok && r.result.ok
          ? `${host}：✅ 可用（连接 ${r.result.connectMs}ms）`
          : `${host}：❌ ${(r.result && r.result.note) || r.error || '不可用'}`);
      } catch (e) {
        results.push(`${host}：❌ ${String(e.message || e)}`);
      }
    }
    out.innerHTML = results.map(esc).join('　·　');
    btn.disabled = false;
  };

  // ---- 节点代理（订阅解析 + 测速选优）--------------------------------------
  //
  // 解析与测速都在后端做（lib/subscription.js + lib/node-scheduler.js）：
  // 页面只提交地址，拿回带延迟的节点清单。清单不落盘缓存 —— 订阅内容随时
  // 会变，缓存下来反而会让人看到过期节点。
  const subOut = view.querySelector('#sub-out');
  const subResult = view.querySelector('#sub-result');
  const subBest = view.querySelector('#sub-best');

  function renderBest(best, nodeCount) {
    if (!best) {
      subBest.innerHTML = nodeCount
        ? `<div class="usage-panel"><div class="usage-nums" style="color:var(--fail)">测速完成，但 ${nodeCount} 个节点全部不可用</div></div>`
        : '';
      return;
    }
    subBest.innerHTML = `<div class="usage-panel" style="border-color:rgba(74,222,128,.35)">
      <div class="usage-title">当前最优节点</div>
      <div class="usage-nums">
        <b style="color:var(--ok)">${esc(best.name || '（未命名）')}</b>
        <span class="badge" style="margin-left:6px">${esc(best.type || '?')}</span>
        <span class="mono" style="margin-left:8px">${esc(best.server)}:${esc(best.port)}</span>
        <span style="color:var(--ok);margin-left:8px">${best.ms} ms</span>
      </div>
    </div>`;
  }

  function renderProbeResults(ranked, totalCount) {
    if (!ranked.length) { subResult.innerHTML = ''; return; }
    const okCount = ranked.filter((r) => r.ok).length;
    // totalCount 是真实节点总数，ranked 可能只截了前 300 条；两者分别显示，
    // 否则「共 300 个」会让人误以为订阅里只有 300 个节点。
    const total = Number(totalCount) || ranked.length;
    const rows = ranked.slice(0, 300).map((r, i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${esc(r.name || '（未命名）')}</td>
        <td><span class="badge">${esc(r.type || '?')}</span></td>
        <td class="mono">${esc(r.server)}:${esc(r.port)}</td>
        <td>${r.ok ? `<span style="color:var(--ok)">${r.ms} ms</span>` : `<span style="color:var(--fail)">${esc(r.error || '不可用')}</span>`}</td>
      </tr>`).join('');
    subResult.innerHTML = `<div class="usage-panel">
      <div class="usage-title">测速结果：<b style="color:var(--ok)">${okCount}</b> 可用 / 共 ${total} 个</div>
      <div class="sub-node-table">
        <table class="table">
          <thead><tr><th>#</th><th>节点名</th><th>协议</th><th>服务器</th><th>延迟</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${total > ranked.length ? `<div class="hint muted small">仅显示前 ${ranked.length} 个（共 ${total} 个）</div>` : ''}
    </div>`;
  }

  async function parseSubs() {
    const btn = view.querySelector('#sub-parse');
    const urls = view.querySelector('#sub-urls').value.trim();
    if (!urls) { subOut.textContent = '请先填写订阅地址'; return; }
    btn.disabled = true;
    subOut.textContent = '抓取订阅并测速中…（节点多时需要几十秒）';
    subResult.innerHTML = '';
    subBest.innerHTML = '';
    try {
      const r = await api('/api/proxy/nodes/probe', {
        method: 'POST',
        body: {
          urls,
          useProxy: view.querySelector('#sub-useproxy').checked,
          limit: Number(view.querySelector('#sub-limit').value) || 0,
        },
      });
      if (!r.ok) {
        subOut.textContent = '';
        subResult.innerHTML = `<div class="usage-panel"><div class="usage-nums" style="color:var(--fail)">${esc(r.error)}</div></div>`;
        return;
      }
      const okCount = r.ranked.filter((x) => x.ok).length;
      subOut.textContent = `共 ${r.nodeCount} 个节点，${okCount} 个可用`
        + (r.best ? `，最优 ${r.best.ms}ms` : '');
      renderBest(r.best, r.nodeCount);
      renderProbeResults(r.ranked, r.nodeCount);
    } catch (e) {
      subOut.textContent = '';
      subResult.innerHTML = `<div class="usage-panel"><div class="usage-nums" style="color:var(--fail)">${esc(e.message)}</div></div>`;
    } finally {
      btn.disabled = false;
    }
  }

  view.querySelector('#sub-parse').onclick = parseSubs;
  view.querySelector('#sub-save').onclick = () => saveConfig({
    proxySubscriptions: view.querySelector('#sub-urls').value.trim(),
    proxySubUseProxy: view.querySelector('#sub-useproxy').checked,
    nodeAutoSelect: view.querySelector('#sub-autoselect').checked,
    nodeSelectIntervalMin: Number(view.querySelector('#sub-interval').value) || 30,
    nodeProbeLimit: Number(view.querySelector('#sub-limit').value) || 0,
    nodeLocalPort: Number(view.querySelector('#sub-localport').value) || 0,
    kernelPath: view.querySelector('#sub-kernelpath').value.trim(),
    kernelAutoStart: view.querySelector('#sub-kernelauto').checked,
  }, view.querySelector('#sub-save'));

  // 内核状态：这是「节点代理到底有没有在工作」的唯一可信依据。
  // 用户最容易踩的坑是「模式选了节点代理，但内核没起来」——那时 tdl 的
  // --proxy 指向一个没人监听的端口，下载速度就是 0，界面上却看不出原因。
  const subKernel = view.querySelector('#sub-kernel');

  function renderKernel(k, mode) {
    if (!k) { subKernel.innerHTML = ''; return; }
    const det = k.detected || {};
    const lines = [];
    if (k.running) {
      lines.push(`<div class="usage-title">内核：<span style="color:var(--ok)">运行中</span>
        <span class="mono" style="margin-left:8px">socks5://127.0.0.1:${k.port}</span>
        <span class="muted small" style="margin-left:8px">PID ${k.pid}</span></div>`);
      // 内核自己报告的当前生效节点，比我们的测速结果更可信
      if (k.proxy && k.proxy.name) {
        lines.push(`<div class="usage-nums" style="margin-top:6px">
          当前生效节点：<b style="color:var(--ok)">${esc(k.proxy.name)}</b>
          <span class="muted small">（内核自动选路，共 ${k.proxy.all.length} 个候选）</span></div>`);
      }
      lines.push(`<div class="hint muted small" style="margin-top:6px">
        tdl 的 --proxy 正指向这个端口${mode === 'node' ? '' : '（但当前代理模式不是「节点代理」，流量不走这里）'}。</div>`);
    } else {
      const reason = k.lastError ? `启动失败：${esc(k.lastError.split('\n')[0])}` : '未运行';
      lines.push(`<div class="usage-title">内核：<span style="color:var(--fail)">${esc(reason)}</span></div>`);
      if (k.lastError && k.logTail) {
        lines.push(`<pre class="hint" style="white-space:pre-wrap;margin:6px 0 0;font-size:11px;max-height:120px;overflow:auto">${esc(k.logTail)}</pre>`);
      }
    }
    if (det.path) {
      lines.push(`<div class="hint muted small" style="margin-top:6px">
        内核位置（${esc(det.source || '')}）：<span class="mono">${esc(det.path)}</span></div>`);
    } else if (det.error) {
      lines.push(`<div class="hint small" style="color:var(--fail);margin-top:6px">${esc(det.error)}</div>`);
    } else {
      lines.push(`<div class="hint small" style="color:var(--warn);margin-top:6px">
        未检测到 mihomo 内核。装一个 Mihomo Party / Clash Verge 即可自动识别，
        或在上面的「内核路径」里手动指定。</div>`);
    }
    subKernel.innerHTML = `<div class="usage-panel">${lines.join('')}</div>`;
  }

  async function refreshKernel() {
    try {
      const k = await api('/api/proxy/kernel/status');
      renderKernel(k, store.config ? store.config.proxyMode : '');
    } catch { /* 取不到就留空，不影响手动测速 */ }
  }
  refreshKernel();

  view.querySelector('#sub-kernel-restart').onclick = async () => {
    const btn = view.querySelector('#sub-kernel-restart');
    btn.disabled = true;
    subOut.textContent = '正在重启内核…';
    try {
      const r = await api('/api/proxy/kernel/restart', { method: 'POST', body: {} });
      if (r.ok) {
        subOut.textContent = '内核已重启';
        const st = r.state || {};
        renderBest(st.best, st.nodeCount);
        renderProbeResults(st.results || [], st.nodeCount);
      } else {
        subOut.textContent = `重启失败：${r.error}`;
      }
      await refreshKernel();
    } catch (e) {
      subOut.textContent = `重启失败：${e.message}`;
    } finally {
      btn.disabled = false;
    }
  };

  // 打开页面时回显上次选优结果（服务端进程内状态，重启后为空）
  (async () => {
    try {
      const st = await api('/api/proxy/nodes/state');
      if (st && st.results && st.results.length) {
        renderBest(st.best, st.nodeCount);
        renderProbeResults(st.results, st.nodeCount);
        const at = st.lastRunAt ? fmtTime(st.lastRunAt) : '';
        subOut.textContent = `上次测速 ${at}`
          + (st.running ? '（自动选优运行中）' : '')
          + (st.kernelError ? ` · 内核：${st.kernelError}` : '')
          + (st.lastError ? ` · 上次失败：${st.lastError}` : '');
      }
      if (st && st.kernel) renderKernel(st.kernel, cfg.proxyMode || 'direct');
    } catch { /* 状态取不到就不回显，不影响手动测速 */ }
  })();

  // ---- 访问认证开关 --------------------------------------------------------
  // 未启用：显示启用表单；已启用：显示关闭按钮。
  // 判定以后端 /api/auth/status 为准（文件在不在），而不是本地猜测。
  const authState = view.querySelector('#auth-state');
  const authBody = view.querySelector('#auth-body');

  function renderAuthForm() {
    authState.innerHTML = '当前<strong style="color:var(--text)">未启用</strong>：本地单机使用，打开网页即用，无需登录。'
      + '填入用户名和密码即可启用（适合公网/多人访问）。';
    authBody.innerHTML = `
      <div class="grid c2">
        <div class="field"><label>管理员用户名</label>
          <input type="text" id="a-user" autocomplete="username" spellcheck="false" placeholder="admin"></div>
        <div class="field"><label>密码（至少 8 位）</label>
          <input type="password" id="a-pass" autocomplete="new-password" placeholder="••••••••"></div>
      </div>
      <button class="btn primary" id="a-enable">启用访问认证</button>
      <span class="hint muted small" style="margin-left:8px">启用后立即要求登录；账号写入 gui/data/auth.json</span>`;
    authBody.querySelector('#a-enable').onclick = async () => {
      const btn = authBody.querySelector('#a-enable');
      const username = authBody.querySelector('#a-user').value.trim();
      const password = authBody.querySelector('#a-pass').value;
      if (!username || !password) { toast('请填写用户名和密码', 'error'); return; }
      if (password.length < 8) { toast('密码至少 8 位', 'error'); return; }
      btn.disabled = true;
      try {
        const r = await api('/api/auth/setup', { method: 'POST', body: { username, password } });
        if (r && r.csrf) setCsrfToken(r.csrf);
        toast('已启用访问认证，下次访问需登录', 'ok');
        renderAuthEnabled(r.username || username);
      } catch (e) {
        toast(e.message, 'error');
        btn.disabled = false;
      }
    };
  }

  function renderAuthEnabled(username) {
    authState.innerHTML = `当前<strong style="color:var(--text)">已启用</strong>：访问需登录`
      + (username ? `（管理员：${esc(username)}）` : '') + '。';
    authBody.innerHTML = `
      <div class="hint muted small" style="margin-bottom:10px">
        关闭后删除 gui/data/auth.json，回到本地单机免登录模式，当前浏览器也不再要求登录。
      </div>
      <button class="btn" id="a-disable">关闭访问认证</button>`;
    authBody.querySelector('#a-disable').onclick = async () => {
      if (!confirm('确定关闭访问认证？关闭后任何人访问本机地址都无需登录。')) return;
      const btn = authBody.querySelector('#a-disable');
      btn.disabled = true;
      try {
        await api('/api/auth/disable', { method: 'POST', body: {} });
        toast('已关闭访问认证', 'ok');
        renderAuthForm();
      } catch (e) {
        toast(e.message, 'error');
        btn.disabled = false;
      }
    };
  }

  try {
    const st = await api('/api/auth/status');
    if (st.required) renderAuthEnabled(st.username);
    else renderAuthForm();
  } catch {
    authState.textContent = '状态获取失败，请刷新页面重试。';
  }
}

registerRoute('/settings', { title: '设置', render: (view) => render(view, { tab: 'general' }) });
// 深链接：直接打开「代理管理」分页
registerRoute('/settings/proxy', { title: '设置 · 代理管理', render: (view) => render(view, { tab: 'proxy' }) });
