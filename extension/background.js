let socket = null;
let reconnectTimer = null;

// 扩展代码加载时刻 = 当前运行代码的"出厂时间";daemon 拿它和磁盘源码 mtime 比,判出"改了代码但没重载"。
// 不能用 SW 启动时刻:扩展 SW 空闲挂起后再启动,跑的仍是扩展加载时注册的那份脚本(不重读磁盘),
// 拿 SW 启动时刻比,SW 一重启旧代码就被误判成"已是最新"。storage.session 在扩展重载/更新、浏览器重启时清空,
// SW 重启时保留,故"首次写入的值"恰是代码加载时刻。即便某版 Chrome 真会重读磁盘,本法最坏也只是多报一次"请重载",不会漏报。
const CODE_LOADED_AT = (async () => {
  try {
    const { codeLoadedAt } = await chrome.storage.session.get('codeLoadedAt');
    if (codeLoadedAt) return codeLoadedAt;
    const now = Date.now();
    await chrome.storage.session.set({ codeLoadedAt: now });
    return now;
  } catch (e) {
    return Date.now();
  }
})();

// ─── 注册 Arthas WebSocket hook(document_start / MAIN world)──────────
// 必须在页面建立 WebSocket 之前注入,故用 document_start。注册后已打开的页面需刷新一次才生效。
async function registerArthasHook() {
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ['arthas-ws-hook'] });
    if (existing && existing.length) return;
  } catch (e) { /* ignore */ }
  try {
    await chrome.scripting.registerContentScripts([{
      id: 'arthas-ws-hook',
      matches: ['*://*/*'],
      js: ['arthas-ws-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: false
    }]);
  } catch (e) {
    console.error('[arthas-hook] register failed:', e);
  }
}
chrome.runtime.onInstalled.addListener(registerArthasHook);
chrome.runtime.onStartup.addListener(registerArthasHook);
registerArthasHook();


// ─── 目标 Tab 解析：tabId > url_match > 活动 tab ───
async function getActiveTab() {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs || tabs.length === 0) {
    tabs = await chrome.tabs.query({ active: true });
  }
  return tabs && tabs.length > 0 ? tabs[0] : null;
}

// ─── 锁定生效 tab:存 chrome.storage.local,跨 popup/background 共享(MV3 休眠也不丢)───
const LOCKED_TAB_KEY = 'lockedTabId';

async function getLockedTabId() {
  try {
    const o = await chrome.storage.local.get(LOCKED_TAB_KEY);
    const v = o && o[LOCKED_TAB_KEY];
    return typeof v === 'number' ? v : null;
  } catch (e) { return null; }
}

async function clearLockedTab() {
  try { await chrome.storage.local.remove(LOCKED_TAB_KEY); } catch (e) {}
}

// 被锁定的 tab 关闭时自动解锁
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const locked = await getLockedTabId();
  if (locked != null && locked === tabId) await clearLockedTab();
  await unbindClosedTab(tabId); // 该 tab 被任何会话绑定的,一并解绑
  await mutateKey(AGENT_TABS_KEY, (m) => { if (!(tabId in m)) return false; delete m[tabId]; return true; });
  await mutateKey(DIALOG_POLICY_KEY, (m) => { if (!(tabId in m)) return false; delete m[tabId]; return true; }, 'session');
});

// ─── 会话 ↔ tab 绑定:每个 agent 会话独立锁定自己操作的 tab(多会话互不干扰)───
// 存 chrome.storage.local 的对象 map { sessionId: tabId }。可重绑:会话每次显式带 tabId 即更新。
const SESSION_BIND_KEY = 'sessionTabBindings';

async function getBindings() {
  try {
    const o = await chrome.storage.local.get(SESSION_BIND_KEY);
    return (o && o[SESSION_BIND_KEY]) || {};
  } catch (e) { return {}; }
}
// 串行化所有 read-modify-write:storage 异步,多会话并发写会互相覆盖(后写者丢前写者),
// 用一条 Promise 链把写操作排队,保证读-改-写原子。所有对象型 key 共用这一条链。
let bindWriteChain = Promise.resolve();
function mutateKey(key, fn, area = 'local') {
  bindWriteChain = bindWriteChain.then(async () => {
    try {
      const store = chrome.storage[area];
      const o = await store.get(key);
      const m = (o && o[key]) || {};
      if (fn(m)) await store.set({ [key]: m });
    } catch (e) {}
  });
  return bindWriteChain;
}
function mutateBindings(fn) { return mutateKey(SESSION_BIND_KEY, fn); }
async function readKey(key, area = 'local') {
  try { const o = await chrome.storage[area].get(key); return (o && o[key]) || {}; } catch (e) { return {}; }
}

// agent 经 new_tab 开出的 tab:{ tabId: { sid, prev } }。close_tab 不带显式目标时只关这类 tab(防误关用户页面),
// 关完把会话绑定还原到开 tab 前的那个(prev)
const AGENT_TABS_KEY = 'agentTabs';
// 弹窗自动应答策略:{ tabId: { mode, promptText } },存 storage.session(SW 重启保留、浏览器重启清空)
const DIALOG_POLICY_KEY = 'dialogPolicy';
async function setBinding(sessionId, tabId) {
  if (!sessionId) return;
  await mutateBindings((b) => { b[sessionId] = tabId; return true; });
}
async function getBinding(sessionId) {
  if (!sessionId) return null;
  const b = await getBindings();
  const v = b[sessionId];
  return typeof v === 'number' ? v : null;
}
async function unbindClosedTab(tabId) {
  await mutateBindings((b) => {
    let changed = false;
    for (const k of Object.keys(b)) { if (b[k] === tabId) { delete b[k]; changed = true; } }
    return changed;
  });
}

// 记录每次调用 resolve 到的真实 tab(按 msg.id),供 send 回传给 bridge 更新面板显示
const resolvedTabByMsgId = new Map();
async function resolveTab(msg) {
  const tab = await resolveTabInner(msg);
  if (msg && msg.id != null && tab) {
    resolvedTabByMsgId.set(msg.id, { tabId: tab.id, title: tab.title || '' });
  }
  return tab;
}

async function resolveTabInner(msg) {
  const sid = msg && msg.__session;
  if (msg && msg.tabId != null) {
    try {
      const tab = await chrome.tabs.get(Number(msg.tabId));
      if (tab) { await setBinding(sid, tab.id); return tab; } // 显式 tabId 更新会话绑定
    } catch (e) { /* fall through */ }
    throw new Error(`Tab ${msg.tabId} not found`);
  }
  if (msg && msg.url_match != null) {
    const targetUrl = String(msg.url_match);
    const tabs = (await chrome.tabs.query({})).filter(t => t.url && t.url.includes(targetUrl));
    if (!tabs.length) throw new Error(`No tab matching url "${targetUrl}"`); // 措辞不变：daemon 多浏览器场景靠它识别并逐个浏览器重试
    // 多命中时优先本会话已绑定的 tab（用户/agent 正在操作的那个），避免静默操作错 tab
    const boundId = await getBinding(sid);
    const boundHit = boundId != null ? tabs.find(t => t.id === boundId) : null;
    if (boundHit) return boundHit;
    if (tabs.length > 1) {
      const cands = tabs.slice(0, 10).map(t => `${t.id} | ${t.title || ''} | ${t.url || ''}`).join('\n');
      throw new Error(`Ambiguous url_match "${targetUrl}": ${tabs.length} tabs match — pass tabId to disambiguate:\n${cands}`);
    }
    await setBinding(sid, tabs[0].id);
    return tabs[0];
  }
  // 无显式目标:优先该会话已绑定的 tab(每会话独立)
  const boundId = await getBinding(sid);
  if (boundId != null) {
    try {
      const tab = await chrome.tabs.get(boundId);
      if (tab) return tab;
    } catch (e) {
      await unbindClosedTab(boundId); // 绑定 tab 已关,解绑后继续回退
    }
  }
  // 会话无绑定 → 退全局锁(popup 手动锁,作跨会话兜底)
  const lockedId = await getLockedTabId();
  if (lockedId != null) {
    try {
      const tab = await chrome.tabs.get(lockedId);
      if (tab) { await setBinding(sid, tab.id); return tab; }
    } catch (e) {
      await clearLockedTab();
    }
  }
  // 最终回退活动 tab,并绑定给该会话(此后该会话钉在此 tab,直到显式改)
  const active = await getActiveTab();
  if (!active) throw new Error('No active tab found (Browser might be fully hidden)');
  await setBinding(sid, active.id);
  return active;
}

function isInternalPage(url) {
  return url && (url.startsWith('chrome://') || url.startsWith('edge://') || url.startsWith('about:'));
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// CDP 命令在页面被 alert 等阻塞时可能永不返回,统一加超时,别让整个 action 卡到 daemon 超时
function withTimeout(p, ms, label) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label || 'operation'} timed out after ${ms}ms`)), ms); })])
    .finally(() => clearTimeout(t));
}

// ─── iframe 定向:msg.frame = iframe 元素的 CSS 选择器(顶层文档内) / frame URL 子串 / 数字 frameId ───
// 不用 webNavigation 权限:allFrames 注入一次即可拿到每个 frame 的 frameId 与 href。
// 选择器路径对同源 iframe 打一次性标记精确命中;跨域 iframe 读不到 contentDocument,退按 src 匹配。
async function listFrames(tabId, token) {
  const res = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (tk) => {
      const de = document.documentElement;
      const marked = !!(tk && de && de.getAttribute('data-blt-frame') === tk);
      if (marked) de.removeAttribute('data-blt-frame');
      return { href: location.href, name: window.name || '', marked };
    },
    args: [token || null]
  });
  return (res || []).filter(r => r && r.result).map(r => ({ frameId: r.frameId, ...r.result }));
}
async function resolveFrameId(tabId, frame) {
  if (frame == null || String(frame).trim() === '') return 0;
  const f = String(frame).trim();
  if (/^\d+$/.test(f)) return Number(f);
  const token = Math.random().toString(36).slice(2);
  let probe = null;
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (sel, tk) => {
        let el;
        try { el = document.querySelector(sel); } catch (_) { return null; } // 不是合法选择器 → 当 URL 子串
        if (!el || !/^(IFRAME|FRAME)$/.test(el.tagName)) return null;
        try { el.contentDocument.documentElement.setAttribute('data-blt-frame', tk); return { marked: true, src: el.src }; }
        catch (_) { return { marked: false, src: el.src || '' }; }
      },
      args: [f, token]
    });
    probe = r && r.result;
  } catch (_) {}
  const frames = await listFrames(tabId, probe && probe.marked ? token : null);
  const brief = (list) => list.slice(0, 10).map(x => `${x.frameId}:${x.href.slice(0, 120)}`).join(' | ');
  let hits;
  if (probe) {
    if (probe.marked) hits = frames.filter(x => x.marked);
    else {
      // 跨域 iframe:按 src 全等匹配;iframe 内跳转/重定向过则 src≠href,退一步按同 origin 且唯一匹配
      hits = frames.filter(x => x.frameId !== 0 && probe.src && x.href === probe.src);
      if (!hits.length && probe.src) {
        let o = '';
        try { o = new URL(probe.src).origin; } catch (_) {}
        const same = o ? frames.filter(x => x.frameId !== 0 && x.href.startsWith(o + '/')) : [];
        if (same.length === 1) hits = same;
      }
    }
    if (!hits.length) throw new Error(`iframe "${f}" found but its frame could not be matched (not loaded / sandboxed / navigated away from its src) — pass a URL substring of the frame's current page or a numeric frameId instead; frames: ${brief(frames)}`);
  } else {
    hits = frames.filter(x => x.frameId !== 0 && (x.href.includes(f) || (x.name && x.name === f)));
    if (!hits.length) throw new Error(`No frame matching "${f}" (tried as iframe selector, URL substring, name); frames: ${brief(frames)}`);
  }
  if (hits.length > 1) throw new Error(`frame "${f}" is ambiguous, pass numeric frameId instead: ${brief(hits)}`);
  return hits[0].frameId;
}
// executeScript 的 target:带 frame 时只注入该 frame
async function frameTarget(tab, msg) {
  const fid = await resolveFrameId(tab.id, msg && msg.frame);
  return fid ? { tabId: tab.id, frameIds: [fid] } : { tabId: tab.id };
}

// ─── 等页面加载完:先挂监听再触发导航,见到 loading→complete 才算完 ───
// SPA/hash 跳转不进 loading:1.5s 内没进 loading 且 tab 已 complete 视为完成。超时不报错,如实回报状态。
function waitTabLoad(tabId, timeoutMs) {
  const t0 = Date.now();
  let cancel = () => {};
  const p = new Promise((resolve) => {
    let sawLoading = false;
    let done = false;
    const finish = (state) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve({ state, ms: Date.now() - t0 });
    };
    cancel = () => finish('cancelled');
    const onUpd = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) finish('complete');
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    const poll = setInterval(async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t.status === 'loading') sawLoading = true;
        else if (t.status === 'complete' && (sawLoading || Date.now() - t0 > 1500)) finish('complete');
      } catch (e) { finish('closed'); }
    }, 250);
    const timer = setTimeout(() => finish('timeout'), timeoutMs || 30000);
  });
  p.cancel = () => cancel(); // 触发导航失败时调用方必须 cancel,否则监听器与轮询要挂满整个超时
  return p;
}

// ─── 元素在顶层视口中的坐标(CDP 鼠标/截图按顶层视口坐标投递) ───
// 注入到元素所在 frame 执行:滚入视口 → 取 rect → 沿 frameElement 链累加各级 iframe 偏移。
// 跨域 iframe 拿不到 frameElement → 报 crossorigin,调用方降级或报错。
// 同时做中心点命中测试:被弹层/遮罩盖住时 CDP 按坐标投递会打到上层元素,必须拦下(见 ENGINEERING_GUIDE)。
async function elementTopRect(target, selector, scroll = true) {
  const [r] = await chrome.scripting.executeScript({
    target,
    func: (sel, doScroll) => {
      let el;
      try { el = document.querySelector(sel); } catch (e) { return { error: 'invalid selector: ' + e.message }; }
      if (!el) return { error: `Element ${sel} not found` };
      if (doScroll) { try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {} }
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const occluded = !(hit && (hit === el || el.contains(hit)));
      let x = r.left;
      let y = r.top;
      let w = window;
      try {
        while (w !== w.top) {
          const fe = w.frameElement;
          if (!fe) return { error: 'crossorigin' };
          const fr = fe.getBoundingClientRect();
          const cs = w.parent.getComputedStyle(fe);
          x += fr.left + fe.clientLeft + parseFloat(cs.paddingLeft || 0);
          y += fr.top + fe.clientTop + parseFloat(cs.paddingTop || 0);
          w = w.parent;
        }
      } catch (_) { return { error: 'crossorigin' }; }
      return {
        x, y, w: r.width, h: r.height,
        scrollX: w.scrollX, scrollY: w.scrollY, vw: w.innerWidth, vh: w.innerHeight,
        occluded, hitDesc: hit ? (hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\s+/).slice(0, 2).join('.') : '')) : null,
        draggable: !!(el.closest && el.closest('[draggable="true"]')),
        // 后台 tab / 最小化窗口:CDP Input.dispatchMouseEvent 等渲染进程 ack 会一直挂住,调用方据此直接走合成事件
        hidden: document.visibilityState !== 'visible',
      };
    },
    args: [selector, scroll]
  });
  return r ? r.result : { error: 'injection failed' };
}

// ─── 弹窗自动应答:MAIN world 覆盖 alert/confirm/prompt(各 frame 各一份),记录到 window.__blt_dialog__ ───
// 页面刷新即失效,故策略存 storage.session、每次 tab 加载完重新注入;加载期间就弹的对话框兜不住(只能 dialog accept/dismiss)
async function applyDialogPolicy(tabId, mode, promptText) {
  const res = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'MAIN',
    func: (mode, promptText) => {
      const w = window;
      const st = w.__blt_dialog__ || (w.__blt_dialog__ = { log: [], mode: 'off', orig: { alert: w.alert, confirm: w.confirm, prompt: w.prompt } });
      if (mode === 'log') return { mode: st.mode, log: st.log.slice() };
      if (mode === 'off') {
        w.alert = st.orig.alert;
        w.confirm = st.orig.confirm;
        w.prompt = st.orig.prompt;
        st.mode = 'off';
        return { mode: 'off', log: [] };
      }
      st.mode = mode;
      st.promptText = promptText;
      const rec = (type, message, result) => {
        st.log.push({ type, message: String(message == null ? '' : message).slice(0, 500), result, url: location.href.slice(0, 200), t: Date.now() });
        if (st.log.length > 50) st.log.shift();
      };
      const acc = () => st.mode === 'auto_accept';
      w.alert = function (m) { rec('alert', m, null); };
      w.confirm = function (m) { const r = acc(); rec('confirm', m, r); return r; };
      w.prompt = function (m, def) { const r = acc() ? (st.promptText != null ? st.promptText : (def != null ? String(def) : '')) : null; rec('prompt', m, r); return r; };
      return { mode, log: [] };
    },
    args: [mode, promptText]
  });
  return (res || []).map(r => r && r.result).filter(Boolean);
}
// 策略只对设置时的 origin 生效:tab 跳到别的站点即作废——否则用户后来在同 tab 别的站点手动点「删除」,确认框会被静默放行
function originOf(url) { try { return new URL(url).origin; } catch (_) { return ''; } }
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete') return;
  // 自动预装 console/network 钩子：覆盖用户手动刷新/点链接跳转等非工具触发的导航。
  // 只对「已被某个 agent 会话绑定」或「agent 用 new_tab 开的」tab 装，用户自己的其它 tab 零侵入。
  try {
    const b = await getBindings();
    const bound = Object.values(b).includes(tabId) || (tabId in (await readKey(AGENT_TABS_KEY)));
    if (bound) ensureCaptureHooks(tabId);
  } catch (e) {}
  const pol = (await readKey(DIALOG_POLICY_KEY, 'session'))[tabId];
  if (!pol) return;
  if (pol.origin && originOf(tab && tab.url) !== pol.origin) {
    await mutateKey(DIALOG_POLICY_KEY, (m) => { if (!(tabId in m)) return false; delete m[tabId]; return true; }, 'session');
    return;
  }
  try { await applyDialogPolicy(tabId, pol.mode, pol.promptText); } catch (e) {}
});

