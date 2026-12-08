import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir,mkdtemp,rm,readFile,writeFile } from 'node:fs/promises';
import { resolve,join,relative } from 'node:path';
import { loadConfig } from '../config.mjs';
import { History } from '../history.mjs';
import { ChatBot } from '../bot.mjs';
import { ProactiveChat,proactiveCommand } from '../proactive.mjs';
import { QqApi } from '../qq-api.mjs';
import { AiClient } from '../ai.mjs';
import { CodexClient } from '../codex-client.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const HOUR=3600000,DAY=24*HOUR;
const base=resolve(import.meta.dirname,'../../../work/qq-chatbot-tests');
const ownerHash=createHash('sha256').update('alice').digest('hex');
async function fixture(t,options={}){
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'proactive-'));
  const config=await loadConfig(root,{QQ_APP_ID:'123',QQ_APP_SECRET:'test',AI_API_KEY:'test',AI_MODEL:'test',PROACTIVE_ENABLED:'1',PROACTIVE_OWNER_HASH:ownerHash,...options});
  const history=new History(config);await history.save('alice',[{role:'user',content:'我在调试一个登录问题'},{role:'assistant',content:'先检查错误提示。'}]);
  let time=Date.parse('2026-12-05T10:00:00+08:00');const sent=[],calls=[];
  const ai={reply:async(messages,opts)=>{calls.push({messages,opts});return '上次那个登录问题后来解决了吗？不急，空了再聊。';}};
  const qq={sendProactiveText:async(...args)=>{sent.push(args);return {id:'sent'};}};
  const proactive=await new ProactiveChat({config,ai,qq,history,now:()=>time,random:()=>0}).initialize();
  t.after(async()=>{await proactive.stop();assert.ok(!relative(base,root).startsWith('..'));await rm(root,{recursive:true,force:true});});
  return {config,history,proactive,ai,qq,sent,calls,setTime:value=>{time=value;},getTime:()=>time};
}

test('主动聊天只自动绑定预定会话，支持开启/暂停/继续/状态且状态不暴露账号',async t=>{
  const f=await fixture(t),p=f.proactive;
  assert.equal(p.noteIncoming('bob','你好'),false);assert.equal(p.state.ownerId,null);
  assert.equal(p.noteIncoming('alice','你好'),true);assert.equal(p.state.ownerId,'alice');
  assert.equal(p.state.nextDueAt,f.getTime()+0.5*HOUR);
  assert.equal(proactiveCommand('/主动聊天 状态'),'状态');
  assert.match(await p.command('bob','/主动聊天 开启'),/已授权/);
  assert.match(await p.command('alice','/主动聊天 暂停'),/安静/);
  assert.equal(p.state.enabled,false);
  await p.command('alice','/主动聊天 继续');assert.equal(p.state.enabled,true);
  assert.ok(!JSON.stringify(p.status()).includes('alice'));
  const reloaded=await new ProactiveChat({...p}).initialize();assert.equal(reloaded.state.ownerId,'alice');
});

test('显式关闭自动开启后不自动绑定，手动恢复仍服从 QQ 用户白名单',async t=>{
  const f=await fixture(t,{PROACTIVE_ENABLED:'0',PROACTIVE_OWNER_HASH:'',QQ_ALLOWED_OPENIDS:'alice'}),p=f.proactive;
  assert.equal(p.noteIncoming('alice'),false);assert.equal(p.state.ownerId,null);
  assert.match(await p.command('bob','主动聊天 开启'),/已授权/);
  await p.command('alice','主动聊天 开启');assert.equal(p.state.enabled,true);
});

test('默认主动聊天在普通消息上自动绑定一次，其他会话不能接管',async t=>{
  const f=await fixture(t,{PROACTIVE_ENABLED:'',PROACTIVE_OWNER_HASH:''}),p=f.proactive;
  assert.equal(f.config.proactiveEnabled,true);assert.equal(p.status().autoBind,true);
  assert.equal(p.noteIncoming('alice','你好呀'),true);assert.equal(p.state.ownerId,'alice');
  assert.equal(p.noteIncoming('bob','你好'),false);assert.equal(p.state.ownerId,'alice');
  assert.ok(p.state.nextDueAt>f.getTime());await p.writes;
  const reloaded=await new ProactiveChat({...p}).initialize();
  assert.equal(reloaded.state.enabled,true);assert.equal(reloaded.state.ownerId,'alice');await reloaded.stop();
});

