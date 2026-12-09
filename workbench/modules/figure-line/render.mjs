#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PLAYWRIGHT_FALLBACK = '/Users/yangjinlong/.npm/_npx/e41f203b7505f1fb/node_modules/playwright';
const CHROME_FALLBACK = '/Users/yangjinlong/Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

function loadPlaywright() {
  try { return require('playwright'); } catch { return require(PLAYWRIGHT_FALLBACK); }
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function typeClass(type) {
  return ['cover', 'scene', 'quote', 'coda'].includes(type) ? type : 'scene';
}

function cardHtml(card, index, total, theme) {
  const type = typeClass(card.type);
  const kicker = esc(card.kicker || `PEOPLE ${String(index).padStart(2, '0')}/${String(total).padStart(2, '0')}`);
  const eyebrow = esc(card.eyebrow || '');
  const title = esc(card.title || '');
  const subtitle = esc(card.subtitle || '');
  const body = esc(card.body || '');
  const quote = esc(card.quote || '');
  const source = esc(card.source || '');
  const footer = esc(card.footer || '中国人物线');
  const titleLength = Array.from(String(card.title || '')).length;
  const coverSize = type === 'cover' && titleLength ? Math.max(62, Math.min(100, Math.floor(842 / titleLength))) : null;
  return `<section class="card ${type} theme-${esc(theme)}" id="card-${index}">
    <div class="grain"></div>
    <div class="frame"></div>
    <header class="top"><span>${kicker}</span><span class="seal">人物线</span></header>
    <div class="main">
      ${eyebrow ? `<div class="eyebrow">${eyebrow}</div>` : ''}
      ${quote ? `<blockquote>“${quote}”${source ? `<cite>${source}</cite>` : ''}</blockquote>` : ''}
      ${title ? `<h1${coverSize ? ` style="font-size:${coverSize}px"` : ''}>${title}</h1>` : ''}
      ${subtitle ? `<p class="subtitle">${subtitle}</p>` : ''}
      ${body ? `<p class="body">${body}</p>` : ''}
    </div>
    <footer><span>${footer}</span><span class="page">${String(index).padStart(2, '0')}</span></footer>
  </section>`;
}

function htmlFor(payload) {
  const cards = payload.cards || [];
  const theme = payload.theme || 'paper';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box} html,body{margin:0;padding:0;background:#ddd7ca}
    body{font-family:"Songti SC","STSong","Noto Serif CJK SC",serif;-webkit-font-smoothing:antialiased}
    .card{position:relative;width:1080px;height:1440px;overflow:hidden;padding:78px 82px 66px;display:flex;flex-direction:column;
      color:#251f18;background:radial-gradient(120% 90% at 12% 0%,#f3ecdc 0%,#e6dbc5 48%,#d8c7aa 100%)}
    .card::before{content:"";position:absolute;inset:0;background:
      radial-gradient(circle at 77% 18%,rgba(255,255,255,.58),transparent 28%),
      linear-gradient(112deg,transparent 0 58%,rgba(89,67,40,.07) 58.2% 58.7%,transparent 59%),
      radial-gradient(ellipse at 75% 80%,rgba(120,84,42,.13),transparent 42%)}
    .theme-night{color:#ece4d2;background:radial-gradient(110% 80% at 76% 8%,#243246 0%,#141b28 52%,#090c12 100%)}
    .theme-night::before{opacity:.48;background:radial-gradient(circle at 82% 15%,rgba(208,185,136,.19),transparent 21%),linear-gradient(105deg,transparent 0 64%,rgba(255,255,255,.05) 64.2% 64.5%,transparent 64.8%)}
    .theme-red{color:#f0e6d4;background:radial-gradient(120% 90% at 20% 0%,#7c2c25 0%,#4b1c1a 54%,#241111 100%)}
    .theme-red::before{opacity:.35;background:radial-gradient(circle at 80% 16%,rgba(255,213,165,.24),transparent 24%),linear-gradient(90deg,transparent 57%,rgba(0,0,0,.35) 57.3% 58%,transparent 58.3%)}
    .grain{position:absolute;inset:0;opacity:.17;mix-blend-mode:multiply;background-image:repeating-radial-gradient(circle at 0 0,rgba(40,30,20,.32) 0 1px,transparent 1px 4px);background-size:9px 9px}
    .theme-night .grain,.theme-red .grain{mix-blend-mode:screen;opacity:.075}
    .frame{position:absolute;inset:34px;border:1px solid rgba(72,52,32,.3);pointer-events:none}
    .theme-night .frame,.theme-red .frame{border-color:rgba(232,214,174,.27)}
    .top,.bottom,header,footer{position:relative;z-index:2}
    header{display:flex;justify-content:space-between;align-items:flex-start;color:inherit;opacity:.72;font:500 24px/1.4 "PingFang SC",sans-serif;letter-spacing:.13em}
    .seal{display:flex;align-items:center;justify-content:center;width:76px;height:76px;border:2px solid currentColor;font:600 15px/1.25 "Songti SC",serif;letter-spacing:.14em;text-align:center;opacity:.72;transform:rotate(2deg)}
    .main{position:relative;z-index:2;display:flex;flex:1;flex-direction:column;justify-content:flex-end;padding:48px 0 126px}
    .eyebrow{font:500 28px/1.5 "PingFang SC",sans-serif;letter-spacing:.12em;opacity:.62;margin-bottom:28px}
    h1{margin:0;font-size:82px;line-height:1.24;font-weight:600;letter-spacing:.018em;max-width:900px;text-wrap:balance}
    .cover h1{font-size:92px;line-height:1.18;letter-spacing:.012em}
    .subtitle{font:400 32px/1.75 "PingFang SC","Songti SC",sans-serif;opacity:.72;margin:38px 0 0;max-width:780px;letter-spacing:.025em}
    .body{font:400 34px/1.86 "Songti SC","STSong",serif;opacity:.8;margin:40px 0 0;max-width:830px;letter-spacing:.025em}
    blockquote{margin:0;font-size:66px;line-height:1.56;font-weight:500;letter-spacing:.025em;max-width:900px}
    blockquote cite{display:block;margin-top:28px;font:400 25px/1.5 "PingFang SC",sans-serif;font-style:normal;opacity:.56;letter-spacing:.04em}
    footer{display:flex;justify-content:space-between;align-items:flex-end;color:inherit;opacity:.55;font:500 23px/1.4 "PingFang SC",sans-serif;letter-spacing:.1em}
    .page{font-family:"Times New Roman",serif;font-size:30px;letter-spacing:.06em}
    .cover .main{justify-content:flex-end;padding-bottom:126px}
    .quote .main,.coda .main{justify-content:flex-end;padding-bottom:126px}
    .coda .body,.quote .body{opacity:.9}
  </style></head><body>${cards.map((card, i) => cardHtml(card, i + 1, cards.length, payload.theme)).join('')}</body></html>`;
}

async function main() {
  const dir = path.resolve(process.argv[2] || '.');
  const manifest = path.join(dir, 'publish.json');
  if (!existsSync(manifest)) throw new Error(`找不到 ${manifest}`);
  const payload = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!Array.isArray(payload.cards) || payload.cards.length < 2 || payload.cards.length > 3) {
    throw new Error('publish.json 的 cards 必须是 2–3 张');
  }
  const imageDir = path.join(dir, 'images');
  mkdirSync(imageDir, { recursive: true });
  writeFileSync(path.join(dir, 'cards.html'), htmlFor(payload));

  const { chromium } = loadPlaywright();
  const executablePath = existsSync(CHROME_FALLBACK) ? CHROME_FALLBACK : undefined;
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1080, height: 1440 }, deviceScaleFactor: 1 });
  await page.goto(`file://${path.join(dir, 'cards.html')}`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const files = [];
  for (let i = 1; i <= payload.cards.length; i++) {
    const file = path.join(imageDir, `${String(i).padStart(2, '0')}.png`);
    await page.locator(`#card-${i}`).screenshot({ path: file });
    if (!existsSync(file)) throw new Error(`第 ${i} 张图片生成失败`);
    files.push(file);
  }
  await browser.close();
  console.log(JSON.stringify({ ok: true, images: files, width: 1080, height: 1440 }, null, 2));
}

main().catch((err) => { console.error(err.stack || err.message || String(err)); process.exit(1); });
