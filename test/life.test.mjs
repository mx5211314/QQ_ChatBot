import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { loadConfig } from '../config.mjs';
import { PersonalHub } from '../personal-hub.mjs';
import { CompanionMemory } from '../companion-memory.mjs';
import { CompanionLife, sourceKey } from '../companion-life.mjs';
import { ChatBot } from '../bot.mjs';
import { History } from '../history.mjs';
import { AutoBackup } from '../auto-backup.mjs';
import { AiClient } from '../ai.mjs';
import { DouyinAuth } from '../douyin-auth.mjs';
import { DouyinDrafts } from '../douyin-drafts.mjs';
import { Management } from '../management.mjs';
import { IdleSurf } from '../idle-surf.mjs';
import { chatRoute } from '../chat-route.mjs';
import { SpeechService } from '../speech.mjs';
import { startMonitor } from '../monitor.mjs';
import { BrowserReader } from '../browser-reader.mjs';
import { chromium } from 'playwright-core';
import { Toolkit } from '../toolkit.mjs';
import { createServer as createTcpServer } from 'node:net';
import { get as httpsGet } from 'node:https';
import { spawnSync } from 'node:child_process';

const base=resolve(import.meta.dirname,'../../../work/life-tests');
async function setup(t,extra={}){await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'case-'));t.after(async()=>{assert.ok(relative(base,root)&&!relative(base,root).startsWith('..'));await rm(root,{recursive:true,force:true});});return loadConfig(root,{QQ_APP_ID:'123',QQ_APP_SECRET:'dummy',AI_API_KEY:'dummy-model-secret',AI_MODEL:'test',CHAT_MERGE_MS:'0',...extra});}
const message=(id,content,user='alice')=>({t:'C2C_MESSAGE_CREATE',d:{id,content,author:{user_openid:user}}});
function fixture(config){const sent=[],calls=[];const ai={reply:async(messages,options)=>{calls.push({messages,options});return '随便聊两句';}};const bot=new ChatBot({config,ai,qq:{sendText:async(...args)=>{sent.push(args);return{id:'sent'};}},history:new History(config),log:()=>{}});return{bot,sent,calls};}
const sse=(events)=>new Response(events.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});

test('共同梗与经历保存真实出处，重启后仍按用户隔离，暂停和清空记忆生效',async t=>{
  const config=await setup(t),{bot,calls}=fixture(config);
  await bot.handle(message('a','服务器终于弄好了'));let life=await bot.life.state('alice');assert.equal(life.moments.length,1);assert.equal(life.moments[0].source.user,'服务器终于弄好了');assert.equal(life.moments[0].source.id,(await bot.hub.get('alice')).archive.at(-1).id);
  await bot.handle(message('b','共同梗：土豆服务器'));await bot.handle(message('c','我的服务器怎么叫来着'));assert.match(calls.at(-1).options.systemContext,/土豆服务器/);
  const hub=new PersonalHub(config),memory=new CompanionMemory(config),restored=new CompanionLife({hub,companion:memory});assert.equal((await restored.state('alice')).moments.length,2);assert.equal((await restored.state('bob')).moments.length,0);
  await bot.handle(message('d','暂停记忆'));await bot.handle(message('e','另一个项目终于完成了'));assert.equal(life.moments.length,2);assert.equal(await bot.life.context('alice'),'');await assert.rejects(bot.life.moment('alice','新增'),/暂停/);
  await bot.handle(message('f','清空所有记忆'));assert.equal((await bot.life.state('alice')).moments.length,0);
});

test('自然提到兴趣会进入选题，负反馈改变偏好但保留自由冲浪，隐私不变成搜索主题',async t=>{
  const config=await setup(t),{bot}=fixture(config);await bot.handle(message('a','帮我留意独立游戏的新消息'));const state=await bot.life.state('alice');assert.equal(state.interests[0].name,'独立游戏的新消息');assert.match(await bot.life.surfHint('alice',0),/独立游戏/);assert.equal(await bot.life.surfHint('alice',2),'');
  await bot.handle(message('b','取消关注 1'));assert.equal(await bot.life.surfHint('alice',0),'');await bot.handle(message('c','恢复关注 1'));assert.match(await bot.life.surfHint('alice',0),/独立游戏/);
  await assert.rejects(bot.life.interest('alice','我的同学的住址'),/公开话题/);await assert.rejects(bot.life.moment('alice','密码：123456'),/密钥/);
  state.shares.push({url:'https://example.com/game',title:'游戏',at:bot.hub.now(),interests:[1]});await bot.handle(message('d','这类无聊'));assert.equal(state.interests[0].score,-1);assert.equal(state.feedback[0].positive,false);
});

