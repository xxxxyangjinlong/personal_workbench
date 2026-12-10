// 本地 LLM 清洗代理：app-server → 127.0.0.1:8199 → 公司网关
// 作用：剥掉公司网关不认识的请求字段；把新版 Codex 的 additional_tools/exec
// 转成普通 function 工具，再把上游 function_call 转回 custom_tool_call。
// 若网关仍报 unknown field "X"，自动删掉该字段重试（最多 3 次）。
import http from 'node:http';
import https from 'node:https';
import { Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import dnsPromises from 'node:dns/promises';

const PORT = Number(process.env.LLM_PROXY_PORT || 8199);
const UPSTREAM = (process.env.LLM_UPSTREAM || 'https://aigw-dist03.wondersgroup.com').replace(/\/+$/, '');
const MAX_HEAL_RETRIES = 3;

// 模型名别名改写：旧会话携带的模型名打到新网关会 503（no channel），
// 在转发前改写成新模型。格式 LLM_MODEL_ALIASES="old=new,old2=new2"。
const MODEL_ALIASES = {};
for (const pair of (process.env.LLM_MODEL_ALIASES || '').split(',')) {
  const [from, to] = pair.split('=').map((s) => s && s.trim());
  if (from && to) MODEL_ALIASES[from] = to;
}

// 推理档位别名改写：不同模型支持的 effort 集合不同（如 GLM 只认 low/high/max）。
// 格式 LLM_EFFORT_ALIASES="minimal=low,medium=high"。
const EFFORT_ALIASES = {};
for (const pair of (process.env.LLM_EFFORT_ALIASES || '').split(',')) {
  const [from, to] = pair.split('=').map((s) => s && s.trim());
  if (from && to) EFFORT_ALIASES[from] = to;
}

function rewriteEffort(body) {
  const effort = body?.reasoning?.effort;
  if (typeof effort !== 'string') return;
  const to = EFFORT_ALIASES[effort] || EFFORT_ALIASES[effort.toLowerCase()];
  if (to && to !== effort) {
    console.log(`effort alias: ${effort} -> ${to}`);
    body.reasoning.effort = to;
  }
}

function rewriteModel(body) {
  if (!body || typeof body !== 'object' || !body.model) return;
  const to = MODEL_ALIASES[body.model] || MODEL_ALIASES[String(body.model).toLowerCase()];
  if (to && to !== body.model) {
    console.log(`model alias: ${body.model} -> ${to}`);
    body.model = to;
  }
}

// 这些工具在 app-server 里没有处理器（属于 App 宿主或 exec 内部嵌套工具），
// 提升给模型只会换来一轮 unsupported call 重试，直接不暴露。
const DENY_TOOLS = new Set([
  'functions__wait',
  'clock__sleep',
  'clock__curr_time',
  'mcp__cua_repl__js',
  'mcp__cua_repl__js_reset',
  'mcp__node_repl__js',
  'mcp__node_repl__js_reset',
]);

function exposeAdditionalTools(body) {  // 新版 Codex 把全部工具装在 input 的 additional_tools 里（按 namespace 分组：functions/clock/collaboration/mcp__*），
  // 顶层 body.tools 为空。公司网关不认 additional_tools —— 这里把所有工具提升为顶层 function：
  // - type=function：原样展开（各 namespace 原名不冲突，直接用原名，保证后续轮次历史里的名字一致）
  // - type=custom（如 0.174 起 exec 为 freeform 纯源码工具）：网关原生支持，原样提升（保留 type/format），模型直接产出 custom_tool_call
  // 名字规则（0.174 实测）：function_call 只认 {ns}__{tool} 全名；custom_tool_call 只认裸名 —— ALIAS2BARE 记录反向映射
  // 多个 additional_tools 项（多轮历史）同名工具只提升一次，防下游 duplicate function name。
  const nameAliases = new Map(); // 裸名/点号名 -> alias（Codex 只认 {ns}__{tool}）
  if (!body || !Array.isArray(body.input)) return nameAliases;
  const promoted = new Map(); // alias -> 顶层工具定义

  for (const item of body.input) {
    if (!item || item.type !== 'additional_tools' || !Array.isArray(item.tools)) continue;
    for (const namespace of item.tools) {
      if (!namespace || namespace.type !== 'namespace' || !Array.isArray(namespace.tools)) continue;
      for (const tool of namespace.tools) {
        if (!tool || !tool.name) continue;
        // Codex 路由器用 {namespace}__{tool} 作键（如 functions__exec），模型必须看到同名工具
        const alias = `${namespace.name}__${tool.name}`;
        // 已知不可用的工具别提升给模型：它们是 App 宿主侧/exec 内部的嵌套工具，
        // app-server 里没有处理器，调了只会得到 unsupported call 再重试一轮。
        if (DENY_TOOLS.has(alias)) continue;
        nameAliases.set(tool.name, alias);
        nameAliases.set(`${namespace.name}.${tool.name}`, alias);
        nameAliases.set(`ALIAS2BARE:${alias}`, tool.name);
        nameAliases.set(`NS:${alias}`, namespace.name);
        if (tool.type === 'custom') nameAliases.set(`CUSTOM_BARE:${tool.name}`, '1');
        if (tool.type === 'custom') {
          // 关键：网关原生支持 custom 类型工具，模型会直接产出标准 custom_tool_call（input 为纯源码）。
          // 原样提升（保留 type/format），不再包装成 {input} function，也就不需要回程转换。
          const spec = { type: 'custom', name: alias, description: tool.description };
          if (tool.format) spec.format = tool.format;
          promoted.set(alias, spec);
        } else if (tool.type === 'function') {
          promoted.set(alias, {
            type: 'function',
            name: alias,
            strict: tool.strict ?? false,
            description: tool.description,
            parameters: tool.parameters || { type: 'object', properties: {} },
          });
        }
      }
    }
  }

  if (!promoted.size) return nameAliases;
  const existing = Array.isArray(body.tools) ? body.tools.filter((tool) => tool?.name && !promoted.has(tool.name)) : [];
  body.tools = [...existing, ...promoted.values()];
  body.input = body.input.filter((item) => !item || item.type !== 'additional_tools');
  console.log(`[expose] 提升 ${promoted.size} 个工具: ${[...promoted.keys()].join(',')}`);
  return nameAliases;
}

// 从 function_call 的 arguments 里取源码：模型可能用 input/code/source/script/command 任一键，
// 也可能直接给纯文本（不是 JSON）。取不到就返 null，此时宁可不转换也不要发空载荷。
function sourceFromArguments(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = raw.trim();
  if (!text.startsWith('{')) return text;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['input', 'code', 'source', 'script', 'command']) {
        if (typeof parsed[key] === 'string') return parsed[key];
      }
      const keys = Object.keys(parsed);
      if (keys.length === 1 && typeof parsed[keys[0]] === 'string') return parsed[keys[0]];
    }
    return null;
  } catch {
    return text;
  }
}

