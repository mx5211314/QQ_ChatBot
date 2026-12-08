import { parseWhen, formatTime } from './reminders.mjs';
import { gameStart, gameTurn } from './games.mjs';
import { tidy } from './personal-hub.mjs';
import { companionCommand,isContinuation } from './companion-memory.mjs';
import { proactiveCommand } from './proactive.mjs';
import { surfCommand } from './idle-surf.mjs';
import { lifeCommand,handleLifeCommand } from './life-commands.mjs';
import { readingCommand,handleReadingCommand } from './reading-room.mjs';
import { worldCommand,handleWorldCommand } from './game-world.mjs';
import {deskCommand,shortcutAllowed} from './daily-desk.mjs';

export const featureCommand = text => deskCommand(text)||readingCommand(text)||worldCommand(text)||/^(?:网页聊天|打开网页聊天|断开网页|查看网页设备)$/u.test(text)||/^(?:查看(?:话题|进展|事情|聊天偏好|收藏|待办|提醒|用量|草稿)|(?:查|搜索)(?:找)?(?:旧聊天|聊天记录|收藏)|切换话题|切回|换个话题|新对话|新话题|收藏(?:[：:]|这)|帮我收藏|删除收藏|忘记事情|清空进展|更新(?:事情|进展)|取消提醒|删除提醒|修改提醒|重新安排提醒|(?:添加)?待办[：:]|完成待办|删除待办|(?:开始|玩|暂停|继续|结束|退出)(?:游戏|猜谜|海龟汤|接龙故事|文字冒险)|猜谜$|海龟汤$|接龙故事$|文字冒险$|恢复聊天偏好|管理面板|导出备份|查看备份|语音回复|文字回复|用语音说|制作梗图|做个梗图|抖音草稿|预览草稿|删除草稿|发布草稿|这张表情别用了|这个表情别用了|这个表情不错|这个表情好|取消忙碌|恢复主动联系)/u.test(text) || /提醒我|别主动找我|别打扰我|今天忙|明天再聊|晚上再聊/u.test(text);

