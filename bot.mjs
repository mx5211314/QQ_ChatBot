const HELP = '可以文字聊天、联网搜索、看网页、识别图片、分析公开视频链接，以及发送图片和表情包。\n\n例如：\n查一下今天的新闻\n（发截图）帮我看看这个报错\n（发抖音链接）总结这个视频\n发个开心的表情包\n\n/help 或 帮助：查看说明\n/reset 或 清空记忆：清除你的聊天记录\n/status 或 状态：查看运行状态\n\n登录限制、平台验证和视频抽样范围会如实说明。聊天记录与桌面端分别保存。';

import { QqStream } from './qq-stream.mjs';

export function splitReply(text, byteLimit = 1800, maxParts = 4) {
  const parts = [];
  let current = '';
  let bytes = 0;
  for (const char of text) {
    const length = Buffer.byteLength(char);
    if (bytes + length > byteLimit) { parts.push(current); current = ''; bytes = 0; }
    current += char; bytes += length;
  }
  if (current) parts.push(current);
  if (parts.length > maxParts) {
    const ending = '\n（内容较长，可回复“继续”让我接着讲。）';
    const tail = [...parts[maxParts - 1]];
    while (Buffer.byteLength(tail.join('') + ending) > byteLimit) tail.pop();
    return [...parts.slice(0, maxParts - 1), tail.join('') + ending];
  }
  return parts;
}

export class ChatBot {
  constructor({ config, ai, qq, history, media, log = console.log }) {
    Object.assign(this, { config, ai, qq, history, media, log });
    this.jobs = new Map(); this.inflight = new Map(); this.seen = new Map();
    this.lastModelStatus = '';
    this.stats = { replies: 0, modelFailures: 0, lastReply: null };
  }

  handle(payload) {
    if (payload.t !== 'C2C_MESSAGE_CREATE' || payload.d?.author?.bot) return Promise.resolve();
    const message = payload.d;
    const userId = message.author?.user_openid || message.author?.id;
    if (!userId || !message.id) return Promise.resolve();
    if (this.config.allowedUsers.size && !this.config.allowedUsers.has(userId)) return Promise.resolve();
    const ext = Array.isArray(message.message_scene?.ext) ? message.message_scene.ext : [];
    const index = ext.find(item => typeof item === 'string' && item.startsWith('msg_idx=')) || message.msg_seq || '';
    const key = userId + ':' + message.id + ':' + index;
    if (this.inflight.has(key)) return this.inflight.get(key);
    if (this.seen.has(key)) return Promise.resolve();
    this.proactive?.noteIncoming(userId,message.content);
    const previous = this.jobs.get(userId) || Promise.resolve();
    const receivedAt = performance.now();
    const task = previous.catch(() => {}).then(async () => {
      try{await this.process(userId,message,receivedAt);}
      finally{try{await this.proactive?.afterReply(userId);}catch{this.log('主动联系状态保存失败，请检查本地 data 目录。');}}
    }).then(() => {
      this.seen.set(key, Date.now());
      for (const [id, time] of this.seen) {
        if (this.seen.size > 10000 || time < Date.now() - 65 * 60 * 1000) this.seen.delete(id);
        else break;
      }
    }).finally(() => {
      this.inflight.delete(key);
      if (this.jobs.get(userId) === task) this.jobs.delete(userId);
    });
    this.inflight.set(key, task); this.jobs.set(userId, task);
    return task;
  }

  async send(userId, messageId, answer, startSequence=1) {
    for (const [index, chunk] of splitReply(answer).entries()) {
      await this.qq.sendText(userId, messageId, chunk, index + startSequence);
    }
  }

  runExclusive(userId,action){
    const previous=this.jobs.get(userId)||Promise.resolve();
    const task=previous.catch(()=>{}).then(action).finally(()=>{if(this.jobs.get(userId)===task)this.jobs.delete(userId);});
    this.jobs.set(userId,task);return task;
  }

