const listeners = new Set();
let es = null;
let currentToken = null;
// 诊断计数：手机上排查「没推送」时，Console 里看 window.__sse 即知真实状态。
// state: idle=未连 / open=已连 / error=连接失败 / paused=页面在后台主动断开
export const sseDebug = { state: 'idle', connects: 0, events: 0, lastAt: 0, errors: 0 };
if (typeof window !== 'undefined') window.__sse = sseDebug;

function openStream(token) {
  es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  es.addEventListener('open', () => {
    sseDebug.state = 'open'; sseDebug.connects += 1; sseDebug.lastAt = Date.now();
    // 每次(重)连上都通知订阅者重新拉取数据：网关重启会断开 SSE，断线期间的通知补不回来。
    for (const l of listeners) l({ method: '__connected', params: {} });
  });
  es.addEventListener('error', () => { sseDebug.state = 'error'; sseDebug.errors += 1; });
  es.addEventListener('notification', (e) => {
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    sseDebug.state = 'open'; sseDebug.events += 1; sseDebug.lastAt = Date.now();
    for (const l of listeners) l(msg);
  });
  es.addEventListener('serverRequest', (e) => {
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    for (const l of listeners) l({ ...msg, __serverRequest: true });
  });
}

export function connect(token) {
  if (es && currentToken === token) return;
  disconnect();
  currentToken = token;
  // 浏览器对同一域名只给 6 条 HTTP/1.1 连接；每个标签页都挂一条 SSE 的话，
  // 开几个页面就把额度吃光，后面的页面永远连不上推送（表现为"只能刷新"）。
  // 所以后台页面不长期占着推送——但只有「确实已经隐藏一段时间」才断，
  // 避免某些 WebView 把可见页面误报为 hidden 时把推送也关掉。
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    sseDebug.state = 'paused';
    return;
  }
  openStream(token);
}
export function disconnect() {
  if (es) { es.close(); es = null; }
  currentToken = null;
  sseDebug.state = 'idle';
}
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

if (typeof document !== 'undefined') {
  let hideTimer = null;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      if (currentToken && !es) openStream(currentToken);
      else if (es && es.readyState === EventSource.CLOSED) openStream(currentToken);
    } else if (es && !hideTimer) {
      // 隐藏超过 60 秒才释放连接：短暂切窗口不需要重连
      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (document.visibilityState !== 'hidden' || !es) return;
        es.close();
        es = null;
        sseDebug.state = 'paused';
      }, 60000);
    }
  });
  window.addEventListener('online', () => {
    if (currentToken && !es) openStream(currentToken);
  });
  window.addEventListener('pageshow', () => {
    if (currentToken && !es) openStream(currentToken);
  });
  window.addEventListener('focus', () => {
    if (currentToken && !es) openStream(currentToken);
  });
}