export async function personalCommand(bot, user, text, message) {
  if(!message.shortcut){const d=await bot.desk.state(user),name=text.replace(/^执行口令[：:]\s*/u,''),shortcut=d.shortcuts.find(x=>x.name===name);if(shortcut){if(shortcut.steps.some(x=>!shortcutAllowed(x)))throw Error('口令包含不支持的操作，请重新定义。');const lines=[];for(const step of shortcut.steps){const answer=await personalCommand(bot,user,step,{...message,shortcut:true});if(answer===null)throw Error('口令中的操作不再可用。');lines.push(step+'\n'+answer);}return lines.join('\n\n');}}
  if(deskCommand(text)||['回顾今天','查看回顾'].includes(text))return bot.desk.command(user,text,message);
  if(readingCommand(text))return handleReadingCommand(bot,user,text,message);
  if(worldCommand(text))return handleWorldCommand(bot,user,text);
  if(['网页聊天','打开网页聊天','查看网页设备','断开网页'].includes(text)){
    if(!bot.webchat)return '网页聊天入口尚未启动，请检查管理服务。';
    if(text==='断开网页'){await bot.webchat.revoke(user);return '已断开所有网页设备，旧配对链接也已失效。';}
    if(text==='查看网页设备')return await bot.webchat.devices(user);
    if(message.channel==='web')return '你已经在网页聊天中。新设备请回 QQ 发送“网页聊天”领取配对链接。';
    return '网页聊天配对链接（十分钟内一次有效）：\n'+bot.webchat.link(user)+'\n打开后配对七天，可在 QQ 说“断开网页”退出所有设备。'+(bot.config.managementPublicUrl?'':'服务器需先按部署说明转发管理端口。');
  }
  if(lifeCommand(text))return handleLifeCommand(bot,user,text);
  const hub=bot.hub,s=await hub.get(user),zone=bot.config.proactiveTimezone||'Asia/Shanghai'; let match;
  if (['查看话题','/topics'].includes(text)) return '当前话题：'+s.topic+'\n'+s.topics.map(x=>(x===s.topic?'• ':'  ')+x).join('\n')+'\n说“切换话题：服务器”或“换个话题”。';
  if (['换个话题','新对话','新话题'].includes(text) || (match=text.match(/^(?:切换话题[：:]?\s*|切回)(.{1,45})$/u))) {
    const name=match?match[1].replace(/(?:那个)?话题$/u,'').trim():'新话题 '+formatTime(hub.now(),zone)+' '+s.nextId++;
    await hub.topic(user,name);bot.history.setTopic?.(user,name);await bot.companion.continuation(user,'');s.pending=null;s.game&&(s.game.active=false);if(s.reading)s.reading.paused=true;await hub.save(user);
    return '切到“'+name+'”了，称呼和偏好继续保留。';
  }
  if ((match=text.match(/^(?:查找|搜索|查)(?:旧聊天|聊天记录)[：:]?\s*(.+)$/u))) {
    const results=await hub.search(user,match[1]);return results.length?results.map(x=>'['+formatTime(x.at,zone)+' · '+x.topic+']\n你：'+x.user+'\n我：'+x.assistant.slice(0,1600)).join('\n\n'):'归档里没有找到。升级前未完整保存的旧对话无法补回。';
  }
  if (['查看进展','查看事情'].includes(text)) { const rows=s.events.filter(x=>x.expiresAt>hub.now());return rows.length?rows.map(x=>x.id+'. '+x.title+'：'+x.progress+'（'+formatTime(x.at,zone)+'）').join('\n'):'还没有记录事情进展。可说“我最近在准备考试”或“更新进展：考试：已经考完了”。'; }
  if (text==='清空进展') {s.events=[];await hub.save(user);return '事情进展已清空。';}
  if ((match=text.match(/^忘记事情[：:]?\s*(.+)$/u))) {const before=s.events.length;s.events=s.events.filter(x=>String(x.id)!==match[1]&&!x.title.includes(match[1]));await hub.save(user);return '已删除 '+(before-s.events.length)+' 条事情记录。';}
  if (/^更新(?:进展|事情)[：:]/u.test(text)) {await hub.observe(user,text);return '已更新，可发“查看进展”核对。';}
  if(text==='查看聊天偏好')return Object.keys(s.preferences).length?Object.entries(s.preferences).map(([k,v])=>k+'：'+v.rule+'\n原话：'+v.quote).join('\n'):'没有额外设置的聊天偏好。';
  if(/^恢复聊天偏好(?:[：:]|$)/u.test(text)){const key=text.split(/[：:]/)[1]?.trim();if(key)delete s.preferences[key];else s.preferences={};await hub.save(user);return '聊天偏好已恢复'+(key?'：'+key:'为默认设置')+'。';}
  if((match=text.match(/^(?:收藏[：:]|帮我收藏[：:]?)\s*(.*)$/u)) || /^收藏这(?:张|条|个)/u.test(text)){
    let value=match?.[1]||'',tags=[];const tag=value.match(/(?:，|,|\s|；|;)\s*(?:标成|标签[：:]?)\s*(.+)$/u)||text.match(/(?:标成|标签[：:]?)\s*(.+)$/u);
    if(tag){tags=tag[1].split(/[、,，\s]+/u).filter(Boolean).slice(0,12);value=value.replace(tag[0],'').trim();}
    const pictures=s.images.filter(x=>x.expiresAt>hub.now()&&x.topic===s.topic);
    if(!value&&pictures.length){const picture=pictures.at(-1);const item=await hub.addBookmark(user,{title:'图片收藏',blob:picture.blob,type:'image',tags});return '已收藏图片，编号 '+item.id+'。';}
    value||=s.lastInput||s.archive.at(-1)?.assistant||'';const url=value.match(/https?:\/\/[^\s]+/u)?.[0];const item=await hub.addBookmark(user,{title:value.slice(0,100),text:value,url,tags,type:url?'link':'text'});return '已收藏，编号 '+item.id+(tags.length?'，标签：'+tags.join('、'):'')+'。';
  }
  if(text==='查看收藏'||(match=text.match(/^(?:查找|搜索|查)收藏[：:]?\s*(.*)$/u))){const query=match?.[1]||'';const items=s.bookmarks.filter(x=>!query||JSON.stringify(x).includes(query));return items.length?items.slice(-30).reverse().map(x=>x.id+'. '+x.title+(x.tags?.length?' ['+x.tags.join('、')+']':'')+(x.url?'\n'+x.url:'')).join('\n'):'没有找到收藏。';}
  if((match=text.match(/^删除收藏[：:]?\s*(\d+)$/u))){const before=s.bookmarks.length;s.bookmarks=s.bookmarks.filter(x=>x.id!==Number(match[1]));await hub.save(user);return before===s.bookmarks.length?'没有这个收藏编号。':'收藏已删除。';}
  if(['查看提醒','提醒列表'].includes(text))return s.reminders.length?s.reminders.slice(-30).map(x=>x.id+'. '+formatTime(x.at,zone)+' '+x.text+' ['+({pending:'等待',sent:'已送达',cancelled:'取消',blocked:'平台拒绝',uncertain:'送达未确认',sending:'发送中'}[x.status]||x.status)+']').join('\n'):'还没有提醒。可以说“十分钟后提醒我关火”。';
  if((match=text.match(/^(?:取消|删除)提醒[：:]?\s*(\d+)$/u))){const item=s.reminders.find(x=>x.id===Number(match[1]));if(!item)return '没有这个提醒编号。';item.status='cancelled';await hub.save(user);return '提醒已取消。';}
  if((match=text.match(/^(?:修改|重新安排)提醒[：:]?\s*(\d+)\s+(.+)$/u))){const item=s.reminders.find(x=>x.id===Number(match[1]));if(!item)return '没有这个提醒编号。';const when=parseWhen(match[2],hub.now(),zone);item.at=when.at;item.repeat=when.repeat;item.status='pending';await hub.save(user);return '已改到 '+formatTime(item.at,zone)+'。';}
  if(text.includes('提醒我')&&!s.game?.active){
    const [whenText,...body]=text.split('提醒我');const when=parseWhen(whenText.trim(),hub.now(),zone);const item=await bot.reminders.add(user,body.join('提醒我').trim().replace(/^[：:]/u,''),when);return '已安排 '+formatTime(item.at,zone)+' 提醒你：'+item.text+'。编号 '+item.id+'。实际送达取决于 QQ 主动消息权限，可发“查看提醒”检查状态。';
  }
  if((match=text.match(/^(?:添加)?待办[：:]\s*(.{1,500})$/u))){const todo={id:s.nextId++,text:match[1],done:false,at:hub.now()};s.todos.push(todo);await hub.save(user);return '已添加待办 '+todo.id+'：'+todo.text;}
  if(text==='查看待办')return s.todos.length?s.todos.map(x=>x.id+'. '+(x.done?'[完成] ':'[待做] ')+x.text).join('\n'):'暂时没有待办。';
  if((match=text.match(/^(完成|删除)待办[：:]?\s*(\d+)$/u))){const todo=s.todos.find(x=>x.id===Number(match[2]));if(!todo)return '没有这个待办编号。';if(match[1]==='删除')s.todos=s.todos.filter(x=>x!==todo);else todo.done=true;await hub.save(user);return '待办已'+match[1]+'。';}
  if(['取消忙碌','恢复主动联系'].includes(text)){s.busyUntil=0;await hub.save(user);return '临时忙碌状态已取消，继续沿用原来的主动聊天开关。';}
  if(/(?:别主动找我|别打扰我|今天忙|晚上再聊|明天再聊)/u.test(text)&&!/^(?:先别主动找我了|别主动找我了)$/u.test(text)){
    let when;if(/明天再聊/u.test(text))when=parseWhen('明天上午九点',hub.now(),zone);else if(/晚上再聊|今天忙/u.test(text))when=parseWhen('今天晚上六点',hub.now(),zone);else {const value=text.replace(/^这/u,'').replace(/(?:里|内)?(?:别主动找我|别打扰我).*$/u,'后');when=parseWhen(value,hub.now(),zone);}
    s.busyUntil=when.at;await hub.save(user);return '好，'+formatTime(when.at,zone)+' 前先不主动打扰。到时沿用你原来的开关；有到期提醒会等忙碌结束再补送。';
  }
  if((match=text.match(/^(?:开始|玩)?(猜谜|海龟汤|接龙故事|文字冒险)$/u))){if(s.reading)s.reading.paused=true;const reply=gameStart(s,match[1]);await hub.save(user);return reply;}
  if(text==='继续游戏'&&s.reading)s.reading.paused=true;
  const control=/^(?:暂停游戏|继续游戏|结束游戏|退出游戏|提示|揭晓|看答案|公布答案)$/u.test(text);
  const game=control||!featureCommand(text)&&!companionCommand(text)&&!proactiveCommand(text)&&!surfCommand(text)&&!isContinuation(text)&&!['状态','/status','/reset','清空记忆','清除记忆','清空所有记忆','确认重发'].includes(text)?gameTurn(s,text):null;if(game){await hub.save(user);return game;}
  if(['语音回复','开启语音回复','文字回复','关闭语音回复'].includes(text)){s.voiceReplies=/^(?:开启)?语音/u.test(text);await hub.save(user);return s.voiceReplies?'已开启语音回复；语音服务配置就绪时会附语音，失败时保留文字。':'已恢复文字回复。';}
  if(text==='查看用量')return Object.entries(s.usage).map(([kind,u])=>kind+'：'+u.calls+' 次，'+(u.ms/1000).toFixed(1)+' 秒；输入 '+u.inputTokens+'、缓存 '+u.cachedTokens+'、输出 '+u.outputTokens+' tokens').join('\n')||'还没有调用统计。';
  if(['这个表情别用了','这张表情别用了','这个表情不错','这个表情好'].includes(text)){
    if(!s.lastSticker)return '还没有可反馈的最近表情。';const blocked=/别用/u.test(text);s.blockedStickers=s.blockedStickers.filter(x=>x!==s.lastSticker);s.preferredStickers=(s.preferredStickers||[]).filter(x=>x!==s.lastSticker);if(blocked)s.blockedStickers.push(s.lastSticker);else s.preferredStickers.push(s.lastSticker);await hub.save(user);return blocked?'记下了，后面避开这张表情。':'记下了，合适时会优先考虑这张表情。';
  }
  if(['管理面板','导出备份','查看备份'].includes(text)){if(!bot.management)return '管理页还未启动，请检查本机监控。';return '个人管理页（链接有效 30 分钟）：\n'+bot.management.link(user)+(bot.config.managementPublicUrl?'\n可直接在手机浏览器打开。':'\n服务器部署需先通过 SSH 转发监控端口，再在浏览器打开。')+'备份会包含你的聊天和收藏，请自行保管。';}
  if(text==='查看草稿')return s.drafts.length?s.drafts.map(x=>x.id+'. '+x.title+' ['+(x.status||'draft')+']').join('\n'):'还没有抖音图文草稿。可以说“抖音草稿：写一篇周末散步”。';
  if((match=text.match(/^预览草稿[：:]?\s*(\d+)$/u))){const draft=s.drafts.find(x=>x.id===Number(match[1]));return draft?'草稿 '+draft.id+'：'+draft.title+'\n'+draft.text+'\n配图 '+draft.images.length+' 张；状态 '+draft.status:'没有这个草稿编号。';}
  if((match=text.match(/^删除草稿[：:]?\s*(\d+)$/u))){s.drafts=s.drafts.filter(x=>x.id!==Number(match[1]));await hub.save(user);return '草稿已删除。';}
  if((match=text.match(/^发布草稿[：:]?\s*(\d+)$/u))){if(message.channel==='web')return '正式提交请回 QQ 明确发送“发布草稿 '+match[1]+'”。网页也可准备 H5 投稿，在抖音里预览并确认。';return await bot.douyin.publish(user,Number(match[1]));}
  return null;
}