// evaluate 结果为 undefined 时回传的提示串——undefined 常因代码以 el.click()/赋值/void 等
// 「无返回值语句」结尾（JS 语义，非工具故障）。加提示引导 Agent，而非静默返回裸 'undefined' 被误判为工具坏。
// 注意：只对 undefined 加，null（querySelector 未命中等）是真实答案，保持原样。
const EVAL_UNDEF_HINT = 'undefined（无返回值——若代码以 el.click()/赋值/void 语句结尾属正常；要取值请在末尾加表达式，如 `foo(); document.title`）';

// 判定用户代码该用哪种包裹，不再靠正则猜「是否含顶层 return」——正则分不清字符串/注释里的
// "return " 字面量（`const s = "return 1"` 曾被误判成语句块）。改为：先用 new Function 只解析不执行，
// 能当表达式解析 → 表达式模式（隐式返回完成值、支持 await 表达式）；解析失败（多语句/声明/顶层 return）→ 语句块模式。
// 解析失败发生在任何代码执行之前，不会二次执行；运行期抛出的 SyntaxError 也不再触发重跑。
// 见 doc/plan_perception_and_accuracy_revamp.md 第 0 项。

/* ========== CDP 真实输入通道（press_key / hover 用） ==========
 * 为何需要：合成 DOM 事件（dispatchEvent）有两条无法绕过的硬伤——
 *   1. 不触发 CSS :hover 伪类 → 纯 CSS 实现的下拉菜单/tooltip 永远展不开；
 *   2. KeyboardEvent 不产生字符、不触发浏览器默认行为（Tab 移焦、字符录入、IME）。
 * CDP Input.dispatch* 由浏览器输入管线处理，上述两项均原生生效（isTrusted=true）。
 *
 * 设计原则（防负升级）：CDP 仅作为「优先路径」，任何失败都静默退回原合成事件实现，
 * 保证改造后的最坏表现 == 改造前表现，绝不把「能用」变成「报错」。
 * 已知 CDP 不可用场景（均需降级）：用户开着 DevTools 占用调试端口、chrome:// 内部页、
 * 扩展商店页、attach 权限被拒。
 */

// attach 会话复用：hover/press_key 需连发多条 Input 命令，逐条 attach/detach 会让顶部
// 调试黄条反复闪烁。故一次操作内复用同一会话，并在空闲后延迟 detach——既不闪也不常驻。
const CDP_IDLE_DETACH_MS = 1500;
// 兜底:任何持有者挂住不 release(CDP 命令永不返回),顶部「已开始调试此浏览器」黄条就会常驻。
// 超过该时长(> 最长的 action 超时 120s)仍未释放的会话由 keepAlive 定时强制 detach
const CDP_MAX_HOLD_MS = 180000;
const cdpSessions = new Map();   // tabId -> { refs:number, timer:number|null, last:number }

async function cdpAcquire(tabId) {
  const s = cdpSessions.get(tabId);
  if (s) {
    // 已有会话：取消待执行的 detach，引用计数 +1
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    s.refs++;
    s.last = Date.now();
    return true;
  }
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // 已被别的客户端（DevTools / 其他扩展）attach 时，Chrome 报 "Another debugger
    // is already attached"。此时无法复用也无法抢占，直接判定 CDP 不可用 → 调用方降级。
    return false;
  }
  cdpSessions.set(tabId, { refs: 1, timer: null, last: Date.now() });
  return true;
}

// 强制回收挂住的会话:持有者之后再 cdpRelease 时查不到登记,直接 no-op
function cdpReapStuck() {
  const now = Date.now();
  for (const [tabId, s] of cdpSessions) {
    if (s.refs > 0 && now - s.last > CDP_MAX_HOLD_MS) {
      if (s.timer) clearTimeout(s.timer);
      cdpSessions.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
}

function cdpRelease(tabId) {
  const s = cdpSessions.get(tabId);
  if (!s) return;
  s.refs--;
  if (s.refs > 0) return;
  // 空闲后延迟 detach：若紧接着还有 CDP 操作（agent 常连续 hover→press_key），可直接复用会话。
  s.timer = setTimeout(async () => {
    cdpSessions.delete(tabId);
    try { await chrome.debugger.detach({ tabId }); } catch (e) {}
  }, CDP_IDLE_DETACH_MS);
}

// tab 关闭/导航后残留会话会让后续 attach 失败，这里主动清理登记。
chrome.debugger.onDetach && chrome.debugger.onDetach.addListener((source) => {
  if (!source || source.tabId == null) return;
  const s = cdpSessions.get(source.tabId);
  if (s && s.timer) clearTimeout(s.timer);
  cdpSessions.delete(source.tabId);
});

function cdpSend(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

/* 为何 hover 不走 CDP（实测结论，勿再尝试）：
 * CDP Input.dispatchMouseEvent(mouseMoved) 能触发 CSS :hover 伪类，但有两重硬约束叠加，
 * 导致在「浏览器不在前台也要工作」这一核心场景下实际可用性为零：
 *   1. Chrome 窗口无焦点时渲染引擎不更新 :hover 视觉态（判据 document.hasFocus()===false）；
 *      而 macOS 下 chrome.windows.update({focused:true}) 与 CDP Page.bringToFront 都无法
 *      把 Chrome 从后台应用拉到前台（跨应用抢焦点是 OS 级限制）。
 *   2. 即便窗口在前台、CDP 投递当场生效（实测读到 display:block），hover 态也会被
 *      **真实鼠标物理位置**覆盖，跨 MCP 调用不保持（实测 :hover 链回到物理鼠标所在元素）。
 * 而 hover 的全部用途是「展开菜单 → 下一次调用读/点菜单项」，恰好要求跨调用保持。
 * 故 hover 保持合成事件实现：能触发 JS 监听的菜单，纯 CSS :hover 菜单无解（原本即如此）。
 */

// 键名 → CDP 参数表。CDP 需要 windowsVirtualKeyCode 才能触发浏览器默认行为（Tab 移焦等）。
const CDP_KEYS = {
  Enter:      { key: 'Enter',      code: 'Enter',      vk: 13, text: '\r' },
  Tab:        { key: 'Tab',        code: 'Tab',        vk: 9 },
  Escape:     { key: 'Escape',     code: 'Escape',     vk: 27 },
  Backspace:  { key: 'Backspace',  code: 'Backspace',  vk: 8 },
  Delete:     { key: 'Delete',     code: 'Delete',     vk: 46 },
  Space:      { key: ' ',          code: 'Space',      vk: 32, text: ' ' },
  ' ':        { key: ' ',          code: 'Space',      vk: 32, text: ' ' },
  ArrowUp:    { key: 'ArrowUp',    code: 'ArrowUp',    vk: 38 },
  ArrowDown:  { key: 'ArrowDown',  code: 'ArrowDown',  vk: 40 },
  ArrowLeft:  { key: 'ArrowLeft',  code: 'ArrowLeft',  vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home:       { key: 'Home',       code: 'Home',       vk: 36 },
  End:        { key: 'End',        code: 'End',        vk: 35 },
  PageUp:     { key: 'PageUp',     code: 'PageUp',     vk: 33 },
  PageDown:   { key: 'PageDown',   code: 'PageDown',   vk: 34 }
};

function cdpKeyDescriptor(key) {
  const named = CDP_KEYS[key];
  if (named) return named;
  // 单个可打印字符：text 字段让浏览器真正录入字符（合成事件做不到这点）
  if (typeof key === 'string' && Array.from(key).length === 1) {
    const ch = key;
    const upper = ch.toUpperCase();
    let code;
    if (/^[a-zA-Z]$/.test(ch)) code = 'Key' + upper;
    else if (/^[0-9]$/.test(ch)) code = 'Digit' + ch;
    else code = '';
    // 字母键的虚拟键码按大写字母的 ASCII 取值
    const vk = /^[a-zA-Z0-9]$/.test(ch) ? upper.charCodeAt(0) : 0;
    return { key: ch, code, vk, text: ch };
  }
  return null;
}

// CDP 按键：产生真实字符输入 + 触发浏览器默认行为（Tab 移焦、Enter 提交等）。
// selector 为空时作用于当前焦点元素（与原实现语义一致）。
async function pressKeyViaCDP(tabId, selector, key, injTarget) {
  const desc = cdpKeyDescriptor(key);
  if (!desc) return { ok: false, reason: 'unsupported_key' };
  // 指定了 selector：先聚焦目标（CDP 按键作用于焦点元素，不接受 selector）;iframe 内元素聚焦后按键自然落到该 frame
  if (selector) {
    const focused = await chrome.scripting.executeScript({
      target: injTarget || { tabId },
      func: (sel) => {
        const el = document.querySelector(sel);
        if (!el) return 'notfound';
        try { el.focus(); } catch (_) {}
        return document.activeElement === el ? 'ok' : 'notfocusable';
      },
      args: [selector]
    });
    const fr = focused[0].result;
    if (fr === 'notfound') return { ok: false, reason: 'notfound' };
    // notfocusable（如 div 无 tabindex）仍继续：事件会落到 document/body，与原实现行为接近
  }
  if (!(await cdpAcquire(tabId))) return { ok: false, reason: 'attach_failed' };
  // 后台 tab / 窗口无焦点时页面不持有键盘焦点,dispatchKeyEvent 照样返回成功但按键被丢弃(实测静默失效)。
  // 焦点模拟让页面视为已聚焦,按完关掉,不影响前台 tab 的正常焦点
  let focusEmu = false;
  try {
    await withTimeout(cdpSend(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }), 2000, 'setFocusEmulationEnabled');
    focusEmu = true;
  } catch (_) {}
  try {
    const common = {
      key: desc.key,
      code: desc.code || undefined,
      windowsVirtualKeyCode: desc.vk || undefined,
      nativeVirtualKeyCode: desc.vk || undefined
    };
    // 有 text 的键用 keyDown（带 text 才录入字符）；纯控制键用 rawKeyDown（避免插入控制符）
    // 按键处理器若弹出 alert(如 Enter 提交后提示),dispatchKeyEvent 会一直挂到弹窗关闭,必须限时
    await withTimeout(cdpSend(tabId, 'Input.dispatchKeyEvent', desc.text
      ? { type: 'keyDown', text: desc.text, unmodifiedText: desc.text, ...common }
      : { type: 'rawKeyDown', ...common }), 5000, 'dispatchKeyEvent');
    await withTimeout(cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...common }), 5000, 'dispatchKeyEvent');
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'cdp_error: ' + (e && e.message) };
  } finally {
    if (focusEmu) { try { await withTimeout(cdpSend(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false }), 2000, 'setFocusEmulationEnabled'); } catch (_) {} }
    cdpRelease(tabId);
  }
}

// 通过 DevTools 协议在页面上下文执行代码，不受页面 CSP（script-src 无 unsafe-eval）约束。
// attach → Runtime.evaluate（returnByValue 拿可序列化结果）→ 无论成败都 detach，避免顶部调试黄条常驻。
// 无状态三档（不用 replMode，避免其 let/const 声明持久化导致重复变量名报错）：
//   1. 含顶层 return → `(async()=>{ code })()` 语句块函数模式；
//   2. 否则先试 `(async()=>( code ))()` 箭头函数体表达式模式（拿完成值 + 支持 await 表达式）；
//   3. 表达式模式语法失败（多语句/声明）→ 退回 `(async()=>{ code })()` 语句块模式（末表达式无 return 则得 undefined，最坏退化）。
const EVAL_CDP_TIMEOUT_MS = 13000;
// 表达式模式：去掉尾部分号/空白，让 `document.title;` 这类带分号的单表达式也能走表达式模式（分号在括号内非法）。
function evalExprSrc(code) { return '(async()=>(' + String(code).replace(/[\s;]+$/, '') + '))()'; }
function evalStmtSrc(code) { return '(async function(){' + code + '})()'; }
// 只解析不执行地判断代码能否当表达式解析：new Function 构造期即解析，SyntaxError 即「表达式模式不合法」。
// 返回 'ok' | 'syntax' | 'unknown'（探测本身失败，如页面 CSP 禁 eval → 调用方退回旧的 SyntaxError 重试策略）。
async function probeExprParse(evalOnce, exprSrc) {
  try {
    const probeSrc = '(()=>{try{new Function(' + JSON.stringify('return ' + exprSrc) + ');return "ok"}catch(e){return (e&&e.name==="SyntaxError")?"syntax":"unknown"}})()';
    const r = await withTimeout(evalOnce(probeSrc), 3000, 'parse probe');
    const v = r && r.result && r.result.value;
    return (v === 'ok' || v === 'syntax') ? v : 'unknown';
  } catch (_) { return 'unknown'; }
}
async function evaluateViaDebugger(tabId, code) {
  const target = { tabId };
  const stmtExpr = evalStmtSrc(code);   // 语句块模式（保留原始 code）
  const exprExpr = evalExprSrc(code);   // 表达式模式
  // 走统一会话管理（cdpAcquire/cdpRelease），不再自行 attach/detach：
  // hover/press_key 的 CDP 会话有 1.5s 空闲延迟期，期间若此处独立 attach 会因
  // "Another debugger is already attached" 失败。复用引用计数可避免该撞车。
  if (!(await cdpAcquire(tabId))) throw new Error('debugger attach failed');
  // awaitPromise 下页面 Promise 永不 settle(fetch 挂住、死等某条件)或页面被 alert 阻塞时,
  // Runtime.evaluate 永不返回 → finally 走不到 → 会话不释放、调试黄条常驻(实测)。
  // 限时须短于 daemon 的 15s,让 agent 拿到的是这条可行动的报错而非泛化超时
  const evalOnce = (expression) => withTimeout(chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true
  }), EVAL_CDP_TIMEOUT_MS, 'Runtime.evaluate');
  try {
    let res;
    try {
      const probe = await probeExprParse(evalOnce, exprExpr);
      if (probe === 'ok') {
        res = await evalOnce(exprExpr);
      } else if (probe === 'syntax') {
        res = await evalOnce(stmtExpr);
      } else {
        // 探测不可用（如页面禁 eval）→ 保持旧策略：先表达式，SyntaxError 再退语句块模式重试
        res = await evalOnce(exprExpr);
        if (res && res.exceptionDetails
            && /SyntaxError/.test((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || '')) {
          res = await evalOnce(stmtExpr);
        }
      }
    } catch (e) {
      // 超时不能抛给调用方:那会退到注入路径把代码再执行一遍(SQL/写操作重复执行)
      if (/timed out/.test(e && e.message)) return `Error: evaluate did not settle within ${EVAL_CDP_TIMEOUT_MS / 1000}s (awaited promise still pending, or page blocked by a native dialog); debugger released. The code may still be running in the page — do not blindly re-run side-effecting code`;
      // 代码已投递后 CDP 才报错(如回传循环引用对象时 returnByValue 序列化失败):标记已投递,
      // 上层不得再降级到注入路径重跑同一段代码,否则副作用执行两遍
      const err = new Error((e && e.message) || String(e));
      err.bltDelivered = true;
      throw err;
    }
    if (res && res.exceptionDetails) {
      const ex = res.exceptionDetails;
      const desc = (ex.exception && (ex.exception.description || ex.exception.value)) || ex.text;
      return 'Error: ' + desc;
    }
    const r = res && res.result;
    if (!r) return EVAL_UNDEF_HINT;
    if (r.type === 'undefined') return EVAL_UNDEF_HINT;
    if ('value' in r) return typeof r.value === 'object' ? JSON.stringify(r.value) : r.value;
    return r.description != null ? r.description : String(r.type);
  } finally {
    cdpRelease(tabId);
  }
}

