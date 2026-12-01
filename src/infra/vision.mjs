import { readFile } from 'node:fs/promises';

/**
 * 视觉输入：下载图片 → 四道闸 → base64 → Ollama(qwen3-vl) → 描述文本。
 *
 * 失败一律返回 { ok:false, reason }，不抛异常：
 *   too-large | download-failed | timeout | empty | http-error
 */

function sniffMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return 'image/png';
}

/** 读一小段响应正文用于日志：Ollama 的真原因写在 body 里，不在状态码上。 */
async function readSnippet(res, max = 300) {
  try {
    const t = await res.text();
    return String(t).replace(/\s+/g, ' ').trim().slice(0, max);
  } catch {
    return '';
  }
}

function isHttp(url) {
  return /^https?:\/\//i.test(url);
}

export class Vision {
  constructor(config = {}, log = console.log) {
    this.config = config;
    this.log = log;
  }

  get enabled() {
    return this.config.enabled === true;
  }

  get useAsync() {
    return this.config.async !== false;
  }

  /** 下载 / 读取图片，返回 Buffer 或失败原因。 */
  async _load(url) {
    const maxBytes = this.config.maxBytes ?? 5 * 1024 * 1024;
    const timeoutMs = this.config.timeoutMs ?? 30000;

    if (!isHttp(url)) {
      // 本地路径（NapCat 同机时的 image.file）
      try {
        const buf = await readFile(url);
        if (buf.length > maxBytes) return { ok: false, reason: 'too-large' };
        return { ok: true, data: buf };
      } catch {
        return { ok: false, reason: 'download-failed' };
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
      if (!res.ok || !res.body) return { ok: false, reason: 'download-failed' };

      // 第二道：Content-Length 预判
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared && declared > maxBytes) return { ok: false, reason: 'too-large' };

      // 第三道：流式计数兜底
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) {
          try {
            controller.abort();
          } catch {
            /* ignore */
          }
          return { ok: false, reason: 'too-large' };
        }
        chunks.push(Buffer.from(value));
      }
      return { ok: true, data: Buffer.concat(chunks) };
    } catch (e) {
      const aborted = e?.name === 'AbortError';
      return { ok: false, reason: aborted ? 'timeout' : 'download-failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 调一次多模态推理。opts 是 Ollama OpenAI 兼容端点的可选参数
   *（temperature / format:'json' 等），透传进请求 body。
   */
  async _call(buf, opts = {}) {
    const mime = sniffMime(buf);
    const body = {
      model: this.config.model,
      stream: false,
      ...opts,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: this.config.prompt || '用一两句中文描述这张图片的内容。' },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${buf.toString('base64')}` } },
          ],
        },
      ],
    };

    const res = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 50000),
    });
    if (!res.ok) {
      // 非 200 不能一律压成 empty：Ollama 的 500 里才有真原因（图片撑爆 ctx / OOM / 模型没加载完）
      const brief = await readSnippet(res);
      return { ok: false, reason: 'http-error', detail: `HTTP ${res.status}${brief ? `: ${brief}` : ''}` };
    }
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content;
    if (typeof text === 'string' && text.trim()) return { ok: true, text: text.trim() };
    return { ok: false, reason: 'empty', detail: `HTTP ${res.status} but content empty: ${JSON.stringify(json).slice(0, 200)}` };
  }

  /**
   * 多图描述。契约：不抛异常，失败返回 {ok:false, reason}。
   *
   * v2（此前只处理 images[0]，多图只描述第一张，数量与内容对不上）：
   *   - 遍历全部图片，单图失败不逃逸（每张独立 try/catch，per infra 契约 SHOULD）
   *   - 部分成功 → { ok:true, text, failed }；文案由调用方拼，本层不持有文案
   *   - 全部失败 → reason 归并，归并值必须是 normalizeVisionError 认识的四枚举之一
   *
   * @param {Array<{url?:string,file?:string}>} images
   * @param {object} [opts] Ollama 可选参数（temperature / format:'json' 等）
   * @returns {Promise<{ok:true,text:string,failed:number} | {ok:false,reason:string}>}
   */
  async describe(images, opts = {}) {
    if (!images?.length) return { ok: false, reason: 'empty' };

    const parts = [];
    const failures = [];

    for (let i = 0; i < images.length; i++) {
      const url = images[i]?.url || images[i]?.file;
      if (!url) {
        failures.push('download-failed');
        this.log(`[vision] image#${i} no url/file`);
        continue;
      }
      // 单图 try/catch：fetch / AbortSignal.timeout 抛错不带走整批
      try {
        const loaded = await this._load(url);
        if (!loaded.ok) {
          failures.push(loaded.reason);
          this.log(`[vision] image#${i} load failed reason=${loaded.reason} url=${url.slice(0, 60)}`);
          continue;
        }
        const res = await this._call(loaded.data, opts);
        if (res.ok) {
          parts.push(res.text);
        } else {
          failures.push(`${res.reason} ${res.detail ? ` (${res.detail})` : ''}`);
          this.log(`[vision] image#${i} call returned ${res.reason} ${res.detail ? ` (${res.detail})` : ''}`);
        }
      } catch (e) {
        const aborted = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        const reason = aborted ? 'timeout' : 'empty';
        failures.push(reason);
        this.log(`[vision] image#${i} threw ${e.message} → ${reason}`);
      }
    }

    if (parts.length === 0) {
      // 全失败：优先归并为非 too-large 的原因——纯 too-large 是用户图就那么大
      //（调用方走 tooLargeReply 且不 note），混杂失败说明服务侧有问题（记 note）。
      // failures 非空由「images 非空 + 无一部分成功」保证。
      const reason = failures.find((r) => r !== 'too-large') ?? 'too-large';
      this.log(`[vision] all ${failures.length} image(s) failed → ${reason}`);
      return { ok: false, reason };
    }

    const failed = failures.length;
    if (failed > 0) this.log(`[vision] partial: ${parts.length} ok, ${failed} failed`);
    return { ok: true, text: parts.join('\n'), failed };
  }
}
