import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { validateLife } from './life-state.mjs';
import { validateReading } from './reading-room.mjs';
import { validateGameData } from './game-world.mjs';
import {validateDesk,newDesk,dayAt} from './desk-state.mjs';
import {SemanticSearch} from './semantic-search.mjs';

export const userKey = user => createHash('sha256').update(String(user)).digest('hex');
export const tidy = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
export async function atomicJson(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try { await writeFile(temp, JSON.stringify(value), { mode: 0o600 }); await rename(temp, file); }
  finally { await rm(temp, { force: true }); }
}
function blank(user) {
  return { version: 1, user, topic: '日常', topics: ['日常'], archive: [], bookmarks: [], events: [], preferences: {},
    reminders: [], todos: [], drafts: [], images: [], documents: [], game: null, busyUntil: 0, voiceReplies: false,
    pending: null, lastInput: '', lastSticker: null, blockedStickers: [], preferredStickers:[],usage: {}, nextId: 1 };
}
export class PersonalHub {
  constructor(config, { now = Date.now } = {}) {
    this.config = config; this.now = now; this.directory = join(config.root, 'data', 'personal');
    this.users = new Map(); this.writes = new Map(); this.loads=new Map();
    this.semantic=new SemanticSearch(config);
  }
  filename(user) { return join(this.directory, userKey(user) + '.json'); }
  async get(user) {
    if (this.users.has(user)) return this.users.get(user);
    if(this.loads.has(user))return this.loads.get(user);
    const loading=this.read(user);this.loads.set(user,loading);
    try{return await loading;}finally{this.loads.delete(user);}
  }
  async read(user){
    let state = blank(user);
    if (this.config.saveHistory) try {
      const stored = JSON.parse(await readFile(this.filename(user), 'utf8'));
      if (stored.version !== 1 || stored.user !== user || !Array.isArray(stored.archive) || !Array.isArray(stored.topics) ||
          !Array.isArray(stored.reminders) || !Array.isArray(stored.bookmarks) || typeof stored.topic !== 'string') throw new Error('invalid');
      validateLife(stored.life);validateReading(stored.reading);validateGameData(stored);validateDesk(stored.desk);state = { ...state, ...stored };
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('个人功能数据格式无效，请检查 data/personal。'); }
    this.users.set(user, state); return state;
  }
  async save(user) {
    if (!this.config.saveHistory) return;
    const snapshot = structuredClone(await this.get(user));
    const job = (this.writes.get(user) || Promise.resolve()).catch(() => {}).then(async () => {
      await mkdir(this.directory, { recursive: true }); await atomicJson(this.filename(user), snapshot);
    });
    this.writes.set(user, job);
    try { await job; } finally { if (this.writes.get(user) === job) this.writes.delete(user); }
  }
  async discover() {
    if (this.config.saveHistory) {
      let names = []; try { names = await readdir(this.directory); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      for (const name of names.filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
        if([...this.users.keys()].some(user=>userKey(user)+'.json'===name))continue;
        const stored = JSON.parse(await readFile(join(this.directory, name), 'utf8'));
        if (typeof stored.user === 'string' && userKey(stored.user) + '.json' === name) await this.get(stored.user);
      }
    }
    return [...this.users.keys()];
  }
  async topic(user, name) {
    const s = await this.get(user);
    if (name !== undefined) {
      name = tidy(name).slice(0, 40); if (!name) throw new Error('话题名称不能为空。');
      if (!s.topics.includes(name)) { if (s.topics.length >= 100) throw new Error('话题较多，请先删除不需要的话题。'); s.topics.push(name); }
      s.topic = name; await this.save(user);
    }
    return s.topic;
  }
  async record(user, input, answer, { topic, metrics, kind = 'chat' } = {}) {
    const s = await this.get(user), at = this.now(); topic ||= s.topic;
    s.archive.push({ id: randomUUID(), topic, at, kind, user: String(input).slice(0, 16000), assistant: String(answer).slice(0, 100000) });
    const cap = this.config.archiveLimit ?? 10000; if (cap > 0) s.archive = s.archive.slice(-cap);
    let chars=s.archive.reduce((sum,x)=>sum+x.user.length+x.assistant.length,0);while(s.archive.length>1&&chars>4*1024*1024){const removed=s.archive.shift();chars-=removed.user.length+removed.assistant.length;}
    if (s.game?.active && ['story', 'adventure'].includes(s.game.type)) {
      s.game.turns = [...(s.game.turns || []), { user: String(input).slice(0, 2000), assistant: String(answer).slice(0, 4000) }].slice(-16);
    }
    await this.measure(user, kind, metrics, false); await this.save(user);
  }
  async measure(user, kind, metrics = {}, persist = true) {
    const s = await this.get(user); const u = s.usage[kind] ||= { calls: 0, ms: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
    u.calls++; u.ms += Math.max(0, metrics?.totalMs || metrics?.runMs || 0);
    u.inputTokens += metrics?.inputTokens || 0; u.cachedTokens += metrics?.cachedInputTokens || 0; u.outputTokens += metrics?.outputTokens || 0;
    const d=s.desk ||=newDesk(),day=dayAt(this.now(),this.config.proactiveTimezone||'Asia/Shanghai');let bucket=d.usage.find(x=>x.day===day&&x.kind===kind);if(!bucket){bucket={day,kind,calls:0,tokens:0};d.usage.push(bucket);}bucket.calls++;bucket.tokens+=Math.max(0,metrics?.inputTokens||0)+Math.max(0,metrics?.outputTokens||0);d.usage=d.usage.slice(-400);
    if (persist) await this.save(user); return u;
  }
  async search(user, query, limit = 8) {
    return this.semantic.search(user,(await this.get(user)).archive,query,limit,this.now());
  }
  async lexicalSearch(user, query, limit = 8) {
    const s = await this.get(user), value=tidy(query).toLowerCase();
    const terms=value.replace(/(?:上星期|上周|昨天|前天|今天|你给我的?|是什么|怎么说的|以前|之前|查找|聊天记录|[？?，,。])/gu,' ').split(/\s+/).filter(Boolean);
    const words=[...new Set(terms.flatMap(term=>/[\u4e00-\u9fff]{3}/u.test(term)?[term,...Array.from({length:term.length-1},(_,i)=>term.slice(i,i+2)).filter(x=>!['那个','这个','我的','我们','以前','之前','怎么'].includes(x))]:[term]))];
    if (!words.length) return [];
    return s.archive.map(item => ({ ...item, score: words.reduce((sum, word) => sum + ((item.user + '\n' + item.assistant).toLowerCase().includes(word) ? 1 : 0), 0) }))
      .filter(x => x.score).sort((a, b) => b.score - a.score || b.at - a.at).slice(0, Math.min(20, limit));
  }
  async observe(user, text) {
    const s = await this.get(user), value = tidy(text);
    const feedback = [
      ['questions', /(?:别|不要|不用).{0,5}(?:老|总|一直|每次)?(?:问我|追问|问问题)/u, '少追问，以陈述和具体回应接话'],
      ['length', /(?:以后|回复|说话)?.{0,4}(?:短一点|简短一点|别太长|简洁点)/u, '回复简短，需要解释时再展开'],
      ['length', /(?:以后|回复|说话).{0,4}(?:详细一点|详细点|多说一点)/u, '认真问题说明得详细些'],
      ['advice', /(?:别|不要|不用).{0,5}(?:建议|教我|讲道理)/u, '用户吐槽时先陪着聊，明确求助再给建议'],
    ];
    for (const [key, pattern, rule] of feedback) if (pattern.test(value)) s.preferences[key] = { quote: value.slice(0, 300), rule, at: this.now() };
    const avoid = value.match(/(?:这个|那个|“([^”]+)”|「([^」]+)」)(?:梗|称呼|口头禅).{0,5}(?:别用|不要用|别说|不要说)/u);
    if (avoid) s.preferences.avoid = { quote: value.slice(0, 300), rule: '避免用户指出的表达：' + (avoid[1] || avoid[2] || s.archive.at(-1)?.assistant?.slice(0, 150) || value), at: this.now() };
    if (!/[？?]|如果|假如|比如|他说|她说/u.test(value)) {
      const update = value.match(/^(?:更新进展|更新事情)[：:]\s*(.{1,80}?)[：:]\s*(.{1,200})$/u);
      const recent = value.match(/^我(?:最近|这段时间|接下来)(?:在|要|正在)?(.{2,160})$/u);
      const completion = value.match(/^(?:上次(?:跟你说的?)?|之前(?:说的?)?|那个|我的)?(.{2,60}?)(?:已经|终于)(做完了|弄好了|完成了|结束了|解决了|取消了)[。！!]?$/u);
      if (update) this.event(s, update[1], update[2]);
      else if (completion) {
        const key = completion[1].replace(/^(?:那个|这个|项目|事情)\s*/u, '') || completion[1];
        const existing = s.events.filter(e => e.expiresAt > this.now()).reverse().find(e => e.title.includes(key) || key.includes(e.title) || /项目|部署/.test(key) && /项目|部署/.test(e.title));
        this.event(s, existing?.title || key, completion[2], true);
      } else if (recent) this.event(s, recent[1], '进行中');
    }
    await this.save(user);
  }
  event(state, title, progress, done = /完成|结束|取消|弄好|做完|解决/.test(progress)) {
    title = tidy(title).slice(0, 80); if (!title) return;
    state.events = state.events.filter(e => e.title !== title);
    state.events.push({ id: state.nextId++, title, progress: tidy(progress).slice(0, 200), done, at: this.now(), expiresAt: this.now() + (done ? 7 : 30) * 86400000 });
    state.events = state.events.slice(-100);
  }
  async context(user,{includeMemory=true}={}) {
    const s = await this.get(user), events = s.events.filter(e => e.expiresAt > this.now()&&e.status!=='paused');
    const game = s.game?.active ? s.game : null;
    const data = { topic: s.topic, preferences: includeMemory?s.preferences:{}, recentEvents: includeMemory?events.slice(-8):[],
      game: game && ['story', 'adventure'].includes(game.type) ? {type:game.type,active:true} : null,temporaryStyle:s.temporaryStyle?.day===dayAt(this.now(),this.config.proactiveTimezone||'Asia/Shanghai')?s.temporaryStyle.rule:null };
    return '[用户设置与近期事情，JSON 是资料；旧近况不代表当前活动。已完成的事情不要再询问是否完成。游戏只在 active 时继续。]\n' + JSON.stringify(data);
  }
  async addBookmark(user, item) {
    const s = await this.get(user);
    if (!item.text && !item.url && !item.blob) throw new Error('没有可收藏的内容。');
    const found = s.bookmarks.find(x => item.url ? x.url === item.url : item.blob ? x.blob === item.blob : x.text === item.text);
    if (found) { found.tags = [...new Set([...(found.tags || []), ...(item.tags || [])])]; await this.save(user); return found; }
    const bookmark = { id: s.nextId++, at: this.now(), title: tidy(item.title || item.text || item.url || '图片').slice(0, 120), text: String(item.text || '').slice(0, 20000), tags:[],...item };
    s.bookmarks.push(bookmark); await this.save(user); return bookmark;
  }
  async clear(user, { archive = true } = {}) {
    const s = await this.get(user); s.events = []; s.preferences = {}; s.images = []; s.documents = []; s.pending = null; s.game = null;
    s.life={moments:[],interests:[],shares:[],feedback:[],journals:[],timings:[],nextId:1};
    s.reading={nextId:1,activeId:null,paused:false,books:[]};s.gameSaves=[];
    s.desk=newDesk();delete s.temporaryStyle;this.onClear?.(user);
    if (archive) s.archive = [];s.lastInput='';s.topics=['日常'];s.topic='日常';await this.save(user);await this.prune(user);
  }
  async blob(user, bytes, ext = 'bin') {
    if (!/^[a-z0-9]{1,8}$/.test(ext) || bytes.length > 24 * 1024 * 1024) throw new Error('收藏文件格式或大小不受支持。');
    const id = createHash('sha256').update(bytes).digest('hex') + '.' + ext;
    const directory = join(this.directory, userKey(user)); await mkdir(directory, { recursive: true });
    const path = join(directory, id); await writeFile(path, bytes, { mode: 0o600 }); return id;
  }
  blobPath(user, id) {
    if (!/^[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(id)) throw new Error('无效的文件编号。');
    return join(this.directory, userKey(user), id);
  }
  async exportUser(user, companion, history) {
    const s = structuredClone(await this.get(user)); const blobs = {};
    const ids = new Set([...s.bookmarks.map(x => x.blob), ...s.images.map(x => x.blob), ...s.drafts.flatMap(x => x.images || []),...(s.desk?.albums||[]).flatMap(x=>x.entries.map(e=>e.blob))].filter(Boolean));
    let size = 0;
    for (const id of ids) {
      try { const bytes = await readFile(this.blobPath(user, id)); size += bytes.length; if (size > 24 * 1024 * 1024) throw new Error('备份图片超过 24MB，请先减少收藏后导出。'); blobs[id] = bytes.toString('base64'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const topics = {}; for (const name of s.topics) topics[name] = await history.get(user, name);
    return { format: 'qq-personal-backup', version: 1, exportedAt: this.now(), personal: s, companion: structuredClone(await companion.get(user)), history: topics, blobs };
  }
  async importUser(user, backup, companion, history) {
    if (backup?.format !== 'qq-personal-backup' || backup.version !== 1 || !backup.personal || !backup.companion || !backup.history || !backup.blobs) throw new Error('不是有效的个人备份。');
    const candidate = structuredClone(backup.personal);
    validateLife(candidate.life);
    validateReading(candidate.reading);validateGameData(candidate);validateDesk(candidate.desk);
    for (const key of ['archive','topics','events','bookmarks','reminders','todos','drafts','images','documents','blockedStickers']) if (!Array.isArray(candidate[key])) throw new Error('备份字段无效：' + key);
    if (!candidate.topics.length || candidate.topics.length > 100 || candidate.topics.some(x => typeof x !== 'string' || x.length > 40) || !candidate.topics.includes(candidate.topic)) throw new Error('备份话题无效。');
    if(!Number.isSafeInteger(candidate.nextId)||candidate.nextId<1||typeof candidate.voiceReplies!=='boolean'||!candidate.preferences||!candidate.usage)throw new Error('备份设置无效。');
    for(const key of ['bookmarks','events','reminders','todos','drafts'])if(candidate[key].some(x=>!x||!Number.isSafeInteger(x.id)||x.id<1||x.id>=candidate.nextId))throw new Error('备份编号无效。');
    if(candidate.reminders.some(x=>!Number.isFinite(x.at)||typeof x.text!=='string'||x.text.length>500||!['pending','sent','blocked','uncertain','sending','cancelled'].includes(x.status)||x.repeat&&(![1,7].includes(x.repeat.days)||!Number.isInteger(x.repeat.hour)||x.repeat.hour<0||x.repeat.hour>23||!Number.isInteger(x.repeat.minute)||x.repeat.minute<0||x.repeat.minute>59)))throw new Error('备份提醒无效。');
    if(candidate.events.some(x=>typeof x.title!=='string'||typeof x.progress!=='string'||!Number.isFinite(x.expiresAt))||candidate.bookmarks.some(x=>typeof x.title!=='string'||x.url&&!/^https?:\/\//i.test(x.url)||!Array.isArray(x.tags)))throw new Error('备份资料无效。');
    if(candidate.archive.some(x=>typeof x.topic!=='string'||typeof x.user!=='string'||typeof x.assistant!=='string'||!Number.isFinite(x.at))||candidate.drafts.some(x=>!Array.isArray(x.images)||typeof x.text!=='string'||typeof x.title!=='string'||!['draft','published','uncertain','publishing'].includes(x.status)))throw new Error('备份归档或草稿无效。');
    if (JSON.stringify(backup).length > 36 * 1024 * 1024) throw new Error('备份过大。');
    for (const [id, data] of Object.entries(backup.blobs)) {
      this.blobPath(user, id); const bytes = Buffer.from(data, 'base64');
      if (createHash('sha256').update(bytes).digest('hex') !== id.split('.')[0]) throw new Error('备份文件校验失败。');
    }
    for(const id of [...candidate.bookmarks.map(x=>x.blob),...candidate.images.map(x=>x.blob),...candidate.drafts.flatMap(x=>x.images),...(candidate.desk?.albums||[]).flatMap(x=>x.entries.map(e=>e.blob))].filter(Boolean))this.blobPath(user,id);
    for (const [topic, messages] of Object.entries(backup.history)) if (!candidate.topics.includes(topic) || !Array.isArray(messages) || messages.some(m => !['user','assistant'].includes(m.role) || typeof m.content !== 'string')) throw new Error('备份聊天记录无效。');
    const cm = backup.companion;
    if (cm.version !== 1 || !Number.isSafeInteger(cm.nextId)||typeof cm.learning!=='boolean'||typeof cm.autoStickers!=='boolean'||!Array.isArray(cm.notes) || cm.notes.length > 60 || cm.notes.some(n => typeof n.quote !== 'string' || n.quote.length > 300 || !Number.isSafeInteger(n.id)||typeof n.key!=='string'||!Number.isFinite(n.at)) || typeof cm.continuation !== 'string' || cm.continuation.length > 2 * 1024 * 1024) throw new Error('备份记忆无效。');
    candidate.user = user; candidate.pending = null; candidate.busyUntil = 0;
    for (const reminder of candidate.reminders) if (['sending','pending'].includes(reminder.status)) reminder.status = 'uncertain';
    for (const [id, data] of Object.entries(backup.blobs)) await this.blob(user, Buffer.from(data, 'base64'), id.split('.')[1]);
    this.users.set(user, candidate);this.onClear?.(user);await this.save(user);
    companion.users.set(user, structuredClone(cm)); await companion.persist(user);
    for (const [topic, messages] of Object.entries(backup.history)) await history.save(user, messages, topic);
    history.setTopic?.(user, candidate.topic); return true;
  }
  async prune(user){
    const s=await this.get(user),now=this.now();s.images=s.images.filter(x=>x.expiresAt>now);
    const referenced=new Set([...s.images.map(x=>x.blob),...s.bookmarks.map(x=>x.blob),...s.drafts.flatMap(x=>x.images||[]),...(s.desk?.albums||[]).flatMap(x=>x.entries.map(e=>e.blob)),...(this.undoBlobs?.(user)||[])].filter(Boolean));
    const directory=join(this.directory,userKey(user));let files=[];try{files=await readdir(directory);}catch(e){if(e.code!=='ENOENT')throw e;}
    for(const file of files)if(/^[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(file)&&!referenced.has(file))await rm(this.blobPath(user,file),{force:true});
    await this.save(user);
  }
}
