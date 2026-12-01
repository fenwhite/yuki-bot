import { spawn } from 'node:child_process';

/**
 * 传给 DSH 子进程的环境变量白名单（安全审计风险点 #3）。
 * 只放行运行必需的系统变量 + 代理设置，其余（其他服务凭据、注入的 NODE_OPTIONS 等）不继承。
 *
 * 注意：条目被清空会导致子进程拿不到 PATH/TEMP/代理——DSH 是 Electron 应用，
 * 缺 TEMP/USERPROFILE 可能起不来，缺代理变量时走代理的 API 请求会失败。
 * 由 test/test-env-allowlist.mjs 守护（1a/1b/4a 会红）。
 */
const ENV_ALLOWLIST = [
  // 系统/运行时必需
  'PATH',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'COMSPEC',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  // 代理（本机可能需要才能访问 API）
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

/**
 * 构造 DSH 子进程的 env：白名单过滤（大小写不敏感去重）+ 显式注入关键变量。
 * Windows 环境块大小写不敏感，同一变量不同大小写重复会出现键冲突，这里按小写去重。
 */
export function buildChildEnv(config) {
  const allowLower = new Set(ENV_ALLOWLIST.map((s) => s.toLowerCase()));
  const env = {};
  const seen = new Set();
  for (const [k, v] of Object.entries(process.env)) {
    const lk = k.toLowerCase();
    if (!allowLower.has(lk) || seen.has(lk)) continue;
    seen.add(lk);
    env[k] = v;
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  env.DEEPSEEK_API_KEY = config.apiKey || process.env.DEEPSEEK_API_KEY || '';
  return env;
}


/**
 * 直接 spawn DeepSeek Harness.exe（ELECTRON_RUN_AS_NODE 模式），
 * 绕过 dsh.cmd，避免 cmd.exe ANSI 代码页导致中文参数乱码。
 *
 * 等价于命令行：
 *   dsh.cmd --profile headless --patch <patch> --json [--session-id <sid>] "<text>"
 * 实际调用：
 *   DeepSeek Harness.exe --expose-internals <cli.js> --profile headless ... "<text>"
 *   env: ELECTRON_RUN_AS_NODE=1, DEEPSEEK_API_KEY=...
 *
 * 逐行解析 stdout JSON 事件流（plan §4.2）：
 *   session  → 取 sessionId
 *   status   → 取 usage + turn_end.reason
 *   final    → 取最终答案 text
 *
 * 所有返回都带 usage（即使失败），供上层累计 token 额度。
 *
 * @param {{text:string, sessionId:?string, config:object, log?:Function}} opts
 * @returns {Promise<{ok:true,text:string,sessionId:?string,usage:?object}
 *           | {ok:false,code:string,message:string,sessionId:?string,usage:?object}>}
 */
export function callDsh({ text, sessionId, config, log }) {
  return new Promise((resolve) => {
    const args = [
      '--expose-internals',
      config.dshScript,
      '--profile', 'headless',
      '--patch', config.patchPath,
      '--json',
      ...(sessionId ? ['--session-id', sessionId] : []),
      text,
    ];

    const child = spawn(config.dshExe, args, {
      cwd: config.dshCwd,
      env: buildChildEnv(config),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let outSessionId = null;
    let finalText = null;
    let usage = null;
    let turnEndReason = null;
    let stderrText = '';
    let leftover = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, code: 'TIMEOUT', message: `dsh exceeded ${config.timeoutMs}ms`, sessionId: outSessionId, usage });
    }, config.timeoutMs);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, usage });
    };

    const handleLine = (line) => {
      const s = line.trim();
      if (!s.startsWith('{')) return;
      let obj;
      try { obj = JSON.parse(s); } catch { return; }
      switch (obj.type) {
        case 'session':
          if (obj.sessionId) outSessionId = obj.sessionId;
          break;
        case 'status':
          if (obj.usage) usage = obj.usage;
          if (obj.phase === 'turn_end' && obj.reason) turnEndReason = obj.reason;
          break;
        case 'final':
          if (typeof obj.text === 'string') finalText = obj.text;
          break;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      leftover += chunk;
      let idx;
      while ((idx = leftover.indexOf('\n')) >= 0) {
        const line = leftover.slice(0, idx);
        leftover = leftover.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderrText += chunk; });

    child.on('error', (err) => {
      log?.(`[dsh] spawn error: ${err.message}`);
      finish({ ok: false, code: 'SPAWN_ERROR', message: err.message, sessionId: outSessionId });
    });

    child.on('close', (code) => {
      // 处理残留行
      if (leftover.trim()) handleLine(leftover);
      leftover = '';

      // turn_end error 优先
      if (turnEndReason && turnEndReason.kind === 'error') {
        const e = turnEndReason.error || {};
        const msg = e.message || 'unknown turn error';
        const ec = e.code || 'TURN_ERROR';
        log?.(`[dsh] turn error: ${ec} ${msg}`);
        let code2 = ec;
        if (/does not exist/i.test(msg)) code2 = 'SESSION_MISSING';
        else if (ec === 'MISSING_CREDENTIAL') code2 = 'MISSING_CREDENTIAL';
        finish({ ok: false, code: code2, message: msg, sessionId: outSessionId });
        return;
      }

      // 非零退出 + 无 final
      if (code !== 0 && finalText === null) {
        log?.(`[dsh] exit ${code}, stderr: ${stderrText.slice(0, 500)}`);
        let code2 = 'EXIT_NONZERO';
        if (/does not exist/i.test(stderrText)) code2 = 'SESSION_MISSING';
        else if (/MISSING_CREDENTIAL/i.test(stderrText)) code2 = 'MISSING_CREDENTIAL';
        finish({ ok: false, code: code2, message: `exit ${code}: ${stderrText.slice(0, 300)}`, sessionId: outSessionId });
        return;
      }

      // 无 final
      if (finalText === null) {
        finish({ ok: false, code: 'NO_FINAL', message: 'no final event received', sessionId: outSessionId });
        return;
      }

      finish({ ok: true, text: finalText, sessionId: outSessionId });
    });
  });
}