  async process(userId, message, receivedAt = performance.now()) {
    const processingAt = performance.now();
    let text = typeof message.content === 'string' ? message.content.trim() : '';
    const attachments=(Array.isArray(message.attachments)?message.attachments:[]).filter(a=>typeof a.url==='string').map(a=>({...a,url:a.url.startsWith('//')?'https:'+a.url:a.url}));
    if (!text&&!attachments.length) {
      await this.send(userId, message.id, '请发文字、图片或视频链接；QQ 没有把这条消息的可读取内容传给机器人。'); return;
    }
    const command = text.toLowerCase();
    const proactiveReply=await this.proactive?.command(userId,text);
    if(proactiveReply){await this.send(userId,message.id,proactiveReply);return;}
    if (['/help', '帮助'].includes(command)) { await this.send(userId, message.id, HELP+'\n\n/主动聊天 开启（或 继续）：偶尔主动联系\n/主动聊天 暂停：停止主动联系\n/主动聊天 状态：查看安排'); return; }
    if (['/status', '状态'].includes(command)) {
      const timing = this.stats.lastReply;
      const p=this.proactive?.status();
      const proactiveStatus=p?'\n主动联系：'+(p.blocked?'QQ 权限或额度受限':!p.bound?(p.autoBind?'待指定账号首次发消息后绑定':'尚未开启，发送 /主动聊天 开启 可启用'):!p.enabled?'已暂停':p.unanswered>=2?'已开启，未回复时逐渐放慢':p.mode==='wakeup'?'已开启，使用平台互动召回':p.mode==='active'?'已开启，主动发送已验证':'已开启，待实际验证发送权限')+'；19:00 到次日 09:00 不主动打扰':'';
      const resource = proactiveStatus+'\n服务内存：约 ' + Math.round(process.memoryUsage().rss / 1048576) + ' MB（不含 Codex 子进程）' + (timing ? '\n上次回复：' + (timing.totalMs / 1000).toFixed(1) + ' 秒，其中模型调用 ' + (timing.modelMs / 1000).toFixed(1) + ' 秒' : '');
      await this.send(userId, message.id, 'QQ 单聊连接正常。\n模型：' + this.config.aiModel + '\n调用方式：' + (this.config.aiBackend === 'codex' ? '本机 Codex 客户端' : '模型 API') + '\n能力：'+(this.config.toolsEnabled?'联网搜索、网页、图片、表情包、公开视频抽样':'文字聊天')+'\n记忆：最近 ' + this.config.historyTurns + ' 轮' + (this.config.saveHistory ? '，保存在本机' : '，仅当前运行期间') + '\n' + (this.lastModelStatus || '模型状态：本次启动后尚未调用。') + resource);
      return;
    }
    if (['/reset', '清空记忆', '清除记忆', '新对话'].includes(command)) {
      await this.history.clear(userId);
      await this.send(userId, message.id, '已清空你在这个机器人中的聊天记录，可以开始新话题了。'); return;
    }
    if (text.length > 8000) {
      await this.send(userId, message.id, '这条消息太长了，请分成每条 8000 字以内再发送。'); return;
    }
    let answer;
    let previous;
    let modelStarted;
    let staged;
    let sequence=0;
    const nextSequence=()=>++sequence;
    const stream=this.config.streamReplies&&this.qq.sendStream?new QqStream(this.qq,userId,message.id,nextSequence):null;
    try {
      previous = await this.history.get(userId);
      let images=[];
      if(attachments.length){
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
      answer = await this.ai.reply([...previous, { role: 'user', content: text }],{images,onText:stream?text=>stream.update(text):undefined,sendMedia:media=>this.qq.sendMedia(userId,message.id,media,nextSequence())});
      this.lastModelStatus = '模型状态：最近一次调用成功。';
    } catch (error) {
      this.lastModelStatus = '模型状态：最近一次调用失败。';
      this.stats.modelFailures++;
      this.log('生成回复失败：' + safeError(error));
      const hint = error?.code === 'client_not_allowed'
        ? 'QQ 连接正常，但模型服务商拒绝当前客户端调用。需要使用服务商允许的客户端，或更换支持第三方程序调用的 API。'
        : this.config.aiBackend === 'codex'
          ? '这次没能生成回复。本机 Codex 客户端调用未完成，请稍后再试；管理员可以检查客户端、模型额度或网络。'
          : '这次没能生成回复，请稍后再发一次。管理员可以查看电脑端日志，检查模型接口、额度或网络。';
      const streamed=stream&&await stream.finish((stream.lastText?stream.lastText+'\n\n':'')+hint);
      if(!streamed)await this.send(userId, message.id, hint,nextSequence());return;
    }finally{await staged?.cleanup();}
    const modelMs = Math.round(performance.now() - modelStarted);
    const sendStarted = performance.now();
    if(!(stream&&await stream.finish(answer)))await this.send(userId, message.id, answer,nextSequence());
    this.stats.replies++;
    this.stats.lastReply = { totalMs: Math.round(performance.now() - receivedAt), queueMs: Math.round(processingAt - receivedAt), modelMs, sendMs: Math.round(performance.now() - sendStarted), finishedAt: new Date().toISOString() };
    try {
      await this.history.save(userId, [...previous, { role: 'user', content: text }, { role: 'assistant', content: answer }]);
    } catch (error) { this.log('回复已发送，但记忆保存失败：' + safeError(error)); }
    const detail = this.ai.lastMetrics;
    this.log('已回复一条 QQ 单聊消息。总耗时 ' + (this.stats.lastReply.totalMs / 1000).toFixed(2) + ' 秒；模型调用 ' + (modelMs / 1000).toFixed(2) + ' 秒；QQ 发送 ' + (this.stats.lastReply.sendMs / 1000).toFixed(2) + ' 秒' + (detail ? '；客户端启动 ' + ((detail.startupMs || 0) / 1000).toFixed(2) + ' 秒；输入 ' + detail.inputTokens + ' tokens，缓存 ' + detail.cachedInputTokens + ' tokens' : '') + '。');
  }

  async drain() { await Promise.allSettled([...this.inflight.values(),...this.jobs.values()]); }
}

export function safeError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求超时。';
  if (error?.message === 'fetch failed') return '网络连接失败。';
  return String(error?.message || '未知错误').slice(0, 250);
}