// ─── 页面捕获钩子（console / network）：提成顶层函数，供 get_console/get_network 与自动预装共用 ───
// 必须注入 MAIN world：页面的 console/fetch/XHR 都在 MAIN，ISOLATED world 的 window 是另一个对象、劫持不到。
// installOnly=true 只装钩子不读缓存（navigate/new_tab/onUpdated 自动预装用，避免每次读都多一轮全量序列化）。
function pageNetHook(installOnly, clear, max, withBody, withHeaders, maxBody) {
  const KEY = '__blt_net_buf__';
  const CFG_KEY = '__blt_net_cfg__';
  const bodyLimit = (typeof maxBody === 'number' && maxBody > 0) ? maxBody : 1000;
  if (!window[CFG_KEY]) window[CFG_KEY] = { maxCap: 16384 };
  if (bodyLimit > window[CFG_KEY].maxCap) window[CFG_KEY].maxCap = Math.min(bodyLimit, 131072);

  if (!window[KEY]) {
    const buf = [];
    window[KEY] = buf;
    const cap = 300;
    // _end = 记录（即响应到达）时刻，wait_for_network 靠它判断「本次等待开始后完成」的请求
    // _seq 在「请求发起时」分配（单调递增），响应完成时由 rec 沿用：
    // wait_for_network 用 since_seq 只认「取序号之后发起」的请求——旧请求即使跨过采样点才返回，序号也更小，不会被判成本次成功
    const nextSeq = () => (window.__blt_net_seq__ = (window.__blt_net_seq__ || 0) + 1);
    const rec = (e) => {
      e._end = Date.now();
      buf.push(e);
      if (buf.length > cap) buf.shift();
    };
    const clipRaw = (s) => {
      try { return String(s).slice(0, window[CFG_KEY].maxCap || 16384); } catch (_) { return ''; }
    };
    // 二进制 / 事件流不抓 body：事件流(SSE)永不结束，读 clone 会一直消费流
    const isBinaryCt = (ct) => /^(image|audio|video|font|application\/(octet-stream|zip|pdf|wasm)|text\/event-stream)/i.test(String(ct || '').trim());
    // 限量读取响应体：最多消费 limit 字节即取消读取，不把大响应/长流整个读进内存
    const readLimited = (res, limit) => {
      try {
        const body = res.clone().body;
        if (!body || typeof body.getReader !== 'function') {
          return res.clone().text().then(t => String(t).slice(0, limit)).catch(() => '');
        }
        const reader = body.getReader();
        const dec = new TextDecoder();
        let out = '', total = 0;
        const pump = () => reader.read().then(({ done, value }) => {
          if (done) { out += dec.decode(); return out.slice(0, limit); }
          total += value ? value.byteLength : 0;
          out += dec.decode(value || new Uint8Array(), { stream: true });
          if (total >= limit || out.length >= limit) { try { reader.cancel(); } catch (_) {} return out.slice(0, limit); }
          return pump();
        }).catch(() => out.slice(0, limit));
        return pump();
      } catch (_) { return Promise.resolve(''); }
    };
    // headers 规整成普通对象（Headers 实例 / 数组 / 对象 都支持）
    const toObj = (h) => {
      if (!h) return undefined;
      try {
        if (typeof h.forEach === 'function' && !Array.isArray(h)) { const o = {}; h.forEach((v, k) => { o[k] = v; }); return o; }
        if (Array.isArray(h)) { const o = {}; for (const [k, v] of h) o[k] = v; return o; }
        if (typeof h === 'object') return { ...h };
      } catch (_) {}
      return undefined;
    };
    const origFetch = window.fetch;
    window.fetch = function (...a) {
      const t0 = Date.now();
      const seq = nextSeq();
      const url = (a[0] && a[0].url) || a[0];
      const method = (a[1] && a[1].method) || (a[0] && a[0].method) || 'GET';
      let reqHeaders;
      try { reqHeaders = toObj((a[1] && a[1].headers) || (a[0] && a[0].headers)); } catch (_) {}
      return origFetch.apply(this, a).then((res) => {
        const e = { type: 'fetch', method, url: String(url).slice(0, 300), status: res.status, ms: Date.now() - t0, t: t0, _seq: seq };
        if (reqHeaders) e._reqHeaders = reqHeaders;
        try { e._resHeaders = toObj(res.headers); } catch (_) {}
        try {
          const ct = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
          if (!isBinaryCt(ct)) {
            // 异步限量读取 clone（最多 maxCap 字节即取消），绝不阻塞页面自身 fetch 的 Promise resolve
            readLimited(res, window[CFG_KEY].maxCap || 16384).then(txt => { e._body = clipRaw(txt); }).catch(() => {});
          }
        } catch (_) {}
        rec(e);
        return res;
      }).catch(err => {
        const e = { type: 'fetch', method, url: String(url).slice(0, 300), status: 0, error: String(err), ms: Date.now() - t0, t: t0, _seq: seq };
        if (reqHeaders) e._reqHeaders = reqHeaders;
        rec(e);
        throw err;
      });
    };
    const OrigXHR = window.XMLHttpRequest;
    const origOpen = OrigXHR.prototype.open;
    const origSend = OrigXHR.prototype.send;
    const origSetHdr = OrigXHR.prototype.setRequestHeader;
    OrigXHR.prototype.open = function (m, u) {
      this.__blt = { method: m, url: String(u).slice(0, 300), t0: Date.now(), reqHeaders: {} };
      return origOpen.apply(this, arguments);
    };
    OrigXHR.prototype.setRequestHeader = function (k, v) {
      try { if (this.__blt) this.__blt.reqHeaders[k] = v; } catch (_) {}
      return origSetHdr.apply(this, arguments);
    };
    OrigXHR.prototype.send = function () {
      // 发送时捕获本次请求信息（复用同一 XHR 对象连续 send 时 this.__blt 会被下一次 open 覆盖）；
      // 响应在 readystatechange(4) 先快照：页面若在自己的 loadend 里立刻复用该对象再 send，也不会串数据。
      // loadend 监听必须 once + 移除 readystatechange，否则复用对象时一次响应记录多条。
      const info = this.__blt;
      if (info) {
        info.seq = nextSeq(); // 请求发起（send）时分配序号
        let snap = null;
        const snapNow = () => {
          if (snap || this.readyState !== 4) return;
          snap = { status: this.status, body: undefined, resHeaders: {} };
          try {
            if (!this.responseType || this.responseType === 'text') snap.body = clipRaw(this.responseText);
            else if (this.responseType === 'json' && this.response != null) snap.body = clipRaw(JSON.stringify(this.response));
          } catch (_) {}
          try {
            const raw = this.getAllResponseHeaders() || '';
            const o = {};
            raw.trim().split(/[\r\n]+/).forEach(line => {
              const i = line.indexOf(':');
              if (i > 0) o[line.slice(0, i).trim()] = line.slice(i + 1).trim();
            });
            snap.resHeaders = o;
          } catch (_) {}
        };
        const onLoadEnd = () => {
          snapNow();
          try { this.removeEventListener('readystatechange', snapNow); } catch (_) {}
          const e = { type: 'xhr', method: info.method, url: info.url, status: snap ? snap.status : this.status, ms: Date.now() - info.t0, t: info.t0, _seq: info.seq };
          if (snap && snap.body !== undefined) e._body = snap.body;
          try { e._reqHeaders = info.reqHeaders; } catch (_) {}
          if (snap) e._resHeaders = snap.resHeaders;
          rec(e);
        };
        this.addEventListener('readystatechange', snapNow);
        this.addEventListener('loadend', onLoadEnd, { once: true });
      }
      return origSend.apply(this, arguments);
    };
    return JSON.stringify({ installed: true, requests: [], seq: window.__blt_net_seq__ || 0 });
  }
  if (installOnly) return JSON.stringify({ installed: false, requests: [], seq: window.__blt_net_seq__ || 0 });
  const buf = window[KEY];
  const rawReqs = buf.slice(-max);
  if (clear) buf.length = 0;
  const reqs = rawReqs.map(r => {
    const out = { type: r.type, method: r.method, url: r.url, status: r.status, ms: r.ms, t: r.t };
    if (r.error) out.error = r.error;
    if (withBody && r._body != null) out.body = String(r._body).slice(0, bodyLimit);
    if (withHeaders) {
      if (r._reqHeaders) out.reqHeaders = r._reqHeaders;
      if (r._resHeaders) out.resHeaders = r._resHeaders;
    }
    return out;
  });
  return JSON.stringify({ installed: false, count: reqs.length, requests: reqs, seq: window.__blt_net_seq__ || 0 });
}

function pageConsoleHook(installOnly, clear, max) {
  const KEY = '__blt_console_buf__';
  if (!window[KEY]) {
    const buf = [];
    window[KEY] = buf;
    const cap = 500;
    const push = (level, args) => {
      try {
        const text = args.map(a => {
          if (a instanceof Error) return a.stack || a.message;
          if (typeof a === 'object') { try { return JSON.stringify(a); } catch (_) { return String(a); } }
          return String(a);
        }).join(' ');
        buf.push({ level, text: text.slice(0, 2000), t: Date.now() });
        if (buf.length > cap) buf.shift();
      } catch (_) {}
    };
    ['log', 'info', 'warn', 'error', 'debug'].forEach(level => {
      const orig = console[level];
      console[level] = function (...a) { push(level, a); return orig.apply(this, a); };
    });
    window.addEventListener('error', e => push('error', [e.message + ' @ ' + (e.filename || '') + ':' + e.lineno]));
    window.addEventListener('unhandledrejection', e => push('error', ['UnhandledRejection: ' + (e.reason && e.reason.stack || e.reason)]));
    return JSON.stringify({ installed: true, logs: [] });
  }
  if (installOnly) return JSON.stringify({ installed: false, logs: [] });
  const buf = window[KEY];
  const logs = buf.slice(-max);
  if (clear) buf.length = 0;
  return JSON.stringify({ installed: false, count: logs.length, logs });
}

// 自动预装 console/network 钩子（幂等：已装则无操作）。仅对 agent 会话绑定过的 tab 调用，
// 用户自己的其它 tab 零侵入。失败静默：首次调用 get_console/get_network 时仍会走原有兜底安装。
async function ensureCaptureHooks(tabId, target) {
  try {
    const t = await chrome.tabs.get(tabId);
    if (!t || isInternalPage(t.url)) return;
    const tg = target || { tabId };
    await chrome.scripting.executeScript({ target: tg, world: 'MAIN', func: pageNetHook, args: [true, false, 0, false, false, 0] });
    await chrome.scripting.executeScript({ target: tg, world: 'MAIN', func: pageConsoleHook, args: [true, false, 0] });
  } catch (e) {}
}

function send(id, payload) {
  // 取出并清理本次实际操作的 tab(即便 socket 断开也必须清理，防 Map 泄漏)
  const rt = id != null ? resolvedTabByMsgId.get(id) : null;
  if (id != null && rt) resolvedTabByMsgId.delete(id);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ id, ...payload, __resolvedTab: rt || null }));
  }
}

// 统一将脚本返回的 'Error: xxx' 字符串转为 { error: 'xxx' }，使 MCP 层正确标记 isError:true，
// 同时保持返回给 Agent 的文本仍为 "Error: xxx"（与改造前零差异、防负升级）。
function sendResult(id, val) {
  if (typeof val === 'string' && val.startsWith('Error: ')) {
    send(id, { error: val.slice(7) });
  } else {
    send(id, { result: val });
  }
}

// 浏览器带登录态下载 URL/dataUrl 并等待落盘，返回 { path, downloadId }
async function downloadUrlToDisk(url, filename, timeoutMs) {
  const opts = { url, conflictAction: 'uniquify', saveAs: false };
  if (filename) opts.filename = filename; // 仅文件名，落浏览器默认下载目录
  const downloadId = await chrome.downloads.download(opts);
  const waitMs = timeoutMs || 60000;
  const path = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      err ? reject(err) : resolve(fn);
    };
    const timer = setTimeout(() => finish(null, new Error('下载超时未完成')), waitMs);
    const settleByItem = (it) => {
      if (!it) return false;
      if (it.state === 'complete') { finish(it.filename); return true; }
      if (it.state === 'interrupted') {
        finish(null, new Error('下载被中断: ' + (it.error || '未知'))); return true;
      }
      return false;
    };
    const onChanged = async (delta) => {
      if (delta.id !== downloadId || settled) return;
      if (!(delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted'))) return;
      try {
        const [it] = await chrome.downloads.search({ id: downloadId });
        if (settled) return;
        if (!settleByItem(it)) finish(null, new Error('下载完成但查不到文件记录'));
      } catch (e) { finish(null, e); }
    };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id: downloadId })
      .then(([it]) => { if (!settled) settleByItem(it); })
      .catch(() => {});
  });
  return { path, downloadId };
}

// ─── 浏览器身份:多浏览器(Chrome/Edge/多 profile)同时连 daemon 时,靠它区分与定向 ───
// browserId 按 profile 持久化(storage.local 天然 per-profile);别名 browserAlias 可在 popup 改
function detectBrand() {
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const hit = brands.map(b => b.brand).find(b => /Edge|Chrome|Brave|Opera|Vivaldi|Arc/i.test(b) && !/Chromium/i.test(b));
  if (hit) return hit.replace(/^Microsoft\s+/, '').replace(/^Google\s+/, '');
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  return 'Chrome';
}
async function getBrowserIdentity() {
  const { browserId, browserAlias } = await chrome.storage.local.get(['browserId', 'browserAlias']);
  let id = browserId;
  if (!id) {
    id = Math.random().toString(36).slice(2, 8);
    await chrome.storage.local.set({ browserId: id });
  }
  const brand = detectBrand();
  // manifest 取的是【加载时快照】:改了磁盘文件但没点重载,这里仍是旧值,正好用来识别"忘了重载"
  const mf = chrome.runtime.getManifest();
  return {
    browserId: id, brand, name: (browserAlias && String(browserAlias).trim()) || `${brand}-${id}`,
    extVersion: mf.version || '0.0.0',
    extVersionName: mf.version_name || mf.version || '',
    codeLoadedAt: await CODE_LOADED_AT,
  };
}
async function sendHello() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    const ident = await getBrowserIdentity();
    let focused = false;
    try { focused = !!(await chrome.windows.getLastFocused()).focused; } catch {}
    socket.send(JSON.stringify({ type: 'hello', ...ident, focused }));
  } catch (e) { console.warn('hello failed', e); }
}
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'focus', focused: windowId !== chrome.windows.WINDOW_ID_NONE }));
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.browserAlias) sendHello();
});

