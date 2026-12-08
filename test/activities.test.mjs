import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config.mjs';
import { ChatBot } from '../bot.mjs';
import { History } from '../history.mjs';
import { PersonalHub } from '../personal-hub.mjs';
import { ReadingRoom, validateReading } from '../reading-room.mjs';
import { newWorld, patchWorld } from '../game-world.mjs';
import { WebChat } from '../web-chat.mjs';
import { CodexClient } from '../codex-client.mjs';
import { startMonitor } from '../monitor.mjs';
import { AutoBackup } from '../auto-backup.mjs';
import { BrowserReader } from '../browser-reader.mjs';
import { chromium } from 'playwright-core';
import { Toolkit } from '../toolkit.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = resolve(import.meta.dirname, '../../../work/activities-tests');
async function setup(t, extra = {}) { await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'case-')); t.after(async () => { assert.ok(relative(base, root) && !relative(base, root).startsWith('..')); await rm(root, { recursive: true, force: true }); }); return loadConfig(root, { QQ_APP_ID: '123', QQ_APP_SECRET: 'dummy', AI_API_KEY: 'dummy', AI_MODEL: 'test', CHAT_MERGE_MS: '0', ...extra }); }
const event = (text, user = 'alice') => ({ t: 'C2C_MESSAGE_CREATE', d: { id: randomUUID(), content: text, author: { user_openid: user } } });
function fixture(config) { const sent = [], calls = [], ai = { reply: async (messages, options) => { calls.push({ messages: structuredClone(messages), options }); return '我们接着聊。'; } }, qq = { sendText: async (...args) => { sent.push(args); return { id: randomUUID() }; } }; const bot = new ChatBot({ config, ai, qq, history: new History(config), log: () => {} }); return { bot, ai, qq, sent, calls }; }
async function server(t, bot) { const monitor = await startMonitor({ config: bot.config, bot, ai: bot.ai, gateway: {}, log: () => {} }); t.after(() => monitor.close()); return monitor; }
async function pair(bot, url, user = 'alice') { const token = new URL(bot.webchat.link(user)).hash.slice(1), response = await fetch(url + 'api/chat/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }); assert.equal(response.status, 200); return { token, cookie: response.headers.get('set-cookie').split(';')[0] }; }
const post = (url, cookie, body, path = 'message', headers = {}) => fetch(url + 'api/chat/' + path, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function webMessage(url, cookie, text, id = randomUUID()) { const response = await post(url, cookie, { text, id }); assert.equal(response.status, 200, await (response.status === 200 ? Promise.resolve('') : response.text())); const raw = await response.text(), events = raw.split('\n\n').filter(x => x.startsWith('data: ')).map(x => JSON.parse(x.slice(6))); assert.equal(events.at(-1).done, true); return events.at(-1); }
const change = { expectedRevision: 0, location: '雾港', locations: [{ name: '雾港', description: '灯塔下的小港口。', exits: ['灯塔'] }], inventory: [{ name: '铜钥匙', quantity: 1, description: '守门人给的。' }], characters: [{ name: '守门人', relation: '信任', detail: '把钥匙交给了你。' }], quests: [{ title: '点亮灯塔', status: 'active', note: '先找到灯油。' }], flags: [{ key: '帮助守门人', value: '是' }], recap: '你帮助守门人，得到一把铜钥匙。' };

test('共读按真实原文分段、逐段标记、批注定位；未读内容不会进入模型', async t => {
  const c = await setup(t), { bot, calls } = fixture(c), source = '已读句子。'.repeat(220) + '未读秘密：最后钥匙在井里。'.repeat(90);
  await bot.handle(event('一起读：小港口\n' + source)); const s = await bot.reading.state('alice'), book = s.books[0]; assert.ok(book.sections.length > 2); assert.equal(book.readTo, -1); assert.equal(calls.length, 0); assert.equal(await bot.reading.context('alice'), '');
  await bot.handle(event('继续共读')); assert.equal(book.readTo, 0); await bot.handle(event('批注：这一段像是在铺垫。')); assert.equal(book.notes[0].section, 0); assert.ok(book.sections[0].text.startsWith(book.notes[0].quote));
  await bot.handle(event('这段的节奏怎样？')); assert.match(calls.at(-1).options.systemContext, /小港口/); assert.doesNotMatch(calls.at(-1).options.systemContext, /未读秘密/); await assert.rejects(bot.reading.section('alice', 2), /已.*读/);
  await bot.handle(event('读下一段')); assert.equal(book.readTo, 1); await bot.handle(event('读上一段')); assert.equal(book.cursor, 0); await bot.handle(event('暂停共读')); assert.equal(await bot.reading.context('alice'), ''); await bot.handle(event('继续共读')); assert.equal(book.cursor, 0); assert.equal((await new ReadingRoom({ hub: new PersonalHub(c) }).state('alice')).books[0].notes.length, 1); assert.equal((await bot.reading.state('bob')).books.length, 0);
});

test('网页和文档共读保留来源，空正文、无效内容和超限拒绝', async t => {
  const c = await setup(t), { bot } = fixture(c), page = '真实文章正文。'.repeat(30);
  bot.reading.web = { read: async (url, options) => { assert.equal(options.browser, false); return { title: '文章', url, text: page }; } };
  await bot.handle(event('一起读：https://example.com/article')); assert.equal((await bot.reading.state('alice')).books[0].url, 'https://example.com/article');
  const personal = await bot.hub.get('alice'); personal.documents.push({ name: 'notes.pdf', topic: '日常', sections: [{ location: '第 8 页', text: '这一页的原文。' }] }); await bot.handle(event('共读这份文档')); await bot.handle(event('继续共读')); assert.match(await bot.reading.context('alice'), /第 8 页/);
  await assert.rejects(bot.reading.add('alice', { title: '空', text: '' }), /正文/); await assert.rejects(bot.reading.add('alice', { title: '超长', text: '字'.repeat(60001) }), /60000/); await assert.rejects(bot.reading.import('alice', { url: [] }), /格式/);
  bot.reading.web.read = async () => ({ text: '' }); await assert.rejects(bot.reading.import('alice', { url: 'https://example.com/login' }), /正文/);
});

test('共读内容不自动记成现实近况，共读与游戏切换、清空删除批注和存档', async t => {
  const c = await setup(t), { bot } = fixture(c);
  await bot.handle(event('一起读：小说\n人物在这里出场。')); await bot.handle(event('继续共读')); await bot.handle(event('我最近在寻找魔法石')); const s = await bot.hub.get('alice'); assert.equal(s.events.length, 0); assert.equal((await bot.companion.get('alice')).notes.length, 0); assert.equal(await bot.life.review('alice'), null);
  await assert.rejects(bot.personalTools('alice','我最近在寻找魔法石').event({title:'寻找魔法石',progress:'进行中'}),/共读讨论/);
  await bot.handle(event('文字冒险')); assert.equal(s.reading.paused, true); await bot.handle(event('打开共读 1')); assert.equal(s.game.active, false); await bot.handle(event('删除共读 1')); assert.equal(s.reading.activeId, null);
  await bot.handle(event('文字冒险')); await bot.handle(event('游戏存档：开场')); await bot.handle(event('清空所有记忆')); assert.equal(s.gameSaves.length, 0); assert.equal(s.reading.books.length, 0);
});

test('共读文档不携带未读附件全文或其他材料的讨论历史',async t=>{
  const c=await setup(t),{bot,calls}=fixture(c),s=await bot.hub.get('alice');
  await bot.handle(event('日常里提到未读线索：结局在北方'));s.documents.push({name:'story.pdf',topic:s.topic,sections:[{location:'第 1 页',text:'第一段只有一只猫。'},{location:'第 2 页',text:'未读页秘密：宝箱藏在后院。'}]});
  bot.media={};await bot.handle(event('共读这份文档'));await bot.handle(event('继续共读'));await bot.handle(event('这份文档第一段的主角是谁？'));assert.doesNotMatch(calls.at(-1).options.systemContext,/未读页秘密/);assert.ok(!calls.at(-1).messages.some(x=>x.content.includes('未读线索')));assert.equal(s.reading.books[0].turns.length,1);
  await bot.handle(event('一起读：第二份\n这份讲的是小狗。'));await bot.handle(event('继续共读'));await bot.handle(event('主角是什么？'));assert.ok(!calls.at(-1).messages.some(x=>x.content.includes('第一段的主角')));
});

test('游戏更新地图、背包、关系和任务，失败更新原子拒绝，物品可移除', async t => {
  const c = await setup(t), { bot, ai } = fixture(c); await bot.handle(event('文字冒险'));
  ai.reply = async (_messages, options) => { assert.match(options.systemContext, /虚构/); const result = await options.personal.world(change); assert.equal(result.staged, true); assert.equal((await bot.hub.get('alice')).game.world.location, '起点'); return '你拿着铜钥匙走进雾港。'; };
  await bot.handle(event('我帮助守门人，问能不能借钥匙')); const world = (await bot.hub.get('alice')).game.world; assert.equal(world.location, '雾港'); assert.equal(world.inventory[0].name, '铜钥匙'); assert.equal(world.characters[0].relation, '信任'); assert.equal(world.quests[0].status, 'active'); assert.equal(world.turn, 1); assert.equal(world.decisions.length, 1);
  assert.throws(() => patchWorld(world, { ...change, expectedRevision: 0 }), /版本/); assert.throws(() => patchWorld(world, { expectedRevision: 1, location: '没有的地方' }), /格式/); assert.equal(world.location, '雾港');
  const next = patchWorld(world, { expectedRevision: 1, inventory: [{ name: '铜钥匙', quantity: 0, description: '' }], quests: [{ title: '点亮灯塔', status: 'done', note: '灯已亮起。' }] }); assert.equal(next.inventory.length, 0); assert.equal(next.quests[0].status, 'done'); assert.equal(world.inventory.length, 1);
});

test('游戏进度独立于日常上下文，暂停及多存档跨重启恢复', async t => {
  const c = await setup(t), { bot, ai, calls, sent } = fixture(c); await bot.handle(event('今天现实里去买菜')); await bot.handle(event('文字冒险'));
  ai.reply = async (messages, options) => { calls.push({ messages, options }); assert.ok(!messages.some(x => x.content.includes('现实里去买菜'))); await options.personal.world(change); return '雾港的故事开始。'; };
  await bot.handle(event('我最近在寻找灯油，服务器终于弄好了')); const s = await bot.hub.get('alice'); assert.equal(s.events.length, 0); assert.equal((await bot.life.state('alice')).moments.length, 0);
  await bot.handle(event('游戏存档：第一夜')); await bot.handle(event('查看背包')); assert.match(sent.at(-1)[2], /铜钥匙/); await bot.handle(event('文字冒险')); assert.equal(s.game.world.location, '起点'); await bot.handle(event('读取存档 1')); assert.equal(s.game.world.location, '雾港'); await bot.handle(event('暂停游戏'));
  const restored = new PersonalHub(c), rs = await restored.get('alice'); assert.equal(rs.game.active, false); assert.equal(rs.gameSaves[0].game.world.location, '雾港'); assert.equal((await bot.history.get('alice')).length, 2); assert.equal((await bot.hub.search('bob', '雾港')).length, 0);
});

test('模型失败、用户停止和发送失败不会提前写入游戏世界；续发只提交一次', async t => {
  const c = await setup(t), { bot, ai, qq } = fixture(c); await bot.handle(event('文字冒险'));
  ai.reply = async (_m, options) => { await options.personal.world(change); throw Error('failed'); }; await bot.handle(event('试着开门')); let s = await bot.hub.get('alice'); assert.equal(s.game.world.location, '起点');
  let entered; const ready = new Promise(r => { entered = r; }); ai.reply = async (_m, options) => { await options.personal.world(change); entered(); await new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }); }); };
  const task = bot.handle(event('再开门')); await ready; await Promise.all([task, bot.handle(event('停止'))]); assert.equal(s.game.world.location, '起点');
  ai.reply = async (_m, options) => { await options.personal.world(change); return '进雾港'; }; const original = qq.sendText; qq.sendText = async () => { throw Error('send failed'); }; await assert.rejects(bot.handle(event('第三次开门')), /send failed/); assert.equal(s.game.world.location, '起点'); assert.equal(s.pending.gameDraft.location, '雾港'); qq.sendText = original; await bot.handle(event('确认重发')); assert.equal(s.game.world.location, '雾港'); assert.equal(s.game.world.turn, 1); assert.equal(s.pending, null);
});