test('已有冲浪绑定和唯一白名单可在启动时沿用，用户暂停后不会被恢复',async t=>{
  const f=await fixture(t,{PROACTIVE_OWNER_HASH:''}),p=f.proactive;
  assert.equal(await p.adoptOwner('alice'),true);assert.equal(p.state.ownerId,'alice');
  assert.equal(await p.adoptOwner('bob'),false);
  await p.command('alice','先别主动找我了');assert.equal(p.state.enabled,false);
  const reloaded=await new ProactiveChat({...p}).initialize();
  assert.equal(await reloaded.adoptOwner('alice'),false);assert.equal(reloaded.state.enabled,false);
  assert.match(await reloaded.command('alice','可以主动找我了'),/白天/);assert.equal(reloaded.state.enabled,true);await reloaded.stop();
  const g=await fixture(t,{PROACTIVE_OWNER_HASH:'',QQ_ALLOWED_OPENIDS:'alice'});
  assert.equal(g.proactive.state.ownerId,'alice');assert.ok(g.proactive.state.nextDueAt);
});

test('旧版未绑定的默认关闭迁移为开启，已绑定的暂停在重启后保留',async t=>{
  const f=await fixture(t,{PROACTIVE_OWNER_HASH:''}),p=f.proactive;
  const legacy={...p.state,ownerId:null,enabled:false};await writeFile(p.file,JSON.stringify(legacy));
  const migrated=await new ProactiveChat({...p}).initialize();assert.equal(migrated.state.enabled,true);
  assert.equal(migrated.noteIncoming('alice','普通聊天'),true);await migrated.writes;
  await migrated.command('alice','先别主动找我了');
  const paused=await new ProactiveChat({...p}).initialize();assert.equal(paused.state.enabled,false);assert.equal(paused.state.ownerId,'alice');
  await migrated.stop();await paused.stop();
});

test('定时消息使用真实对话、不启用工具，未回复会逐步放慢并在用户回复后恢复',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice','你好');
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),true);
  assert.equal(f.sent.length,1);assert.equal(f.calls[0].opts.allowTools,false);
  assert.match(f.calls[0].opts.systemContext,/主动问候/);
  assert.match(f.calls[0].messages[0].content,/登录/);
  assert.equal((await f.history.get('alice')).at(-1).content,f.sent[0][1]);
  assert.equal(p.state.nextDueAt-f.getTime(),HOUR);
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),true);assert.equal(p.state.unanswered,2);
  assert.ok(p.state.nextDueAt-f.getTime()>=4*HOUR);
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),true);assert.equal(f.sent.length,3);
  assert.ok(p.state.nextDueAt-f.getTime()>=DAY);
  p.noteIncoming('alice','解决了');assert.equal(p.state.unanswered,0);assert.ok(p.state.nextDueAt);
  assert.equal(p.state.nextDueAt-f.getTime(),0.5*HOUR);
});

test('安静时段、每日上限、掉线时不生成和不发送，按上海日期跨日恢复',async t=>{
  const f=await fixture(t,{PROACTIVE_DAILY_LIMIT:'1'}),p=f.proactive;p.noteIncoming('alice');
  f.setTime(Date.parse('2026-12-05T19:00:00+08:00'));assert.equal(await p.tick(),false);
  f.setTime(Date.parse('2026-12-06T08:59:00+08:00'));assert.equal(await p.tick(),false);
  f.setTime(p.state.nextDueAt);p.canRun=()=>false;assert.equal(await p.tick(),false);
  p.canRun=()=>true;assert.equal(await p.tick(),true);
  f.setTime(Date.parse('2026-12-06T14:00:00+08:00'));assert.equal(await p.tick(),false);
  f.setTime(Date.parse('2026-12-07T09:00:00+08:00'));assert.equal(await p.tick(),true);
});

