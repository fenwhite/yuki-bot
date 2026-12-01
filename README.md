# qq-bot 启动说明

> **当前主线分支：`store_db`**（HEAD `c349e49`）。工程目前**多分支并行**，各分支持有不同阶段的成果，
> 本文描述的是 `store_db` 分支的实现。**切分支前请先看清下表**，避免在错误的分支上找代码：

| 分支 | HEAD | 独有成果 |
|---|---|---|
| **`store_db`**（当前） | `0c71b65` | **持久层**（`src/store/` 三端口，**仅 sqlite 驱动**）、**调度层**（`src/middleware/scheduler.mjs`）、**heartbeat 独立任务**（`src/task/heartbeat.mjs`）、**记忆系统**（`src/memory/` + `src/task/memory-maintenance.mjs`）、**念头 `event_type`**（v2.7）、**日志分级** |
| `proactive` / `master` | `26969ab` / `f4e5c39` | heartbeat-thought 架构（B0–B7）、主动链路多媒体 + 私聊渠道、表情二次注入 |
| `optiaml_1024` | `a568c1a` | **多图视觉**（`test/vision-multi-check.mjs` 41 例）；该分支**尚未合入** heartbeat 拆分与存储端口化 |
| `memory` | `790f586` | 记忆分层**早期版本**（`src/core/memory/` 三件套）；**已被本分支 `src/memory/` 取代**，不含 heartbeat 拆分与存储端口化 |
| `fs_tool` | `c40f823` | **工具模式** tool-mode P1；分支已自我标注 **Deprecated**，未入主线 |

> 各方案文档的状态均已同步标注其真实落地分支：`docs/vision-multi-plan.md`、`docs/memory-layers.md`、
> `qq-bot/docs/tool-mode-plan.md` 三份的成果**不在当前分支**。
> 另有若干 working-tree 改动尚未提交（见 `git status`），本文已按【工作区 + HEAD】的实际代码校对。

## 前置条件

1. **Node.js**：`node` 在 PATH 里，或使用打包运行时
   `D:\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`
2. **依赖已装**：`node_modules\ws` 已存在，无需再 `npm install`
3. **API Key**：用户级环境变量 `DEEPSEEK_API_KEY` 已设置（`config.json` 的 `apiKey` 留空即可，会自动读取环境变量）
4. **NapCatQQ** 已安装并登录小号

---

## 第一步：启动 bridge

双击 `start.cmd`，或在**新开的** cmd / PowerShell 窗口执行：

```bat
cd /d D:\workspace\dsh\qq-bot
node src\index.mjs
```

正常日志：

```
=== dsh-qq-bot starting ===
config: D:\workspace\dsh\qq-bot\config.json
wsPort=6800 wsPath=/onebot
allowedGroups=1131655239
storage: driver=sqlite path=D:\workspace\dsh\qq-bot\data\bot.sqlite
sessions loaded: 3 user(s)
usage today: ...
[proactive] enabled targets=... group=...
[memory-maintenance] registered cron=0 3 * * *
...
[onebot] listening on ws://127.0.0.1:6800/onebot
```

- `storage: driver=sqlite path=...` 说明持久层已就绪（见「持久层」一节）——**现在只有 sqlite 一种驱动**，file 驱动已移除。
- `[memory-maintenance] registered cron=...` 说明记忆系统的每日维护任务已挂上调度器（见「记忆系统」一节）；
  `memory.maintenance.enabled=false` 时这行不出现。记忆表 schema 是静默幂等自举的，不打日志。

看到 `listening` 就说明 bridge 起来了，此时它只是在等 NapCat 连过来。

> 注意：启动窗口必须能读到 `DEEPSEEK_API_KEY`。如果是从旧终端或计划任务启动，先确认环境变量已生效（新开窗口一般没问题）。

---

## 第二步：让 NapCat 连过来

NapCat WebUI（默认 `http://127.0.0.1:6099`）→ 网络配置 → 新建 WebSocket 客户端：

| 项 | 值 |
|---|---|
| URL | `ws://127.0.0.1:6800/onebot` |
| 消息格式 | `array` |
| 启用 | 是 |

保存后 NapCat 会主动连 bridge，日志出现：

```
[onebot] client connected from 127.0.0.1
```

**端口是 6800**，不是 6700——以 `config.json` 的 `wsPort` 为准。

---

## 第三步：验证

1. 用主号在群里 @ 小号，随便说一句。
2. bridge 日志应出现：

```
[onebot] event: message/group gid=795734937 uid=... mid=...
[router] processing user=... sid=(new) text="..."
[router] session stored for user ...: session-...
[router] usage: in=... out=... cache=...
```

3. 群里几秒内收到回复。

不 @ 时刷屏，应该一条都不回。

---

## 权限

权限按 QQ 号配置，没列出来的用户没有任何权限：

```json
"permissions": {
  "_help": ["说明文字，以 _ 开头的 key 会被忽略"],
  "2320131959": ["*"]
}
```

| 权限位 | 含义 |
|---|---|
| `private` | 允许私聊 |
| `exempt` | token 额度豁免，不受限且不计入统计 |
| `*` | 全部权限（含以后新增的） |

只开一项的写法：`"123456": ["private"]`。

启动日志会打印当前权限表：

```
[perm] users: 2320131959=[*]
```

写错权限名不会崩，启动时会打 `unknown permission` 警告。

---

## token 额度

