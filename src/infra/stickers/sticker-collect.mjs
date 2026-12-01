import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'

import { Vision } from '../vision.mjs'
import { docHandle, logHandle } from '../../store/ports.mjs'

/**
 * 表情包自动收集（v4 · 平铺 + 清单清孤儿 + 独立事件消费者）。
 *
 * 流程：事件流 → shouldCollect（独立准入，不看 atSelf/权限/seen）→
 *      prefilter（零成本信号）→ 下载 → isSticker 二分类 → 命名（labelWithOllama）
 *      → 注册进 stickers-index.json → LLM 用现有 [表情:NAME] 机制发送（检索链路零改动）。
 *
 * 三层判定原则：宁漏勿误（误收污染名字列表，比漏收一张更糟）。
 *
 * 不变量：
 *   - 任何存在于 data/stickers/ 顶层的自动文件必然在 _pending.json 里
 *     （先 add 清单再 writeFile；_process 的 finally 统一 remove）。
 *   - cleanup() 只删清单内文件，清单外（人工文件）绝对不碰。
 *   - 本模块不 import Router：收集与回复是同一条事件流上的两个平级消费者，
 *     共享的只有事件本身（接线在 index.mjs）。
 *
 * 文档：docs/sticker-autocollect.md（§5 非表情包识别 / 崩溃窗口对照表）
 *      docs/sticker-collect-standalone.md（v4 独立化：双消费者 / dailyCap）。
 */

// ─── 工具函数 ────────────────────────────────────────────────────────

export const md5 = (buf) => createHash('md5').update(buf).digest('hex').slice(0, 16)

export function guessExt(url, buf) {
  const clean = url.split('?')[0]
  const ext = path.extname(clean).toLowerCase()
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) return ext
  if (buf.length > 3 && buf[0] === 0x47 && buf[1] === 0x49) return '.gif' // 魔数兜底
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return '.png'
  return '.jpg'
}