function transformResponsesSse(nameAliases) {
  // 只做两件事：把模型可能写错的工具名（裸名 exec / 点号 functions.exec）规范成 alias，
  // 并重排 sequence_number。工具调用本身（custom_tool_call / function_call）原样透传。
  let buffered = '';
  let lastSequence = -1;
  const decoder = new StringDecoder('utf8');

  function nextSequence(event) {
    const sequence = Number(event.sequence_number);
    lastSequence = Number.isFinite(sequence) && sequence > lastSequence ? sequence : lastSequence + 1;
    event.sequence_number = lastSequence;
    return event;
  }

  function normalizeItem(item) {
    if (!item || typeof item.name !== 'string') return item;
    // Codex 0.174 的硬规则：
    //   custom 工具（exec/apply_patch 等 freeform）只能用 custom_tool_call 且 name 用裸名
    //   其他工具用 function_call 且 name 用 {ns}__{tool}
    // 模型两种误区都可能出现：把 exec 写成 function_call（→ unsupported call），
    // 或 custom_tool_call 里写全名（→ unsupported custom tool call）。这里双向纠正。
    if (item.type === 'function_call') {
      const bare = nameAliases.get(`ALIAS2BARE:${item.name}`) || (nameAliases.get(`CUSTOM_BARE:${item.name}`) ? item.name : null);
      if (bare && nameAliases.get(`CUSTOM_BARE:${bare}`)) {
        // custom 工具（exec/apply_patch）：0.174 只接受 custom_tool_call + 裸名
        const input = sourceFromArguments(item.arguments);
        if (input !== null) {
          const { arguments: _drop, ...rest } = item;
          return { ...rest, type: 'custom_tool_call', name: bare, input };
        }
      }
      return item;
    }
    if (item.type === 'custom_tool_call') {
      const bare = nameAliases.get(`ALIAS2BARE:${item.name}`) || item.name;
      if (bare !== item.name) return { ...item, name: bare };
      return item;
    }
    const alias = nameAliases.get(item.name);
    if (!alias || alias === item.name || typeof alias !== 'string' || alias.startsWith('ALIAS2BARE:') || alias.startsWith('CUSTOM_BARE:')) return item;
    return { ...item, name: alias };
  }

  function transformEvent(event) {
    const type = event?.type;
    if (!type) return [event];

    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      if (event.item) event.item = normalizeItem(event.item);
      return [nextSequence(event)];
    }

    if (type === 'response.completed' && Array.isArray(event.response?.output)) {
      event.response.output = event.response.output.map(normalizeItem);
      return [nextSequence(event)];
    }

    return [nextSequence(event)];
  }

  function transformBlock(block) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) return block;
    let event;
    try {
      event = JSON.parse(dataLine.slice(6));
    } catch {
      return block;
    }
    return transformEvent(event)
      .map((nextEvent) => `event: ${nextEvent.type}\ndata: ${JSON.stringify(nextEvent)}\n\n`)
      .join('');
  }

  return new Transform({
    transform(chunk, encoding, callback) {
      buffered += decoder.write(chunk);
      let boundary;
      while ((boundary = buffered.indexOf('\n\n')) !== -1) {
        const block = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const transformed = transformBlock(block);
        if (transformed) this.push(transformed);
      }
      callback();
    },
    flush(callback) {
      buffered += decoder.end();
      if (buffered.trim()) this.push(transformBlock(buffered));
      callback();
    },
  });
}