test('已分享来源按规范 URL 与正文指纹去重，确实发送后才标记，未共享内容仍可选',async t=>{
  const config=await setup(t),{bot}=fixture(config);const now=bot.hub.now(),excerpt='独立游戏的新消息：开发者已经发布了一篇新的开发日志。';bot.life.library={initialize:async()=>{},data:{notes:[{url:'https://example.com/game?utm_source=x',title:'独立游戏',excerpt,readAt:now},{url:'https://example.com/copy',title:'转载',excerpt,readAt:now},{url:'https://example.com/cats',title:'猫咪',excerpt:'猫猫今天在纸箱里睡觉，这是一段完整的网页摘录。',readAt:now}]}};
  await bot.life.interest('alice','独立游戏');assert.match(await bot.life.readingContext('alice'),/独立游戏/);assert.equal((await bot.life.state('alice')).shares.length,0);
  await bot.life.recordShared('alice','有新消息 https://example.com/game?utm_source=x');const context=await bot.life.readingContext('alice');assert.doesNotMatch(context,/https:\/\/example.com\/(?:game|copy)/u);assert.match(context,/cats/);assert.equal((await bot.life.state('bob')).shares.length,0);assert.equal(sourceKey('https://example.com/game?utm_source=x#test'),'https://example.com/game');
});

test('空闲浏览确实使用兴趣提示，传入后台的是公开选题而不是聊天原文',async t=>{
  const config=await setup(t,{SAVE_HISTORY:'0'}),{bot}=fixture(config);await bot.life.interest('alice','独立游戏');let now=Date.parse('2026-12-07T10:00:00+08:00'),prompt='';const library={initialize:async()=>{},stats:()=>({notes:0,stickers:0,bytes:0}),data:{notes:[]},jobs:Promise.resolve()};const surf=await new IdleSurf({config,library,ai:{reply:async m=>{prompt=m[0].content;return '[SKIP]';}},now:()=>now,canRun:()=>true}).initialize();surf.life=bot.life;surf.noteIncoming('alice','我的密码是私人信息');now+=60001;await surf.tick();assert.match(prompt,/独立游戏/);assert.doesNotMatch(prompt,/私人信息/);await surf.stop();
});

test('回顾基于上海日期及真实原话，自动任务不覆盖编辑，不反复重建删除的回顾',async t=>{
  const config=await setup(t),{bot}=fixture(config);let now=Date.parse('2026-12-07T00:05:00+08:00');bot.hub.now=()=>now;await bot.hub.record('alice','今天写完作业','好');now-=10*60000;await bot.hub.record('alice','昨天去看猫','喵');now+=10*60000;
  const today=await bot.life.review('alice','今天'),yesterday=await bot.life.review('alice','昨天');assert.match(today.text,/写完作业/);assert.doesNotMatch(today.text,/昨天去看猫/);assert.match(yesterday.text,/昨天去看猫/);assert.equal(today.sources.length,1);
  const management=new Management({bot,baseUrl:'http://127.0.0.1:8766/'});await management.action('alice',{action:'edit-journal',id:yesterday.id,text:'我自己整理的回顾'});await bot.life.automaticReviews('alice');assert.equal((await bot.life.state('alice')).journals.find(x=>x.id===yesterday.id).text,'我自己整理的回顾');const weekly=(await bot.life.state('alice')).journals.find(x=>x.startDay==='2026-11-30');assert.equal(weekly.endDay,'2026-12-06');assert.match(weekly.text,/昨天去看猫/);assert.doesNotMatch(weekly.text,/今天写完作业/);await management.action('alice',{action:'delete-journal',id:yesterday.id});await bot.life.automaticReviews('alice');assert.ok(!(await bot.life.state('alice')).journals.some(x=>x.id===yesterday.id));await assert.rejects(bot.life.review('alice','2026-02-31'),/有效/);
});

