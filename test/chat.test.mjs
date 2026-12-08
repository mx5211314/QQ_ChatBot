import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { loadConfig } from '../config.mjs';
import { AiClient } from '../ai.mjs';
import { QqApi } from '../qq-api.mjs';
import { History } from '../history.mjs';
import { ChatBot, splitReply } from '../bot.mjs';
import { QqGateway } from '../gateway.mjs';
import { saveBinding } from '../bind.mjs';

const temporaryRoot = resolve(import.meta.dirname, '../../../work/qq-chatbot-tests');
async function temporary(t) {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'case-'));
  t.after(async () => {
    const child = relative(temporaryRoot, directory);
    assert.ok(child && !child.startsWith('..') && resolve(temporaryRoot, child) === directory);
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function config(t, values = {}) {
  return loadConfig(await temporary(t), {
    QQ_APP_ID: '123456', QQ_APP_SECRET: 'dummy-bot-secret', AI_API_KEY: 'dummy-model-secret',
    AI_MODEL: 'test-model', ...values,
  });
}

function event(id, user = 'alice', content = '你好') {
  return { op: 0, t: 'C2C_MESSAGE_CREATE', d: { id, author: { user_openid: user }, content } };
}

async function fixture(t, values = {}) {
  const settings = await config(t, values);
  const sent = []; const inputs = []; const logs = [];
  const bot = new ChatBot({
    config: settings, history: new History(settings), log: message => logs.push(message),
    ai: { reply: async messages => { inputs.push(structuredClone(messages)); return '收到：' + messages.at(-1).content; } },
    qq: { sendText: async (...args) => sent.push(args) },
  });
  return { bot, settings, sent, inputs, logs };
}

test('缺少凭证时明确阻止启动，错误不泄露现有凭证', async t => {
  const directory = await temporary(t);
  await assert.rejects(loadConfig(directory, { QQ_APP_SECRET: 'secret-do-not-print' }), error =>
    error.message.includes('QQ_APP_ID') && error.message.includes('AI_MODEL') && !error.message.includes('secret-do-not-print'));
});

test('读取 .env，允许明确的环境覆盖，校验 API 地址', async t => {
  const directory = await temporary(t);
  await writeFile(join(directory, '.env'), "QQ_APP_ID='1000'\nQQ_APP_SECRET='file-secret'\nAI_API_KEY='key#with=hash'\nAI_MODEL='file-model'\nAI_BASE_URL='http://localhost:8765/v1/'\n");
  const settings = await loadConfig(directory, { AI_MODEL: 'env-model' });
  assert.equal(settings.aiKey, 'key#with=hash');
  assert.equal(settings.aiModel, 'env-model');
  assert.equal(settings.aiBase, 'http://localhost:8765/v1');
  await assert.rejects(loadConfig(directory, { AI_BASE_URL: 'http://example.com/v1' }), /HTTPS/);
});

test('扫码绑定保留已有模型配置，支持安全替换机器人凭证', async t => {
  const directory = await temporary(t);
  await writeFile(join(directory, '.env'), [
    'QQ_APP_ID=1000', 'QQ_APP_SECRET=old-secret',
    'AI_API_KEY=existing-model-key', 'AI_MODEL=existing-model',
  ].join(String.fromCharCode(10)));
  await saveBinding({ appId: '2000', appSecret: 'bound-secret' }, directory);
  const settings = await loadConfig(directory, {});
  assert.equal(settings.appId, '2000');
  assert.equal(settings.appSecret, 'bound-secret');
  assert.equal(settings.aiKey, 'existing-model-key');
  assert.equal(settings.aiModel, 'existing-model');
  assert.deepEqual((await readdir(directory)).sort(), ['.env']);
  await saveBinding({ appId: '3000', appSecret: 'new$&secret' }, directory);
  assert.equal((await loadConfig(directory, {})).appSecret, 'new$&secret');
});

test('首次扫码创建配置模板，拒绝凭证中的换行注入且保留原配置', async t => {
  const directory = await temporary(t);
  await saveBinding({ appId: '2000', appSecret: 'bound-secret' }, directory);
  const original = await readFile(join(directory, '.env'), 'utf8');
  assert.ok(original.includes('AI_API_KEY='));
  assert.ok(original.includes("QQ_APP_ID='2000'"));
  await assert.rejects(saveBinding({ appId: '2000', appSecret: 'bad' + String.fromCharCode(10) + 'AI_MODEL=injected' }, directory), /凭证格式/);
  assert.equal(await readFile(join(directory, '.env'), 'utf8'), original);
});

test('多轮对话按用户隔离，重建实例后恢复记忆', async t => {
  const { bot, inputs, settings } = await fixture(t);
  await bot.handle(event('a1', 'alice', '我叫小明'));
  await bot.handle(event('b1', 'bob', '我是谁'));
  await bot.handle(event('a2', 'alice', '我叫什么'));
  assert.equal(inputs[1].length, 1);
  assert.deepEqual(inputs[2].map(item => item.role), ['user', 'assistant', 'user']);
  assert.equal(inputs[2][0].content, '我叫小明');
  const stored = await new History(settings).get('alice');
  assert.equal(stored.length, 4);
  assert.equal(stored.at(-1).content, '收到：我叫什么');
});

test('重复事件只调用一次模型，同一用户的连发消息按顺序合并', async t => {
  const { bot, inputs, sent } = await fixture(t);
  const first = event('a1', 'alice', '第一条');
  await Promise.all([bot.handle(first), bot.handle(first), bot.handle(event('a2', 'alice', '第二条'))]);
  await bot.handle(first);
  assert.equal(inputs.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(inputs[0].at(-1).content, '第一条\n第二条');
  assert.equal(sent[0][1], 'a2');
});

test('QQ 同一消息 ID 的不同 msg_idx 不会被误去重', async t => {
  const { bot, inputs } = await fixture(t);
  const first = event('shared', 'alice', '第一条');
  first.d.message_scene = { ext: ['msg_idx=one'] };
  const second = event('shared', 'alice', '第二条');
  second.d.message_scene = { ext: ['msg_idx=two'] };
  await bot.handle(first); await bot.handle(second); await bot.handle(second);
  assert.equal(inputs.length, 2);
});

test('清空记忆删除本地记录，帮助与状态不调用模型', async t => {
  const { bot, inputs, settings, sent } = await fixture(t);
  await bot.handle(event('a1'));
  await bot.handle(event('a2', 'alice', '清空记忆'));
  assert.deepEqual(await new History(settings).get('alice'), []);
  assert.deepEqual(await readdir(join(settings.root, 'data', 'history')), []);
  await bot.handle(event('a3', 'alice', '/help'));
  await bot.handle(event('a4', 'alice', '/status'));
  assert.equal(inputs.length, 1);
  assert.ok(sent.at(-1)[2].includes('test-model'));
});

test('帮助分类即时回复，纯数字仍作为游戏回答', async t => {
  const { bot, inputs, sent } = await fixture(t);
  await bot.handle(event('help-home', 'alice', '帮助'));
  assert.match(sent.at(-1)[2], /帮助1.*聊天/s);
  await bot.handle(event('help-life', 'alice', '帮助2'));
  assert.match(sent.at(-1)[2], /待办：待办：/);
  await bot.handle(event('help-named', 'alice', '菜单：备份'));
  assert.match(sent.at(-1)[2], /加密备份/);
  await bot.handle(event('game', 'alice', '猜谜'));
  await bot.handle(event('numeric', 'alice', '1'));
  assert.equal(inputs.length, 0);
  assert.equal((await bot.hub.get('alice')).game.guesses.at(-1), '1');
  assert.match(sent.at(-1)[2], /还没猜中/);
});

test('用户白名单生效，群消息和机器人消息被忽略', async t => {
  const { bot, inputs } = await fixture(t, { QQ_ALLOWED_OPENIDS: 'alice' });
  await bot.handle(event('b1', 'bob'));
  await bot.handle({ ...event('group'), t: 'GROUP_AT_MESSAGE_CREATE' });
  const automatic = event('bot'); automatic.d.author.bot = true;
  await bot.handle(automatic); await bot.handle(event('a1'));
  assert.equal(inputs.length, 1);
});

test('模型故障给用户可读提示，失败内容不进入历史', async t => {
  const { bot, inputs, sent } = await fixture(t);
  bot.ai.reply = async () => { throw new DOMException('timeout', 'TimeoutError'); };
  await bot.handle(event('fail'));
  assert.ok(sent[0][2].includes('没能生成回复'));
  assert.deepEqual(await bot.history.get('alice'), []);
  bot.ai.reply = async messages => { inputs.push(messages); return '恢复成功'; };
  await bot.handle(event('okay'));
  assert.equal(inputs[0].length, 1);
});

test('长回复最多四条且不拆开 Unicode 字符', async t => {
  const text = '你好😀'.repeat(2500);
  const parts = splitReply(text);
  assert.equal(parts.length, 4);
  assert.ok(parts.every(part => Buffer.byteLength(part) <= 1800));
  assert.ok(parts.every(part => !part.includes('\uFFFD')));
  const { bot, sent } = await fixture(t);
  bot.ai.reply = async () => text;
  await bot.handle(event('long'));
  assert.deepEqual(sent.map(item => item[3]), [1, 2, 3, 4]);
});

test('可关闭记录落盘，历史按完整轮次控制长度', async t => {
  const { bot, settings } = await fixture(t, { SAVE_HISTORY: '0', HISTORY_TURNS: '2' });
  for (let i = 0; i < 5; i++) await bot.handle(event('message-' + i));
  assert.equal((await bot.history.get('alice')).length, 4);
  assert.deepEqual(await new History(settings).get('alice'), []);
  await assert.rejects(readdir(join(settings.root, 'data')), { code: 'ENOENT' });
});

test('模拟 HTTP：QQ 取凭证 → 模型多轮请求 → QQ 被动回复', async t => {
  const settings = await config(t, { STREAM_REPLIES: '0' });
  const requests = [];
  const server = createServer(async (req, res) => {
    const buffers = []; for await (const chunk of req) buffers.push(chunk);
    const body = buffers.length ? JSON.parse(Buffer.concat(buffers)) : undefined;
    requests.push({ path: req.url, authorization: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/app/getAppAccessToken') res.end(JSON.stringify({ access_token: 'mock-token', expires_in: '7200' }));
    else if (req.url === '/v1/responses') res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: '模拟模型回复' }] }] }));
    else if (req.url === '/v2/users/alice/messages') res.end(JSON.stringify({ id: 'outgoing' }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  settings.qqBase = base; settings.aiBase = base + '/v1';
  const bot = new ChatBot({ config: settings, ai: new AiClient(settings), qq: new QqApi(settings), history: new History(settings), log: () => {} });
  await bot.handle(event('first'));
  await bot.handle(event('second', 'alice', '接着说'));
  const aiRequests = requests.filter(item => item.path === '/v1/responses');
  const replies = requests.filter(item => item.path === '/v2/users/alice/messages');
  assert.equal(aiRequests.length, 2);
  assert.equal(aiRequests[1].body.input.length, 3);
  assert.equal(aiRequests[0].body.store, false);
  assert.equal(aiRequests[0].authorization, 'Bearer dummy-model-secret');
  assert.equal(replies[0].authorization, 'QQBot mock-token');
  assert.deepEqual(replies[0].body, { msg_type: 0, content: '模拟模型回复', msg_id: 'first', msg_seq: 1 });
  assert.equal(requests.filter(item => item.path === '/app/getAppAccessToken').length, 1);
});

test('兼容 Chat Completions 响应，不把内部推理当作回复', async t => {
  const settings = await config(t, { AI_API_STYLE: 'chat-completions' });
  let request;
  const ai = new AiClient(settings, async (url, options) => {
    request = { url, body: JSON.parse(options.body) };
    return Response.json({ choices: [{ message: { content: '正常回答', reasoning_content: '内部推理' } }] });
  });
  assert.equal(await ai.reply([{ role: 'user', content: '你好' }]), '正常回答');
  assert.ok(request.url.endsWith('/chat/completions'));
  assert.equal(request.body.messages[0].role, 'system');
});

test('QQ 凭证缓存到期及 401 时刷新，错误不泄露供应商原文', async t => {
  const settings = await config(t);
  let now = 0; let tokens = 0; let messages = 0;
  const api = new QqApi(settings, async url => {
    if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'token-' + ++tokens, expires_in: 120 });
    messages++;
    if (messages === 1) return Response.json({ code: 'expired', message: 'secret-should-not-appear' }, { status: 401 });
    return Response.json({ id: 'sent' });
  }, () => now);
  await Promise.all([api.accessToken(), api.accessToken()]);
  assert.equal(tokens, 1);
  await api.sendText('alice', 'message', '你好');
  assert.equal(tokens, 2); assert.equal(messages, 2);
  now = 76000; await api.accessToken(); assert.equal(tokens, 3);
  const ai = new AiClient(settings, async () => Response.json({ error: { code: 'invalid_key', message: 'secret-should-not-appear' } }, { status: 401 }));
  await assert.rejects(ai.reply([]), error => error.message.includes('401') && !error.message.includes('secret-should-not-appear'));
});

