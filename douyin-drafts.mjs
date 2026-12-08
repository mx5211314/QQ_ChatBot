import { readFile } from 'node:fs/promises';
import { DouyinAuth } from './douyin-auth.mjs';
export class DouyinDrafts {
  constructor({config,hub,fetchImpl=fetch}){Object.assign(this,{config,hub,fetch:fetchImpl});this.auth=new DouyinAuth(config,{fetchImpl});}
  async create(user,{title,text,imageIndexes=[]}){
    if(!title||title.length>100||!text||title.length+text.length+1>1000)throw new Error('草稿标题需 1～100 字，标题和正文合计不超过 1000 字。');
    const s=await this.hub.get(user),available=s.images.filter(x=>x.expiresAt>this.hub.now()&&(!x.topic||x.topic===s.topic));
    const selected=imageIndexes.length?imageIndexes.map(i=>available[i]):available.slice(-3);
    if(selected.some(x=>!x))throw new Error('草稿引用的图片编号不存在。');
    const draft={id:s.nextId++,title,text,images:selected.map(x=>x.blob),status:'draft',at:this.hub.now()};s.drafts.push(draft);await this.hub.save(user);return draft;
  }
  async call(path,body,credentials){
    const response=await this.fetch('https://open.douyin.com'+path,{method:'POST',headers:{'access-token':credentials?.accessToken||this.config.douyinToken,...(body instanceof FormData?{}:{'Content-Type':'application/json'})},body:body instanceof FormData?body:JSON.stringify(body),signal:AbortSignal.timeout(45000)});
    if(!response.ok)throw new Error('抖音接口失败（HTTP '+response.status+'）。');
    const result=await response.json();if(result.data?.error_code||result.extra?.error_code)throw new Error('抖音接口拒绝请求，错误码 '+String(result.data?.error_code||result.extra?.error_code).replace(/[^\d]/g,'')+'。');return result.data;
  }
  async publish(user,id){
    const s=await this.hub.get(user),draft=s.drafts.find(x=>x.id===id);if(!draft)return '没有这个草稿编号。';
    if(draft.status==='published')return '这份草稿已提交，作品编号：'+draft.itemId+'。';
    if(['publishing','uncertain'].includes(draft.status))return '这份草稿的上次发布结果未确认，请先在抖音创作者中心核对，避免重复发布。';
    this.auth.config=this.config;this.auth.fetch=this.fetch;const credentials=await this.auth.credentials(user);
    if(!credentials)return '草稿已保存，但还缺 DOUYIN_ACCESS_TOKEN、DOUYIN_OPEN_ID 或账号授权，以及应用图文发布权限。配置后再明确发送“发布草稿 '+id+'”。';
    if(!draft.images.length)return '这份草稿没有配图，请先在管理页为草稿选择图片。';
    const uploaded=[];
    for(const blob of draft.images.slice(0,30)){const bytes=await readFile(this.hub.blobPath(user,blob));const form=new FormData();form.set('image',new Blob([bytes],{type:'image/jpeg'}),'image.jpg');const data=await this.call('/image/upload/?open_id='+encodeURIComponent(credentials.openId),form,credentials);if(!data?.image?.image_id)throw new Error('抖音没有返回图片标识。');uploaded.push(data.image.image_id);}
    draft.status='publishing';await this.hub.save(user);
    try{const data=await this.call('/api/douyin/v1/video/create_image_text/?open_id='+encodeURIComponent(credentials.openId),{text:draft.title+'\n'+draft.text,image_list:uploaded},credentials);if(!data?.item_id)throw new Error('没有返回作品编号。');draft.status='published';draft.itemId=data.item_id;draft.submittedAt=this.hub.now();await this.hub.save(user);return '已向抖音提交作品，编号：'+draft.itemId+'。平台审核和可见状态以抖音实际结果为准。';}
    catch(error){draft.status='uncertain';await this.hub.save(user);throw error;}
  }
  async check(user,id){
    const draft=(await this.hub.get(user)).drafts.find(x=>x.id===id);if(!draft)return '没有这个草稿编号。';
    if(!draft.itemId)return draft.status==='uncertain'?'上次提交结果未确认且没有作品编号，请先在抖音创作者中心核对；不会自动重发。':'这份草稿还没有返回作品编号。';
    if(!this.config.douyinLegacyVideoData)return '这份草稿已提交，作品编号：'+draft.itemId+'。审核与可见状态请在抖音创作者中心核对。旧版作品数据查询默认关闭，只有应用确认仍有对应权限时才能启用。';
    this.auth.config=this.config;this.auth.fetch=this.fetch;const credentials=await this.auth.credentials(user);if(!credentials)return '抖音尚未授权，暂时无法查询作品。';
    const data=await this.call('/video/data/?open_id='+encodeURIComponent(credentials.openId),{item_ids:[draft.itemId]},credentials);
    const item=data?.list?.find(x=>x.item_id===draft.itemId);if(!item)return '平台本次没有返回这份作品的信息，请在创作者中心核对；原发布状态保留。';
    draft.platform={checkedAt:this.hub.now(),isReviewed:item.is_reviewed??null,isTop:item.is_top??null,status:item.status??null,shareUrl:typeof item.share_url==='string'?item.share_url:''};await this.hub.save(user);
    return '已查到作品 '+draft.itemId+'。'+(typeof item.is_reviewed==='boolean'?'审核字段：'+(item.is_reviewed?'已审核':'待审核')+'。':'平台未返回可确认的审核字段。')+(draft.platform.shareUrl?'\n'+draft.platform.shareUrl:'');
  }
}
