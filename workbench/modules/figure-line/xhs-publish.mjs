const MCP_URL = process.env.XHS_MCP_URL || 'http://127.0.0.1:18060/mcp';
const DEFAULT_VISIBILITY = process.env.FIGURE_PUBLISH_VISIBILITY || '公开可见';

function responseText(result) {
  return (result?.content || [])
    .filter((item) => item?.type === 'text' && item.text)
    .map((item) => item.text)
    .join('\n');
}

function parseRpcBody(raw, contentType = '') {
  const text = String(raw || '').trim();
  if (!text) throw new Error('小红书 MCP 返回空响应');
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const lines = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try { return JSON.parse(lines[i]); } catch {}
    }
  }
  return JSON.parse(text);
}

async function rpc(method, params, timeoutMs = 240000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(MCP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
      signal: controller.signal,
    });
    const raw = await response.text();
    const payload = parseRpcBody(raw, response.headers.get('content-type') || '');
    if (!response.ok || payload.error) {
      throw new Error(payload.error?.message || `小红书 MCP HTTP ${response.status}`);
    }
    return payload.result;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('小红书发布超时，稍后会自动重试');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkXhsLogin() {
  const result = await rpc('tools/call', { name: 'check_login_status', arguments: {} }, 60000);
  const text = responseText(result).trim();
  if (result?.isError) throw new Error(text || '小红书登录状态检查失败');
  return { loggedIn: !text.includes('未登录') && (text.includes('已登录') || text.includes('登录成功')), text };
}

export async function getXhsLoginQr() {
  const result = await rpc('tools/call', { name: 'get_login_qrcode', arguments: {} }, 60000);
  const text = responseText(result).trim();
  if (result?.isError) throw new Error(text || '获取小红书登录二维码失败');
  const image = (result?.content || []).find((item) => item?.type === 'image' && item.data);
  if (!image) throw new Error(text || '小红书没有返回登录二维码');
  return { message: text, mimeType: image.mimeType || 'image/png', data: image.data };
}

export async function publishToXhs({ title, content, tags, images, visibility = DEFAULT_VISIBILITY }) {
  const result = await rpc('tools/call', {
    name: 'publish_content',
    arguments: {
      title,
      content,
      tags: Array.isArray(tags) ? tags : [],
      images,
      visibility,
    },
  }, 420000);
  const text = responseText(result).trim();
  if (result?.isError) throw new Error(text || '小红书发布失败');
  if (!/发布成功|发布完成|"success"\s*:\s*true/i.test(text)) throw new Error(text || '小红书没有返回发布成功');
  return { ok: true, text, visibility };
}

function structuredNoteId(text) {
  const direct = text.match(/"noteId"\s*:\s*"([^"]+)"/i)
    || text.match(/"note_id"\s*:\s*"([^"]+)"/i);
  return direct?.[1] || '';
}

export async function findRecentPublishedNote(title) {
  try {
    const result = await rpc('tools/call', { name: 'get_my_profile', arguments: { tab: 'note' } }, 60000);
    if (result?.isError) return null;
    const text = responseText(result);
    const noteId = structuredNoteId(text);
    return {
      noteId,
      url: noteId ? `https://www.xiaohongshu.com/explore/${noteId}` : '',
      titleFound: title ? text.includes(title) : false,
    };
  } catch {
    return null;
  }
}

export function xhsConfig() {
  return { mcpUrl: MCP_URL, visibility: DEFAULT_VISIBILITY };
}
