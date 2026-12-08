export function validateLife(value) {
  if(value===undefined)return;
  const fail=()=>{throw new Error('共同经历或兴趣备份格式无效。');};
  if(!value||!Number.isSafeInteger(value.nextId)||value.nextId<1)fail();
  for(const key of ['moments','interests','shares','feedback','journals','timings'])if(!Array.isArray(value[key]))fail();
  if(value.moments.some(x=>!x||!Number.isSafeInteger(x.id)||x.id<1||x.id>=value.nextId||!['moment','joke'].includes(x.kind)||typeof x.text!=='string'||x.text.length>600||!Number.isFinite(x.at)||!x.source||!Number.isFinite(x.source.at)||typeof x.source.user!=='string'||typeof x.source.topic!=='string'))fail();
  if(value.interests.some(x=>!x||!Number.isSafeInteger(x.id)||x.id<1||x.id>=value.nextId||typeof x.name!=='string'||x.name.length>100||typeof x.enabled!=='boolean'||!Number.isFinite(x.score)||!Number.isFinite(x.at)))fail();
  if(value.shares.some(x=>!x||typeof x.url!=='string'||!/^https?:\/\//u.test(x.url)||typeof x.key!=='string'||typeof x.contentKey!=='string'||typeof x.title!=='string'||!Number.isFinite(x.at)))fail();
  if(value.feedback.some(x=>!x||typeof x.url!=='string'||typeof x.positive!=='boolean'||typeof x.quote!=='string'||!Number.isFinite(x.at)))fail();
  if(value.journals.some(x=>!x||!Number.isSafeInteger(x.id)||x.id<1||x.id>=value.nextId||typeof x.text!=='string'||x.text.length>30000||typeof x.key!=='string'||typeof x.startDay!=='string'||typeof x.endDay!=='string'||!Array.isArray(x.sources)||!Number.isFinite(x.at)))fail();
  if(value.timings.length>200||value.timings.some(x=>!x||['totalMs','firstReplyMs','queueMs','modelMs','sendMs'].some(k=>!Number.isFinite(x[k])||x[k]<0)))fail();
  if(value.dismissedReviews!==undefined&&(!Array.isArray(value.dismissedReviews)||value.dismissedReviews.some(x=>typeof x!=='string')))fail();
}