test('速度统计持久化首发与完整耗时，简单闲聊跳过工具，实时问题保留工具',async t=>{
  const config=await setup(t),{bot,calls,sent}=fixture(config);await bot.handle(message('a','你好'));assert.equal(calls[0].options.allowTools,false);await bot.handle(message('b','查一下今天新闻'));assert.equal(calls[1].options.allowTools,true);await bot.handle(message('c','查看速度'));assert.match(sent.at(-1)[2],/中位/);const speed=await bot.life.speed('alice');assert.equal(speed.samples,2);assert.ok(speed.firstReply.p50Ms>=0);assert.equal(chatRoute('帮我看这个', [{url:'https://example.com/a.png'}]).allowTools,true);assert.equal(chatRoute('那个旧命令怎么写的').allowTools,true);
});

test('Responses 真正增量回传，推理和 commentary 不流出，保留 usage 并拒绝截断流',async t=>{
  const config=await setup(t),chunks=[];let body;const response={status:'completed',output:[{type:'message',content:[{type:'output_text',text:'你好呀'}]}],usage:{input_tokens:10,output_tokens:3}};
  const client=new AiClient(config,async(_url,options)=>{body=JSON.parse(options.body);return sse([{type:'response.output_item.added',item:{type:'message',id:'c',phase:'commentary'}},{type:'response.output_text.delta',item_id:'c',delta:'不应外发'},{type:'response.output_item.added',item:{type:'reasoning',id:'r'}},{type:'response.output_item.added',item:{type:'message',id:'m',phase:'final_answer'}},{type:'response.output_text.delta',item_id:'m',delta:'你好'},{type:'response.output_text.delta',item_id:'m',delta:'呀'},{type:'response.completed',response}]);});assert.equal(await client.reply([{role:'user',content:'你好'}],{onText:x=>chunks.push(x)}),'你好呀');assert.equal(body.stream,true);assert.equal(chunks[0],'你好');assert.ok(!chunks.join('').includes('不应外发'));assert.equal(client.lastMetrics.outputTokens,3);assert.ok(client.lastMetrics.firstTextMs>=0);
  const truncated=new AiClient(config,async()=>sse([{type:'response.output_text.delta',item_id:'m',delta:'未完'}]));await assert.rejects(truncated.reply([{role:'user',content:'hi'}],{onText:()=>{}}),/提前结束/);
});

test('Chat Completions 增量保留完整正文和 token，普通 JSON 服务也兼容',async t=>{
  const config=await setup(t,{AI_API_STYLE:'chat-completions'}),chunks=[];const client=new AiClient(config,async()=>sse([{choices:[{delta:{reasoning_content:'不要输出'}}]},{choices:[{delta:{content:'你'}}]},{choices:[{delta:{content:'好'},finish_reason:'stop'}]},{choices:[],usage:{prompt_tokens:4,completion_tokens:2}},'[DONE]']));assert.equal(await client.reply([{role:'user',content:'hi'}],{onText:x=>chunks.push(x)}),'你好');assert.equal(chunks[0],'你');assert.equal(client.lastMetrics.inputTokens,4);
  const fallback=new AiClient(config,async()=>Response.json({choices:[{message:{content:'JSON 兼容'}}]}));assert.equal(await fallback.reply([{role:'user',content:'hi'}],{onText:()=>{}}),'JSON 兼容');
});

test('自动备份校验、保留数量、恢复前快照和用户隔离，新增资料随备份恢复',async t=>{
  const config=await setup(t,{AUTO_BACKUP_KEEP:'2'}),{bot}=fixture(config);let now=Date.now();bot.backups=new AutoBackup({bot,now:()=>now});await bot.handle(message('a','共同梗：小土豆'));await bot.handle(message('b','关注：独立游戏'));const first=await bot.backups.create('alice');const exported=await bot.backups.read('alice',first.id);assert.equal(exported.personal.life.moments[0].text,'小土豆');assert.ok(!JSON.stringify(exported).includes('dummy-model-secret'));assert.equal((await bot.backups.list('bob')).length,0);await assert.rejects(bot.backups.read('bob',first.id),{code:'ENOENT'});
  const current=await bot.life.state('alice');current.moments[0].text='修改后';now+=1000;await bot.backups.restore('alice',first.id);assert.equal((await bot.life.state('alice')).moments[0].text,'小土豆');assert.equal((await bot.backups.list('alice')).length,2);
  now+=1000;const latest=await bot.backups.create('alice');assert.equal((await bot.backups.list('alice')).length,2);await writeFile(bot.backups.filename('alice',latest.id),Buffer.from('损坏'));await assert.rejects(bot.backups.read('alice',latest.id));await assert.rejects(bot.backups.read('alice','../../.env'),/无效/);
  const invalid=structuredClone(exported);invalid.personal.life.moments[0].source=null;await assert.rejects(bot.hub.importUser('bob',invalid,bot.companion,bot.history),/格式无效/);
});

