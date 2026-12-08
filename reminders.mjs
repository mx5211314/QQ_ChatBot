const MINUTE = 60000;
const number = value => {
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value === '半') return 0.5;
  const digits = { 零:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
  if (value.includes('十')) { const [a,b] = value.split('十'); return (digits[a] || 1) * 10 + (digits[b] || 0); }
  return digits[value];
};
function parts(at, zone) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' })
    .formatToParts(at).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
}
export function zonedTime(year, month, day, hour, minute, zone) {
  const target = Date.UTC(year, month - 1, day, hour, minute); let guess = target;
  for (let i = 0; i < 4; i++) { const p = parts(guess, zone); guess += target - Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute); }
  const p = parts(guess, zone);
  if (p.year !== year || p.month !== month || p.day !== day || p.hour !== hour || p.minute !== minute) throw new Error('这个时间在当前时区不存在，请换一个时间。');
  return guess;
}
export function parseWhen(input, now = Date.now(), zone = 'Asia/Shanghai') {
  const text = String(input).trim().replace(/^在/u,'');
  const relative = text.match(/^([\d.]+|[一二两三四五六七八九十半]+)(分钟|小时|天|秒)(?:以)?后/u);
  if (relative) {
    const count = number(relative[1]); const unit = { 秒:1000, 分钟:MINUTE, 小时:60*MINUTE, 天:86400000 }[relative[2]];
    if (!(count>0) || count * unit > 366 * 86400000) throw new Error('提醒时间需在未来一年内。');
    return { at: now + count * unit, consumed: relative[0].length, repeat: null };
  }
  const match = text.match(/^(?:(每天|每周[一二三四五六日天])\s*|(?:(今天|明天|后天|大后天)|(?:(\d{4})[-年/.])?(\d{1,2})[-月/.](\d{1,2})日?|(?:下周|周|星期)([一二三四五六日天]))\s*)?(凌晨|早上|上午|中午|下午|晚上|傍晚)?\s*([\d]{1,2}|[一二两三四五六七八九十]+)(?:[:：点时])([\d]{1,2}|半|[一二三四五六七八九十]+)?分?/u);
  if (!match) throw new Error('请说清时间，例如“十分钟后提醒我关火”或“明天下午三点提醒我交材料”。');
  const p = parts(now, zone); let hour = number(match[8]), minute = match[9] === '半' ? 30 : match[9] ? number(match[9]) : 0;
  if (['下午','晚上','傍晚'].includes(match[7]) && hour < 12) hour += 12;
  if (match[7] === '凌晨' && hour === 12) hour = 0;
  if (match[7] === '中午' && hour < 11) hour += 12;
  if (hour > 23 || minute > 59 || !Number.isFinite(hour) || !Number.isFinite(minute)) throw new Error('时分格式无效。');
  const year=Number(match[3]||p.year),month=match[4]?Number(match[4]):p.month,day=match[5]?Number(match[5]):p.day;
  let date = new Date(Date.UTC(year,month-1,day));
  if(date.getUTCFullYear()!==year||date.getUTCMonth()+1!==month||date.getUTCDate()!==day)throw new Error('日期不存在，请检查年月日。');
  if (match[2]) date.setUTCDate(date.getUTCDate() + { 今天:0, 明天:1, 后天:2, 大后天:3 }[match[2]]);
  const weekday = match[6] || match[1]?.match(/每周(.)/)?.[1];
  if (weekday) {
    const target = { 一:1, 二:2, 三:3, 四:4, 五:5, 六:6, 日:0, 天:0 }[weekday];
    let offset = (target - date.getUTCDay() + 7) % 7;
    if (text.startsWith('下周')) offset = 7 - ((date.getUTCDay()+6)%7) + ((target+6)%7);
    date.setUTCDate(date.getUTCDate()+offset);
  }
  let at = zonedTime(date.getUTCFullYear(),date.getUTCMonth()+1,date.getUTCDate(),hour,minute,zone);
  const repeat = match[1] === '每天' ? { days:1, hour, minute } : match[1]?.startsWith('每周') ? { days:7, hour, minute } : null;
  if (at <= now && (repeat || !match[2] && !match[4] && !match[6])) { date.setUTCDate(date.getUTCDate() + (repeat?.days || 1)); at = zonedTime(date.getUTCFullYear(),date.getUTCMonth()+1,date.getUTCDate(),hour,minute,zone); }
  if (at <= now) throw new Error('这个时间已经过去，请指定未来的时间。');
  return { at, consumed:match[0].length, repeat };
}
export const formatTime = (at, zone = 'Asia/Shanghai') => new Intl.DateTimeFormat('zh-CN', { timeZone:zone, dateStyle:'medium', timeStyle:'short' }).format(new Date(at));
export class ReminderService {
  constructor({ config, hub, qq, canRun = () => true, runExclusive = async (_u, action) => action(), now = Date.now, log = () => {} }) {
    Object.assign(this,{config,hub,qq,canRun,runExclusive,now,log}); this.timer = null; this.running = null; this.stopped = true;
  }
  async initialize() {
    for (const user of await this.hub.discover()) { const s = await this.hub.get(user); let changed = false;
      for (const reminder of s.reminders) if (reminder.status === 'sending') { reminder.status = 'uncertain'; changed = true; }
      if (changed) await this.hub.save(user);
    } return this;
  }
  start() { this.stopped = false; this.timer = setInterval(() => { void this.tick().catch(() => this.log('提醒检查失败，已保留任务。')); }, 10000); this.timer.unref(); }
  async stop() { this.stopped = true; clearInterval(this.timer); await this.running; }
  async add(user, text, when) {
    if (!text || text.length > 500 || !Number.isFinite(when.at) || when.at <= this.now()) throw new Error('提醒内容或时间无效。');
    const s = await this.hub.get(user); if (s.reminders.filter(x => ['pending','sending'].includes(x.status)).length >= 200) throw new Error('待提醒较多，请先清理。');
    const item = { id:s.nextId++, text, at:when.at, repeat:when.repeat || null, status:'pending', createdAt:this.now(), attempts:0 };
    s.reminders.push(item); await this.hub.save(user); return item;
  }
  tick() {
    if (this.running) return this.running;
    this.running = this.dispatch().finally(() => { this.running = null; }); return this.running;
  }
  async dispatch() {
    if (this.stopped || !this.canRun()) return false;
    for (const user of await this.hub.discover()) {
      if (this.config.allowedUsers?.size && !this.config.allowedUsers.has(user)) continue;
      const s = await this.hub.get(user); if (s.busyUntil > this.now()) continue;
      const item = s.reminders.find(x => x.status === 'pending' && x.at <= this.now()); if (!item) continue;
      await this.runExclusive(user, async () => {
        if (this.stopped || !this.canRun() || item.status !== 'pending' || s.busyUntil > this.now()) return;
        item.status = 'sending'; item.attempts++; await this.hub.save(user);
        try {
          const result = await this.qq.sendProactiveText(user, '提醒：' + item.text + (item.at < this.now()-MINUTE ? '\n（原定 '+formatTime(item.at,this.config.proactiveTimezone)+'，现在补送。）' : ''), Math.floor(this.now()/1000)+item.id);
          if (!result?.id) throw new Error('missing_message_id');
          item.status = 'sent'; item.sentAt = this.now();
          if (item.repeat) {
            const p = parts(item.at, this.config.proactiveTimezone); const date = new Date(Date.UTC(p.year,p.month-1,p.day));
            do { date.setUTCDate(date.getUTCDate()+item.repeat.days); item.at = zonedTime(date.getUTCFullYear(),date.getUTCMonth()+1,date.getUTCDate(),item.repeat.hour,item.repeat.minute,this.config.proactiveTimezone); } while(item.at <= this.now());
            item.status = 'pending';
          }
        } catch (error) { item.status = [400,401,403,404,429].includes(error.status) ? 'blocked' : 'uncertain'; item.error = String(error.code || error.status || 'unknown').slice(0,64); }
        await this.hub.save(user);
      }); return true;
    } return false;
  }
}
