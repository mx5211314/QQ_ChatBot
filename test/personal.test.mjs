import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,rm,readFile,writeFile } from 'node:fs/promises';
import { join,resolve,relative } from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../config.mjs';
import { ChatBot } from '../bot.mjs';
import { History } from '../history.mjs';
import { PersonalHub } from '../personal-hub.mjs';
import { ReminderService,parseWhen,zonedTime } from '../reminders.mjs';
import { MediaTools,ffmpegBinary,executeBounded } from '../media-tools.mjs';
import { MediaAssistant } from '../media-assistant.mjs';
import { SpeechService } from '../speech.mjs';
import { startMonitor } from '../monitor.mjs';
import { DouyinDrafts } from '../douyin-drafts.mjs';
import { AiClient } from '../ai.mjs';
import { Toolkit } from '../toolkit.mjs';
import { QqApi } from '../qq-api.mjs';
import { BrowserReader } from '../browser-reader.mjs';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base=resolve(import.meta.dirname,'../../../work/personal-tests');
async function setup(t,extra={}){await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'case-'));t.after(async()=>{assert.ok(relative(base,root)&&!relative(base,root).startsWith('..'));await rm(root,{recursive:true,force:true});});return loadConfig(root,{QQ_APP_ID:'123',QQ_APP_SECRET:'test',AI_API_KEY:'test',AI_MODEL:'test',CHAT_MERGE_MS:'0',...extra});}
const event=(id,text,user='alice',attachments)=>({t:'C2C_MESSAGE_CREATE',d:{id,content:text,author:{user_openid:user},attachments}});
function fixture(c){const sent=[],calls=[];const ai={reply:async(messages,opts)=>{calls.push({messages:structuredClone(messages),opts});return '回复 '+messages.at(-1).content;}};const qq={sendText:async(...args)=>{sent.push(args);return {id:'sent'};}};const bot=new ChatBot({config:c,ai,qq,history:new History(c),log:()=>{}});return{bot,sent,calls,ai,qq};}
test('话题保存独立上下文，新对话保留称呼偏好，重启恢复当前话题',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','我叫小雨'));await f.bot.handle(event('b','切换话题：服务器'));await f.bot.handle(event('c','部署 Docker'));
  assert.equal(f.calls.at(-1).messages.length,1);assert.ok(f.calls.at(-1).opts.systemContext.includes('我叫小雨'));
  await f.bot.handle(event('d','切回日常'));await f.bot.handle(event('e','接着聊'));assert.ok(f.calls.at(-1).messages.some(x=>x.content==='我叫小雨'));
  await f.bot.handle(event('f','新对话'));const state=await f.bot.hub.get('alice');assert.notEqual(state.topic,'日常');assert.equal((await f.bot.companion.status('alice')).notes,1);
  const g=fixture(c);await g.bot.handle(event('g','新会话'));assert.equal(g.calls.at(-1).messages.length,1);assert.equal((await g.bot.hub.get('alice')).topic,state.topic);
});
test('归档超出短期窗口仍可检索，按用户隔离，不捏造升级前记录',async t=>{
  const c=await setup(t,{HISTORY_TURNS:'1'}),f=fixture(c);await f.bot.handle(event('a','部署命令是 docker compose up'));await f.bot.handle(event('b','猫猫'));await f.bot.handle(event('c','查找旧聊天：docker'));
  assert.ok(f.sent.at(-1)[2].includes('docker compose'));assert.equal(f.calls.length,2);assert.deepEqual(await f.bot.hub.search('bob','docker'),[]);
  const restored=new PersonalHub(c);assert.equal((await restored.search('alice','docker')).length,1);
});
test('事情进展完成更新、时间过期和聊天反馈持久保存，暂停记忆不记录',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','我最近在准备考试'));await f.bot.handle(event('b','别老问我问题，回复短一点'));let s=await f.bot.hub.get('alice');assert.equal(s.events[0].progress,'进行中');assert.ok(s.preferences.questions);assert.ok(s.preferences.length);
  await f.bot.handle(event('c','更新进展：准备考试：已经完成'));s=await f.bot.hub.get('alice');assert.equal(s.events.length,1);assert.equal(s.events[0].done,true);
  s.events[0].expiresAt=Date.now()-1;assert.ok(!(await f.bot.hub.context('alice')).includes('准备考试'));
  await f.bot.handle(event('d','暂停记忆'));await f.bot.handle(event('e','我最近在种花'));assert.equal(s.events.length,1);assert.ok(!f.calls.at(-1).opts.systemContext.includes('少追问'));
});
test('收藏文字链接标签可搜索删除，用户不能访问别人的收藏',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','收藏：https://example.com/article ，标成 装修参考'));await f.bot.handle(event('b','查找收藏：装修参考'));assert.match(f.sent.at(-1)[2],/example.com/);
  assert.equal((await f.bot.hub.get('bob')).bookmarks.length,0);const s=await f.bot.hub.get('alice');assert.deepEqual(s.bookmarks[0].tags,['装修参考']);await f.bot.handle(event('c','删除收藏 '+s.bookmarks[0].id));assert.equal(s.bookmarks.length,0);
});
test('时间解析支持中文相对时间、明天下午、每周和时区，拒绝过去时间',()=>{
  const now=Date.parse('2026-12-07T03:00:00Z');assert.equal(parseWhen('十分钟后',now).at,now+600000);assert.equal(parseWhen('两小时后',now).at,now+7200000);
  assert.equal(parseWhen('明天下午三点',now).at,Date.parse('2026-12-08T07:00:00Z'));assert.equal(parseWhen('每天上午十点',now).repeat.days,1);assert.equal(parseWhen('每周二下午三点',now).repeat.days,7);
  assert.throws(()=>parseWhen('今天上午九点',now),/过去/);assert.throws(()=>parseWhen('明天二十五点',now),/时分/);
  assert.equal(zonedTime(2026,12,8,15,0,'America/New_York'),Date.parse('2026-12-08T20:00:00Z'));assert.throws(()=>parseWhen('2027年2月30日下午三点',now),/日期不存在/);assert.throws(()=>parseWhen('0分钟后',now),/未来一年/);
});
test('提醒跨重启恢复，忙碌期延后，未知送达不自动重复，重复提醒只前进一次',async t=>{
  const c=await setup(t);let now=Date.parse('2026-12-07T03:00:00Z');const hub=new PersonalHub(c,{now:()=>now});let sends=0;
  const service=new ReminderService({config:c,hub,now:()=>now,qq:{sendProactiveText:async()=>{sends++;return{id:'sent'};}}});await service.add('alice','交材料',{at:now+1000,repeat:{days:1,hour:11,minute:0}});now+=2000;
  const s=await hub.get('alice');s.busyUntil=now+1000;service.stopped=false;assert.equal(await service.tick(),false);now+=2000;await service.tick();assert.equal(sends,1);assert.ok(s.reminders[0].at>now);await service.tick();assert.equal(sends,1);
  await service.add('alice','未知结果',{at:now+1000});now+=2000;service.qq.sendProactiveText=async()=>{sends++;throw Error('network');};await service.tick();assert.equal(s.reminders[1].status,'uncertain');await service.tick();assert.equal(sends,2);
  const restored=new PersonalHub(c);const r=new ReminderService({config:c,hub:restored,qq:{}});await r.initialize();assert.equal((await restored.get('alice')).reminders[1].status,'uncertain');
});
test('提醒命令可查看改期取消，待办和临时忙碌不调用模型',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','十分钟后提醒我关火'));const s=await f.bot.hub.get('alice');assert.equal(s.reminders.length,1);
  await f.bot.handle(event('b','修改提醒 '+s.reminders[0].id+' 两小时后'));await f.bot.handle(event('c','取消提醒 '+s.reminders[0].id));assert.equal(s.reminders[0].status,'cancelled');
  await f.bot.handle(event('d','待办：整理桌面'));await f.bot.handle(event('e','完成待办 '+s.todos[0].id));assert.equal(s.todos[0].done,true);await f.bot.handle(event('f','这两小时别主动找我'));assert.ok(s.busyUntil>Date.now()+7000000);assert.equal(f.calls.length,0);
});
test('小游戏线索与故事进度跨重启保存，不把海龟汤答案暴露给模型',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','猜谜'));const s=await f.bot.hub.get('alice');await f.bot.handle(event('b',s.game.answers[0]));assert.equal(s.game.active,false);assert.equal(f.calls.length,0);
  await f.bot.handle(event('c','文字冒险'));await f.bot.handle(event('d','我推开城堡的门'));assert.equal(s.game.turns.length,1);await f.bot.handle(event('e','暂停游戏'));const restored=new PersonalHub(c);assert.equal((await restored.get('alice')).game.turns.length,1);
  await f.bot.handle(event('f','海龟汤'));assert.ok(!(await f.bot.hub.context('alice')).includes(s.game.answer));
});
test('生成期间补充纠正取消旧回答，只发送合并后答案，停止不会写入失败',async t=>{
  const c=await setup(t),f=fixture(c);let started;const began=new Promise(r=>started=r);let attempts=0;
  f.ai.reply=async(messages,options)=>{attempts++;if(attempts===1){started();await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('cancel','AbortError')),{once:true}));}return messages.at(-1).content;};
  const first=f.bot.handle(event('a','写一篇猫的故事'));await began;await Promise.all([first,f.bot.handle(event('b','等等，改成狗'))]);assert.equal(f.sent.length,1);assert.match(f.sent[0][2],/猫的故事\n等等，改成狗/);assert.equal(f.bot.stats.modelFailures,0);
  assert.equal((await f.bot.hub.get('alice')).archive.length,1);
});
test('回答第二片发送失败保留剩余原文，确认重发从失败片开始且不调用模型',async t=>{
  const c=await setup(t),f=fixture(c),answer='中文😀abcdef'.repeat(600);f.ai.reply=async()=>answer;let calls=0;const confirmed=[];
  f.qq.sendText=async(_u,_m,text)=>{calls++;if(calls===2)throw Error('network');confirmed.push(text);return{id:'sent'};};
  await assert.rejects(f.bot.handle(event('a','长文')),/network/);const s=await f.bot.hub.get('alice');assert.equal(s.pending.uncertain,true);const remaining=s.pending.remaining;assert.equal(answer,confirmed.join('')+remaining);
  await f.bot.handle(event('b','继续'));assert.match(confirmed.at(-1),/确认重发/);confirmed.pop();f.qq.sendText=async(_u,_m,text)=>{confirmed.push(text);return{id:'sent'};};await f.bot.handle(event('c','确认重发'));assert.equal(s.pending,null);
  const continuation=await f.bot.companion.continuation('alice');const cleaned=confirmed.join('').replace(/\n（还有内容，回复“继续”接着看。）/gu,'');assert.equal(cleaned+continuation,answer);
});
test('图片追问与比较使用真实保留图，收藏图片和梗图实际生成，过期图不再提供',async t=>{
  const c=await setup(t),f=fixture(c),bytes=await sharp({create:{width:90,height:80,channels:3,background:'red'}}).png().toBuffer();const media=new MediaTools(c,{fetcher:async()=>({bytes,type:'image/png'})});
  f.bot.media=media;f.bot.assistant=new MediaAssistant({config:c,hub:f.bot.hub,speech:f.bot.speech,media,fetcher:media.fetcher});
  await f.bot.handle(event('a','看看这张','alice',[{url:'https://example.com/a.png',content_type:'image/png'}]));const first=f.calls.at(-1).opts.images[0];await f.bot.handle(event('b','右上角那个呢'));assert.equal(f.calls.at(-1).opts.images[0],first);
  await f.bot.handle(event('c','收藏这张图，标成 参考'));const s=await f.bot.hub.get('alice');assert.equal(s.bookmarks.length,1);assert.ok(s.bookmarks[0].blob);
  const meme=await f.bot.assistant.meme('alice',{caption:'终于下班了',layout:'caption'});assert.equal((await sharp(meme.bytes).metadata()).format,'png');
  for(const picture of s.images)picture.expiresAt=0;await f.bot.handle(event('d','再看那张图'));assert.equal(f.calls.at(-1).opts.images.length,0);assert.equal((await f.bot.hub.get('bob')).images.length,0);
});
test('语音识别和合成采用独立配置、实际 multipart 上传，不回传服务商错误原文',async t=>{
  const c=await setup(t,{AUDIO_TRANSCRIBE_MODEL:'transcribe-test',AUDIO_SPEECH_MODEL:'speech-test'});let posted;
  const service=new SpeechService(c,{fetchImpl:async(url,options)=>{posted=options;if(url.endsWith('transcriptions'))return Response.json({text:'今天去看猫'});return new Response(Buffer.from('mp3-bytes'),{headers:{'Content-Type':'audio/mpeg'}});}});
  assert.equal(await service.transcribe(Buffer.from('audio'),'test.wav'),'今天去看猫');assert.equal(posted.body.get('model'),'transcribe-test');assert.ok(posted.body.get('file')instanceof Blob);
  const media=await service.speech('你好');assert.equal(media.type,3);assert.equal(media.bytes.toString(),'mp3-bytes');assert.equal(JSON.parse(posted.body).response_format,'mp3');
  const failure=new SpeechService(c,{fetchImpl:async()=>Response.json({error:'secret'}, {status:401})});await assert.rejects(failure.transcribe(Buffer.from('a')),e=>!e.message.includes('secret')&&e.message.includes('401'));
});
test('文档独立解析进程读出实际 TXT DOCX XLSX 和 PDF，位置可引用',async t=>{
  const c=await setup(t),hub=new PersonalHub(c),assistant=new MediaAssistant({config:c,hub});
  const txt=await assistant.document(Buffer.from('第一行\n第二行'),'txt','notes.txt');assert.equal(txt.sections[1].location,'第 2 行');assert.equal(txt.sections[1].text,'第二行');
  const {default:ExcelJS}=await import('exceljs');const wb=new ExcelJS.Workbook();wb.addWorksheet('账目').addRow(['项目','金额']);wb.worksheets[0].addRow(['咖啡',15]);const xlsx=await assistant.document(Buffer.from(await wb.xlsx.writeBuffer()),'xlsx','账目.xlsx');assert.match(xlsx.sections[1].text,/咖啡/);assert.match(xlsx.sections[1].location,/账目/);
  const {default:JSZip}=await import('jszip');const zip=new JSZip();zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>合同实际条文</w:t></w:r></w:p></w:body></w:document>');const docx=await assistant.document(await zip.generateAsync({type:'nodebuffer'}),'docx','合同.docx');assert.match(docx.sections[0].text,/合同实际条文/);
  const body='BT /F1 12 Tf 40 200 Td (Actual PDF text) Tj ET';const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>','<< /Length '+body.length+' >>\nstream\n'+body+'\nendstream','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];let pdf='%PDF-1.4\n',offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(pdf));pdf+=(i+1)+' 0 obj\n'+objects[i]+'\nendobj\n';}const start=Buffer.byteLength(pdf);pdf+='xref\n0 6\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF';const doc=await assistant.document(Buffer.from(pdf),'pdf','file.pdf');assert.match(doc.sections[0].text,/Actual PDF text/);assert.equal(doc.sections[0].location,'第 1 页');
});
test('备份包含图片与游戏可恢复到其他用户，篡改路径和文件哈希被拒绝',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','我叫小雨'));await f.bot.handle(event('b','文字冒险'));const s=await f.bot.hub.get('alice');const blob=await f.bot.hub.blob('alice',Buffer.from('image'),'jpg');await f.bot.hub.addBookmark('alice',{blob,title:'猫',tags:['测试']});
  const backup=await f.bot.hub.exportUser('alice',f.bot.companion,f.bot.history);await f.bot.hub.importUser('bob',backup,f.bot.companion,f.bot.history);assert.equal((await f.bot.hub.get('bob')).bookmarks[0].blob,blob);assert.match(await f.bot.companion.context('bob'),/小雨/);assert.equal((await readFile(f.bot.hub.blobPath('bob',blob))).toString(),'image');
  const bad=structuredClone(backup);bad.blobs={'../../secret':'x'};await assert.rejects(f.bot.hub.importUser('bob',bad,f.bot.companion,f.bot.history));
});
test('个人管理页要求限时 token，状态和备份不泄露凭证，跨站写入被拒绝',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','我叫小雨'));const monitor=await startMonitor({config:c,ai:f.ai,bot:f.bot,gateway:{},log:()=>{}});t.after(()=>monitor.close());
  const link=f.bot.management.link('alice'),token=new URL(link).hash.slice(1);assert.equal((await fetch(monitor.url+'api/manage/state')).status,401);
  const headers={Authorization:'Bearer '+token};const response=await fetch(monitor.url+'api/manage/state',{headers});const data=await response.json();assert.ok(data.notes[0].quote.includes('小雨'));assert.ok(!JSON.stringify(data).includes(c.appSecret));
  const denied=await fetch(monitor.url+'api/manage/action',{method:'POST',headers:{...headers,Origin:'https://example.com','Content-Type':'application/json'},body:JSON.stringify({action:'settings',voiceReplies:true})});assert.equal(denied.status,403);
  const save=await fetch(monitor.url+'api/manage/action',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({action:'settings',voiceReplies:true})});assert.equal(save.status,200);assert.equal((await f.bot.hub.get('alice')).voiceReplies,true);
  const backup=await fetch(monitor.url+'api/manage/backup',{headers}).then(x=>x.json());assert.equal(backup.format,'qq-personal-backup');f.bot.management.sessions.get(token).until=0;assert.equal((await fetch(monitor.url+'api/manage/state',{headers})).status,401);
});
test('抖音草稿可保存选图预览，未配置拒绝发布，未知发布结果不重发',async t=>{
  const c=await setup(t),hub=new PersonalHub(c),s=await hub.get('alice');const blob=await hub.blob('alice',Buffer.from('image'),'jpg');s.images.push({blob,expiresAt:Date.now()+60000});
  const service=new DouyinDrafts({config:c,hub});const draft=await service.create('alice',{title:'散步',text:'今天去看花',imageIndexes:[0]});assert.deepEqual(draft.images,[blob]);assert.match(await service.publish('alice',draft.id),/缺/);
  const calls=[];service.config={...c,douyinToken:'secret',douyinOpenId:'openid'};service.fetch=async(url,options)=>{calls.push(url);if(url.includes('/image/upload/'))return Response.json({data:{error_code:0,image:{image_id:'uploaded'}}});throw Error('network');};await assert.rejects(service.publish('alice',draft.id),/network/);assert.equal(draft.status,'uncertain');assert.match(await service.publish('alice',draft.id),/未确认/);assert.equal(calls.length,2);
});
test('个人工具真实 MCP 查询归档并保存草稿，未授权回合不挂载草稿与梗图工具',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','部署命令 docker compose up'));const toolkit=new Toolkit(c);t.after(()=>toolkit.close());
  const session=await toolkit.begin({personal:f.bot.personalTools('alice','抖音草稿：周末散步'),allowDraft:true,sendMedia:async()=>{}});const client=new Client({name:'test',version:'1'});t.after(async()=>{await client.close();session.close();});await client.connect(new StreamableHTTPClientTransport(new URL(session.url)));
  const names=(await client.listTools()).tools.map(x=>x.name);assert.ok(names.includes('search_chat_history'));assert.ok(names.includes('create_douyin_draft'));assert.ok(!names.includes('create_meme'));
  const result=await client.callTool({name:'search_chat_history',arguments:{query:'docker'}});assert.ok(result.content[0].text.includes('docker compose up'));
  const draft=await client.callTool({name:'create_douyin_draft',arguments:{title:'周末',text:'在公园散步',imageIndexes:[]}});assert.ok(!draft.isError);assert.equal((await f.bot.hub.get('alice')).drafts.length,1);
});

