import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkXhsLogin, findRecentPublishedNote, publishToXhs, xhsConfig } from './xhs-publish.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const WORK_ROOT = process.env.FIGURE_WORK_ROOT || path.join(HOME, 'workProjects');
const DRAFT_ROOT = process.env.FIGURE_DRAFT_ROOT || path.join(WORK_ROOT, '人物线-日更');
const DATA_DIR = process.env.FIGURE_DATA_DIR || path.join(WORK_ROOT, 'personal-workbench', 'workbench', 'data', 'modules', 'figure-line');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const TOPICS_FILE = process.env.FIGURE_TOPICS_FILE || path.join(WORK_ROOT, '中国人物线-10期选题表.md');
const RENDERER = path.join(__dirname, 'render.mjs');
const DRAFT_DEADLINE_MINUTES = 25;
const PUBLISH_RETRY_MINUTES = 3;
const PUBLISH_LOCK_MINUTES = 15;
const FIGURE_MODEL = process.env.FIGURE_MODEL || '';

let publishInFlight = false;

const pad = (n) => String(n).padStart(2, '0');
export const dateKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function loadJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

function saveJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function initialState() {
  return {
    version: 1,
    createdAt: Date.now(),
    published: [
      { index: 1, person: '曹操', date: '2026-11-19', noteId: '6afefda1000000002501171b', status: 'published' },
      { index: 2, person: '苏轼', date: '2026-11-20', noteId: '6aff02df0000000025012a38', status: 'scheduled' },
    ],
    current: null,
    history: [],
  };
}

function loadState() {
  const state = loadJson(STATE_FILE, null);
  if (state) return state;
  const seeded = initialState();
  saveJson(STATE_FILE, seeded);
  return seeded;
}

function saveState(state) {
  saveJson(STATE_FILE, state);
}

function readTopics() {
  try {
    return readFileSync(TOPICS_FILE, 'utf8').split('\n').flatMap((line) => {
      if (!/^\|\s*\d{1,2}\s*\|/.test(line)) return [];
      const cells = line.split('|').map((s) => s.trim());
      const index = Number(cells[1]);
      const person = cells[2];
      const hook = cells[3];
      return Number.isInteger(index) && person ? [{ index, person, hook }] : [];
    });
  } catch { return []; }
}

function nextTopic(state) {
  const topics = readTopics();
  const finished = new Set((state.published || []).map((item) => Number(item.index)).filter(Number.isInteger));
  return topics.find((topic) => !finished.has(topic.index)) || null;
}

function scheduledPostToday(state) {
  const today = dateKey();
  return (state.published || []).find((item) => item.status === 'scheduled' && item.date === today) || null;
}

function draftDir(topic, date) {
  return path.join(DRAFT_ROOT, `${date}-${pad(topic.index)}-${topic.person}`);
}

function manifestPath(current) { return path.join(current.dir, 'publish.json'); }
function readyPath(current) { return path.join(current.dir, 'ready.json'); }
function publishedPath(current) { return path.join(current.dir, 'published.json'); }
function publishErrorPath(current) { return path.join(current.dir, 'publish-error.json'); }
function imagesDir(current) { return path.join(current.dir, 'images'); }

function pngSize(file) {
  try {
    const data = readFileSync(file);
    if (data.length < 24 || data.toString('ascii', 1, 4) !== 'PNG') return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  } catch { return null; }
}

function readPublished(current) {
  const value = loadJson(publishedPath(current), null);
  return value && value.status === 'published' ? value : null;
}