function connect() {
  if (socket && socket.readyState !== WebSocket.CLOSED) return;

  socket = new WebSocket('ws://127.0.0.1:48765');

  socket.onopen = () => {
    console.log('MCP Bridge connected!');
    clearTimeout(reconnectTimer);
    sendHello();
  };

  socket.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (e) { return; }

    try {
      switch (msg.action) {
        case 'reload': {
          send(msg.id, { status: 'reloading' });
          setTimeout(() => chrome.runtime.reload(), 300);
          return;
        }

        case 'list_tabs': {
          let tabs = await chrome.tabs.query({});
          // 可选过滤（默认行为不变）：url_match 子串匹配 url 或 title；brief=true 只回 tabId/title/url 精简三字段
          if (msg.url_match != null && String(msg.url_match) !== '') {
            const q = String(msg.url_match).toLowerCase();
            tabs = tabs.filter(t => ((t.url || '') + '\n' + (t.title || '')).toLowerCase().includes(q));
          }
          // 不回 favIconUrl:不少站点是内联 data: 图标(单个数 KB base64),几十个 tab 就把 agent 上下文撑爆,而 agent 用不上它
          const brief = msg.brief === true;
          const list = tabs.map(t => brief
            ? { tabId: t.id, title: t.title, url: t.url }
            : { tabId: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId });
          send(msg.id, { result: JSON.stringify(list) });
          return;
        }

        case 'get_current_tab': {
          const tab = await resolveTab(msg);
          send(msg.id, { result: JSON.stringify({
            tabId: tab.id, title: tab.title, url: tab.url,
            active: tab.active, windowId: tab.windowId, favIconUrl: tab.favIconUrl
          }) });
          return;
        }

        case 'activate_tab': {
          const tab = await resolveTab(msg);
          await chrome.tabs.update(tab.id, { active: true });
          try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (e) {}
          send(msg.id, { result: `Activated tab ${tab.id}: ${tab.title}` });
          return;
        }

        case 'snapshot': {
          const tab = await resolveTab(msg);
          if (isInternalPage(tab.url)) {
            return send(msg.id, { error: 'Cannot snapshot internal browser pages' });
          }
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: () => document.documentElement.outerHTML
          });
          if (results && results[0]) send(msg.id, { html: results[0].result });
          else send(msg.id, { error: 'Failed to extract HTML' });
          return;
        }

        case 'evaluate': {
          const tab = await resolveTab(msg);
          // 优先走 chrome.debugger（DevTools 协议 Runtime.evaluate）：在页面上下文执行动态字符串，
          // 但不受页面 CSP 的 script-src 约束，可正常跑严格 CSP（禁 eval）站点的代码。
          try {
            // 指定 frame 时直接走注入路径:Runtime.evaluate 只打顶层 frame 的默认上下文
            if (msg.frame != null && String(msg.frame).trim() !== '') throw new Error('frame-targeted');
            const result = await evaluateViaDebugger(tab.id, msg.code);
            const s = String(result);
            if (s.startsWith('Error: ')) send(msg.id, { error: s.slice(7) });
            else send(msg.id, { result: s });
            return;
          } catch (dbgErr) {
            // 代码已投递到页面但结果未知（回传序列化失败等）→ 直接报错并提示核对副作用，禁止改走注入路径重跑
            if (dbgErr && dbgErr.bltDelivered) {
              send(msg.id, { error: `evaluate 已投递到页面但未拿到结果（${dbgErr.message}）；代码可能已经执行，请先核对副作用，勿直接重跑` });
              return;
            }
            // debugger 不可用（如已被 DevTools 占用、权限被拒）时，降级到扩展注入器 new Function。
            // 该路径受页面 CSP 约束，仅适用于未禁 eval 的普通页面。
            const results = await chrome.scripting.executeScript({
              target: await frameTarget(tab, msg),
              world: 'MAIN', // 必须注入 MAIN world：页面的 Ext/框架/自定义全局变量都挂在 MAIN 的 window 上，ISOLATED world 是隔离副本读不到，会返回 undefined。
              func: async (codeStr, undefHint) => {
                // 与 debugger 路径一致：先用 new Function 只解析定模式（构造期即解析，不执行），再调用。
                // 构造与调用分开：运行期抛出的 SyntaxError 不会误触发语句块重跑（避免副作用二次执行）。
                // 表达式模式：`return (async()=>(表达式))()`，拿到完成值 + 支持 await 表达式；
                // 解析失败（多语句/声明/顶层 return）→ 语句块模式（末表达式无 return 则得 undefined，属降级路径可接受的最坏退化）。
                // undefined 结果回传提示串（与 debugger 路径一致），null 保持原样。
                const ser = (v) => (v === undefined ? undefHint : (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)));
                try {
                  let fn;
                  try {
                    fn = new Function('return ' + '(async()=>(' + codeStr.replace(/[\s;]+$/, '') + '))()');
                  } catch (e) {
                    if (!e || e.name !== 'SyntaxError') throw e;
                    fn = new Function('return (async()=>{' + codeStr + '})()');
                  }
                  return ser(await fn());
                } catch (e) { return 'Error: ' + e.message; }
              },
              args: [msg.code, EVAL_UNDEF_HINT]
            });
            const s = String(results[0] ? results[0].result : 'undefined');
            if (s.startsWith('Error: ')) send(msg.id, { error: s.slice(7) });
            else send(msg.id, { result: s });
            return;
          }
        }

        case 'click': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (selector) => {
              try {
                const el = document.querySelector(selector);
                if (!el) return `Error: Element ${selector} not found`;
                // disabled 判定：禁用元素直接明确报错，不再派发事件假装成功（把静默失败变成显式错误）。
                if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') return 'Error: element is disabled';
                // 就绪：滚入视口中央，确保元素可见且中心点坐标准确（对已在视口的元素是 no-op）。
                try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {}
                // 派发完整鼠标序列，兼容仅监听 mousedown/mouseup 的元素（如 CodeMirror 工具条、ExtJS 按钮）。
                // executeScript 为扩展特权注入，不受页面 CSP 限制，可安全构造并派发事件。
                const r = el.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                const cy = r.top + r.height / 2;
                // 遮挡提示（只提示不失败）：合成事件直接派发到元素对象，被 Modal/遮罩盖住也会「成功」但页面可能无反应。
                // 与 outline 的 notOccluded 同口径：中心点 elementFromPoint 命中自身或自身后代才算未被遮挡；视口外跳过检查。
                let occludedBy = null;
                try {
                  if (cx >= 0 && cy >= 0 && cx <= innerWidth && cy <= innerHeight) {
                    const hit = document.elementFromPoint(cx, cy);
                    if (hit && hit !== el && !el.contains(hit)) {
                      const cls = typeof hit.className === 'string' && hit.className.trim() ? '.' + hit.className.trim().split(/\s+/).join('.') : '';
                      occludedBy = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + cls;
                    }
                  }
                } catch (_) {}
                const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
                const fire = (Ctor, type, init) => el.dispatchEvent(new Ctor(type, init));
                try { fire(PointerEvent, 'pointerdown', { ...base, pointerId: 1, isPrimary: true }); } catch (_) {}
                fire(MouseEvent, 'mousedown', base);
                try { el.focus(); } catch (_) {}
                try { fire(PointerEvent, 'pointerup', { ...base, buttons: 0, pointerId: 1, isPrimary: true }); } catch (_) {}
                fire(MouseEvent, 'mouseup', { ...base, buttons: 0 });
                fire(MouseEvent, 'click', { ...base, buttons: 0 });
                return occludedBy
                  ? `success (occluded by ${occludedBy} — the click may not reach the element; the element is covered at its center)`
                  : 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'fill': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (sel, val) => {
              try {
                const el = document.querySelector(sel);
                if (!el) return `Error: Element ${sel} not found`;
                if (el.isContentEditable) {
                  el.focus();
                  const s = window.getSelection();
                  s.selectAllChildren(el);
                  document.execCommand('insertText', false, val);
                  return 'success';
                }
                // 原生原型 setter 穿透：React 16+/Vue 劫持了 el.value 的 setter，直接赋值会被框架回滚导致受控表单丢值。
                // 用原生原型上的 setter 绕过框架劫持写入真实值，再派发冒泡的 input/change 让框架同步状态。
                // 对普通(非受控)输入框，行为与直接赋值完全一致。
                const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                if (desc && desc.set) desc.set.call(el, val);
                else el.value = val;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector, msg.value]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'navigate': {
          const tab = await resolveTab(msg);
          const act = msg.nav_action || (msg.url ? 'goto' : 'reload');
          const wantWait = msg.wait !== false;
          const timeoutMs = Number(msg.timeout) || 30000;
          if (!['goto', 'back', 'forward', 'reload'].includes(act)) throw new Error(`Unknown navigate action "${act}" (goto|back|forward|reload)`);
          if (act === 'goto' && !msg.url) throw new Error('url is required for action "goto"');
          // 先挂监听再触发导航,否则快页面的 loading→complete 可能在挂监听前就走完
          const w = wantWait ? waitTabLoad(tab.id, timeoutMs) : null;
          try {
            if (act === 'goto') await chrome.tabs.update(tab.id, { url: msg.url });
            else if (act === 'back') await chrome.tabs.goBack(tab.id);
            else if (act === 'forward') await chrome.tabs.goForward(tab.id);
            else await chrome.tabs.reload(tab.id, { bypassCache: !!msg.bypass_cache });
          } catch (e) {
            if (w) w.cancel();
            throw e;
          }
          const head = act === 'goto' ? `Navigated to ${msg.url}` : `Done: ${act}`;
          if (!w) { send(msg.id, { result: head + ' (not waiting for load)' }); return; }
          const st = await w;
          // 加载完成即自动预装 console/network 钩子：后续 get_console/get_network 首调即可读到日志/请求，不必再「调两次」
          if (st.state === 'complete') await ensureCaptureHooks(tab.id);
          let info = '';
          try { const t = await chrome.tabs.get(tab.id); info = ` | url: ${t.url} | title: ${t.title || ''}`; } catch (e) {}
          send(msg.id, { result: `${head}\nload: ${st.state} (${st.ms}ms)${info}` + (st.state === 'timeout' ? '\n(page still loading — content may be partial; use wait_for on a key element)' : '') });
          return;
        }

        case 'new_tab': {
          // 在本会话当前绑定 tab 所在窗口开新 tab 并改绑过去;记下原绑定,close_tab 时还原
          const sid = msg.__session;
          let prev = await getBinding(sid);
          let windowId;
          if (prev != null) { try { windowId = (await chrome.tabs.get(prev)).windowId; } catch (e) { prev = null; } }
          if (windowId == null) { const a = await getActiveTab(); if (a) windowId = a.windowId; }
          const opts = { active: !!msg.active, url: msg.url || 'about:blank' };
          if (windowId != null) opts.windowId = windowId;
          const created = await chrome.tabs.create(opts);
          await setBinding(sid, created.id);
          await mutateKey(AGENT_TABS_KEY, (m) => { m[created.id] = { sid: sid || null, prev }; return true; });
          let st = null;
          if (msg.url && msg.wait !== false) {
            st = await waitTabLoad(created.id, Number(msg.timeout) || 30000);
            if (st && st.state === 'complete') await ensureCaptureHooks(created.id);
          }
          let t = created;
          try { t = await chrome.tabs.get(created.id); } catch (e) {}
          resolvedTabByMsgId.set(msg.id, { tabId: t.id, title: t.title || '' });
          send(msg.id, { result: JSON.stringify({ tabId: t.id, windowId: t.windowId, url: t.url || t.pendingUrl, title: t.title, active: t.active, load: st ? st.state : 'not-waited', note: 'session now bound to this tab' }) });
          return;
        }

        case 'close_tab': {
          const sid = msg.__session;
          const agentTabs = await readKey(AGENT_TABS_KEY);
          const before = await getBinding(sid);
          let tab;
          if (msg.tabId != null || msg.url_match != null) {
            tab = await resolveTab(msg); // 显式目标:用户/agent 明确点名,直接关
          } else {
            if (before == null) throw new Error('No tab bound to this session; pass tabId or url_match to close a specific tab');
            if (!agentTabs[before]) throw new Error(`Bound tab ${before} was not opened via new_tab; refusing to close a user tab implicitly — pass tabId/url_match explicitly if you really mean it`);
            if (agentTabs[before].sid !== (sid || null)) throw new Error(`Bound tab ${before} was opened by another agent session; refusing to close it implicitly — pass tabId/url_match explicitly if you really mean it`);
            tab = await chrome.tabs.get(before);
          }
          const rec = agentTabs[tab.id];
          await chrome.tabs.remove(tab.id);
          await unbindClosedTab(tab.id);
          // 绑定还原:关的是 agent 开的 tab → 回到开它之前的 tab;否则回到调用前的绑定(显式关别的 tab 不该丢掉自己的绑定)
          let restored = null;
          for (const cand of [rec && rec.sid === (sid || null) ? rec.prev : null, before]) {
            if (cand == null || cand === tab.id) continue;
            try { await chrome.tabs.get(cand); await setBinding(sid, cand); restored = cand; break; } catch (e) {}
          }
          send(msg.id, { result: `Closed tab ${tab.id} (${tab.title || tab.url || ''})` + (restored != null ? `; session re-bound to tab ${restored}` : '; session has no bound tab now (next call falls back to the active tab)') });
          return;
        }

        case 'wait_for': {
          const tab = await resolveTab(msg);
          const timeout = msg.timeout || 10000;
          const interval = msg.interval || 300;
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: async (selector, text, wantVisible, timeoutMs, intervalMs) => {
              const deadline = Date.now() + timeoutMs;
              const isVisible = (el) => {
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
              };
              while (Date.now() < deadline) {
                const el = document.querySelector(selector);
                if (el) {
                  const visOk = !wantVisible || isVisible(el);
                  const textOk = !text || (el.textContent || '').includes(text);
                  if (visOk && textOk) return 'found';
                }
                await new Promise(r => setTimeout(r, intervalMs));
              }
              return 'timeout';
            },
            args: [msg.selector, msg.text || null, msg.visible !== false, timeout, interval]
          });
          const r = results[0].result;
          if (r === 'found') send(msg.id, { result: `Element "${msg.selector}" ready` });
          else send(msg.id, { error: `Timed out (${timeout}ms) waiting for "${msg.selector}"` });
          return;
        }

        case 'wait_for_network': {
          const tab = await resolveTab(msg);
          if (!msg.url_pattern) throw new Error('url_pattern is required (URL substring of the request to wait for; not the tab-targeting url_match)');
          const timeout = Number(msg.timeout) || 10000;
          const tgt = await frameTarget(tab, msg);
          // 确保该 frame 已装网络钩子（幂等）；失败不阻断，轮询会按超时返回
          await ensureCaptureHooks(tab.id, tgt);
          const startT = Date.now();
          const results = await chrome.scripting.executeScript({
            target: tgt,
            world: 'MAIN',
            func: async (urlSub, status, timeoutMs, intervalMs, startT, sinceSeq) => {
              const deadline = Date.now() + timeoutMs;
              const since = (typeof sinceSeq === 'number' && isFinite(sinceSeq)) ? sinceSeq : null;
              while (Date.now() < deadline) {
                const buf = window.__blt_net_buf__ || [];
                for (let i = buf.length - 1; i >= 0; i--) {
                  const r = buf[i];
                  if (since != null) {
                    // 精确模式：只认动作前取得的序号之后发起的请求（_seq 单调递增），绝不把旧请求判成本次成功
                    if (!(r._seq > since)) continue;
                  } else {
                    // 兜底回看（排查用）：匹配「本次调用开始后完成」或「调用开始前 1.5s 内发起」的请求
                    const tEnd = r._end || r.t || 0, tReq = r.t || 0;
                    if (tEnd < startT && tReq < startT - 1500) continue;
                  }
                  if (!String(r.url || '').includes(urlSub)) continue;
                  if (status != null && Number(r.status) !== Number(status)) continue;
                  const out = { type: r.type, method: r.method, url: r.url, status: r.status, ms: r.ms };
                  if (r.error) out.error = r.error;
                  return JSON.stringify({ matched: true, request: out });
                }
                await new Promise(res => setTimeout(res, intervalMs));
              }
              return JSON.stringify({ matched: false });
            },
            args: [String(msg.url_pattern), msg.status != null ? Number(msg.status) : null, timeout, Number(msg.interval) || 200, startT, typeof msg.since_seq === 'number' ? msg.since_seq : null]
          });
          const raw = results && results[0] ? results[0].result : null;
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_) {}
          if (parsed && parsed.matched) send(msg.id, { result: JSON.stringify(parsed.request) });
          else if (parsed) send(msg.id, { error: `Timed out (${timeout}ms) waiting for network request matching url "${msg.url_pattern}"` + (msg.status != null ? ` with status ${msg.status}` : '') });
          else send(msg.id, { error: 'wait_for_network failed: ' + String(raw) });
          return;
        }

        case 'get_text': {
          const tab = await resolveTab(msg);
          const maxLen = (typeof msg.max_length === 'number' && msg.max_length > 0) ? msg.max_length : 8000;
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            // 用 {ok,text}/{ok:false,error} 结构化回传：页面文本本身可能以 "Error: " 开头（错误页/日志查看器），
            // 不能靠字符串前缀区分「工具出错」与「页面内容」，否则会被 sendResult 误判成工具错误
            func: (scope, maxLength) => {
              try {
                const root = scope ? document.querySelector(scope) : document.body;
                if (!root) return { ok: false, error: `Element ${scope} not found` };
                // 显式选了隐藏容器（无布局盒）：innerText 会退化为 textContent 把隐藏文案吐出来，直接明确告知
                if (scope && typeof root.getClientRects === 'function' && root.getClientRects().length === 0) {
                  return { ok: true, text: '(no visible text — element is hidden; use evaluate or snapshot for hidden content)' };
                }
                // innerText 是「可见文本」：空串是合法结果（页面全隐藏），不得回退到 textContent
                const rawText = typeof root.innerText === 'string' ? root.innerText : (root.textContent || '');
                const txt = String(rawText)
                  .replace(/[ \t]+\n/g, '\n')
                  .replace(/\n{3,}/g, '\n\n')
                  .trim();
                if (!txt) return { ok: true, text: '(no text)' };
                return { ok: true, text: txt.length > maxLength ? txt.slice(0, maxLength) + `\n…[truncated, total ${txt.length} chars]` : txt };
              } catch (e) { return { ok: false, error: e.message }; }
            },
            args: [msg.scope || null, maxLen]
          });
          const gt = results && results[0] ? results[0].result : null;
          if (gt && gt.ok) send(msg.id, { result: gt.text });
          else send(msg.id, { error: gt && gt.error ? gt.error : 'get_text failed' });
          return;
        }

        case 'outline': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (opts) => {
              const { includeHidden, maxItems, scope } = opts;
              const root = scope ? document.querySelector(scope) : document;
              if (!root) return 'Error: scope not found: ' + scope;
              const isVisible = (el) => {
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
              };
              // 遮挡过滤：元素中心点做命中测试，elementFromPoint 命中自身或自身后代才算「真正可点」，
              // 借此排除被 Modal / 遮罩盖住的底层元素。中心点落在视口外时（长页面下方）无法命中测试，
              // 保守判为不遮挡（保留），避免误杀视口外的合法元素。
              const notOccluded = (el) => {
                const r = el.getBoundingClientRect();
                const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return true;
                const hit = document.elementFromPoint(cx, cy);
                // 只认「命中自身」或「命中自身的后代」（如按钮内的 span）。
                // 不能加 hit.contains(el)：命中「盖住 el 的祖先遮罩」时该判断为真会放行被遮挡元素，与过滤目标相悖。
                return !!hit && (hit === el || el.contains(hit));
              };
              // 为元素算一个尽量稳定、可直接喂给 click/fill 的 CSS 选择器：
              // id > [name] > [aria-label] > :nth-of-type 兜底。每个候选都校验「document 内唯一」，
              // 不唯一（重复 id/同名 name、深 DOM 截断路径撞车）则顺延到更精确的候选，最终用无深度上限的完整路径兜底。
              const cssEscape = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
              const isUniqueSel = (s) => { try { return document.querySelectorAll(s).length === 1; } catch (_) { return false; } };
              const nthPath = (el, maxDepth) => {
                const parts = [];
                let cur = el;
                while (cur && cur.nodeType === 1 && (maxDepth === 0 || parts.length < maxDepth)) {
                  if (cur.id && isUniqueSel('#' + cssEscape(cur.id))) { parts.unshift('#' + cssEscape(cur.id)); break; }
                  const tag = cur.tagName.toLowerCase();
                  const parent = cur.parentElement;
                  if (!parent) { parts.unshift(tag); break; }
                  const sames = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
                  parts.unshift(sames.length > 1 ? tag + ':nth-of-type(' + (sames.indexOf(cur) + 1) + ')' : tag);
                  cur = parent;
                }
                return parts.join(' > ');
              };
              const selectorFor = (el) => {
                const cands = [];
                if (el.id) cands.push('#' + cssEscape(el.id));
                const name = el.getAttribute('name');
                if (name) cands.push(el.tagName.toLowerCase() + '[name="' + name + '"]');
                const aria = el.getAttribute('aria-label');
                if (aria) cands.push(el.tagName.toLowerCase() + '[aria-label="' + aria + '"]');
                cands.push(nthPath(el, 4));  // 短的 nth-of-type 路径（相对最近有 id 的祖先，控制长度）
                cands.push(nthPath(el, 0));  // 完整路径（不设深度上限，兜底保证唯一）
                for (const c of cands) { if (c && isUniqueSel(c)) return c; }
                return cands[cands.length - 1] || '';
              };
              const label = (el) => {
                const tag = el.tagName.toLowerCase();
                let t = '';
                if (tag === 'input' || tag === 'textarea') {
                  t = el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('name') || '';
                  if (el.value) t += (t ? ' =' : '') + '「' + el.value.slice(0, 40) + '」';
                } else if (tag === 'select') {
                  const opt = el.options[el.selectedIndex];
                  t = (el.getAttribute('aria-label') || el.getAttribute('name') || '') + (opt ? ' →' + opt.text : '');
                } else {
                  t = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
                  if (!t) t = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '';
                }
                return t;
              };
              const SEL = 'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [contenteditable=true], [onclick]';
              const seen = new Set();
              const out = [];
              for (const el of root.querySelectorAll(SEL)) {
                if (seen.has(el)) continue;
                seen.add(el);
                const vis = isVisible(el);
                if (!vis && !includeHidden) continue;
                // 遮挡过滤：默认档排除被弹层/遮罩盖住的元素；includeHidden 为逃生舱，跳过遮挡过滤。
                if (!includeHidden && vis && !notOccluded(el)) continue;
                const tag = el.tagName.toLowerCase();
                const type = el.getAttribute('type');
                const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
                const kind = tag === 'input' ? 'input:' + (type || 'text')
                  : tag === 'a' ? 'link' : tag;
                out.push({
                  i: out.length,
                  kind,
                  text: label(el),
                  selector: selectorFor(el),
                  vis,
                  disabled
                });
                if (out.length >= maxItems) break;
              }
              // compact 纯文本输出：每行 `[i] kind "text" flags @selector`。
              // 去掉 JSON 字段名冗余省 Token；selector 置于行尾 `@` 后，Agent 可直接截取喂 click/fill。
              const truncated = out.length >= maxItems;
              const lines = out.map((o) => {
                const flags = (o.vis ? '' : ' [hidden]') + (o.disabled ? ' [disabled]' : '');
                // text 压掉换行并把 " 换成 '，保证每元素恒为单行、Agent 可稳定按行尾 @ 截取 selector。
                const t = o.text ? ' "' + o.text.replace(/[\r\n]+/g, ' ').replace(/"/g, "'") + '"' : '';
                return '[' + o.i + '] ' + o.kind + t + flags + ' @' + o.selector;
              });
              const header = out.length + ' interactive element(s)' + (truncated ? ' (truncated at ' + maxItems + ')' : '');
              // iframe 里的元素不在本清单内:列出页面 iframe,提示 agent 带 frame 参数进去操作
              let tail = '';
              if (opts.listFrames) {
                const ifr = Array.from(document.querySelectorAll('iframe, frame')).filter(f => { const r = f.getBoundingClientRect(); return r.width > 1 && r.height > 1; });
                if (ifr.length) tail = '\n-- ' + ifr.length + ' iframe(s); elements inside are NOT listed above — pass frame=<selector below | src substring> to outline/click/fill inside:\n'
                  + ifr.slice(0, 20).map(f => '  @' + selectorFor(f) + ' src=' + String(f.getAttribute('src') || f.src || '(none)').slice(0, 120)).join('\n');
              }
              return header + (lines.length ? '\n' + lines.join('\n') : '') + tail;
            },
            args: [{ includeHidden: msg.include_hidden === true, maxItems: msg.max_items || 200, scope: msg.scope || null, listFrames: msg.frame == null || String(msg.frame).trim() === '' }]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'get_element': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (selector, attr) => {
              try {
                const el = document.querySelector(selector);
                if (!el) return `Error: Element ${selector} not found`;
                if (attr) {
                  if (attr === 'value') return String(el.value != null ? el.value : '');
                  if (attr === 'text') return (el.textContent || '').trim();
                  if (attr === 'html') return el.innerHTML;
                  // 属性不存在返回 JSON null（不再返回字符串 "null"，避免被误当成真实属性值）
                  const v = el.getAttribute(attr);
                  return v === null ? null : String(v);
                }
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
                return JSON.stringify({
                  tag: el.tagName.toLowerCase(),
                  text: (el.textContent || '').trim().slice(0, 200),
                  value: el.value != null ? el.value : undefined,
                  visible,
                  disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
                  rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
                });
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector, msg.attr || null]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'select_option': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (selector, value, byLabel) => {
              try {
                const el = document.querySelector(selector);
                if (!el) return `Error: Element ${selector} not found`;
                if (el.tagName.toLowerCase() !== 'select') return 'Error: not a <select> element';
                let matched = -1;
                for (let k = 0; k < el.options.length; k++) {
                  const o = el.options[k];
                  if (byLabel ? o.text.trim() === value : o.value === value) { matched = k; break; }
                }
                if (matched < 0) return `Error: option not found (${byLabel ? 'label' : 'value'}=${value})`;
                el.selectedIndex = matched;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector, msg.value, msg.by_label === true]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'press_key': {
          const tab = await resolveTab(msg);
          // 优先 CDP 真实按键：产生真实字符（'a'→录入 "a"）、触发浏览器默认行为（Tab 真实移焦）。
          // 合成 KeyboardEvent 两者都做不到，只能让页面的 keydown 监听器收到事件。
          const tgt = await frameTarget(tab, msg); // 只解析一次:带 frame 时每次解析都要注入两轮脚本
          const viaCdp = await pressKeyViaCDP(tab.id, msg.selector || null, msg.key, tgt);
          if (viaCdp.ok) { send(msg.id, { result: 'success' }); return; }
          // 元素找不到是确定性错误，不必降级重试
          if (viaCdp.reason === 'notfound') { sendResult(msg.id, `Error: Element ${msg.selector} not found`); return; }
          // 其余原因（DevTools 占用 / 未支持键名 / CDP 报错）→ 降级到合成事件，保证不比改造前差
          const results = await chrome.scripting.executeScript({
            target: tgt,
            func: (selector, key) => {
              try {
                const el = selector ? document.querySelector(selector) : document.activeElement;
                if (!el) return `Error: Element ${selector} not found`;
                // 常用键名 → keyCode 映射（够覆盖回车/Tab/Esc/方向键等高频场景）。
                const map = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32, Space: 32, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 };
                const k = key === 'Space' ? ' ' : key;
                const code = map[key] || map[k] || 0;
                // 生成合法 DOM code：命名键(Enter/Tab/箭头等)用键名本身；
                // 单个字母→KeyX，数字→DigitN，空格→Space；其余回退键名。
                let domCode;
                if (key === ' ' || key === 'Space') domCode = 'Space';
                else if (/^[a-zA-Z]$/.test(key)) domCode = 'Key' + key.toUpperCase();
                else if (/^[0-9]$/.test(key)) domCode = 'Digit' + key;
                else domCode = key;
                try { el.focus(); } catch (_) {}
                const init = { bubbles: true, cancelable: true, composed: true, key: k, code: domCode, keyCode: code, which: code };
                el.dispatchEvent(new KeyboardEvent('keydown', init));
                el.dispatchEvent(new KeyboardEvent('keypress', init));
                el.dispatchEvent(new KeyboardEvent('keyup', init));
                return 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector || null, msg.key]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'hover': {
          const tab = await resolveTab(msg);
          // 保持合成事件实现（不走 CDP，原因见上文 hover 不走 CDP 的实测结论）。
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (selector) => {
              try {
                const el = document.querySelector(selector);
                if (!el) return `Error: Element ${selector} not found`;
                const r = el.getBoundingClientRect();
                const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
                try { el.dispatchEvent(new PointerEvent('pointerover', { ...base, pointerId: 1 })); } catch (_) {}
                el.dispatchEvent(new MouseEvent('mouseover', base));
                el.dispatchEvent(new MouseEvent('mouseenter', base));
                el.dispatchEvent(new MouseEvent('mousemove', base));
                return 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'scroll_to': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (selector) => {
              try {
                const el = document.querySelector(selector);
                if (!el) return `Error: Element ${selector} not found`;
                el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
                return 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'inspect_element': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (selector, px, py) => {
              try {
                const el = selector ? document.querySelector(selector)
                  : (px != null && py != null) ? document.elementFromPoint(px, py) : null;
                if (!el) return 'Error: element not found (selector or x/y)';
                const cssEscape = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
                // 多候选 selector，按稳定性从高到低
                const cands = [];
                if (el.id && document.querySelectorAll('#' + cssEscape(el.id)).length === 1) cands.push('#' + cssEscape(el.id));
                const nm = el.getAttribute('name'); if (nm) cands.push(el.tagName.toLowerCase() + '[name="' + nm + '"]');
                for (const a of el.getAttributeNames()) {
                  if (a.startsWith('data-') && el.getAttribute(a)) {
                    const s = el.tagName.toLowerCase() + '[' + a + '="' + el.getAttribute(a) + '"]';
                    if (document.querySelectorAll(s).length === 1) { cands.push(s); break; }
                  }
                }
                const cls = (el.className && typeof el.className === 'string') ? el.className.trim().split(/\s+/).filter(Boolean) : [];
                if (cls.length) { const s = el.tagName.toLowerCase() + '.' + cls.map(cssEscape).join('.'); if (document.querySelectorAll(s).length === 1) cands.push(s); }
                // nth-of-type 路径兜底
                const path = []; let cur = el;
                while (cur && cur.nodeType === 1 && path.length < 5) {
                  if (cur.id) { path.unshift('#' + cssEscape(cur.id)); break; }
                  const tag = cur.tagName.toLowerCase(); const p = cur.parentElement;
                  if (!p) { path.unshift(tag); break; }
                  const same = Array.from(p.children).filter(c => c.tagName === cur.tagName);
                  path.unshift(same.length > 1 ? tag + ':nth-of-type(' + (same.indexOf(cur) + 1) + ')' : tag);
                  cur = p;
                }
                cands.push(path.join(' > '));
                // 关键属性
                const attrs = {};
                for (const a of el.getAttributeNames()) {
                  if (['id', 'class', 'name', 'type', 'role', 'href', 'src', 'placeholder', 'title'].includes(a) || a.startsWith('data-') || a.startsWith('aria-')) {
                    attrs[a] = (el.getAttribute(a) || '').slice(0, 120);
                  }
                }
                // 祖先链（简写）
                const brief = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '');
                const ancestors = []; let a = el.parentElement;
                while (a && ancestors.length < 6) { ancestors.unshift(brief(a)); a = a.parentElement; }
                // 直接子元素概览
                const childCount = {}; for (const c of el.children) { const t = c.tagName.toLowerCase(); childCount[t] = (childCount[t] || 0) + 1; }
                const r = el.getBoundingClientRect(); const csv = getComputedStyle(el);
                return JSON.stringify({
                  tag: el.tagName.toLowerCase(),
                  selectors: cands,
                  attrs,
                  text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 150),
                  value: el.value != null ? el.value : undefined,
                  visible: r.width > 0 && r.height > 0 && csv.visibility !== 'hidden' && csv.display !== 'none',
                  rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
                  ancestors,
                  children: childCount
                });
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.selector || null, msg.x != null ? msg.x : null, msg.y != null ? msg.y : null]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'pick_element': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: (cancel) => {
              const OKEY = '__blt_pick_overlay__', RKEY = '__blt_pick_result__', SKEY = '__blt_pick_state__';
              const teardown = () => {
                if (window[OKEY]) { try { window[OKEY].box.remove(); window[OKEY].tip.remove(); } catch (_) {} }
                if (window[OKEY] && window[OKEY].handlers) { const h = window[OKEY].handlers; document.removeEventListener('mousemove', h.mm, true); document.removeEventListener('click', h.ck, true); document.removeEventListener('keydown', h.kd, true); }
                window[OKEY] = null; window[SKEY] = 'idle';
              };
              if (cancel) { teardown(); return JSON.stringify({ picking: false, cancelled: true }); }
              // 已有结果：吐出并清理
              if (window[RKEY]) { const res = window[RKEY]; window[RKEY] = null; window[SKEY] = 'idle'; return JSON.stringify({ picked: true, element: res }); }
              // 正在拾取中：还没点
              if (window[SKEY] === 'picking') return JSON.stringify({ picked: false, picking: true, hint: '请在浏览器中点击目标元素（Esc 取消）' });
              // 首次：装遮罩 + 监听
              const box = document.createElement('div');
              box.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,.12);border-radius:2px;transition:all .03s;';
              const tip = document.createElement('div');
              tip.style.cssText = 'position:fixed;z-index:2147483647;top:0;left:0;right:0;background:#2563eb;color:#fff;font:13px/28px -apple-system,sans-serif;text-align:center;height:28px;pointer-events:none;';
              tip.textContent = '点选取证：移动鼠标高亮元素，点击选定，Esc 取消';
              document.documentElement.appendChild(box); document.documentElement.appendChild(tip);
              const cssEscape = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s);
              const extract = (el) => {
                const cands = [];
                if (el.id && document.querySelectorAll('#' + cssEscape(el.id)).length === 1) cands.push('#' + cssEscape(el.id));
                const nm = el.getAttribute('name'); if (nm) cands.push(el.tagName.toLowerCase() + '[name="' + nm + '"]');
                const cls = (el.className && typeof el.className === 'string') ? el.className.trim().split(/\s+/).filter(Boolean) : [];
                if (cls.length) { const s = el.tagName.toLowerCase() + '.' + cls.map(cssEscape).join('.'); if (document.querySelectorAll(s).length === 1) cands.push(s); }
                const path = []; let cur = el;
                while (cur && cur.nodeType === 1 && path.length < 5) { if (cur.id) { path.unshift('#' + cssEscape(cur.id)); break; } const tag = cur.tagName.toLowerCase(); const p = cur.parentElement; if (!p) { path.unshift(tag); break; } const same = Array.from(p.children).filter(c => c.tagName === cur.tagName); path.unshift(same.length > 1 ? tag + ':nth-of-type(' + (same.indexOf(cur) + 1) + ')' : tag); cur = p; }
                cands.push(path.join(' > '));
                const attrs = {}; for (const a of el.getAttributeNames()) { if (['id', 'class', 'name', 'type', 'role', 'href'].includes(a) || a.startsWith('data-')) attrs[a] = (el.getAttribute(a) || '').slice(0, 120); }
                return { tag: el.tagName.toLowerCase(), selectors: cands, attrs, text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 150) };
              };
              const mm = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY); if (!el || el === box || el === tip) return; const r = el.getBoundingClientRect(); box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px'; window[OKEY]._hover = el; };
              const ck = (e) => { e.preventDefault(); e.stopPropagation(); const el = window[OKEY] && window[OKEY]._hover; if (el) window[RKEY] = extract(el); teardown(); };
              const kd = (e) => { if (e.key === 'Escape') { teardown(); } };
              document.addEventListener('mousemove', mm, true); document.addEventListener('click', ck, true); document.addEventListener('keydown', kd, true);
              window[OKEY] = { box, tip, handlers: { mm, ck, kd }, _hover: null };
              window[SKEY] = 'picking';
              return JSON.stringify({ picked: false, picking: true, hint: '已进入点选模式，请在浏览器中点击目标元素（Esc 取消），然后再次调用本工具读取结果' });
            },
            args: [msg.cancel === true]
          });
          send(msg.id, { result: results[0].result });
          return;
        }

        case 'dom_tree': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (opts) => {
              try {
                const { scope, maxDepth, maxNodes, includeText } = opts;
                const root = scope ? document.querySelector(scope) : document.body;
                if (!root) return 'Error: scope not found: ' + scope;
                const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'TEMPLATE']);
                const lines = []; let count = 0; let truncated = false;
                const brief = (el) => {
                  const tag = el.tagName.toLowerCase();
                  const id = el.id ? '#' + el.id : '';
                  const cls = (el.className && typeof el.className === 'string') ? '.' + el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
                  const data = el.getAttributeNames().filter(a => a.startsWith('data-')).slice(0, 2).map(a => '[' + a + '=' + (el.getAttribute(a) || '').slice(0, 20) + ']').join('');
                  return tag + id + cls + data;
                };
                const walk = (el, depth) => {
                  if (count >= maxNodes) { truncated = true; return; }
                  if (SKIP.has(el.tagName)) return;
                  count++;
                  let line = '  '.repeat(depth) + brief(el);
                  if (includeText) {
                    const own = Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ').trim();
                    if (own) line += '  "' + own.replace(/\s+/g, ' ').slice(0, 40) + '"';
                  }
                  const kids = Array.from(el.children).filter(c => !SKIP.has(c.tagName));
                  if (kids.length) line += '  {' + kids.length + '}';
                  lines.push(line);
                  if (depth >= maxDepth) { if (kids.length) lines.push('  '.repeat(depth + 1) + '…(' + kids.length + ' more, max depth)'); return; }
                  // 折叠超长同 tag 兄弟：连续 >8 个同 tag 只展开前 3 + 计数
                  let i = 0;
                  while (i < kids.length) {
                    const tag = kids[i].tagName; let j = i;
                    while (j < kids.length && kids[j].tagName === tag) j++;
                    const run = j - i;
                    if (run > 8) {
                      for (let k = i; k < i + 3; k++) walk(kids[k], depth + 1);
                      lines.push('  '.repeat(depth + 1) + tag.toLowerCase() + ' ×' + run + ' (省略 ' + (run - 3) + ' 个同类)');
                    } else {
                      for (let k = i; k < j; k++) walk(kids[k], depth + 1);
                    }
                    i = j;
                  }
                };
                walk(root, 0);
                return JSON.stringify({ nodes: count, truncated, tree: lines.join('\n') });
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [{ scope: msg.scope || null, maxDepth: msg.max_depth || 8, maxNodes: msg.max_nodes || 300, includeText: msg.include_text === true }]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'detect_env': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            world: 'MAIN', // 框架挂在页面 window 上，必须 MAIN world 才探得到
            func: () => {
              try {
                const fw = [];
                const push = (name, ver) => fw.push(ver ? name + ' ' + ver : name);
                if (window.React || window.__REACT_DEVTOOLS_GLOBAL_HOOK__ || document.querySelector('[data-reactroot],#root [class]')) {
                  let v = window.React && window.React.version; push('React', v || '(detected)');
                }
                if (window.__VUE__ || window.Vue || document.querySelector('[data-v-app],#app.__vue_app__')) { push('Vue', window.Vue && window.Vue.version || '(detected)'); }
                if (window.jQuery) push('jQuery', window.jQuery.fn && window.jQuery.fn.jquery);
                if (window.Ext) push('ExtJS', window.Ext.version || (window.Ext.getVersion && String(window.Ext.getVersion())));
                if (window.ng || window.getAllAngularRootElements || document.querySelector('[ng-version]')) { const a = document.querySelector('[ng-version]'); push('Angular', a ? a.getAttribute('ng-version') : '(detected)'); }
                if (window.Backbone) push('Backbone', window.Backbone.VERSION);
                if (window.Zepto) push('Zepto');
                if (window.d3) push('d3', window.d3.version);
                if (window.echarts) push('ECharts', window.echarts.version);
                // 自定义全局变量（排除标准内建）
                // 用一个干净的 about:blank iframe 的 window 作基线：页面 window 上多出来的键
                // 才是站点自定义全局，天然滤掉所有 JS 语言内建(Object/Array/Promise…)和 DOM 内建。
                let baseKeys;
                try {
                  const fr = document.createElement('iframe');
                  fr.style.display = 'none'; document.documentElement.appendChild(fr);
                  if (!fr.contentWindow) throw new Error('no contentWindow');
                  baseKeys = new Set(Object.getOwnPropertyNames(fr.contentWindow));
                  fr.remove();
                } catch (_) {
                  // iframe 基线拿不到(CSP frame-src 拦截 / documentElement 未就绪)时，
                  // 退回当前 window 自身的键作基线：宁可漏报自定义全局，也不把全部内建当自定义泄漏。
                  baseKeys = new Set(Object.getOwnPropertyNames(window));
                }
                const globals = [];
                for (const k of Object.getOwnPropertyNames(window)) {
                  if (baseKeys.has(k) || k.startsWith('on') || k.startsWith('webkit') || k.startsWith('__')) continue;
                  let t; try { t = typeof window[k]; } catch (_) { continue; }
                  if (t === 'undefined') continue;
                  globals.push(k + ':' + t);
                  if (globals.length >= 60) break;
                }
                const scripts = Array.from(document.scripts);
                const srcHosts = {}; scripts.forEach(s => { if (s.src) { try { srcHosts[new URL(s.src).host] = (srcHosts[new URL(s.src).host] || 0) + 1; } catch (_) {} } });
                return JSON.stringify({
                  frameworks: fw,
                  charset: document.characterSet,
                  doctype: document.doctype ? document.doctype.name : null,
                  scriptCount: scripts.length,
                  scriptHosts: srcHosts,
                  customGlobals: globals
                });
              } catch (e) { return 'Error: ' + e.message; }
            }
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'get_network': {
          const tab = await resolveTab(msg);
          // 注入式捕获：劫持 fetch + XHR，记录 method/url/status/耗时，并底层缓存非二进制 body 与 headers。
          // 钩子已由 navigate/new_tab/onUpdated 自动预装时直接读缓存；未装则本次调用兜底安装并返回 installed:true。
          // 实现见顶层 pageNetHook（与自动预装共用同一份代码，避免两处漂移）。
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            world: 'MAIN',
            func: pageNetHook,
            args: [false, msg.clear === true, msg.max_items || 50, msg.with_body === true, msg.with_headers === true, (typeof msg.max_body === 'number' ? msg.max_body : 0)]
          });
          send(msg.id, { result: results[0].result });
          return;
        }

        case 'js_grep': {
          const tab = await resolveTab(msg);
          const pattern = msg.pattern != null ? String(msg.pattern) : '';
          const wantDownload = msg.download === true;
          if (!pattern && !(wantDownload && msg.sources)) {
            send(msg.id, { error: '缺少 pattern 参数（仅当 download=true 且指定 sources 时可省略 pattern）' });
            return;
          }
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'MAIN',
            func: async (opts) => {
              const { pattern, isRegex, ctxLen, maxHits, sourcesFilter, wantDownload } = opts;
              let re = null;
              if (pattern && isRegex) {
                try { re = new RegExp(pattern, 'g'); }
                catch (e) { return { error: '无效正则表达式: ' + e.message }; }
              }
              // 收集外部脚本 URL（script 标签 + performance resource）与内联脚本
              const extUrls = [];
              const seen = new Set();
              const addUrl = (u) => {
                if (!u || seen.has(u)) return;
                if (sourcesFilter && !u.includes(sourcesFilter)) return;
                seen.add(u);
                extUrls.push(u);
              };
              Array.from(document.scripts).forEach(s => { if (s.src) addUrl(s.src); });
              try {
                performance.getEntriesByType('resource').forEach(r => {
                  if (r && r.name && (r.initiatorType === 'script' || /\.m?js(\?|$|#)/i.test(r.name))) addUrl(r.name);
                });
              } catch (_) {}

              const inlines = [];
              Array.from(document.scripts).forEach((s, idx) => {
                if (!s.src && s.textContent && s.textContent.trim()) {
                  const label = `<inline#${idx}>`;
                  if (!sourcesFilter || label.includes(sourcesFilter)) {
                    inlines.push({ source: label, text: s.textContent, inline: true });
                  }
                }
              });

              // 若不传 pattern、仅按 sources 下载外部脚本，直接返回待下载清单
              if (!pattern && wantDownload) {
                return {
                  scannedScripts: extUrls.length + inlines.length,
                  matchedScripts: extUrls.length + inlines.length,
                  totalHits: 0,
                  truncated: false,
                  hits: [],
                  toDownload: [
                    ...extUrls.map(u => ({ source: u, url: u })),
                    ...inlines.map((it, i) => ({
                      source: it.source,
                      url: 'data:text/javascript;charset=utf-8,' + encodeURIComponent(it.text),
                      defaultName: `inline-${i}.js`
                    }))
                  ]
                };
              }

              const hits = [];
              const matchedMap = new Map(); // source -> { source, url, defaultName }
              const skipped = [];
              let scanned = 0;
              let truncated = false;
              const deadline = Date.now() + 45000;

              // 计算字符偏移对应的 1-based 行号与列号
              const buildLineStarts = (text) => {
                const starts = [0];
                for (let i = 0; i < text.length; i++) {
                  if (text.charCodeAt(i) === 10) starts.push(i + 1);
                }
                return starts;
              };
              const locate = (starts, idx) => {
                let lo = 0, hi = starts.length - 1;
                while (lo <= hi) {
                  const mid = (lo + hi) >>> 1;
                  if (starts[mid] <= idx) lo = mid + 1;
                  else hi = mid - 1;
                }
                return { line: hi + 1, column: idx - starts[hi] + 1 };
              };

              const searchInText = (source, text, dlInfo) => {
                if (!text) return;
                scanned++;
                let starts = null;
                const recordHit = (idx, matchStr) => {
                  if (!matchedMap.has(source) && dlInfo) matchedMap.set(source, dlInfo);
                  if (hits.length >= maxHits) { truncated = true; return false; }
                  if (!starts) starts = buildLineStarts(text);
                  const pos = locate(starts, idx);
                  const s = Math.max(0, idx - ctxLen);
                  const e = Math.min(text.length, idx + matchStr.length + ctxLen);
                  hits.push({
                    source,
                    line: pos.line,
                    column: pos.column,
                    match: matchStr.slice(0, 120),
                    snippet: text.slice(s, e)
                  });
                  return hits.length < maxHits || wantDownload;
                };

                if (re) {
                  re.lastIndex = 0;
                  let m;
                  while ((m = re.exec(text)) !== null) {
                    const keepGoing = recordHit(m.index, m[0]);
                    if (m[0].length === 0) re.lastIndex++;
                    if (!keepGoing) break;
                  }
                } else {
                  let pos = 0;
                  while (pos <= text.length) {
                    const idx = text.indexOf(pattern, pos);
                    if (idx === -1) break;
                    const keepGoing = recordHit(idx, pattern);
                    pos = idx + Math.max(1, pattern.length);
                    if (!keepGoing) break;
                  }
                }
              };

              for (let i = 0; i < inlines.length; i++) {
                const it = inlines[i];
                searchInText(it.source, it.text, {
                  source: it.source,
                  url: 'data:text/javascript;charset=utf-8,' + encodeURIComponent(it.text),
                  defaultName: `inline-${i}.js`
                });
                if (truncated && !wantDownload) break;
              }

              for (const u of extUrls) {
                if ((truncated && !wantDownload) || Date.now() > deadline) break;
                try {
                  const ac = new AbortController();
                  const t = setTimeout(() => ac.abort(), 6000);
                  const res = await fetch(u, { credentials: 'include', cache: 'force-cache', signal: ac.signal });
                  clearTimeout(t);
                  if (!res.ok) { skipped.push({ source: u, reason: 'HTTP ' + res.status }); continue; }
                  const text = await res.text();
                  searchInText(u, text, { source: u, url: u });
                } catch (e) {
                  skipped.push({ source: u, reason: e && e.name === 'AbortError' ? 'timeout' : String(e && e.message || e) });
                }
              }

              return {
                scannedScripts: scanned,
                matchedScripts: matchedMap.size,
                totalHits: hits.length,
                truncated,
                hits,
                skipped: skipped.length ? skipped : undefined,
                toDownload: wantDownload ? Array.from(matchedMap.values()) : undefined
              };
            },
            args: [{
              pattern,
              isRegex: msg.regex === true,
              ctxLen: typeof msg.context === 'number' && msg.context >= 0 ? msg.context : 80,
              maxHits: typeof msg.max_hits === 'number' && msg.max_hits > 0 ? msg.max_hits : 30,
              sourcesFilter: msg.sources ? String(msg.sources) : null,
              wantDownload
            }]
          });

          const r = results && results[0] ? results[0].result : null;
          if (!r || r.error) {
            send(msg.id, { error: (r && r.error) || 'js_grep 执行失败' });
            return;
          }
          if (wantDownload && Array.isArray(r.toDownload)) {
            const downloaded = [];
            for (let i = 0; i < r.toDownload.length; i++) {
              const item = r.toDownload[i];
              let fname = msg.filename || item.defaultName || undefined;
              if (msg.filename && r.toDownload.length > 1) {
                const dot = msg.filename.lastIndexOf('.');
                fname = dot > 0 ? `${msg.filename.slice(0, dot)}_${i + 1}${msg.filename.slice(dot)}` : `${msg.filename}_${i + 1}`;
              }
              try {
                const dl = await downloadUrlToDisk(item.url, fname, 60000);
                downloaded.push({ source: item.source, path: dl.path, downloadId: dl.downloadId });
              } catch (dlErr) {
                downloaded.push({ source: item.source, error: dlErr.message || String(dlErr) });
              }
            }
            delete r.toDownload;
            r.downloaded = downloaded;
          }
          send(msg.id, { result: JSON.stringify(r) });
          return;
        }

        case 'get_console': {
          const tab = await resolveTab(msg);
          // 注入式捕获：钩子已由 navigate/new_tab/onUpdated 自动预装时直接读缓存；未装则本次调用兜底安装并返回 installed:true。
          // 数据存在页面全局环形数组里，SW 休眠也不丢。clear=true 读完清空。实现见顶层 pageConsoleHook。
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            world: 'MAIN',
            func: pageConsoleHook,
            args: [false, msg.clear === true, msg.max_items || 100]
          });
          send(msg.id, { result: results[0].result });
          return;
        }

        case 'get_storage': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (type, key) => {
              try {
                const store = type === 'session' ? sessionStorage : localStorage;
                if (key) return JSON.stringify({ [key]: store.getItem(key) });
                const out = {};
                for (let i = 0; i < store.length; i++) {
                  const k = store.key(i);
                  out[k] = store.getItem(k);
                }
                return JSON.stringify(out);
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.storageType || 'local', msg.key || null]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'set_storage': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: await frameTarget(tab, msg),
            func: (type, key, value) => {
              try {
                const store = type === 'session' ? sessionStorage : localStorage;
                store.setItem(key, value);
                return 'success';
              } catch (e) { return 'Error: ' + e.message; }
            },
            args: [msg.storageType || 'local', msg.key, msg.value]
          });
          sendResult(msg.id, results[0].result);
          return;
        }

        case 'get_cookies': {
          const tab = await resolveTab(msg);
          const url = msg.url || tab.url;
          const query = { url };
          if (msg.name) query.name = msg.name;
          const cookies = await chrome.cookies.getAll(query);
          send(msg.id, { result: JSON.stringify(cookies.map(c => ({
            name: c.name, value: c.value, domain: c.domain, path: c.path,
            secure: c.secure, httpOnly: c.httpOnly, expirationDate: c.expirationDate
          }))) });
          return;
        }

        case 'download': {
          await resolveTab(msg);                               // 校验 tab 存在（下载本身由浏览器会话发起，带登录态）
          if (!msg.url) { send(msg.id, { error: '缺少 url/dataUrl' }); return; }
          const dl = await downloadUrlToDisk(msg.url, msg.filename, msg.timeoutMs);
          send(msg.id, { result: JSON.stringify(dl) });
          return;
        }

        case 'set_cookies': {
          const tab = await resolveTab(msg);
          const url = msg.url || tab.url;
          const detail = { url, name: msg.name, value: msg.value };
          if (msg.path) detail.path = msg.path;
          if (msg.domain) detail.domain = msg.domain;
          if (msg.secure != null) detail.secure = msg.secure;
          if (msg.httpOnly != null) detail.httpOnly = msg.httpOnly;
          if (msg.expirationDate != null) detail.expirationDate = msg.expirationDate;
          await chrome.cookies.set(detail);
          send(msg.id, { result: `Cookie ${msg.name} set for ${url}` });
          return;
        }

        case 'arthas_exec': {
          const tab = await resolveTab(msg);
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'MAIN',
            func: async (command, opts) => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms));

              // ── 剥离 ANSI/控制序列,还原为可读纯文本 ──
              function stripAnsi(s) {
                if (!s) return '';
                // OSC: ESC ] ... BEL 或 ESC \
                s = s.replace(/\x1b\][\s\S]*?(\x07|\x1b\\)/g, '');
                // CSI: ESC [ ... 字母
                s = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
                // 其他单字符 ESC 序列
                s = s.replace(/\x1b[=>NOME78Hc]/g, '');
                s = s.replace(/\x1b\([AB012]/g, '');
                // 先归一化换行:\r\n -> \n(否则按 \n split 后每行尾残留 \r,导致后续 \r 覆盖逻辑把整行清空)
                s = s.replace(/\r\n/g, '\n');
                // 逐行处理孤立 \r(行内回车覆盖)与退格
                const rawLines = s.split('\n');
                const outLines = rawLines.map(line => {
                  // 孤立 \r:回车把光标移到行首,后写覆盖前写,取最后一段
                  let seg = line;
                  if (seg.indexOf('\r') !== -1) {
                    const parts = seg.split('\r');
                    seg = parts[parts.length - 1];
                  }
                  // 退格
                  let res = '';
                  for (const ch of seg) {
                    if (ch === '\b') res = res.slice(0, -1);
                    else if (ch === '\x07') { /* bell */ }
                    else res += ch;
                  }
                  return res;
                });
                return outLines.join('\n');
              }

              const hookOk = typeof window.__arthasSend__ === 'function' && Array.isArray(window.__arthasWsBuffer__);
              if (!hookOk) {
                return {
                  error: 'Arthas ws hook 未安装(需 document_start 注入后刷新页面)',
                  diag: {
                    hookInstalled: !!window.__arthasWsHookInstalled__,
                    hasSend: typeof window.__arthasSend__,
                    hasBuffer: Array.isArray(window.__arthasWsBuffer__),
                    wsReadyState: window.__arthasWs__ ? window.__arthasWs__.readyState : null
                  }
                };
              }

              const promptRe = /\[arthas@\d+\]\$\s*$/;
              const buf = window.__arthasWsBuffer__;
              const joinFrom = (idx) => stripAnsi(buf.slice(idx).map(c => c.d).join(''));

              // read_only:仅采集当前累积输出,用于探活/校准提示符
              if (opts && opts.read_only) {
                const full = stripAnsi(buf.map(c => c.d).join(''));
                const tail = full.replace(/\n+$/, '');
                return {
                  output: full,
                  chunkCount: buf.length,
                  wsReadyState: window.__arthasWs__ ? window.__arthasWs__.readyState : null,
                  promptMatched: promptRe.test(tail),
                  lastLine: tail.split('\n').slice(-1)[0] || ''
                };
              }

              // interrupt:仅发 Ctrl+C(\x03)中断当前前台命令(如卡住的 trace/watch),不投递新命令
              if (opts && opts.interrupt) {
                const baseI = buf.length;
                window.__arthasSend__('\x03');
                const dl = Date.now() + 3000;
                let ok = false;
                while (Date.now() < dl) {
                  await sleep(150);
                  if (promptRe.test(joinFrom(baseI).replace(/\n+$/, '')) || promptRe.test(stripAnsi(buf.map(c => c.d).join('')).replace(/\n+$/, ''))) { ok = true; break; }
                }
                return { interrupted: ok, done: true };
              }

              if (!command || !String(command).trim()) {
                return { error: '缺少 command 参数（非 read_only / interrupt 模式必填）' };
              }

              // 基线:发送前的 chunk 数,之后只截新增输出
              const baseIdx = buf.length;

              // ── 高危命令识别 + 页面确认弹窗(硬拦截,不依赖 AI 自觉)──
              // 仅按确定的高危命令名判定(ognl/vmtool 无法靠命令名判断副作用,交由 AI 按 skill 准则把关)。
              function highRiskReason(cmd) {
                const c = (cmd || '').trim();
                const first = c.split(/\s+/)[0].toLowerCase();
                if (first === 'redefine' || first === 'retransform') return '热替换/重定义类字节码,直接改变线上运行代码';
                if (first === 'stop') return '卸载 Arthas(结束整个诊断会话)';
                if (first === 'reset') return '重置所有已增强的类(撤销 trace/watch 等)';
                if (first === 'shutdown') return '关闭 Arthas 并卸载 agent';
                if (first === 'sysprop' && c.split(/\s+/).length >= 3) return '修改 JVM 系统属性(运行期配置变更)';
                if (first === 'vmoption' && c.split(/\s+/).length >= 3) return '修改 JVM 运行参数';
                if (first === 'tt' && /(^|\s)(--play|-p)(\s|$)/.test(c)) return '重放历史调用(tt --play)——会真实再触发一次业务逻辑,可能造成重复下单/扣款等副作用';
                return null;
              }
              // 整个调用的截止时间（含确认弹层等待）：与 daemon 侧超时口径一致，到期后弹层自动关闭、命令不再发送
              const timeout = (opts && opts.timeout) || 60000;
              const startAt = Date.now();
              const deadline = startAt + timeout;
              // 硬拦截:高危命令弹自建确认弹层(window.confirm 在注入脚本里会被浏览器静默忽略,故自建 DOM 弹层)
              const reason = highRiskReason(command);
              if (reason) {
                const confirmed = await new Promise((resolve) => {
                  let timer = null;
                  try {
                    const OV = 'blt-arthas-confirm-overlay';
                    const old = document.getElementById(OV);
                    if (old) old.remove();
                    const overlay = document.createElement('div');
                    overlay.id = OV;
                    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
                    const box = document.createElement('div');
                    box.style.cssText = 'max-width:520px;width:86%;background:#1e1e28;color:#e4e4ed;border:1px solid rgba(251,191,36,0.4);border-radius:12px;padding:22px 24px;box-shadow:0 12px 40px rgba(0,0,0,0.5);';
                    const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
                    box.innerHTML =
                      '<div style="font-size:16px;font-weight:700;color:#fbbf24;margin-bottom:14px;">⚠️ 高危 Arthas 命令确认</div>' +
                      '<div style="font-size:13px;line-height:1.7;margin-bottom:8px;"><span style="color:#8b8ba0;">命令</span><br><code style="color:#c7d2fe;word-break:break-all;">' + esc(command) + '</code></div>' +
                      '<div style="font-size:13px;line-height:1.7;margin-bottom:8px;"><span style="color:#8b8ba0;">风险</span><br>' + esc(reason) + '</div>' +
                      '<div style="font-size:12px;color:#f87171;line-height:1.6;margin:12px 0 18px;">此命令将真实在目标 JVM 上执行,可能影响线上代码 / 状态 / 数据且难以回滚。</div>' +
                      '<div style="display:flex;gap:10px;justify-content:flex-end;">' +
                      '<button id="blt-cancel" style="padding:8px 18px;font-size:13px;border-radius:7px;border:1px solid rgba(255,255,255,0.15);background:rgba(255,255,255,0.05);color:#c4c4d0;cursor:pointer;">取消</button>' +
                      '<button id="blt-ok" style="padding:8px 18px;font-size:13px;border-radius:7px;border:1px solid rgba(248,113,113,0.5);background:rgba(248,113,113,0.18);color:#fca5a5;cursor:pointer;font-weight:600;">确认执行</button>' +
                      '</div>';
                    overlay.appendChild(box);
                    document.documentElement.appendChild(overlay);
                    const done = (v) => { if (timer) clearTimeout(timer); try { overlay.remove(); } catch (e) {} resolve(v); };
                    box.querySelector('#blt-ok').addEventListener('click', () => done(true));
                    box.querySelector('#blt-cancel').addEventListener('click', () => done(false));
                    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
                    // 与工具调用共用截止时间：超时自动关弹层并让本次调用结束，避免用户稍后点旧弹窗时命令仍被发出
                    timer = setTimeout(() => done('timeout'), Math.max(0, deadline - Date.now()));
                  } catch (e) { resolve(false); }
                });
                if (confirmed === 'timeout') return { error: `确认超时（${timeout}ms）：页面确认弹层已自动关闭，命令未发送`, timedOut: true, sent: null };
                if (confirmed !== true) return { cancelled: true, reason, sent: null, note: '用户在页面确认弹层取消了高危命令' };
                // 确认通过后、发送前再核对一次截止时间（如恰好在到期瞬间点击）
                if (Date.now() >= deadline) return { error: `已超过 timeout（${timeout}ms），命令未发送`, timedOut: true, sent: null };
              }

              // 取最后一帧:按"帧头行去重",只保留最后一次刷新的整屏(供全屏刷新型命令使用)
              const extractLastFrame = (baseIndex) => {
                let lines = joinFrom(baseIndex).split('\n');
                if (lines.length && lines[0].includes(command)) lines.shift();
                while (lines.length && (promptRe.test(lines[lines.length - 1]) || lines[lines.length - 1].trim() === '')) lines.pop();
                const firstContent = lines.findIndex(l => l.trim() !== '');
                if (firstContent >= 0) {
                  const headerLine = lines[firstContent].trim();
                  let lastFrameStart = firstContent;
                  for (let i = lines.length - 1; i > firstContent; i--) {
                    if (lines[i].trim() === headerLine) { lastFrameStart = i; break; }
                  }
                  lines = lines.slice(lastFrameStart);
                }
                return lines.join('\n').trim();
              };

              // 显式快照模式:跳过等待,直接渲染一帧 → 中断 → 取最后一帧
              if (opts && opts.snapshot) {
                const rs = window.__arthasSend__(command + '\r');
                if (!rs || !rs.ok) return { error: 'ws 发送失败: ' + (rs && rs.reason || 'unknown'), diag: rs };
                await sleep(opts.render_wait || 2500);
                window.__arthasSend__('\x03');
                const intDeadline = Date.now() + 3000;
                while (Date.now() < intDeadline) {
                  await sleep(150);
                  if (promptRe.test(joinFrom(baseIdx).replace(/\n+$/, ''))) break;
                }
                return { output: extractLastFrame(baseIdx), done: true, snapshot: true, sent: command };
              }

              const sendRes = window.__arthasSend__(command + '\r');
              if (!sendRes || !sendRes.ok) {
                return { error: 'ws 发送失败: ' + (sendRes && sendRes.reason || 'unknown'), diag: sendRes };
              }

              const idleMs = (opts && opts.idle_ms) || 800;
              // 全屏刷新自动检测:命令发出后持续输出、始终等不到静默提示符达此时长 → 判定刷新型 → 自动中断取最后一帧
              const autoSnapMs = (opts && opts.auto_snapshot_ms) || 4000;
              const pollMs = 150;

              let lastLen = -1;
              let lastChange = Date.now();
              let sawContent = false;        // 是否收到过实质输出
              let truncated = false;
              let autoSnapshot = false;

              while (true) {
                await sleep(pollMs);
                const now = Date.now();
                const curLen = buf.length;
                if (curLen !== lastLen) { lastLen = curLen; lastChange = now; }

                const seg = joinFrom(baseIdx).replace(/\n+$/, '');
                if (seg.replace(promptRe, '').trim().length > 0) sawContent = true;
                const idleEnough = (now - lastChange) >= idleMs;

                // 正常完成:静默 + 提示符
                if (promptRe.test(seg) && idleEnough) break;

                // 自动快照:当前仍在刷新(未静默)、已超 autoSnapMs、且检测到"帧头行重复出现"(全屏刷新特征)
                // 顺序命令只打印一次(帧头不重复),不会误触发;全屏命令周期重打印整屏 → 帧头必重复。
                if (sawContent && !idleEnough && (now - startAt) >= autoSnapMs && curLen > baseIdx + 10) {
                  const lines = joinFrom(baseIdx).split('\n').filter(l => l.trim() !== '' && !promptRe.test(l) && !l.includes(command));
                  if (lines.length > 2) {
                    const head = lines[0].trim();
                    let headCount = 0;
                    for (const l of lines) { if (l.trim() === head) headCount++; }
                    if (headCount >= 2) { autoSnapshot = true; break; }
                  }
                }
                if (now >= deadline) { truncated = true; break; }
              }

              if (autoSnapshot) {
                // 检测到全屏刷新:中断 → 取最后一帧,对调用方无感知
                window.__arthasSend__('\x03');
                const intDeadline = Date.now() + 3000;
                while (Date.now() < intDeadline) {
                  await sleep(150);
                  if (promptRe.test(joinFrom(baseIdx).replace(/\n+$/, ''))) break;
                }
                return { output: extractLastFrame(baseIdx), done: true, snapshot: true, autoDetected: true, sent: command };
              }

              let output = joinFrom(baseIdx);
              const outLines = output.split('\n');
              // 去掉首行命令回显
              if (outLines.length && outLines[0].includes(command)) outLines.shift();
              // 去掉末尾提示符行
              while (outLines.length && promptRe.test(outLines[outLines.length - 1])) outLines.pop();
              output = outLines.join('\n').trim();

              return { output, done: !truncated, truncated, sent: command };
            },
            args: [msg.command || '', {
              read_only: !!msg.read_only,
              interrupt: !!msg.interrupt,
              timeout: msg.timeout,
              idle_ms: msg.idle_ms,
              snapshot: !!msg.snapshot,
              render_wait: msg.render_wait,
              auto_snapshot_ms: msg.auto_snapshot_ms
            }]
          });
          const r = results && results[0] ? results[0].result : null;
          if (r && r.error) send(msg.id, { error: r.error, diag: r.diag });
          else send(msg.id, { result: JSON.stringify(r) });
          return;
        }

        case 'scrolling_screenshot': {
          // 默认截当前可视区一屏;full_page 截整页、selector 截单个元素(两者走 CDP Page.captureScreenshot)。
          // captureVisibleTab 只能截窗口当前激活的 tab;CDP 截图虽不要求激活,但后台 tab 可能未合成画面,统一先激活。
          const tab = await resolveTab(msg);
          if (!tab.active) {
            await chrome.tabs.update(tab.id, { active: true });
            await sleep(150);
          }
          const format = msg.format === 'jpeg' ? 'jpeg' : 'png';
          const quality = format === 'jpeg' ? Math.min(100, Math.max(1, Number(msg.quality) || 80)) : undefined;
          const sel = msg.selector || null;
          const wantFull = !!msg.full_page && !sel;
          let dataUrl = null;
          let note = '';
          if (wantFull || sel) {
            let er = null;
            let selTgt = null;
            if (sel) {
              selTgt = await frameTarget(tab, msg);
              er = await elementTopRect(selTgt, sel, true);
              if (er.error) throw new Error(er.error === 'crossorigin' ? 'element is inside a cross-origin iframe — screenshot the <iframe> element itself (selector of the iframe, no frame param)' : er.error);
              if (er.w < 1 || er.h < 1) throw new Error(`element ${sel} has zero size (hidden?)`);
              await sleep(80); // 等 scrollIntoView 后的重绘
            }
            if (await cdpAcquire(tab.id)) {
              let overridden = false;
              try {
                const lm = await withTimeout(cdpSend(tab.id, 'Page.getLayoutMetrics'), 5000, 'getLayoutMetrics');
                const css = lm.cssLayoutViewport || lm.layoutViewport;
                const dpr = (lm.layoutViewport && css && css.clientWidth) ? (lm.layoutViewport.clientWidth / css.clientWidth) || 1 : 1;
                const MAX_DEVICE_PX = 16384; // Chromium 单张位图边长上限,超了会截出空白/失败
                const maxCss = Math.floor(MAX_DEVICE_PX / dpr);
                const cs = lm.cssContentSize || lm.contentSize;
                const params = { format, fromSurface: true };
                if (quality) params.quality = quality;
                let beyond;
                if (wantFull) {
                  const h = Math.min(Math.ceil(cs.height), maxCss);
                  if (cs.height > maxCss) note = `page is ${Math.ceil(cs.height)}px tall, truncated to first ${h}px`;
                  params.clip = { x: 0, y: 0, width: Math.min(Math.ceil(css.clientWidth), maxCss), height: h, scale: 1 };
                  beyond = h > css.clientHeight;
                } else {
                  // clip 用文档坐标(视口坐标 + 顶层滚动偏移)
                  const h = Math.min(er.h, maxCss);
                  params.clip = { x: Math.max(0, er.x + er.scrollX), y: Math.max(0, er.y + er.scrollY), width: er.w, height: h, scale: 1 };
                  beyond = er.h > er.vh || er.w > er.vw;
                  if (er.occluded) note = `element center is covered by ${er.hitDesc || 'another element'} — the image shows what is on top`;
                }
                if (beyond) {
                  // 超出视口:有头浏览器里单靠 captureBeyondViewport 会把视口那一屏平铺重复(实测),
                  // 必须临时把视口撑到所需高度让页面真正渲染出来,截完立即还原
                  const needH = Math.min(maxCss, Math.ceil(Math.max(css.clientHeight, params.clip.y + params.clip.height)));
                  await withTimeout(cdpSend(tab.id, 'Emulation.setDeviceMetricsOverride', { width: Math.ceil(css.clientWidth), height: needH, deviceScaleFactor: 0, mobile: false }), 5000, 'setDeviceMetricsOverride');
                  overridden = true;
                  await sleep(300);
                  // 撑大视口会让 100vh/min-height:100vh 类布局重排,override 前量的 clip 可能已错位——按重排后的布局重新取
                  if (sel) {
                    const er2 = await elementTopRect(selTgt, sel, false).catch(() => null);
                    if (er2 && !er2.error && er2.w >= 1 && er2.h >= 1) {
                      const y2 = Math.max(0, er2.y + er2.scrollY);
                      params.clip = { x: Math.max(0, er2.x + er2.scrollX), y: y2, width: er2.w, height: Math.max(1, Math.min(er2.h, needH - y2)), scale: 1 };
                    }
                  } else {
                    const lm2 = await withTimeout(cdpSend(tab.id, 'Page.getLayoutMetrics'), 5000, 'getLayoutMetrics').catch(() => null);
                    const cs2 = lm2 && (lm2.cssContentSize || lm2.contentSize);
                    if (cs2 && Math.abs(cs2.height - cs.height) > 2) {
                      params.clip.height = Math.min(Math.ceil(cs2.height), needH);
                      note = (note ? note + '; ' : '') + 'page height depends on viewport height (100vh layout) — full-page image may look stretched compared with normal browsing';
                    }
                  }
                }
                const shot = await withTimeout(cdpSend(tab.id, 'Page.captureScreenshot', params), 20000, 'captureScreenshot');
                dataUrl = `data:image/${format};base64,${shot.data}`;
              } catch (e) {
                note = `CDP screenshot failed (${e.message}); fell back to visible viewport`;
              } finally {
                if (overridden) { try { await withTimeout(cdpSend(tab.id, 'Emulation.clearDeviceMetricsOverride'), 5000, 'clearDeviceMetricsOverride'); } catch (_) {} }
                cdpRelease(tab.id);
              }
            } else {
              note = 'debugger attach failed; fell back to visible viewport (full_page/selector need CDP)';
            }
          }
          if (!dataUrl) {
            const t = await chrome.tabs.get(tab.id);
            dataUrl = await withTimeout(chrome.tabs.captureVisibleTab(t.windowId, quality ? { format, quality } : { format }), 20000, 'captureVisibleTab');
          }
          send(msg.id, { result: JSON.stringify({ dataUrl, format, note: note || undefined }) });
          return;
        }

        case 'drag': {
          const tab = await resolveTab(msg);
          if (!msg.selector) throw new Error('selector is required');
          const hasOffset = msg.offset_x != null || msg.offset_y != null;
          if (!msg.target_selector && !hasOffset) throw new Error('pass target_selector, or offset_x/offset_y');
          const tgt = await frameTarget(tab, msg);
          const steps = Math.max(1, Math.min(100, Number(msg.steps) || 10));
          const holdMs = Math.max(0, Math.min(5000, Number(msg.hold_ms) || 0));
          const src = await elementTopRect(tgt, msg.selector, true);
          if (src.error && src.error !== 'crossorigin') throw new Error(src.error);
          let mode = msg.mode || 'auto';
          if (mode === 'auto') mode = src.draggable ? 'html5' : 'mouse';
          let via = null;
          let warn = '';
          // mouse 模式优先 CDP 真实鼠标(isTrusted、能驱动 pointer capture 类拖拽库);起点被遮挡/跨域 iframe/attach 失败 → 合成事件
          if (mode === 'mouse' && !src.error && !src.occluded) {
            const sx = src.x + src.w / 2;
            const sy = src.y + src.h / 2;
            let ex;
            let ey;
            if (msg.target_selector) {
              const dst = await elementTopRect(tgt, msg.target_selector, false);
              if (dst.error) throw new Error('target: ' + dst.error);
              ex = dst.x + dst.w / 2;
              ey = dst.y + dst.h / 2;
              if (ex < 0 || ey < 0 || ex > dst.vw || ey > dst.vh) warn = ' (warning: drop point is outside the viewport; scroll/zoom so both ends are visible if the drop did not land)';
            } else {
              ex = sx + (Number(msg.offset_x) || 0);
              ey = sy + (Number(msg.offset_y) || 0);
            }
            if (src.hidden) {
              warn += ' (tab is in background, used synthetic events; activate_tab first if the page needs trusted mouse input)';
            } else if (await cdpAcquire(tab.id)) {
              let pressed = false;
              try {
                // 首个事件短超时探路:没 ack 说明渲染进程不收输入,此时还没按下鼠标,降级合成事件不会重复拖拽
                const mouse = (type, x, y, extra, ms = 5000) => withTimeout(cdpSend(tab.id, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra }), ms, 'dispatchMouseEvent');
                await mouse('mouseMoved', sx, sy, { buttons: 0, button: 'none' }, 1500);
                pressed = true;
                await mouse('mousePressed', sx, sy, { buttons: 1, clickCount: 1 });
                await sleep(50);
                for (let i = 1; i <= steps; i++) {
                  await mouse('mouseMoved', sx + (ex - sx) * i / steps, sy + (ey - sy) * i / steps, { buttons: 1 });
                  await sleep(16);
                }
                if (holdMs) await sleep(holdMs);
                await mouse('mouseReleased', ex, ey, { buttons: 0, clickCount: 1 });
                via = 'cdp-mouse';
              } catch (e) {
                // 已按下后才失败:拖拽可能已部分生效,再用合成事件重拖会叠加位移——松开鼠标后如实报错,不重试
                if (pressed) {
                  try { await withTimeout(cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: ex, y: ey, button: 'left', buttons: 0, clickCount: 1 }), 1500, 'release'); } catch (_) {}
                  throw new Error(`CDP drag failed midway (${e.message}); the element may have partially moved — check with get_element/screenshot before retrying`);
                }
                warn += ` (CDP failed: ${e.message}; retried with synthetic events)`;
              } finally {
                cdpRelease(tab.id);
              }
            }
          } else if (mode === 'mouse' && src.occluded) {
            warn = ` (start point covered by ${src.hitDesc}; used synthetic events dispatched to the element)`;
          }
          if (!via) {
            const [r] = await chrome.scripting.executeScript({
              target: tgt,
              func: async (srcSel, dstSel, offX, offY, nSteps, html5, hold) => {
                const s = document.querySelector(srcSel);
                if (!s) return { error: `Element ${srcSel} not found` };
                const sr = s.getBoundingClientRect();
                const sx = sr.left + sr.width / 2;
                const sy = sr.top + sr.height / 2;
                let d = null;
                let ex;
                let ey;
                if (dstSel) {
                  d = document.querySelector(dstSel);
                  if (!d) return { error: `Target ${dstSel} not found` };
                  const dr = d.getBoundingClientRect();
                  ex = dr.left + dr.width / 2;
                  ey = dr.top + dr.height / 2;
                } else {
                  ex = sx + (offX || 0);
                  ey = sy + (offY || 0);
                }
                const wait = (ms) => new Promise(res => setTimeout(res, ms));
                const at = (x, y) => document.elementFromPoint(x, y) || d || document.body;
                const opt = (x, y, extra) => ({ bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y, ...extra });
                if (html5) {
                  const dt = new DataTransfer();
                  s.dispatchEvent(new DragEvent('dragstart', opt(sx, sy, { dataTransfer: dt })));
                  let over = null;
                  for (let i = 1; i <= nSteps; i++) {
                    const x = sx + (ex - sx) * i / nSteps;
                    const y = sy + (ey - sy) * i / nSteps;
                    const el = (i === nSteps && d) ? d : at(x, y);
                    if (el !== over) {
                      if (over) over.dispatchEvent(new DragEvent('dragleave', opt(x, y, { dataTransfer: dt })));
                      el.dispatchEvent(new DragEvent('dragenter', opt(x, y, { dataTransfer: dt })));
                      over = el;
                    }
                    el.dispatchEvent(new DragEvent('dragover', opt(x, y, { dataTransfer: dt })));
                    s.dispatchEvent(new DragEvent('drag', opt(x, y, { dataTransfer: dt })));
                    await wait(16);
                  }
                  if (hold) await wait(hold);
                  const dropEl = d || at(ex, ey);
                  dropEl.dispatchEvent(new DragEvent('drop', opt(ex, ey, { dataTransfer: dt })));
                  s.dispatchEvent(new DragEvent('dragend', opt(ex, ey, { dataTransfer: dt })));
                  return { ok: true, via: 'synthetic-html5' };
                }
                const P = (el, type, x, y, buttons) => { try { el.dispatchEvent(new PointerEvent(type, opt(x, y, { pointerId: 1, isPrimary: true, pointerType: 'mouse', button: 0, buttons }))); } catch (_) {} };
                const M = (el, type, x, y, buttons) => el.dispatchEvent(new MouseEvent(type, opt(x, y, { button: 0, buttons })));
                P(s, 'pointerdown', sx, sy, 1);
                M(s, 'mousedown', sx, sy, 1);
                for (let i = 1; i <= nSteps; i++) {
                  const x = sx + (ex - sx) * i / nSteps;
                  const y = sy + (ey - sy) * i / nSteps;
                  const el = at(x, y);
                  P(el, 'pointermove', x, y, 1);
                  M(el, 'mousemove', x, y, 1);
                  if (el !== document) { P(document, 'pointermove', x, y, 1); M(document, 'mousemove', x, y, 1); }
                  await wait(16);
                }
                if (hold) await wait(hold);
                const up = d || at(ex, ey);
                P(up, 'pointerup', ex, ey, 0);
                M(up, 'mouseup', ex, ey, 0);
                M(document, 'mouseup', ex, ey, 0);
                return { ok: true, via: 'synthetic-mouse' };
              },
              args: [msg.selector, msg.target_selector || null, Number(msg.offset_x) || 0, Number(msg.offset_y) || 0, steps, mode === 'html5', holdMs]
            });
            const res = r && r.result;
            if (!res || res.error) throw new Error((res && res.error) || 'drag injection failed');
            via = res.via;
          }
          send(msg.id, { result: `Dragged ${msg.selector} → ${msg.target_selector || `offset(${msg.offset_x || 0},${msg.offset_y || 0})`} via ${via}${warn}. Verify the outcome with get_element/outline/screenshot.` });
          return;
        }

        case 'upload_file': {
          // 网页 JS 无权给 <input type=file> 塞本地文件,只能走 CDP DOM.setFileInputFiles(浏览器读磁盘,真实触发 input/change)
          const tab = await resolveTab(msg);
          const files = Array.isArray(msg.files) ? msg.files.filter(Boolean) : [];
          if (!files.length) throw new Error('files must be a non-empty array of absolute paths');
          const tgt = await frameTarget(tab, msg);
          const token = Math.random().toString(36).slice(2);
          const [m] = await chrome.scripting.executeScript({
            target: tgt,
            func: (sel, tk, n) => {
              let el;
              try { el = document.querySelector(sel); } catch (e) { return { error: 'invalid selector: ' + e.message }; }
              if (!el) return { error: `Element ${sel} not found` };
              if (!(el.tagName === 'INPUT' && el.type === 'file')) {
                const inner = el.querySelector('input[type=file]');
                if (!inner) return { error: `${sel} is not <input type=file> and contains none — the visible upload button usually wraps/labels a hidden file input; outline with include_hidden=true to find it` };
                el = inner;
              }
              if (el.disabled) return { error: 'file input is disabled' };
              if (n > 1 && !el.multiple) return { error: `input accepts a single file but ${n} were given` };
              el.setAttribute('data-blt-upload', tk);
              return { ok: true, accept: el.accept || '', multiple: el.multiple };
            },
            args: [msg.selector || 'input[type=file]', token, files.length]
          });
          const mr = m && m.result;
          if (!mr || mr.error) throw new Error((mr && mr.error) || 'injection failed');
          const cleanup = async () => {
            const [rb] = await chrome.scripting.executeScript({
              target: tgt,
              func: (tk) => {
                const el = document.querySelector(`[data-blt-upload="${tk}"]`);
                if (!el) return null;
                el.removeAttribute('data-blt-upload');
                return Array.from(el.files || []).map(f => `${f.name} (${f.size}B${f.type ? ', ' + f.type : ''})`);
              },
              args: [token]
            }).catch(() => [null]);
            return rb && rb.result;
          };
          if (!(await cdpAcquire(tab.id))) { await cleanup(); throw new Error('debugger attach failed — upload needs CDP (another debugger client may hold this tab)'); }
          try {
            await withTimeout(cdpSend(tab.id, 'DOM.getDocument', { depth: -1, pierce: true }), 10000, 'DOM.getDocument');
            const s = await withTimeout(cdpSend(tab.id, 'DOM.performSearch', { query: `[data-blt-upload="${token}"]`, includeUserAgentShadowDOM: true }), 10000, 'DOM.performSearch');
            if (!s.resultCount) throw new Error('marked file input not visible to CDP (cross-origin iframe is unsupported for upload)');
            const { nodeIds } = await cdpSend(tab.id, 'DOM.getSearchResults', { searchId: s.searchId, fromIndex: 0, toIndex: s.resultCount });
            try { await cdpSend(tab.id, 'DOM.discardSearchResults', { searchId: s.searchId }); } catch (e) {}
            await withTimeout(cdpSend(tab.id, 'DOM.setFileInputFiles', { files, nodeId: nodeIds[0] }), 15000, 'DOM.setFileInputFiles');
          } catch (e) {
            await cleanup();
            throw e;
          } finally {
            cdpRelease(tab.id);
          }
          const got = await cleanup();
          send(msg.id, { result: `Uploaded ${files.length} file(s) to file input${mr.accept ? ` (accept=${mr.accept})` : ''}: ${got ? got.join('; ') : '(could not read back)'}. input/change events fired; the page may still need a submit/upload click.` });
          return;
        }

        case 'dialog': {
          const tab = await resolveTab(msg);
          const mode = msg.mode || 'accept';
          if (mode === 'accept' || mode === 'dismiss') {
            // 应答当前已弹出的 alert/confirm/prompt。弹窗期间页面 JS 被阻塞,executeScript 会挂住,只有 CDP 能应答——
            // 但 Chrome 只把「Page 域启用期间弹出」的弹窗交给 CDP:先弹出、后 attach 的弹窗 handleJavaScriptDialog 一律报 No dialog is showing
            // (实测;此时 Page.enable 本身也会因渲染进程被阻塞而挂住)。故这里能救的有限,真正可靠的是事先设 auto_*。
            if (!(await cdpAcquire(tab.id))) throw new Error('debugger attach failed — cannot answer the dialog');
            let seen = null;
            const onEv = (source, method, params) => { if (source.tabId === tab.id && method === 'Page.javascriptDialogOpening') seen = params; };
            chrome.debugger.onEvent.addListener(onEv);
            let noDialog = false;
            try {
              try { await withTimeout(cdpSend(tab.id, 'Page.enable'), 1500, 'Page.enable'); } catch (e) {}
              await sleep(50);
              const p = { accept: mode === 'accept' };
              if (msg.prompt_text != null) p.promptText = String(msg.prompt_text);
              await withTimeout(cdpSend(tab.id, 'Page.handleJavaScriptDialog', p), 5000, 'handleJavaScriptDialog');
            } catch (e) {
              if (!/No dialog is showing/i.test(e.message)) throw e;
              noDialog = true;
            } finally {
              chrome.debugger.onEvent.removeListener(onEv);
              cdpRelease(tab.id);
            }
            if (noDialog) {
              // 区分「确实没弹窗」与「有个 CDP 接管不了的原生弹窗卡着页面」:探针脚本挂住即页面被阻塞
              const blocked = await withTimeout(chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => 1 }), 1500, 'probe').then(() => false, () => true);
              throw new Error(blocked
                ? 'The page is blocked (most likely by a native JS dialog that opened before this tool attached — Chrome does not let it be answered remotely afterwards). Ask the user to close the dialog in the browser, then set mode=auto_accept/auto_dismiss BEFORE repeating the action that triggers it.'
                : 'No JS dialog is showing on this tab (page is responsive).');
            }
            send(msg.id, { result: `Dialog ${mode === 'accept' ? 'accepted' : 'dismissed'}` + (seen ? `: [${seen.type}] "${String(seen.message || '').slice(0, 300)}"` : '') });
            return;
          }
          if (!['auto_accept', 'auto_dismiss', 'off', 'log'].includes(mode)) throw new Error(`Unknown dialog mode "${mode}" (accept|dismiss|auto_accept|auto_dismiss|off|log)`);
          if (mode !== 'log') {
            await mutateKey(DIALOG_POLICY_KEY, (mm) => {
              if (mode === 'off') { if (!(tab.id in mm)) return false; delete mm[tab.id]; return true; }
              mm[tab.id] = { mode, promptText: msg.prompt_text != null ? String(msg.prompt_text) : null, origin: originOf(tab.url) };
              return true;
            }, 'session');
          }
          const res = await applyDialogPolicy(tab.id, mode, msg.prompt_text != null ? String(msg.prompt_text) : null);
          const log = res.flatMap(x => x.log || []).sort((a, b) => a.t - b.t);
          const head = mode === 'log' ? `Dialog log (${log.length})` : `Dialog policy "${mode}" applied to ${res.length} frame(s)` + (mode === 'off' ? '' : ` — re-applied after each page load while the tab stays on ${originOf(tab.url) || 'this site'}, dropped once it leaves that origin (dialogs fired during early page load, before the re-apply, are not caught). Set mode=off when done`);
          send(msg.id, { result: head + (log.length ? '\n' + log.map(l => `[${l.type}] "${l.message}" → ${JSON.stringify(l.result)} @${l.url}`).join('\n') : '') });
          return;
        }

        default:
          send(msg.id, { error: `Unknown action: ${msg.action}` });
      }
    } catch (err) {
      console.error('Bridge processing error:', err);
      if (msg && msg.id) send(msg.id, { error: `Chrome API Error: ${err.message || err}` });
    }
  };

  socket.onclose = () => {
    console.log('MCP Bridge disconnected, retrying in 2s...');
    reconnectTimer = setTimeout(connect, 2000);
  };

  socket.onerror = () => {
    console.error('Socket error');
    socket.close();
  };
}

connect();

chrome.alarms.create('keepAlive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepAlive') {
    if (!socket || socket.readyState === WebSocket.CLOSED) connect();
    cdpReapStuck();
  }
});
