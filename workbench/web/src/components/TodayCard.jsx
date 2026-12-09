import React, { useEffect, useState } from 'react';
import { api } from '../api';

function hhmm(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    : `${d.getMonth() + 1}/${d.getDate()}`;
}
// 「今日一屏」：今天的会话活动、token 用量和机器状态
export default function TodayCard({ onOpenThread, onOpenCodex }) {
  const [d, setD] = useState(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.today().then((r) => { if (alive) setD(r); }).catch(() => {});
    load();
    const iv = setInterval(load, 60000);
    return () => { alive = false; clearInterval(iv); };
  }, []);
  if (!d) return null;

  const t = d.threads || {};
  const s = d.system || {};
  const runningItem = (t.items || []).find((i) => i.running);
  const tokens = d.tokens?.today || 0;
  const lastItem = (t.items || [])[0];

  return (
    <div className="tdy">
      <div className="tdy-head">今日<span className="tdy-date">{(d.date || '').slice(5).replace('-', '/')} {d.week}</span></div>

      <div className="tdy-row clickable" onClick={() => (runningItem ? onOpenThread(runningItem.id) : onOpenCodex && onOpenCodex())}>
        <span>💬</span>
        <span>会话 <b>{t.active || 0}</b> 个活跃{t.running ? ` · ${t.running} 运行中` : ''}</span>
        <span className="tdy-sub">{lastItem ? `最近 ${hhmm(lastItem.updatedAt)}` : '今天还没有'}</span>
        <span className="chev">›</span>
      </div>

      {tokens > 0 && (
        <div className="tdy-row">
          <span>⚡</span>
          <span>Tokens <b>{tokens.toLocaleString()}</b>（今日累计）</span>
        </div>
      )}

      {(s.disk || s.memFreePct != null) && (
        <div className="tdy-row tdy-sub">
          <span>🖥</span>
          <span>
            {s.disk ? `磁盘 ${s.disk.usedPct}%（剩 ${s.disk.freeGb}G）· ` : ''}
            {s.memFreePct != null ? `内存可用 ${s.memFreePct}% · ` : ''}负载 {s.load1}
          </span>
        </div>
      )}
    </div>
  );
}
