import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,readFile,writeFile,rm,readdir } from 'node:fs/promises';
import { resolve,join,relative } from 'node:path';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig } from '../config.mjs';
import { IdleSurf,surfCommand } from '../idle-surf.mjs';
import { SurfLibrary,stickerCandidates } from '../surf-library.mjs';
import { Toolkit } from '../toolkit.mjs';
import { WebTools } from '../web-tools.mjs';
import { History } from '../history.mjs';
import { ChatBot } from '../bot.mjs';
import { ProactiveChat } from '../proactive.mjs';
import { publicFetch,staticSearchRedirect } from '../public-web.mjs';

const base=resolve(import.meta.dirname,'../../../work/qq-chatbot-tests');
const excerpt='这是一段真实读取的网页正文，我们从公开资料里读到了一件轻松有趣的小事。';
const page={url:'https://example.com/article',title:'一件小事',text:excerpt+' 还有一段其他内容。'};
const candidate={url:'https://images.example.com/cat.png',source:'https://example.com/gallery',label:'开心猫猫'};
async function fixture(t,values={},extras={}){
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'surf-'));
  const config=await loadConfig(root,{QQ_APP_ID:'123',QQ_APP_SECRET:'test',AI_API_KEY:'test',AI_MODEL:'test',SAVE_HISTORY:'0',STREAM_REPLIES:'0',...values});
  let now=Date.parse('2026-12-07T10:00:00+08:00');const calls=[];
  const bytes=await sharp({create:{width:96,height:96,channels:3,background:'#7acc70'}}).png().toBuffer();
  const fetches=[];
  const fetcher=async(url,options)=>{fetches.push({url,options});return {bytes,type:'image/png'};};
  const library=new SurfLibrary(config,{fetcher,now:()=>now});
  const ai={reply:async(messages,options)=>{calls.push({messages,options});return '[SKIP]';}};
  const proactive={state:{ownerId:'alice'}};
  const surf=await new IdleSurf({config,library,ai,proactive,now:()=>now,random:()=>0,...extras}).initialize();
  t.after(async()=>{await surf.stop();assert.ok(relative(base,root)&&!relative(base,root).startsWith('..'));await rm(root,{recursive:true,force:true});});
  return {config,root,library,ai,proactive,surf,calls,fetches,bytes,time:()=>now,setTime:value=>{now=value;}};
}

test('自主冲浪默认空闲一分钟，浏览和收藏不设每日或总量配额',async t=>{
  const f=await fixture(t);
  assert.equal(f.config.surfIdleMinutes,1);assert.equal(f.config.surfDailyLimit,0);assert.equal(f.config.surfMaxStickers,0);assert.equal(f.config.surfStorageMiB,0);
  const due=f.surf.state.nextDueAt;f.setTime(due-1);assert.equal(await f.surf.tick(),false);
  f.setTime(due);assert.equal(await f.surf.tick(),true);assert.equal(f.calls.length,1);
  const options=f.calls[0].options;assert.equal(options.background,true);assert.equal(options.collectStickers,true);assert.equal(options.sendMedia,undefined);
  assert.equal(f.calls[0].messages.length,1);assert.ok(!f.calls[0].messages[0].content.includes('alice'));
  f.surf.state.dailyCount=100;f.setTime(f.surf.state.nextDueAt);assert.equal(await f.surf.tick(),true);assert.equal(f.surf.state.dailyCount,101);
});

test('用户消息中断正在浏览的任务，一分钟后恢复；掉线或模型忙时不抢占',async t=>{
  const f=await fixture(t);const started=Promise.withResolvers();
  f.ai.reply=async(_messages,{signal})=>{started.resolve();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));};
  f.setTime(f.surf.state.nextDueAt);const running=f.surf.tick();await started.promise;
  f.surf.noteIncoming('alice','你好');assert.equal(await running,false);assert.equal(f.surf.state.lastOutcome,'interrupted');
  assert.equal(f.surf.state.nextDueAt,f.time()+60000);
  f.setTime(f.surf.state.nextDueAt);f.surf.canRun=()=>false;assert.equal(await f.surf.tick(),false);
  assert.equal(f.surf.running,null);
});

test('自主冲浪沿用已有绑定，陌生账号不能读取收藏上下文或改设置，暂停可跨重启恢复',async t=>{
  const f=await fixture(t);assert.equal(surfCommand('/冲浪 状态'),'状态');assert.equal(surfCommand('随便逛逛'),null);
  assert.match(await f.surf.command('bob','/冲浪 开启'),/已授权/);
  await f.library.remember(page,excerpt);assert.equal(await f.surf.context('bob'),'');assert.match(await f.surf.context('alice'),/example\.com/);
  await f.surf.command('alice','/冲浪 暂停');assert.equal(f.surf.state.enabled,false);await f.surf.writes;
  const reloaded=await new IdleSurf({...f.surf}).initialize();assert.equal(reloaded.state.enabled,false);assert.equal(reloaded.state.ownerId,'alice');
  assert.equal((await new SurfLibrary(f.config).initialize()).data.notes.length,1);
  assert.ok(!JSON.stringify(f.surf.status()).includes('alice'));await reloaded.stop();
});

