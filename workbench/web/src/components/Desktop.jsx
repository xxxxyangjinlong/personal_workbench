import React, { useEffect, useState, useCallback } from 'react';
import { api } from '../api';
import { subscribe } from '../events';
import ThreadView from './ThreadView.jsx';
import External from './External.jsx';
import LinkView from './LinkView.jsx';
import ProjectDialog from './ProjectDialog';
import TodayCard from './TodayCard';

function relTime(sec) {
  if (!sec) return '';
  const d = Date.now() / 1000 - sec;
  if (d < 60) return '刚刚';
  if (d < 3600) return `${Math.floor(d / 60)} 分钟`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天`;
  const dt = new Date(sec * 1000);
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}

function groupByProject(projects, threads, keepEmpty) {
  const groups = projects.map((p) => ({ id: p.id, name: p.name, roots: (p.roots || []).map((r) => r.path), threads: [] }));
  const ungrouped = { id: '__none', name: '未归类', roots: [], threads: [] };
  for (const t of threads) {
    const cwd = t.cwd || '';
    const g = groups.find((gr) => gr.roots.some((r) => cwd === r || cwd.startsWith(r + '/')));
    (g || ungrouped).threads.push(t);
  }
  return [
    ...(keepEmpty ? groups : groups.filter((g) => g.threads.length)),
    ...(ungrouped.threads.length ? [ungrouped] : []),
  ];
}

function greeting() {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function Overview({ threads, running, services, pinned, recent, modules, onPick }) {
  const runningCount = (running || []).length;
  const online = services.filter((s) => s.online).length;
  const dateStr = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  return (
    <div className="dhome">
      <div className="dhero2">
        <div className="dhero2-l">
          <div className="dhero2-hi">{greeting()}，欢迎回来</div>
          <div className="dhero2-title">桌面工作台</div>
          <div className="dhero2-sub">本机 Codex 会话 · 数据查询 · 服务器终端，一处直达</div>
        </div>
        <div className="dhero2-r">
          <div className="dhero2-date">{dateStr}</div>
          <div className="dhero2-live">
            <i className={`stdot ${runningCount > 0 ? 'run' : 'on'}`} />
            {runningCount > 0 ? `${runningCount} 个任务运行中` : '当前空闲'}
          </div>
        </div>
      </div>

      <div className="dstats">
        <div className="dstat">
          <div className="dstat-ico blue">💬</div>
          <div>
            <div className="dstat-num">{threads}</div>
            <div className="dstat-lbl">会话总数</div>
          </div>
        </div>
        <div className="dstat">
          <div className="dstat-ico gold">⚡</div>
          <div>
            <div className="dstat-num">{runningCount}</div>
            <div className="dstat-lbl">运行中</div>
          </div>
        </div>
        <div className="dstat">
          <div className="dstat-ico green">✅</div>
          <div>
            <div className="dstat-num">{online}<span className="dstat-den">/{services.length}</span></div>
            <div className="dstat-lbl">服务在线</div>
          </div>
        </div>
      </div>

      <TodayCard
        onOpenThread={(id) => onPick({ type: 'thread', id })}
      />

      <div className="dsec-title">快捷入口</div>
      <div className="dquick">
        {(modules || []).filter((m) => m.enabled).map((m) => (
          <button key={m.id} className="dquickcard" onClick={() => onPick({ type: 'module', id: m.id, title: m.name })}>
            <span className="dq-ico">{m.icon}</span>
            <span className="dq-body">
              <span className="dq-name">{m.name}</span>
              <span className="dq-sub">{m.description || '模块功能'}{m.online === false ? ' · 离线' : ''}</span>
            </span>
            <span className="dq-go">→</span>
          </button>
        ))}
        {pinned.map((p) => (
          <button key={p.threadId} className="dquickcard" onClick={() => onPick({ type: 'thread', id: p.threadId })}>
            <span className="dq-ico">🚀</span>
            <span className="dq-body">
              <span className="dq-name">{p.label}</span>
              <span className="dq-sub">直达会话</span>
            </span>
            <span className="dq-go">→</span>
          </button>
        ))}
        {services.map((s) => (
          <button key={s.id} className="dquickcard" onClick={() => onPick({ type: 'external', service: s })}>
            <span className="dq-ico">{s.id === 'shell' ? '🖥️' : '🗄️'}</span>
            <span className="dq-body">
              <span className="dq-name">{s.label}</span>
              <span className="dq-sub"><i className={`stdot ${s.online ? 'on' : 'off'}`} />{s.online ? '在线' : '离线'} · 端口 {s.port}</span>
            </span>
            <span className="dq-go">→</span>
          </button>
        ))}
      </div>

      {recent.length > 0 && (
        <>
          <div className="dsec-title">最近会话</div>
          <div className="drecent">
            {recent.map((t) => (
              <button key={t.id} className="drec" onClick={() => onPick({ type: 'thread', id: t.id })}>
                <span className="drec-name">{t.name || (t.preview || '').slice(0, 40) || '(无标题)'}</span>
                <span className="drec-proj">{(t.cwd || '').split('/').pop()}</span>
                <span className="spacer" />
                {running.includes(t.id)
                  ? <span className="stdot run" />
                  : <span className="drec-time">{relTime(t.updatedAt || t.recencyAt || t.createdAt)}</span>}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function BoardLane({ tone, label, count, empty, children }) {
  return (
    <section className={`boardlane ${tone}`}>
      <div className="boardlane-head">
        <i />
        <span>{label}</span>
        <b>{count}</b>
      </div>
      <div className="boardlane-body">
        {count ? children : <div className="boardempty">{empty}</div>}
      </div>
    </section>
  );
}

function RightBoard({ threads, running, modules, services, onPick }) {
  const runningSet = new Set(running);
  const pageModules = modules.filter((m) => m.enabled && m.pages?.length);
  const runningThreads = threads.filter((t) => runningSet.has(t.id)).slice(0, 5);
  const waitingThreads = threads.filter((t) => {
    const flags = t.status?.type === 'active' ? (t.status.activeFlags || []) : [];
    return flags.length > 0;
  }).slice(0, 5);
  const recentThreads = threads.filter((t) => !runningSet.has(t.id)).slice(0, 5);
  const online = services.filter((s) => s.online).length;
  const totalServices = services.length + modules.length;
  const onlineTotal = online + modules.filter((m) => m.online !== false).length;
  const health = totalServices ? Math.round((onlineTotal / totalServices) * 100) : 100;

  const threadCard = (t, tone = '') => (
    <button key={t.id} className={`boardcard ${tone}`} onClick={() => onPick({ type: 'thread', id: t.id })}>
      <span className="bc-title">{t.name || (t.preview || '').slice(0, 40) || '(无标题)'}</span>
      <span className="bc-meta">
        <span>{(t.cwd || '').split('/').filter(Boolean).pop() || '会话'}</span>
        <span>{relTime(t.updatedAt || t.recencyAt || t.createdAt)}</span>
      </span>
    </button>
  );

  return (
    <aside className="deskboard">
      <header className="boardhead">
        <div>
          <small>WORKBENCH</small>
          <h2>看板</h2>
        </div>
        <span className="boardlive"><i /> 运行中 {runningThreads.length}</span>
      </header>

      <section className="boardoverview">
        <div className="bo-title"><span>工作台概览</span><b>{threads.length + totalServices} 项</b></div>
        <div className="bo-progress"><i style={{ width: `${health}%` }} /></div>
        <div className="bo-row"><span><i className="bo-dot idle" />待处理 <b>{waitingThreads.length}</b></span><span><i className="bo-dot run" />进行中 <b>{runningThreads.length}</b></span></div>
        <div className="bo-row"><span><i className="bo-dot ok" />服务在线 <b>{onlineTotal}/{totalServices}</b></span><span className="bo-pct">{health}%</span></div>
      </section>

      <div className="boardlanes">
        <BoardLane tone="run" label="进行中" count={runningThreads.length} empty="暂无运行任务">
          {runningThreads.map((t) => threadCard(t, 'running'))}
        </BoardLane>
        <BoardLane tone="wait" label="待确认" count={waitingThreads.length} empty="暂无待确认项">
          {waitingThreads.map((t) => threadCard(t, 'waiting'))}
        </BoardLane>
        <BoardLane tone="done" label="最近" count={recentThreads.length} empty="暂无最近会话">
          {recentThreads.map((t) => threadCard(t))}
        </BoardLane>
      </div>

      <section className="boardtools">
        <div className="bt-title">快捷入口</div>
        <div className="bt-grid">
          {pageModules.slice(0, 4).map((m) => (
            <button key={m.id} className="boardtool" onClick={() => onPick({ type: 'module', id: m.id, title: m.name })}>
              <span>{m.icon}</span><b>{m.name}</b>
            </button>
          ))}
          {services.slice(0, 2).map((s) => (
            <button key={s.id} className="boardtool" onClick={() => onPick({ type: 'external', service: s })}>
              <span>{s.id === 'shell' ? '⌘' : '▦'}</span><b>{s.label}</b><i className={`stdot ${s.online ? 'on' : 'off'}`} />
            </button>
          ))}
        </div>
      </section>
    </aside>
  );
}

export default function Desktop({ models, onLogout }) {
  const [services, setServices] = useState([]);
  const [pinned, setPinned] = useState([]);
  const [modules, setModules] = useState([]);
  const [projects, setProjects] = useState([]);
  const [threads, setThreads] = useState([]);
  const [running, setRunning] = useState([]);
  const [q, setQ] = useState('');
  const [projEdit, setProjEdit] = useState(null); // null | {} 新建 | { project } 编辑
  const [tabs, setTabs] = useState([]);      // [{ key, type, id?, service?, url?, title }]
  const [active, setActive] = useState(null); // 当前标签 key；null = 首页概览

  const refresh = useCallback(() => {
    api.services().then((r) => { setServices(r.services || []); setPinned(r.pinned || []); setRunning(r.running || []); }).catch(() => {});
    api.projects().then((r) => setProjects(r.data || [])).catch(() => {});
    api.modules().then((r) => setModules((r.modules || []).filter((m) => m.enabled))).catch(() => {});
    api.threads('?limit=200').then((r) => setThreads(r.data || [])).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      api.running().then((r) => setRunning(r.running || [])).catch(() => {});
    }, 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  // 项目增删改（含电脑端操作）时自动刷新
  useEffect(() => subscribe((m) => { if (m.method === 'project/changed' || m.method === '__connected') refresh(); }), [refresh]);

  function titleFor(item) {
    if (item.type === 'external') return item.service?.label || '服务';
    if (item.type === 'module') return item.title || '模块';
    if (item.type === 'link') return item.title || '内部链接';
    const t = threads.find((x) => x.id === item.id);
    return t ? (t.name || (t.preview || '').slice(0, 24) || '会话') : '会话';
  }
  function open(item) {
    const key = item.type === 'thread' ? `thread:${item.id}`
      : item.type === 'module' ? `module:${item.id}`
      : item.type === 'link' ? `link:${item.url}`
      : `svc:${item.service.id}`;
    setTabs((prev) => (prev.some((t) => t.key === key) ? prev : [...prev, { key, ...item, title: titleFor(item) }]));
    setActive(key);
  }
  function closeTab(key) {
    const idx = tabs.findIndex((t) => t.key === key);
    const next = tabs.filter((t) => t.key !== key);
    setTabs(next);
    if (active === key) {
      const nb = next[idx] || next[idx - 1] || null;
      setActive(nb ? nb.key : null);
    }
  }
  // 模块页是 iframe：页面内的返回按钮关闭标签，链接条目则打开新的工作台标签。
  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== location.origin) return;
      if (event.data?.type === 'workbench:open-link') {
        let url;
        try { url = new URL(String(event.data.url || '')); } catch { return; }
        if (!['http:', 'https:'].includes(url.protocol)) return;
        open({ type: 'link', url: url.href, title: String(event.data.title || url.hostname || '内部链接') });
        return;
      }
      if (event.data?.type !== 'workbench:back') return;
      const id = String(event.data.id || '');
      const key = id ? `module:${id}` : active;
      if (key) closeTab(key);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [active, closeTab]);
  // 会话改名后同步标签标题
  useEffect(() => {
    setTabs((prev) => prev.map((t) => (t.type === 'thread' ? { ...t, title: titleFor(t) } : t)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads]);

  async function newThread(root) {
    try {
      const r = await api.createThread(root ? { cwd: root } : {});
      refresh();
      open({ type: 'thread', id: r.thread.id });
    } catch (e) { window.alert('新建会话失败：' + e.message); }
  }

  const filtered = q
    ? threads.filter((t) => ((t.name || '') + (t.preview || '') + (t.cwd || '')).toLowerCase().includes(q.toLowerCase()))
    : threads;
  const groups = groupByProject(projects, filtered, !q);
  const tab = tabs.find((t) => t.key === active) || null;

  return (
    <div className="desk">
      <aside className="deskside">
        <div className="dbrand" onClick={() => setActive(null)} title="回到概览">
          <span className="brandmark">W</span>
          <span className="dbrand-copy"><b>个人工作台</b><small>Personal OS</small></span>
        </div>

        <div className="dnav">
          {modules.map((m) => (
            <button key={m.id} className={`dnavitem ${active === `module:${m.id}` ? 'on' : ''}`}
              onClick={() => open({ type: 'module', id: m.id, title: m.name })}>
              <span className="di">{m.icon}</span>
              <span className="dlbl">{m.name}</span>
            </button>
          ))}
          {pinned.map((p) => (
            <button key={p.threadId} className={`dnavitem ${active === `thread:${p.threadId}` ? 'on' : ''}`}
              onClick={() => open({ type: 'thread', id: p.threadId })}>
              <span className="di">🚀</span>
              <span className="dlbl">{p.label}</span>
            </button>
          ))}
          {services.map((s) => (
            <button key={s.id} className={`dnavitem ${active === `svc:${s.id}` ? 'on' : ''}`}
              onClick={() => open({ type: 'external', service: s })}>
              <span className="di">{s.id === 'shell' ? '🖥️' : '🗄️'}</span>
              <span className="dlbl">{s.label}</span>
              <i className={`stdot ${s.online ? 'on' : 'off'}`} />
            </button>
          ))}
        </div>

        <div className="dsearch">
          <input placeholder="搜索会话…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>

        <div className="dlisthead dlisthead-row">
          <span>Codex 会话</span>
          <span className="spacer" />
          <button className="dprojadd" title="新建项目" onClick={() => setProjEdit({})}>＋ 项目</button>
        </div>
        <div className="dlist">
          {groups.map((g) => (
            <div key={g.id} className="dgroup">
              <div className="dgrouphead">
                <span className="dname">{g.name}</span>
                <span className="dcount">{g.threads.length}</span>
                <span className="spacer" />
                {g.id !== '__none' && (
                  <button className="dadd" title="编辑项目" onClick={() => setProjEdit({ project: projects.find((p) => p.id === g.id) })}>✎</button>
                )}
                <button className="dadd" title="在该项目新建会话" onClick={() => newThread(g.roots[0])}>＋</button>
              </div>
              {g.threads.length === 0 && <div className="dempty">暂无会话</div>}
              {g.threads.map((t) => (
                <button key={t.id} className={`dthread ${active === `thread:${t.id}` ? 'on' : ''}`}
                  onClick={() => open({ type: 'thread', id: t.id })}>
                  <span className="dtname">{t.name || (t.preview || '').slice(0, 30) || '(无标题)'}</span>
                  {running.includes(t.id)
                    ? <span className="stdot run" />
                    : <span className="dttime">{relTime(t.updatedAt || t.recencyAt || t.createdAt)}</span>}
                </button>
              ))}
            </div>
          ))}
        </div>

        <div className="dfoot">
          <span className="muted">{threads.length} 个会话{running.length ? ` · ${running.length} 运行中` : ''}</span>
          <span className="spacer" />
          <button className="ghost" onClick={onLogout}>退出</button>
        </div>
      </aside>

      <main className="deskmain">
        {tabs.length > 0 && (
          <div className="tabbar">
            {tabs.map((t) => (
              <div key={t.key} className={`tab ${t.key === active ? 'on' : ''}`} onClick={() => setActive(t.key)} title={t.title}>
                {t.type === 'thread' && running.includes(t.id) && <span className="stdot run" />}
                <span className="tabtitle">{t.title}</span>
                <button className="tabx" title="关闭" onClick={(e) => { e.stopPropagation(); closeTab(t.key); }}>×</button>
              </div>
            ))}
          </div>
        )}
        <div className="tabbody">
          {!tab && (
            <Overview threads={threads.length} running={running} services={services}
              pinned={pinned} recent={threads.slice(0, 6)} modules={modules} onPick={open} />
          )}
          {tabs.map((t) => (
            <div key={t.key} className="tabpane" style={{ display: t.key === active ? 'flex' : 'none' }}>
              {t.type === 'thread'
                ? <ThreadView id={t.id} models={models} active={t.key === active} onBack={() => closeTab(t.key)}
                    onOpenThread={(id) => open({ type: 'thread', id })} />
                : t.type === 'module'
                ? <iframe src={`/m/${t.id}/page`} title={t.title} style={{ flex: 1, border: 0, width: '100%', background: 'var(--bg)' }} />
                : t.type === 'link'
                ? <LinkView url={t.url} title={t.title} embedded />
                : <External service={t.service} onBack={() => closeTab(t.key)} />}
            </div>
          ))}
        </div>
      </main>
      <RightBoard threads={threads} running={running} modules={modules} services={services} onPick={open} />
      {projEdit && (
        <ProjectDialog
          project={projEdit.project || null}
          cwds={[...new Set(threads.map((t) => t.cwd).filter(Boolean))]}
          onClose={() => setProjEdit(null)}
          onSaved={refresh}
        />
      )}
    </div>
  );
}
