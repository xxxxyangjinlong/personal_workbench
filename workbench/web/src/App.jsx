import React, { useEffect, useState } from 'react';
import { api, getToken, setToken, clearToken } from './api';
import { connect, disconnect } from './events';
import Login from './components/Login.jsx';
import Home from './components/Home.jsx';
import Desktop from './components/Desktop.jsx';
import Sessions from './components/Sessions.jsx';
import ThreadView from './components/ThreadView.jsx';
import External from './components/External.jsx';
import ModuleView from './components/ModuleView.jsx';
import LinkView from './components/LinkView.jsx';

function useWide(query = '(min-width: 900px)') {
  const [wide, setWide] = useState(() => (typeof window !== 'undefined' ? window.matchMedia(query).matches : false));
  useEffect(() => {
    const m = window.matchMedia(query);
    const onChange = () => setWide(m.matches);
    m.addEventListener('change', onChange);
    setWide(m.matches);
    return () => m.removeEventListener('change', onChange);
  }, [query]);
  return wide;
}

export default function App() {
  const [token, setTok] = useState(getToken());
  const [view, setView] = useState(() => {
    try {
      const v = new URLSearchParams(location.search).get('view');
      if (v === 'codex') return { name: v };
    } catch {}
    return { name: 'home' };
  });
  const [models, setModels] = useState([]);
  const wide = useWide();

  // 自动跟随发版：页面自己加载的是哪个 bundle，就跟服务器当前的比；
  // 不一致说明跑的是旧代码（改了前端但页面没刷），自动刷新一次。
  useEffect(() => {
    if (!token) return undefined;
    const self = (document.querySelector('script[type="module"]')?.src || '').split('/').pop();
    if (!self || !self.startsWith('index-')) return undefined;
    let stopped = false;
    const check = async () => {
      try {
        const r = await fetch('/api/version', { headers: { Authorization: `Bearer ${token}` } });
        const d = await r.json();
        if (!stopped && d.v && d.v !== self) { stopped = true; location.reload(); }
      } catch { /* 网络抖动忽略 */ }
    };
    check();
    const t = setInterval(check, 60000);
    return () => clearInterval(t);
  }, [token]);

  useEffect(() => {
    if (!token) return;
    connect(token);
    fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }).catch(() => {});
  }, [token]);

  // 令牌失效（如服务端轮换后）：自动回到登录页
  useEffect(() => {
    const onUnauth = () => { disconnect(); setTok(''); };
    window.addEventListener('cm:unauthorized', onUnauth);
    return () => window.removeEventListener('cm:unauthorized', onUnauth);
  }, []);

  useEffect(() => {
    if (wide) return undefined;
    const onMessage = (event) => {
      if (event.origin !== location.origin || event.data?.type !== 'workbench:open-link') return;
      let url;
      try { url = new URL(String(event.data.url || '')); } catch { return; }
      if (!['http:', 'https:'].includes(url.protocol)) return;
      const link = { name: 'link', url: url.href, title: String(event.data.title || url.hostname || '内部链接') };
      setView((current) => ({ ...link, from: current }));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [wide]);

  useEffect(() => {
    if (!token) return;
    api.models().then((r) => setModels((r.data || []).filter((m) => !m.hidden))).catch(() => {});
  }, [token]);

  if (!token) return <Login onLogin={(t) => { setToken(t); setTok(t); }} />;

  const logout = () => { disconnect(); clearToken(); setTok(''); };
  const modelIds = models.map((m) => m.id);

  if (wide) return <div className="app"><Desktop models={modelIds} onLogout={logout} /></div>;

  return (
    <div className="app">
      {view.name === 'home' && (
        <Home
          onOpenCodex={() => setView({ name: 'codex' })}
          onOpenThread={(id) => setView({ name: 'thread', id, from: 'home' })}
          onOpenService={(s) => setView({ name: 'external', service: s })}
          onOpenModule={(module, page) => setView({ name: 'module', module, page })}
          onLogout={logout}
        />
      )}
      {view.name === 'codex' && (
        <Sessions onOpen={(id) => setView({ name: 'thread', id, from: 'codex' })} onBack={() => setView({ name: 'home' })} />
      )}
      {view.name === 'thread' && (
        <ThreadView
          id={view.id}
          models={modelIds}
          onBack={() => setView(view.from === 'home' ? { name: 'home' } : { name: 'codex' })}
          onOpenThread={(nid) => setView({ name: 'thread', id: nid, from: view.from || 'codex' })}
        />
      )}
      {view.name === 'external' && <External service={view.service} onBack={() => setView({ name: 'home' })} />}
      {view.name === 'module' && <ModuleView module={view.module} page={view.page} onBack={() => setView({ name: 'home' })} />}
      {view.name === 'link' && <LinkView url={view.url} title={view.title} onBack={() => setView(view.from || { name: 'home' })} />}
    </div>
  );
}