// 默认剥掉的字段：对中转网关无意义且容易踩严格解析
function defaultStrip(body) {
  if (body && typeof body === 'object') {
    if (body.reasoning && typeof body.reasoning === 'object') delete body.reasoning.summary;
    delete body.client_metadata;
  }
}

// 递归删除 JSON 里所有名为 key 的字段（自愈用）
function stripEverywhere(obj, key) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach((v) => stripEverywhere(v, key)); return; }
  delete obj[key];
  for (const v of Object.values(obj)) stripEverywhere(v, key);
}

// ── 上游解析兜底 ─────────────────────────────────────────────
// 公司域名（如 aigw-dist03.wondersgroup.com）是 VPN 内网记录，本机 Tailscale
// MagicDNS(100.100.100.100) 抢了系统解析后查不到 → getaddrinfo ENOTFOUND。
// 这里系统解析失败时自动向公司 DNS 兜底解析（LLM_DNS_SERVERS，逗号分隔），
// 拿到 IP 直连但保留 SNI/Host；结果缓存 DNS_TTL_MS，连接类报错自动清缓存重试。
const UP = new URL(UPSTREAM);
const UP_HOST = UP.hostname;
const UP_TLS = UP.protocol === 'https:';
const UP_PORT = Number(UP.port || (UP_TLS ? 443 : 80));
const UP_MOD = UP_TLS ? https : http;
const DNS_SERVERS = (process.env.LLM_DNS_SERVERS || '10.1.1.10,10.1.1.8')
  .split(',').map((s) => s.trim()).filter(Boolean);