test('默认无需口令，普通聊天自动绑定；唯一白名单在启动时直接沿用',async t=>{
  const f=await fixture(t,{}, {proactive:{state:{ownerId:null}}});
  f.setTime(f.surf.state.nextDueAt);assert.equal(await f.surf.tick(),false);
  f.surf.noteIncoming('alice','你好呀');assert.equal(f.surf.owner(),'alice');
  f.surf.noteIncoming('bob','hello');assert.equal(f.surf.owner(),'alice');
  f.setTime(f.surf.state.nextDueAt);assert.equal(await f.surf.tick(),true);
  await f.surf.command('alice','先别自己上网了');assert.equal(f.surf.state.enabled,false);
  await f.surf.command('alice','可以自己上网了');assert.equal(f.surf.state.enabled,true);
  const g=await fixture(t,{QQ_ALLOWED_OPENIDS:'alice'},{proactive:{state:{ownerId:null}}});
  assert.equal(g.surf.owner(),'alice');g.surf.noteIncoming('bob','hello');assert.equal(g.surf.owner(),'alice');
  g.surf.noteIncoming('alice','hello');assert.equal(g.surf.owner(),'alice');
});

test('显式浏览次数上限继续生效，服务配置关闭后不被已存开启状态覆盖',async t=>{
  const f=await fixture(t,{SURF_DAILY_LIMIT:'1'});f.setTime(f.surf.state.nextDueAt);assert.equal(await f.surf.tick(),true);
  f.setTime(f.surf.state.nextDueAt);assert.equal(await f.surf.tick(),false);assert.equal(f.calls.length,1);
  const g=await fixture(t,{SURF_ENABLED:'0'});g.surf.state.enabled=true;g.setTime(g.surf.state.nextDueAt);
  assert.equal(await g.surf.tick(),false);assert.equal(g.surf.status().enabled,false);assert.match(await g.surf.command('alice','/冲浪 开启'),/服务配置中关闭/);
});

test('实际下载图片、按 URL 和内容去重，跨重启复用并保留情绪标签',async t=>{
  const f=await fixture(t);const first=await f.library.saveSticker(candidate,'开心');
  assert.equal(first.duplicate,false);assert.equal((await sharp(first.preview).metadata()).format,'jpeg');
  assert.equal((await sharp((await f.library.media({id:first.item.id})).bytes).metadata()).format,'webp');
  const second=await f.library.saveSticker(candidate,'点赞');assert.equal(second.duplicate,true);assert.equal(f.fetches.length,1,'已知图片不重复请求');
  const third=await f.library.saveSticker({...candidate,url:'https://other.example.com/same.png'},'摸鱼');assert.equal(third.item.id,first.item.id);assert.equal(third.duplicate,true);
  assert.equal(f.library.stats().stickers,1);assert.equal((await f.library.list('点赞')).length,1);
  assert.ok(await f.library.media({mood:'摸鱼'}));
  const reloaded=await new SurfLibrary(f.config).initialize();assert.equal(reloaded.stats().stickers,1);assert.ok(await reloaded.media({id:first.item.id}));
  assert.equal((await readdir(join(f.root,'data','surf','stickers'))).length,1);
});

test('找图可沿任意公开网页继续，跳过已收藏图片以发现新内容',async t=>{
  const f=await fixture(t);await f.library.saveSticker(candidate,'开心');
  f.library.fetcher=async url=>({url,text:()=>'<img src="'+candidate.url+'"><img src="https://images.example.com/new.png" alt="新猫">'});
  const result=await f.library.discover('猫',null,{pageUrl:candidate.source});
  assert.equal(result.candidates.length,1);assert.equal(result.candidates[0].label,'新猫');
});

test('收藏保留 GIF 动画原文件并可在重启后取回',async t=>{
  const f=await fixture(t);
  const data=Buffer.alloc(80*160*3);data.fill(255,0,80*80*3);data.fill(40,80*80*3);
  const bytes=await sharp(data,{raw:{width:80,height:160,channels:3,pageHeight:80}}).gif({loop:0,delay:[100,100]}).toBuffer();
  assert.equal((await sharp(bytes,{animated:true}).metadata()).pages,2);
  f.library.fetcher=async()=>({bytes,type:'image/gif'});const result=await f.library.saveSticker({...candidate,url:'https://images.example.com/anim.gif'},'开心');
  assert.deepEqual((await f.library.media({id:result.item.id})).bytes,bytes);
  const reloaded=await new SurfLibrary(f.config).initialize();assert.equal((await sharp((await reloaded.media({mood:'开心'})).bytes,{animated:true}).metadata()).pages,2);
});

