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

function exposeAdditionalTools(body) {
  // 新版 Codex 把全部工具装在 input 的 additional_tools 里（按 namespace 分组：functions/clock/collaboration/mcp__*），
  // 顶层 body.tools 为空。公司网关不认 additional_tools —— 这里把所有工具提升为顶层 function：
  // - type=function：原样展开（各 namespace 原名不冲突，直接用原名，保证后续轮次历史里的名字一致）
  // - type=custom（如 shell 的 exec，freeform 参数）：包装成 {input:string} 的 function，回程再转回 custom_tool_call
  // 多个 additional_tools 项（多轮历史）同名工具只提升一次，防下游 duplicate function name。
  const customToolNamespaces = new Map(); // 路由键 alias({ns}__{name}) -> { namespace, name, custom }
  if (!body || !Array.isArray(body.input)) return customToolNamespaces;
  const promoted = new Map(); // alias -> 顶层 function 定义

  for (const item of body.input) {
    if (!item || item.type !== 'additional_tools' || !Array.isArray(item.tools)) continue;
    for (const namespace of item.tools) {
      if (!namespace || namespace.type !== 'namespace' || !Array.isArray(namespace.tools)) continue;
      for (const tool of namespace.tools) {
        if (!tool || !tool.name) continue;
        // Codex 路由器用 {namespace}__{tool} 作键（如 functions__exec），模型必须看到同名工具
        const alias = `${namespace.name}__${tool.name}`;
        if (tool.type === 'custom') {
          customToolNamespaces.set(alias, { namespace: namespace.name, name: tool.name, custom: true });
          promoted.set(alias, {
            type: 'function',
            name: alias,
            strict: false,
            description: tool.description,
            parameters: {
              type: 'object',
              additionalProperties: false,
              properties: {
                input: {
                  type: 'string',
                  description: '要执行的源码原文（code-mode，通常形如 const r = await tools.exec_command({cmd: "ls"}); text(r.output);）。直接传纯文本，不要包 JSON 或 markdown 围栏。',
                },
              },
              required: ['input'],
            },
          });
        } else if (tool.type === 'function') {
          customToolNamespaces.set(alias, { namespace: namespace.name, name: tool.name, custom: false });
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

  if (!promoted.size) return customToolNamespaces;
  const existing = Array.isArray(body.tools) ? body.tools.filter((tool) => tool?.name && !promoted.has(tool.name)) : [];
  body.tools = [...existing, ...promoted.values()];
  body.input = body.input.filter((item) => !item || item.type !== 'additional_tools');
  console.log(`[expose] 提升 ${promoted.size} 个工具: ${[...promoted.keys()].join(',')}`);
  return customToolNamespaces;
}

// exec 是 code-mode 工具：模型产出自由源码。我们包装成 {input:string} 后，模型有时仍按语义用 code/source 作键，
// 一律兼容；非 JSON 包裹的原文直接透传（仍兼容旧行为）。
const SOURCE_KEYS = ['input', 'code', 'source', 'script', 'command'];
// 模型偶尔把源码当成字符串字面量再转义一层：解析后得到字面的 \n / \" （反斜杠+字母），而非真换行/引号。
// 特征：整段没有真换行符，却出现 2 个以上反斜杠转义序列 → 反转义一层。
function maybeUnescape(src) {
  if (typeof src !== 'string' || !src) return src;
  if (src.includes('\n')) return src; // 已有真换行，视为正常源码
  const hits = src.match(/\\[nrt"']/g);
  if (!hits || hits.length < 2) return src;
  return src
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
}

function parseExecInput(argumentsText) {
  if (typeof argumentsText !== 'string') return '';
  const trimmed = argumentsText.trim();
  if (!trimmed.startsWith('{')) return maybeUnescape(argumentsText); // 已是原始源码，不是参数包
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of SOURCE_KEYS) {
        if (typeof parsed[key] === 'string') return maybeUnescape(parsed[key]);
      }
      const keys = Object.keys(parsed);
      if (keys.length === 1 && typeof parsed[keys[0]] === 'string') return maybeUnescape(parsed[keys[0]]);
    }
    return argumentsText;
  } catch {
    return maybeUnescape(argumentsText);
  }
}

function transformResponsesSse(customToolNamespaces) {
  let buffered = '';
  let lastSequence = -1;
  const customCalls = new Map();
  const finalInputs = new Map(); // item.id -> 已解析的源码（completed 事件通常不带 arguments，必须靠这份缓存）
  const decoder = new StringDecoder('utf8');

  function nextSequence(event) {
    const sequence = Number(event.sequence_number);
    lastSequence = Number.isFinite(sequence) && sequence > lastSequence ? sequence : lastSequence + 1;
    event.sequence_number = lastSequence;
    return event;
  }

  function toCustomToolCall(item, input) {
    const info = customToolNamespaces.get(item.name);
    return {
      ...item,
      type: 'custom_tool_call',
      name: info?.name || item.name,
      namespace: info?.namespace,
      input,
      arguments: undefined,
    };
  }

  // 只有 custom（freeform）工具需要转 custom_tool_call；普通 function 工具保持原样（alias 名 Codex 自会路由）
  const isCustomCall = (item) => item?.type === 'function_call' && customToolNamespaces.get(item.name)?.custom === true;

  function transformEvent(event) {
    const type = event?.type;
    if (!type) return [event];

    if (type === 'response.output_item.added') {
      const item = event.item;
      if (isCustomCall(item)) {
        const customItem = toCustomToolCall({ ...item, input: '', status: item.status || 'in_progress' }, '');
        customCalls.set(item.id, { name: item.name, arguments: '' });
        event.item = customItem;
      }
      return [nextSequence(event)];
    }

    if (type === 'response.function_call_arguments.delta') {
      const call = customCalls.get(event.item_id);
      if (call) {
        call.arguments += event.delta || '';
        return [];
      }
      return [nextSequence(event)];
    }

    if (type === 'response.function_call_arguments.done') {
      const call = customCalls.get(event.item_id);
      if (call) {
        call.arguments = event.arguments || call.arguments;
        const input = parseExecInput(call.arguments);
        if (input) finalInputs.set(event.item_id, input);
        return [
          nextSequence({
            type: 'response.custom_tool_call_input.delta',
            item_id: event.item_id,
            output_index: event.output_index,
            delta: input,
          }),
          nextSequence({
            type: 'response.custom_tool_call_input.done',
            item_id: event.item_id,
            output_index: event.output_index,
            input,
          }),
        ];
      }
      return [nextSequence(event)];
    }

    if (type === 'response.output_item.done') {
      const item = event.item;
      if (isCustomCall(item)) {
        const call = customCalls.get(item.id);
        const input = parseExecInput(item.arguments || call?.arguments) || finalInputs.get(item.id) || '';
        if (input) {
          finalInputs.set(item.id, input);
          event.item = toCustomToolCall(item, input);
        }
        customCalls.delete(item.id);
      }
      return [nextSequence(event)];
    }

    if (type === 'response.completed' && Array.isArray(event.response?.output)) {
      event.response.output = event.response.output.map((item) => {
        if (!isCustomCall(item)) return item;
        // completed 的 item 通常不带 arguments；用 done 阶段缓存的源码，拿不到就不转换（宁可 unsupported 也不要空 input 触发 fatal）
        const input = finalInputs.get(item.id) || parseExecInput(item.arguments) || '';
        if (!input) return item;
        return toCustomToolCall(item, input);
      });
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
    let customToolNamespaces = new Map();
    const isJson = (req.headers['content-type'] || '').includes('json');
    if (raw.length && isJson) {
      try {
        parsed = JSON.parse(raw.toString('utf8'));
        defaultStrip(parsed);
        rewriteModel(parsed);
        rewriteEffort(parsed);
        customToolNamespaces = exposeAdditionalTools(parsed);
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
      const responseStream = customToolNamespaces.size ? source.pipe(transformResponsesSse(customToolNamespaces)) : source;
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
