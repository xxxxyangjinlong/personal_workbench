import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

/**
 * Thin JSON-RPC client for `codex app-server` over stdio.
 * Methods are the app-server protocol strings, e.g. "thread/list", "turn/start".
 */
export class CodexClient extends EventEmitter {
  constructor({ codexBin, cwd, requestTimeoutMs = 120_000, wsUrl } = {}) {
    super();
    this.codexBin = codexBin || 'codex';
    // 若提供 wsUrl（或环境变量 APP_SERVER_WS），则连接「长活 app-server」而非自起 stdio 子进程
    this.wsUrl = wsUrl || process.env.APP_SERVER_WS || '';
    this.cwd = cwd || process.cwd();
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.ws = null;
    this._reconnectTimer = null;
    this._stopped = false;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this._starting = null;
    this.lastStderr = '';
  }

  start() {
    if (this._starting) return this._starting;
    this._starting = this.wsUrl ? this._startWs() : this._startStdio();
    return this._starting;
  }

  // 通过 WebSocket 连接长活 app-server（`codex app-server --listen ws://…`）。
  // 它的进程独立于本网关：网关重启 / 热重载不会杀掉它，正在执行的回合得以继续。
  _startWs() {
    return new Promise((resolve, reject) => {
      // 关键：旧连接必须先拆干净。否则旧 socket 晚到的 close 会把 this.ws 置空、
      // 并把「新连接上正在等结果的请求」一起 reject —— 表现为发送瞬间报 app-server connection closed。
      const prev = this.ws;
      if (prev) {
        this.ws = null;
        try { prev.removeAllListeners(); } catch {}
        try { prev.terminate ? prev.terminate() : prev.close(); } catch {}
      }
      let ws;
      // ws 默认 maxPayload=100MB：会长会话的 history/items 单条消息一旦超过，
      // 客户端会抛 RangeError 并断连（日志里就是 Max payload size exceeded + code=1006），
      // 表现为「每次发送都提示连接失败」。长会话场景直接取消上限。
      try { ws = new WebSocket(this.wsUrl, { maxPayload: 0 }); }
      catch (err) { this._starting = null; reject(err); return; }
      this.ws = ws;
      ws.on('open', () => {
        if (ws !== this.ws) return;
        this._pongAt = Date.now();
        ws.on('pong', () => { this._pongAt = Date.now(); });
        // 心跳：ws 长时间空闲后可能变成半开连接（TCP 已死但 readyState 还是 OPEN），
        // 这时发请求会挂死或报 connection closed。定期 ping，两个周期没回就主动重连。
        this._hb = setInterval(() => {
          if (ws !== this.ws) return;
          if (Date.now() - (this._pongAt || 0) > 45000) {
            console.log('[codex] heartbeat timeout, reconnecting');
            try { ws.terminate(); } catch {}
            return;
          }
          try { ws.ping(); } catch {}
        }, 15000);
        this._request('initialize', {
          clientInfo: { name: 'codex-mobile', title: '随身办公', version: '0.1.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
          .then((res) => { this.ready = true; this._starting = null; this.emit('status', { state: 'ready', info: res }); resolve(res); })
          .catch((err) => { this.ready = false; this._starting = null; reject(err); });
      });
      ws.on('message', (data) => { if (ws !== this.ws) return; this._onLine(data.toString()); });
      ws.on('error', (err) => {
        if (ws !== this.ws) return; // 已废弃的连接，忽略
        this.ready = false;
        this.emit('status', { state: 'error', error: String(err) });
        if (this._starting) { this._starting = null; reject(err); }
      });
      ws.on('close', (code) => {
        if (ws !== this.ws) return; // 旧连接的迟到事件：不能影响新连接
        if (this._hb) { clearInterval(this._hb); this._hb = null; }
        this.ready = false;
        this._starting = null;
        this.ws = null;
        for (const p of this.pending.values()) p.reject(new Error('app-server connection closed'));
        this.pending.clear();
        this.emit('status', { state: 'exited', code, signal: null });
        if (!this._stopped) this._scheduleReconnect();
      });
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this._stopped) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.start().catch(() => {});
    }, 2000);
    this._reconnectTimer.unref?.();
  }

  _startStdio() {
    return new Promise((resolve, reject) => {
      // thread_unload_delay_secs：会话空闲 N 秒后自动从 app-server 卸载，
      // 释放它对客户端的独占写锁（~/.codex/thread-writer-locks/*.lock）；
      // 否则网关会一直占着会话写锁，导致电脑端读不到最新/写不进去（不同步）。
      const idleSecs = Number(process.env.THREAD_UNLOAD_DELAY_SECS ?? 30);
      const args = ['app-server'];
      if (Number.isFinite(idleSecs) && idleSecs > 0) args.push('-c', `thread_unload_delay_secs=${Math.floor(idleSecs)}`);
      const child = spawn(this.codexBin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
      });
      this.child = child;

      child.on('error', (err) => {
        this.ready = false;
        this._starting = null;
        this.emit('status', { state: 'error', error: String(err) });
        reject(err);
      });
      child.on('exit', (code, signal) => {
        this.ready = false;
        this._starting = null;
        this.emit('status', { state: 'exited', code, signal });
        for (const p of this.pending.values()) p.reject(new Error('app-server exited'));
        this.pending.clear();
      });

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => this._onLine(line));
      child.stderr.on('data', (d) => {
        this.lastStderr = (this.lastStderr + d.toString()).slice(-4000);
      });

      this._request('initialize', {
        clientInfo: { name: 'codex-mobile', title: '随身办公', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
        .then((res) => {
          this.ready = true;
          this.emit('status', { state: 'ready', info: res });
          resolve(res);
        })
        .catch((err) => {
          this.ready = false;
          this._starting = null;
          reject(err);
        });
    });
  }

  async ensureReady() {
    if (this.wsUrl) {
      const stale = this._pongAt && Date.now() - this._pongAt > 45000;
      if (stale && this.ws) {
        // 半开连接：先拆掉再重连，避免把请求发进一个已死的 socket
        console.log('[codex] stale connection detected, reconnecting');
        try { this.ws.removeAllListeners(); this.ws.terminate(); } catch {}
        this.ws = null; this.ready = false; this._starting = null;
      }
      if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) return;
    } else if (this.ready && this.child && !this.child.killed) return;
    await this.start();
  }

  request(method, params) {
    return this._request(method, params);
  }

  respond(id, result, method) {
    // 服务端请求（如审批）的回执需带 method 标签：{id, method, response}
    const msg = { jsonrpc: '2.0', id };
    if (method) { msg.method = method; msg.response = result; }
    else msg.result = result;
    this._write(msg);
  }

  respondError(id, code, message) {
    this._write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  _write(obj) {
    if (this.wsUrl) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('app-server not running');
      this.ws.send(JSON.stringify(obj));
      return;
    }
    if (!this.child || !this.child.stdin.writable) throw new Error('app-server not running');
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  _request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this._write({ jsonrpc: '2.0', id, method, params: params ?? {} });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
        return;
      }
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout after ${this.requestTimeoutMs}ms: ${method}`));
        }
      }, this.requestTimeoutMs);
    });
  }

  _onLine(line) {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { this.emit('raw', line); return; }

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method) { this.emit('serverRequest', msg); return; }
    if (hasId) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) this.emit('notification', msg);
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.ready = false;
    this._starting = null;
  }
}
