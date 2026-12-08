import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PROACTIVE_INSTRUCTIONS } from './persona.mjs';

const MINUTE=60000, HOUR=60*MINUTE, DAY=24*HOUR;
const hash=value=>createHash('sha256').update(value).digest('hex');
export function proactiveCommand(text){
  const value=String(text||'').trim();
  if(['别主动找我了','先别主动找我了','不要主动发消息','先别打扰我','别主动找我','先别主动找我'].includes(value))return '暂停';
  if(['可以主动找我了','你可以主动找我了','以后可以主动找我','继续主动找我','恢复主动聊天'].includes(value))return '继续';
  const match=value.match(/^\/?主动聊天(?:\s+(开启|继续|暂停|关闭|状态))?$/);
  return match?(match[1]||'状态'):null;
}

export class ProactiveChat {
  constructor({config,ai,qq,history,log=()=>{},now=Date.now,random=Math.random,canRun=()=>true,runExclusive=(_user,job)=>job()}){
    Object.assign(this,{config,ai,qq,history,log,now,random,canRun,runExclusive});
    this.file=join(config.root,'data','proactive.json');
    this.state={version:1,schedulePolicy:2,ownerId:null,enabled:Boolean(config.proactiveEnabled),lastUserAt:null,lastActivityAt:null,
      nextDueAt:null,lastSentAt:null,day:'',dailyCount:0,unanswered:0,mode:'unknown',wakeupCycles:[],sequence:0,
      blocked:false,lastError:null,pendingDelivery:null,sent:0};
    this.revision=0;this.running=null;this.timer=null;this.writes=Promise.resolve();this.stopped=false;
  }
  async initialize(){
    try{
      const data=JSON.parse(await readFile(this.file,'utf8'));
      if(data?.version!==1||typeof data.enabled!=='boolean'||(data.ownerId!==null&&typeof data.ownerId!=='string')||
        !Number.isSafeInteger(data.unanswered)||data.unanswered<0||!Array.isArray(data.wakeupCycles)||
        !['unknown','active','wakeup'].includes(data.mode)||!Number.isInteger(data.sequence)||data.sequence<0||
        !Number.isInteger(data.dailyCount)||data.dailyCount<0)throw new Error('invalid_state');
      for(const field of ['lastUserAt','lastActivityAt','nextDueAt','lastSentAt']){
        if(data[field]!==null&&(!Number.isFinite(data[field])||data[field]<0))throw new Error('invalid_state');
      }
      if(data.ownerId&&this.config.proactiveOwnerHash&&hash(data.ownerId)!==this.config.proactiveOwnerHash)throw new Error('owner_mismatch');
      this.state={...this.state,...data};
      let changed=false;
      // 旧版尚未绑定的默认关闭不是用户暂停；有归属的暂停继续保留。
      if(!data.ownerId&&!data.enabled&&this.config.proactiveEnabled){this.state.enabled=true;changed=true;}
      // 发送前先占用额度；意外退出后的未确认发送不重放，避免收到重复消息。
      if(this.state.pendingDelivery){
        this.state.pendingDelivery=null;changed=true;
        if(this.state.enabled&&!this.state.blocked)this.state.nextDueAt=this.schedule(this.now());
      }
      // 升级安排时保留已绑定账号、暂停和平台拒收状态。
      if(data.schedulePolicy!==2){
        this.state.schedulePolicy=2;changed=true;
        if(this.state.ownerId&&this.state.enabled&&!this.state.blocked)this.state.nextDueAt=this.schedule(Math.max(this.now(),this.state.lastActivityAt||0));
      }else if(this.state.enabled&&!this.state.blocked&&this.state.nextDueAt&&this.quiet(this.state.nextDueAt)){
        this.state.nextDueAt=this.available(this.state.nextDueAt);changed=true;
      }
      if(changed)await this.persist();
    }catch(error){if(error.code!=='ENOENT')throw new Error('主动聊天状态文件无效，请检查 data/proactive.json。');}
    if(!this.state.ownerId&&this.config.allowedUsers?.size===1)await this.adoptOwner([...this.config.allowedUsers][0]);
    return this;
  }
  persist(){
    const snapshot=JSON.stringify(this.state),tmp=this.file+'.'+randomUUID()+'.tmp';
    const task=this.writes.catch(()=>{}).then(async()=>{
      await mkdir(join(this.config.root,'data'),{recursive:true});
      try{await writeFile(tmp,snapshot,{encoding:'utf8',mode:0o600});await rename(tmp,this.file);}
      finally{await rm(tmp,{force:true});}
    });
    this.writes=task;return task;
  }
  permitted(userId){
    return !(this.config.allowedUsers?.size&&!this.config.allowedUsers.has(userId))&&
      (!this.config.proactiveOwnerHash||hash(userId)===this.config.proactiveOwnerHash)&&
      (!this.state.ownerId||this.state.ownerId===userId);
  }
  timezone(){return this.config.proactiveTimezone||'Asia/Shanghai';}
  parts(time){
    return Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:this.timezone(),year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(time)).map(p=>[p.type,p.value]));
  }
  day(time){const p=this.parts(time);return p.year+'-'+p.month+'-'+p.day;}
  quiet(time){const hour=Number(this.parts(time).hour);return hour>=19||hour<9;}
  sample(){return Math.max(0,Math.min(1,this.random()));}
  available(time){
    if(!this.quiet(time))return Math.round(time);
    // 跳到下一段白天，并错开开场时间，避免早上九点集中补发。
    let opening=time;
    for(let attempt=0;attempt<4&&this.quiet(opening);attempt++){
      const p=this.parts(opening),hour=Number(p.hour);
      const hours=hour>=19?24-hour+9:9-hour;
      opening+=hours*HOUR-Number(p.minute)*MINUTE-Number(p.second)*1000;
      opening=Math.floor(opening/1000)*1000;
    }
    return Math.round(opening+(15+75*this.sample())*MINUTE);
  }
  schedule(from){
    const min=this.config.proactiveMinMinutes??30,max=this.config.proactiveMaxMinutes??120;
    let delay=(min+this.sample()*(max-min))*MINUTE;
    if(this.state.unanswered===1)delay*=2;
    else if(this.state.unanswered===2)delay=Math.max(delay*4,4*HOUR);
    else if(this.state.unanswered>=3)delay=Math.max(delay*8,(24+24*this.sample())*HOUR);
    return this.available(from+delay);
  }
  dailyLimited(time){
    const limit=this.config.proactiveDailyLimit??0;
    return limit>0&&this.state.day===this.day(time)&&this.state.dailyCount>=limit;
  }
  wakeupCycle(now){
    if(this.state.lastUserAt===null)return null;
    const elapsed=now-this.state.lastUserAt;
    return elapsed<0||elapsed>=30*DAY?null:elapsed<DAY?0:elapsed<3*DAY?1:elapsed<7*DAY?2:3;
  }
  nextWakeup(now){
    const s=this.state;if(s.lastUserAt===null)return null;
    const boundaries=[0,DAY,3*DAY,7*DAY];
    const cycle=boundaries.findIndex((offset,index)=>s.lastUserAt+offset>now&&!s.wakeupCycles.includes(index));
    return cycle<0?null:this.available(s.lastUserAt+boundaries[cycle]+(15+45*this.sample())*MINUTE);
  }
  async adoptOwner(userId){
    if(this.state.ownerId||!this.state.enabled||!this.config.proactiveEnabled||!this.permitted(userId))return false;
    this.state.ownerId=userId;const now=this.now();
    this.state.lastUserAt=now;this.state.lastActivityAt=now;
    this.state.nextDueAt=this.state.blocked?null:this.schedule(now);this.revision++;
    await this.persist();return true;
  }
  noteIncoming(userId,text=''){
    if(!this.permitted(userId))return false;
    const s=this.state;
    // 个人机器人默认沿用首个获准的正常会话，不需要开启口令。
    if(!s.ownerId){if(!this.config.proactiveEnabled)return false;s.ownerId=userId;}
    this.revision++;const now=this.now();
    s.lastUserAt=now;s.lastActivityAt=now;s.unanswered=0;s.wakeupCycles=[];
    if(['暂停','关闭'].includes(proactiveCommand(text)))s.enabled=false;
    s.nextDueAt=s.enabled&&!s.blocked?this.schedule(now):null;
    void this.persist().catch(()=>this.log('主动联系状态保存失败，请检查本地 data 目录。'));
    return true;
  }
  async afterReply(userId){
    const s=this.state;if(s.ownerId!==userId)return;
    s.lastActivityAt=this.now();if(s.enabled&&!s.blocked)s.nextDueAt=this.schedule(s.lastActivityAt);
    await this.persist();
  }
  async command(userId,text){
    const action=proactiveCommand(text);if(!action)return null;
    if(!this.permitted(userId))return '主动联系只对当前已授权的账号开放。';
    const s=this.state;
    if(['开启','继续'].includes(action)){
      s.ownerId=userId;s.enabled=true;s.blocked=false;s.lastError=null;this.revision++;
      const now=this.now();s.lastUserAt=now;s.lastActivityAt=now;s.unanswered=0;s.wakeupCycles=[];s.nextDueAt=this.schedule(now);
      await this.persist();
      return '好，白天我会偶尔找你聊两句，有时隔一会儿，有时隔久些；你没回时我就放慢，不催你。19:00 到次日 09:00 不主动打扰。想暂停时直接说“先别主动找我了”就好。'+((this.config.proactiveDailyLimit??0)>0?'当前另外设置了每天最多 '+this.config.proactiveDailyLimit+' 次尝试。':'')+'实际发送仍受 QQ 权限和额度影响。';
    }
    if(['暂停','关闭'].includes(action)){
      s.ownerId||=userId;s.enabled=false;s.nextDueAt=null;this.revision++;await this.persist();
      return '好，我先安静待着，你想聊时直接找我。说“可以主动找我了”就恢复。';
    }
    if(!s.ownerId)return this.config.proactiveEnabled?'主动联系默认开启，正常聊一句就会自动绑定当前会话。':'主动联系的自动开启已在配置中关闭，可说“可以主动找我了”开启当前会话。';
    if(s.blocked)return '主动联系暂时受 QQ 权限或额度限制，已停止尝试；处理后可发“/主动聊天 继续”再试。';
    if(!s.enabled)return '主动联系已暂停。说“可以主动找我了”就恢复。';
    const planned=s.nextDueAt?new Intl.DateTimeFormat('zh-CN',{timeZone:this.timezone(),month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(s.nextDueAt)):null;
    return '主动联系已开启；'+(planned?'下一次最早在 '+planned+' 左右，内容不合适会跳过。':'等待下一次合适的联系时机。')+'当前模式：'+(s.mode==='wakeup'?'QQ 互动召回（受平台周期额度限制）':s.mode==='active'?'QQ 主动消息':'等待实际验证 QQ 权限')+'。19:00 到次日 09:00 不主动联系；'+((this.config.proactiveDailyLimit??0)>0?'每天最多 '+this.config.proactiveDailyLimit+' 次尝试。':'不固定每日次数。')+(s.unanswered?'最近未收到回复，联系间隔会逐渐拉长。':'你发消息后会重新安排。');
  }
  status(){
    const s=this.state;
    return {enabled:s.enabled,bound:Boolean(s.ownerId),autoBind:Boolean(this.config.proactiveEnabled),mode:s.mode,blocked:s.blocked,quietHours:'19:00-09:00',timeZone:this.timezone(),
      cadence:'natural',minMinutes:this.config.proactiveMinMinutes??30,maxMinutes:this.config.proactiveMaxMinutes??120,dailyLimit:this.config.proactiveDailyLimit??0,
      unanswered:s.unanswered,dailyCount:s.day===this.day(this.now())?s.dailyCount:0,nextDueAt:s.nextDueAt,lastSentAt:s.lastSentAt,sent:s.sent,lastError:s.lastError};
  }
  start(){
    if(this.timer)return;this.stopped=false;
    this.timer=setInterval(()=>{void this.tick().catch(()=>this.log('主动聊天检查失败，请检查本地状态目录。'));},30000);this.timer.unref?.();
  }
  async stop(){this.stopped=true;clearInterval(this.timer);this.timer=null;if(this.running)await this.running.catch(()=>{});await this.writes.catch(()=>{});}
  tick(){
    if(this.running)return this.running;
    const s=this.state,now=this.now();
    if(this.stopped||!s.enabled||!s.ownerId||s.blocked||!s.nextDueAt||now<s.nextDueAt)return Promise.resolve(false);
    if(this.quiet(now)){s.nextDueAt=this.available(now);return this.persist().then(()=>false);}
    if(!this.canRun()||this.dailyLimited(now))return Promise.resolve(false);
    this.running=Promise.resolve(this.runExclusive(s.ownerId,()=>this.dispatch())).finally(()=>{this.running=null;});return this.running;
  }
  async dispatch(){
    const s=this.state,owner=s.ownerId,revision=this.revision;
    const now=this.now();
    if(this.companionHub&&(await this.companionHub.get(owner)).busyUntil>now)return false;
    if(this.desk&&!await this.desk.backgroundAllowed(owner))return false;
    if(!this.permitted(owner)||this.stopped||!s.enabled||s.blocked||!s.nextDueAt||now<s.nextDueAt||this.quiet(now)||!this.canRun()||this.dailyLimited(now))return false;
    const cycle=this.wakeupCycle(this.now());
    if(s.mode==='wakeup'&&(cycle===null||s.wakeupCycles.includes(cycle))){s.nextDueAt=this.nextWakeup(this.now());await this.persist();return false;}
    let answer,conversation;
    try{
      conversation=await this.history.get(owner);
      if(!conversation.some(m=>m.role==='user')){s.nextDueAt=this.schedule(this.now());await this.persist();return false;}
      const clock=new Intl.DateTimeFormat('zh-CN',{timeZone:this.timezone(),dateStyle:'medium',timeStyle:'short'}).format(new Date(this.now()));
      const elapsed=Math.max(0,Math.round((this.now()-s.lastUserAt)/MINUTE));
      const surfContext=this.life?await this.life.readingContext(owner,{proactive:true}):await this.surf?.context(owner);
      const memoryContext=await this.companion?.context(owner);
      const extraContext=(this.companionHub&&(await this.companion?.status(owner))?.enabled?await this.companionHub.context(owner):'')+(this.life?await this.life.context(owner):'');
      answer=(await this.ai.reply([...conversation,{role:'user',content:'[定时触发，并非用户新发消息] 请按本轮说明决定是否主动接话，只输出待发正文或 [SKIP]。'}],{
        systemContext:PROACTIVE_INSTRUCTIONS+' 当前时间：'+clock+'；距用户上次发消息约 '+elapsed+' 分钟；连续主动联系未回复 '+s.unanswered+' 次，未回复时不要追问近况或重复问候。'+(memoryContext?'\n'+memoryContext:'')+(extraContext?'\n'+extraContext:'')+(surfContext?'\n确有新鲜见闻时可以自然分享下面已读的内容，引用时保留来源；没有合适内容仍然跳过。\n'+surfContext:''),allowTools:false,timeoutMs:45000,
      })).trim();
      try{await this.companionHub?.measure(owner,'proactive',this.ai.lastMetrics);}catch{this.log('主动聊天统计保存失败。');}
    }catch(error){
      try{await this.companionHub?.measure(owner,'proactive',{});await this.desk?.diagnose(owner,'proactive',error);}catch{}
      if(this.stopped||revision!==this.revision||!s.enabled)return false;
      s.nextDueAt=this.available(this.now()+HOUR);s.lastError={kind:'model',status:null,code:cleanCode(error?.code)};await this.persist();this.log('主动聊天生成失败，稍后再检查。');return false;
    }
    // 用户在生成期间发来消息或暂停时丢弃草稿，不插话，不把草稿写进历史。
    if(this.stopped||revision!==this.revision||!s.enabled||s.blocked||!this.canRun(true)||this.quiet(this.now()))return false;
    if(!answer||answer==='[SKIP]'||Buffer.byteLength(answer)>1200||[...answer].length>240){s.nextDueAt=this.schedule(this.now());await this.persist();return false;}
    const sentAt=this.now(),day=this.day(sentAt);
    if(s.day!==day){s.day=day;s.dailyCount=0;}
    if(this.dailyLimited(sentAt))return false;
    const unansweredBefore=s.unanswered;
    s.sequence=Math.max(s.sequence+1,Math.floor(sentAt/1000));s.dailyCount++;s.unanswered++;
    s.nextDueAt=this.schedule(sentAt);
    s.pendingDelivery={at:sentAt,sequence:s.sequence};await this.persist();
    if(this.stopped||revision!==this.revision||!s.enabled||!this.canRun(true)||this.quiet(this.now())){
      s.pendingDelivery=null;s.dailyCount--;
      if(revision===this.revision){s.unanswered=unansweredBefore;s.nextDueAt=s.enabled?this.schedule(this.now()):null;}
      await this.persist();return false;
    }
    let wakeup=s.mode==='wakeup';
    try{
      try{await this.qq.sendProactiveText(owner,answer,s.sequence,{wakeup});}
      catch(error){
        if(!wakeup&&String(error?.code)==='40034105'&&cycle!==null&&!s.wakeupCycles.includes(cycle)&&revision===this.revision&&s.enabled&&!this.stopped&&!this.quiet(this.now())&&this.canRun(true)){
          wakeup=true;await this.qq.sendProactiveText(owner,answer,s.sequence,{wakeup:true});
        }else throw error;
      }
    }catch(error){
      s.pendingDelivery=null;const code=cleanCode(error?.code);
      s.lastError={kind:'qq',status:Number.isInteger(error?.status)?error.status:null,code};
      if(code==='40034122'){
        if(cycle!==null&&!s.wakeupCycles.includes(cycle))s.wakeupCycles.push(cycle);
        s.mode='wakeup';s.nextDueAt=this.nextWakeup(this.now());
      }else if(['40034105','40034123','40054004','40054013'].includes(code)||[401,403].includes(error?.status)){
        s.blocked=true;s.nextDueAt=null;
      }else s.nextDueAt=this.available(this.now()+6*HOUR);
      await this.persist();this.log('QQ 主动联系未确认成功，已记录错误码并停止即时重试。');return false;
    }
    s.mode=wakeup?'wakeup':'active';s.lastSentAt=sentAt;s.sent++;s.lastError=null;s.pendingDelivery=null;
    if(wakeup&&revision===this.revision&&!s.wakeupCycles.includes(cycle))s.wakeupCycles.push(cycle);
    if(wakeup&&revision===this.revision)s.nextDueAt=this.nextWakeup(sentAt);
    // QQ 已确认成功后，本地保存异常不能被误报为发送失败或触发发送重试。
    try{await this.persist();}catch{this.log('主动消息已发送，但发送记录保存失败，请检查 data 目录。');}
    try{await this.history.save(owner,[...conversation,{role:'assistant',content:answer}]);}
    catch{this.log('主动消息已发送，但聊天记忆保存失败，请检查 data 目录。');}
    try{await this.life?.recordShared(owner,answer);}catch{this.log('分享出处保存失败。');}
    this.log('已发送一条经授权的 QQ 主动聊天消息。');return true;
  }
}
function cleanCode(value){return String(value||'').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64);}
