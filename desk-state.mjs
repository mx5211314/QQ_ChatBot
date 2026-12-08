const str=(x,n)=>typeof x==='string'&&x.length<=n;
const list=(x,n)=>Array.isArray(x)&&x.length<=n;
export function newDesk(){return{version:1,nextId:1,lessons:[],ledger:[],habits:[],shortcuts:[],albums:[],avatar:{name:'搭子',icon:'🌿',background:'sage',motion:true},share:{mode:'fresh',hour:18},budget:{calls:0,tokens:0},usage:[],diagnostics:[]};}
export function validateDesk(d){
  if(d===undefined)return;const fail=()=>{throw Error('生活工作台备份格式无效。');};
  if(!d||d.version!==1||!Number.isSafeInteger(d.nextId)||d.nextId<1)fail();
  for(const [k,n]of[['lessons',30],['ledger',3000],['habits',40],['shortcuts',30],['albums',20],['usage',400],['diagnostics',60]])if(!list(d[k],n))fail();
  for(const key of ['lessons','ledger','habits','shortcuts','albums']){const ids=new Set();for(const x of d[key]){if(!x||!Number.isSafeInteger(x.id)||x.id<1||x.id>=d.nextId||ids.has(x.id))fail();ids.add(x.id);}}
  for(const x of d.lessons){if(!str(x.title,120)||!str(x.source,60000)||!list(x.cards,150))fail();for(const c of x.cards)if(!str(c.question,800)||!str(c.answer,2000)||!c.answer.trim()||!str(c.quote,3000)||!x.source.includes(c.quote)||!c.quote.includes(c.answer)||!Number.isFinite(c.due)||!Number.isInteger(c.wrong)||c.wrong<0||!Number.isInteger(c.repetitions)||c.repetitions<0)fail();}
  for(const x of d.ledger)if(!Number.isSafeInteger(x.cents)||x.cents<=0||x.cents>100000000||!['expense','income'].includes(x.kind)||!str(x.name,100)||!str(x.category,40)||!validDay(x.day))fail();
  for(const x of d.habits)if(!str(x.name,100)||!['day','week'].includes(x.period)||!Number.isInteger(x.target)||x.target<1||x.target>100||typeof x.paused!=='boolean'||!list(x.checks,1200)||x.checks.some(c=>!validDay(c.day)||!str(c.note,300))||new Set(x.checks.map(c=>c.day)).size!==x.checks.length)fail();
  for(const x of d.shortcuts)if(!str(x.name,40)||!list(x.steps,6)||!x.steps.length||x.steps.some(s=>!str(s,200)))fail();
  for(const x of d.albums)if(!str(x.title,120)||!list(x.entries,100)||x.entries.some(e=>!e||!str(e.id,80)||!str(e.text,6000)||!str(e.caption,1000)||!str(e.source,250)||e.blob&&!/^[a-f0-9]{64}\.[a-z0-9]{1,8}$/u.test(e.blob)))fail();
  if(!d.avatar||!str(d.avatar.name,40)||!['🌿','🐱','🦊','🐧','🌙','🤖'].includes(d.avatar.icon)||!['sage','sand','night','rose'].includes(d.avatar.background)||typeof d.avatar.motion!=='boolean')fail();
  if(!d.share||!['fresh','major','digest'].includes(d.share.mode)||!Number.isInteger(d.share.hour)||d.share.hour<9||d.share.hour>18||!d.budget||!Number.isSafeInteger(d.budget.calls)||d.budget.calls<0||!Number.isSafeInteger(d.budget.tokens)||d.budget.tokens<0)fail();
  if(d.usage.some(x=>!validDay(x.day)||!str(x.kind,30)||!Number.isFinite(x.calls)||x.calls<0||!Number.isFinite(x.tokens)||x.tokens<0))fail();
  if(d.diagnostics.some(x=>!Number.isFinite(x.at)||!str(x.kind,40)||!str(x.code,80)))fail();
}
export function validDay(value){return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(value)&&!Number.isNaN(Date.parse(value+'T12:00:00Z'))&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)===value;}
export const dayAt=(time,zone='Asia/Shanghai')=>new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(time));
