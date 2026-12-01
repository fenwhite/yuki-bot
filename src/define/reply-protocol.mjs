/**
 * 回复协议：解析模型输出的「控制行」，并组装成 OneBot 消息段。
 *
 * 控制行格式（整行匹配，可出现在任意行）：
 *   :: at
 *   :: quote at
 *   :: img=cat.png
 *   :: voice=情绪
 *   :: note=内容        （rest 指令：arg 取等号后原文，中文带空格不拆）
 *   :: et=类型          （念头的 event_type，与 note 配对；可选，不写则系统兜底）
 *
 * 为什么不限定第一行：模型并不总是遵守"放最前面"的约定——实践中
 * 出现过先聊两句再写 `:: voice=shy`，只认首行会导致指令没被消费、
 * 字面 `:: voice=shy` 泄露成群消息且语音不触发。现在只要某行整行
 * 都是已知指令就吞掉；全是未知指令的行保留为正文（首行旧行为）。
 *
 * 新增消息类型时只改 DIRECTIVES，解析器和发送逻辑不用动。
 */

export const DIRECTIVES = {
  /** 在回复开头 @ 发送者（仅群聊）。 */
  at: {
    groupOnly: true,
    build: ({ hit }) => [
      { type: 'at', data: { qq: String(hit.userId) } },
      { type: 'text', data: { text: ' ' } },
    ],
  },

  /** 引用发送者的原消息（仅群聊）。 */
  quote: {
    groupOnly: true,
    build: ({ hit }) => [
      { type: 'reply', data: { id: String(hit.messageId) } },
    ],
  },

  // ---- 以下为预留，等真正要做时再实现 build ----
  img: { needsArg: true, unimplemented: true },
  face: { needsArg: true, unimplemented: true },

  /**
   * 语音：控制行由 router 消费（异步 outbox 合成 + record 段补发），
   * 不在消息头拼段，所以 build 返回空数组。
   * 去掉 unimplemented 后控制行会被正常吞掉——漏了这步用户会看到
   * 字面的 ":: voice=sad" 正文（语音方案 §10 控制行泄露）。
   */
  voice: {
    needsArg: true,
    build: () => [],
  },

  /**
   * 念头记录：控制行由 proactive 消费（转成念头队列一条），不在消息里拼段。
   * rest=true：arg 取等号后的整行原文——中文念头带空格会被 splitTokens
   * 截断（"周末问他 展会 怎么样" → arg 只剩"周末问他"），这是必须 rest 的原因。
   * 一行只允许一个 rest 指令（该行其余 token 忽略）。
   */
  note: {
    needsArg: true,
    rest: true,
    build: () => [],
  },

  /**
   * 念头的事件类型：与 `:: note=` 配对使用，标注**上一条 note** 的语用功能
   * （docs/event-type-plan.md §3.2(a)）。控制行由 proactive 消费，不拼段。
   *
   * 为什么是独立一行而不是改造 `:: note=`：note 是 **rest 指令**（arg 取整行
   * 原文，中文带空格不拆），没法在同一行安全追加结构化字段；而 parseReply
   * 本来就支持「一行一指令、多条按 name 查找」，加一条**非 rest** 指令是零摩擦
   * 扩展。非 rest 走 splitTokens 路径，值里不能有空白。
   *
   * **可选指令**：模型不写也完全合法 —— proactive 侧 fallback 成 `src.chat`
   * （见 event-type.mjs）。旧 prompt 不改也能跑，渐进切换。
   *
   * 已知边界（与 note 同款）：写了 `:: et=` 却不带值 → 整行无法识别 → 保留为正文。
   */
  et: {
    needsArg: true,
    build: () => [],
  },
};

function splitTokens(line, prefix) {
  return line
    .slice(prefix.length)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * rest 类指令的整行解析（note）：arg 取等号后的原文，内部空白不拆。
 * 非 rest 行 / 指令名不是 rest 类 → 返回 null 交给 splitTokens 路径。
 * @returns {{directive?:{name:string,arg:string}, unknown?:string}|null}
 */
function parseRestDirective(trimmed, prefix) {
  const body = trimmed.slice(prefix.length).trimStart();
  const eq = body.indexOf('=');
  if (eq < 0) return null;
  const name = body.slice(0, eq).trim();
  if (!name || /\s/.test(name)) return null; // "note xxx=1" 不算 rest 行
  const def = DIRECTIVES[name];
  if (!def?.rest) return null;
  const arg = body.slice(eq + 1).trim(); // 首尾去空白，内部保留
  if (def.unimplemented || !arg) return { unknown: name };
  return { directive: { name, arg } };
}

/**
 * 解析模型回复。
 *
 * 逐行扫描：某行整行都是已知指令 → 吞掉该行并收录指令（未知指令
 * 一并记入 unknown）；全是未知指令的行 → 原样保留为正文。
 * @param {string} text 模型输出的原文
 * @param {{enabled?:boolean, prefix?:string}} options
 * @returns {{directives: Array<{name:string,arg?:string}>, body:string, unknown:string[]}}
 */
export function parseReply(text, options = {}) {
  const enabled = options.enabled !== false;
  const prefix = options.prefix ?? '::';

  const raw = String(text ?? '');
  const directives = [];
  const unknown = [];

  if (!enabled) {
    return { directives, body: raw.trim(), unknown };
  }

  const bodyLines = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (prefix && trimmed.startsWith(prefix)) {
      const lineDirectives = [];
      const lineUnknown = [];
      // rest 指令优先整行解析（一行只允许一个；其余 token 忽略）
      const rest = parseRestDirective(trimmed, prefix);
      if (rest) {
        if (rest.directive) lineDirectives.push(rest.directive);
        else lineUnknown.push(rest.unknown);
      } else {
        for (const token of splitTokens(trimmed, prefix)) {
          const eq = token.indexOf('=');
          const name = (eq >= 0 ? token.slice(0, eq) : token).trim();
          const arg = eq >= 0 ? token.slice(eq + 1) : undefined;
          const def = DIRECTIVES[name];
          if (!def || def.unimplemented) {
            lineUnknown.push(name);
            continue;
          }
          if (def.needsArg && !arg) {
            lineUnknown.push(name);
            continue;
          }
          lineDirectives.push({ name, arg });
        }
      }
      // 只要认出一个已知指令，就吞掉整行；全是未知则保留为正文
      if (lineDirectives.length > 0) {
        directives.push(...lineDirectives);
        unknown.push(...lineUnknown);
        continue;
      }
    }
    bodyLines.push(line);
  }

  return { directives, body: bodyLines.join('\n').trim(), unknown };
}

/**
 * 把前置段合并进第一条消息。
 * @param {{kind:string,userId:number|string,messageId:number|string}} hit
 * @param {{directives:Array<{name:string,arg?:string}>}} plan
 * @param {Array<Array<object>>} segments 正文拆好的多条消息
 * @returns {Array<Array<object>>}
 */
export function buildMessages(hit, plan, segments) {
  const head = [];
  for (const directive of plan.directives) {
    const def = DIRECTIVES[directive.name];
    if (!def || def.unimplemented) continue;
    if (def.groupOnly && hit.kind !== 'group') continue;
    head.push(...def.build({ hit }, directive.arg));
  }
  if (head.length === 0) return segments;
  return [[...head, ...segments[0]], ...segments.slice(1)];
}
