import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { docHandle } from '../../store/ports.mjs';

/**
 * 表情贴纸：把 agent 文本里的 `[表情:NAME]` 换成 OneBot image 消息段。
 *
 * index.json:
 * { "version": 1, "stickers": [ { "token": "饿了", "file": "饿了.jpg", "alias": ["想吃"] } ] }
 */

export const TOKEN_PATTERN = /\[表情:([^\]]+)\]/g;

/**
 * 不定项占位：模型"想用但不知道有啥"时写 [表情:?]（兼容全角 ？）。
 * _runAgent 检测到它就刷新索引、把当前全部可用 NAME 注入到同一会话二次询问。
 */
const QUERY_PATTERN = /\[表情:[?？]\]/;

export class Stickers {
  /**
   * @param {object} options
   * @param {string} options.dir 贴纸目录（file 相对此目录解析；二进制留文件系统）
   * @param {object} [options.indexDoc] 索引 DocPort（storage-plan）
   * @param {string} [options.indexName] 索引逻辑名（默认 stickers-index.json）
   * @param {number} [options.maxPerMessage] 每次 render 最多替换几个，默认 1
   * @param {Function} [options.log] 日志函数，默认 console.log
   */
  constructor({ dir, indexDoc, indexName, maxPerMessage = 1, log = console.log } = {}) {
    this.dir = path.resolve(dir ?? '.');
    this.indexName = indexName || 'stickers-index.json';
    // 索引读走 DocPort（sqlite 的 docs 表）
    this._indexStore = indexDoc
      ? docHandle({ doc: indexDoc, name: this.indexName })
      : null;

    const limit = Number(maxPerMessage);
    this.maxPerMessage = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 1;

    this.log = typeof log === 'function' ? log : console.log;
    /** @type {Map<string, string>} token/alias -> 绝对文件路径 */
    this.map = new Map();
  }

  /** 已加载 token（含别名）数量。 */
  get size() {
    return this.map.size;
  }

