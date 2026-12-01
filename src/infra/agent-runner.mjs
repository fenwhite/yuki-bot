/**
 * 执行层（前半）：调一次 DSH + 会话映射 + token 额度 + 熔断。
 *
 * 从 router 抽出，因为"模型怎么被调用"和"消息怎么被投递"是两件事。
 * 这里不碰 OneBot、不碰回复协议；失败只返回结果，让调用方决定发什么。
 *
 * 状态（failureStreak / circuitUntil）放在实例上：Router 与主动会话可以
 * 共用同一个实例，也可以各自建一个（主动会话的失败不应该打乱被动熔断）。
 */

export class AgentRunner {
  /**
   * @param {{config:object, sessions:object, usage?:object, callDsh:Function, log?:Function}} opts
   */
  constructor({ config, sessions, usage, callDsh, log }) {
    this.config = config;
    this.sessions = sessions;
    this.usage = usage || null;
    this.callDsh = callDsh;
    this.log = log || console.log;
    this.failureStreak = 0;
    this.circuitUntil = 0;
  }

  isCircuitOpen() {
    return Date.now() < this.circuitUntil;
  }

  /**
   * 额度检查。豁免账号（exempt）直接放行，也不累计统计。
   * @returns {null | 'global' | 'user'}
   */
  checkQuota(userId, exempt = false) {
    if (exempt || !this.usage) return null;
    return this.usage.check(userId, this.config.dailyTokenLimit, this.config.perUserDailyTokenLimit);
  }

  /**
   * 跑一轮 agent。
   *
   * @param {{sessionKey:string, taskText:string, userId:number|string,
   *          exempt?:boolean, meta?:string, isMaster?:boolean}} opts
   * @returns {Promise<{ok:true, text:string, sessionId:?string, usage:?object}
   *                 | {ok:false, code:string, message:string, usage:?object}>}
   */
  async run({ sessionKey, taskText, userId, exempt = false, meta = '', isMaster = false }) {
    let sessionId = this.sessions.get(sessionKey);

    this.log(
      `[agent-runner] processing ${meta} sid=${sessionId || '(new)'}${isMaster ? ' [master]' : ''} ` +
        `taskText=${JSON.stringify(taskText)}`
    );

    let result = await this.callDsh({ text: taskText, sessionId, config: this.config, log: this.log });

    // SESSION_MISSING → 删映射重建一次
    if (!result.ok && result.code === 'SESSION_MISSING') {
      this.log(`[agent-runner] session missing, rebuilding for ${sessionKey}`);
      await this.sessions.delete(sessionKey);
      result = await this.callDsh({ text: taskText, sessionId: null, config: this.config, log: this.log });
    }

    if (!result.ok) {
      this.failureStreak++;
      const threshold = this.config.circuitThreshold || 5;
      if (this.failureStreak >= threshold) {
        this.circuitUntil = Date.now() + (this.config.circuitCooldownMs || 600000);
        this.log(
          `[agent-runner] circuit opened for ${this.config.circuitCooldownMs / 1000}s after ${this.failureStreak} failures`
        );
      }
      this.log(`[agent-runner] dsh failed: ${result.code} ${result.message}`);
      // 失败也消耗 token，一并计入额度（豁免账号不计）
      if (this.usage && result.usage && !exempt) await this.usage.add(userId, result.usage.totalTokens);
      return { ok: false, code: result.code, message: result.message, usage: result.usage };
    }

    this.failureStreak = 0;

    // 记录 sessionId（首次调用后从 session 事件拿到）
    if (result.sessionId && result.sessionId !== sessionId) {
      await this.sessions.set(sessionKey, result.sessionId);
      this.log(`[agent-runner] session stored for ${sessionKey}: ${result.sessionId}`);
    }

    if (result.usage) {
      if (this.usage && !exempt) await this.usage.add(userId, result.usage.totalTokens);
      this.log(
        `[agent-runner] usage: in=${result.usage.inputTokens} out=${result.usage.outputTokens} ` +
          `cache=${result.usage.cacheReadTokens || 0} round=${result.usage.totalTokens}` +
          (exempt
            ? ' (exempt, not counted)'
            : ` dayTotal=${this.usage ? this.usage.total : 'n/a'} userUsed=${this.usage ? this.usage.usedBy(userId) : 'n/a'}`)
      );
    }

    this.log(`[agent-runner] sid=${sessionId || result.sessionId} dsh ok: ${result.text}`);

    return { ok: true, text: result.text, sessionId: result.sessionId, usage: result.usage };
  }
}