const DNS_TTL_MS = 5 * 60 * 1000;
const SOCKET_RETRY_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EPROTO']);
let upIp = null, upIpAt = 0;

function clearUpIp() { upIp = null; upIpAt = 0; }

async function resolveUpHost() {
  if (upIp && Date.now() - upIpAt < DNS_TTL_MS) return upIp;
  try {
    const { address } = await dnsPromises.lookup(UP_HOST);
    upIp = address; upIpAt = Date.now();
    return address;
  } catch { /* 系统解析失败，走公司 DNS 兜底 */ }
  for (const srv of DNS_SERVERS) {
    try {
      const r = new dnsPromises.Resolver({ timeout: 3000, tries: 1 });
      r.setServers([srv]);
      const addrs = await r.resolve4(UP_HOST);
      if (addrs && addrs[0]) {
        upIp = addrs[0]; upIpAt = Date.now();
        console.log(`upstream resolved: ${UP_HOST} -> ${upIp} via ${srv}`);
        return upIp;
      }
    } catch { /* 试下一个 DNS */ }
  }
  throw new Error(`cannot resolve upstream ${UP_HOST} (system + ${DNS_SERVERS.join('/')})`);
}

async function sendOnce(method, path, headers, bodyBuf) {
  const h = { ...headers };
  delete h.host; delete h['content-length']; delete h.connection; delete h['accept-encoding'];
  if (bodyBuf !== null) h['content-type'] = h['content-type'] || 'application/json';
  h.host = UP_PORT === 80 || UP_PORT === 443 ? UP_HOST : `${UP_HOST}:${UP_PORT}`;
  const ip = await resolveUpHost();
  const payload = bodyBuf === null ? undefined : bodyBuf;
  return await new Promise((resolve, reject) => {
    const ureq = UP_MOD.request({
      host: ip, port: UP_PORT, method, path, headers: h,
      ...(UP_TLS ? { servername: UP_HOST } : {}),
    }, (ures) => {
      const fh = new Headers();
      for (let i = 0; i < ures.rawHeaders.length; i += 2) fh.append(ures.rawHeaders[i], ures.rawHeaders[i + 1]);
      resolve({
        status: ures.statusCode,
        headers: fh,
        body: Readable.toWeb(ures),
        text: () => new Promise((res2, rej2) => {
          const cs = []; ures.on('data', (c) => cs.push(c));
          ures.on('end', () => res2(Buffer.concat(cs).toString('utf8')));
          ures.on('error', rej2);
        }),
      });
    });
    // 连接阶段 15s 超时：IP 过期/网络抖动时快速失败并触发重解析重试
    const connectTimer = setTimeout(() => {
      ureq.destroy(Object.assign(new Error('upstream connect timeout'), { code: 'ETIMEDOUT' }));
    }, 15000);
    ureq.on('socket', (sock) => {
      // keep-alive 复用旧 socket 时 secureConnect/connect 不会再触发，
      // 直接挂 once 监听器会永久累积（Node 报 MaxListenersExceededWarning）。
      const settled = UP_TLS ? sock.secureConnecting === false : sock.connecting === false;
      if (settled) { clearTimeout(connectTimer); return; }
      sock.once(UP_TLS ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
    });
    ureq.on('error', (err) => {
      clearTimeout(connectTimer);
      if (SOCKET_RETRY_CODES.has(err.code)) clearUpIp(); // IP 可能过期
      reject(err);
    });
    if (payload === undefined) ureq.end(); else ureq.end(payload);
  });
}

async function forwardOnce(method, path, headers, bodyBuf) {
  try {
    return await sendOnce(method, path, headers, bodyBuf);
  } catch (err) {
    if (SOCKET_RETRY_CODES.has(err.code)) {
      clearUpIp();
      return await sendOnce(method, path, headers, bodyBuf); // 重新解析后再试一次
    }
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);

    let parsed = null;
    let nameAliases = new Map();
    const isJson = (req.headers['content-type'] || '').includes('json');
    if (raw.length && isJson) {
      try {
        parsed = JSON.parse(raw.toString('utf8'));
        defaultStrip(parsed);
        rewriteModel(parsed);
        rewriteEffort(parsed);
        nameAliases = exposeAdditionalTools(parsed);
      } catch { parsed = null; }
    }

    let bodyBuf = parsed !== null ? Buffer.from(JSON.stringify(parsed)) : (raw.length ? raw : null);


    let upstream;
    for (let attempt = 0; ; attempt++) {
      upstream = await forwardOnce(req.method, req.url, req.headers, bodyBuf);
      // 只缓冲 4xx（非流式、小包），用于自愈判断；其余直接透传
      if (upstream.status !== 400 || attempt >= MAX_HEAL_RETRIES || parsed === null) break;
      const text = await upstream.text().catch(() => '');
      const m = text && text.match(/unknown field \\?"([\w.]+)\\?"/);
      if (!m) {
        // 不是未知字段问题，原样把 400 回给客户端
        res.writeHead(400, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
        res.end(text); console.log(`${req.method} ${req.url} 400 ${Date.now() - started}ms`);
        return;
      }
      const field = m[1].split('.').pop();
      stripEverywhere(parsed, field);
      console.log(`healed: stripped "${field}" after 400, retry ${attempt + 1}`);
      bodyBuf = Buffer.from(JSON.stringify(parsed));
    }

    const outHeaders = {};
    upstream.headers.forEach((v, k) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) outHeaders[k] = v;
    });
    res.writeHead(upstream.status, outHeaders);
    if (upstream.body) {
      const source = Readable.fromWeb(upstream.body);
      const responseStream = nameAliases.size ? source.pipe(transformResponsesSse(nameAliases)) : source;
      // 上游中断/客户端断开都会 emit 'error'；未监听会以 uncaughtException 打死整个代理进程（表现为 Codex 侧 aborted）
      const destroyAll = (where) => (err) => {
        console.error(`stream error (${where}):`, err?.message || err);
        try { source.destroy(); } catch {}
        try { responseStream.destroy(); } catch {}
        try { if (!res.writableEnded) res.destroy(); } catch {}
      };
      source.on('error', destroyAll('upstream'));
      if (responseStream !== source) responseStream.on('error', destroyAll('transform'));
      res.on('error', destroyAll('client'));
      res.on('close', () => { if (!res.writableEnded) { try { source.destroy(); } catch {} } });
      responseStream.pipe(res);
    } else {
      res.end();
    }
    console.log(`${req.method} ${req.url} ${upstream.status} ${Date.now() - started}ms`);
  } catch (err) {
    console.error(`${req.method} ${req.url} proxy error:`, err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `llm-proxy: ${err.message}` } }));
    } else res.end();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`llm-proxy listening on http://127.0.0.1:${PORT} -> ${UPSTREAM}`);
});

// 最后防线：单个请求的流异常不得打死整个代理（否则所有会话同时 aborted）。
// 频率保护：60 秒内超过 5 次说明处于异常循环，交给 launchd 重启。
let fatalTimes = [];
function guardFatal(kind, err) {
  const now = Date.now();
  fatalTimes = fatalTimes.filter((t) => now - t < 60000);
  fatalTimes.push(now);
  console.error(`${kind}:`, err?.stack || err?.message || err);
  if (fatalTimes.length > 5) { console.error('too many fatal errors in 60s, exiting for launchd restart'); process.exit(1); }
}
process.on('uncaughtException', (err) => guardFatal('uncaughtException', err));
process.on('unhandledRejection', (err) => guardFatal('unhandledRejection', err));