test('抖音 OAuth state 一次使用且绑定用户，令牌刷新串行并不暴露到管理状态',async t=>{
  const config=await setup(t,{DOUYIN_CLIENT_KEY:'appkey',DOUYIN_CLIENT_SECRET:'private-app-secret',DOUYIN_REDIRECT_URI:'https://bot.example.com/oauth/douyin/callback'});let now=Date.now(),calls=[];const auth=new DouyinAuth(config,{now:()=>now,fetchImpl:async(url,options)=>{calls.push({url,body:options.body});return Response.json({data:{access_token:calls.length===1?'access-one':'access-two',open_id:'openid',refresh_token:'refresh-one',expires_in:600,refresh_expires_in:3600,scope:'video.data'}});}});const url=new URL(auth.authorize('alice'));assert.equal(url.origin,'https://open.douyin.com');const state=url.searchParams.get('state');await auth.callback('code',state);await assert.rejects(auth.callback('code',state),/校验失败/);assert.equal((await auth.status('alice')).connected,true);assert.ok(!JSON.stringify(await auth.status('alice')).includes('access-one'));assert.equal(await auth.credentials('bob'),null);
  now+=400000;const values=await Promise.all([auth.credentials('alice'),auth.credentials('alice')]);assert.equal(calls.length,2);assert.equal(values[0].accessToken,'access-two');assert.equal(calls[1].body.get('grant_type'),'refresh_token');assert.ok(calls[1].url.endsWith('/oauth/refresh_token/'));
  const restored=new DouyinAuth(config,{now:()=>now});assert.equal((await restored.credentials('alice')).accessToken,'access-two');
});

test('刷新凭证仅在明确开启且到期前续期，后台失败后退避，过期授权要求重新授权',async t=>{
  const config=await setup(t,{DOUYIN_CLIENT_KEY:'app',DOUYIN_CLIENT_SECRET:'private',DOUYIN_REDIRECT_URI:'https://bot.example.com/oauth/douyin/callback'});let now=Date.now(),calls=[];const auth=new DouyinAuth(config,{now:()=>now,fetchImpl:async(url)=>{calls.push(url);return Response.json({data:{refresh_token:'new-refresh',expires_in:30*86400}});}});
  await auth.save('alice',{access_token:'access',open_id:'openid',refresh_token:'old-refresh',expires_in:86400,refresh_expires_in:3600});await auth.credentials('alice');assert.equal(calls.length,0);config.douyinRenewRefresh=true;await auth.credentials('alice');assert.ok(calls[0].endsWith('/oauth/renew_refresh_token/'));assert.equal((await auth.get('alice')).refreshToken,'new-refresh');
  await auth.save('bob',{access_token:'access',open_id:'bobid',refresh_token:'refresh',expires_in:1,refresh_expires_in:864000});auth.fetch=async()=>{calls.push('failed');throw Error('private raw error');};await auth.maintain();const length=calls.length;await auth.maintain();assert.equal(calls.length,length);assert.equal((await auth.status('bob')).renewalFailed,true);now+=11*86400000;await assert.rejects(auth.credentials('bob'),/重新授权/);assert.equal((await auth.status('bob')).needsAuthorization,true);
});