function socketFixture() {
  const instances = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; instances.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    receive(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code }); }
  }
  return { FakeSocket, instances };
}

async function nextSocket(instances, index) {
  for (let i = 0; i < 20; i++) { if (instances[index]) return instances[index]; await new Promise(resolve => setImmediate(resolve)); }
  throw new Error('模拟 WebSocket 未创建。');
}

test('WebSocket 鉴权、心跳、恢复连接与消息转发', async () => {
  const { FakeSocket, instances } = socketFixture();
  const received = [];
  const gateway = new QqGateway({
    api: { gateway: async () => 'wss://example.test/ws', accessToken: async () => 'token' },
    bot: { handle: async payload => received.push(payload) }, log: () => {}, WebSocketImpl: FakeSocket,
  });
  const first = gateway.connect(); const socket = await nextSocket(instances, 0);
  socket.receive({ op: 10, d: { heartbeat_interval: 45000 } });
  assert.equal(socket.sent[0].op, 2); assert.equal(socket.sent[0].d.intents, 1 << 25);
  socket.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session-1' } });
  gateway.heartbeat(); assert.deepEqual(socket.sent.at(-1), { op: 1, d: 1 });
  socket.receive({ op: 11 });
  socket.receive({ ...event('incoming'), s: 2 });
  assert.equal(received.length, 1);
  socket.close(4009); await first;
  const second = gateway.connect(); const resumed = await nextSocket(instances, 1);
  resumed.receive({ op: 10, d: { heartbeat_interval: 45000 } });
  assert.deepEqual(resumed.sent[0], { op: 6, d: { token: 'QQBot token', session_id: 'session-1', seq: 2 } });
  resumed.receive({ op: 0, t: 'RESUMED', s: 3 });
  gateway.stop(); await second;
});

test('WebSocket 缺失心跳确认时断开，权限错误终止', async () => {
  const { FakeSocket, instances } = socketFixture();
  const gateway = new QqGateway({ api: { gateway: async () => 'wss://example.test', accessToken: async () => 'token' }, bot: { handle() {} }, log() {}, WebSocketImpl: FakeSocket });
  const first = gateway.connect(); const socket = await nextSocket(instances, 0);
  socket.receive({ op: 10, d: { heartbeat_interval: 45000 } });
  gateway.heartbeat(); gateway.heartbeat(); await first;
  assert.equal(socket.readyState, 3);
  const second = gateway.connect(); const rejected = await nextSocket(instances, 1);
  rejected.close(4014); assert.equal((await second).fatal, true);
  gateway.stop();
});
