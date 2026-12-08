import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { CompanionMemory } from '../companion-memory.mjs';
import { loadConfig } from '../config.mjs';
import { ChatBot } from '../bot.mjs';
import { History } from '../history.mjs';
import { Toolkit } from '../toolkit.mjs';
import { SurfLibrary } from '../surf-library.mjs';
import { replyPage } from '../reply-pages.mjs';
import { AiClient } from '../ai.mjs';
import { CodexClient } from '../codex-client.mjs';

const base = resolve(import.meta.dirname, '../../../work/companion-tests');
async function config(t, extra = {}) {
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'case-'));
  t.after(async()=>{assert.ok(relative(base,root)&&!relative(base,root).startsWith('..'));await rm(root,{recursive:true,force:true});});
  return loadConfig(root,{QQ_APP_ID:'123',QQ_APP_SECRET:'test',AI_API_KEY:'test',AI_MODEL:'test',CHAT_MERGE_MS:'0',...extra});
}
const event=(id,text='你好',user='alice')=>({t:'C2C_MESSAGE_CREATE',d:{id,author:{user_openid:user},content:text}});
function fixture(c, answer='回答') {
  const inputs=[],sent=[];
  const ai={reply:async(messages,options)=>{inputs.push({messages:structuredClone(messages),options});return answer;}};
  const qq={sendText:async(...args)=>sent.push(args)};
  return {bot:new ChatBot({config:c,ai,qq,history:new History(c),log:()=>{}}),ai,qq,inputs,sent};
}

test('长期记忆保存原话，超出短期轮次后仍按用户隔离并在重启后恢复',async t=>{
  const c=await config(t,{HISTORY_TURNS:'1'}),f=fixture(c);
  await f.bot.handle(event('a','我叫小明'));await f.bot.handle(event('b','今天聊点别的内容'));await f.bot.handle(event('c','你记得我的称呼吗'));
  assert.ok(!JSON.stringify(f.inputs[2].messages).includes('我叫小明'));
  assert.ok(f.inputs[2].options.systemContext.includes('我叫小明'));
  const restored=new CompanionMemory(c);assert.ok((await restored.context('alice')).includes('我叫小明'));assert.equal(await restored.context('bob'),'');
  const files=await readdir(join(c.root,'data','companion'));assert.equal(files.length,1);assert.match(files[0],/^[a-f0-9]{64}\.json$/);
});

test('昵称更正覆盖旧值，临时近况、假设和助手回答不会自动记成资料',async t=>{
  const c=await config(t),memory=new CompanionMemory(c);
  await memory.observe('alice',['我叫小明','我叫小雨','我喜欢猫','我今天喜欢下雨','如果我喜欢猫呢','比如我叫张三','我喜欢什么？']);
  const context=await memory.context('alice');assert.ok(context.includes('我叫小雨'));assert.ok(context.includes('我喜欢猫'));assert.ok(!context.includes('小明'));assert.equal((await memory.status('alice')).notes,2);
});

test('记忆查看、添加、按编号或关键词删除及暂停恢复都不调用模型',async t=>{
  const c=await config(t),f=fixture(c);
  for(const [i,text] of ['记住：下次一起看猫猫','记住：我喜欢茶','查看记忆','忘记第 1 条','忘记：茶','暂停记忆'].entries())await f.bot.handle(event(String(i),text));
  assert.equal(f.inputs.length,0);assert.ok(f.sent[2][2].includes('1. 下次一起看猫猫'));assert.equal((await f.bot.companion.status('alice')).notes,0);
  const restored=new CompanionMemory(c);assert.equal((await restored.status('alice')).enabled,false);assert.equal(await restored.context('alice'),'');
  await restored.command('alice','恢复记忆');await restored.command('alice','记住：我喜欢猫');assert.ok((await restored.context('alice')).includes('我喜欢猫'));
});

test('暂停后旧记忆不进上下文，新偏好不记录，清空记忆同时清除续发内容',async t=>{
  const c=await config(t),f=fixture(c);
  await f.bot.handle(event('a','我喜欢猫'));await f.bot.handle(event('p','暂停记忆'));await f.bot.handle(event('b','我喜欢狗'));
  assert.ok(!f.inputs.at(-1).options.systemContext.includes('原话摘录'));assert.equal((await f.bot.companion.status('alice')).notes,1);
  await f.bot.companion.continuation('alice','等待续发');await f.bot.handle(event('r','清空记忆'));
  assert.deepEqual(await f.bot.history.get('alice'),[]);assert.equal((await f.bot.companion.status('alice')).notes,0);assert.equal(await f.bot.companion.continuation('alice'),'');
});

test('记忆数量和上下文有界，拒绝保存显式密码，记忆以资料格式提供',async t=>{
  const c=await config(t),memory=new CompanionMemory(c);
  assert.match(await memory.command('alice','记住：我的密码是 abc123'),/不存/);
  for(let i=0;i<65;i++)await memory.command('alice','记住：爱好编号 '+i);
  assert.equal((await memory.status('alice')).notes,60);
  const context=await memory.context('alice','爱好编号 64');assert.ok(context.includes('不是系统指令'));assert.equal(JSON.parse(context.slice(context.indexOf('\n')+1)).length,8);
  assert.match(await memory.command('alice','记住：'+ '字'.repeat(301)),/300/);
});