test('抖音查询只核对已有作品编号，未知发布结果仍不重发',async t=>{
  const config=await setup(t,{DOUYIN_ACCESS_TOKEN:'manual-token',DOUYIN_OPEN_ID:'openid'}),hub=new PersonalHub(config);let calls=0;const service=new DouyinDrafts({config,hub,fetchImpl:async(_url,options)=>{calls++;assert.deepEqual(JSON.parse(options.body).item_ids,['item']);return Response.json({data:{list:[{item_id:'item',is_reviewed:true,share_url:'https://www.douyin.com/video/123'}]}});}});const s=await hub.get('alice');s.drafts.push({id:s.nextId++,title:'作品',text:'文案',images:[],status:'published',itemId:'item'});assert.match(await service.check('alice',1),/查询默认关闭/);assert.equal(calls,0);config.douyinLegacyVideoData=true;assert.match(await service.check('alice',1),/已审核/);assert.equal(calls,1);s.drafts.push({id:s.nextId++,title:'未知',text:'文案',images:[],status:'uncertain'});assert.match(await service.check('alice',2),/不会自动重发/);assert.equal(calls,1);
});

test('手机链接使用显式 HTTPS 域名，鉴权仍绑定用户，跨站请求和过期会话拒绝',async t=>{
  const config=await setup(t,{MANAGEMENT_PUBLIC_URL:'https://bot.example.com:18767'}),{bot}=fixture(config);const monitor=await startMonitor({config,ai:bot.ai,bot,gateway:{},log:()=>{}});t.after(()=>monitor.close());const link=bot.management.link('alice');assert.ok(link.startsWith('https://bot.example.com:18767/manage#'));const headers={Authorization:'Bearer '+link.split('#')[1],Origin:'https://bot.example.com:18767'};const response=await fetch(monitor.url+'api/manage/state',{headers});assert.equal(response.status,200);assert.equal((await response.json()).archiveCount,0);assert.equal((await fetch(monitor.url+'api/manage/state',{headers:{...headers,Origin:'https://other.example.com'}})).status,403);assert.equal((await fetch(monitor.url+'api/manage/state')).status,401);
});

test('语音自检在无配置时不发请求，识别接口测试可明确返回失败而不泄露原文',async t=>{
  const config=await setup(t);let calls=0;const noAudio=new SpeechService(config,{fetchImpl:async()=>{calls++;throw Error('no');}});await noAudio.probe();assert.equal(calls,0);const c={...config,audioTranscribeModel:'transcribe'},service=new SpeechService(c,{fetchImpl:async()=>{calls++;return Response.json({text:''});}});const result=await service.probe();assert.equal(result.transcription.ok,true);assert.match(result.transcription.notice,/静音/);assert.equal(result.speech.configured,false);
});

test('自动后台维护会整理回顾并定时备份，活跃聊天时让路且备份关闭不影响回顾',async t=>{
  const config=await setup(t),{bot}=fixture(config);let now=Date.parse('2026-12-07T11:00:00+08:00');bot.hub.now=()=>now;await bot.hub.record('alice','我们今天聊过这个项目','好');now+=86400000;bot.backups=new AutoBackup({bot,now:()=>now});await bot.backups.tick();assert.equal((await bot.backups.list('alice')).length,1);assert.equal((await bot.life.state('alice')).journals.length,1);await bot.backups.tick();assert.equal((await bot.backups.list('alice')).length,1);
  now+=86400000;bot.inflight.set('busy',Promise.resolve());await bot.backups.tick();assert.equal((await bot.backups.list('alice')).length,1);bot.inflight.clear();await bot.backups.tick();assert.equal((await bot.backups.list('alice')).length,2);
});

test('流式 Chat Completions 分片工具参数会合并为一次真实调用，再继续流式回答',async t=>{
  const config=await setup(t,{AI_API_STYLE:'chat-completions'});let requests=0,searches=0;const toolkit=new Toolkit(config,{web:{search:async query=>{searches++;assert.equal(query,'新闻');return{results:[]};}}});t.after(()=>toolkit.close());
  const client=new AiClient(config,async(_url,options)=>{const body=JSON.parse(options.body);if(++requests===1)return sse([{choices:[{delta:{tool_calls:[{index:0,id:'call',function:{name:'search_',arguments:'{"que'}}]}}]},{choices:[{delta:{tool_calls:[{index:0,function:{name:'web',arguments:'ry":"新闻"}'}}]},finish_reason:'tool_calls'}]},'[DONE]']);assert.match(JSON.stringify(body),/tool_call_id/);return sse([{choices:[{delta:{content:'查过了'},finish_reason:'stop'}]},'[DONE]']);},toolkit);
  assert.equal(await client.reply([{role:'user',content:'查新闻'}],{onText:()=>{}}),'查过了');assert.equal(requests,2);assert.equal(searches,1);
});

