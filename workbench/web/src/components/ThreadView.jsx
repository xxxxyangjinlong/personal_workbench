import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { api } from '../api';
import { subscribe, sseDebug } from '../events';
import Item from './Item.jsx';

// 长会话一次拉几百个回合会返回十几 MB，手机端解析/渲染会直接卡死。
// 首屏只取最近两条，向上翻时再按页补。
const INITIAL_TURNS = 2;
const OLDER_TURNS = 10;

function mergeItems(a, b) {
  const map = new Map();
  for (const it of a || []) if (it && it.id) map.set(it.id, it);
  for (const it of b || []) if (it && it.id) map.set(it.id, { ...(map.get(it.id) || {}), ...it });
  return [...map.values()];
}
function mergeTurns(current, incoming) {
  const map = new Map();
  for (const t of current || []) if (t?.id) map.set(t.id, t);
  for (const t of incoming || []) {
    if (!t?.id) continue;
    const prev = map.get(t.id);
    map.set(t.id, prev ? { ...prev, ...t, items: mergeItems(prev.items, t.items) } : t);
  }
  // Turn ID 为 UUIDv7，按时间递增；startedAt 相同秒时用 ID 兜底。
  return [...map.values()].sort((a, b) => {
    const ta = a.startedAt ?? a.completedAt ?? 0;
    const tb = b.startedAt ?? b.completedAt ?? 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
function upsertTurn(turns, turn) {
  if (!turn || !turn.id) return turns;
  const i = turns.findIndex((t) => t.id === turn.id);
  if (i < 0) return [...turns, turn];
  const prev = turns[i];
  const merged = { ...prev, ...turn };
  // 通知里的 turn.items 可能只含部分条目（例如完成时只带 agentMessage），
  // 这里按 id 合并，避免把已渲染的 userMessage 等覆盖丢失。
  if (Array.isArray(turn.items)) merged.items = mergeItems(prev.items, turn.items);
  const copy = [...turns]; copy[i] = merged; return copy;
}
function upsertItem(turns, turnId, item) {
  if (!turnId || !item?.id) return turns;
  const idx = turns.findIndex((t) => t.id === turnId);
  if (idx < 0) return [...turns, { id: turnId, status: 'inProgress', items: [item] }];
  return turns.map((t) => {
    if (t.id !== turnId) return t;
    const items = t.items || [];
    const i = items.findIndex((x) => x.id === item.id);
    const next = i < 0 ? [...items, item] : items.map((x) => (x.id === item.id ? { ...x, ...item } : x));
    return { ...t, items: next };
  });
}
function appendDelta(turns, turnId, itemId, delta) {
  const base = turns.find((t) => t.id === turnId) ? turns : [...turns, { id: turnId, status: 'inProgress', items: [] }];
  return base.map((t) => {
    if (t.id !== turnId) return t;
    const items = t.items || [];
    const i = items.findIndex((x) => x.id === itemId);
    if (i < 0) return { ...t, items: [...items, { type: 'agentMessage', id: itemId, text: delta }] };
    return { ...t, items: items.map((x) => (x.id === itemId ? { ...x, text: (x.text || '') + delta } : x)) };
  });
}

function fmtDur(ms) {
  if (ms == null) return '';
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${Math.round(s % 60)} 秒`;
}
function fmtClock(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fileExt(name) {
  const m = String(name || '').match(/\.([a-zA-Z0-9]{1,8})$/);
  return m ? m[1].toUpperCase() : 'FILE';
}

function isImageAttachment(file) {
  return /^image\//.test(file?.type || '');
}
function TurnFooter({ turn }) {
  const st = turn?.status || 'inProgress';
  if (st === 'inProgress') {
    return <div className="turnfoot run"><span className="pulse" />正在生成…</div>;
  }
  if (st === 'completed') {
    const parts = [];
    if (turn.durationMs != null) parts.push(`用时 ${fmtDur(turn.durationMs)}`);
    if (turn.completedAt) parts.push(fmtClock(turn.completedAt));
    return <div className="turnfoot done">✓ 已完成{parts.length ? ' · ' + parts.join(' · ') : ''}</div>;
  }
  if (st === 'failed') return <div className="turnfoot err">✗ 失败</div>;
  if (st === 'interrupted') return <div className="turnfoot skip">— 已中断</div>;
  return null;
}

// 单个回合：只在自身数据变化时重绘。流式阶段每 60ms 一条增量，避免整条会话列表跟着重排。
const TurnBlock = React.memo(function TurnBlock({ turn }) {
  return (
    <div className={`turn ${turn.status === 'inProgress' ? 'running' : ''} ${turn.status === 'completed' ? 'finished' : ''}`}>
      {(turn.items || []).map((it) => <Item key={it.id} item={it} />)}
      {turn.error && <div className="error">{turn.error.message || JSON.stringify(turn.error)}</div>}
      <TurnFooter turn={turn} />
    </div>
  );
});

export default function ThreadView({ id, models, onBack, onOpenThread, active = true }) {
  const [thread, setThread] = useState(null);
  const [turns, setTurns] = useState([]);
  const [running, setRunning] = useState(false);
  const [text, setText] = useState('');
  const [model, setModel] = useState(localStorage.getItem('cm_model') || '');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(null);   // { text, files, waited }  等待电脑端释放后自动重发（只发往原会话，不产生副本）
  const [attachments, setAttachments] = useState([]); // [{ dataUrl, name, type, size }]
  const [refreshing, setRefreshing] = useState(false);
  const [sseLive, setSseLive] = useState(sseDebug.state === 'open');

  // 推送状态变化时刷新一下指示器（每 2 秒对齐一次，成本极低）
  useEffect(() => {
    const t = setInterval(() => setSseLive(sseDebug.state === 'open'), 2000);
    return () => clearInterval(t);
  }, []);
  const [perm, setPerm] = useState('follow');       // follow=跟随客户端 / ask=询问批准 / auto=自动批准 / full=完全访问
  const [approval, setApproval] = useState(null);   // 待审批的服务端请求 {id, method, params}
  const [olderCursor, setOlderCursor] = useState(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const retryTimer = useRef(null);
  const listRef = useRef(null);
  const fileRef = useRef(null);
  const stickBottom = useRef(true);
  const restoreScroll = useRef(null);
  const idRef = useRef(id);
  idRef.current = id;

  const clearRetry = () => { if (retryTimer.current) { clearInterval(retryTimer.current); retryTimer.current = null; } };
  useEffect(() => () => clearRetry(), []);
  useEffect(() => { localStorage.setItem('cm_model', model); }, [model]);

  const refresh = useCallback(async (initial = false) => {
    try {
      const [threadRes, page] = await Promise.all([
        api.thread(id).catch(() => null),
        // 默认接口是 asc+limit，长会话会被截断在最早的 N 个回合；
        // 这里取最新两条（desc）再倒回正序显示，首屏只传几十 KB 而不是十几 MB。
        api.turns(id, `?limit=${INITIAL_TURNS}&sortDirection=desc&itemsView=full`),
      ]);
      if (idRef.current !== id) return;
      if (threadRes?.thread) setThread(threadRes.thread);
      const fresh = [...(page.data || [])].reverse();
      if (initial) {
        setTurns(fresh);
        setOlderCursor(page.nextCursor || null);
        setHasOlder(!!page.nextCursor);
      } else {
        // 只合并最新两条，保留用户已经向上翻出来的历史。
        setTurns((prev) => mergeTurns(prev, fresh));
      }
      // 用数据兜底运行状态：SSE 丢失时也能正确显示"运行中"和停止按钮；
      // 但要排除僵尸回合（进程被杀/客户端断开后留下的 inProgress），否则发送按钮会被永久堵住。
      const latest = fresh[fresh.length - 1];
      if (latest) {
        const started = typeof latest.startedAt === 'number' ? latest.startedAt : null;
        const ageSec = started ? Date.now() / 1000 - started : 0;
        setRunning(latest.status === 'inProgress' && ageSec < 1800);
      }
    } catch (err) {
      if (initial) setError(err.message || '会话加载失败');
    }
  }, [id]);

  const loadOlder = useCallback(async () => {
    if (!olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    const el = listRef.current;
    if (el) restoreScroll.current = el.scrollHeight - el.scrollTop;
    try {
      const page = await api.turns(id, `?limit=${OLDER_TURNS}&sortDirection=desc&itemsView=full&cursor=${encodeURIComponent(olderCursor)}`);
      if (idRef.current !== id) return;
      const older = [...(page.data || [])].reverse();
      setTurns((prev) => mergeTurns(prev, older));
      setOlderCursor(page.nextCursor || null);
      setHasOlder(!!page.nextCursor);
    } catch (err) {
      restoreScroll.current = null;
      setError(err.message || '更早的消息加载失败');
    } finally {
      setLoadingOlder(false);
    }
  }, [id, olderCursor, loadingOlder]);

  const doRefresh = useCallback(async () => {
    setRefreshing(true);
    try { await refresh(false); } finally { setTimeout(() => setRefreshing(false), 400); }
  }, [refresh]);

  useEffect(() => {
    clearRetry(); setPending(null); setError('');
    setTurns([]); setOlderCursor(null); setHasOlder(false);
    stickBottom.current = true; restoreScroll.current = null;
    refresh(true);
  }, [id, refresh]);

  // 页面重新可见 / 获得焦点时重拉一次，避免手机锁屏或长时间挂起后内容过期。
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') refresh(false); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('focus', onVis); };
  }, [refresh]);

  // 推送兜底轮询：SSE 在手机/隧道网络下可能出现「假活」的半开连接（收不到数据也等不到断线事件），
  // 一旦漏掉 turn 事件，界面就停在旧状态、只能手动刷新。这里按 SSE 实际状态自适应兜底：
  //  - SSE 连着：只做低频丢包检查（运行 8s / 空闲 30s）
  //  - SSE 没连上：加大频率（运行 2.5s / 空闲 8s），保证看起来仍是实时
  useEffect(() => {
    let busy = false;
    let lastPoll = 0;
    const tick = async () => {
      if (!active || busy || document.visibilityState !== 'visible') return;
      const live = sseDebug.state === 'open';
      const interval = live ? (running ? 8000 : 30000) : (running ? 2500 : 8000);
      if (Date.now() - lastPoll < interval) return;
      lastPoll = Date.now();
      busy = true;
      try { await refresh(false); } catch {} finally { busy = false; }
    };
    const timer = setInterval(tick, 1500);
    return () => clearInterval(timer);
  }, [refresh, running, active]);

  const onNotif = useCallback((msg) => {
    const m = msg.method; const p = msg.params || {};
    const dbg = typeof window !== 'undefined' ? window.__sse : null;
    if (dbg) { dbg.last = m; dbg.lastThreadId = p.threadId || ''; }
    if (m === '__connected') { refresh(); return; }   // SSE (重)连上：补拉断线期间错过的更新
    if (msg.__serverRequest) {
      // 审批请求（询问批准/自动批准模式下）：展示批准/拒绝按钮
      const tid = p.threadId;
      if (!tid || tid === id) setApproval({ id: msg.id, method: m, params: p });
      return;
    }
    if (m === 'thread/settings/updated') {
      // 权限被改动（本页或电脑端）时同步选择器显示
      const st = p.threadSettings || {};
      const sb = st.sandboxPolicy && st.sandboxPolicy.type;
      const ap = st.approvalPolicy;
      setPerm(sb === 'dangerFullAccess' ? 'full' : ap === 'untrusted' ? 'ask' : ap === 'on-request' ? 'auto' : 'follow');
      return;
    }
    if (p.threadId && p.threadId !== id) {
      // 事件不属于当前打开的会话（多标签/后台回合会在别的会话里）
      if (dbg) dbg.dropped = (dbg.dropped || 0) + 1;
      return;
    }
    if (dbg) dbg.applied = (dbg.applied || 0) + 1;
    if (m === 'turn/started') { setRunning(true); setTurns((ts) => upsertTurn(ts, p.turn)); return; }
    if (m === 'turn/completed') { setRunning(false); setTurns((ts) => upsertTurn(ts, p.turn)); return; }
    if (m === 'turn/failed') { setRunning(false); if (p.turn) setTurns((ts) => upsertTurn(ts, p.turn)); return; }
    if (m === 'thread/status/changed') { setRunning(!!p.status && p.status.type !== 'idle'); return; }
    if (m === 'thread/name/updated') { setThread((t) => (t ? { ...t, name: p.name } : t)); return; }
    const turnId = p.turnId || p.turn?.id;
    if (p.item && (m === 'item/started' || m === 'item/completed' || m === 'item/updated')) { setTurns((ts) => upsertItem(ts, turnId, p.item)); return; }
    if (p.itemId && typeof p.delta === 'string') { setTurns((ts) => appendDelta(ts, turnId, p.itemId, p.delta)); return; }
  }, [id, refresh]);
  useEffect(() => subscribe(onNotif), [onNotif]);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (restoreScroll.current != null) {
      // 向上补历史时保持当前阅读位置，不要把视图拽回底部。
      el.scrollTop = el.scrollHeight - restoreScroll.current;
      restoreScroll.current = null;
      return;
    }
    if (stickBottom.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  function onStreamScroll() {
    const el = listRef.current;
    if (!el) return;
    stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  async function trySend(body) {
    return api.sendTurn(id, body);
  }

  async function decideApproval(decision) {
    if (!approval) return;
    const req = approval;
    setApproval(null);
    try { await api.respond({ id: req.id, result: { decision } }); }
    catch (e) { window.alert('审批回执失败：' + e.message); }
  }
  function approvalDesc(p) {
    if (!p) return '';
    if (Array.isArray(p.command)) return '$ ' + p.command.join(' ');
    if (p.reason) return p.reason;
    if (p.path || p.cwd) return [p.path, p.cwd].filter(Boolean).join(' · ');
    return JSON.stringify(p).slice(0, 140);
 }
  async function changePerm(mode) {
    const prev = perm;
    setPerm(mode);
    try {
      const r = await api.threadSettings(id, mode);
      if (!r.ok) throw new Error(r.error || '设置失败');
    } catch (e) {
      setPerm(prev);
      window.alert('权限切换失败：' + e.message);
    }
  }

  function readFile(file) {
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve({ dataUrl: r.result, name: file.name || '附件', type: file.type || '', size: file.size || 0 });
      r.onerror = () => resolve(null);
      r.readAsDataURL(file);
    });
  }
  async function addFiles(fileList) {
    const incoming = [...(fileList || [])].filter(Boolean);
    const files = incoming.filter((f) => f.size <= 50 * 1024 * 1024);
    if (files.length < incoming.length) setError('单个文件不能超过 50 MB。');
    if (!files.length) return;
    const list = (await Promise.all(files.map(readFile))).filter(Boolean);
    setAttachments((arr) => [...arr, ...list]);
  }
  function onPaste(e) {
    const files = e.clipboardData?.files;
    if (files && files.length) { e.preventDefault(); addFiles(files); }
  }
  function onDrop(e) {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    addFiles(e.dataTransfer.files);
  }

  function startQueue(payload) {
    setPending({ text: payload.text || '', files: payload.files || [], waited: 0 });
    clearRetry();
    retryTimer.current = setInterval(async () => {
      try {
        await trySend({ text: payload.text, model: model || undefined, files: payload.files || undefined });
        clearRetry(); setPending(null); setError('');
      } catch (e) {
        if (e.status !== 409 && e.code !== 'thread_locked') { clearRetry(); setPending(null); setError(e.message); }
        else setPending((pp) => (pp ? { ...pp, waited: (pp.waited || 0) + 5 } : pp));
      }
    }, 5000);
  }

  async function send() {
    const t = text.trim();
    const files = attachments;
    // 不再因为「回合运行中」直接丢弃：app-server 本身支持排队，下次发送应该生效，
    // 否则用户在生成过程中再按一次回车会毫无反应（误以为要发两次）。
    if (!t && !files.length) return;
    setText(''); setAttachments([]); setError(''); setPending(null);
    setRunning(true);
    try {
      await trySend({ text: t, model: model || undefined, files: files.length ? files : undefined });
      // 不能在这里 setRunning(false)：turn/started 通常先于 HTTP 响应到达，
      // 置回 false 会把"运行中"状态和停止按钮抹掉。回合结束由 turn/completed 或轮询兜底纠正。
    } catch (e) {
      // 连接类错误（网关刚重启/ws 半开）：自动重连后再试一次，不让用户手动发第二次
      const transient = /connection closed|not running|ECONN|socket|fetch failed|network/i.test(e?.message || '');
      if (transient) {
        setError('连接中断，正在自动重连…');
        await new Promise((r) => setTimeout(r, 2500));
        try {
          await trySend({ text: t, model: model || undefined, files: files.length ? files : undefined });
          setError('');
          return;
        } catch (e2) { /* 重试也失败，走下面的恢复流程 */ }
      }
      setRunning(false);
      if (e.status === 409 || e.code === 'thread_locked') startQueue({ text: t, files });
      else { setText(t); setAttachments(files); setError(e.message); }
    }
  }

  async function retryNow() {
    if (!pending) return;
    try { await trySend({ text: pending.text, model: model || undefined, files: pending.files?.length ? pending.files : undefined }); clearRetry(); setPending(null); }
    catch (e) { if (e.status !== 409 && e.code !== 'thread_locked') { clearRetry(); setPending(null); setError(e.message); } }
  }
  function cancelQueue() { clearRetry(); setPending(null); }

  // 兜底：在副本继续（每会话只复用一份副本，避免产生一堆副本）
  async function forkContinue() {
    const t = pending ? pending.text : text.trim();
    const files = pending ? (pending.files || []) : attachments;
    if (!t && !files.length) return;
    const key = 'cm_fork_' + id;
    setError('');
    try {
      let fid = localStorage.getItem(key);
      if (!fid) {
        const r = await api.forkThread(id);
        fid = r.thread.id;
        localStorage.setItem(key, fid);
      }
      await api.sendTurn(fid, { text: t, model: model || undefined, files: files.length ? files : undefined });
      clearRetry(); setPending(null);
      if (onOpenThread) onOpenThread(fid);
    } catch (e) {
      if (e.status === 409 || e.code === 'thread_locked') setError('副本仍被占用，稍后再试。');
      else setError(e.message);
    }
  }

  async function removeThread() {
    if (!window.confirm('删除该会话？删除后不可恢复。')) return;
    try { await api.deleteThread(id); if (onBack) onBack(); }
    catch (e) { setError(e.status === 409 || /使用中/.test(e.message || '') ? '该会话正在电脑端使用中，请先在电脑端关闭它再删除。' : e.message); }
  }

  async function stop() { try { await api.interrupt(id); } catch (e) { setError(e.message); } setRunning(false); }

  return (
    <div className="page thread">
      <header className="topbar">
        <button className="icon" onClick={onBack}>←</button>
        <span className="title small">{thread?.name || (thread?.preview || '').slice(0, 24) || '任务'}</span>
        <div className="spacer" />
        <span className="statusbadges">
          <span className={`chip ${sseLive ? 'rt' : 'poll'}`} title={sseLive ? 'SSE 实时推送已连接' : 'SSE 未连接，正在按间隔轮询'}>
            {sseLive ? '实时' : '轮询'}
          </span>
          <span className={`dot ${running ? 'live' : ''}`}>{running ? '运行中' : '空闲'}</span>
        </span>
        <button className="icon" title="刷新" onClick={doRefresh} disabled={refreshing}>{refreshing ? '⟳' : '↻'}</button>
        <button className="icon" title="删除会话" onClick={removeThread}>🗑</button>
      </header>

      <div className="stream" ref={listRef} onScroll={onStreamScroll}>
        {hasOlder && (
          <button className="loadmore" onClick={loadOlder} disabled={loadingOlder}>
            {loadingOlder ? '加载中…' : '↑ 加载更早的消息'}
          </button>
        )}
        {turns.map((turn) => <TurnBlock key={turn.id} turn={turn} />)}
        {turns.length === 0 && <div className="empty">还没有消息，发一条试试</div>}
      </div>

      {error && <div className="error pad">{error}</div>}
      {pending && (
        <div className="lockbar">
          <div className="lockmsg">
            该会话正在电脑端打开，消息已暂存。在电脑端<b>切走或关闭</b>该会话后会自动发出（已等待 {pending.waited || 0}s）；也可点「在副本继续」兜底。
          </div>
          <div className="lockactions">
            <button className="ghost" onClick={cancelQueue}>取消</button>
            <button className="ghost" onClick={retryNow}>立即重试</button>
            <button onClick={forkContinue}>在副本继续</button>
          </div>
        </div>
      )}

      {approval && (
        <div className="approvalbar">
          <div className="ab-msg">
            <b>需要批准</b> · {approval.method}
            <div className="ab-detail">{approvalDesc(approval.params)}</div>
          </div>
          <div className="ab-btns">
            <button onClick={() => decideApproval('acceptForSession')}>批准（本会话内）</button>
            <button className="ghost" onClick={() => decideApproval('declined')}>拒绝</button>
          </div>
        </div>
      )}

      <div className="composer" onDragOver={(e) => { if (e.dataTransfer?.files?.length) e.preventDefault(); }} onDrop={onDrop}>
        {attachments.length > 0 && (
          <div className="thumbs">
            {attachments.map((file, i) => (
              isImageAttachment(file) ? (
                <div className="thumb" key={i} title={file.name}>
                  <img src={file.dataUrl} alt={file.name} />
                  <button className="thumbx" title="移除" onClick={() => setAttachments((a) => a.filter((_, j) => j !== i))}>×</button>
                </div>
              ) : (
                <div className="filethumb" key={i} title={file.name}>
                  <span className="filetag">{fileExt(file.name)}</span>
                  <span className="filemeta"><b>{file.name}</b><small>{fmtBytes(file.size)}</small></span>
                  <button className="thumbx" title="移除" onClick={() => setAttachments((a) => a.filter((_, j) => j !== i))}>×</button>
                </div>
              )
            ))}
          </div>
        )}
        <div className="composerbar">
          <select className={model ? '' : 'ph'} value={model} onChange={(e) => setModel(e.target.value)} title="本会话使用的模型">
            <option value="">默认模型</option>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <select className="permsel" value={perm} onChange={(e) => changePerm(e.target.value)} title="本会话的权限模式，对后续回合生效">
            <option value="follow">跟随客户端</option>
            <option value="ask">询问批准</option>
            <option value="auto">自动批准</option>
            <option value="full">完全访问</option>
          </select>
          <button className="icon attach" title="添加文件" onClick={() => fileRef.current?.click()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="9" cy="10" r="1.6" /><path d="M3.5 17.5l5-5 4 4 3.5-3.5 4.5 4.5" /></svg>
          </button>
          <input ref={fileRef} type="file" multiple hidden
            onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
        </div>
        <div className="inputrow">
          <textarea rows={1} placeholder="给 Codex 发消息…（可粘贴或拖入文件）" value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={onPaste}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
          {running ? <button className="stop" onClick={stop}>停止</button> : <button onClick={send} disabled={!text.trim() && !attachments.length}>发送</button>}
        </div>
      </div>
    </div>
  );
}
