import { existsSync } from 'node:fs';
import { mkdir, writeFile, rename, readdir, stat, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { docHandle } from '../store/ports.mjs';

/**
 * 语音输出：文本 → GPT-SoVITS 合成 → wav 缓存文件。
 *
 * 契约（v2 语音方案 §5）：
 *   - 失败一律返回 { ok:false, reason }，不抛异常：
 *     empty | too-long | unsupported-emotion | tts-failed | timeout | write-failed
 *   - 缓存键 sha1(emotion + "\0" + lang + "\0" + text)，命中跳过 TTS 直接发；
 *     lang 入键是为了避免回退语种（textLanguage）合成的文件被 auto 误命中；
 *   - 限频（cooldown / 每小时 / 每日）在 canSend 检查、noteSent 计数，
 *     跨重启保留当日计数（data/voice-rates.json，延迟落盘）；
 *   - 请求走原生 fetch（undici 不读 HTTP_PROXY 环境变量，直连 127.0.0.1 不会被代理拦）。
 *
 * API 契约（2026-10-23 对 GPT-SoVITS api.py 实测）：
 *   POST <endpoint>（根路径，不是 /tts）
 *   { text, text_language, refer_wav_path, prompt_text, prompt_language }
 *   响应：wav 二进制
 *
 * 语种策略（2026-10-23 按 api.py 源码 + 实测确定）：
 *   优先 text_language=auto——api.py 的 auto 分支走 LangSegmenter
 *   按语种切分，中/日/英混合文本各按各的音素合成（实测纯中/纯日/
 *   中日混合 5 组全部 200）。auto 整体失败时退回配置的 textLanguage
 *   （默认 zh）。不能固定用 zh：api.py 的 zh 分支会把日文假名也强制
 *   按中文音素念（源码注释"因无法区别中日韩文汉字,以用户输入为准"），
 *   日文回复听着发虚就是这个原因。
 */

const RATES_SAVE_DEBOUNCE_MS = 2000;

export class Voice {
  /**
   * @param {object} options
   * @param {object} options.config config.json 的 voice 块
   * @param {string} options.cacheDir 合成缓存目录（绝对路径；二进制缓存留文件系统）
   * @param {object} [options.ratesDoc] 限频计数 DocPort（storage-plan）
   * @param {string} [options.ratesName] 限频计数逻辑名（默认 voice-rates.json）
   * @param {Function} [options.log]
   */
  constructor({ config = {}, cacheDir, ratesDoc, ratesName, log = console.log }) {
    this.config = config;
    this.log = typeof log === 'function' ? log : console.log;
    this.cacheDir = path.resolve(cacheDir ?? '.');
    // 限频计数走 DocPort（sqlite 事务）——语义与旧实现一致
    this._rates = ratesDoc
      ? docHandle({ doc: ratesDoc, name: ratesName || 'voice-rates.json' })
      : null;

    this.endpoint = config.endpoint || 'http://127.0.0.1:9880/';
    this.textLanguage = config.textLanguage || 'zh';
    this.promptLanguage = config.promptLanguage || 'ja';
    this.maxChars = Number(config.maxChars) > 0 ? Number(config.maxChars) : 60;
    this.timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 60000;
    this.cacheMaxAgeDays = Number(config.cacheMaxAgeDays) > 0 ? Number(config.cacheMaxAgeDays) : 7;
    this.cacheMaxFiles = Number(config.cacheMaxFiles) > 0 ? Number(config.cacheMaxFiles) : 200;

    const rates = config.rates || {};
    this.cooldownMs = Number(rates.cooldownMs) >= 0 ? Number(rates.cooldownMs) : 60000;
    this.hourlyPerGroup = Number(rates.hourlyPerGroup) > 0 ? Number(rates.hourlyPerGroup) : 5;
    this.hourlyPrivate = Number(rates.hourlyPrivate) > 0 ? Number(rates.hourlyPrivate) : 2;
    this.dailyTotal = Number(rates.dailyTotal) > 0 ? Number(rates.dailyTotal) : 10;

    /** @type {Record<string, {ref:string, prompt?:string}>} */
    this.emotions = config.emotions || {};

    // —— 限频状态（内存态，延迟落盘）——
    this.lastSentAt = 0;
    this.dateKey = this._todayKey();
    this.daily = 0;
    this.hourKey = this._hourKey(Date.now());
    /** @type {Map<string, number>} scopeKey -> 本小时已发条数 */
    this.hourly = new Map();
    this._ratesDirty = false;
    this._ratesTimer = null;

    // 启动自检：标记缺失参考音频的情绪（不删配置，synth 时兜底）
    this.unavailableEmotions = new Set();
    for (const [name, emo] of Object.entries(this.emotions)) {
      const ref = typeof emo?.ref === 'string' ? emo.ref : '';
      if (!ref || !existsSync(path.resolve(ref))) {
        this.unavailableEmotions.add(name);
        this.log(`[voice] WARN: emotion "${name}" ref audio missing: ${ref || '(empty)'}`);
      }
    }
  }

  get enabled() {
    return this.config.enabled === true;
  }

  // ——— 限频 ———

  _todayKey(now = Date.now()) {
    const d = new Date(now);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  _hourKey(now = Date.now()) {
    return Math.floor(now / 3600000);
  }

  _scopeKey(scope) {
    return `${scope?.kind === 'private' ? 'private' : 'group'}:${scope?.id ?? '-'}`;
  }

  /** 跨天 / 跨小时自动翻窗。 */
  _rollWindows(now = Date.now()) {
    const dateKey = this._todayKey(now);
    if (dateKey !== this.dateKey) {
      this.dateKey = dateKey;
      this.daily = 0;
    }
    const hourKey = this._hourKey(now);
    if (hourKey !== this.hourKey) {
      this.hourKey = hourKey;
      this.hourly = new Map();
    }
  }

  /**
   * 发送前检查限频。
   * @param {{kind:'group'|'private', id:number|string}} scope
   * @returns {{ok:boolean, reason?:string}}
   */
  canSend(scope) {
    if (!this.enabled) return { ok: false, reason: 'disabled' };
    const now = Date.now();
    this._rollWindows(now);

    if (now - this.lastSentAt < this.cooldownMs) {
      return { ok: false, reason: 'cooldown' };
    }
    if (this.daily >= this.dailyTotal) {
      return { ok: false, reason: 'daily' };
    }
    const cap = scope?.kind === 'private' ? this.hourlyPrivate : this.hourlyPerGroup;
    const used = this.hourly.get(this._scopeKey(scope)) || 0;
    if (used >= cap) {
      return { ok: false, reason: 'hourly' };
    }
    return { ok: true };
  }

  /** 合成成功后调用，计数并延迟落盘。 */
  noteSent(scope) {
    const now = Date.now();
    this._rollWindows(now);
    this.lastSentAt = now;
    this.daily += 1;
    const key = this._scopeKey(scope);
    this.hourly.set(key, (this.hourly.get(key) || 0) + 1);
    this._ratesDirty = true;
    this._scheduleSaveRates();
  }

  _scheduleSaveRates() {
    if (!this._rates || this._ratesTimer) return;
    this._ratesTimer = setTimeout(() => {
      this._ratesTimer = null;
      if (!this._ratesDirty) return;
      this._ratesDirty = false;
      this._saveRates().catch((e) => this.log(`[voice] rates save failed: ${e.message}`));
    }, RATES_SAVE_DEBOUNCE_MS);
  }

  async _saveRates() {
    if (!this._rates) return;
    const payload = {
      dateKey: this.dateKey,
      daily: this.daily,
      hourKey: this.hourKey,
      hourly: Object.fromEntries(this.hourly),
      lastSentAt: this.lastSentAt,
    };
    // DocPort 原子写（file 驱动内部是唯一名 tmp + rename，Windows EPERM 已防）
    await this._rates.write(payload);
    await this._rates.flush();
  }

  /** 启动时加载限频计数（跨重启保留当日/当小时计数）。 */
  async loadRates() {
    if (!this._rates) return;
    try {
      const s = await this._rates.read();
      if (!s) return;
      const now = Date.now();
      if (s.dateKey === this._todayKey(now)) {
        this.daily = Number(s.daily) || 0;
      }
      if (Number(s.hourKey) === this._hourKey(now) && s.hourly && typeof s.hourly === 'object') {
        for (const [k, v] of Object.entries(s.hourly)) {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) this.hourly.set(k, n);
        }
      }
      this.lastSentAt = Number(s.lastSentAt) || 0;
      this.log(`[voice] rates restored: daily=${this.daily}/${this.dailyTotal} hourly=${this.hourly.size} scope(s)`);
    } catch {
      // 首次运行或数据损坏：从零开始
    }
  }

  // ——— 合成 ———

  /** 语种候选：auto 优先，配置语种兜底（配置为 auto 时只试一次）。 */
  _langCandidates() {
    const langs = ['auto'];
    if (this.textLanguage && this.textLanguage !== 'auto') langs.push(this.textLanguage);
    return langs;
  }

  /** 缓存键含语种：回退语种合成的文件不会被 auto 误命中。 */
  _cacheKey(emotion, lang, text) {
    return createHash('sha1').update(`${emotion}\0${lang}\0${text}`).digest('hex');
  }

  /**
   * 合成语音。
   * @param {string} text 要朗读的文本（已去表情包 token）
   * @param {string} emotion 情绪 key
   * @returns {Promise<{ok:true, file:string, cached?:boolean} | {ok:false, reason:string}>}
   */
  async synth(text, emotion) {
    const clean = String(text ?? '').trim();
    const chars = Array.from(clean).length; // 按字符数（code point），不是字节
    if (chars === 0) return { ok: false, reason: 'empty' };
    if (chars > this.maxChars) {
      this.log(`[voice] skip: too-long (${chars} > ${this.maxChars})`);
      return { ok: false, reason: 'too-long' };
    }

    const emo = this.emotions[emotion];
    if (!emo || this.unavailableEmotions.has(emotion)) {
      return { ok: false, reason: 'unsupported-emotion' };
    }
    const refAbs = path.resolve(emo.ref);
    if (!existsSync(refAbs)) {
      this.log(`[voice] WARN: ref audio missing at synth time: ${refAbs}`);
      return { ok: false, reason: 'unsupported-emotion' };
    }

    const langs = this._langCandidates();

    // 缓存查找：任一语种命中即用（同文本同情绪只可能有一种成功的语种）
    for (const lang of langs) {
      const cacheFile = path.join(this.cacheDir, `${this._cacheKey(emotion, lang, clean)}.wav`);
      if (existsSync(cacheFile)) {
        this.log(`[voice] cache hit ${this._cacheKey(emotion, lang, clean).slice(0, 8)} emotion=${emotion} lang=${lang} chars=${chars}`);
        return { ok: true, file: cacheFile, cached: true };
      }
    }

    // 请求体字段名以 GPT-SoVITS api.py 源码为准（text_language / refer_wav_path / prompt_language）
    let lastReason = 'tts-failed';
    for (const lang of langs) {
      const cacheFile = path.join(this.cacheDir, `${this._cacheKey(emotion, lang, clean)}.wav`);
      const body = {
        text: clean,
        text_language: lang,
        refer_wav_path: refAbs,
        prompt_text: emo.prompt ?? '',
        prompt_language: this.promptLanguage,
      };

      try {
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          this.log(`[voice] tts failed: HTTP ${res.status} (lang=${lang})`);
          lastReason = 'tts-failed';
          continue;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 1024) {
          // 正常一句语音远大于 1KB；过小基本是错误页/空响应
          this.log(`[voice] tts failed: suspicious response size ${buf.length} (lang=${lang})`);
          lastReason = 'tts-failed';
          continue;
        }
        const wrote = await this._writeCache(cacheFile, buf);
        if (!wrote) return { ok: false, reason: 'write-failed' };
        this.log(`[voice] synth ok emotion=${emotion} lang=${lang} chars=${chars} bytes=${buf.length}`);
        return { ok: true, file: cacheFile };
      } catch (e) {
        const aborted = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        this.log(`[voice] synth error (lang=${lang}): ${e.message}`);
        // 超时是整句的问题，换语种重试只会再等一个 timeoutMs
        if (aborted) return { ok: false, reason: 'timeout' };
        lastReason = 'tts-failed';
      }
    }
    return { ok: false, reason: lastReason };
  }

  /** 原子写缓存：tmp + rename，失败清理 tmp。 */
  async _writeCache(file, buf) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(this.cacheDir, { recursive: true });
      await writeFile(tmp, buf);
      await rename(tmp, file);
      return true;
    } catch (e) {
      this.log(`[voice] cache write failed: ${e.message}`);
      try {
        await unlink(tmp);
      } catch {
        /* ignore */
      }
      return false;
    }
  }

  // ——— 缓存清理 ———

  /** 启动时清理：超龄文件 + 超出总量的最旧文件。 */
  async cleanCache() {
    let entries;
    try {
      await mkdir(this.cacheDir, { recursive: true });
      entries = await readdir(this.cacheDir);
    } catch (e) {
      this.log(`[voice] cache dir init failed: ${e.message}`);
      return;
    }

    const maxAgeMs = this.cacheMaxAgeDays * 86400000;
    const now = Date.now();
    const files = [];
    for (const name of entries) {
      if (!name.endsWith('.wav')) continue;
      const full = path.join(this.cacheDir, name);
      try {
        const st = await stat(full);
        if (!st.isFile()) continue;
        files.push({ full, mtimeMs: st.mtimeMs });
        if (now - st.mtimeMs > maxAgeMs) {
          await unlink(full).catch(() => {});
        }
      } catch {
        /* 文件在读期间被删：忽略 */
      }
    }

    const alive = files.filter((f) => existsSync(f.full)).sort((a, b) => a.mtimeMs - b.mtimeMs);
    let overflow = alive.length - this.cacheMaxFiles;
    for (const f of alive) {
      if (overflow <= 0) break;
      await unlink(f.full).catch(() => {});
      overflow--;
    }
    if (alive.length !== files.length || overflow > 0) {
      this.log(`[voice] cache cleaned: ${alive.length} kept, max=${this.cacheMaxFiles}, maxAge=${this.cacheMaxAgeDays}d`);
    }
  }

  /** 启动加载：限频计数 + 缓存清理。 */
  async load() {
    await this.loadRates();
    await this.cleanCache();
  }
}
