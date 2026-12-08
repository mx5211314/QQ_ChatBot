import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJson, userKey } from './personal-hub.mjs';
import { worldSummary } from './game-world.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const DAY = 86400000, cookieName = 'qqbot_chat';
const assets = new Map([['/chat', ['chat.html', 'text/html; charset=utf-8']], ['/chat.webmanifest', ['chat.webmanifest', 'application/manifest+json']], ['/chat-icon.svg', ['chat-icon.svg', 'image/svg+xml']], ['/chat-sw.js', ['chat-sw.js', 'text/javascript; charset=utf-8']]]);
assets.set('/desk',['desk.html','text/html; charset=utf-8']);
export class WebChat {
  constructor({ bot, baseUrl, now = Date.now }) { this.bot = bot; this.baseUrl = (bot.config.managementPublicUrl || baseUrl).replace(/\/?$/u, '/'); this.origins = new Set([new URL(baseUrl).origin, new URL(this.baseUrl).origin]); this.now = now; this.pairs = new Map(); this.sessions = new Map(); this.requests = new Map(); this.writes = Promise.resolve(); this.path = join(bot.config.root, 'data', 'webchat', 'sessions.json'); }
  async initialize() {
    if (this.bot.config.saveHistory) try {
      const data = JSON.parse(await readFile(this.path, 'utf8'));
      if (!Array.isArray(data) || data.length > 80 || data.some(x => !x || !/^[a-f0-9]{64}$/u.test(x.hash) || typeof x.user !== 'string' || !Number.isFinite(x.until) || !Number.isFinite(x.at))) throw new Error('invalid');
      for (const item of data) if (item.until > this.now()) this.sessions.set(item.hash, item);
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('网页配对状态读取失败，请检查 data/webchat。'); }
    return this;
  }
  async persist() {
    if (!this.bot.config.saveHistory) return;
    const snapshot = [...this.sessions.values()].filter(x => x.until > this.now());
    const write = this.writes.catch(() => {}).then(async () => { await mkdir(join(this.bot.config.root, 'data', 'webchat'), { recursive: true }); await atomicJson(this.path, snapshot); }); this.writes = write; await write;
  }
  sweep() {
    for (const [key, value] of this.pairs) if (value.until <= this.now()) this.pairs.delete(key);
    for (const [key, value] of this.sessions) if (value.until <= this.now()) this.sessions.delete(key);
    for (const [key, value] of this.requests) if (value.done && value.at + 10 * 60000 < this.now()) this.requests.delete(key);
    while(this.requests.size>40){const item=[...this.requests.entries()].find(([,x])=>x.done);if(!item)break;this.requests.delete(item[0]);}
  }
  link(user) {
    this.sweep(); for (const [key, item] of this.pairs) if (item.user === user) this.pairs.delete(key);
    if (this.pairs.size >= 100) throw new Error('待配对链接较多，请稍后再试。');
    const token = randomBytes(32).toString('hex'); this.pairs.set(digest(token), { user, until: this.now() + 10 * 60000 }); return this.baseUrl + 'chat#' + token;
  }
  cookie(req, res, token, clear = false) { res.setHeader('Set-Cookie', cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/api/chat/; Max-Age=' + (clear ? 0 : 7 * 86400) + (req.socket.encrypted || this.baseUrl.startsWith('https:') ? '; Secure' : '')); }
  session(req) { const token = String(req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(cookieName + '='))?.slice(cookieName.length + 1) || ''; const session = /^[a-f0-9]{64}$/u.test(token) && this.sessions.get(digest(token)); return session && session.until > this.now() ? session : null; }
  async revoke(user) { for (const [key, item] of this.sessions) if (item.user === user) this.sessions.delete(key); for (const [key, item] of this.pairs) if (item.user === user) this.pairs.delete(key); await this.persist(); }
  async devices(user) { this.sweep(); const rows = [...this.sessions.values()].filter(x => x.user === user); return rows.length ? '已配对网页设备 ' + rows.length + ' 个；最早到期：' + new Date(Math.min(...rows.map(x => x.until))).toISOString() + '\n说“断开网页”退出全部设备。' : '还没有配对的网页设备。说“网页聊天”领取链接。'; }
  async body(req, limit = 400000) { let size = 0; const chunks = []; for await (const part of req) { size += part.length; if (size > limit) throw new Error('提交内容过大。'); chunks.push(part); } return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  json(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); }
  async snapshot(user) {
    const bot = this.bot, s = await bot.hub.get(user), readingState=await bot.reading.state(user),book=readingState.books.find(x=>x.id===readingState.activeId),recent = s.game?.active && ['story', 'adventure'].includes(s.game.type) ? (s.game.turns || []).flatMap(x => [{ role: 'user', content: x.user }, { role: 'assistant', content: x.assistant }]) : !readingState.paused&&book?.readTo>=0?(book.turns||[]).flatMap(x=>[{role:'user',content:x.user},{role:'assistant',content:x.assistant}]):await bot.history.get(user, s.topic);
    const reading = await bot.reading.summary(user), game = worldSummary(s.game), requests = [...this.requests.values()].filter(x => x.user === user).slice(-4);
    return { topic: s.topic, topics: s.topics, messages: recent.slice(-30), reading, game, avatar:(await bot.desk.state(user)).avatar,saves: (s.gameSaves || []).map((x, i) => ({ index: i + 1, name: x.name, at: x.at })), requests: requests.map(x => ({ id: x.id, input: x.input, messages: x.messages, done: x.done, error: x.error })) };
  }
  async handle(req, res, path) {
    if (req.method === 'GET' && assets.has(path)) { const [file, type] = assets.get(path); res.setHeader('Content-Type', type); if (path === '/chat-sw.js') res.setHeader('Service-Worker-Allowed', '/chat'); res.end(await readFile(new URL('./' + file, import.meta.url))); return true; }
    if (!path.startsWith('/api/chat/')) return false;
    this.sweep();
    if (req.headers.origin && !this.origins.has(req.headers.origin) || req.headers['sec-fetch-site'] === 'cross-site') { this.json(res, 403, { error: '请从已配对的网页入口操作。' }); return true; }
    try {
      if (path === '/api/chat/pair' && req.method === 'POST') {
        const input = await this.body(req, 2000), hash = digest(typeof input.token === 'string' ? input.token : ''), pair = this.pairs.get(hash);
        if (!pair || pair.until <= this.now()) { this.json(res, 401, { error: '配对链接已使用或过期，请回 QQ 重新发送“网页聊天”。' }); return true; }
        const user = pair.user, token = randomBytes(32).toString('hex'); this.pairs.delete(hash);
        const same = [...this.sessions.values()].filter(x => x.user === user).sort((a, b) => a.at - b.at); while (same.length >= 5) this.sessions.delete(same.shift().hash);
        if (this.sessions.size >= 80) throw new Error('配对设备较多，请先退出旧设备。');
        const session = { hash: digest(token), user, at: this.now(), until: this.now() + 7 * DAY }; this.sessions.set(session.hash, session); await this.persist(); this.cookie(req, res, token); this.json(res, 200, { ok: true }); return true;
      }
      const session = this.session(req);
      if (!session) { this.json(res, 401, { error: '请先在 QQ 发送“网页聊天”，打开配对链接。' }); return true; }
      const user = session.user;
      if(this.bot.config.allowedUsers.size&&!this.bot.config.allowedUsers.has(user)){this.json(res,403,{error:'当前账号没有访问权限。'});return true;}
      if (path === '/api/chat/logout' && req.method === 'POST') { this.sessions.delete(session.hash); await this.persist(); this.cookie(req, res, '', true); this.json(res, 200, { ok: true }); return true; }
      if (path === '/api/chat/state' && req.method === 'GET') { this.json(res, 200, await this.bot.runExclusive(user, () => this.snapshot(user))); return true; }
      if(path==='/api/chat/desk'&&req.method==='GET'){this.json(res,200,await this.bot.runExclusive(user,async()=>({...await this.bot.desk.snapshot(user),drafts:(await this.bot.hub.get(user)).drafts,bookmarks:(await this.bot.hub.get(user)).bookmarks.map(x=>({id:x.id,title:x.title,tags:x.tags,url:x.url})),speech:this.bot.speech.status(),external:{semantic:Boolean(this.bot.config.semanticModel),encryptedBackup:Boolean(this.bot.config.backupEncryptionKey),remoteBackup:Boolean(this.bot.config.backupRemoteUrl)}})));return true;}
      if(path==='/api/chat/desk'&&req.method==='POST'){const input=await this.body(req,300000);const action=async()=>{if(input.action==='lesson')return this.bot.desk.addLesson(user,input);if(input.action==='avatar'){const d=await this.bot.desk.state(user);d.avatar={name:input.name,icon:input.icon,background:input.background,motion:input.motion};await this.bot.desk.save(user);return '形象设置已保存。';}if(input.action==='command'&&typeof input.text==='string'&&input.text.length<=8000&&!/发布|授权|清空|导出|加密备份/u.test(input.text)){const {personalCommand}=await import('./personal-commands.mjs');const answer=await personalCommand(this.bot,user,input.text,{channel:'web'});if(answer!==null)return answer;}throw Error('工作台输入无效。');};const result=await this.bot.runExclusive(user,()=>input.action==='command'&&/^撤销(?:刚才的操作)?$/u.test(input.text)?action():this.bot.desk.undoable(user,action));this.json(res,200,{result});return true;}
      if(/^\/api\/chat\/(?:album|studio)\/\d+$/u.test(path)&&req.method==='GET'){const [,kind,id]=path.match(/^\/api\/chat\/(album|studio)\/(\d+)$/u);const bytes=await this.bot.runExclusive(user,()=>kind==='album'?this.bot.desk.exportAlbum(user,id):this.bot.studio.bundle(user,id));res.setHeader('Content-Type',kind==='album'?'text/html; charset=utf-8':'application/gzip');res.setHeader('Content-Disposition','attachment; filename="'+(kind==='album'?'memory-album.html':'douyin-draft.tar.gz')+'"');res.end(bytes);return true;}
      if(path.startsWith('/api/chat/blob/')&&req.method==='GET'){const id=path.slice('/api/chat/blob/'.length),s=await this.bot.hub.get(user),allowed=[...s.drafts.flatMap(x=>x.images),...(s.desk?.albums||[]).flatMap(x=>x.entries.map(e=>e.blob))];if(!allowed.includes(id))throw Error('图片不存在。');res.setHeader('Content-Type',({'jpg':'image/jpeg','jpeg':'image/jpeg','png':'image/png','gif':'image/gif','webp':'image/webp'}[id.split('.').at(-1)]||'application/octet-stream'));res.end(await readFile(this.bot.hub.blobPath(user,id)));return true;}
      if(path==='/api/chat/encrypted-backup'&&req.method==='GET'){const result=await this.bot.runExclusive(user,()=>this.bot.encryptedBackups.create(user));res.setHeader('Content-Type','application/json');res.setHeader('Content-Disposition','attachment; filename="qq-encrypted-backup.json"');res.end(result.bytes);return true;}
      if(path==='/api/chat/douyin-h5'&&req.method==='POST'){const input=await this.body(req,1000),result=await this.bot.runExclusive(user,()=>this.bot.douyinH5.prepare(user,input.id));this.json(res,200,result);return true;}
      if(path==='/api/chat/douyin-events'&&req.method==='GET'){this.json(res,200,await this.bot.douyinEvents.status());return true;}
      if(path==='/api/chat/restore-encrypted'&&req.method==='POST'){const input=await this.body(req,54*1024*1024);if(typeof input.password!=='string'||typeof input.backup!=='object')throw Error('加密备份输入无效。');const {decryptBackup}=await import('./encrypted-backup.mjs');const backup=decryptBackup(Buffer.from(JSON.stringify(input.backup)),input.password);await this.bot.runExclusive(user,async()=>{if(this.bot.backups)await this.bot.backups.create(user,'before-restore');await this.bot.hub.importUser(user,backup,this.bot.companion,this.bot.history);});this.json(res,200,{result:'加密备份已解密、校验并恢复。'});return true;}
      if (path === '/api/chat/reading' && req.method === 'POST') { const input = await this.body(req); const result = await this.bot.runExclusive(user, () => this.bot.reading.import(user, input)); this.json(res, 200, { result }); return true; }
      if (path.startsWith('/api/chat/media/') && req.method === 'GET') {
        const parts = path.slice('/api/chat/media/'.length).split('/'), request = this.requests.get(userKey(user) + ':' + parts[0]), medium = request?.media.find(x => x.id === parts[1]);
        if (!medium) { this.json(res, 404, { error: '附件已过期，请重新请求。' }); return true; }
        res.setHeader('Content-Type', medium.type); res.setHeader('Content-Disposition', (medium.type.startsWith('image/') || medium.type.startsWith('audio/') ? 'inline' : 'attachment') + '; filename="attachment"'); res.end(medium.bytes); return true;
      }
      if (path === '/api/chat/message' && req.method === 'POST') {
        const input = await this.body(req, 36000);
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 8000 || typeof input.id !== 'string' || !/^[a-f0-9-]{16,64}$/u.test(input.id)) throw new Error('请输入 8000 字以内的消息。');
        const text = input.text.trim(), key = userKey(user) + ':' + input.id; let request = this.requests.get(key);
        if (request && request.input !== text) throw new Error('消息编号已用于另一条内容。');
        if (!request) {
          if (([...this.requests.values()].filter(x => x.user === user && !x.done).length >= 3||[...this.requests.values()].filter(x=>!x.done).length>=12) && !/^(?:停止|停一下|停止生成)$/u.test(text)) throw new Error('前面的消息还在处理，请稍等或停止生成。');
          request = { id: input.id, user, input: text, at: this.now(), messages: [], media: [], done: false, error: null, listeners: new Set() }; this.requests.set(key, request);
          while ([...this.requests.values()].filter(x => x.user === user && x.done).length > 6) { const oldest = [...this.requests.entries()].find(([, x]) => x.user === user && x.done); this.requests.delete(oldest[0]); }
          const current = request, emit = () => { const event = { id: current.id, messages: current.messages, done: current.done, error: current.error }; for (const listener of current.listeners) listener(event); };
          const transport = {
            canStream: () => true,
            sendText: async (_u, _id, content, sequence) => { current.messages.push({ id: 'text-' + sequence, role: 'assistant', content }); emit(); return { id: 'text-' + sequence }; },
            sendStream: async (_u, _id, content, options) => { const id = options.id || randomUUID(), existing = current.messages.find(x => x.id === id); if (existing) existing.content = content; else current.messages.push({ id, role: 'assistant', content }); emit(); return { id }; },
            sendMedia: async (_u, _id, medium) => {
              if (!Buffer.isBuffer(medium.bytes) || current.media.reduce((sum, x) => sum + x.bytes.length, 0) + medium.bytes.length > 12 * 1024 * 1024||[...this.requests.values()].reduce((sum,x)=>sum+x.media.reduce((n,m)=>n+m.bytes.length,0),0)+medium.bytes.length>24*1024*1024) throw new Error('网页附件超过暂存上限，请稍后重试。');
              const id = randomUUID(), type = medium.type === 1 ? (medium.bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':medium.bytes.subarray(0,3).toString()==='GIF'?'image/gif':'image/jpeg') : medium.type === 3 ? (/^OggS/.test(medium.bytes.subarray(0,4).toString())?'audio/ogg':'audio/mpeg') : 'application/octet-stream'; current.media.push({ id, bytes: medium.bytes, type }); current.messages.push({ id, role: 'assistant', content: medium.name || '附件', media: '/api/chat/media/' + current.id + '/' + id, mediaType: type }); emit(); return { id };
            },
          };
          current.task = Promise.resolve().then(() => this.bot.withTransport(transport, () => this.bot.handle({ t: 'C2C_MESSAGE_CREATE', d: { id: 'web-' + current.id, content: text, channel: 'web', author: { user_openid: user } } }))).catch(() => { current.error = '本次处理未完成，请检查状态或稍后再试。'; }).finally(() => { current.done = true; emit(); });
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' }); res.flushHeaders();
        const send = event => { if (!res.destroyed && !res.writableEnded) res.write('data: ' + JSON.stringify(event) + '\n\n'); if (event.done && !res.writableEnded) res.end(); };
        send({ id: request.id, messages: request.messages, done: request.done, error: request.error });
        if (!request.done) { request.listeners.add(send); const timer = setInterval(() => { if (!res.destroyed) res.write(': keepalive\n\n'); }, 12000); timer.unref(); res.once('close', () => { clearInterval(timer); request.listeners.delete(send); }); }
        return true;
      }
      this.json(res, 404, { error: '入口不存在。' });
    } catch (error) { this.json(res, 400, { error: /共读|材料|书架|游戏|段落|链接|消息|输入|正文|批注|文档|设备|前面/u.test(error.message) ? error.message.slice(0, 220) : '操作未完成，请检查输入后重试。' }); }
    return true;
  }
}
