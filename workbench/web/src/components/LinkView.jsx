import React from 'react';

export default function LinkView({ url, title, onBack, embedded = false }) {
  const frame = url
    ? <iframe className="termframe" src={url} title={title || '内部链接'} />
    : <div className="empty">链接地址无效</div>;

  if (embedded) return <div className="page terminal">{frame}</div>;

  return (
    <div className="page terminal">
      <header className="topbar">
        <button className="icon" onClick={onBack}>←</button>
        <span className="title small">{title || '内部链接'}</span>
        <div className="spacer" />
      </header>
      {frame}
    </div>
  );
}