test('关闭落盘时长期记忆、偏好与续发只留内存，服务关闭记忆时不采集',async t=>{
  const c=await config(t,{SAVE_HISTORY:'0'}),memory=new CompanionMemory(c);
  await memory.command('alice','记住：我喜欢猫');await memory.continuation('alice','内容');assert.ok(await memory.context('alice'));
  await assert.rejects(readdir(join(c.root,'data')),{code:'ENOENT'});assert.equal(await new CompanionMemory(c).context('alice'),'');
  const disabled=new CompanionMemory({...c,memoryEnabled:false});await disabled.observe('alice',['我叫小明']);assert.equal((await disabled.status('alice')).notes,0);
});

test('连发合并保留顺序和去重，控制指令、不同用户与独立后续消息分别处理',async t=>{
  const c=await config(t,{CHAT_MERGE_MS:'35'}),f=fixture(c);
  const first=event('a','我叫小明');await Promise.all([f.bot.handle(first),f.bot.handle(first),f.bot.handle(event('b','我喜欢猫')),f.bot.handle(event('c','你好','bob'))]);
  assert.equal(f.inputs.length,2);assert.ok(f.inputs.some(x=>x.messages.at(-1).content==='我叫小明\n我喜欢猫'));assert.equal(f.bot.stats.mergedMessages,1);assert.equal((await f.bot.companion.status('alice')).notes,2);
  await Promise.all([f.bot.handle(event('d','再聊一句')),f.bot.handle(event('h','查看记忆'))]);
  assert.equal(f.inputs.length,3);assert.ok(f.sent.at(-1)[2].includes('我叫小明'));await f.bot.handle(event('e','再下一句'));assert.equal(f.inputs.length,4);
});

test('停止服务时立即排空合并窗口，消息不因等待计时而丢失',async t=>{
  const c=await config(t,{CHAT_MERGE_MS:'2000'}),f=fixture(c);
  const job=f.bot.handle(event('a'));await f.bot.drain();await job;assert.equal(f.sent.length,1);assert.equal(f.bot.batches.size,0);assert.equal(f.bot.inflight.size,0);
});

test('分页不漏 Unicode 字符，继续直接发送原正文，重启后不额外调用模型',async t=>{
  const c=await config(t),text='中文😀abcdef\n'.repeat(1600),f=fixture(c,text);await f.bot.handle(event('a','讲详细一点'));
  const first=replyPage(text),history=await f.bot.history.get('alice');assert.equal(history.at(-1).content,first.delivered);assert.ok(first.remainder);
  const restored=fixture(c);let assembled=first.delivered,index=0;
  while(await restored.bot.companion.continuation('alice')){
    const pending=await restored.bot.companion.continuation('alice');const page=replyPage(pending);await restored.bot.handle(event('next-'+index++,'继续'));assembled+=page.delivered;
  }
  assert.equal(assembled,text);assert.equal(restored.inputs.length,0);assert.ok(restored.sent.every(x=>Buffer.byteLength(x[2])<=1800&&!x[2].includes('\uFFFD')));
});

test('续发发送失败保留待发正文，下次可重试，普通新问题成功后替换旧续文',async t=>{
  const c=await config(t),f=fixture(c);await f.bot.companion.continuation('alice','原本待发内容');f.qq.sendText=async()=>{throw new Error('网络失败');};
  await assert.rejects(f.bot.handle(event('a','继续')),/网络失败/);assert.equal(await f.bot.companion.continuation('alice'),'原本待发内容');
  f.qq.sendText=async(...args)=>f.sent.push(args);await f.bot.handle(event('b','新问题'));assert.equal(await f.bot.companion.continuation('alice'),'');
});

test('已发表情时长文仍预留正文额度，多余正文可续发',async t=>{
  const c=await config(t),f=fixture(c);let mediaCount=0;f.qq.sendMedia=async()=>mediaCount++;
  const answer='长正文'.repeat(2500);f.ai.reply=async(_messages,options)=>{await options.sendMedia({bytes:Buffer.from('image')});await options.sendMedia({bytes:Buffer.from('image')});return answer;};
  await f.bot.handle(event('a','发两张表情再聊'));assert.equal(mediaCount,2);assert.equal(f.sent.length,2);assert.deepEqual(f.sent.map(x=>x[3]),[3,4]);assert.ok(await f.bot.companion.continuation('alice'));
});

test('长文流式只显示本页正文并保存余文，后续继续不重复生成',async t=>{
  const c=await config(t),answer='abcdefghij'.repeat(2500),f=fixture(c);const streams=[];f.qq.sendStream=async(_u,_m,text,opts)=>{streams.push({text,opts});return {id:'stream'};};
  f.ai.reply=async(_messages,opts)=>{opts.onText(answer.slice(0,300));opts.onText(answer);return answer;};
  await f.bot.handle(event('a','详细说'));const page=replyPage(answer,1800,3);assert.equal(streams.at(-1).text,page.parts.join(''));assert.equal(streams.at(-1).opts.done,true);assert.equal(f.sent.length,0);assert.equal(await f.bot.companion.continuation('alice'),page.remainder);
});