test('主动权限明确拒绝才回退互动召回，额度按周期保留，普通被动消息ID不会被复用',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');
  f.qq.sendProactiveText=async(...args)=>{f.sent.push(args);if(!args[3].wakeup)throw Object.assign(new Error('denied'),{status:403,code:40034105});return {id:'wake'};};
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),true);
  assert.equal(f.sent.length,2);assert.equal(f.sent[1][3].wakeup,true);
  assert.equal(p.state.mode,'wakeup');assert.deepEqual(p.state.wakeupCycles,[0]);
  f.setTime(Date.parse('2026-12-05T18:00:00+08:00'));assert.equal(await p.tick(),false);
  f.setTime(Date.parse('2026-12-06T11:00:00+08:00'));assert.equal(await p.tick(),true);
  assert.deepEqual(p.state.wakeupCycles,[0,1]);assert.equal(f.sent.length,3);
  const bodies=[];const api=new QqApi(f.config,async(url,options)=>{
    if(url.endsWith('getAppAccessToken'))return Response.json({access_token:'test',expires_in:7200});
    bodies.push(JSON.parse(options.body));return Response.json({id:'ack'});
  });
  await api.sendProactiveText('alice','你好',123,{wakeup:true});
  assert.deepEqual(bodies,[{msg_type:0,content:'你好',msg_seq:123,is_wakeup:true}]);
});

test('拒收和无权限停止发送，不因重启重试；未知发送结果也不在同一轮重发',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');
  f.qq.sendProactiveText=async()=>{throw Object.assign(new Error('private-secret'),{status:403,code:'40054013'});};
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),false);assert.equal(p.state.blocked,true);
  const saved=await readFile(p.file,'utf8');assert.ok(!saved.includes('private-secret'));
  const reloaded=await new ProactiveChat({...p}).initialize();f.setTime(f.getTime()+DAY);
  assert.equal(await reloaded.tick(),false);assert.equal(reloaded.state.blocked,true);
  await p.command('alice','主动聊天 继续');p.state.pendingDelivery={sequence:999,at:f.getTime()};p.state.unanswered=2;p.state.nextDueAt=null;await p.persist();
  const pending=await new ProactiveChat({...p}).initialize();assert.equal(pending.state.pendingDelivery,null);assert.ok(pending.state.nextDueAt>f.getTime());assert.equal(await pending.tick(),false);
});

test('用户在主动生成期间发消息或暂停会取消草稿，连续 tick 不重复生成',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');f.setTime(p.state.nextDueAt);
  let release,entered;const started=new Promise(r=>entered=r);
  f.ai.reply=()=>{entered();return new Promise(r=>release=r);};
  const task=p.tick();await started;const duplicate=p.tick();
  p.noteIncoming('alice','先别打扰我');release('别发这条');await Promise.all([task,duplicate]);
  assert.equal(f.sent.length,0);assert.equal(p.state.enabled,false);
});

test('主动消息与普通聊天按用户队列串行，输入时立即取消草稿，历史不丢失',async t=>{
  const f=await fixture(t),p=f.proactive;let enter,release;
  const entered=new Promise(r=>enter=r);let first=true;
  f.ai.reply=async()=>{if(first){first=false;enter();return new Promise(r=>release=r);}return '好，已经接到你了。';};
  const bot=new ChatBot({config:f.config,history:f.history,ai:f.ai,qq:{...f.qq,sendText:async()=>{}},log:()=>{}});
  bot.proactive=p;p.runExclusive=(user,job)=>bot.runExclusive(user,job);p.canRun=()=>!bot.inflight.size;
  p.noteIncoming('alice');f.setTime(p.state.nextDueAt);const tick=p.tick();await entered;
  const user=bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'a1',author:{user_openid:'alice'},content:'我现在有空了'}});
  release('这条不应该被发送');await Promise.all([tick,user]);
  assert.equal(f.sent.length,0);assert.equal((await f.history.get('alice')).at(-2).content,'我现在有空了');
});

