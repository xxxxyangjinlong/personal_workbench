import React from 'react';
import Markdown from './Markdown.jsx';

const STATUS = {
  inProgress: { icon: '▶', cls: 'run', label: '进行中' },
  completed: { icon: '✓', cls: 'ok', label: '已完成' },
  failed: { icon: '✗', cls: 'err', label: '失败' },
  declined: { icon: '–', cls: 'skip', label: '已取消' },
  interrupted: { icon: '–', cls: 'skip', label: '已中断' },
};

function fmtMs(ms) {
  if (ms == null) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}秒`;
  const m = Math.floor(s / 60);
  return `${m}分${Math.round(s % 60)}秒`;
}

function outputText(output) {
  if (output == null) return '';
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output.map((o) => (typeof o === 'string' ? o : o?.text || '')).join('\n');
  }
  return JSON.stringify(output, null, 2);
}

function attachmentLabel(content) {
  if (content?.name) return content.name;
  if (content?.path) return String(content.path).split(/[\\/]/).pop();
  if (content?.url) return String(content.url).split('/').pop() || '附件';
  return content?.type || '附件';
}


// 平滑打字机：上游每 ~60ms 推一批（约 10 字），直接渲染会显得一段一段。
// 这里把「已到达文本」当作目标，逐帧追上去，视觉上就是连续流出。
function useSmoothText(target, enabled) {
  const [shown, setShown] = React.useState(target || '');
  const ref = React.useRef({ shown: target || '', target: target || '' });
  React.useEffect(() => {
    const st = ref.current;
    st.target = target || '';
    if (!enabled) { st.shown = st.target; setShown(st.target); return undefined; }
    if (st.target.length <= st.shown.length) { st.shown = st.target; setShown(st.target); return undefined; }
    let raf = 0;
    const step = () => {
      if (st.shown.length < st.target.length) {
        const gap = st.target.length - st.shown.length;
        st.shown = st.target.slice(0, st.shown.length + Math.max(1, Math.ceil(gap / 6)));
        setShown(st.shown);
        raf = requestAnimationFrame(step);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, enabled]);
  return shown;
}

function Item({ item }) {
  if (!item || !item.type) return null;

  if (item.type === 'userMessage') {
    const content = item.content || [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const attachments = content.filter((c) => c.type && !['text', 'skill'].includes(c.type));
    return (
      <div className="msg user">
        <Markdown text={text} />
        {attachments.length > 0 && (
          <div className="sentfiles">
            {attachments.map((file, i) => (
              <span className="sentfile" key={i} title={attachmentLabel(file)}>📎<span>{attachmentLabel(file)}</span></span>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (item.type === 'agentMessage') {
    return <AgentMessage text={item.text} streaming={item.status === 'inProgress' || !item.status} />;
  }

  if (item.type === 'reasoning') {
    const txt = (item.summary || []).join('\n') || (item.content || []).join('\n');
    if (!txt) return null;
    return (
      <details className="step">
        <summary><span className="step-ico think">✦</span>思考</summary>
        <pre className="out">{txt}</pre>
      </details>
    );
  }

  if (item.type === 'commandExecution') {
    const st = STATUS[item.status] || { icon: '·', cls: '', label: item.status };
    const meta = [fmtMs(item.durationMs), item.exitCode != null ? `退出码 ${item.exitCode}` : ''].filter(Boolean).join(' · ');
    return (
      <details className="step">
        <summary>
          <span className={`step-ico ${st.cls}`}>{st.icon}</span>
          <span className="cmd">{item.command}</span>
          <span className="meta">{meta}</span>
        </summary>
        {item.aggregatedOutput && <pre className="out">{item.aggregatedOutput}</pre>}
      </details>
    );
  }

  if (item.type === 'functionCallOutput') {
    const txt = outputText(item.output);
    if (!txt) return null;
    return (
      <details className="step">
        <summary><span className="step-ico ok">✓</span>{item.name || '输出'}</summary>
        <pre className="out">{txt}</pre>
      </details>
    );
  }

  if (item.type === 'plan') {
    return (
      <details className="step">
        <summary><span className="step-ico">☰</span>计划</summary>
        <pre className="out">{item.text}</pre>
      </details>
    );
  }

  if (item.type === 'fileChange') {
    const st = STATUS[item.status] || { icon: '·', cls: '' };
    return (
      <details className="step">
        <summary><span className={`step-ico ${st.cls}`}>{st.icon}</span>修改文件 ({item.changes?.length || 0})</summary>
        <pre className="out">{(item.changes || []).map((c) => c.path || c.file || JSON.stringify(c)).join('\n')}</pre>
      </details>
    );
  }

  if (item.type === 'mcpToolCall') {
    const st = STATUS[item.status] || { icon: '·', cls: '' };
    return (
      <details className="step">
        <summary><span className={`step-ico ${st.cls}`}>{st.icon}</span>{item.server} · {item.tool}</summary>
        <pre className="out">{JSON.stringify(item.arguments ?? item.result ?? {}, null, 2)}</pre>
      </details>
    );
  }

  if (item.type === 'webSearch') {
    return <div className="step-line">🔍 搜索 {item.query || ''}</div>;
  }

  return <div className="step-line">{item.type}</div>;
}

// 只有该条内容变了才重绘：流式输出时每秒十几次增量，不会连累同会话的其他条目。
export default React.memo(Item);

// 流式回答：打字机平滑 + 完成后直接显示最终文本
function AgentMessage({ text, streaming }) {
  const shown = useSmoothText(text || '', !!streaming);
  return <div className="msg agent"><Markdown text={streaming ? shown : text} /></div>;
}
