// 模拟 NapCat 反向 WS 客户端，用于本地联调 bridge。
//
// 用法:
//   node test/mock-napcat.mjs group   795734937 1 0 "在吗"
//   node test/mock-napcat.mjs private 2320131959 3 1000 "晚上吃啥"
//
// 参数: <group|private> <对方QQ或群号> <连发条数> <条间毫秒> <文本>
import WebSocket from 'ws';

const baseUrl = process.env.MOCK_WS || 'ws://127.0.0.1:6800/onebot';
const token = process.env.MOCK_TOKEN || '';
const url = token ? `${baseUrl}?access_token=${encodeURIComponent(token)}` : baseUrl;
const mode = process.argv[2] || 'group';
const targetId = Number(process.argv[3] || 795734937);
const count = Number(process.argv[4] || 1);
const gapMs = Number(process.argv[5] || 0);
const baseText = process.argv[6] || '在吗';
const selfId = 999999999;
const userOverride = process.env.MOCK_UID ? Number(process.env.MOCK_UID) : null;

const ws = new WebSocket(url);
let sent = 0;
let idleTimer = null;

const idleMs = Number(process.env.MOCK_IDLE_MS || 25000);

function armIdleExit() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    console.log(`[mock] idle ${idleMs}ms, exiting`);
    process.exit(0);
  }, idleMs);
}

ws.on('open', () => {
  console.log(`[mock] connected, mode=${mode} target=${targetId} count=${count} gap=${gapMs}ms`);
  armIdleExit();
  const sendOne = () => {
    const mid = Math.floor(Math.random() * 1e9);
    const text = count > 1 ? `${baseText} ${sent + 1}` : baseText;
    const message =
      mode === 'private'
        ? [{ type: 'text', data: { text } }]
        : [
            { type: 'at', data: { qq: String(selfId) } },
            { type: 'text', data: { text: ` ${text}` } },
          ];
    if (process.env.MOCK_IMAGE_URL) {
      message.push({
        type: 'image',
        data: { url: process.env.MOCK_IMAGE_URL, file_size: 4096 },
      });
    }
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: selfId,
      post_type: 'message',
      message_type: mode === 'private' ? 'private' : 'group',
      sub_type: mode === 'private' ? 'friend' : 'normal',
      message_id: mid,
      ...(mode === 'private'
        ? { user_id: userOverride || targetId }
        : { group_id: targetId, user_id: userOverride || targetId }),
      raw_message: text,
      message,
      sender: { user_id: userOverride || targetId, nickname: '主人', card: '主人' },
    };
    ws.send(JSON.stringify(event));
    sent++;
    console.log(`[mock] >>> #${sent} ${text}`);
    if (sent < count) setTimeout(sendOne, gapMs);
  };
  sendOne();
});

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString('utf8'));
  if (msg.action === 'send_group_msg' || msg.action === 'send_private_msg') {
    const parts = (msg.params.message || []).map((s) => s.data?.text ?? `[${s.type}]`);
    console.log(`[mock] <<< ${msg.action}: ${parts.join(' | ')}`);
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: msg.echo }));
    armIdleExit();
    return;
  }
  console.log('[mock] <<< unknown:', JSON.stringify(msg).slice(0, 200));
});

ws.on('close', () => {
  console.log('[mock] closed');
  process.exit(0);
});

ws.on('error', (err) => {
  console.error('[mock] error:', err.message);
  process.exit(1);
});