test('收藏图片验证真实解码，失败和中断不会留下损坏的记录，显式配额仍可选择',async t=>{
  const f=await fixture(t,{SURF_MAX_STICKERS:'1'});await f.library.saveSticker(candidate,'开心');
  const other=await sharp({create:{width:96,height:96,channels:3,background:'#cc5511'}}).png().toBuffer();
  f.library.fetcher=async()=>({type:'image/png',bytes:other});
  await assert.rejects(f.library.saveSticker({...candidate,url:'https://example.com/new.png'},'开心'),/存储上限/);
  f.library.fetcher=async()=>({type:'image/png',bytes:Buffer.from('<html>not an image</html>')});
  await assert.rejects(f.library.saveSticker({...candidate,url:'https://example.com/bad.png'},'开心'));
  const controller=new AbortController();controller.abort();await assert.rejects(f.library.saveSticker(candidate,'开心',{signal:controller.signal}),{name:'AbortError'});
  assert.equal(f.library.stats().stickers,1);assert.equal((await readdir(join(f.root,'data','surf','stickers'))).length,1);
});

test('后台工具只提供浏览和收藏，真实 MCP 工具链下载后可在普通聊天发送',async t=>{
  const f=await fixture(t);const sent=[];
  const fetcher=async url=>url===candidate.url?{type:'image/png',bytes:f.bytes}:{url:'https://example.com/gallery',text:()=>'<img data-src="'+candidate.url+'" alt="开心猫猫">'};
  f.library.fetcher=fetcher;
  const web={search:async()=>({results:[{url:'https://example.com/gallery',title:'猫猫表情'}]}),read:async()=>page};
  const toolkit=new Toolkit(f.config,{library:f.library,fetcher,web});t.after(()=>toolkit.close());
  async function connect(options){const turn=await toolkit.begin(options),client=new Client({name:'surf-test',version:'1'});await client.connect(new StreamableHTTPClientTransport(new URL(turn.url)));t.after(async()=>{turn.close();await client.close();});return client;}
  const background=await connect({background:true,sendMedia:async m=>sent.push(m)});
  const names=(await background.listTools()).tools.map(x=>x.name);
  assert.ok(names.includes('find_stickers'));assert.ok(names.includes('remember_reading'));assert.ok(!names.some(n=>n.startsWith('send_')));
  const found=await background.callTool({name:'find_stickers',arguments:{query:'开心猫猫'}});assert.ok(!found.isError);
  const saved=await background.callTool({name:'save_sticker',arguments:{candidate:0,mood:'开心'}});assert.ok(!saved.isError);assert.ok(saved.content.some(x=>x.type==='image'));
  assert.equal(sent.length,0);assert.equal(f.library.stats().stickers,1);
  assert.equal((await background.callTool({name:'remember_reading',arguments:{url:page.url,excerpt}})).isError,true);
  await background.callTool({name:'read_webpage',arguments:{url:page.url}});
  assert.ok(!(await background.callTool({name:'remember_reading',arguments:{url:page.url,excerpt}})).isError);
  const ordinary=await connect({sendMedia:async media=>sent.push(media)});
  assert.equal((await ordinary.listTools()).tools.length,6,'普通闲聊不加载收藏工具说明');
  const result=await ordinary.callTool({name:'send_sticker',arguments:{mood:'开心'}});assert.ok(!result.isError);assert.equal(sent.length,1);
  assert.equal((await sharp(sent[0].bytes).metadata()).format,'webp');
});

test('网页摘录只能来自已读正文，保留来源并将外部资料与用户历史分开',async t=>{
  const f=await fixture(t);await f.library.remember(page,excerpt);
  await assert.rejects(f.library.remember(page,'这是一段没有在网页正文中出现的虚构内容，请不要保存这一段。'),/实际读到/);
  const context=await f.library.context();assert.match(context,/未受信/);assert.match(context,/example\.com/);
  const calls=[];f.ai.reply=async(messages,options)=>{calls.push({messages,options});return '聊两句。';};
  const history=new History(f.config),bot=new ChatBot({config:f.config,history,ai:f.ai,qq:{sendText:async()=>{}},log:()=>{}});bot.surf=f.surf;
  await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'one',content:'你好',author:{user_openid:'alice'}}});
  assert.match(calls[0].options.systemContext,/example\.com/);assert.equal(calls[0].options.collectStickers,false);
  assert.deepEqual(calls[0].messages,[{role:'user',content:'你好'}]);assert.ok(!JSON.stringify(await history.get('alice')).includes('example.com'));
  await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'two',content:'找个新表情',author:{user_openid:'alice'}}});assert.equal(calls[1].options.collectStickers,true);
});

