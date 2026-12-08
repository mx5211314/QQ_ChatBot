import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJson, userKey } from './personal-hub.mjs';

export class DouyinAuth {
  constructor(config, { fetchImpl = fetch, now = Date.now } = {}) { Object.assign(this, { config, fetch: fetchImpl, now }); this.states = new Map(); this.tokens = new Map(); this.jobs = new Map(); this.failedUntil=new Map();this.directory = join(config.root, 'data', 'douyin-auth'); }
  configured() { return Boolean(this.config.douyinClientKey && this.config.douyinClientSecret && this.config.douyinRedirectUri); }
  description() { return this.configured() ? '抖音授权入口已配置。可在个人管理页授权，令牌按返回有效期续期；实际发布和查询取决于应用获权。' : this.config.douyinToken ? '已配置手工抖音令牌。自动授权和续期还需 DOUYIN_CLIENT_KEY、DOUYIN_CLIENT_SECRET、DOUYIN_REDIRECT_URI。' : '抖音尚未授权。草稿可正常保存；账号接入需配置应用凭证、回调地址和实际获权的 scope。'; }
  async get(user) {
    if (this.tokens.has(user)) return this.tokens.get(user);
    let value = null; try { value = JSON.parse(await readFile(join(this.directory, userKey(user) + '.json'), 'utf8')); if (value.user !== user || typeof value.accessToken !== 'string' || typeof value.openId !== 'string' || !Number.isFinite(value.expiresAt)) throw new Error('invalid'); } catch (e) { if (e.code !== 'ENOENT') throw new Error('抖音授权数据无效。'); }
    if (value) this.tokens.set(user, value); return value;
  }
  async save(user, data, previous = {}) {
    if (typeof data?.access_token !== 'string' || typeof (data.open_id || previous.openId) !== 'string' || !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in) <= 0) throw new Error('抖音没有返回完整授权凭证。');
    const value = { user, accessToken: data.access_token, openId: data.open_id || previous.openId, refreshToken: data.refresh_token || previous.refreshToken || '', expiresAt: this.now() + Number(data.expires_in) * 1000, refreshExpiresAt: data.refresh_expires_in ? this.now() + Number(data.refresh_expires_in) * 1000 : previous.refreshExpiresAt || 0, scopes: data.scope || previous.scopes || '', updatedAt: this.now() };
    await mkdir(this.directory, { recursive: true }); await atomicJson(join(this.directory, userKey(user) + '.json'), value); this.tokens.set(user, value);this.failedUntil.delete(user); return value;
  }
  async call(path, values) {
    const response = await this.fetch('https://open.douyin.com' + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values), signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('抖音授权接口失败（HTTP ' + response.status + '）。');
    const result = await response.json(), data = result.data;
    if (data?.error_code || result.extra?.error_code || !data) throw new Error('抖音授权未成功，请核对应用权限或重新授权。');
    return data;
  }
  authorize(user) {
    if (!this.configured()) throw new Error(this.description());
    const redirect = new URL(this.config.douyinRedirectUri);
    if (redirect.protocol !== 'https:' || redirect.username || redirect.password || redirect.search || redirect.hash || redirect.pathname !== '/oauth/douyin/callback') throw new Error('DOUYIN_REDIRECT_URI 必须为 HTTPS 域名下的 /oauth/douyin/callback，不带查询参数，并在抖音控制台登记。');
    for (const [key, item] of this.states) if (item.until < this.now()) this.states.delete(key);
    const state = randomBytes(32).toString('hex'); this.states.set(state, { user, until: this.now() + 10 * 60000 });
    const url = new URL('https://open.douyin.com/platform/oauth/connect/'); url.search = new URLSearchParams({ client_key: this.config.douyinClientKey, response_type: 'code', scope: this.config.douyinScopes || 'video.create.bind', redirect_uri: redirect.href, state,is_call_app:'1' }).toString(); return url.href;
  }
  async callback(code, state) {
    const item = this.states.get(state); this.states.delete(state);
    if (!item || item.until <= this.now() || !code || code.length > 2048) throw new Error('授权链接已过期或校验失败，请重新发起授权。');
    const data = await this.call('/oauth/access_token/', { client_key: this.config.douyinClientKey, client_secret: this.config.douyinClientSecret, code, grant_type: 'authorization_code' });
    await this.save(item.user, data); return item.user;
  }
  async credentials(user) {
    const value = await this.get(user);
    if (!value) return this.config.douyinToken && this.config.douyinOpenId ? { accessToken: this.config.douyinToken, openId: this.config.douyinOpenId, manual: true } : null;
    const renewalDue=Boolean(this.config.douyinRenewRefresh&&value.refreshToken&&value.refreshExpiresAt>this.now()&&value.refreshExpiresAt-this.now()<3*86400000);
    if (value.expiresAt - this.now() > 5 * 60000&&!renewalDue) return value;
    if (!value.refreshToken || value.refreshExpiresAt <= this.now() || !this.configured()) throw new Error('抖音授权已到期，请在管理页重新授权。');
    if (this.jobs.has(user)) return this.jobs.get(user);
    const task = (async()=>{
      let current=value;
      if(renewalDue){const data=await this.call('/oauth/renew_refresh_token/',{client_key:this.config.douyinClientKey,refresh_token:current.refreshToken});if(typeof data.refresh_token!=='string'||!Number.isFinite(Number(data.expires_in)))throw new Error('抖音刷新凭证续期未成功，请重新授权。');current={...current,refreshToken:data.refresh_token,refreshExpiresAt:this.now()+Number(data.expires_in)*1000};await atomicJson(join(this.directory,userKey(user)+'.json'),current);this.tokens.set(user,current);}
      if(current.expiresAt-this.now()>5*60000)return current;
      const data=await this.call('/oauth/refresh_token/', { client_key: this.config.douyinClientKey, grant_type: 'refresh_token', refresh_token: current.refreshToken });return this.save(user,data,current);
    })().finally(() => this.jobs.delete(user));
    this.jobs.set(user, task); return task;
  }
  async maintain(){
    for(const [user,value]of this.tokens)if((this.failedUntil.get(user)||0)<=this.now()&&value.refreshToken&&(value.refreshExpiresAt-this.now()<3*86400000&&this.config.douyinRenewRefresh||value.expiresAt-this.now()<5*60000))try{await this.credentials(user);this.failedUntil.delete(user);}catch{this.failedUntil.set(user,this.now()+6*3600000);}
  }
  async status(user) { const value = await this.get(user); return { configured: this.configured(), connected: Boolean(value || this.config.douyinToken && this.config.douyinOpenId), manual: !value && Boolean(this.config.douyinToken), expiresAt: value?.expiresAt || null, refreshExpiresAt: value?.refreshExpiresAt || null, scopes: value?.scopes || '',renewalFailed:(this.failedUntil.get(user)||0)>this.now(),needsAuthorization: value ? value.expiresAt <= this.now() && (!value.refreshToken || value.refreshExpiresAt <= this.now()) : !(this.config.douyinToken&&this.config.douyinOpenId) }; }
}
