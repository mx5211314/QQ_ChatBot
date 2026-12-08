import { helpMenu, isHelpMenu } from './help-menu.mjs';
import { QqStream } from './qq-stream.mjs';
import { conversationContext } from './persona.mjs';
import { CompanionMemory, companionCommand, isContinuation } from './companion-memory.mjs';
import { replyPage } from './reply-pages.mjs';
import { proactiveCommand } from './proactive.mjs';
import { surfCommand } from './idle-surf.mjs';
import { PersonalHub } from './personal-hub.mjs';
import { personalCommand, featureCommand } from './personal-commands.mjs';
import { ReminderService } from './reminders.mjs';
import { SpeechService } from './speech.mjs';
import { MediaAssistant } from './media-assistant.mjs';
import { DouyinDrafts } from './douyin-drafts.mjs';
import { readFile } from 'node:fs/promises';
import { CompanionLife } from './companion-life.mjs';
import { chatRoute } from './chat-route.mjs';
import { lifeCommand } from './life-commands.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ReadingRoom } from './reading-room.mjs';
import { ensureWorld, patchWorld, gameContext, commitWorld } from './game-world.mjs';
import {DailyDesk} from './daily-desk.mjs';
import {ContentStudio} from './content-studio.mjs';
import {EncryptedBackup} from './encrypted-backup.mjs';
import {DouyinH5} from './douyin-h5.mjs';
import {DouyinEvents} from './douyin-events.mjs';
export { splitReply } from './reply-pages.mjs';

function mergeable(message) {
  const text = typeof message.content === 'string' ? message.content.trim() : '';
  return Boolean(text && text.length <= 4000 && !message.attachments?.length && !lifeCommand(text) && !featureCommand(text) && !companionCommand(text) && !proactiveCommand(text) && !surfCommand(text) && !isContinuation(text) &&
    !isHelpMenu(text) && !/^(?:\/|状态$|清空记忆$|清除记忆$|新对话$|主动聊天|冲浪|先别|别主动|别自己|可以主动|可以自己|不要主动)/u.test(text));
}

export class ChatBot {
  constructor({ config, ai, qq, history, media, companion, hub, speech, assistant, log = console.log }) {
    Object.assign(this, { config, ai, history, media, log });
    this.defaultQq=qq;this.transports=new AsyncLocalStorage();
    this.jobs = new Map(); this.inflight = new Map(); this.seen = new Map();
    this.companion = companion || new CompanionMemory(config, { log });
    this.hub=hub||new PersonalHub(config);this.speech=speech||new SpeechService(config);
    this.assistant=assistant||new MediaAssistant({config,hub:this.hub,speech:this.speech,media,fetcher:media?.fetcher});
    if(media)media.speech=this.speech;
    this.douyin=new DouyinDrafts({config,hub:this.hub});
    this.studio=new ContentStudio(this);this.encryptedBackups=new EncryptedBackup(this);
    this.douyinH5=new DouyinH5(this);this.douyinEvents=new DouyinEvents(this);
    this.life=new CompanionLife({hub:this.hub,companion:this.companion});
    this.reading=new ReadingRoom({hub:this.hub});
    this.desk=new DailyDesk(this);this.hub.undoBlobs=user=>this.desk.protectedBlobs(user);this.hub.onClear=user=>{this.desk.undoSlots.delete(user);this.desk.quizzes.delete(user);this.desk.pendingLedger.delete(user);};
    this.reminders=new ReminderService({config,hub:this.hub,qq,runExclusive:(user,action)=>this.runExclusive(user,action),log});
    this.active=new Map();
    this.batches = new Map();
    this.lastModelStatus = '';
    this.stats = { replies: 0, modelFailures: 0, mergedMessages: 0, continuations: 0, lastReply: null };
  }

  get qq(){return this.transports.getStore()||this.defaultQq;}
  withTransport(transport,action){return this.transports.run(transport,action);}