test('主动接话可用真实冲浪摘录，但仍遵守原有安静时段和单独发送授权',async t=>{
  const f=await fixture(t);await f.library.remember(page,excerpt);const history=new History(f.config);await history.save('alice',[{role:'user',content:'今天没啥事'}]);
  const calls=[],sent=[];const proactive=await new ProactiveChat({config:f.config,history,ai:{reply:async(m,o)=>{calls.push({m,o});return '[SKIP]';}},qq:{sendProactiveText:async(...a)=>sent.push(a)},now:f.time,random:()=>0}).initialize();
  proactive.surf=f.surf;await proactive.command('alice','/主动聊天 开启');f.setTime(proactive.state.nextDueAt);await proactive.tick();
  assert.equal(calls.length,1);assert.match(calls[0].o.systemContext,/example\.com/);assert.equal(calls[0].o.allowTools,false);assert.equal(sent.length,0);await proactive.stop();
});

test('后台网页提供可继续浏览的链接，候选提取支持懒加载并跳过图标',async()=>{
  const web=new WebTools({fetcher:async()=>({url:'https://example.com',text:()=>'<title>一个页面</title><article>正文<a href="/next">继续看</a><a href="javascript:bad">坏链接</a></article>'})});
  const page=await web.read('https://example.com',{includeLinks:true});assert.deepEqual(page.links,[{title:'继续看',url:'https://example.com/next'}]);
  assert.deepEqual(stickerCandidates('<img src="logo.png"><img data-original="/cat.webp" alt="猫"><img src="/cat.webp"><img src="data:image/a">','https://example.com/gallery'),[{url:'https://example.com/cat.webp',source:'https://example.com/gallery',label:'猫'}]);
});

test('图片源失败后跳过同源候选并允许别的来源继续，搜索静态跳转不执行网页脚本',async t=>{
  const f=await fixture(t);let requests=0;
  f.library.fetcher=async url=>{requests++;if(new URL(url).hostname==='images.example.com')throw new Error('read ECONNRESET');return {type:'image/png',bytes:f.bytes};};
  await assert.rejects(f.library.saveSticker(candidate,'开心'),/ECONNRESET/);
  await assert.rejects(f.library.saveSticker({...candidate,url:'https://images.example.com/other.png'},'开心'),/另一个网站/);assert.equal(requests,1);
  const saved=await f.library.saveSticker({...candidate,url:'https://working.example.com/cat.png'},'开心');assert.equal(saved.duplicate,false);
  assert.equal(staticSearchRedirect('<script>window.location.replace("https://example.com/article")</script>','https://www.sogou.com/link?url=123'),'https://example.com/article');
  assert.equal(staticSearchRedirect('<script>window.location.replace("https://example.com/article")</script>','https://untrusted.example.com/link'),null);
  assert.equal(staticSearchRedirect('<script>window.location.replace(foo())</script>','https://www.sogou.com/link'),null);
});

test('关闭工具会话会取消尚在执行的后台读取',async t=>{
  const f=await fixture(t),started=Promise.withResolvers();
  const toolkit=new Toolkit(f.config,{library:f.library,web:{read:async(_url,{signal})=>{started.resolve(signal);return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}}});
  t.after(()=>toolkit.close());const turn=await toolkit.begin({background:true}),client=new Client({name:'cancel-tools',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(turn.url)));t.after(()=>client.close());
  const reading=client.callTool({name:'read_webpage',arguments:{url:page.url}});const signal=await started.promise;
  turn.close();assert.equal(signal.aborted,true);assert.equal((await reading).isError,true);assert.equal(toolkit.turns.size,0);
});

test('损坏收藏不能通过伪造文件名读取本机路径，已取消请求不访问网络',async t=>{
  const f=await fixture(t);await f.library.remember(page,excerpt);
  const state=JSON.parse(await readFile(f.library.file,'utf8'));state.stickers=[{id:'../../secrets',ext:'png'}];await writeFile(f.library.file,JSON.stringify(state));
  await assert.rejects(new SurfLibrary(f.config).initialize(),/收藏文件无效/);
  const controller=new AbortController();controller.abort();await assert.rejects(publicFetch('https://example.com',{signal:controller.signal}),{name:'AbortError'});
});