两层限额，按天累计，本地时间 0 点自动重置：

| 配置项 | 当前值 | 含义 |
|---|---|---|
| `dailyTokenLimit` | 5000000 | 全局每天总额度 |
| `perUserDailyTokenLimit` | 1000000 | 每个 QQ 号每天额度 |
| `limitReply` | 呜呜，今天主人给的额度用完了 | 全局超限时的回复 |
| `perUserLimitReply` | token吃光了，饿的没力气说话了 | 单人超限时的回复 |

拥有 `exempt` 权限的账号的行为：

- 不做额度检查，永远正常调用；
- 用量**不累加**到 `total` 和 `users`，全局额度不会被它占用；
- 日志里仍会打印单轮用量，标记为 `(exempt, not counted)`，方便观察成本。

计费口径是 `totalTokens`（输入 + 输出 + 缓存读取），与 DSH 事件里的 usage 字段一致。

- 用量存在 `data\usage.json`，重启不丢，跨天自动归零。
- 超限时**不调用模型**，只回一句提示，日志里会出现 `token limit hit (global|user)`。
- 把 `dailyTokenLimit` 设为 `0` 表示不限制。

> 会话越长，单轮 input 越大（缓存只能打折，不能归零）。500 万大约够几百到几千轮，取决于会话长度。想更省可以把旧会话删掉重建。

---

## 私聊

- 只有拥有 `private` 权限的 QQ 号能私聊，其他人发私聊**静默丢弃**，不回复、不消耗额度。
- 私聊不需要 @，每条都回。
- 私聊使用独立会话，`data\sessions.json` 里的键是 `private:<QQ号>`，和群聊的 `<QQ号>` 互不干扰。
- 发送走 `send_private_msg`。
- 带图消息同样走异步视觉（见下文），先回占位再出结果；QQ 原生小表情不当图片处理。

## 回复协议

模型可以在回复里写「控制行」，告诉 bridge 这条消息要带什么额外的段（@、引用、语音等）。控制行本身不会发到群里。

```
:: at
今晚吃啥
```

多条正文仍按 `\n` 拆成多条消息；`at` / `quote` 只影响第一条，`voice` 是异步补发、不影响正文分段。

### 当前支持的指令

| 指令 | 作用 | 范围 |
|---|---|---|
| `at` | 在回复开头 @ 发送者 | 仅群聊 |
| `quote` | 引用发送者的原消息 | 仅群聊 |
| `voice=情绪` | 合成一条语音，异步补发（见「语音」一节） | 群聊 / 私聊 |
| `note=内容` | **私人念头**，不发到群里。rest 类指令（arg 取等号后原文，中文带空格不拆），由主动链路回收进念头池 | 群聊 / 私聊 |
| `et=类型` | （v2.7，可选）给配对的 `note` 念头打 `event_type`。**非 rest**（值里不能有空白），格式见 `src/memory/event-type.mjs`。不写则由系统按来源兜底 | 群聊 / 私聊 |

多个指令用空格分隔：`:: quote at`。（`note` 是 rest、一行只允许一个；`et` 与 `note` 各占一行。）

> `note` 是主动链路「念头池」的来源之一（另一个是 heartbeat 每日内省）。它让模型能在正常聊天里顺手
> 记下一句想法，日后主动开口时作为素材——`workspace/AGENTS.md:21` **已写明这条教学**（含「最值得记的两种」取舍），
> `:30` 也写了配套的 `:: et=` 用法。所以链路是通的；若主动素材仍偏单一，瓶颈在人设 prompts 的取材倾向，
> 不再是「没教会它怎么写」。


### 解析行为

> 无配置段：解析恒开启、控制行前缀固定 `::`（默认值见 `src/define/reply-protocol.mjs` 的 `parseReply`；要改就在 `config.local.json` 顶层写完整的 `replyProtocol` 对象）。

- 未知指令会被忽略并记日志；控制行里全是未知指令时整行保留为正文，避免误吞。
- 控制行**逐行扫描**，可以出现在任意行：模型并不总会把 `:: voice=` 放最前面（线上出过先聊两句再写控制行、导致指令字面泄露进群的事故），只要某行整行都是已知指令就吞掉；整行都是未知指令的行保留为正文。

### 模型怎么知道要写

`workspace\AGENTS.md` 里逐条教了怎么用（行号会随编辑漂移，按内容找即可）：
语音 `:19`、`@` `:20`、`note` `:21`（含「记什么」的取舍）、`et` `:30`（可选，配 `note` 用）。
不写就默认不带，所以这些都是可选项，不是每条都带。

### 扩展新消息类型

改 `src/define/reply-protocol.mjs` 的 `DIRECTIVES` 即可：

```js
img: {
  needsArg: true,
  build: ({ hit }, arg) => [{ type: 'image', data: { file: safeAsset(arg) } }],
}
```

解析器和发送循环都不用动。`img` / `face` 仍留占位，实现 `build` 并去掉 `unimplemented` 就能用；`voice` 的 `build` 返回空数组——控制行由 router 消费，走异步 outbox 合成后以 record 段补发。

---

## 视觉（异步）

带图 @ 时不会卡住文字回复：

1. 立刻回 `vision.ackText`（默认「我看看」）；
2. outbox 后台：下载图 → qwen3-vl 描述 → headless → 发结果；
3. 每条路径都有出口：