test('共读和世界 MCP 工具实际可调用，非游戏回合不挂载世界写入工具', async t => {
  const c = await setup(t), { bot } = fixture(c); await bot.reading.add('alice', { title: '原文', text: '确实读过的第一段。' }); await bot.reading.page('alice');
  const toolkit = new Toolkit(c); t.after(() => toolkit.close()); const session = await toolkit.begin({ personal: bot.personalTools('alice', '解释一下') }); const client = new Client({ name: 'activities-test', version: '1' }); t.after(async () => { await client.close(); session.close(); }); await client.connect(new StreamableHTTPClientTransport(new URL(session.url))); const names = (await client.listTools()).tools.map(x => x.name); assert.ok(names.includes('read_reading_section')); assert.ok(!names.includes('update_game_world')); const result = await client.callTool({ name: 'read_reading_section', arguments: { number: 1 } }); assert.match(result.content[0].text, /确实读过/);
  const draft = { value: newWorld() }, gameSession = await toolkit.begin({ personal: bot.personalTools('alice', '', { gameDraft: { get: () => draft.value, set: x => { draft.value = x; } } }) }); const gameClient = new Client({ name: 'game-test', version: '1' }); t.after(async () => { await gameClient.close(); gameSession.close(); }); await gameClient.connect(new StreamableHTTPClientTransport(new URL(gameSession.url))); const changed = await gameClient.callTool({ name: 'update_game_world', arguments: change }); assert.ok(!changed.isError, JSON.stringify(changed)); assert.equal(draft.value.location, '雾港');
});