  /**
   * 解析 file 为绝对路径，并保证它留在 dir 内。
   * @returns {{ abs: string } | { error: string }}
   */
  _resolveFile(file) {
    if (typeof file !== 'string' || file.length === 0) {
      return { error: 'invalid file' };
    }
    // 明确拒绝路径穿越（`..` 无论出现在哪里都视为不安全）
    if (file.includes('..')) {
      return { error: 'path traversal' };
    }

    const abs = path.resolve(this.dir, file);
    const rel = path.relative(this.dir, abs);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return { error: 'outside sticker dir' };
    }
    return { abs };
  }

  /**
   * 读 index.json 原始内容并 JSON.parse。读失败 / 坏 JSON 返回 null 并 WARN。
   * 供 load（启动语义）与 refresh（热更新）共用。
   * @returns {Promise<object|null>}
   */
  async _readIndex() {
    try {
      const parsed = await this._indexStore.read();
      return parsed ?? null;
    } catch (err) {
      this.log(`[stickers] WARN: cannot read index ${this.indexPath}: ${err.message}`);
      return null;
    }
  }

  /**
   * 把 parsed index.json 建成局部 Map（token/alias -> 绝对路径）。
   * 缺失文件、越权路径、坏条目都会 warn 并跳过，不抛异常。
   * 返回新建的 Map，不触碰 this.map——由调用方决定何时提交。
   * @param {object} parsed
   * @returns {Map<string,string>}
   */
  _buildIndex(parsed) {
    const map = new Map();
    const entries = Array.isArray(parsed?.stickers) ? parsed.stickers : [];
    for (const entry of entries) {
      if (!entry || typeof entry.token !== 'string' || entry.token.length === 0) {
        this.log(`[stickers] WARN: invalid entry in ${this.indexPath}: missing token`);
        continue;
      }

      const resolved = this._resolveFile(entry.file);
      if ('error' in resolved) {
        this.log(
          `[stickers] WARN: unsafe file "${String(entry.file)}" for token "${entry.token}" ` +
            `(${resolved.error}; must stay inside ${this.dir})`,
        );
        continue;
      }

      if (!existsSync(resolved.abs)) {
        this.log(`[stickers] WARN: missing file ${resolved.abs}`);
        continue;
      }

      map.set(entry.token, resolved.abs);

      const aliases = Array.isArray(entry.alias) ? entry.alias : [];
      for (const alias of aliases) {
        if (typeof alias === 'string' && alias.length > 0) {
          map.set(alias, resolved.abs);
        }
      }
    }
    return map;
  }

  /**
   * 启动加载：读 → 建 → 提交。读失败 / 坏 JSON 时保留空 map（启动即降级为纯文本）。
   */
  async load() {
    const parsed = await this._readIndex();
    this.map = parsed ? this._buildIndex(parsed) : new Map();
    return this;
  }

  /**
   * 热更新：重读 index.json，全部就绪才提交 map。
   * 读失败 / 坏 JSON 保留旧 map 并 WARN——不把还能用的渲染能力搞没。
   * 追加 / 改名表情后通过 [表情:?] 触发的二次注入即可拿到最新列表，无需重启。
   * @returns {Promise<boolean>} true=已刷新；false=读/解析失败保留旧 map
   */
  async refresh() {
    const parsed = await this._readIndex();
    if (!parsed) return false;
    this.map = this._buildIndex(parsed);
    return true;
  }

  /** 文本里是否有不定项占位 [表情:?]（兼容全角？）。 */
  hasQuery(text) {
    return QUERY_PATTERN.test(String(text ?? ''));
  }

  /**
   * 全部可用 NAME（token + 别名平铺）。索引为空返回 ''。
   * 平铺功能等价：token 和别名都是合法 NAME，二跳注入轮模型挑哪个都能 render。
   * 不做分组——别名列表本身就在 index.json 里，需要时直接读文件即可。
   */
  listAvailable() {
    return this.map.size > 0 ? [...this.map.keys()].join('、') : '';
  }

  /**
   * 把文本里的 `[表情:NAME]` 替换成 image 段。
   * 未知名/超出 maxPerMessage 的 token 原样保留。
   * @param {string} text
   * @returns {Array<{type: 'image'|'text', data: {file?: string, text?: string}}>}
   */
  render(text) {
    const input = String(text ?? '');
    const segments = [];
    const re = new RegExp(TOKEN_PATTERN.source, 'g');

    let last = 0;
    let replaced = 0;
    let match;

    while ((match = re.exec(input)) !== null) {
      const name = match[1];
      const file = this.map.get(name);
      if (!file || replaced >= this.maxPerMessage) continue;

      if (match.index > last) {
        segments.push({ type: 'text', data: { text: input.slice(last, match.index) } });
      }
      segments.push({ type: 'image', data: { file: pathToFileURL(file).href } });
      replaced += 1;
      last = re.lastIndex;
    }

    if (last < input.length) {
      segments.push({ type: 'text', data: { text: input.slice(last) } });
    }

    return segments;
  }

  /**
   * 每条消息的文本段数组 -> 扁平化后的 OneBot 消息段数组。
   * segments 是 string[][]，每条消息单独计数 maxPerMessage。
   * @param {string[][]} segments
   */
  applyToSegments(segments) {
    if (!Array.isArray(segments)) return [];
    return segments.map((texts) => {
      const list = Array.isArray(texts) ? texts : [texts];
      return list.flatMap((text) => this.render(text));
    });
  }
}

/**
 * 剥掉文本里所有 [表情:X]（X 为任意内容，含不定项 ?）。
 * 唯一调用点：`_runAgent` 在触发二跳前发现 stickers 索引为空时——此时根本没有
 * 可选表情，剥掉占位符只发正文，避免字面 `[表情:?]` 泄露成群消息。
 * 其余场景（写错名字 / 二次仍写 ?）一律**不剥离**，原样交给 deliver 的 miss 路径
 * 留字面文本并记一条感知，与"写错名字"的体验保持一致。
 */
export function stripStickerTokens(text) {
  return String(text ?? '').replace(new RegExp(TOKEN_PATTERN.source, 'g'), '');
}