function validateForPublish(manifest) {
  const errors = [];
  if (!manifest) return { ok: false, errors: ['publish.json 尚未生成或内容不完整'] };
  const titleLength = Array.from(String(manifest.title || '')).length;
  if (!titleLength) errors.push('缺少标题');
  if (titleLength > 20) errors.push(`标题 ${titleLength} 字，超过小红书 20 字上限`);
  if (manifest.charCount < 500) errors.push(`正文只有 ${manifest.charCount} 字，篇幅不足`);
  if (manifest.charCount > 1000) errors.push(`正文 ${manifest.charCount} 字，超过 1000 字上限`);
  if (!Array.isArray(manifest.images) || manifest.images.length !== 3) {
    errors.push(`图片必须正好 3 张，当前 ${manifest.images?.length || 0} 张`);
  }
  for (const file of manifest.images || []) {
    if (!existsSync(file)) {
      errors.push(`图片不存在：${path.basename(file)}`);
      continue;
    }
    const size = pngSize(file);
    if (!size || size.width !== 1080 || size.height !== 1440) {
      errors.push(`图片尺寸不对：${path.basename(file)} 需要 1080×1440`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function applyPublished(state, current, published) {
  current.status = 'published';
  current.publishedAt = published.publishedAt;
  current.noteId = published.noteId || '';
  current.noteUrl = published.url || '';
  current.visibility = published.visibility;
  current.publishError = '';
  current.nextPublishAttemptAt = null;
  const record = {
    index: current.index,
    person: current.person,
    date: current.date,
    wroteAt: current.startedAt,
    status: 'published',
    publishedAt: published.publishedAt,
    visibility: published.visibility || '公开可见',
    noteId: published.noteId || '',
    url: published.url || '',
    automatic: true,
  };
  state.published = [
    ...(state.published || []).filter((item) => Number(item.index) !== Number(current.index)),
    record,
  ].sort((a, b) => Number(a.index) - Number(b.index));
  const last = (state.history || []).at(-1);
  if (!(last?.event === 'published' && Number(last?.index) === Number(current.index))) {
    state.history = [...(state.history || []).slice(-99), {
      date: current.date,
      index: current.index,
      person: current.person,
      event: 'published',
      noteId: published.noteId || '',
      at: Date.now(),
    }];
  }
}

function parseManifest(current) {
  const file = manifestPath(current);
  if (!existsSync(file)) return null;
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (!manifest.title || !manifest.content || !Array.isArray(manifest.images) || manifest.images.length < 2 || manifest.images.length > 3) return null;
    const images = manifest.images.map((name) => path.isAbsolute(name) ? name : path.join(current.dir, name));
    if (images.some((file) => !existsSync(file))) return null;
    const cardText = (manifest.cards || []).map((card) => [
      card.kicker, card.eyebrow, card.title, card.subtitle, card.body, card.quote, card.source, card.footer,
    ].filter(Boolean).join('')).join('');
    return {
      ...manifest,
      images,
      charCount: Array.from(String(manifest.content)).length,
      storyCharCount: Array.from(String(manifest.content) + cardText).length,
    };
  } catch { return null; }
}

function refreshCurrent(state) {
  const current = state.current;
  if (!current) return state;
  current.autoPublish = true;
  const manifest = parseManifest(current);
  if (manifest) {
    current.title = manifest.title;
    current.content = manifest.content;
    current.tags = Array.isArray(manifest.tags) ? manifest.tags : [];
    current.images = manifest.images.map((file) => path.basename(file));
    current.imagePaths = manifest.images;
    current.charCount = manifest.charCount;
    current.storyCharCount = manifest.storyCharCount;
    current.theme = manifest.theme || 'paper';
    current.factSources = manifest.factSources || [];
  }
  const published = readPublished(current);
  if (published) {
    applyPublished(state, current, published);
    saveState(state);
    return state;
  }
  if (current.status === 'published') current.status = 'ready';
  if (current.status === 'publishing' && Date.now() - (current.publishStartedAt || 0) > PUBLISH_LOCK_MINUTES * 60 * 1000) {
    current.status = 'publish_failed';
    current.publishError = '发布请求超时，未拿到成功结果';
    current.nextPublishAttemptAt = Date.now() + PUBLISH_RETRY_MINUTES * 60 * 1000;
  }
  if (!['publishing', 'publish_failed', 'draft_failed'].includes(current.status)) {
    const ready = existsSync(readyPath(current)) || validateForPublish(manifest).ok;
    current.status = ready ? 'ready' : 'drafting';
  }
  if (current.status === 'drafting' && Date.now() - (current.startedAt || 0) > DRAFT_DEADLINE_MINUTES * 60 * 1000) {
    current.status = 'draft_failed';
    current.error = '写稿超过 25 分钟仍未产出完整稿件';
  }
  if (current.status === 'draft_failed' && validateForPublish(manifest).ok) {
    current.status = 'ready';
    current.error = '';
  }
  saveState(state);
  return state;
}

function promptFor(topic, current, next) {
  const nextLine = next ? `下一期预告人物是「${next.person}」。正文最后写「下一期：${next.person} · <不超过 16 字的具体物件或场景预告>」，不要使用占位词。` : '这是本轮最后一期，正文结尾不要预告下一期。';
  return `【人物线日更 · 自动写稿 · 校验通过后直接发布】

今天是 ${current.date}。本期是「中国人物线」第 ${pad(topic.index)} 期，人物是：${topic.person}。
选题表入口：${TOPICS_FILE}
选题表里这一期的线索：${topic.hook || '见选题表'}

先读：
1. ${path.join(WORK_ROOT, '中国人物线-第02期-苏轼-脚本.md')}，只学节奏、篇幅和细节密度，不要照抄。
2. ${TOPICS_FILE} 中 ${topic.person} 的完整条目。

任务：写一篇正文 880–930 个字符的小红书图文故事（按小红书编辑器计数，含标点），并正好生成 3 张 1080×1440 图片。
小红书正文硬上限是 1000 字，任何情况下都不能超过。3 张图只承担标题、原文和最后的余味，不再额外塞长段文字。

硬性方向：
- 这是“一句史料，一个人”的情感故事，不是人物履历、成功学、演义或百科。
- 只抓一个人物生命里的一个具体时刻或物件，写慢一点，让动作、环境、关系自己说话。
- 细节可以来自史料，也可以用克制的场景描写补足空白；但严禁虚构对白、内心独白、遗言、旁人的反应或史料里没有的情节。
- 不能确定的地方用“或许/大概/史书没有说”收住，不能把推测写成事实。
- 先核对原句和出处。文中至少引用一句可靠原文；末尾列“史料：……”。
- 不写“他后来才明白”“命运早已写好”这类廉价总结。最后一句要落在具体物件、动作或时间上。
- 不用 AI 腔：不要“首先/其次/总之/值得注意的是”，不要连续排比，不要每段都金句，不要用现代网络热词。
- 标题不超过 20 个中文字，要有画面，不标题党。
- 正文里不能带 #标签；标签单独放进 publish.json 的 tags，共 5–7 个。

排版标准（避免在小红书里挤成一整块）：
- 全篇写成 8–12 个短自然段，每段 1–3 句、最多 110 个字符；一句话能独立成段时，就让它独立成段。
- 段与段之间空一行；每 2–3 段后用单独一行的「·」转场，全篇只出现 2–3 次。
- 不写小标题，不用 Markdown，不用项目符号；「·」是唯一的分场符号。
- 开头第一段直接落在人、时间、动作上；结尾最后一段只留一个具体动作或物件，不写总结。

细腻度标准（决定成败）：
- 先写 1200–1400 字，再删到 930–980 字。删的是解释、评价、背景铺陈和漂亮金句；留下动作、声音、光线、温度、衣物、手、路、门、灯、纸、碗这类能看见的东西。
- 全文只抓 1 个“会回来的物件”或动作。它第一次出现要平常，第二次出现要变味，第三次出现时，人物已经失去了什么。不要让物件只是装饰。
- 每 120–150 字至少有一个具体细节；不能连续两段都在解释人物有多难过。不要写“他很悲痛”“她心如刀割”，写他忘了把门关上、手里的碗没有放下、鞋底带进来的土落了一地。
- 情绪要克制。允许最多 2 句直接判断，其余全部靠动作和停顿。最重的一句可以很短，短到像没说完。
- 可以写“史料没有说”之后的一个安静画面，但不能把推测写成事实；不得补写史料没有的对白、哭喊、临终遗言。
- 结尾不要总结人物一生，不要升华成价值观，不要用“他终于明白”“命运早已写好”。最后一句必须落在一个具体物件、动作、声音或时间上，读完让人停一下。
- 成稿后自检：这篇最感人的 3 个具体细节是什么？如果只剩“他很爱她 / 他很后悔 / 时代很残酷”这类概括，整段重写。

输出目录：${current.dir}
必须产出：
1. 脚本.md：标题、完整正文、3 图分镜、事实核查、出处。
2. publish.json，结构如下：
{
  "title": "不超过 20 个中文字的标题",
  "content": "880–930 字符正文，不含标签；保留空行和「·」分场",
  "tags": ["人物", "朝代", "作品/事件", "历史人物", "人物故事", "中国历史"],
  "theme": "paper | night | red 三选一",
  "factSources": ["具体史料与篇名"],
  "cards": [
    { "type": "cover", "eyebrow": "公元 … 年 · 地点", "title": "封面主标题", "subtitle": "一句副标题" },
    { "type": "quote", "eyebrow": "诗里留下的那一句", "quote": "史料原文", "source": "出处", "body": "不超过 24 字" },
    { "type": "coda", "eyebrow": "故事停在", "title": "最后一句", "body": "不超过 24 字" }
  ],
  "images": ["images/01.png", "images/02.png", "images/03.png"]
}

图片规则：
- 严格 3 张，使用同一套版式、字体、对齐方式和背景；三张只换文字，不换视觉风格。
- 第 1 张是封面，第 2 张只放一句关键原文，第 3 张只放故事最后一句。
- 不许用 AI 生图、照片或网络图片。必须用固定模板排版，文字为主。
- 图上的文字要短，不能抢正文；每张除页眉页脚外最多三段。
- 写完 publish.json 后运行：
  NODE_PATH=/Users/yangjinlong/.npm/_npx/e41f203b7505f1fb/node_modules node ${RENDERER} ${current.dir}
- 运行后检查 images/01.png 至 03.png 都存在，且均为 1080×1440。可用 sips 检查。

内容要求：
- 开头两句内进入具体场景，不先讲时代背景。
- 中段至少有一个可被抓牢的动作或物件，例如一张纸、一扇门、一盏灯、一件衣服、一个称呼。
- 历史解释要晚一点出现，先让人物和场景立住。
- 结尾顺序固定为：
  这是「中国人物线」第 ${topic.index} 期。
  每天早上 7:20，一句史料，一个人。
  ${nextLine}

完成标准：脚本.md 和 publish.json 都存在，3 张图渲染成功，正文没有编造，标题和正文不超限。
全部检查通过后，再写一个 ${path.join(current.dir, 'ready.json')}，内容为 {"ready":true,"checkedAt":${Date.now()}}。
服务端会独立校验标题、正文、图片数量和尺寸；通过后立即公开发布，不等待人工确认。
最后用中文回报：标题、正文字符数、3 张图路径、资料出处、是否存在事实风险。
写完后停止。不要打开小红书网页，不要调用任何平台工具；发布由服务端完成。`;
}

function minuteOfDay(date = new Date()) {
  return date.getHours() * 60 + date.getMinutes();
}

function inWindow(startHour, startMinute, endHour, endMinute, date = new Date()) {
  const now = minuteOfDay(date);
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  return now >= start && now <= end;
}

export async function publishReady({ force = false } = {}) {
  if (publishInFlight) return { ok: true, skipped: true, reason: '发布任务正在执行' };
  publishInFlight = true;
  try {
    const state = refreshCurrent(loadState());
    const current = state.current;
    if (!current) return { ok: true, skipped: true, reason: '今天还没有稿件' };
    const already = readPublished(current);
    if (already) return { ok: true, skipped: true, reason: '这一期已经发布', published: already };
    if (!force && !['ready', 'publish_failed'].includes(current.status)) {
      return { ok: true, skipped: true, reason: `当前状态：${current.status}` };
    }
    if (!force && current.nextPublishAttemptAt && current.nextPublishAttemptAt > Date.now()) {
      return { ok: true, skipped: true, reason: '等待下一次自动重试', nextPublishAttemptAt: current.nextPublishAttemptAt };
    }

    const manifest = parseManifest(current);
    const validation = validateForPublish(manifest);
    if (!validation.ok) {
      const message = validation.errors.join('；');
      current.status = 'publish_failed';
      current.publishError = message;
      current.publishAttempts = (current.publishAttempts || 0) + 1;
      current.nextPublishAttemptAt = Date.now() + PUBLISH_RETRY_MINUTES * 60 * 1000;
      saveJson(publishErrorPath(current), {
        ok: false,
        error: message,
        at: new Date().toISOString(),
        validation,
      });
      saveState(state);
      return { ok: false, error: message, retryAt: current.nextPublishAttemptAt };
    }

    current.status = 'publishing';
    current.publishStartedAt = Date.now();
    current.nextPublishAttemptAt = null;
    current.publishAttempts = (current.publishAttempts || 0) + 1;
    current.publishError = '';
    saveState(state);

    try {
      const login = await checkXhsLogin();
      if (!login.loggedIn) throw new Error('小红书未登录，请在工作台重新扫码登录');
      const visibility = xhsConfig().visibility;
      const result = await publishToXhs({
        title: manifest.title,
        content: manifest.content,
        tags: manifest.tags,
        images: manifest.images,
        visibility,
      });
      const recent = await findRecentPublishedNote(manifest.title);
      const publishedAt = new Date().toISOString();
      const published = {
        status: 'published',
        title: manifest.title,
        person: current.person,
        index: current.index,
        date: current.date,
        publishedAt,
        visibility,
        noteId: recent?.noteId || '',
        url: recent?.url || '',
        automatic: true,
        response: result.text,
      };
      saveJson(publishedPath(current), published);
      applyPublished(state, current, published);
      saveState(state);
      console.log(`[figure-line] 已自动公开发布：第 ${current.index} 期 ${current.person} ${published.url || ''}`.trim());
      return { ok: true, published, current: publicCurrent(state) };
    } catch (error) {
      const message = String(error?.message || error);
      current.status = 'publish_failed';
      current.publishError = message;
      current.nextPublishAttemptAt = Date.now() + PUBLISH_RETRY_MINUTES * 60 * 1000;
      saveJson(publishErrorPath(current), {
        ok: false,
        error: message,
        at: new Date().toISOString(),
        attempts: current.publishAttempts,
      });
      saveState(state);
      console.error(`[figure-line] 自动发布失败：${message}`);
      return { ok: false, error: message, retryAt: current.nextPublishAttemptAt };
    }
  } finally {
    publishInFlight = false;
  }
}

export async function startDraft({ codex, force = false, scheduled = false } = {}) {
  if (scheduled && !inWindow(7, 15, 7, 50)) {
    return { ok: true, skipped: true, reason: '不在 07:20 草稿窗口，忽略补跑' };
  }
  const state = refreshCurrent(loadState());
  const today = dateKey();
  const alreadyScheduled = scheduledPostToday(state);
  if (scheduled && alreadyScheduled) {
    return { ok: true, skipped: true, reason: `今天已有定时稿：第 ${alreadyScheduled.index} 期 ${alreadyScheduled.person}` };
  }
  if (scheduled && state.current?.date !== today && ['ready', 'publishing', 'publish_failed'].includes(state.current?.status)) {
    return { ok: true, skipped: true, reason: `上一期还待自动发布：第 ${state.current.index} 期 ${state.current.person}` };
  }
  if (!force && state.current?.date === today) {
    if (['drafting', 'ready', 'approved', 'publishing', 'published', 'publish_failed'].includes(state.current.status)) {
      return { ok: true, skipped: true, reason: `今日状态：${state.current.status}`, current: publicCurrent(state) };
    }
  }
  const topic = nextTopic(state);
  if (!topic) return { ok: false, error: '十期选题已经用完，请补充选题表' };
  const dir = draftDir(topic, today);
  mkdirSync(dir, { recursive: true });
  if (force) {
    for (const name of ['publish.json', 'published.json', 'ready.json']) {
      try { rmSync(path.join(dir, name), { force: true }); } catch {}
    }
  }
  const current = {
    date: today, index: topic.index, person: topic.person, dir,
    status: 'drafting', startedAt: Date.now(), threadId: null, autoPublish: true,
  };
  const next = readTopics().find((item) => item.index === topic.index + 1) || null;
  const prompt = promptFor(topic, current, next);
  writeFileSync(path.join(dir, '任务.md'), prompt);

  await codex.ensureReady();
  const r = await codex.request('thread/start', {
    cwd: WORK_ROOT,
    model: FIGURE_MODEL || undefined,
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
  });
  current.threadId = r.thread.id;
  state.current = current;
  state.history = [...(state.history || []).slice(-100), { date: today, index: topic.index, person: topic.person, event: 'draft_started', threadId: current.threadId, at: Date.now() }];
  saveState(state);
  try {
    await codex.request('turn/start', { threadId: current.threadId, input: [{ type: 'text', text: prompt, text_elements: [] }] });
  } catch (error) {
    current.status = 'draft_failed';
    current.error = String(error?.message || error);
    saveState(state);
    throw error;
  }
  console.log(`[figure-line] 已发起草稿：${today} ${topic.person}，会话 ${current.threadId}`);
  return { ok: true, started: true, current: publicCurrent(state) };
}

export function currentStatus() {
  const state = refreshCurrent(loadState());
  const topic = nextTopic(state);
  const scheduledToday = scheduledPostToday(state);
  return {
    ok: true,
    enabled: true,
    date: dateKey(),
    current: publicCurrent(state),
    next: topic,
    scheduledToday,
    schedule: { draft: '07:20', publish: '校验通过后自动发布' },
    approvalRequired: false,
    automaticPublish: true,
    xhs: xhsConfig(),
  };
}

function publicCurrent(state) {
  const current = state.current;
  if (!current) return null;
  const manifest = parseManifest(current);
  return {
    date: current.date,
    index: current.index,
    person: current.person,
    status: current.status,
    threadId: current.threadId,
    startedAt: current.startedAt,
    title: manifest?.title || current.title || '',
    content: manifest?.content || current.content || '',
    tags: manifest?.tags || current.tags || [],
    charCount: manifest ? Array.from(String(manifest.content)).length : current.charCount || 0,
    images: (manifest?.images || current.imagePaths || []).map((file, i) => ({
      name: path.basename(file),
      url: `api/figure-line/image?date=${encodeURIComponent(current.date)}&name=${encodeURIComponent(path.basename(file))}`,
      index: i + 1,
    })),
    automaticPublish: true,
    factSources: manifest?.factSources || current.factSources || [],
    deadlineAt: current.startedAt + DRAFT_DEADLINE_MINUTES * 60 * 1000,
    publishAttempts: current.publishAttempts || 0,
    publishError: current.publishError || current.error || '',
    nextPublishAttemptAt: current.nextPublishAttemptAt || null,
    publishedAt: current.publishedAt || '',
    visibility: current.visibility || '',
    noteId: current.noteId || '',
    noteUrl: current.noteUrl || '',
    dir: current.dir,
  };
}

export function imagePathFor(date, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !/^\d{2}\.png$/.test(String(name))) return null;
  const state = loadState();
  const current = state.current;
  if (!current || current.date !== date) return null;
  const file = path.join(imagesDir(current), name);
  return existsSync(file) ? file : null;
}

export function meta() {
  const status = currentStatus();
  return {
    ok: true,
    label: '人物线日更',
    icon: '🕯️',
    current: status.current,
    next: status.next,
    schedule: status.schedule,
  };
}
