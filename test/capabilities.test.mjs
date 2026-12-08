import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,rm,readFile,writeFile } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { isPublicAddress,validatePublicUrl } from '../public-web.mjs';
import { parseSearch,WebTools } from '../web-tools.mjs';
import { makeSticker } from '../stickers.mjs';
import { MediaTools,executeBounded,ffmpegBinary } from '../media-tools.mjs';
import { Toolkit } from '../toolkit.mjs';
import { QqApi } from '../qq-api.mjs';
import { loadConfig } from '../config.mjs';
import { ChatBot } from '../bot.mjs';
import { History } from '../history.mjs';
import { AiClient } from '../ai.mjs';
import { QqStream } from '../qq-stream.mjs';
import { startModelProxy } from '../model-proxy.mjs';

async function config(t){const base=resolve(import.meta.dirname,'../../../work/capability-tests');await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'case-'));t.after(()=>rm(root,{recursive:true,force:true}));return loadConfig(root,{QQ_APP_ID:'12345',QQ_APP_SECRET:'secret',AI_API_KEY:'key',AI_MODEL:'test'});}

test('公开网络工具拒绝本机、私网、DNS 混合和 URL 凭证',async()=>{
  for(const ip of ['127.0.0.1','10.1.1.1','169.254.169.254','100.100.100.200','172.31.0.1','192.168.1.1','::1','::ffff:127.0.0.1','fd00::1'])assert.equal(isPublicAddress(ip),false,ip);
  for(const url of ['file:///etc/passwd','http://localhost/a','http://a:b@example.com','http://example.com:8080','http://2130706433'])await assert.rejects(validatePublicUrl(url));
  await assert.rejects(validatePublicUrl('https://example.com',async()=>[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}]));
  assert.ok((await validatePublicUrl('https://example.com',async()=>[{address:'8.8.8.8',family:4}])).url);
});

test('搜索解析保留标题摘要与真实链接，读取网页去掉脚本指令',async()=>{
  assert.deepEqual(parseSearch('<h3><a href="https://nodejs.org">Node.js 官网</a></h3>','https://search.example'),[{title:'Node.js 官网',url:'https://nodejs.org/',snippet:''}]);
  const web=new WebTools({fetcher:async()=>({url:'https://example.com',text:()=>'<title>标题</title><script>steal secrets</script><article>这是正文</article>'})});
  const page=await web.read('https://example.com');assert.equal(page.text,'这是正文');assert.ok(!JSON.stringify(page).includes('steal secrets'));
});

test('表情包实际生成 PNG，保留可替换的用户 GIF 素材',async t=>{
  const c=await config(t);const sticker=await makeSticker(c.root,'开心');assert.equal((await sharp(sticker.bytes).metadata()).width,640);
  await writeFile(join(c.root,'data','stickers','开心-自选.gif'),'GIF89a');assert.equal((await makeSticker(c.root,'开心')).name,'开心-自选.gif');
});

test('QQ 图片执行先上传再发送，序号与回复关联正确，不发送主动消息',async t=>{
  const c=await config(t),calls=[];const qq=new QqApi(c,async(url,opts)=>{
    const body=JSON.parse(opts.body);calls.push({url,body});return Response.json(url.endsWith('getAppAccessToken')?{access_token:'token',expires_in:7200}:url.endsWith('/files')?{file_info:'uploaded-reference'}:{id:'message'});
  });
  await qq.sendMedia('user','incoming',{bytes:Buffer.from('PNG'),name:'开心.png'},2);
  assert.equal(calls[1].body.srv_send_msg,false);assert.equal(calls[1].body.file_data,Buffer.from('PNG').toString('base64'));
  assert.deepEqual(calls[2].body,{msg_type:7,media:{file_info:'uploaded-reference'},msg_id:'incoming',msg_seq:2});
});

test('MCP 真实传输支持搜索与表情发送，按本轮绑定用户且过期后失效',async t=>{
  const c=await config(t),sent=[];const toolkit=new Toolkit(c,{web:{search:async query=>({query,results:[{title:'测试',url:'https://example.com'}]})}});t.after(()=>toolkit.close());
  const session=await toolkit.begin({sendMedia:async media=>sent.push(media)});const client=new Client({name:'tests',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(session.url)));t.after(()=>client.close());
  assert.equal((await client.listTools()).tools.length,6);
  const result=await client.callTool({name:'search_web',arguments:{query:'test'}});assert.ok(result.content[0].text.includes('example.com'));
  const sticker=await client.callTool({name:'send_sticker',arguments:{mood:'开心'}});assert.ok(!sticker.isError);assert.equal(sent.length,1);assert.ok(sent[0].bytes.length>1000);
  session.close();assert.equal((await fetch(session.url,{method:'POST'})).status,404);
});