test('工具对主动回合关闭，两种 API 会收到系统级主动指令，Codex 不挂载 MCP',async t=>{
  const f=await fixture(t);let requests=0;
  for(const style of ['responses','chat-completions']){
    const c={...f.config,aiStyle:style};
    const ai=new AiClient(c,async(_url,options)=>{const body=JSON.parse(options.body);requests++;
      assert.match(style==='responses'?body.instructions:body.messages[0].content,/主动问候专用/);assert.equal(body.tools,undefined);
      return Response.json(style==='responses'?{output:[{type:'message',content:[{type:'output_text',text:'你好'}]}]}:{choices:[{message:{content:'你好'}}]});
    },{begin:async()=>{throw new Error('不应该提供媒体权限');}});
    assert.equal(await ai.reply([{role:'user',content:'你好'}],{allowTools:false,systemContext:'主动问候专用'}),'你好');
  }
  let input='',args=[];
  const ai=new CodexClient(f.config,(_cmd,argv)=>{
    args=argv;const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>true;
    child.stdin.on('data',chunk=>input+=chunk);child.stdin.on('finish',()=>setImmediate(()=>{
      child.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'你好'}})+'\n'+JSON.stringify({type:'turn.completed'})+'\n');child.emit('close',0);
    }));return child;
  },{begin:async()=>{throw new Error('不应该提供工具');}});
  assert.equal(await ai.reply([{role:'user',content:'你好'}],{allowTools:false,systemContext:'主动问候专用'}),'你好');
  assert.match(input,/主动问候专用/);assert.ok(!args.join(' ').includes('mcp_servers.qq_tools.url'));assert.equal(requests,2);
});

test('连续 assistant 主动消息按完整用户话题裁剪，模型跳过时不占用发送额度',async t=>{
  const f=await fixture(t,{HISTORY_TURNS:'1'}),p=f.proactive;
  await f.history.save('alice',[{role:'user',content:'旧问题'},{role:'assistant',content:'答复'},{role:'assistant',content:'主动问候'},{role:'user',content:'新问题'},{role:'assistant',content:'新答复'}]);
  assert.deepEqual((await f.history.get('alice')).map(m=>m.content),['新问题','新答复']);
  p.noteIncoming('alice');f.setTime(p.state.nextDueAt);f.ai.reply=async()=>'[SKIP]';
  assert.equal(await p.tick(),false);assert.equal(p.state.dailyCount,0);assert.equal(p.state.unanswered,0);
});

test('排队后收到新消息会重新核对发送时间，不生成过期主动草稿',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');f.setTime(p.state.nextDueAt);
  let dispatch,release;
  p.runExclusive=(_user,job)=>new Promise(resolve=>{dispatch=job;release=resolve;});
  const task=p.tick();p.noteIncoming('alice','刚回来');
  release(await dispatch());assert.equal(await task,false);
  assert.equal(f.calls.length,0);assert.equal(f.sent.length,0);
});

test('生成失败若发生在用户暂停后，不覆盖暂停和新一轮时间安排',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');f.setTime(p.state.nextDueAt);
  let reject,enter;const entered=new Promise(resolve=>enter=resolve);
  f.ai.reply=()=>{enter();return new Promise((_resolve,fail)=>reject=fail);};
  const task=p.tick();await entered;await p.command('alice','主动聊天 暂停');reject(new Error('model_failed'));
  assert.equal(await task,false);assert.equal(p.state.enabled,false);assert.equal(p.state.nextDueAt,null);assert.equal(p.state.lastError,null);
});

test('QQ 已确认发送后，本地保存失败也不改成发送失败或触发重发',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');await p.writes;
  const persist=p.persist.bind(p);let saves=0;
  p.persist=async()=>{if(++saves===2)throw new Error('disk_failed');return persist();};
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),true);
  assert.equal(p.state.sent,1);assert.equal(p.state.lastError,null);assert.equal(f.sent.length,1);
  assert.equal(await p.tick(),false);assert.equal(f.sent.length,1);
  assert.equal((await f.history.get('alice')).at(-1).content,f.sent[0][1]);
});

