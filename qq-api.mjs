import { requestJson,ApiError } from './http.mjs';

export class QqApi {
  constructor(config, fetchImpl = fetch, now = Date.now) {
    this.config = config; this.fetch = fetchImpl; this.now = now;
    this.token = null; this.tokenPromise = null;
    this.streamRetryAt = 0;
  }

  async accessToken() {
    if (this.token && this.token.expires > this.now()) return this.token.value;
    if (!this.tokenPromise) {
      this.tokenPromise = this.fetchToken().finally(() => { this.tokenPromise = null; });
    }
    return this.tokenPromise;
  }

  async fetchToken() {
    const data = await requestJson(this.fetch, 'QQ 访问凭证', this.config.qqBase + '/app/getAppAccessToken', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.config.appId, clientSecret: this.config.appSecret }),
    });
    const ttl = Number(data.expires_in);
    if (typeof data.access_token !== 'string' || !Number.isFinite(ttl) || ttl <= 0) {
      throw new Error('QQ 没有返回有效访问凭证，请检查 AppID 和 AppSecret。');
    }
    this.token = { value: data.access_token, expires: this.now() + Math.max(1, ttl - 45) * 1000 };
    return this.token.value;
  }

  async request(path, body, retry = true, timeout = 15000) {
    const token = await this.accessToken();
    try {
      return await requestJson(this.fetch, 'QQ API', this.config.qqBase + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'QQBot ' + token, 'Content-Type': 'application/json', 'X-Union-Appid': this.config.appId },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }, timeout);
    } catch (error) {
      if (error.status === 401 && retry) {
        // 其他并发请求可能已经刷新了令牌，不覆盖它。
        if (this.token?.value === token) this.token = null;
        return this.request(path, body, false, timeout);
      }
      throw error;
    }
  }

  async gateway() {
    const data = await this.request('/gateway');
    if (typeof data.url !== 'string' || !data.url.startsWith('wss://')) {
      throw new Error('QQ 未返回有效的 WSS 地址，请检查机器人的事件订阅方式。');
    }
    return data.url;
  }

  async sendText(userId, messageId, content, sequence = 1) {
    const data=await this.request('/v2/users/' + encodeURIComponent(userId) + '/messages', {
      msg_type: 0, content, msg_id: messageId, msg_seq: sequence,
    });
    if(typeof data?.id!=='string'||!data.id)throw new ApiError('QQ 普通消息',200,'missing_message_id');return data;
  }

  async sendProactiveText(userId,content,sequence,{wakeup=false}={}) {
    const data=await this.request('/v2/users/'+encodeURIComponent(userId)+'/messages',{
      msg_type:0,content,msg_seq:sequence,...(wakeup?{is_wakeup:true}:{}),
    });
    if(typeof data?.id!=='string'||!data.id){
      const code=String(data?.code||'missing_message_id').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64);
      throw new ApiError('QQ 主动消息',200,code);
    }
    return data;
  }

  async sendMedia(userId, messageId, {url, bytes, name='image.png', type=1}, sequence=1) {
    if(![1,2,3,4].includes(type))throw new Error('不支持的媒体类型。');
    if(!url&&!bytes)throw new Error('媒体内容不能为空。');
    if(bytes&&bytes.length>5*1024*1024)throw new Error('直接发送的媒体不能超过 5 MB。');
    const uploaded=await this.request('/v2/users/'+encodeURIComponent(userId)+'/files',{
      file_type:type,srv_send_msg:false,
      ...(bytes?{file_name:name,file_data:Buffer.from(bytes).toString('base64')}:{url}),
    });
    if(!uploaded.file_info)throw new Error('QQ 未返回媒体凭据，未发送该媒体。');
    const data=await this.request('/v2/users/'+encodeURIComponent(userId)+'/messages',{
      msg_type:7,media:{file_info:uploaded.file_info},msg_id:messageId,msg_seq:sequence,
    });
    if(typeof data?.id!=='string'||!data.id)throw new ApiError('QQ 媒体消息',200,'missing_message_id');return data;
  }

  canStream() { return this.now() >= this.streamRetryAt; }

  async sendStream(userId,messageId,content,{id,index=0,done=false,sequence=1}={}) {
    if(!this.canStream())throw new Error('QQ 流式接口暂不可用。');
    try{const result=await this.request('/v2/users/'+encodeURIComponent(userId)+'/stream_messages',{
      input_mode:'replace',input_state:done?10:1,index,content_type:'text',content_raw:content,
      msg_id:messageId,msg_seq:sequence,...(id?{stream_msg_id:id}:{}),
    },true,3000);
      if(!id&&(typeof result?.id!=='string'||!result.id))throw new ApiError('QQ 流式消息',200,'missing_message_id');
      return result;
    }catch(error){
      // 未开通权限时避免每条消息重复等待；临时网络故障稍后再尝试流式。
      this.streamRetryAt=this.now()+([400,403,404,405].includes(error?.status)?10*60*1000:60*1000);
      throw error;
    }
  }
}
