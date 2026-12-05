import { setTimeout as delay } from 'node:timers/promises';
import { safeError } from './bot.mjs';

export class QqGateway {
  constructor({ api, bot, log = console.log, WebSocketImpl = WebSocket, wait = delay }) {
    Object.assign(this, { api, bot, log, WebSocketImpl, wait });
    this.stopped = false; this.socket = null; this.sequence = null;
    this.sessionId = null; this.heartbeatTimer = null; this.heartbeatPending = false;
    this.retry = 0; this.wakeup = new AbortController();
  }

  async run() {
    while (!this.stopped) {
      try {
        const outcome = await this.connect();
        if (outcome.fatal) throw Object.assign(new Error(outcome.reason), { fatal: true });
        if ([4006, 4007].includes(outcome.code) || (outcome.code >= 4900 && outcome.code <= 4913)) this.resetSession();
      } catch (error) {
        if (this.stopped) break;
        if (error.fatal || [401, 403].includes(error.status)) throw error;
        this.log('QQ 连接暂时中断：' + safeError(error));
      }
      if (this.stopped) break;
      const milliseconds = Math.min(30000, 1000 * 2 ** Math.min(this.retry++, 5));
      this.log('将在 ' + milliseconds / 1000 + ' 秒后重新连接 QQ。');
      try { await this.wait(milliseconds, undefined, { signal: this.wakeup.signal }); }
      catch (error) { if (!this.stopped) throw error; }
    }
  }

  async connect() {
    const url = await this.api.gateway();
    const token = await this.api.accessToken();
    if (this.stopped) return { code: 1000 };
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new this.WebSocketImpl(url);
      this.socket = socket;
      const settle = (error, outcome = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
        this.heartbeatPending = false;
        if (this.socket === socket) this.socket = null;
        if (error) reject(error); else resolve(outcome);
      };
      const timeout = setTimeout(() => {
        socket.close(1000, 'handshake timeout');
        settle(new Error('QQ 网关握手超时。'));
      }, 25000);
      timeout.unref?.();
      socket.onmessage = event => {
        try {
          if (settled) return;
          const payload = JSON.parse(String(event.data));
          if (Number.isInteger(payload.s)) this.sequence = payload.s;
          switch (payload.op) {
            case 10: {
              const interval = Number(payload.d?.heartbeat_interval);
              if (!Number.isFinite(interval) || interval < 1000 || interval > 120000) {
                throw new Error('QQ 网关心跳参数无效。');
              }
              if (this.sessionId && this.sequence !== null) {
                this.send({ op: 6, d: { token: 'QQBot ' + token, session_id: this.sessionId, seq: this.sequence } });
              } else {
                this.send({ op: 2, d: {
                  token: 'QQBot ' + token, intents: 1 << 25, shard: [0, 1],
                  properties: { $os: process.platform, $browser: 'qq-ai-chatbot', $device: 'qq-ai-chatbot' },
                } });
              }
              clearInterval(this.heartbeatTimer);
              this.heartbeatTimer = setInterval(() => this.heartbeat(), interval);
              this.heartbeatTimer.unref?.();
              break;
            }
            case 0:
              if (payload.t === 'READY') {
                this.sessionId = payload.d?.session_id;
                this.retry = 0; clearTimeout(timeout);
                this.log('QQ 机器人已连接，可以在 QQ 里发消息了。');
              } else if (payload.t === 'RESUMED') {
                this.retry = 0; clearTimeout(timeout);
                this.log('QQ 会话已恢复。');
              } else {
                Promise.resolve(this.bot.handle(payload)).catch(error => {
                  this.log('处理 QQ 消息失败：' + safeError(error));
                });
              }
              break;
            case 11: this.heartbeatPending = false; break;
            case 1:
              this.send({ op: 1, d: this.sequence });
              this.heartbeatPending = true;
              break;
            case 7:
              settle(null, { code: 7 }); socket.close(1000, 'reconnect'); break;
            case 9:
              if (!this.sessionId) {
                settle(null, { fatal: true, reason: 'QQ 网关拒绝鉴权。请检查 AppID、AppSecret、单聊事件权限及平台要求的 IP 白名单。' });
              } else { this.resetSession(); settle(null, { code: 9 }); }
              socket.close(1000, 'invalid session'); break;
          }
        } catch (error) { settle(error); socket.close(1000, 'invalid payload'); }
      };
      socket.onclose = event => {
        const fatal = [4001, 4002, 4004, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(event.code);
        settle(null, { code: event.code, fatal, reason: 'QQ 网关拒绝连接（code=' + event.code + '），请检查机器人的配置、单聊事件权限及平台要求的 IP 白名单。' });
      };
      socket.onerror = () => {
        settle(new Error('QQ WebSocket 连接失败，请检查网络。'));
        try { socket.close(); } catch {}
      };
    });
  }

  heartbeat() {
    if (this.heartbeatPending) {
      this.log('QQ 心跳未确认，正在重新连接。');
      this.socket?.close(1000, 'heartbeat missed'); return;
    }
    this.send({ op: 1, d: this.sequence });
    this.heartbeatPending = true;
  }

  send(payload) {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(payload));
  }

  resetSession() { this.sessionId = null; this.sequence = null; }

  stop() {
    this.stopped = true; this.wakeup.abort();
    clearInterval(this.heartbeatTimer);
    this.socket?.close(1000, 'shutdown');
  }
}