test('Codex 仅在游戏回合放行当前虚构世界写入，保持原有审批策略',async t=>{
  const c=await setup(t),client=new CodexClient(c),normal=client.invocation({url:'http://127.0.0.1:1/a'},{personal:{}}).args.join(' '),game=client.invocation({url:'http://127.0.0.1:1/a'},{personal:{world:()=>{}}}).args.join(' ');
  assert.ok(!normal.includes('tools.update_game_world.approval_mode'));assert.ok(game.includes('tools.update_game_world.approval_mode="approve"'));assert.ok(game.includes('approval_policy="never"'));assert.ok(game.includes('default_tools_approval_mode="auto"'));
});

test('备份完整恢复书架、批注和多存档，篡改未读范围或游戏状态先于覆盖拒绝', async t => {
  const c = await setup(t), { bot } = fixture(c); await bot.handle(event('一起读：文章\n这里是真实原文。')); await bot.handle(event('继续共读')); await bot.handle(event('批注：保留这句')); await bot.handle(event('文字冒险')); await bot.handle(event('游戏存档：起步')); const backups = new AutoBackup({ bot }); const snapshot = await backups.create('alice'); const backup = await backups.read('alice', snapshot.id); await bot.hub.importUser('bob', backup, bot.companion, bot.history); const b = await bot.hub.get('bob'); assert.equal(b.reading.books[0].notes[0].text, '保留这句'); assert.equal(b.gameSaves[0].name, '起步');
  const bad = structuredClone(backup); bad.personal.reading.books[0].readTo = 80; await assert.rejects(bot.hub.importUser('bob', bad, bot.companion, bot.history), /共读/); assert.equal(b.reading.books[0].readTo, 0);
  const broken = structuredClone(backup); broken.personal.game.world.location = '不存在'; await assert.rejects(bot.hub.importUser('bob', broken, bot.companion, bot.history), /世界/); const invalid = structuredClone(backup.personal.reading); invalid.books[0].notes[0].quote = '伪造出处'; assert.throws(() => validateReading(invalid), /格式/);
});