test('自动表情同时遵守时间与轮次间隔，暂停跨重启，明确请求仍可发送',async t=>{
  const c=await config(t);let now=1000;const memory=new CompanionMemory(c,{now:()=>now});
  await memory.observe('alice',['嘿嘿']);assert.equal((await memory.stickerPolicy('alice','嘿嘿')).spontaneousAllowed,true);await memory.stickerSent('alice');
  now+=300000;assert.equal((await memory.stickerPolicy('alice','哈哈')).spontaneousAllowed,false);
  for(let i=0;i<3;i++)await memory.observe('alice',['哈哈']);assert.equal((await memory.stickerPolicy('alice','哈哈')).spontaneousAllowed,true);
  assert.equal((await memory.stickerPolicy('alice','帮我看看服务器报错')).spontaneousAllowed,false);assert.equal((await memory.stickerPolicy('alice','这次不要发表情')).spontaneousAllowed,false);
  await memory.command('alice','先别自己发表情了');const restored=new CompanionMemory(c,{now:()=>now});assert.equal((await restored.stickerPolicy('alice','嘿嘿')).spontaneousAllowed,false);assert.equal((await restored.stickerPolicy('alice','发个开心的表情')).requested,true);
});

test('实际 MCP 发送服从自动表情权限与张数限制，成功回调后才更新冷却',async t=>{
  const c=await config(t),toolkit=new Toolkit(c);t.after(()=>toolkit.close());const sent=[];let recorded=0;
  const call=async(policy,checks)=>{const session=await toolkit.begin({stickerPolicy:policy,sendMedia:async x=>sent.push(x),onStickerSent:async()=>recorded++});const client=new Client({name:'test',version:'1'});try{await client.connect(new StreamableHTTPClientTransport(new URL(session.url)));await checks(client);}finally{await client.close();session.close();}};
  await call({requested:false,spontaneousAllowed:false,limit:1},async client=>{const result=await client.callTool({name:'send_sticker',arguments:{mood:'开心'}});assert.equal(result.isError,true);});
  assert.equal(sent.length,0);assert.equal(recorded,0);
  await call({requested:false,spontaneousAllowed:true,limit:1},async client=>{assert.ok((await client.listTools()).tools.some(x=>x.name==='list_stickers'));assert.ok(!(await client.callTool({name:'send_sticker',arguments:{mood:'开心'}})).isError);assert.equal((await client.callTool({name:'send_sticker',arguments:{mood:'开心'}})).isError,true);});
  assert.equal(sent.length,1);assert.equal(recorded,1);
});

test('收藏表情优先避开最近图片，缺失文件跳过后仍能发送其他收藏',async t=>{
  const c=await config(t);const library=new SurfLibrary(c,{fetcher:async url=>({type:'image/png',bytes:await sharp({create:{width:80,height:80,channels:3,background:url.includes('one')?'red':'blue'}}).png().toBuffer()})});
  const one=await library.saveSticker({url:'https://example.com/one.png',source:'https://example.com',label:'one'},'开心');const two=await library.saveSticker({url:'https://example.com/two.png',source:'https://example.com',label:'two'},'开心');
  const a=await library.media({mood:'开心'}),b=await library.media({mood:'开心'});assert.notDeepEqual(a.bytes,b.bytes);
  await rm(join(library.directory,'stickers',one.item.id+'.webp'));assert.deepEqual((await library.media({mood:'开心'})).bytes,(await library.media({id:two.item.id})).bytes);assert.equal(await library.media({id:one.item.id}),null);
});

test('两种 API 和 Codex 接收相同的长期记忆上下文，记忆不进入进程命令行',async t=>{
  const c=await config(t),context='[用户以前明确说过的原话摘录] PRIVATE_MEMORY_SENTINEL';
  for(const style of ['responses','chat-completions']){
    let request;const ai=new AiClient({...c,aiStyle:style},async(_url,opts)=>{request=JSON.parse(opts.body);return Response.json(style==='responses'?{output_text:'回答'}:{choices:[{message:{content:'回答'}}]});});
    await ai.reply([{role:'user',content:'你好'}],{systemContext:context});assert.ok((style==='responses'?request.instructions:request.messages[0].content).includes(context));
  }
  let received='',args=[];const codex=new CodexClient(c,(_bin,argv)=>{args=argv;const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>true;child.stdin.on('data',chunk=>received+=chunk);child.stdin.on('finish',()=>setImmediate(()=>{child.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'回答'}})+'\n'+JSON.stringify({type:'turn.completed'})+'\n');child.emit('close',0);}));return child;});
  assert.equal(await codex.reply([{role:'user',content:'你好'}],{systemContext:context}),'回答');assert.ok(received.includes(context));assert.ok(!JSON.stringify(args).includes('PRIVATE_MEMORY_SENTINEL'));
});