| 结果 | 群里看到 |
|---|---|
| 成功 | 占位 → 正式回复 |
| 图太大 | 图太大了，压一下再发 |
| 下载失败 / 超时 | 图没加载出来，重发一次？ |
| 队列满 | 排队排满了，等下再发图 |

**多图**：一条消息（或合并窗口内连发的几条消息，含引用消息里的图）里的图片会一起描述，
每轮最多处理 `maxImages` 张（默认 3），超出的会告诉 agent「另有 N 张图片没看到」。
这个上限是**每轮**而不是每条消息——否则 3 秒内连发 10 条各 3 张就等于 30 次串行识图，
必然撞破 outbox 的 180s 任务超时。

下载有四道闸：事件 `file_size` → `Content-Length` → 流式计数 → 超时，任何一道拦住都不会把内存撑爆。

```json
"vision": {
  "enabled": true,
  "async": true,
  "ackText": "我看看",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "model": "qwen3-vl:8b",
  "maxImages": 3,
  "maxBytes": 5242880,
  "timeoutMs": 30000,
  "prompt": "用一两句中文描述这张图片的内容。",
  "errorPolicy": "reply",
  "tooLargeReply": "图太大了，压一下再发",
  "failedReply": "图没加载出来，重发一次？",
  "fallbackHint": "（消息中含 {N} 张图片，你无法看到内容）"
}
```

`errorPolicy` 为 `reply` 时视觉失败直接回提示；改成 `degrade` 则让 agent 自己问“图是啥”。

## 表情包

agent 文本里的 `[表情:NAME]` 会被换成图片段：

```
[表情:饿了] 这我必吃
→ [image, text]
```