test('网页一次性配对、Cookie 会话与用户隔离，跨站和过期配对拒绝', async t => {
  const c = await setup(t), { bot } = fixture(c), monitor = await server(t, bot), url = monitor.url;
  assert.equal((await fetch(url + 'api/chat/state')).status, 401); assert.equal((await fetch(url + 'chat')).status, 200); const a = await pair(bot, url), b = await pair(bot, url, 'bob');
  const repeat = await post(url, '', { token: a.token }, 'pair'); assert.equal(repeat.status, 401); assert.equal((await post(url, a.cookie, { text: '嗨', id: randomUUID() }, 'message', { Origin: 'https://evil.example' })).status, 403);
  await webMessage(url, a.cookie, '我叫小雨'); const as = await fetch(url + 'api/chat/state', { headers: { Cookie: a.cookie } }).then(x => x.json()), bs = await fetch(url + 'api/chat/state', { headers: { Cookie: b.cookie } }).then(x => x.json()); assert.ok(as.messages.some(x => x.content === '我叫小雨')); assert.equal(bs.messages.length, 0);
  const file = await readFile(bot.webchat.path, 'utf8'); assert.ok(!file.includes(a.cookie.split('=')[1])); assert.ok(!file.includes(c.aiKey)); const other = await new WebChat({ bot, baseUrl: url }).initialize(); assert.equal(other.sessions.size, 2); await bot.webchat.revoke('alice'); assert.equal((await fetch(url + 'api/chat/state', { headers: { Cookie: a.cookie } })).status, 401); assert.equal((await fetch(url + 'api/chat/state', { headers: { Cookie: b.cookie } })).status, 200);
});

