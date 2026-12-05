import { access,mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { publicFetch,validatePublicUrl } from './public-web.mjs';

export class BrowserReader {
  constructor(config){this.config=config;this.running=Promise.resolve();}
  async executable(){
    const candidates=[this.config.browserBin,process.env.BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'].filter(Boolean);
    for(const file of candidates){try{await access(file);return file;}catch{}}
    throw new Error('未安装可用浏览器。可配置 BROWSER_BIN；公开网页仍可直接读取。');
  }
  read(url){const task=this.running.catch(()=>{}).then(()=>this.run(url));this.running=task;return task;}
  async run(url){
    await validatePublicUrl(url);
    const profile=join(this.config.root,'data','browser-profile');await mkdir(profile,{recursive:true});
    const context=await chromium.launchPersistentContext(profile,{executablePath:await this.executable(),headless:true,acceptDownloads:false,serviceWorkers:'block',viewport:{width:1024,height:720},args:['--disable-dev-shm-usage','--no-sandbox','--disable-gpu','--js-flags=--max-old-space-size=96']});
    try{
      const mediaUrls=[];
      await context.routeWebSocket('**/*',socket=>socket.close());
      await context.route('**/*',async route=>{
        try{
          if(route.request().resourceType()==='media'){await validatePublicUrl(route.request().url());mediaUrls.push(route.request().url());return route.abort();}
          if(['font','image'].includes(route.request().resourceType()))return route.abort();
          const request=route.request();const headers={...await request.allHeaders()};delete headers.host;delete headers['accept-encoding'];delete headers['content-length'];
          const result=await publicFetch(request.url(),{method:request.method(),body:request.postDataBuffer(),headers,maxBytes:4*1024*1024,timeout:12000});
          const responseHeaders=Object.fromEntries(Object.entries(result.headers).filter(([name,value])=>value!==undefined&&!['transfer-encoding','content-length','set-cookie'].includes(name)).map(([name,value])=>[name,Array.isArray(value)?value.join(', '):String(value)]));
          if(result.headers['set-cookie']){
            const cookies=[];for(const raw of result.headers['set-cookie']){const [first,...attributes]=raw.split(';');const offset=first.indexOf('=');if(offset<1)continue;const cookie={name:first.slice(0,offset).trim(),value:first.slice(offset+1),url:request.url()};for(const attribute of attributes){const [key,value]=attribute.trim().split('=');if(key.toLowerCase()==='httponly')cookie.httpOnly=true;if(key.toLowerCase()==='secure')cookie.secure=true;}cookies.push(cookie);}
            if(cookies.length)await context.addCookies(cookies).catch(()=>{});
          }
          await route.fulfill({status:result.status,headers:responseHeaders,body:result.bytes});
        }catch{await route.abort();}
      });
      const page=await context.newPage();page.setDefaultTimeout(15000);
      await page.goto(url,{waitUntil:'domcontentloaded',timeout:25000});
      await page.waitForFunction(()=>document.body?.innerText?.length>120,null,{timeout:5000}).catch(()=>{});
      if(/douyin\.com/.test(new URL(url).hostname))await page.waitForFunction(()=>document.querySelector('video')||!document.body.innerText.includes('视频数据加载中'),null,{timeout:7000}).catch(()=>{});
      const result=await page.evaluate(()=>({url:location.href,title:document.title,text:document.body.innerText.slice(0,16000),description:document.querySelector('meta[name="description"]')?.content||'',videos:[...document.querySelectorAll('video')].map(v=>v.currentSrc||v.src).filter(v=>/^https?:/.test(v)).slice(0,3),images:[...document.querySelectorAll('meta[property="og:image"]')].map(v=>v.content).slice(0,2),notice:'这是浏览器页面正文；若出现登录、验证码或访问限制，只说明限制，不能推断已经观看视频。'}));
      result.videos=[...new Set([...result.videos,...mediaUrls])].slice(0,3);return result;
    }finally{await context.close();}
  }
}