async function downloadToBuffer(url, maxBytes) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const chunks = []
  let size = 0
  for await (const chunk of Readable.fromWeb(res.body)) {
    size += chunk.length
    if (size > maxBytes) throw new Error('too-large') // 流式计数，防超大图
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// ─── Prompts ─────────────────────────────────────────────────────────

const IS_STICKER_PROMPT = `判断这张图能不能在 QQ 群里当表情包/梗图单独发送。

- 是：表情包、颜艺、萌系图、带大字的表情图、常见的梗图模板
- 否：照片、截图（聊天记录/网页/游戏）、图表、海报、头像、logo、广告、长图

只输出 JSON：{"sticker": true} 或 {"sticker": false}`

const LABEL_PROMPT = `你是表情包打标器。判断这张图是否适合在 QQ 群里当表情包/梗图使用，并严格按 JSON 输出。

判定规则：
- 普通照片、截图、图表、海报、头像、logo、广告 → type=other
- 表情包、梗图、颜艺、萌系图、带文字的表情图 → type=sticker

type=sticker 时填写：
- token：2~4 个中文词，概括最有辨识度的点，如"摸头开心"
- alias：1~2 个中文别名（其他叫法）
- caption：一句中文描述
- emotion：主导情绪（开心/害羞/无语/生气/难过/震惊/摆烂/其他）
- scene：适用场景，如"安慰人""接梗""撒娇"
- ocr_text：图内文字，无则空串
- tags：2~4 个关键词

只输出一行 JSON，不要解释、不要代码围栏：
{"type":"sticker|other","token":"","alias":[],"caption":"","emotion":"","scene":"","ocr_text":"","tags":[]}`

/** 提取首个 {...}，容忍模型包 ```json 围栏 / 前后废话。 */
function firstJson(text) {
  if (typeof text !== 'string') return null
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}

/**
 * @param {string} text 模型原始输出
 * @returns {{type:'sticker'|'other', token?:string, alias?:string[], ...}}
 * @throws {Error} 解析失败 / sticker 缺 token / token 含危险字符
 */
export function parseLabel(text) {
  const meta = firstJson(text)
  if (!meta) throw new Error('no json in label')
  if (meta.type === 'sticker') {
    const token = String(meta.token ?? '').trim()
    if (!token) throw new Error('sticker without token')
    if (token.length > 10 || /[[\]{}()\n\r]/.test(token)) throw new Error(`bad token: ${token}`)
    meta.token = token
  }
  return meta
}

/**
 * @param {string} text
 * @returns {boolean}
 * @throws {Error} 解析失败 / sticker 字段非布尔
 */
export function parseStickerFlag(text) {
  const v = firstJson(text)
  if (!v || typeof v.sticker !== 'boolean') throw new Error('bad sticker flag')
  return v.sticker
}

/**
 * §5.2 第 0 层前置过滤：纯规则、零成本、在下载之前执行。
 * 返回 null 放行；返回字符串 = 丢弃原因。
 */
export function prefilter(ctx, cfg, seenTimes) {
  if (ctx.fileSize && ctx.fileSize > (cfg.maxPrefilterBytes ?? 2 * 1024 * 1024)) {
    return 'too_large_for_sticker'
  }
  if (ctx.textLen && ctx.textLen >= (cfg.maxTextLen ?? 30)) return 'long_caption'

  // 复用次数：同一张图在群里被发 N 次才收（主人发的图第一次就收）
  const key = ctx.key || ''
  if (key) {
    const seen = (seenTimes.get(key) || 0) + 1
    seenTimes.set(key, seen)
    const min = cfg.minSeenTimes ?? 2
    if (seen < min && !ctx.isMaster) return 'first_seen'
  }
  return null
}

// ─── 收集链路准入（独立于 InboundGuard）──────────────────────────

/**
 * 收集链路的准入判定（比 InboundGuard 宽松得多）。
 *
 * 只守「不该收」的底线，完全不管「要不要回」：
 *   - 不看 atSelf：群友斗图不会 @ bot，而这正是表情包最密集的场景
 *   - 不看 private 权限："没权限跟我私聊" ≠ "他发的图没价值"
 *   - 不看 seen 去重：消息级去重跟"这图值不值得收"无关
 *   - 不跑净化链：注入过滤是保护 LLM 的，跟看一张图没关系
 *
 * @param {object|null} parsed parseMessage 的结果
 * @param {object} config 应用配置（读 blockedUsers / allowedGroups）
 * @param {number|string} [selfId] 机器人 QQ，用于排除自己发的图
 * @returns {null|string} null = 放行；字符串 = 丢弃原因
 */
export function shouldCollect(parsed, config = {}, selfId = null) {
  if (!parsed) return 'unparseable'

  // 自己发的图不收：OneBot 会回显 bot 自己的群消息，不排除就会把刚发出去的
  // 表情包再下载 + 打标一遍，还会污染 prefilter 的复用计数
  if (selfId != null && Number(parsed.userId) === Number(selfId)) return 'self'

  if ((config.blockedUsers || []).includes(parsed.userId)) return 'blocked-user'

  if (parsed.kind === 'group' && !(config.allowedGroups || []).includes(parsed.groupId)) {
    return 'group-not-allowed'
  }

  if (parsed.images.length === 0) return 'no-image'
  return null
}

// ─── DailyQuota（每日入库配额）───────────────────────────────────

const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/**
 * 每日入库配额。
 *
 * 为什么需要：收集链路独立消费全群消息后，量级放大几十倍，而 maxPending 只限
 * 瞬时并发、不限总量——没有它，一天会收几百张，Ollama 全天被打标占满。
 *
 * 跨天自动重置（长跑进程也能靠 _rollover 切换）；写入延迟 2s 合并 +
 * tmp/rename 原子替换（与 SeenStore 同一套路）。cap<=0 表示不限。
 */
export class DailyQuota {
  /**
   * @param {{doc:object, name:string}} opts DocPort 端口签名（storage-plan）
   * @param {{cap?:number, log?:Function, now?:Function}} [opts2] now 可注入，便于单测跨天
   */
  constructor(opts, { cap = 20, log, now = () => new Date() } = {}) {
    const o = opts || {}
    this.store = docHandle(o)
    this.path = o.name || ''
    this.cap = cap
    this.log = log || console.log
    this.now = now
    this.date = dayKey(now())
    this.count = 0
    this._dirty = false
    this._timer = null
  }

  async load() {
    try {
      const doc = await this.store.read()
      if (doc?.date === this.date) this.count = Number(doc.count) || 0
    } catch {
      /* 不存在 / 损坏 / 跨天 → 从 0 开始 */
    }
    return this
  }

  /** 配额是否已用尽（纯查询，不做跨天重置）。 */
  get full() {
    return this.cap > 0 && this.count >= this.cap
  }

  /** 是否还能入库（先跨天重置再判，长跑进程靠它切换日期）。 */
  available() {
    this._rollover()
    return !this.full
  }

  /** 入库成功记一笔；已达上限返回 false。 */
  hit() {
    this._rollover()
    if (this.full) return false
    this.count++
    this._dirty = true
    this._scheduleSave()
    return true
  }

  _rollover() {
    const d = dayKey(this.now())
    if (d === this.date) return
    this.date = d
    this.count = 0
    this._dirty = true
    this._scheduleSave()
  }

  _scheduleSave() {
    if (this._timer) return
    this._timer = setTimeout(() => {
      this._timer = null
      this.flush()
    }, 2000)
  }

  /** 立即落盘（关闭 / 单测时用）。 */
  async flush() {
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
    if (!this._dirty) return
    this._dirty = false
    try {
      await this.store.write({ date: this.date, count: this.count })
      await this.store.flush()
    } catch (e) {
      this.log(`[collect] quota save failed: ${e.message}`)
    }
  }
}

// ─── StickerIndex（索引注册）──────────────────────────────────────

export class StickerIndex {
  /**
   * @param {{doc:object, name:string}} opts DocPort 端口签名（storage-plan）
   * @param {Function} [log]
   */
  constructor(opts, log = console.log) {
    const o = opts || {}
    this.store = docHandle(o)
    this.indexPath = o.name || ''
    this.log = log
    this.write = Promise.resolve()
  }

  /** 追加 {token, alias[], file}；token 撞名 → false（调用方删文件）。 */
  add(entry) {
    const task = async () => {
      const doc = await this._read()
      const taken = new Set()
      for (const s of doc.stickers) {
        taken.add(s.token)
        for (const a of s.alias || []) taken.add(a)
      }
      if (taken.has(entry.token)) {
        this.log(`[index] token 冲突，跳过: ${entry.token}`)
        return false
      }
      entry.alias = (entry.alias || []).filter(
        (a) => typeof a === 'string' && a && !taken.has(a),
      )
      doc.stickers.push(entry)
      await this.store.write(doc)
      return true
    }

    this.write = this.write.then(task, task)
    return this.write
  }

  async _read() {
    try {
      const doc = await this.store.read()
      if (doc && Array.isArray(doc.stickers)) return doc
    } catch {
      /* 不存在/损坏 → 重建 */
    }
    return { version: 1, stickers: [] }
  }
}

// ─── PendingManifest（崩溃覆盖清单）──────────────────────────────

export class PendingManifest {
  /**
   * @param {{doc:object, name:string}} opts DocPort 端口签名（storage-plan）
   */
  constructor(opts) {
    const o = opts || {}
    this.store = docHandle(o)
    this.filePath = o.name || ''
    this.write = Promise.resolve() // 串行化，与 StickerIndex 同一模式
    this.items = []
  }

  async load() {
    try {
      const doc = await this.store.read()
      this.items = Array.isArray(doc?.items) ? doc.items : []
    } catch {
      this.items = []
    }
    return this.items
  }

  add(entry) {
    return this._mutate((items) => [...items, entry])
  }

  remove(id) {
    return this._mutate((items) => items.filter((x) => x.id !== id))
  }

  clear() {
    return this._mutate(() => [])
  }

  _mutate(fn) {
    const task = async () => {
      this.items = fn(this.items)
      await this.store.write({ items: this.items })
    }
    this.write = this.write.then(task, task)
    return this.write
  }
}

// ─── LabelQueue（限量 + 失败丢弃）─────────────────────────────────

export class LabelQueue {
  constructor({ index, manifest, labels, storeDir, labelFn, knownIds, rejectedIds, opts = {}, onIndexed, log }) {
    this.index = index
    this.manifest = manifest
    // 打标审计流水：LogPort（storage-plan）
    this.labels = labels || null
    this.labelsPath = ''
    this.storeDir = storeDir
    this.labelFn = labelFn
    this.knownIds = knownIds
    this.rejectedIds = rejectedIds
    this.onIndexed = onIndexed || null // 入库成功回调（每日配额计数）
    this.concurrency = opts.concurrency ?? 2
    this.maxPending = opts.maxPending ?? 5 // 排队 + 处理中 总数上限

    this.pending = new Set()
    this.queue = []
    this.running = 0
    this.log = log || console.log
  }

  isPending(id) {
    return this.pending.has(id)
  }

  hasCapacity() {
    return this.pending.size < this.maxPending
  }

  /** 返回 true 表示入队成功；false 表示队列已满或重复。 */
  enqueue(task) {
    if (this.pending.has(task.id)) return false
    if (this.pending.size >= this.maxPending) return false
    this.pending.add(task.id)
    this.queue.push(task)
    this._drain()
    return true
  }

  _drain() {
    while (this.running < this.concurrency && this.queue.length) {
      const task = this.queue.shift()
      this.running++
      this._process(task).finally(() => {
        this.running--
        this._drain()
      })
    }
  }

  async _process(task) {
    try {
      const meta = await this.labelFn(task.filePath)

      // 非表情包 → 移入 rejected，不进索引
      if (!meta || meta.type !== 'sticker') {
        const rejectedDir = path.join(this.storeDir, 'rejected')
        await fsp.mkdir(rejectedDir, { recursive: true })
        await fsp
          .rename(task.filePath, path.join(rejectedDir, `${task.id}${task.ext}`))
          .catch(() => {})
        this.rejectedIds.add(task.id)
        this.log(`[label] rejected ${task.id}: ${meta?.caption || 'non-sticker'}`)
        return
      }

      // 注册进索引（token 撞名 → 视为失败，删文件）
      const ok = await this.index.add({
        token: meta.token.trim(),
        alias: Array.isArray(meta.alias) ? meta.alias : [],
        file: `${task.id}${task.ext}`, // 平铺名，相对 data/stickers
      })
      if (!ok) {
        await fsp.unlink(task.filePath).catch(() => {})
        return
      }

      // 审计记录（沿用 _labels.jsonl 现有格式）
      await this.labels?.appendLine({
        file: `${task.id}${task.ext}`,
        token: meta.token,
        alias: meta.alias ?? [],
        raw: JSON.stringify(meta),
      })

      this.knownIds.add(task.id)
      this.onIndexed?.() // 只有真正进了索引才占配额（rejected / 失败不占）
      this.log(`[label] indexed ${task.id}: ${meta.token}`)
    } catch (err) {
      // 失败即丢弃：删除文件，不重试
      this.log(`[label] ${task.id} 失败，已丢弃: ${err.message}`)
      await fsp.unlink(task.filePath).catch(() => {})
    } finally {
      this.pending.delete(task.id)
      await this.manifest.remove(task.id) // 三种出口（indexed/rejected/failed）都走这里
    }
  }
}

// ─── StickerCollector（保存流程：先判容量，再下载）─────────────────

/**
 * 命名打标一次；失败抛错，上方走"失败即丢弃"。
 * @param {Vision} classifier
 * @param {string} filePath
 */
async function isSticker(classifier, filePath) {
  const r = await classifier.describe([{ file: filePath }], { temperature: 0, format: 'json' })
  if (!r.ok) throw new Error(`classify failed: ${r.reason}`)
  return parseStickerFlag(r.text)
}

/**
 * 命名打标一次；失败抛错，由队列走"失败即丢弃"。
 * @param {Vision} labeler
 * @param {string} filePath
 */
async function labelWithOllama(labeler, filePath) {
  const r = await labeler.describe([{ file: filePath }], { format: 'json' })
  if (!r.ok) throw new Error(`label failed: ${r.reason}`)
  return parseLabel(r.text)
}

export class StickerCollector {
  /**
   * @param {{stickers:object, config:object, log?:Function, storage?:object}} opts
   * `stickers` 必须是已 load() 的 Stickers 实例；索引路径与贴纸目录都从它取。
   * `storage` 可选（storage-plan）：createStorage() 产物；不传则按文件路径自建。
   */
  constructor({ stickers, config, log = console.log, storage }) {
    this.stickers = stickers
    this.dir = stickers.dir
    this.log = log
    this.storage = storage || null
    const cfg = config.stickers?.autoCollect || {}
    this.cfg = cfg
    this.enabled = cfg.enabled === true
    this.maxBytes = cfg.maxBytes ?? config.vision?.maxBytes ?? 5 * 1024 * 1024

    // 去重集合：启动时从索引播种（file 的 basename），运行时随注册增长
    this.knownIds = new Set(
      [...stickers.map.values()].map((f) => path.basename(f, path.extname(f))),
    )
    // 已知非表情包：启动时扫 rejected/ 播种，避免重复打标
    this.rejectedIds = new Set()
    // 复用次数（§5.2 第 0 层信号）：纯内存、重启清零
    this.seenTimes = new Map()

    // 元数据走端口（storage-plan）：配额 / 清单 / 索引 / 打标流水
    const doc = storage?.doc
    const logs = storage?.logs
    if (!doc || !logs) throw new TypeError('StickerCollector requires storage {doc, logs}')
    // 每日入库配额（独立消费全群消息后的总量兜底；cap<=0 表示不限）
    this.quota = new DailyQuota(
      { doc, name: 'stickers/_stats.json' },
      { cap: cfg.dailyCap ?? 20, log },
    )

    this.index = new StickerIndex(
      { doc, name: stickers.indexName || 'stickers-index.json' },
      log,
    )
    this.manifest = new PendingManifest({ doc, name: 'stickers/_pending.json' })
    this.labeler = new Vision(
      { ...config.vision, model: cfg.model ?? config.vision?.model, prompt: LABEL_PROMPT },
      log,
    )
    this.classifier = new Vision(
      { ...config.vision, model: cfg.model ?? config.vision?.model, prompt: IS_STICKER_PROMPT },
      log,
    )
    this.queue = new LabelQueue({
      index: this.index,
      manifest: this.manifest,
      labels: logHandle({ logPort: logs, name: 'stickers/_labels.jsonl' }),
      storeDir: this.dir,
      labelFn: async (filePath) => {
        // 两段式打标：先二分类，判真才命名
        if (!(await isSticker(this.classifier, filePath))) return { type: 'other' }
        return labelWithOllama(this.labeler, filePath)
      },
      knownIds: this.knownIds,
      rejectedIds: this.rejectedIds,
      onIndexed: () => this.quota.hit(),
      opts: { concurrency: cfg.concurrency ?? 2, maxPending: cfg.maxPending ?? 5 },
      log,
    })
  }

  /** 启动时调用：读清单 → 清崩溃遗留。必须在 stickers.load() 之后。 */
  async init() {
    await this.manifest.load()
    await this.quota.load()
    try {
      for (const name of await fsp.readdir(path.join(this.dir, 'rejected'))) {
        this.rejectedIds.add(path.basename(name, path.extname(name)))
      }
    } catch {
      /* rejected/ 不存在 */
    }
    await this.cleanup()
  }

  /**
   * 保存一张图；永不抛异常（调用方 fire-and-forget）。
   * @param {string} imageUrl
   * @param {{fileSize?:number, textLen?:number, isMaster?:boolean, key?:string}} [ctx]
   * @returns {Promise<{saved?:boolean, skipped?:boolean, dropped?:boolean, reason?:string, id?:string}>}
   */
  async save(imageUrl, ctx = {}) {
    if (!this.enabled) return { skipped: true, reason: 'disabled' }

    // 0. 每日配额：放在最前（含 prefilter 之前），超限时连复用计数都不累加
    if (!this.quota.available()) return { dropped: true, reason: 'daily_cap' }

    this.log(`[label-collect] 触发收集: ${imageUrl}`)

    // 1. 前置过滤（§5.2）：纯规则、零成本，下载之前
    const blocked = prefilter(
      {
        fileSize: ctx.fileSize,
        textLen: ctx.textLen,
        isMaster: ctx.isMaster,
        key: ctx.key || imageUrl,
      },
      this.cfg,
      this.seenTimes,
    )
    if (blocked) return { dropped: true, reason: blocked }

    // 2. 先判容量，满了直接丢，省一次下载
    if (!this.queue.hasCapacity()) return { dropped: true, reason: 'queue_full' }

    let buf
    try {
      buf = await downloadToBuffer(imageUrl, this.maxBytes)
    } catch (e) {
      this.log(`[collect] download failed: ${e.message}`)
      return { dropped: true, reason: 'download_failed' }
    }
    const id = md5(buf)

    // 3. 去重：已知文件 / 已知非表情包 / 正在处理中
    if (this.knownIds.has(id) || this.rejectedIds.has(id) || this.queue.isPending(id)) {
      return { skipped: true, id }
    }

    // 4. 下载期间队列可能被填满，再判一次
    if (!this.queue.hasCapacity()) return { dropped: true, reason: 'queue_full_after_download' }

    // 5. 先落清单再落盘（崩溃覆盖的关键顺序，不可调换）
    const ext = guessExt(imageUrl, buf)
    const filePath = path.join(this.dir, `${id}${ext}`)
    await this.manifest.add({ id, ext })

    // 6. 写文件 + 入队；失败回滚清单并删文件
    try {
      await fsp.writeFile(filePath, buf)
      if (!this.queue.enqueue({ id, filePath, ext })) throw new Error('enqueue_failed')
    } catch (e) {
      await this.manifest.remove(id)
      await fsp.unlink(filePath).catch(() => {})
      return { dropped: true, reason: e.message }
    }
    return { saved: true, id }
  }

  /** 启动清理：只删清单内的文件；清单外的一律不碰（人工文件绝对安全）。 */
  async cleanup() {
    let removed = 0
    for (const { id, ext } of this.manifest.items) {
      if (this.knownIds.has(id)) continue // 已入索引（崩溃在注册后、清清单前）→ 保留
      await fsp.unlink(path.join(this.dir, `${id}${ext}`)).catch(() => {}) // 不存在也无所谓
      removed++
    }
    await this.manifest.clear()
    if (removed) this.log(`[cleanup] 清理 ${removed} 个崩溃遗留文件`)
  }
}