test('停止会取消合并窗口内尚未生成的消息，连续两次更正保留完整条件',async t=>{
  const c=await setup(t,{CHAT_MERGE_MS:'100'}),f=fixture(c);const waiting=f.bot.handle(event('a','先写猫'));await f.bot.handle(event('b','停止'));await waiting;assert.equal(f.calls.length,0);assert.equal(f.sent.length,1);
  f.bot.config.chatMergeMs=0;let count=0,beginA,beginB;const a=new Promise(r=>beginA=r),b=new Promise(r=>beginB=r);
  f.ai.reply=async(messages,options)=>{count++;if(count<3){(count===1?beginA:beginB)();await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('cancel','AbortError')),{once:true}));}return messages.at(-1).content;};
  const first=f.bot.handle(event('c','写故事'));await a;const second=f.bot.handle(event('d','等等，主角是小猫'));await b;await Promise.all([first,second,f.bot.handle(event('e','补充，要发生在雪地'))]);assert.match(f.sent.at(-1)[2],/写故事\n等等，主角是小猫\n补充，要发生在雪地/);assert.equal(f.bot.active.size,0);
});
test('停止已开始发送的长文阻止后续分片，游戏内设置与现实记忆分别工作',async t=>{
  const c=await setup(t),f=fixture(c);let started,release;const began=new Promise(r=>started=r),hold=new Promise(r=>release=r);f.ai.reply=async()=> '长文'.repeat(3000);let calls=0;
  f.qq.sendText=async(...args)=>{f.sent.push(args);if(++calls===1){started();await hold;}return{id:'sent'};};const task=f.bot.handle(event('a','写长文'));await began;const stop=f.bot.handle(event('b','停止'));release();await Promise.all([task,stop]);assert.equal(f.sent.length,2);assert.equal((await f.bot.hub.get('alice')).pending,null);
  await f.bot.handle(event('c','猜谜'));await f.bot.handle(event('d','暂停记忆'));assert.equal((await f.bot.companion.status('alice')).enabled,false);await f.bot.handle(event('e','查看待办'));assert.equal(f.sent.at(-1)[2],'暂时没有待办。');await f.bot.handle(event('f','恢复记忆'));await f.bot.handle(event('g','文字冒险'));await f.bot.handle(event('h','我最近在寻找魔法石'));const s=await f.bot.hub.get('alice');assert.equal(s.events.length,0);assert.equal(s.game.turns.length,1);await f.bot.handle(event('i','清空所有记忆'));assert.deepEqual(s.topics,['日常']);assert.equal(s.game,null);
});
test('动态图抽取实际不同画面，切回话题可取回原图，删除临时图保留收藏',async t=>{
  const c=await setup(t),hub=new PersonalHub(c),pixels=Buffer.alloc(40*120*3);pixels.fill(250,0,40*40*3);pixels.fill(100,40*40*3,40*80*3);pixels.fill(20,40*80*3);
  const gif=await sharp(pixels,{raw:{width:40,height:120,channels:3,pageHeight:40}}).gif({delay:[60,60,60]}).toBuffer();const media=new MediaTools(c,{fetcher:async()=>({bytes:gif,type:'image/gif'})});const assistant=new MediaAssistant({config:c,hub,media,fetcher:media.fetcher});
  const staged=await assistant.prepare('alice',[{url:'https://example.com/a.gif',content_type:'image/gif'}],'看看动态');assert.equal(staged.images.length,3);assert.equal(new Set(staged.images).size,3);assert.match(staged.context,/抽取了 3 帧/);const image=staged.images[0];await hub.topic('alice','服务器');assert.equal((await assistant.prepare('alice',[],'右上角')).images.length,0);await hub.topic('alice','日常');assert.ok((await assistant.prepare('alice',[],'右上角')).images.includes(image));
  const s=await hub.get('alice');await hub.addBookmark('alice',{blob:s.images[0].blob,title:'动态中的一帧'});const obsolete=s.images[1].blob;s.images.forEach(x=>x.expiresAt=0);await hub.prune('alice');assert.ok((await readFile(image)).length);await assert.rejects(readFile(hub.blobPath('alice',obsolete)),{code:'ENOENT'});
});
test('真实 MP3 转 QQ SILK 后可解码成 WAV，视频画面与实际音轨一起送入',async t=>{
  const c=await setup(t),executable=await ffmpegBinary({...c,root:resolve(import.meta.dirname,'..')}),cfg={...c,ffmpegBin:executable};const audio=join(c.root,'tone.mp3');
  await executeBounded(executable,['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=frequency=500:duration=0.3','-ar','24000','-ac','1',audio]);let uploaded;
  const speech=new SpeechService(cfg,{fetchImpl:async(_url,options)=>{uploaded=options.body.get('file');return Response.json({text:'测试音轨转写'});}});const voice=await speech.forQq({bytes:await readFile(audio)});assert.match(voice.name,/silk$/);const {isSilk}=await import('silk-wasm');assert.ok(isSilk(voice.bytes));const wav=await speech.normalize(voice.bytes,voice.name);assert.equal(wav.bytes.subarray(0,4).toString(),'RIFF');
  speech.config={...cfg,audioTranscribeModel:'test'};assert.equal(await speech.transcribe(voice.bytes,voice.name),'测试音轨转写');assert.equal(uploaded.name,'voice.wav');
  const source=join(c.root,'sample.mp4');await executeBounded(executable,['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:s=320x240:d=0.4','-f','lavfi','-i','sine=frequency=440:duration=0.4','-c:v','libx264','-threads','1','-c:a','aac','-shortest',source]);
  const media=new MediaTools(cfg,{fetcher:async()=>({bytes:await readFile(source),type:'video/mp4'})});media.speech=speech;const result=await media.inspectVideo('https://93.184.216.34/actual.mp4');assert.equal(result.frames.length,1);assert.equal(result.transcript,'测试音轨转写');assert.match(result.notice,/实际转写/);
});
test('QQ 平台语音转写落入聊天历史，两个文件分次上传仍能比较正文',async t=>{
  const c=await setup(t),f=fixture(c);const media=new MediaTools(c,{fetcher:async url=>({bytes:Buffer.from(url.includes('one')?'旧版租金每月1000元':'新版租金每月1200元'),type:'text/plain'})});f.bot.media=media;f.bot.assistant=new MediaAssistant({config:c,hub:f.bot.hub,speech:f.bot.speech,media,fetcher:media.fetcher});
  await f.bot.handle(event('a','','alice',[{url:'https://example.com/voice.silk',content_type:'voice',asr_refer_text:'我今天去公园散步'}]));assert.match(f.calls.at(-1).messages.at(-1).content,/公园散步/);await f.bot.handle(event('b','读合同','alice',[{url:'https://example.com/one.txt',filename:'合同旧版.txt'}]));await f.bot.handle(event('c','比较这两份合同','alice',[{url:'https://example.com/two.txt',filename:'合同新版.txt'}]));assert.match(f.calls.at(-1).opts.systemContext,/1000元/);assert.match(f.calls.at(-1).opts.systemContext,/1200元/);await f.bot.handle(event('d','刚才两个版本有什么区别'));assert.match(f.calls.at(-1).opts.systemContext,/合同旧版/);
});
test('缺失 QQ 成功编号的文字与媒体不得记为送达，备份恢复旧提醒需重新安排',async t=>{
  const c=await setup(t),qq=new QqApi(c,async url=>Response.json(url.endsWith('getAppAccessToken')?{access_token:'token',expires_in:100}:url.endsWith('/files')?{file_info:'file'}:{}));await assert.rejects(qq.sendText('a','m','你好'),e=>e.code==='missing_message_id');await assert.rejects(qq.sendMedia('a','m',{bytes:Buffer.from('img')}),e=>e.code==='missing_message_id');
  const f=fixture(c);await f.bot.handle(event('a','十分钟后提醒我关火'));const backup=await f.bot.hub.exportUser('alice',f.bot.companion,f.bot.history);await f.bot.hub.importUser('bob',backup,f.bot.companion,f.bot.history);assert.equal((await f.bot.hub.get('bob')).reminders[0].status,'uncertain');const hub=new PersonalHub(c),parallel=await Promise.all(Array.from({length:10},()=>hub.get('alice')));assert.ok(parallel.every(x=>x===parallel[0]));
});
test('个人管理页在真实浏览器读写、显示图片、搜索并下载可恢复备份',async t=>{
  const c=await setup(t),f=fixture(c);await f.bot.handle(event('a','我叫小雨'));await f.bot.hub.record('alice','服务器部署命令','docker compose up -d');const picture=await sharp({create:{width:60,height:40,channels:3,background:'green'}}).jpeg().toBuffer(),blob=await f.bot.hub.blob('alice',picture,'jpg');await f.bot.hub.addBookmark('alice',{blob,title:'图片收藏',tags:['参考']});const s=await f.bot.hub.get('alice');s.images.push({blob,topic:s.topic,expiresAt:Date.now()+60000});await f.bot.douyin.create('alice',{title:'周末',text:'散步',imageIndexes:[]});
  const monitor=await startMonitor({config:c,ai:f.ai,bot:f.bot,gateway:{},log:()=>{}});t.after(()=>monitor.close());const executablePath=await new BrowserReader(c).executable();const browser=await chromium.launch({executablePath,headless:true,args:process.platform==='linux'?['--no-sandbox','--disable-dev-shm-usage']:[]});t.after(()=>browser.close());const page=await browser.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));await page.goto(f.bot.management.link('alice'));await page.waitForFunction(()=>document.querySelector('#notes').textContent.includes('小雨'));await page.waitForFunction(()=>[...document.querySelectorAll('img')].some(x=>x.complete&&x.naturalWidth>0));
  await page.locator('#newtopic').fill('服务器');await page.locator('#createTopic').click();await page.waitForFunction(()=>document.querySelector('#topic').value==='服务器');await page.locator('#query').fill('部署');await page.locator('#search').click();await page.waitForFunction(()=>document.querySelector('#searchResult').textContent.includes('docker compose'));
  const downloadPromise=page.waitForEvent('download');await page.locator('#backup').click();const download=await downloadPromise;const backup=JSON.parse(await readFile(await download.path(),'utf8'));assert.equal(backup.format,'qq-personal-backup');assert.equal(backup.personal.topic,'服务器');assert.deepEqual(errors,[]);await page.setViewportSize({width:390,height:844});await page.waitForFunction(()=>matchMedia('(max-width:700px)').matches);const layout=await page.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:window.innerWidth}));assert.ok(layout.width<=layout.viewport,JSON.stringify(layout));
});
