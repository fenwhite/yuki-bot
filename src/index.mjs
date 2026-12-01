import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

import { OneBot } from './infra/onebot.mjs';
import { Router } from './core/router.mjs';
import { SessionStore } from './store/sessions.mjs';
import { storageFromConfig } from './store/storage.mjs';
import { logHandle } from './store/ports.mjs';
import { UsageStore } from './utils/usage.mjs';
import { PermissionStore } from './utils/permissions.mjs';
import { buildSanitizeChain } from './utils/sanitize.mjs';
import { callDsh } from './infra/dsh.mjs';
import { Vision } from './infra/vision.mjs';
import { Voice } from './infra/voice.mjs';
import { Outbox } from './middleware/queue.mjs';
import { Scheduler } from './middleware/scheduler.mjs';
import { Stickers } from './infra/stickers/stickers.mjs';
import { StickerCollector, shouldCollect } from './infra/stickers/sticker-collect.mjs';
import { AgentRunner } from './infra/agent-runner.mjs';
import { Proactive } from './core/proactive.mjs';
import { parseMessage } from './define/message.mjs';
import { createLogger } from './utils/logger.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const configPath = process.env.CONFIG_PATH || join(root, 'config.json');
const configLocalPath = process.env.CONFIG_LOCAL_PATH || join(root, 'config.local.json');
const dataDir = process.env.DATA_DIR || join(root, 'data');

const config = JSON.parse(readFileSync(configPath, 'utf8'));

// 敏感配置（apiKey / wsToken）走 config.local.json 顶层覆盖（安全审计风险点 #2）
let localConfigLoaded = false;
if (existsSync(configLocalPath)) {
  try {
    const local = JSON.parse(readFileSync(configLocalPath, 'utf8'));
    Object.assign(config, local);
    localConfigLoaded = true;
  } catch (e) {
    console.error(`[FATAL] failed to parse ${configLocalPath}: ${e.message}`);
    process.exit(1);
  }
}

// apiKey 为空时 fallback 到环境变量（plan §4.3：env 注入）
if (!config.apiKey) {
  config.apiKey = process.env.DEEPSEEK_API_KEY || '';
}

// 分级日志（docs/log-plan.md）：stdout + data/logs/bot-YYYY-MM-DD.log，时间戳东八区
// 契约：createLogger 返回仍是可调用函数，故下面约 20 处 `log` 注入与既有 `log(...)` 调用点零改动
const log = createLogger({
  level: process.env.LOG_LEVEL || config.log?.level || 'info',
  timeZone: process.env.LOG_TZ || config.log?.timeZone || '+08:00',
  file: {
    enabled: process.env.LOG_FILE !== '0' && (config.log?.file?.enabled ?? true),
    dir: join(root, config.log?.file?.dir ?? 'data/logs'),
    retentionDays: config.log?.file?.retentionDays ?? 14,
  },
});

log(`=== dsh-qq-bot starting ===`);
log(`config: ${configPath}${localConfigLoaded ? ` + ${configLocalPath}` : ''}`);
log(`wsPort=${config.wsPort} wsPath=${config.wsPath}`);
log(`allowedGroups=${config.allowedGroups.join(',')}`);
log(`dshExe=${config.dshExe}`);
log(`dshScript=${config.dshScript}`);
log(`dshCwd=${config.dshCwd}`);
log(`patchPath=${config.patchPath}`);
log(`maxConcurrency=${config.maxConcurrency} timeoutMs=${config.timeoutMs}`);
log(`proactive=${config.proactive?.enabled ? 'enabled' : 'disabled'}`);
if (config.proactive?.enabled) {
  // v2：渠道与优先级一览（名单内私聊、名单外群聊；channels.private=false 整体降级群聊）
  const priority = (config.proactive.priorityUsers || []).map(String);
  log(`proactive channels: priorityUsers=${priority.length ? priority.join(',') : '(none → 全员群聊)'}`);
}

if (!config.apiKey) {
  log.warn('apiKey empty and DEEPSEEK_API_KEY env not set; dsh will fail with MISSING_CREDENTIAL');
}

// access_token（安全审计风险点 #1）：缺失则本次运行临时生成，但重启会变——
// 要稳定必须写进 config.local.json 的 wsToken（NapCat 侧 token 字段需一致）
if (!config.wsToken) {
  config.wsToken = randomBytes(16).toString('hex');
  log.warn(`wsToken not configured; auto-generated for this run: ${config.wsToken}`);
  log.warn('NapCat websocketClients.token must match this value; set "wsToken" in config.local.json to persist across restarts');
} else {
  log(`wsToken: set (len=${config.wsToken.length})`);
}

