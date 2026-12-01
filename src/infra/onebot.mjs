import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';

/**
 * 从 WS 升级请求中提取 access_token（OneBot 11 两种标准传递方式都支持）：
 *   1. Authorization: Bearer <token> 请求头 —— NapCat 反向 WS 客户端实际使用的方式
 *      （见 napcat.mjs tryConnect: headers.Authorization = `Bearer ${token}`，URL 不带 query）
 *   2. URL query ?access_token=<token> —— OneBot 11 规范允许的另一种方式
 * @param {import('http').IncomingMessage} req
 * @returns {string} 提取到的 token；没有则返回 ''
 */
function extractToken(req) {
  const auth = req?.headers?.authorization || '';
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  try {
    return new URL(req?.url || '/', 'http://127.0.0.1').searchParams.get('access_token') || '';
  } catch {
    return '';
  }
}


/**
 * 反向 WebSocket 服务端（plan §4.1 / v1.1 §5）。
 *
 * bridge 当服务端监听 ws://127.0.0.1:6700/onebot，
 * NapCat 当客户端连过来推送事件；bridge 通过 send_group_msg 发消息。
 *
 * array 消息格式：message 是 [{type, data}] 数组。
 */
export class OneBot {
  constructor(config, log) {
    this.config = config;
    this.log = log || console.log;
    this.wss = null;
    this.ws = null;          // 当前活动连接（NapCat 一般只连一个）
    this.pending = new Map(); // echo -> {resolve, reject, timer}
    this.onEvent = null;
  }

  start(onEvent) {
    this.onEvent = onEvent;
    this.wss = new WebSocketServer(
      {
        host: '127.0.0.1',
        port: this.config.wsPort,
        path: this.config.wsPath,
        // access_token 校验（安全审计风险点 #1）：在 HTTP upgrade 阶段拒绝，
        // 握手不完成，伪造连接根本建立不起来。
        // 支持 Bearer 头（NapCat 反向 WS 客户端实际方式）+ query 参数两种传递
        verifyClient: (info, cb) => {
          const expected = this.config.wsToken;
          if (!expected) return cb(true);
          if (extractToken(info.req) === expected) return cb(true);
          this.log(`[onebot] REJECTED connection from ${info.req.socket.remoteAddress}: invalid access_token`);
          cb(false, 401, 'invalid access_token');
        },
      },
      () => {
        this.log(`[onebot] listening on ws://127.0.0.1:${this.config.wsPort}${this.config.wsPath}`);
      }
    );

    this.wss.on('connection', (ws, req) => {
      // 二道防线：即使 verifyClient 被绕过，连接层再校验一次
      const expected = this.config.wsToken;
      if (expected && extractToken(req) !== expected) {
        this.log(`[onebot] REJECTED (layer2) connection from ${req.socket.remoteAddress}: invalid access_token`);
        try { ws.close(4401, 'invalid access_token'); } catch {}
        return;
      }

      this.log(`[onebot] client connected from ${req.socket.remoteAddress}`);
      // NapCat 重连时会建新连接，替换旧连接
      if (this.ws && this.ws !== ws && this.ws.readyState === ws.OPEN) {
        this.log('[onebot] replacing existing connection');
        try { this.ws.close(); } catch {}
      }
      this.ws = ws;
      ws.on('message', (raw) => this._handleMessage(raw.toString('utf8')));
      ws.on('close', () => {
        this.log('[onebot] client disconnected');
        if (this.ws === ws) this.ws = null;
      });
      ws.on('error', (err) => this.log(`[onebot] ws error: ${err.message}`));
    });

    this.wss.on('error', (err) => this.log(`[onebot] server error: ${err.message}`));
  }

  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    // API 回包：带 echo 的是 send_group_msg 的响应
    if (msg.echo && this.pending.has(msg.echo)) {
      const p = this.pending.get(msg.echo);
      this.pending.delete(msg.echo);
      clearTimeout(p.timer);
      // NapCat 回包 status: 'ok' | 'async' | 'failed'
      if (msg.status === 'ok' || msg.status === 'async') p.resolve(msg);
      else p.reject(new Error(`send failed: ${msg.msg || msg.status || 'unknown'}`));
      return;
    }
    // 事件
    if (msg.post_type && this.onEvent) {
      // 诊断日志：心跳太吵，过滤掉；其他事件打一行便于排查
      if (!(msg.post_type === 'meta_event' || msg.meta_event_type === 'heartbeat')) {
        const brief = msg.post_type === 'message'
          ? `${msg.post_type}/${msg.message_type} gid=${msg.group_id} uid=${msg.user_id} mid=${msg.message_id}`
          : `${msg.post_type}/${msg.meta_event_type || msg.notice_type || ''} ${msg.sub_type || ''}`.trim();
        this.log(`[onebot] event: ${brief}`);

        try { this.onEvent(msg); } catch (e) { this.log(`***ERROR [onebot] onEvent error: ${e.message}`); }
      }
    }
  }

  /**
   * 统一 API 调用：写一条带 echo 的请求，等回包。
   * @param {string} action OneBot action 名
   * @param {object} params action 参数
   * @returns {Promise<object>} NapCat 回包
   */
  _call(action, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== this.ws.OPEN) {
        reject(new Error('ws not connected'));
        return;
      }
      const echo = 'r-' + randomBytes(6).toString('hex');
      const payload = { action, params, echo };
      const timer = setTimeout(() => {
        if (this.pending.has(echo)) {
          this.pending.delete(echo);
          reject(new Error(`${action} timeout (10s)`));
        }
      }, 10000);
      this.pending.set(echo, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(echo);
          reject(err);
        }
      });
    });
  }

  /**
   * 发送群消息。
   * @param {number} groupId
   * @param {Array} segments OneBot array 消息段 [{type:'text',data:{text}}]
   */
  sendGroupMsg(groupId, segments) {
    return this._call('send_group_msg', { group_id: groupId, message: segments });
  }

  /**
   * 发送私聊消息。
   * @param {number} userId 对方 QQ 号
   * @param {Array} segments OneBot array 消息段
   */
  sendPrivateMsg(userId, segments) {
    return this._call('send_private_msg', { user_id: userId, message: segments });
  }

  /**
   * 查询消息详情（OneBot `get_msg`）。
   *
   * 用于展开 reply 段引用内容：Router 的 _resolveReplies 拿 reply 段的
   * message_id 调此方法，返回消息段数组供解析。
   *
   * 注意：本方法直接返回 `_call` 的整包 `{ status, retcode, data, echo }`，
   * 由调用方按需解包（Router 侧取 `data.message`）。若日后要统一解包
   * 或加缓存，只需改这一个方法。
   *
   * @param {number|string} messageId 消息 ID（会被转成 Number，OneBot 要求整数）
   * @returns {Promise<{status: string, retcode: number, data?: object, echo: string}>}
   * @throws {Error} WS 未连接、超时（10s）或 NapCat 返回失败时 reject
   */
  queryMsgById(messageId) {
    return this._call('get_msg', { message_id: Number(messageId) });
  }

  close() {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      try { p.reject(new Error('closing')); } catch {}
    }
    this.pending.clear();
    if (this.wss) {
      this.wss.close();
      this.log('[onebot] server closed');
    }
  }
}
