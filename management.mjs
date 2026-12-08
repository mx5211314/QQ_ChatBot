import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { formatTime } from './reminders.mjs';

export class Management {
  constructor({bot,baseUrl,now=Date.now}){this.bot=bot;this.baseUrl=(bot.config.managementPublicUrl||baseUrl).replace(/\/?$/u,'/');this.origins=new Set([new URL(baseUrl).origin,new URL(this.baseUrl).origin]);this.now=now;this.sessions=new Map();}
  link(user){for(const [key,value]of this.sessions)if(value.until<this.now())this.sessions.delete(key);const token=randomBytes(32).toString('hex');this.sessions.set(token,{user,until:this.now()+30*60000});return this.baseUrl+'manage#'+token;}
  async body(req){let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>36*1024*1024)throw new Error('提交内容过大。');chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}
  async handle(req,res,path){
    if(path==='/oauth/douyin/callback'&&req.method==='GET'){
      res.setHeader('Content-Type','text/html; charset=utf-8');
      try{const params=new URL(req.url,'http://localhost').searchParams;await this.bot.douyin.auth.callback(params.get('code'),params.get('state'));res.end('<meta name="viewport" content="width=device-width"><p>抖音授权已保存。请回个人管理页刷新状态，或关闭本页返回 QQ。</p>');}
      catch{res.writeHead(400);res.end('<meta name="viewport" content="width=device-width"><p>授权未完成或链接已过期。请回个人管理页重新发起授权。</p>');}return true;
    }
    if(path==='/manage'&&req.method==='GET'){
      res.setHeader('Content-Type','text/html; charset=utf-8');res.end(await readFile(new URL('./manage.html',import.meta.url),'utf8'));return true;
    }
    if(!path.startsWith('/api/manage/'))return false;
    const token=String(req.headers.authorization||'').replace(/^Bearer /,''),session=this.sessions.get(token);
    if(!session||session.until<=this.now()){res.writeHead(401,{'Content-Type':'application/json'}).end(JSON.stringify({error:'链接已过期，请在 QQ 重新发送“管理面板”。'}));return true;}
    if(req.headers.origin&&!this.origins.has(req.headers.origin)){res.writeHead(403).end();return true;}
    const user=session.user,bot=this.bot,hub=bot.hub,s=await hub.get(user);
    res.setHeader('Content-Type','application/json; charset=utf-8');
    try{
      if(req.method==='GET'&&path==='/api/manage/state'){
        const memory=await bot.companion.get(user);
        res.end(JSON.stringify({topic:s.topic,topics:s.topics,events:s.events.filter(x=>x.expiresAt>hub.now()),preferences:s.preferences,bookmarks:s.bookmarks,reminders:s.reminders,todos:s.todos,drafts:s.drafts,usage:s.usage,images:s.images,game:s.game?{type:s.game.type,active:s.game.active}:null,busyUntil:s.busyUntil,
          settings:{voiceReplies:s.voiceReplies,memoryEnabled:memory.learning,autoStickers:memory.autoStickers},notes:memory.notes,archiveCount:s.archive.length,speech:{...bot.speech.status(),probe:bot.speech.lastProbe},life:await bot.life.state(user),speed:await bot.life.speed(user),backups:bot.backups?await bot.backups.list(user):[],douyin:await bot.douyin.auth.status(user),reading:await bot.reading.summary(user),webchat:bot.webchat?await bot.webchat.devices(user):''}));
      }else if(req.method==='GET'&&path.startsWith('/api/manage/snapshot/')){
        if(!bot.backups)throw new Error('备份未开启');const backup=await bot.backups.read(user,decodeURIComponent(path.slice('/api/manage/snapshot/'.length)));res.setHeader('Content-Disposition','attachment; filename="qq-snapshot.json"');res.end(JSON.stringify(backup));
      }else if(req.method==='GET'&&path==='/api/manage/backup'){
        res.setHeader('Content-Disposition','attachment; filename="qq-personal-backup.json"');res.end(JSON.stringify(await hub.exportUser(user,bot.companion,bot.history)));
      }else if(req.method==='GET'&&path.startsWith('/api/manage/blob/')){
        const id=path.slice('/api/manage/blob/'.length);const referenced=[...s.images.map(x=>x.blob),...s.bookmarks.map(x=>x.blob),...s.drafts.flatMap(x=>x.images||[])];
        if(!referenced.includes(id))throw new Error('找不到这张图片。');res.setHeader('Content-Type','image/jpeg');res.end(await readFile(hub.blobPath(user,id)));
      }else if(req.method==='POST'&&path==='/api/manage/action'){
        const input=await this.body(req);const result=await bot.runExclusive(user,()=>this.action(user,input));res.end(JSON.stringify({ok:true,result}));
      }else{res.writeHead(404);res.end(JSON.stringify({error:'入口不存在。'}));}
    }catch{res.writeHead(400);res.end(JSON.stringify({error:'操作未完成，请检查输入、图片编号或备份格式。'}));}
    return true;
  }
  async action(user,input){
    if(!input._undoWrapped&&!['restore','backup-restore','backup-create','douyin-authorize','speech-probe'].includes(input.action)&&!/^撤销/u.test(input.text||''))return this.bot.desk.undoable(user,()=>this.action(user,{...input,_undoWrapped:true}));
    const bot=this.bot,hub=bot.hub,s=await hub.get(user);
    if(input.action==='webchat-link'){if(!bot.webchat)throw new Error('网页入口未启动。');return{url:bot.webchat.link(user)};}
    if(input.action==='command'){
      if(typeof input.text!=='string'||input.text.length>2000||/^发布草稿/u.test(input.text))throw new Error('无效命令。');
      const {personalCommand}=await import('./personal-commands.mjs');const answer=await bot.companion.command(user,input.text)||await personalCommand(bot,user,input.text,{});if(!answer)throw new Error('不支持这个设置。');return answer;
    }
    if(input.action==='settings'){
      for(const [key,command]of Object.entries({memoryEnabled:['暂停记忆','恢复记忆'],autoStickers:['先别自己发表情了','可以自己发表情了']}))if(typeof input[key]==='boolean')await bot.companion.command(user,command[Number(input[key])]);
      if(typeof input.voiceReplies==='boolean')s.voiceReplies=input.voiceReplies;await hub.save(user);return '设置已保存。';
    }
    if(input.action==='delete-note'){if(!Number.isSafeInteger(input.id))throw new Error('无效编号。');return await bot.companion.command(user,'忘记第 '+input.id+' 条');}
    if(input.action==='delete-bookmark'){s.bookmarks=s.bookmarks.filter(x=>x.id!==input.id);await hub.save(user);return '收藏已删除。';}
    if(input.action==='edit-bookmark'){
      const item=s.bookmarks.find(x=>x.id===input.id);if(!item||typeof input.title!=='string'||!Array.isArray(input.tags))throw new Error('收藏无效。');item.title=input.title.slice(0,120);item.tags=input.tags.map(x=>String(x).slice(0,40)).slice(0,12);await hub.save(user);return '收藏已更新。';
    }
    if(input.action==='edit-draft'){
      const draft=s.drafts.find(x=>x.id===input.id);if(!draft||draft.status!=='draft'||typeof input.title!=='string'||typeof input.text!=='string'||!input.title.trim()||!input.text.trim()||input.title.length>100||input.title.length+input.text.length+1>1000||!Array.isArray(input.images))throw new Error('草稿无效。');
      const allowed=new Set([...s.images.map(x=>x.blob),...s.bookmarks.map(x=>x.blob),...draft.images]);if(input.images.some(x=>!allowed.has(x)))throw new Error('草稿图片无效。');
      draft.title=input.title;draft.text=input.text;draft.images=input.images.slice(0,30);await hub.save(user);return '草稿已保存，可回 QQ 明确发送“发布草稿 '+draft.id+'”。';
    }
    if(input.action==='restore'){if(bot.backups)await bot.backups.create(user,'before-restore');await hub.importUser(user,input.backup,bot.companion,bot.history);return '个人备份已恢复。旧的待发和发送中提醒已转为未确认，请核对后用“修改提醒 编号 时间”重新安排。';}
    if(input.action==='edit-moment'){const item=(await bot.life.state(user)).moments.find(x=>x.id===input.id);if(!item||typeof input.text!=='string'||!input.text.trim()||input.text.length>600)throw new Error('无效经历');item.text=input.text.trim();item.editedAt=hub.now();await hub.save(user);return '共同经历已修改，原始出处继续保留。';}
    if(input.action==='edit-journal'){const item=(await bot.life.state(user)).journals.find(x=>x.id===input.id);if(!item||typeof input.text!=='string'||input.text.length>30000)throw new Error('无效回顾');item.text=input.text;item.edited=true;await hub.save(user);return '回顾已保存，后续自动整理不会覆盖你的修改。';}
    if(input.action==='delete-journal'){const life=await bot.life.state(user),item=life.journals.find(x=>x.id===input.id);if(item)life.dismissedReviews.push(item.key);life.journals=life.journals.filter(x=>x.id!==input.id);await hub.save(user);return '回顾已删除，不再自动重建这份回顾。';}
    if(input.action==='speech-probe')return await bot.speech.probe();
    if(input.action==='douyin-authorize')return {url:bot.douyin.auth.authorize(user)};
    if(input.action==='backup-create'){if(!bot.backups)throw new Error('备份未启动');return await bot.backups.create(user,'manual');}
    if(input.action==='backup-restore'){if(!bot.backups)throw new Error('备份未启动');await bot.backups.restore(user,input.id);return '已从校验通过的备份恢复；恢复前也保存了一份快照。提醒送达状态需要核对。';}
    if(input.action==='search'){const rows=await hub.search(user,String(input.query||''));return rows.map(x=>'['+formatTime(x.at,bot.config.proactiveTimezone)+' · '+x.topic+']\n你：'+x.user+'\n我：'+x.assistant).join('\n\n')||'没有找到。';}
    throw new Error('未知操作。');
  }
}