  handle(payload) {
    if (payload.t !== 'C2C_MESSAGE_CREATE' || payload.d?.author?.bot) return Promise.resolve();
    let message = {...payload.d};
    const userId = message.author?.user_openid || message.author?.id;
    if (!userId || !message.id) return Promise.resolve();
    if (this.config.allowedUsers.size && !this.config.allowedUsers.has(userId)) return Promise.resolve();
    const ext = Array.isArray(message.message_scene?.ext) ? message.message_scene.ext : [];
    const index = ext.find(item => typeof item === 'string' && item.startsWith('msg_idx=')) || message.msg_seq || '';
    const key = userId + ':' + message.id + ':' + index;
    if (this.inflight.has(key)) return this.inflight.get(key);
    if (this.seen.has(key)) return Promise.resolve();
    const active=this.active.get(userId),incoming=String(message.content||'').trim();
    const stop=/^(?:停止|停一下|别回了|停止回答|停止生成|取消回答)[。！!]?$/u.test(incoming);
    const menuRequest=isHelpMenu(incoming);
    const correcting=menuRequest||/^(?:等等|等下|等一下|我说错了|补充|改一下|更正|不是这个意思|换个话题|新对话|切换话题|切回)/u.test(incoming);
    if(active&&(stop||correcting)){
      if(!stop&&!menuRequest&&!featureCommand(incoming)){message.sourceTexts=[...active.sourceTexts,incoming];message.content=message.sourceTexts.join('\n');if(!message.attachments?.length)message.attachments=active.attachments;}
      active.controller.abort();this.stats.interrupted=(this.stats.interrupted||0)+1;
    }
    if(stop)message.cancelOnly=true;
    this.proactive?.noteIncoming(userId,message.content);
    this.surf?.noteIncoming(userId,message.content);
    const receivedAt = performance.now();
    const eligible = message.channel!=='web'&&!stop&&!this.hub.users.get(userId)?.desk?.shortcuts.some(x=>x.name===incoming)&&(this.config.chatMergeMs ?? 450) > 0 && mergeable(message);
    let batch = this.batches.get(userId);
    if (batch && eligible && batch.messages.reduce((n, m) => n + m.content.length, 0) + message.content.length <= 7000) {
      batch.messages.push(message); batch.keys.push(key); this.inflight.set(key, batch.task); this.stats.mergedMessages++;
      batch.arm(); return batch.task;
    }
    if (batch) {if(stop)batch.cancelled=true;batch.flush();}
    const previous = this.jobs.get(userId) || Promise.resolve();
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    batch = { messages: [message], keys: [key], receivedAt, timer: null, deadline: Date.now() + Math.min(1800, (this.config.chatMergeMs ?? 450)*3) };
    batch.flush = () => { clearTimeout(batch.timer); if (this.batches.get(userId) === batch) this.batches.delete(userId); release(); };
    batch.arm = () => { clearTimeout(batch.timer); batch.timer = setTimeout(batch.flush, Math.max(0, Math.min(this.config.chatMergeMs ?? 450, batch.deadline - Date.now()))); };
    if (eligible) { this.batches.set(userId, batch); batch.arm(); } else release();
    const task = previous.catch(() => {}).then(async () => {
      await ready;
      if(batch.cancelled)return;
      const last = batch.messages.at(-1);
      const combined = batch.messages.length > 1 ? { ...last, content: batch.messages.map(m => m.content.trim()).join('\n'), sourceTexts: batch.messages.map(m => m.content.trim()), batchCount: batch.messages.length } : last;
      try{await this.process(userId,combined,receivedAt);}catch(error){if(error.name!=='AbortError')throw error;}
      finally{
        if(this.active.get(userId)?.messageId===combined.id)this.active.delete(userId);
        try{await this.proactive?.afterReply(userId);}catch{this.log('主动联系状态保存失败，请检查本地 data 目录。');}
        try{await this.surf?.afterReply(userId);}catch{this.log('自主冲浪状态保存失败，请检查本地 data 目录。');}
      }
    }).then(() => {
      for (const id of batch.keys) this.seen.set(id, Date.now());
      for (const [id, time] of this.seen) {
        if (this.seen.size > 10000 || time < Date.now() - 65 * 60 * 1000) this.seen.delete(id);
        else break;
      }
    }).finally(() => {
      for (const id of batch.keys) this.inflight.delete(id);
      if (this.jobs.get(userId) === task) this.jobs.delete(userId);
    });
    batch.task = task; this.inflight.set(key, task); this.jobs.set(userId, task);
    return task;
  }