test('网页流式与 QQ 共用顺序和资料，各自接收回复，同一编号重试只调用一次', async t => {
  const c = await setup(t), { bot, ai, sent, calls } = fixture(c), monitor = await server(t, bot), { cookie } = await pair(bot, monitor.url);
  ai.reply = async (messages, options) => { calls.push({ messages, options }); options.onText?.('正在接着说'); await new Promise(r => setTimeout(r, 15)); return '完整回答：' + messages.at(-1).content; };
  const id = randomUUID(), first = await webMessage(monitor.url, cookie, '网页第一句话', id); assert.equal(first.messages.length, 1); assert.equal(first.messages[0].content, '完整回答：网页第一句话'); assert.equal(sent.length, 0); const retry = await webMessage(monitor.url, cookie, '网页第一句话', id); assert.equal(calls.length, 1); assert.deepEqual(retry.messages, first.messages);
  await bot.handle(event('QQ 接着问')); assert.equal(sent.length, 1); assert.ok(calls.at(-1).messages.some(x => x.content === '网页第一句话')); await webMessage(monitor.url, cookie, '网页再接着'); assert.equal(sent.length, 1); assert.ok(calls.at(-1).messages.some(x => x.content === 'QQ 接着问')); assert.equal((await post(monitor.url, cookie, { text: '不同正文', id })).status, 400);
});

test('开启连发合并时网页和 QQ 消息仍逐条回复到各自通道',async t=>{
  const c=await setup(t,{CHAT_MERGE_MS:'450'}),{bot,sent,calls}=fixture(c),monitor=await server(t,bot),{cookie}=await pair(bot,monitor.url);
  const fromQq=bot.handle(event('QQ 等待合并的消息')),a=webMessage(monitor.url,cookie,'网页单独的一条'),b=webMessage(monitor.url,cookie,'网页紧接着一条');const results=await Promise.all([fromQq,a,b]);assert.equal(sent.length,1);assert.equal(calls.length,3);assert.equal(results[1].messages.length,1);assert.equal(results[2].messages.length,1);assert.equal(calls[1].messages.at(-1).content,'网页单独的一条');assert.equal(calls[2].messages.at(-1).content,'网页紧接着一条');
});

test('网页断线后重连同一条结果，停止取消生成，服务重建保持设备登录', async t => {
  const c = await setup(t), { bot, ai } = fixture(c), monitor = await server(t, bot), { cookie } = await pair(bot, monitor.url); let entered, finish; const ready = new Promise(r => { entered = r; }), hold = new Promise(r => { finish = r; }); let count = 0;
  ai.reply = async () => { count++; entered(); await hold; return '断线后仍然保留的结果'; }; const id = randomUUID(), response = await post(monitor.url, cookie, { text: '慢慢想', id }); await ready; await response.body.cancel(); finish(); const result = await webMessage(monitor.url, cookie, '慢慢想', id); assert.equal(count, 1); assert.equal(result.messages[0].content, '断线后仍然保留的结果');
  let started; const next = new Promise(r => { started = r; }); ai.reply = async (_m, options) => { started(); await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })); }; const pending = webMessage(monitor.url, cookie, '说一个长故事'); await next; await webMessage(monitor.url, cookie, '停止'); await pending; assert.equal((await bot.hub.get('alice')).pending, null);
  const restored = await new WebChat({ bot, baseUrl: monitor.url }).initialize(); assert.equal(restored.session({ headers: { cookie } }).user, 'alice');
});

