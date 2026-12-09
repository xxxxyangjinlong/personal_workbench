import React from 'react';

export default function ModuleView({ module, page, onBack }) {
  return (
    <div className="page terminal">
      <header className="topbar">
        <button className="icon" onClick={onBack}>←</button>
        <span className="title small">{page?.title || module?.name || '模块'}</span>
        <div className="spacer" />
        {page?.url && <a className="btnlink" href={page.url} target="_blank" rel="noreferrer">新窗口</a>}
      </header>
      {page?.url
        ? <iframe className="termframe" src={page.url} title={page.title || module?.name || '模块'} />
        : <div className="empty">该模块没有可用页面</div>}
    </div>
  );
}