// 持久层（storage-plan v0.4+）：仅 sqlite 驱动（file 已移除）；域 Store 只认 DocPort/LogPort
const storage = storageFromConfig(config, dataDir, log);
log(`storage: driver=${storage.kind}${storage.path ? ` path=${storage.path}` : ` root=${storage.root}`}`);

const sessions = new SessionStore({ doc: storage.doc, name: 'sessions.json', log });
await sessions.load();
log(`sessions loaded: ${sessions.map.size} user(s)`);

const usage = new UsageStore({ doc: storage.doc, name: 'usage.json', log });
await usage.load();
log(
  `usage today: total=${usage.total}/${config.dailyTokenLimit} perUserCap=${config.perUserDailyTokenLimit}`
);

const perms = new PermissionStore(config.permissions, log);
log(perms.dump());

// 启动期自检：最高权限用户必须唯一
const masters = perms.masters();
if (masters.length > 1) {
  log.error(`multiple master users detected (${masters.length}): ${masters.join(', ')}`);
  log.error('exactly one user with "*" permission is required; remove the extras from config.permissions and restart');
  await log.flush(); // 致命分支也要落盘，否则重启后查不到原因
  process.exit(1);
}
if (masters.length === 0) {
  log.warn('no master user configured; bot will run but master-only features (e.g. "（来自主人）" hint injection) won\'t activate');
} else {
  log(`[perm] master = ${masters[0]}`);
}

const onebot = new OneBot(config, log);

// 视觉与异步投递（v2.1）
const vision = new Vision(config.vision || {}, log);
if (vision.enabled) {
  log(`vision: model=${config.vision?.model} baseUrl=${config.vision?.baseUrl} async=${vision.useAsync}`);
} else {
  log('vision: disabled');
}

const outbox = new Outbox({
  log,
  timeoutMs: config.outbox?.jobTimeoutMs ?? 180000,
  retry: config.outbox?.retry ?? 0,
  maxQueue: config.outbox?.maxQueue ?? 10,
});

// 语音输出（v2）：GPT-SoVITS 合成 + 缓存 + 限频
const voice = new Voice({
  config: config.voice || {},
  cacheDir: join(root, config.voice?.cacheDir ?? './data/voice-cache'),
  ratesDoc: storage.doc,
  ratesName: 'voice-rates.json',
  log,
});
if (voice.enabled) {
  log(`voice: endpoint=${voice.endpoint} emotions=${Object.keys(voice.emotions).length} cacheDir=${voice.cacheDir}`);
} else {
  log('voice: disabled');
}
await voice.load();

let stickers = null;
let collector = null;
if (config.stickers?.enabled) {
  stickers = new Stickers({
    dir: join(root, config.stickers.dir ?? './stickers'),
    indexDoc: storage.doc,
    indexName: 'stickers-index.json',
    maxPerMessage: config.stickers.maxPerMessage ?? 1,
    log,
  });
  await stickers.load();
  log(`stickers: loaded ${stickers.size} token(s)`);

  // 自动收集群/私聊图片 → Ollama 打标 → 注册进同一索引（检索链路零改动）
  if (config.stickers.autoCollect?.enabled) {
    collector = new StickerCollector({ stickers, config, log, storage });
    await collector.init(); // 读清单 + 清上次崩溃遗留
    log(
      `stickers autoCollect: on (maxPending=${collector.cfg.maxPending ?? 5} ` +
        `minSeenTimes=${collector.cfg.minSeenTimes ?? 2} dailyCap=${collector.quota.cap})`
    );
  } else {
    log('stickers autoCollect: off');
  }
} else {
  log('stickers: disabled');
}

// 模型调用器：被动 / 主动共用（额度、熔断、会话映射都在里面）
const runner = new AgentRunner({ config, sessions, usage, callDsh, log });

// 主动会话实例（Router 的回调通过闭包引用，先声明后赋值）
let proactive = null;