  async send(userId, messageId, answer, startSequence=1, maxParts=4) {
    let firstSentAt=null;
    const page = replyPage(answer,1800,maxParts);
    for (const [index, chunk] of page.parts.entries()) {
      await this.qq.sendText(userId, messageId, chunk, index + startSequence);
      firstSentAt??=performance.now();
    }
    return { ...page, firstSentAt };
  }

  runExclusive(userId,action){
    const previous=this.jobs.get(userId)||Promise.resolve();
    const task=previous.catch(()=>{}).then(action).finally(()=>{if(this.jobs.get(userId)===task)this.jobs.delete(userId);});
    this.jobs.set(userId,task);return task;
  }

  async process(userId, message, receivedAt = performance.now()) {
    const processingAt = performance.now();
    let text = typeof message.content === 'string' ? message.content.trim() : '';
    const state=await this.hub.get(userId);this.history.setTopic?.(userId,state.topic);
    if(message.cancelOnly){state.pending=null;await this.hub.save(userId);await this.companion.continuation(userId,'');await this.send(userId,message.id,'好，先停在这里。');return;}
    const menu = helpMenu(text);
    if(menu){await this.send(userId,message.id,menu);return;}
    const attachments=(Array.isArray(message.attachments)?message.attachments:[]).filter(a=>typeof a.url==='string').map(a=>({...a,url:a.url.startsWith('//')?'https:'+a.url:a.url}));
    if (!text&&!attachments.length) {
      await this.send(userId, message.id, '请发文字、图片或视频链接；QQ 没有把这条消息的可读取内容传给机器人。'); return;
    }
    const command = text.toLowerCase();
    if(attachments.length&&/^(?:收藏这|帮我收藏)/u.test(text)&&this.media)await this.assistant.prepare(userId,attachments,text);
    let featureReply;
    try{featureReply=/^撤销(?:刚才的操作)?$/u.test(text)?await this.desk.undo(userId):/^发布草稿[：:]?\s*\d+$/u.test(text)?await personalCommand(this,userId,text,message):await this.desk.undoable(userId,()=>personalCommand(this,userId,text,message));}catch(error){featureReply=safeError(error);}
    if(featureReply!==null&&featureReply!==undefined){await this.send(userId,message.id,featureReply);return;}
    const personalReply = await this.desk.undoable(userId,()=>this.companion.command(userId, text));
    if (personalReply) {
      const page = await this.send(userId,message.id,personalReply);
      await this.companion.continuation(userId,page.remainder); return;
    }
    if (isContinuation(text)||text==='确认重发') {
      if(state.pending){await this.resumePending(userId,message,text);return;}
      const pending = await this.companion.continuation(userId);
      if (pending) {
        const page = await this.send(userId,message.id,pending);
        await this.companion.continuation(userId,page.remainder); this.stats.continuations++;
        try { if(!['game','reading'].includes(state.continuationKind)){const history = await this.history.get(userId); await this.history.save(userId,[...history,{role:'user',content:text},{role:'assistant',content:page.delivered}]);} }
        catch { this.log('续发内容已发送，但聊天记录保存失败。'); }
        return;
      }
    }
    const surfReply=await this.surf?.command(userId,text);
    if(surfReply){await this.send(userId,message.id,surfReply);return;}
    const proactiveReply=await this.proactive?.command(userId,text);
    if(proactiveReply){await this.send(userId,message.id,proactiveReply);return;}
    if (['/status', '状态'].includes(command)) {
      const timing = this.stats.lastReply;
      const personal = await this.companion.status(userId);
      const p=this.proactive?.status();
      const proactiveStatus=p?'\n主动联系：'+(p.blocked?'QQ 权限或额度受限':!p.enabled?'已暂停':!p.bound?(p.autoBind?'默认开启，正常聊天后自动绑定':'等待开启'):p.unanswered>=2?'已开启，未回复时逐渐放慢':p.mode==='wakeup'?'已开启，使用平台互动召回':p.mode==='active'?'已开启，主动发送已验证':'已开启，待实际验证发送权限')+'；19:00 到次日 09:00 不主动打扰':'';
      const surf=this.surf?.status();
      const surfStatus=surf?'\n自主冲浪：'+(!surf.available?'工具已关闭':!surf.enabled?'已暂停':!surf.bound?'待绑定':surf.running?'正在逛':'空闲时会逛')+'；收藏 '+surf.stickers+' 张表情、'+surf.notes+' 条摘录':'';
      const resource = proactiveStatus+surfStatus+'\n长期记忆：'+(personal.enabled?personal.notes+' 条':'已暂停')+'；自动表情：'+(personal.autoStickers?'开启':'暂停')+'\n服务内存：约 ' + Math.round(process.memoryUsage().rss / 1048576) + ' MB（不含 Codex 子进程）' + (timing ? '\n上次回复：' + (timing.totalMs / 1000).toFixed(1) + ' 秒，其中模型调用 ' + (timing.modelMs / 1000).toFixed(1) + ' 秒' : '');
      await this.send(userId, message.id, 'QQ 单聊连接正常。\n模型：' + this.config.aiModel + '\n调用方式：' + (this.config.aiBackend === 'codex' ? '本机 Codex 客户端' : '模型 API') + '\n能力：'+(this.config.toolsEnabled?'联网搜索、网页、图片、表情包、公开视频抽样':'文字聊天')+'\n记忆：最近 ' + this.config.historyTurns + ' 轮' + (this.config.saveHistory ? '，保存在本机' : '，仅当前运行期间') + '\n' + (this.lastModelStatus || '模型状态：本次启动后尚未调用。') + resource);
      return;
    }
    if (['/reset', '清空记忆', '清除记忆', '清空所有记忆'].includes(command)) {
      for(const topic of state.topics)await this.history.clear(userId,topic);
      await this.companion.clear(userId);
      await this.hub.clear(userId);
      await this.send(userId, message.id, '已清空聊天记录、长期记忆和未发完的内容，可以开始新话题了。'); return;
    }
    if (text.length > 8000) {
      await this.send(userId, message.id, '这条消息太长了，请分成每条 8000 字以内再发送。'); return;
    }
    let answer;
    let previous;
    let modelStarted;
    let staged;
    let sentPage;
    let sequence=0;
    let passiveMessages=0;
    let playing=false,readingContext='',readingId=null,gameDraft=null,gameBaseRevision=null;
    const controller=new AbortController(),active={controller,committed:false,sourceTexts:message.sourceTexts||[text],attachments,messageId:message.id};this.active.set(userId,active);
    const nextSequence=()=>{active.committed=true;return ++sequence;};
    const stream=this.config.streamReplies&&this.qq.sendStream&&this.qq.canStream?.()!==false?new QqStream(this.qq,userId,message.id,nextSequence):null;
    controller.signal.addEventListener('abort',()=>{if(stream)stream.failed=true;},{once:true});
    const pageParts=()=>Math.max(1,Math.min(stream?3:4,4-passiveMessages));
    try {
      previous = await this.history.get(userId);
      playing=Boolean(state.game?.active&&['story','adventure'].includes(state.game.type));
      readingContext=playing?'':await this.reading.context(userId);
      if(readingContext){previous=await this.reading.history(userId);readingId=(await this.reading.state(userId)).activeId;}
      if(playing){gameDraft=structuredClone(ensureWorld(state.game));gameBaseRevision=gameDraft.revision;previous=(state.game.turns||[]).flatMap(x=>[{role:'user',content:x.user},{role:'assistant',content:x.assistant}]);}
      await this.companion.observe(userId,playing||readingContext?[]:message.sourceTexts || [text]);
      const preferences=await this.companion.status(userId);
      if(preferences.enabled&&!playing&&!readingContext)for(const part of message.sourceTexts||[text])await this.hub.observe(userId,part);
      const stickerPolicy = await this.companion.stickerPolicy(userId,text);
      let images=[];
      let attachmentContext='';
      if(this.media&&this.assistant){
        staged=await this.assistant.prepare(userId,attachments,text,{signal:controller.signal,includeDocuments:!readingContext});images=staged.images;attachmentContext=staged.context;
        text||=images.length?'请帮我看看图片。':'请分析用户发来的附件或语音。';
        if(staged.transcript)text+='\n[用户语音实际转写]\n'+staged.transcript;
        if(attachments.some(a=>a.filename))text+='\n[本轮附件名称：'+attachments.filter(a=>a.filename).map(a=>a.filename).join('、')+']';
      }else if(attachments.length){
        if(!this.media)throw new Error('当前运行未加载附件处理模块。');
        const imageItems=attachments.filter(a=>a.content_type?.startsWith('image/')||/\.(png|jpe?g|gif|webp)(?:[?#]|$)/i.test(a.url));
        if(imageItems.length){staged=await this.media.stageImages(imageItems);images=staged.files;}
        const other=attachments.filter(a=>!imageItems.includes(a)).slice(0,2);
        text||=images.length?'请帮我看看这张图片。':'请分析我发来的附件。';
        if(images.length)text+='\n[本轮附有 '+images.length+' 张真实图片，仅本轮可见；历史中的图片标记不代表图片仍在。]';
        if(other.length)text+='\n[附件链接]\n'+other.map(a=>(a.content_type||'文件')+' '+a.url).join('\n');
      }
      // 为本轮问题预留上下文空间，按完整轮次移除最早记录。
      while (previous.length && previous.reduce((n, item) => n + item.content.length, 0) + text.length > this.config.maxContextChars) {
        const nextUser=previous.findIndex((item,index)=>index>0&&item.role==='user');
        previous.splice(0,nextUser<0?previous.length:nextUser);
      }
      modelStarted = performance.now();
      const messages=[...previous,{role:'user',content:text}],surfContext=await this.surf?.context(userId);
      const memoryContext=await this.companion.context(userId,text);
      const stickerContext = stickerPolicy.requested ? '用户本轮明确要表情，可按工具允许发送。' : stickerPolicy.spontaneousAllowed ? '本轮闲聊允许你在贴合气氛时自行发一张表情，不必发；别为了用工具中断认真交流。' : '本轮不自行发送表情；用户点名要时才发。';
      const personalContext=await this.hub.context(userId,{includeMemory:preferences.enabled});
      const lifeContext=playing?'':await this.life.context(userId,text);
      const systemContext=[conversationContext(messages),message.batchCount>1?'最后一条用户输入是按收到顺序合并的 '+message.batchCount+' 条连发消息，作为一次完整发言理解。':'',memoryContext,personalContext,lifeContext,attachmentContext,surfContext,readingContext,gameContext(state.game,gameDraft),stickerContext,stickerPolicy.mood?'本轮适合的表情氛围参考：'+stickerPolicy.mood:''].filter(Boolean).join('\n');
      const collectStickers=/表情|斗图|贴纸|sticker/i.test(text);
      answer = await this.ai.reply(messages,{images,collectStickers,stickerPolicy,systemContext,signal:controller.signal,...chatRoute(text,attachments),
        blockedStickers:state.blockedStickers,preferredStickers:state.preferredStickers,allowDraft:!playing&&/抖音草稿/u.test(text),allowMeme:/梗图|配字|配.{0,5}(?:句|字|文字)|拼图|裁剪/u.test(text),
        personal:this.personalTools(userId,text,{gameDraft:playing?{get:()=>gameDraft,set:value=>{gameDraft=value;}}:null}),
        onText:stream?text=>stream.update(replyPage(text,1800,pageParts()).parts.join('')):undefined,
        onStickerSent:async id=>{state.lastSticker=id;await this.hub.save(userId);await this.companion.stickerSent(userId);},
        sendMedia:async media=>{controller.signal.throwIfAborted();if(passiveMessages>=2)throw new Error('本轮媒体发送额度已用完。');passiveMessages++;return this.qq.sendMedia(userId,message.id,media,nextSequence());}});
      this.lastModelStatus = '模型状态：最近一次调用成功。';
    } catch (error) {
      if(controller.signal.aborted){if(stream){stream.failed=true;await stream.queue.catch(()=>{});}return;}
      this.lastModelStatus = '模型状态：最近一次调用失败。';
      this.stats.modelFailures++;
      await this.desk.diagnose(userId,'model',error);
      this.log('生成回复失败：' + safeError(error));
      const hint = error?.code === 'client_not_allowed'
        ? 'QQ 连接正常，但模型服务商拒绝当前客户端调用。需要使用服务商允许的客户端，或更换支持第三方程序调用的 API。'
        : this.config.aiBackend === 'codex'
          ? '这次没能生成回复。本机 Codex 客户端调用未完成，请稍后再试；管理员可以检查客户端、模型额度或网络。'
          : '这次没能生成回复，请稍后再发一次。管理员可以查看电脑端日志，检查模型接口、额度或网络。';
      const streamed=stream&&await stream.finish((stream.lastText?stream.lastText+'\n\n':'')+hint);
      if(!streamed)await this.send(userId, message.id, hint,nextSequence());return;
    }finally{await staged?.cleanup();}
    controller.signal.throwIfAborted();
    const modelMs = Math.round(performance.now() - modelStarted);
    const sendStarted = performance.now();
    const page = replyPage(answer,1800,pageParts());
    state.pending={answer,remaining:answer,input:text,previous,topic:state.topic,at:Date.now(),uncertain:false,...(gameDraft?{gameDraft,gameBaseRevision}:{}),reading:Boolean(readingContext),readingId};await this.hub.save(userId);
    const streamed=stream&&await stream.finish(page.parts.join(''));
    let firstSentAt=stream?.firstSentAt??null;
    if(!streamed){sentPage=await this.deliverPending(userId,message.id,nextSequence(),pageParts(),controller.signal);firstSentAt??=sentPage.firstSentAt;}
    else sentPage=page;
    firstSentAt??=stream?.firstSentAt??performance.now();
    this.stats.replies++;
    this.stats.lastReply = { totalMs: Math.round(performance.now() - receivedAt), firstReplyMs: Math.round(firstSentAt-receivedAt), queueMs: Math.round(processingAt - receivedAt), prepareMs:Math.max(0,Math.round(modelStarted-processingAt)),modelMs, sendMs: Math.round(performance.now() - sendStarted), finishedAt: new Date().toISOString() };
    try {
      if(readingContext)await this.reading.record(userId,text,answer,readingId);
      else if(!playing)await this.history.save(userId, [...previous, { role: 'user', content: text }, { role: 'assistant', content: sentPage.delivered }]);
      await this.companion.continuation(userId,sentPage.remainder);
      if(playing)commitWorld(state.game,gameDraft,text,answer,this.hub.now());
      state.pending=null;state.lastInput=text;state.continuationKind=playing?'game':readingContext?'reading':'chat';await this.hub.record(userId,text,answer,{kind:state.continuationKind,metrics:{...this.ai.lastMetrics,totalMs:modelMs}});
      await this.life.timing(userId,this.stats.lastReply);
      if(!playing&&!readingContext)await this.life.observe(userId,message.content||text,state.archive.at(-1));
      if(!playing&&!readingContext)await this.life.recordShared(userId,sentPage.delivered);
    } catch (error) { this.log('回复已发送，但记忆保存失败：' + safeError(error)); }
    const detail = this.ai.lastMetrics;
    if(state.voiceReplies&&this.speech.status().speech&&passiveMessages<2&&this.qq.sendMedia&&passiveMessages+sentPage.parts.length<4){try{const started=performance.now(),options={signal:controller.signal},audio=await this.speech.speech(sentPage.delivered,options);const voice=message.channel==='web'?audio:await this.speech.forQq(audio,options);controller.signal.throwIfAborted();await this.qq.sendMedia(userId,message.id,voice,4);await this.hub.measure(userId,'speech',{totalMs:performance.now()-started});}catch{this.log('语音回复未成功，文字已保留。');}}
    this.log('已回复一条 QQ 单聊消息。总耗时 ' + (this.stats.lastReply.totalMs / 1000).toFixed(2) + ' 秒；QQ 首次发送确认 ' + (this.stats.lastReply.firstReplyMs / 1000).toFixed(2) + ' 秒；模型调用 ' + (modelMs / 1000).toFixed(2) + ' 秒；QQ 发送 ' + (this.stats.lastReply.sendMs / 1000).toFixed(2) + ' 秒' + (detail ? '；客户端启动 ' + ((detail.startupMs || 0) / 1000).toFixed(2) + ' 秒；模型首字 ' + (detail.firstTextMs==null?'—':(detail.firstTextMs/1000).toFixed(2)) + ' 秒；输入 ' + detail.inputTokens + ' tokens，缓存 ' + detail.cachedInputTokens + ' tokens' : '') + '。');
  }

  personalTools(user,text,{gameDraft=null}={}){
    const hub=this.hub;
    return {
      search:query=>hub.search(user,query),
      bookmarks:async query=>(await hub.get(user)).bookmarks.filter(x=>!query||JSON.stringify(x).includes(query)).slice(-20),
      viewBookmark:async id=>{const item=(await hub.get(user)).bookmarks.find(x=>x.id===id);if(!item)throw new Error('没有这个收藏编号。');return item.blob?[{type:'text',text:JSON.stringify({id:item.id,title:item.title})},{type:'image',mimeType:'image/jpeg',data:(await readFile(hub.blobPath(user,item.blob))).toString('base64')}]:[{type:'text',text:JSON.stringify(item)}];},
      event:async args=>{if(!(await this.companion.status(user)).enabled)throw new Error('长期记忆已暂停。');const s=await hub.get(user);if(s.game?.active)throw new Error('游戏情节不记录为现实近况。');if(!s.reading?.paused&&s.reading?.books.some(book=>book.id===s.reading.activeId&&book.readTo>=0))throw new Error('共读讨论不记录为现实近况。');if(!text.includes(args.title))throw new Error('事情标题必须使用用户本轮的原话。');hub.event(s,args.title,args.progress);await hub.save(user);return {saved:true};},
      draft:args=>this.douyin.create(user,args),meme:args=>this.assistant.meme(user,args),
      reading:async number=>this.reading.section(user,number),
      ...(gameDraft?{world:async patch=>{const next=patchWorld(gameDraft.get(),patch);gameDraft.set(next);return{staged:true,revision:next.revision,world:next};}}:{}),
    };
  }
  async deliverPending(user,messageId,startSequence=1,maxParts=4,signal){
    const s=await this.hub.get(user),pending=s.pending,page=replyPage(pending.remaining,1800,maxParts);let firstSentAt=null;
    for(const [index,chunk] of page.parts.entries()){
      signal?.throwIfAborted();
      pending.uncertain=true;await this.hub.save(user);
      try{await this.qq.sendText(user,messageId,chunk,startSequence+index);}
      catch(error){pending.uncertain=!(error.status>=400&&error.status<500);pending.error=String(error.code||error.status||'unknown');await this.hub.save(user);throw error;}
      firstSentAt??=performance.now();const actual=index===page.parts.length-1&&page.remainder?chunk.replace(/\n（还有内容，回复“继续”接着看。）$/u,''):chunk;
      pending.remaining=pending.remaining.slice(actual.length);pending.uncertain=false;await this.hub.save(user);
    }
    return {...page,firstSentAt};
  }
  async resumePending(user,message,text){
    const s=await this.hub.get(user),pending=s.pending;
    if(pending.uncertain&&text!=='确认重发'){await this.send(user,message.id,'上次有一段的送达结果未确认。请先看聊天记录；确定需要重新发送时说“确认重发”，我会从未确认的那一段继续。');return;}
    const page=await this.deliverPending(user,message.id);await this.companion.continuation(user,page.remainder);
    const delivered=pending.answer.slice(0,pending.answer.length-page.remainder.length);
    if(pending.gameDraft){if(s.game?.world?.revision===pending.gameBaseRevision)commitWorld(s.game,pending.gameDraft,pending.input,pending.answer,this.hub.now());}
    else if(pending.reading)await this.reading.record(user,pending.input,pending.answer,pending.readingId);
    else await this.history.save(user,[...pending.previous,{role:'user',content:pending.input},{role:'assistant',content:delivered}],pending.topic);
    s.continuationKind=pending.gameDraft?'game':pending.reading?'reading':'recovered';await this.hub.record(user,pending.input,pending.answer,{topic:pending.topic,kind:s.continuationKind});s.pending=null;await this.hub.save(user);this.stats.continuations++;
  }

  async drain() { for(const batch of this.batches.values())batch.flush();await Promise.allSettled([...this.inflight.values(),...this.jobs.values()]); }
}

export function safeError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求超时。';
  if (error?.message === 'fetch failed') return '网络连接失败。';
  return String(error?.message || '未知错误').slice(0, 250);
}