test('QQ HTTP 200 但没有成功消息ID时不得认为发送成功，也不得回传原始响应正文',async t=>{
  const f=await fixture(t);let response={code:40034105,message:'private-provider-text'};
  const api=new QqApi(f.config,async url=>url.endsWith('getAppAccessToken')?Response.json({access_token:'test',expires_in:7200}):Response.json(response));
  await assert.rejects(api.sendProactiveText('alice','你好',1),error=>error.code==='40034105'&&!error.message.includes('private-provider-text'));
  response={};await assert.rejects(api.sendProactiveText('alice','你好',2),error=>error.code==='missing_message_id');
});

test('19:00 准时停止主动发送，晚间到期任务延后且普通聊天仍然回复',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');
  assert.equal(p.quiet(Date.parse('2026-12-05T18:59:59+08:00')),false);
  assert.equal(p.quiet(Date.parse('2026-12-05T19:00:00+08:00')),true);
  assert.equal(p.quiet(Date.parse('2026-12-06T08:59:59+08:00')),true);
  assert.equal(p.quiet(Date.parse('2026-12-06T09:00:00+08:00')),false);
  f.setTime(Date.parse('2026-12-05T19:00:00+08:00'));assert.equal(await p.tick(),false);
  assert.equal(f.calls.length,0);assert.equal(f.sent.length,0);
  assert.equal(p.state.nextDueAt,Date.parse('2026-12-06T09:15:00+08:00'));
  const replies=[];const bot=new ChatBot({config:f.config,history:f.history,ai:f.ai,qq:{sendText:async(...args)=>replies.push(args)},log:()=>{}});bot.proactive=p;
  await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'evening-user',author:{user_openid:'alice'},content:'我想聊两句'}});
  assert.equal(replies.length,1);assert.equal(f.sent.length,0);assert.equal(p.quiet(p.state.nextDueAt),false);
});

test('18:59 开始生成但到 19:00 才完成时丢弃主动草稿',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');
  f.setTime(Date.parse('2026-12-05T18:59:59+08:00'));
  f.ai.reply=async()=>{f.setTime(Date.parse('2026-12-05T19:00:00+08:00'));return '这条不该在晚上发';};
  assert.equal(await p.tick(),false);assert.equal(f.sent.length,0);assert.equal(p.state.dailyCount,0);
});

test('默认不限制每日三次、随机间隔可变化，明确配置的每日上限继续生效',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');
  p.state.day=p.day(f.getTime());p.state.dailyCount=3;
  assert.equal(p.status().dailyLimit,0);assert.equal(p.status().quietHours,'19:00-09:00');
  const base=f.getTime();p.random=()=>0;assert.equal(p.schedule(base)-base,30*60000);
  p.random=()=>1;assert.equal(p.schedule(base)-base,120*60000);
  f.setTime(p.state.nextDueAt);assert.equal(await p.tick(),true);assert.equal(p.state.dailyCount,4);
  assert.match(await p.command('alice','主动聊天 状态'),/不固定每日次数/);
});

test('旧版安排升级保留绑定与暂停，连续未回复的放慢状态在重启后保留',async t=>{
  const f=await fixture(t),p=f.proactive;p.noteIncoming('alice');await p.writes;
  const saved={...p.state};delete saved.schedulePolicy;saved.unanswered=2;saved.nextDueAt=null;
  await writeFile(p.file,JSON.stringify(saved));
  const migrated=await new ProactiveChat({...p}).initialize();assert.equal(migrated.state.ownerId,'alice');assert.equal(migrated.state.enabled,true);assert.ok(migrated.state.nextDueAt>f.getTime());assert.equal(migrated.quiet(migrated.state.nextDueAt),false);
  saved.enabled=false;await writeFile(p.file,JSON.stringify(saved));
  const paused=await new ProactiveChat({...p}).initialize();assert.equal(paused.state.enabled,false);assert.equal(paused.state.nextDueAt,null);
  migrated.state.unanswered=3;await migrated.persist();const reloaded=await new ProactiveChat({...p}).initialize();assert.equal(reloaded.state.unanswered,3);
});