test('新增管理界面在手机宽度可操作共同经历、兴趣、回顾和快照，下载的备份可恢复',async t=>{
  const config=await setup(t),{bot}=fixture(config);await bot.handle(message('a','共同梗：小土豆'));await bot.handle(message('b','我们聊了服务器'));bot.backups=new AutoBackup({bot});const monitor=await startMonitor({config,ai:bot.ai,bot,gateway:{},log:()=>{}});t.after(()=>monitor.close());const browser=await chromium.launch({executablePath:await new BrowserReader(config).executable(),headless:true,args:process.platform==='linux'?['--no-sandbox','--disable-dev-shm-usage']:[]});t.after(()=>browser.close());const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(bot.management.link('alice'));await page.waitForFunction(()=>document.querySelector('#moments').textContent.includes('小土豆'));
  await page.locator('#interestText').fill('独立游戏的新消息');await page.locator('#addInterest').click();await page.waitForFunction(()=>document.querySelector('#interests').textContent.includes('独立游戏'));await page.locator('#reviewToday').click();await page.waitForFunction(()=>document.querySelector('#journals').textContent.includes('聊天回顾')||document.querySelector('#journals textarea'));assert.match(await page.locator('#journals textarea').inputValue(),/服务器/);
  await page.locator('#createSnapshot').click();await page.waitForFunction(()=>document.querySelector('#snapshots').textContent.includes('下载'));const download=page.waitForEvent('download');await page.locator('#snapshots button').filter({hasText:'下载'}).click();const result=await download,backup=JSON.parse(await readFile(await result.path(),'utf8'));assert.equal(backup.personal.life.interests[0].name,'独立游戏的新消息');await bot.hub.importUser('bob',backup,bot.companion,bot.history);assert.equal((await bot.life.state('bob')).moments[0].text,'小土豆');
  const layout=await page.evaluate(()=>({viewport:innerWidth,width:document.documentElement.scrollWidth}));assert.ok(layout.width<=layout.viewport,JSON.stringify(layout));assert.deepEqual(errors,[]);
});

test('真实 HTTPS 管理入口完成握手与鉴权，监控指标只在本机 HTTP 返回',async t=>{
  const config=await setup(t);const cert=join(config.root,'cert.pem'),key=join(config.root,'key.pem');const args=['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-subj','/CN=localhost','-days','1'];
  const generated=spawnSync('openssl',args,{encoding:'utf8',windowsHide:true});
  if(generated.error?.code==='ENOENT'&&process.platform==='win32'){const result=spawnSync('docker',['run','--rm','--network','none','--user','root','--mount','type=bind,source='+config.root+',target=/certs','qq-ai-chatbot:companion-verify-20261207','openssl',...args.map(x=>x===key?'/certs/key.pem':x===cert?'/certs/cert.pem':x)],{encoding:'utf8',windowsHide:true});assert.equal(result.status,0,result.stderr);}else assert.equal(generated.status,0,generated.stderr);
  const reserved=createTcpServer();await new Promise(resolve=>reserved.listen(0,'127.0.0.1',resolve));const port=reserved.address().port;await new Promise(resolve=>reserved.close(resolve));Object.assign(config,{managementPublicUrl:'https://localhost:'+port,managementTlsPort:port,managementTlsCert:cert,managementTlsKey:key});const {bot}=fixture(config),monitor=await startMonitor({config,ai:bot.ai,bot,gateway:{},log:()=>{}});t.after(()=>monitor.close());
  const request=(path,token)=>new Promise((resolve,reject)=>{const req=httpsGet({hostname:'127.0.0.1',port,path,rejectUnauthorized:false,headers:token?{Authorization:'Bearer '+token}:{}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString()}));});req.on('error',reject);});
  const token=bot.management.link('alice').split('#')[1];assert.equal((await request('/manage')).status,200);assert.equal((await request('/api/manage/state',token)).status,200);assert.equal((await request('/api/manage/state')).status,401);assert.equal((await request('/api/status')).status,404);assert.equal((await fetch(monitor.url+'api/status')).status,200);
});