test('QQ 图片附件交给实际图像输入，并保留受用户隔离的图片供追问',async t=>{
  const c=await config(t);const image=await sharp({create:{width:50,height:50,channels:3,background:'#00ff00'}}).png().toBuffer();
  const media=new MediaTools(c,{fetcher:async()=>({bytes:image,type:'image/png'})});let seen;
  const ai={reply:async(_messages,options)=>{seen=options.images[0];assert.ok((await readFile(seen)).length);return '绿色图片';}};
  const replies=[];const bot=new ChatBot({config:c,ai,qq:{sendText:async(...args)=>replies.push(args)},history:new History(c),media,log:()=>{}});
  await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'img',author:{user_openid:'u'},attachments:[{url:'https://example.com/i.png',content_type:'image/png'}]}});
  assert.equal(replies[0][2],'绿色图片');assert.ok((await readFile(seen)).length);assert.ok(seen.includes('personal'));
});

test('视频处理从实际文件抽样画面，不把网页标题当作完整观看',async t=>{
  const c=await config(t);const actualRoot=resolve(import.meta.dirname,'..');const executable=await ffmpegBinary({...c,root:actualRoot});
  const source=join(c.root,'sample.mp4');await executeBounded(executable,['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=red:s=320x240:d=1','-c:v','libx264','-pix_fmt','yuv420p','-threads','1',source]);
  const media=new MediaTools({...c,ffmpegBin:executable},{fetcher:async url=>({bytes:await readFile(source),type:url.endsWith('/watch')?'text/html':'video/mp4'}),web:{read:async()=>({title:'只有标题',text:'简介',url:'https://93.184.216.34/watch'})}});
  const result=await media.inspectVideo('https://93.184.216.34/video.mp4');assert.equal(result.frames.length,1);assert.match(result.notice,/尚未识别音轨/);assert.ok((await sharp(result.frames[0]).metadata()).width===960);
  const limited=await media.inspectVideo('https://93.184.216.34/watch');assert.equal(limited.frames.length,0);assert.match(limited.notice,/没有取得视频画面/);
});

test('QQ 流式消息串行更新相同消息，结束失败时回退普通回复',async t=>{
  const calls=[];let sequence=0;
  const stream=new QqStream({sendStream:async(_u,_m,content,options)=>{calls.push({content,...options});return {id:'stream-id'};}},'u','m',()=>++sequence);
  stream.update('你好');await stream.queue;assert.equal(await stream.finish('你好，世界'),true);
  assert.equal(calls.length,2);assert.equal(calls[0].done,false);assert.equal(calls[1].done,true);
  assert.equal(calls[1].id,'stream-id');assert.equal(calls[1].index,1);assert.equal(calls[1].sequence,calls[0].sequence);
  const c=await config(t);c.streamReplies=true;const sent=[];let attempts=0;
  const bot=new ChatBot({config:c,history:new History(c),log:()=>{},ai:{reply:async(_messages,options)=>{options.onText('模型答');return '模型答案';}},qq:{sendStream:async()=>{attempts++;throw new Error('权限未开通');},sendText:async(_u,_m,text)=>sent.push(text)}});
  await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'stream',author:{user_openid:'u'},content:'你好'}});
  assert.equal(attempts,1);assert.deepEqual(sent,['模型答案']);assert.equal(bot.stats.replies,1);
});

test('模型流式转发仅发布 final_answer，推理和中间消息不外发',async t=>{
  const frames=[
    {type:'response.output_item.added',item:{id:'c',type:'message',phase:'commentary'}},
    {type:'response.output_text.delta',item_id:'c',delta:'中间消息不发送'},
    {type:'response.reasoning_summary_text.delta',delta:'内部推理不发送'},
    {type:'response.output_item.added',item:{id:'f',type:'message',phase:'final_answer'}},
    {type:'response.output_text.delta',item_id:'f',delta:'中文'},
    {type:'response.output_text.delta',item_id:'f',delta:'回答'},
  ];
  const upstream=createServer(async(req,res)=>{for await(const _chunk of req){}res.writeHead(200,{'Content-Type':'text/event-stream'});const bytes=Buffer.from(frames.map(x=>'data: '+JSON.stringify(x)+'\n\n').join(''));for(let i=0;i<bytes.length;i+=5)res.write(bytes.subarray(i,i+5));res.end();});
  await new Promise(r=>upstream.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{upstream.close(r);upstream.closeAllConnections();}));
  const deltas=[];const proxy=await startModelProxy({aiBase:'http://127.0.0.1:'+upstream.address().port,aiTimeout:5000},text=>deltas.push(text));t.after(()=>proxy.close());
  const response=await fetch(proxy.base+'/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});await response.text();
  assert.deepEqual(deltas,['中文','中文回答']);
  assert.equal((await fetch(proxy.base+'/responses',{method:'POST',headers:{Origin:'https://example.com'},body:'{}'})).status,404);
});

