/**
 * 安全审计风险点 #3 验证：dsh.mjs 子进程环境变量白名单
 *
 * 场景：
 *   1. 白名单内的变量放行（PATH / TEMP / 代理等）
 *   2. 白名单外的变量（其他服务凭据、NODE_OPTIONS 等）不继承
 *   3. ELECTRON_RUN_AS_NODE / DEEPSEEK_API_KEY 显式注入
 *   4. 大小写重复的环境变量去重（防 Windows 环境块键冲突）
 */
import { buildChildEnv } from '../src/infra/dsh.mjs';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`[PASS] ${name}`);
  } else {
    fail++;
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

// 备份并篡改 process.env 模拟污染
const saved = {
  SECRET_AWS_KEY: process.env.SECRET_AWS_KEY,
  NODE_OPTIONS: process.env.NODE_OPTIONS,
  QQBOT_INTERNAL_TOKEN: process.env.QQBOT_INTERNAL_TOKEN,
  PATH: process.env.PATH,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  https_proxy: process.env.https_proxy,
};
process.env.SECRET_AWS_KEY = 'aws-secret-should-not-leak';
process.env.NODE_OPTIONS = '--require ./evil.js';
process.env.QQBOT_INTERNAL_TOKEN = 'internal-token-should-not-leak';
if (!process.env.PATH) process.env.PATH = 'C:\\Windows\\system32';

const config = { apiKey: 'sk-test-123' };
const env = buildChildEnv(config);

// 1. 白名单放行
check('1a PATH 放行', typeof env.PATH === 'string' && env.PATH.length > 0,
  `PATH=${env.PATH}`);
check('1b TEMP/TMP 通道存在（或系统未设置时可缺省）',
  env.TEMP !== undefined || env.TMP !== undefined || process.env.TEMP === undefined);

// 2. 白名单外不继承
check('2a SECRET_AWS_KEY 不继承', env.SECRET_AWS_KEY === undefined,
  `got=${env.SECRET_AWS_KEY}`);
check('2b NODE_OPTIONS 不继承', env.NODE_OPTIONS === undefined,
  `got=${env.NODE_OPTIONS}`);
check('2c QQBOT_INTERNAL_TOKEN 不继承', env.QQBOT_INTERNAL_TOKEN === undefined,
  `got=${env.QQBOT_INTERNAL_TOKEN}`);

// 3. 显式注入
check('3a ELECTRON_RUN_AS_NODE 注入', env.ELECTRON_RUN_AS_NODE === '1');
check('3b DEEPSEEK_API_KEY 从 config 注入', env.DEEPSEEK_API_KEY === 'sk-test-123',
  `got=${env.DEEPSEEK_API_KEY}`);

// 4. 大小写重复去重（若系统同时设了 HTTPS_PROXY / https_proxy）
{
  process.env.HTTPS_PROXY = 'http://proxy-a';
  process.env.https_proxy = 'http://proxy-b';
  const env2 = buildChildEnv({ apiKey: '' });
  const proxyKeys = Object.keys(env2).filter((k) => k.toLowerCase() === 'https_proxy');
  check('4a HTTPS_PROXY 大小写去重（只留 1 个）', proxyKeys.length === 1,
    `keys=${proxyKeys.join(',')} values=${proxyKeys.map((k) => env2[k]).join(',')}`);
}

// 还原
for (const [k, v] of Object.entries(saved)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail ? 1 : 0);