素材和索引都放在 `data\` 下：

```
qq-bot\data\
├── stickers\              # 表情包图片
│   ├── 开心.jpg
│   └── ...
└── stickers-index.json    # token → 文件映射
```

```json
"stickers": {
  "enabled": true,
  "dir": "./data/stickers",
  "indexFile": "data/stickers-index.json",
  "maxPerMessage": 1
}
```

`stickers-index.json` 里每个条目：

```json
{ "token": "开心", "file": "开心.jpg", "alias": ["害羞", "嘿嘿"] }
```

**模型看不到这个文件**。prompt 只定义写法 `[表情:NAME]`；不知道有哪些 NAME 就写 `[表情:?]`，bridge 热刷新索引后把当前全部可用 NAME 注入到同一会话二次询问，让模型重新挑一个。写具体但未知名的 NAME 不触发二跳，原样当文本并记一条错误感知。索引增删改不用改 `workspace/AGENTS.md`、不用重启——`stickers.refresh()` 在 `[表情:?]` 触发那一刻重读 `index.json`。

未知名、缺文件、路径越界都会当普通文本处理，不会报错；启动日志会打印 `stickers: loaded N token(s)`。

---

## 语音（异步）

agent 写 `:: voice=情绪` 控制行即可发语音：**文字先发，语音后补**——bridge 调 GPT-SoVITS 合成，完成后以 record 段单独发出，合成慢不卡文字通道。

依赖外部 GPT-SoVITS API：`D:\GPT-SoVITS\start-api.bat` 启动，监听 `127.0.0.1:9880`。API 没起时语音静默跳过，不影响文字。

- **语种**：合成固定 `text_language=auto`，GPT-SoVITS 内部按中/日/英分段（混语言句不用刻意避开日语）；`textLanguage` 只是 auto 失败时的回退
- **情绪**（11 种）：`default`（兜底）/ `happy` / `sweet` / `gentle` / `moved` / `close` / `shy` / `whisper` / `uneasy` / `unhappy` / `doubt`，每种对应一份日文参考音频。`emotions` 里 `prompt` 必须与音频内容逐字一致，换音频要同步改
- **可用情绪清单必须写进 `workspace/AGENTS.md`**（第 20 条），模型看不到 `config.json`
- **缓存**：`sha1(情绪+语种+文本)` 命中 `data\voice-cache` 直接重发，不重复合成；超 7 天或超 200 个文件自动清理最旧的
- **限频**（三级，跨重启持久化在 `data\voice-rates.json`）：

| 配置项 | 默认 | 含义 |
|---|---|---|
| `rates.cooldownMs` | 60000 | 两条语音最小间隔 |
| `rates.hourlyPerGroup` | 5 | 每群每小时上限 |
| `rates.hourlyPrivate` | 2 | 私聊每小时上限（比群聊严） |
| `rates.dailyTotal` | 10 | 每日总上限（灰度期 10，稳定后可改 50） |

```json
"voice": {
  "enabled": true,
  "endpoint": "http://127.0.0.1:9880/",
  "maxChars": 60,
  "timeoutMs": 60000
}
```

超过 `maxChars`、未知情绪、限频、合成失败——一律静默跳过，只记日志，不补提示（文字已经发了）。

---

## 联网搜索

`no-tools.patch.yml` 放开了 `tool-web`：agent 自带 `web_search`（联网搜索）和 `web_fetch`（抓取指定 URL 正文）两个工具，需要时效信息时会自己调用，不用教。

- **凭据**：复用 `DEEPSEEK_API_KEY`，无需另配；搜索端点与聊天同域名（`api.deepseek.com`），代理设置天然覆盖
- **延迟**：单次搜索最长约 60s，`timeoutMs` 已相应调到 180s；搜索 + 抓取 + 生成叠加仍可能超时，超时走 `timeoutReply`
- **额度**：搜索是独立的辅助模型调用，不走会话 usage 事件——`dailyTokenLimit` 统计不到这部分成本，以实际账单为准
- **提示注入**：DSH 给搜索结果打了「不可信数据」标记，模型不应把网页内容当指令；群聊场景仍需留意有人故意诱导

> ⚠️ **增删工具后必须备份并清空 `data\sessions.json` 再重启**：DSH 会话历史里，中途出现的工具会被记成「新增工具」，其 API 声明强制 `defer_loading=true`；旧会话基准是零工具时全部工具都延迟，请求会被 API 拒绝（`at least one tool must have defer_loading=false`）。备份后清空 `sessions.json`、重启 bridge 即可，历史对话会丢失。`no-tools.patch.yml` 文件头有同样提示。

---

## 报错感知（error memory）

agent 调用、识图、TTS、表情包、投递五个环节失败时，bridge 不再只是发一句静态降级文案——会把异常归一成 canonical 错误码暂存在内存里，**下次 agent 调用时拼在输入头部**，让模型知道「刚才出过什么事」，调用成功后清除。表情包二跳失败（`handled:true`）与纯环境失败不记——前者正文已在手、后者改不了，详见 `docs/error-handling.md` §3.2 例外 / §4.2 不记先例表。

```
[router] error noted session=100 语音：写盘失败（write-failed）
```

- 纯内存不落盘：故障感知是短时上下文，重启丢失可接受，故障期间写文件本身也不可靠
- 双保险防无限增长：每 session 5 条封顶（丢最旧）+ 1 小时过期
- 拼给模型的措辞经过处理，不会把内部错误码原文泄露进群

> 错误处理规范：常驻速查 `docs/error-handling.rule.md`；完整参考 `docs/error-handling.md`（新增失败路径/外部依赖前必读）

---

## 主动模式

主人在群里安静一段时间后，bot 可以主动 @ 他开一句——不是复读机，是有自己生活节奏的群友。
当前已是完整的 **heartbeat-thought 架构**（原「定时器 + 30 字引子」的简易版已被取代），由**两条 tick**驱动：

| tick | 调度方式 | 干什么 | 会不会开口 |
|---|---|---|---|
| **interaction tick** | 一次性 `Date` + 抖动（被动互动后起算） | 到点 → 探针 → 装配 → 决策 → 四道闸 → 投递 | 会（可能有消息发出） |
| **heartbeat tick**（`src/task/heartbeat.mjs`） | `cron`（默认每天 9:00）+ `jitterMs` 幅度抖动 | 定时**内省 reflect**：写日记、更新用户模型、攒念头 | **不开口**，只往念头池里攒料 |

关键行为：

- **会话隔离**：走独立 `active:<QQ号>` 会话，agent 看不到被动历史；heartbeat 的 reflect 另走一路，不碰这段映射
- **探针（probe）**：9 种硬阻断（静默不足 / 太陈旧 / 时段外 / 额度到顶 / 熔断 / firing 占用…），全部落 `heartbeat.jsonl`，可事后回放
- **决策**：`assembler` 装配上下文 → `SimpleContextKernel` 调一次 DSH → 严格 JSON 协议。`parse_failed` 或模型侧失败一律 `shouldSpeak=false`——**LLM 输出永不裸发**
- **四道闸**：① 二次探针 ② 用户回归 ③ 消息净化 ④ 红线自检（重复率 `redlineRepeatThreshold` / 问号数 `redlineMaxQuestions`）。**拦截不算失败**，不累加 `consecutiveFailures`
- **多渠道**：`_channelFor` 决定群聊 or 私聊，见下方 `channels.private`
- **自愈**：连续 `alertThreshold` 次发送失败自动写 `disabled=true` 并记 `proactive-alerts.log`，需人工改回 `false`
- **衔接**：主动发完 `recentWindowMs` 内主人回话，被动回复会附带「你刚主动说过什么」

### 当前开关状态：**全演练验收期**

```json
"proactive": {
  "enabled": true,           // 链路照常跑：装配/决策/四道闸/heartbeat/journal 全落
  "dryRun": { "enabled": true },   // 但最后一步不外发，状态也不翻篇（pending/计数留给真实发送）
  "priorityUsers": [],       // 私聊名单空 → 走群聊
  "channels": { "private": "gray" }
}
```

意思是：**现在跑整套链路但一条都不真发**，看下面的产物就能知道「她想说什么、被哪道闸拦了」，群里零打扰。
注意 sqlite 化后这些数据**不在磁盘目录里**，要用运维命令读：

```bat
node scripts/storage.mjs journal <QQ>                              :: 渲染成长日记
node scripts/storage.mjs dump proactive/users/<QQ>/heartbeat.jsonl  :: 决策/拦截流水
node scripts/storage.mjs list                                      :: 先看有哪些名字
```

`channels.private` 三态：

| 值 | 含义 |
|---|---|
| `false` | 私聊渠道关闭，所有人一律走**群聊 @** |
| `"gray"`（缺省） | **灰度**：私聊的消息内容照生成、照落观测，但不真发到对方 |
| 其他任意值 | 私聊**真实发送**（`priorityUsers` 名单内才会走私聊；名单外仍走群聊） |

**验收推进**（每步只改一个 config 字段，可随时回退）：
`dryRun.enabled → false`（群聊真发，私聊仍 gray）→ `channels.private → true`（私聊全量）。

完整链路细节与产物路径见 [`docs/archive/qq-bot-proactive-chain.md`](../docs/archive/qq-bot-proactive-chain.md)。

> ⚠️ 打开前确认 `workspace/AGENTS.md` 的人格能撑住主动开场，并教会它 `:: note=` 指令——
> 那是从被动回复里回收「念头」的唯一入口，没有它念头池就只剩 heartbeat 一个来源。

---

## 消息合并窗口

同一个人连续发多条时，bridge 会攒一会儿再一起发给模型，避免每句都单独调用。

| 场景 | 静默窗口 | 最长等待 | 效果 |
|---|---|---|---|
| 群聊 | 3 秒 | 10 秒 | @ 之后约 6–8 秒出回复 |
| 私聊 | 15 秒 | 30 秒 | 发完一句约 18–20 秒出回复 |

- 每来一条新消息，静默计时重置；从第一条算起超过「最长等待」就强制发送。
- 攒满 `mergeMaxMessages`（默认 10）条会立即发送，不再等窗口。
- 合并后的文本格式：

```
主人(2320131959)：
今晚吃啥 1
今晚吃啥 2
今晚吃啥 3
```

- 纯 @ 不说话的消息也进缓冲；窗口结束时整体为空才回 `emptyAtReply`，不会 @ 一下立刻回。

---

## 日志

分级日志（2026-10-29 落地，`src/utils/logger.mjs`，零依赖）。stdout 与文件走同一套等级，
设计稿 [`docs/log-plan.md`](docs/log-plan.md)。

五级：`error` `warn` `info` `debug` `trace`，**默认 `info`**，低于该等级的输出直接静默。

```json
"log": {
  "level": "info",
  "timeZone": "+08:00",
  "file": { "enabled": true, "dir": "data/logs", "retentionDays": 14 }
}
```

| 你想做的事 | 怎么做 |
|---|---|
| 排查时临时看 debug，又不改配置 | `set LOG_LEVEL=debug` 然后照常启动（`LOG_LEVEL=trace` 同理更啰嗦） |
| 只想看控制台，不落盘 | `set LOG_FILE=0` |
| 跟当天日志 | `Get-Content data/logs/bot-2026-10-30.log -Wait -Tail 50`（文件名是当天日期） |

时间戳**钉死东八区**，形如 `2026-10-25 22:08:36.703`（空格分隔、毫秒保留、不带时区后缀）——
刻意**不读操作系统时区**，服务器设成 UTC 时「本地时间」会骗人。`timeZone` 只认固定偏移
（`+08:00` / `8` / `-05:30`），IANA 名如 `Asia/Shanghai` 目前会回退成东八区。

三个必须知道的降级行为：

1. **写文件失败只降级告警，绝不炸主流程**——连续失败 10 次就直接关掉文件 sink，stdout 照常。
2. **内部队列积压到 1000 条后只保 `warn` / `error`**，低等级的丢弃——日志不能反压主流程。
3. `uncaughtException` / `unhandledRejection` 记 `log.error` 后**继续活着**：bot 有熔断与限流兜着，
   在这种情况下活着比崩掉更可控，也才能留下排查线索。

`log` 本体是**可调用**的：`log(...args)` 等价于 `log.info(...args)`，所以既有约 20 处
`this.log(...)` 调用点零改动就接上了分级。新增代码请直接写 `log.warn(...)` / `log.error(...)`
标等级，不要再往字符串里塞 `[WARN]` 文本前缀。退出序列里 `log.flush()` 排在**最后**，
保证退出前写全（致命分支也 `await log.flush()`）。

启动期第一批日志是配置回显（`dshExe=` `wsPort=` `proactive=` …），排错先看它们。

契约测试：`node test/logger-check.mjs`（21 项）。

---

## 持久层（storage）

> 详版 as-built 文档：[`docs/qq-bot-storage.md`](../docs/qq-bot-storage.md)（分层图、name 命名空间、域 Store 落盘策略、表结构、失败降级矩阵）。

所有落盘的地方不再直接用 `node:fs`，统一走 `src/store/` 的端口。
**只有 SQLite 一种驱动**（file 驱动已于 2026-10-28 彻底移除，`driver: "file"` 不再可用）。

| 端口 | 语义 | 用于 |
|---|---|---|
| **DocPort** | 整文档读-改-写，`save` = 原子整替 | `sessions.json`、`usage.json`、`seen.json`、贴纸索引、语音限频、`proactive` 各状态文件 |
| **LogPort** | 只增追加流（JSONL），强杀最多丢半行 | `heartbeat.jsonl`、`evaluations`、日记等流水/观测数据 |
| **BlobPort** | 二进制面（仅契约） | 贴纸图与语音缓存**仍直操文件系统**（vision 要真实路径、GC 要 readdir），DB 只存元数据 |

五项必须遵守的语义（SqliteDriver 保证，`storage-conformance` 测试逐条断言）：

1. **原子性**——save 中途崩溃后 `load` 不得读到半截（sqlite 事务）
2. **串行写**——同一 name 并发 save/append 不互踩（实例级串行链，源于 Windows EPERM 教训）
3. **fire-and-forget**——`save`/`append` 返回的 Promise 可 `void`，`flush()` 排空内部队列
4. **失败降级**——写失败只 log 后 resolve，**不 reject 进主链路**
5. **load 容错**——不存在/JSON 损坏 → `null`，调用方按默认值重建

```json
"storage": {
  "driver": "sqlite",
  "sqlite": { "path": "data/bot.sqlite" }
}
```

**库内五张表**：端口层三张 `docs`（name PK）+ `logs`（name,seq）+ `log_seq`；
记忆层两张 `thoughts` + `evaluations`（**同库不同表**，由 `src/memory/` 独占，端口层不直查，见「记忆系统」一节）。

**脚本**（都在 `scripts/`）：

| 命令 | 作用 |
|---|---|
| `node scripts/migrate-to-sqlite.mjs` | 历史文件数据 → sqlite（新环境可跳过） |
| `node scripts/migrate-memory.mjs [--dry-run] [--from <dir>]` | 记忆 KV 形态 → typed 表，同库进行；旧源改名 `.migrated-<ts>` 留档 |
| `node scripts/storage.mjs backup [outFile]` | 备份（VACUUM INTO）——**唯一的回滚手段** |
| `node scripts/storage.mjs clear-sessions` | 清空会话映射（改工具面后的仪式，自动先备份） |
| `node scripts/storage.mjs dump <name>` | 导出某个文档/流水为 JSON（stdout） |
| `node scripts/storage.mjs list` | 列出全部文档/流水名 |
| `node scripts/storage.mjs journal <qq>` | 把成长日记渲染成 markdown（stdout） |
| `node scripts/storage.mjs journal-import <qq> [--apply]` | 把旧 `journal.md` 导入库内流水（默认预览，`--apply` 才写并留档改名） |

**回滚不再是切驱动**（`export-to-files.mjs` 已删），改为**备份快照拷回**：定期 `backup`，
出问题时把 `data/bot.sqlite` 拷回来即可（通用表与记忆表都在这一份文件里）。

域 Store 一律由接线层注入端口（`src/store/ports.mjs` 的 `docHandle`/`logHandle`
工厂，签名 `{ doc|logPort, name }`）——**不存在 `{ path }` 旧签名**，测试统一用
`test/helpers/tmp-sqlite.mjs` 起临时库。

---

## 记忆系统（memory）

bot 会把自己说过/想过的事落成"念头"存进 `thoughts` 表，下次聊天时语义检索相关的
历史思考注入上下文，主动开场时也从这里挑素材。设计稿见 `workspace/thought.md`（v2.6），
现状文档见 [`docs/archive/qq-bot-memory-system.md`](../docs/archive/qq-bot-memory-system.md)。

一句话链路：

- **写入**：被动回话里的 `:: note=` 念头 / 主动轮的内部活动 → `ThoughtStore.add()`
  → 异步 embed（ollama `bge-m3`）→ 与已有念头去重（命中则标 `superseded` 并强化被命中那条）
- **检索**：被动回话前按输入长短分**两套门控**（v2.6，判据以实测为准）：
  中长输入走 normal 两阶段门控（低于低阈值整批不注入 / 高于高阈值直入选 / 灰带看领先幅度）；
  短输入**照检索不短路**，走 short 门控看领先幅度（词表只决定要不要多花一次 LLM 改写）
  → 注入 `[相关历史思考]` 段
- **主动**：选题（时效优先 + 抑制窗口）∪ 语义检索 → 进 assembler；说过的才标
  `lastMentionedAt`（防重复）
- **每日维护**：凌晨 3 点 cron，依次跑衰减（B）/ 审计归因（C）/ 模式上升（D）/ 补算向量

```json
"memory": {
  "enabled": true,
  "embed": { "enabled": true, "model": "bge-m3", "baseUrl": "http://127.0.0.1:11434/v1" },
  "dedupThreshold": 0.85,
  "retrieve": {
    "highThresh": 0.75,
    "lowThresh": 0.5,
    "marginThresh": 0.04,
    "tailDrop": 0.1,
    "shortFloor": 0.3,
    "shortMargin": 0.03,
    "zFloor": 2.0
  },
  "mentionSuppressMs": 86400000,
  "mentionSuppressTimelyMs": 21600000,
  "lookback": { "hours": 24, "limit": 10 },
  "promote": { "windowDays": 7, "minCount": 3, "threshold": 0.75 },
  "maintenance": { "enabled": true, "cron": "0 3 * * *" }
}
```

- **依赖**：本机 ollama 且已 `ollama pull bge-m3`。ollama 没起不会报错——
  embed 返回 null，向量留 `NULL`，检索/去重自动关闭，等维护任务补算，**不影响对话**。
- **运维**：向量缺了要补算时跑 `node scripts/backfill-embeddings.mjs`（默认补所有
  `embedding IS NULL` 的行，写前自动备份；加 `--dry-run` 先看清单）；
  调门控阈值跑 `node scripts/probe-retrieve.mjs <qq>`（真实库 + 真实 bge-m3，
  打印每条探针的 `mode / GATED|INJECT / reason / top / margin / z`）。
- **逃生舱已拆除**：旧文档说的「`memory.enabled=false` → `ThoughtStore` 退回 KV 文档」**已不成立**
  ——逃生舱随 file 驱动一起删除，现在 `ThoughtStore` 缺 `db` 会直接抛错，且 `memory.enabled`
  本身**没有任何代码读取**。真正生效的开关是 `embed.enabled`（无向量模式）与
  `maintenance.enabled`（不注册每日维护）。
- **前提**：`storage.driver` 必须是 `sqlite`（file 驱动已不存在）——`_memDb = storage.db ?? null`，
  没有 db 句柄时 `_thoughtStore()` 返回 `null`，整条记忆链路静默缺席。这事实上是「关掉记忆」的
  唯一方式。
- **`event_type`（v2.7，代码已落地 / 存量未回填）**：念头的语用功能标签（`NULL` = 未标注）。
  A 线全部就位——`src/memory/event-type.mjs`、三个来源接线（chat 走 `:: et=` 控制行、
  heartbeat、reflect）、`src.*` 兜底、去重保护规则（`canMergeByEventType`）、
  `EVENT_TYPE_PROMPT_HINT`（assembler 与回填脚本共用一份口径）、回填脚本。
  真实库 `thoughts` 表已由缺列 ALTER 补到 **30 列**，但 **20 条念头仍是全 `NULL`**
  （跑 `env -u DSH_HOME node scripts/backfill-event-types.mjs`）。
  这是**可选字段**，模型不写也合法，所以「暂时全 NULL」不等于坏了——要看模型到底写不写，
  盯日志里的 `event_type=...(fallback)` 标记。
  方案见 [`docs/event-type-plan.md`](docs/event-type-plan.md) v0.2。

---

## 常驻（可选）

任务计划程序 → 创建任务：

- 触发器：登录时
- 操作：启动程序 `node`，参数 `src\index.mjs`，起始于 `D:\workspace\dsh\qq-bot`
- 勾选「如果任务失败，按以下频率重新启动」

---

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动报 `EADDRINUSE` | 6800 被占用 | 改 `config.json.wsPort`，同步改 NapCat URL |
| 日志 `ws not connected` | NapCat 没连上 | 检查 URL、端口、NapCat 是否登录 |
| 回复全是 `脑子卡住了` | dsh 调用失败 | 看日志里的 `dsh failed:` 后跟的 code；`MISSING_CREDENTIAL` 就是环境变量没读到 |
| 群里毫无反应 | 群号不在白名单 | `allowedGroups` 填群号（数字，不是群名） |
| 报 `session ... does not exist` | 会话被删 | 会自动重建一次，无需处理 |
| 语音从来没发出来过 | GPT-SoVITS API 没起 | 启动 `D:\GPT-SoVITS\start-api.bat`；日志有 `[voice] skip:` 说明被限频/超长静默跳过，属预期行为 |
| 模型总不主动开口 | `proactive.enabled` 是 false | 改 `config.json` 并重启；连续发送失败 3 次会自动关回去，看 `proactive-alerts.log` |
| 回复报 `模型调用：未知错误（tools: at least one tool must have defer_loading=false...` | 改过 patch 的工具集但没重置会话映射 | 备份后清空 `data\sessions.json`（或 `node scripts/storage.mjs clear-sessions`），重启 bridge（见「联网搜索」一节） |
| 主动消息一条都不发出 | `dryRun.enabled` 是 true（当前默认） | 这是**故意的演练状态**——链路全跑但不外发。验收看 `data\proactive\users\<QQ>\heartbeat.jsonl`；满意后把 `dryRun.enabled` 改 false |
| 私聊从来收不到主动消息 | `channels.private` 为 `"gray"` 或 `false` | `gray` 是灰度（生成但不发）；要真发改成其他任意值，且该 QQ 需在 `priorityUsers` 名单内 |
| 启动报 `ERR_DLOPEN_FAILED` / `NODE_MODULE_VERSION` 不匹配 | `better-sqlite3` 是按别的 Node 版本编译的 | **这是阻断项**（file 驱动已不存在）。用工程自带的 Node 24 跑：`D:\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`，或 `npm rebuild better-sqlite3` 对齐版本 |
| 记忆检索一直没生效 | ollama 没起 / 没拉 `bge-m3` | `ollama pull bge-m3` 并启动服务；embed 失败会静默留 `NULL`，等凌晨维护补算，不影响对话 |
| 念头表里全是 `embedding IS NULL` | 同上，或维护任务没跑 | 看启动日志有没有 `[memory-maintenance] registered cron=...`；手动补算可等下一个 03:00，或查 `reembed` 的 WARN 行 |
| 想看他「本来想说什么」 | —— | `node scripts/storage.mjs journal <QQ>`（成长日记）+ `dump proactive/users/<QQ>/heartbeat.jsonl`（决策/拦截流水） |

---

## 测试

`test/` 下 **31 个套件**，改协议/中间件/存储/记忆后跑一遍再上线：

| 套件 | 覆盖 |
|---|---|
| **`storage-conformance-check.mjs`** | **持久层契约**：SqliteDriver 逐条断言五项语义（原子性/串行写/降级/容错/路径穿越拒绝） |
| **`memory-db-check.mjs`** | 记忆表 schema 自举、缺列补列、BLOB↔向量往返 |
| **`memory-write-check.mjs`** | 念头写入、异步回填、去重强化与 `superseded` 留档 |
| **`memory-retrieve-check.mjs`** | 检索门控：被动三档阈值、`margin`/`z` 判定、短输入门控 |
| **`event-type-check.mjs`** | `event_type`（v2.7）：归一化 / `src.*` 保留前缀 / 来源兜底 / 去重保护正反两侧 |
| **`memory-migrate-check.mjs`** | KV → typed 表迁移（幂等、旧源改名、`--dry-run` 对账） |
| **`memory-maintenance-check.mjs`** | 每日维护：B 衰减 / C 归因 / D 模式上升 / 补算向量 |
| **`middleware/test-scheduler.mjs`** | **调度层**：Croner 接线、抖动抽样、FakeScheduler 注入 |
| `reply-protocol-check.mjs` | 控制行解析，含逐行扫描的对抗用例（颜文字/全角前缀/句中夹杂不误触发） |
| `at-check.mjs` | @ 判定与退化路径 |
| `error-memory-check.mjs` | 报错感知：暂存、封顶、过期、调用后清除 |
| `logger-check.mjs` | 日志分级：五级门控、东八区时间戳、滚动与 `log.flush()`（21 项） |
| `sanitize/test-sanitize.mjs` + `test-sanitize-e2e.mjs` | 输入净化单测 + 端到端 |
| `voice/test-voice.mjs` | 语音：缓存命中、三级限频（落 DocPort）、auto 语种分段 |
| `test-env-allowlist.mjs` | 子进程 env 白名单（防密钥外泄） |
| `stickers-check.mjs` / `sticker-collect-check.mjs` | 表情包替换与路径穿越防护 / 收集链路（配额、三层判定、去重、崩溃不变量） |
| `usage-check.mjs` | token 计量与跨天归零 |
| `proactive/`（12 个） | `probe` `gates` `kernel` `assembler` `heartbeat` `journal` `recent` `store` `thoughts` `user-model` `evaluations` + `test-proactive-e2e.mjs` 端到端 |

跑法（**必须用工程的 Node 24**，`better-sqlite3` 是按它编译的）：

```bat
D:\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe test\<套件名>
```

> **一个已知的「非缺陷型失败」**（2026-10-29 复核）：
> `test/proactive/test-heartbeat.mjs` 的「时段外」2 例在**凌晨 00:00–06:00 期间**会失败——
> 用例构造了 `activeHours {22,6}` 的禁用时段，而 `_inActiveHours()` 读真实挂钟时间，当前时刻正好落在区间内。
> 这是**时间依赖的 flaky 用例**，白天再跑即绿。
>
> 另注：用其它版本的 Node（如 22.x）跑会全线报 `ERR_DLOPEN_FAILED`——这是原生模块版本不匹配，
> 不是代码问题，换回 Node 24 即全部通过。

---

## 文件说明

`src/` 按职责分七层，层内模块可独立单测：

| 路径 | 作用 |
|---|---|
| `src/index.mjs` | 入口，装配各模块 + 启动自检 + 优雅退出（`storage.flush()` 排空后关库） |
| `src/core/router.mjs` | 编排：@ 判定、去重、队列、视觉/文字分流 |
| `src/core/deliver.mjs` | 分段发送（逐行扫控制行、间隔抖动、条数封顶、语音异步补发） |
| `src/core/proactive.mjs` | 主动链路门面：两条 tick 的宿主、firing 锁、观测设施 |
| `src/core/proactive/` | 主动链路子组件：`probe`（探针）、`assembler`（装配）、`kernels`（决策内核）、`gates`（四道闸）、`thoughts`（念头池）、`recent`、 `journal`（成长日记）、`user-model`、`state`/`store`（持久化）、`evaluations`（观测） |
| `src/core/error-memory.mjs` | 报错感知暂存池（见上） |
| `src/define/` | 纯协议无副作用：`message`（事件摘要/合并文本）、`reply-protocol`（控制行）、`error`（canonical 错误码） |
| `src/infra/` | 外部依赖封装：`dsh`（headless 事件流）、`onebot`（反向 WS + API 调用）、`agent-runner`、`vision`、`voice`、`stickers/`、`sticker-query`（主被动共用的按需注入） |
| `src/middleware/` | `merge-window`（合并窗口）、`queue`（按用户串行）、`semaphore`（全局并发 2）、**`scheduler`**（定时调度，Croner 唯一入口，内含抖动抽样） |
| `src/store/` | **持久层**：`ports`（端口契约 + `docHandle`/`logHandle` 工厂）、`storage`（驱动装配）、`drivers/sqlite`、`sessions` |
| `src/memory/` | **记忆层**（`src/memory/` 独占 typed 表）：`db`（schema 自举）、`thought-repo`（行↔对象映射 + 查询）、`vectors`（ollama embed + 点积）、`retrieve`（检索/选题/回看/注入格式） |
| `src/task/` | 定时任务：`heartbeat.mjs`（每天一次内省 reflect，只攒念头不开口）、`memory-maintenance.mjs`（凌晨 3 点：衰减/审计/模式上升/补算向量） |
| `src/utils/` | `sanitize`（输入净化）、`permissions`、`usage`（token 计量）、`guard`（准入 + 去重）、`keys` |
| `no-tools.patch.yml` | **必带**，关闭 agent 所有工具（`tool-web` 除外，见「联网搜索」） |
| `workspace/AGENTS.md` | 机器人人格（含表情包/语音/控制行的用法约定） |
| `workspace/thought.md` | 记忆系统设计稿（v2.5，1047 行）；随 agent workspace 一起进上下文 |
| `data/bot.sqlite` | 唯一数据库：端口三表 + 记忆两表；贴纸图/语音缓存仍是文件系统 |
| `scripts/` | `storage.mjs`（运维）、`migrate-to-sqlite.mjs`、`migrate-memory.mjs`、`probe-retrieve.mjs`（检索探查）等 |