const router = new Router({
  config,
  dataDir,
  storage,
  sessions,
  usage,
  perms,
  callDsh,
  runner,
  sendMsg: (hit, segments) =>
    hit.kind === 'private'
      ? onebot.sendPrivateMsg(hit.targetId, segments)
      : onebot.sendGroupMsg(hit.targetId, segments),
  // reply 展开：走 OneBot.queryMsgById，整包取 data 后交给 resolveReplies
  getMsg: async (messageId) => {
    try {
      const res = await onebot.queryMsgById(messageId);
      return res?.data ?? null;
    } catch (e) {
      // 撤回 / 太久远 / WS 断开都会走到这里；router 侧会降级为“无引用”，
      // 这里只补一条更明确的日志，方便排查是 API 失败还是消息不存在
      log(`[getMsg] ${messageId} failed: ${e.message}`);
      return null;
    }
  },
  sanitize: buildSanitizeChain(config, log),
  vision,
  voice,
  outbox,
  stickers,
  log,
  // 被动回复成功 → 记一次互动，重排主动定时器
  onPassiveReply: (hit) => proactive?.onInteraction(hit),
  // 被动回复时补一句"你刚主动 @ 过他"（主动 session 与被动 session 隔离）
  recentProactive: (userId) => proactive?.recentFor(userId),
  // 采集（B1）：note 指令转念头 / 群聊原文进环形缓冲（失败只 log 不挡回复）
  onNote: (hit, plan) => proactive?.onNote(hit, plan),
  onRecent: (hit) => proactive?.onRecent(hit),
  // 被动回复前的记忆检索段（thought.md §7.4；未启用/无命中/异常时返回 ''）
  memorySegment: (hit, text) => proactive?.memorySegmentForPassive(hit, text),
  // thought 命中审计日志（命中语义记忆的被动输入单独落盘，见 router._deliver）
  thoughtAudit: logHandle({ logPort: storage.logs, name: 'thought-audit.jsonl' }),
});
await router.loadSeen();
log(`seen loaded: ${router.seen.length} id(s)`);

// 主动会话：主人在群里静默一段时间后主动 @ 一句（priorityUsers 名单内走私聊）；
// enabled=false 时只加载状态不调度
const scheduler = new Scheduler({ log });
proactive = new Proactive({
  scheduler,
  // 记忆系统配置（embed/retrieve/maintenance/promote…）在顶层 config.memory，单独传入
  memory: config.memory,
  // v2：targetGroupId 在接线层补齐兜底（proactive 内部只认这一个来源）
  config: {
    ...(config.proactive || {}),
    targetGroupId: config.proactive?.targetGroupId ?? config.allowedGroups?.[0] ?? 0,
  },
  dataDir,
  storage,
  sessions,
  runner,
  // v2：sendMsg 通用化——私聊走 send_private_msg（与 router 的 lambda 同款）
  sendMsg: (hit, segments) =>
    hit.kind === 'private'
      ? onebot.sendPrivateMsg(hit.targetId, segments)
      : onebot.sendGroupMsg(hit.targetId, segments),
  log,
  isBusy: () => router.isBusy(),
  // 探针的熔断注入（B2）：模型连续失败期间不开主动口
  circuitOpen: () => runner.isCircuitOpen(),
  // v2 多媒体投递：复用被动链路的 Deliverer（拆段/表情渲染/语音 outbox 全同一套）
  // 与 Stickers（_pruneStickerTokens 对照索引剥未命中 token）；不传则退手搓 segments
  deliverer: router.deliverer,
  stickers,
});
await proactive.load();
proactive.start();

// ── 表情包收集：与 Router 平级的第二个事件消费者 ──
// 不走 guard（它的 not-at-self 会砍掉绝大部分斗图），只守黑名单 / 群白名单 / 非自己。
const COLLECT_LIMITS = { maxBytes: 20 * 1024 * 1024, maxImages: 10 };

function feedCollector(event) {
  if (!collector) return;
  const parsed = parseMessage(event, event.self_id, { perms, limits: COLLECT_LIMITS });
  const reason = shouldCollect(parsed, config, event.self_id);
  if (reason) return;

  // 只收主消息图：引用里的图要调 get_msg 才能拿到，且是一次性上下文
  const textLen = (parsed.text || '').length;
  for (const img of parsed.images) {
    const url = img.url || img.file;
    if (!url) continue;
    collector
      .save(url, {
        fileSize: img.fileSize,
        textLen,
        isMaster: parsed.isMaster,
        key: img.file || url,
      })
      .catch((e) => log(`[collect] save failed: ${e.message}`));
  }
}

onebot.start((event) => {
  router.handleEvent(event).catch((e) => log(`[index] router error: ${e.stack || e.message}`));
  feedCollector(event);
});

async function shutdown(signal) {
  log(`received ${signal}, shutting down...`);
  proactive?.stop();
  router.stop();
  await collector?.quota.flush(); // 每日配额是延迟写的，退出前补一次落盘
  await storage.flush(); // 排空存储串行链（file: 全部 tmp+rename；sqlite: 事务）
  storage.close?.(); // sqlite 关库；file 为 no-op
  await log.flush(); // 日志队列最后排空（放在所有落盘之后，保证退出前写全）
  onebot.close();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// 兜底（docs/log-plan.md §4）：此前未捕获异常/未处理 rejection 会静默退出，重启后无痕可查。
// 只记录不退出——bot 有熔断与限流兜着，让进程活着比崩掉更可控。
process.on('uncaughtException', (e) => {
  log.error('[uncaughtException]', e?.stack || e?.message || String(e));
});
process.on('unhandledRejection', (e) => {
  log.error('[unhandledRejection]', e?.stack || e?.message || String(e));
});