test('网页聊天可导入共读、调用设置、显示游戏且不接受管理 token 冒充', async t => {
  const c = await setup(t), { bot, sent } = fixture(c), monitor = await server(t, bot), { cookie } = await pair(bot, monitor.url);
  const imported = await post(monitor.url, cookie, { title: '网页文章', text: '网页导入的真实内容。' }, 'reading'); assert.equal(imported.status, 200); await webMessage(monitor.url, cookie, '继续共读'); await webMessage(monitor.url, cookie, '批注：网页上的批注'); const personal = await bot.hub.get('alice'); assert.equal(personal.reading.books[0].notes[0].text, '网页上的批注'); await webMessage(monitor.url, cookie, '文字冒险'); const current = await fetch(monitor.url + 'api/chat/state', { headers: { Cookie: cookie } }).then(x => x.json()); assert.equal(current.game.location, '起点'); assert.equal(sent.length, 0);
  const token = new URL(bot.management.link('alice')).hash.slice(1); assert.equal((await fetch(monitor.url + 'api/chat/state', { headers: { Authorization: 'Bearer ' + token } })).status, 401); assert.equal((await fetch(monitor.url + 'api/chat/media/none/none', { headers: { Cookie: cookie } })).status, 404); assert.equal((await post(monitor.url, cookie, {}, 'logout')).status, 200); assert.equal((await fetch(monitor.url + 'api/chat/state', { headers: { Cookie: cookie } })).status, 401);
});

test('真实手机浏览器配对、聊天、共读批注、游戏存档；无横向溢出或脚本错误', async t => {
  const c = await setup(t), { bot } = fixture(c), monitor = await server(t, bot), browser = await chromium.launch({ executablePath: await new BrowserReader(c).executable(), headless: true, args: process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [] }); t.after(() => browser.close()); const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(bot.webchat.link('alice')); await page.waitForFunction(() => document.getElementById('login').hidden); await page.waitForFunction(async()=>Boolean(await navigator.serviceWorker.getRegistration('/chat'))); assert.equal(new URL(page.url()).hash, ''); await page.locator('#messageInput').fill('网页里你好'); await page.locator('#send').click(); await page.waitForFunction(() => document.getElementById('messages').textContent.includes('我们接着聊。'));
  await page.locator('[data-view=reading]').click(); await page.locator('summary').filter({ hasText: '加入一份材料' }).click(); await page.locator('#bookTitle').fill('浏览器测试原文'); await page.locator('#bookText').fill('小港口的灯亮着，这是一段真实的测试原文。'); await page.locator('#readingForm button').click(); await page.waitForFunction(() => document.getElementById('books').textContent.includes('浏览器测试原文')); await page.locator('#currentBook button').filter({ hasText: '开始读' }).click(); await page.waitForFunction(() => document.getElementById('noteText')); await page.locator('#noteText').fill('我喜欢这个开头'); await page.locator('#currentBook button').filter({ hasText: '保存批注' }).click(); await page.waitForFunction(() => document.getElementById('currentBook').textContent.includes('我喜欢这个开头'));
  await page.locator('[data-view=game]').click(); await page.locator('#newAdventure').click(); await page.waitForFunction(() => !document.getElementById('send').disabled); await page.locator('[data-view=game]').click(); await page.locator('#saveName').fill('手机上的第一幕'); await page.locator('#saveForm button').click(); await page.waitForFunction(() => document.getElementById('saves').textContent.includes('手机上的第一幕')); const layout = await page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth })); assert.ok(layout.width <= layout.viewport, JSON.stringify(layout)); assert.deepEqual(errors, []);
  await page.reload(); await page.waitForFunction(() => document.getElementById('login').hidden); assert.match(await page.locator('#saves').textContent(), /手机上的第一幕/); await page.screenshot({ path: join(base, 'mobile-preview.png'), fullPage: true });
});