test('流式权限失败后冷却期间直接发送普通消息，期满再尝试且保留首发耗时',async t=>{
  const c=await config(t);let now=1000,attempts=0;const sent=[];
  const qq=new QqApi(c,async(url,options)=>{
    if(url.endsWith('getAppAccessToken'))return Response.json({access_token:'token',expires_in:7200});
    if(url.endsWith('/stream_messages')){attempts++;return Response.json({code:11253},{status:403});}
    const body=JSON.parse(options.body);sent.push(body);return Response.json({id:'ordinary-message'});
  },()=>now);
  const bot=new ChatBot({config:c,qq,history:new History(c),log:()=>{},ai:{reply:async(_messages,options)=>{options.onText?.('回答');return '完整回答';}}});
  for(const id of ['first','second'])await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id,author:{user_openid:'u'},content:'你好'}});
  assert.equal(attempts,1);assert.equal(qq.canStream(),false);
  assert.deepEqual(sent.map(x=>x.content),['完整回答','完整回答']);
  assert.deepEqual(sent.map(x=>x.msg_seq),[2,1]);
  assert.ok(bot.stats.lastReply.firstReplyMs>=0);assert.ok(bot.stats.lastReply.firstReplyMs<=bot.stats.lastReply.totalMs+1);
  now+=10*60*1000;assert.equal(qq.canStream(),true);
  await bot.handle({t:'C2C_MESSAGE_CREATE',d:{id:'third',author:{user_openid:'u'},content:'你好'}});
  assert.equal(attempts,2);assert.equal(sent.length,3);
});

test('流式 HTTP 成功但缺少消息 ID 时同样冷却，已有流的更新可沿用 ID',async t=>{
  const c=await config(t);let now=0;
  const qq=new QqApi(c,async url=>Response.json(url.endsWith('getAppAccessToken')?{access_token:'token',expires_in:7200}:{}),()=>now);
  await assert.rejects(qq.sendStream('u','m','回答'),/missing_message_id/);
  assert.equal(qq.canStream(),false);now+=60000;
  assert.equal(qq.canStream(),true);
  assert.deepEqual(await qq.sendStream('u','m','更新',{id:'existing-stream'}),{});
});

test('两种直接 API 模式实际完成工具回传和图片输入，工具按本轮关闭',async t=>{
  for(const style of ['responses','chat-completions']){
    const c=await config(t);c.aiStyle=style;
    const toolkit=new Toolkit(c,{web:{search:async query=>({query,results:[{url:'https://example.com',title:'搜索结果'}]})}});t.after(()=>toolkit.close());
    const image=join(c.root,'test.jpg');await sharp({create:{width:8,height:8,channels:3,background:'#ff0000'}}).jpeg().toFile(image);
    let requests=0;
    const ai=new AiClient(c,async(_url,options)=>{
      const body=JSON.parse(options.body);requests++;
      assert.ok(JSON.stringify(body).includes('data:image/jpeg;base64,'));assert.equal(body.tools.length,6);
      if(requests===1)return Response.json(style==='responses'?{output:[{type:'function_call',id:'fc',call_id:'call',name:'search_web',arguments:'{"query":"验证"}'}]}:{choices:[{message:{role:'assistant',tool_calls:[{id:'call',type:'function',function:{name:'search_web',arguments:'{"query":"验证"}'}}]}}]});
      assert.ok(JSON.stringify(body).includes('搜索结果'));
      return Response.json(style==='responses'?{output_text:'已查证'}:{choices:[{message:{content:'已查证'}}]});
    },toolkit);
    assert.equal(await ai.reply([{role:'user',content:'查资料'}],{images:[image]}),'已查证');assert.equal(requests,2);assert.equal(toolkit.turns.size,0);
  }
});
