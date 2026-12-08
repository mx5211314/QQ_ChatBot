import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

export function isPublicAddress(address) {
  if (address.startsWith('::ffff:')) return isPublicAddress(address.slice(7));
  if (isIP(address) === 6) return /^[23]/i.test(address) && !/^2001:(db8|0):/i.test(address);
  if (isIP(address) !== 4) return false;
  const [a,b] = address.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || a===169&&b===254 || a===172&&b>=16&&b<=31 || a===192&&(b===168||b===0) || a===100&&b>=64&&b<=127 || a===198&&(b===18||b===19));
}

export async function validatePublicUrl(value, resolver = lookup) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请提供完整的公开网页链接。'); }
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.port && !['80','443'].includes(url.port)) throw new Error('只支持不带账号密码的公开 HTTP/HTTPS 链接及标准端口。');
  const hostname = url.hostname.replace(/^\[|\]$/g,'');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(hostname)) throw new Error('不支持访问本机或内网地址。');
  const addresses = isIP(hostname) ? [{address:hostname,family:isIP(hostname)}] : await resolver(hostname,{all:true,verbatim:true});
  if (!addresses.length || addresses.some(item=>!isPublicAddress(item.address))) throw new Error('不支持访问本机、内网或保留地址。');
  return {url,addresses};
}

export function staticSearchRedirect(html,url){
  const source=new URL(url);
  if(!/(^|\.)sogou\.com$/i.test(source.hostname)||source.pathname!=='/link'||html.length>8192)return null;
  // 搜索跳转页只有一个静态目标，提取 URL 后仍由 publicFetch 重新验证；不执行 JavaScript。
  const target=html.match(/(?:window\.)?location\.replace\(\s*["'](https?:\/\/[^"'<>\s]+)["']\s*\)/i)?.[1];
  return target||null;
}

export async function publicFetch(value, {maxBytes=2*1024*1024, timeout=15000, headers={}, method='GET', body, redirects=4,signal}={}) {
  signal?.throwIfAborted();
  const {url,addresses} = await validatePublicUrl(value);
  signal?.throwIfAborted();
  const result = await new Promise((resolve,reject)=>{
    const request = (url.protocol==='https:'?https:http).request(url, {
      method, signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout), headers:{'User-Agent':'Mozilla/5.0 QQPersonalAssistant/2.0','Accept-Language':'zh-CN,zh;q=0.9,en;q=0.6',...headers},
      lookup:(_hostname,options,callback)=>options.all?callback(null,addresses):callback(null,addresses[0].address,addresses[0].family),
    }, response=>{
      const chunks=[]; let size=0;
      response.on('data',chunk=>{size+=chunk.length;if(size>maxBytes) {request.destroy(new Error('网页或媒体超过大小上限。'));response.destroy();}else chunks.push(chunk);});
      response.on('error',reject);
      response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,bytes:Buffer.concat(chunks),url:url.href}));
    });
    request.on('error',reject);if(body)request.write(body);request.end();
  });
  if ([301,302,303,307,308].includes(result.status) && result.headers.location) {
    if(redirects<=0)throw new Error('网页重定向次数过多。');
    const target=new URL(result.headers.location,url);const nextHeaders={...headers};
    if(target.origin!==url.origin)for(const name of Object.keys(nextHeaders))if(['authorization','cookie','proxy-authorization'].includes(name.toLowerCase()))delete nextHeaders[name];
    return publicFetch(target.href,{maxBytes,timeout,headers:nextHeaders,method:result.status===303?'GET':method,body:result.status===303?undefined:body,redirects:redirects-1,signal});
  }
  if(result.status<200||result.status>=300)throw new Error('公开资源请求失败（HTTP '+result.status+'）。');
  if(String(result.headers['content-type']).includes('text/html')){
    const target=staticSearchRedirect(result.bytes.toString('utf8'),url.href);
    if(target){if(redirects<=0)throw new Error('网页重定向次数过多。');return publicFetch(target,{maxBytes,timeout,method:'GET',redirects:redirects-1,signal});}
  }
  return {...result,type:String(result.headers['content-type']||'').split(';')[0].toLowerCase(),text:()=>result.bytes.toString('utf8'),json:()=>JSON.parse(result.bytes.toString('utf8'))};
}
