export const lifeCommand = text => /^(?:查看共同(?:经历|梗)|查看兴趣|查看(?:今天|昨天|本周|\d{4}-\d{2}-\d{2})回顾|聊天回顾|查看日记|查看速度|语音状态|抖音授权|抖音状态|创建备份|备份状态)$/u.test(text) || /^(?:共同梗[：:]|记下这件事[：:]|删除共同经历\s|关注[：:]|取消关注\s|恢复关注\s|检查草稿\s)/u.test(text);

export async function handleLifeCommand(bot, user, text) {
  if (!lifeCommand(text)) return null;
  const life = bot.life, s = await life.state(user); let m;
  if ((m = text.match(/^(共同梗|记下这件事)[：:]\s*(.+)$/u))) { const item = await life.moment(user, m[2], { kind: m[1] === '共同梗' ? 'joke' : 'moment' }); return '记下了，编号 ' + item.id + '。以后聊到相关的事会接上。'; }
  if (/^查看共同/u.test(text)) { const rows = s.moments.filter(x => text === '查看共同经历' || x.kind === 'joke'); return rows.length ? rows.map(x => x.id + '. ' + x.text + '\n出处：' + new Date(x.source.at).toLocaleString('zh-CN', { timeZone: bot.config.proactiveTimezone || 'Asia/Shanghai' }) + ' · ' + x.source.topic).join('\n\n') : '还没有记录。聊出共同梗或解决完一件事时会记下，也可以说“共同梗：……”或“记下这件事：……”。'; }
  if ((m = text.match(/^删除共同经历\s*(\d+)$/u))) { s.moments = s.moments.filter(x => x.id !== Number(m[1])); await bot.hub.save(user); return '这条共同经历已删除。'; }
  if ((m = text.match(/^关注[：:]\s*(.+)$/u))) { const item = await life.interest(user, m[1], text); return '好，空闲上网时顺便留意“' + item.name + '”，有新内容再聊。'; }
  if (text === '查看兴趣') return s.interests.length ? s.interests.map(x => x.id + '. ' + x.name + (x.enabled ? '' : '（已暂停）')).join('\n') : '还没有明确关注的话题。正常说“帮我留意独立游戏的新消息”也能记下。';
  if ((m = text.match(/^(取消关注|恢复关注)\s*(.+)$/u))) { const item = s.interests.find(x => String(x.id) === m[2] || x.name === m[2]); if (!item) return '没有找到这个关注话题。'; item.enabled = m[1] === '恢复关注'; await bot.hub.save(user); return item.enabled ? '已恢复关注。' : '先不继续关注这个话题。'; }
  if (text === '查看日记') return s.journals.length ? s.journals.slice(-7).map(x => x.id + '. ' + x.text).join('\n\n') : '还没有聊天回顾，有前一天的聊天时会在后台整理。';
  if (text === '聊天回顾' || (m = text.match(/^查看(今天|昨天|本周|\d{4}-\d{2}-\d{2})回顾$/u))) { const item = await life.review(user, m?.[1] || '今天'); return item ? item.text : '这个时间段没有保留下来的聊天记录。'; }
  if (text === '查看速度') { const speed = await life.speed(user); if (!speed.samples) return '还没有本次升级后的回复耗时记录。'; const seconds = x => x == null ? '—' : (x / 1000).toFixed(2) + ' 秒'; return '最近 ' + speed.samples + ' 次回复：\n首条送达：中位 ' + seconds(speed.firstReply?.p50Ms) + '；P95 ' + seconds(speed.firstReply?.p95Ms) + '\n完整回复：中位 ' + seconds(speed.total?.p50Ms) + '\n最近一次：排队 ' + seconds(speed.queue?.lastMs) + '，准备 ' + seconds(speed.preparation?.lastMs) + '，模型 ' + seconds(speed.model?.lastMs) + '，发送 ' + seconds(speed.send?.lastMs); }
  if (text === '语音状态') return bot.speech.description();
  if (text === '抖音状态') return bot.douyin.auth.description();
  if (text === '抖音授权') { if (!bot.management) return '管理页尚未启动。'; return '打开个人管理页里的“抖音授权”完成账号授权：\n' + bot.management.link(user); }
  if ((m = text.match(/^检查草稿\s*(\d+)$/u))) return bot.douyin.check(user, Number(m[1]));
  if (text === '创建备份') { if (!bot.backups) return '自动备份服务尚未启动。'; const result = await bot.backups.create(user, 'manual'); return '已创建并校验备份：' + result.id; }
  if (text === '备份状态') { if (!bot.backups) return '自动备份服务尚未启动。'; const rows = await bot.backups.list(user); return '自动备份：' + (bot.config.backupEnabled === false ? '已关闭' : '已开启，每 ' + (bot.config.backupHours ?? 24) + ' 小时保存') + '；保留最近 ' + (bot.config.backupKeep ?? 7) + ' 份。\n当前 ' + rows.length + ' 份，最近一份：' + (rows[0] ? new Date(rows[0].at).toLocaleString('zh-CN', { timeZone: bot.config.proactiveTimezone || 'Asia/Shanghai' }) : '尚未创建') + (bot.backups.lastError ? '\n最近备份失败，请检查磁盘和日志。' : ''); }
  return null;
}
