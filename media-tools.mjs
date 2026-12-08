import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { publicFetch, validatePublicUrl } from './public-web.mjs';

const require=createRequire(import.meta.url);
export async function ffmpegBinary(config={}){
  if(config.ffmpegBin)return config.ffmpegBin;
  const binaries=join(config.root||process.cwd(),'data','tools','python','imageio_ffmpeg','binaries');
  try{const name=(await readdir(binaries)).find(n=>n.startsWith('ffmpeg-')&&(!n.endsWith('.exe')||process.platform==='win32'));if(name)return join(binaries,name);}catch{}
  if(process.platform==='win32')try{return join(dirname(require.resolve('@ffmpeg-installer/win32-x64/package.json')),'ffmpeg.exe');}catch{}
  return 'ffmpeg';
}
export function executeBounded(command,args,{timeout=35000,cwd,env,maxBytes=1024*1024,signal}={}){
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{let output=[],error='',size=0,settled=false;
    const child=spawn(command,args,{shell:false,windowsHide:true,cwd,env,stdio:['ignore','pipe','pipe']});
    const finish=(e)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);e?reject(e):resolve(Buffer.concat(output).toString('utf8'));};
    const abort=()=>{child.kill();finish(new DOMException('处理已中断。','AbortError'));};
    const timer=setTimeout(()=>{child.kill();finish(new Error('媒体处理超时，请改发更短的视频。'));},timeout);
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    child.stdout.on('data',x=>{size+=x.length;if(size>maxBytes){child.kill();finish(new Error('媒体元数据过大。'));}else output.push(x);});
    child.stderr.on('data',x=>{error=(error+x).slice(-1600);});
    child.on('error',()=>finish(new Error('视频处理组件未安装或无法启动。')));
    child.on('close',code=>finish(code===0?null:new Error(/cookies|login|sign in|登录/i.test(error)?'该视频需要登录或通过平台验证，当前无法读取。':'媒体或文档读取失败，可能格式不受支持或资源受限。')));
  });
}
export class MediaTools{
  constructor(config,{fetcher=publicFetch,web,browser}={}){this.config=config;this.fetcher=fetcher;this.web=web;this.browser=browser;this.videoJobs=Promise.resolve();}
  async temporary(){const base=join(this.config.root,'data','media-temp');await mkdir(base,{recursive:true});return mkdtemp(join(base,'turn-'));}
  async image(url){const r=await this.fetcher(url,{maxBytes:8*1024*1024});if(!r.type.startsWith('image/'))throw new Error('链接没有返回图片。');return sharp(r.bytes,{limitInputPixels:24*1024*1024,animated:false}).rotate().resize({width:1400,height:1400,fit:'inside',withoutEnlargement:true}).jpeg({quality:82}).toBuffer();}
  async stageImages(attachments){const directory=await this.temporary(),files=[];try{for(const item of attachments.slice(0,3)){const bytes=await this.image(item.url);const path=join(directory,files.length+'.jpg');await writeFile(path,bytes);files.push(path);}return {files,cleanup:()=>rm(directory,{recursive:true,force:true})};}catch(e){await rm(directory,{recursive:true,force:true});throw e;}}
  inspectVideo(url,options={}){const task=this.videoJobs.catch(()=>{}).then(()=>this.runVideo(url,options));this.videoJobs=task;return task;}
  async runVideo(url,{signal,atSeconds=0}={}){
    signal?.throwIfAborted();
    if(!Number.isFinite(atSeconds)||atSeconds<0||atSeconds>7200)throw Error('视频时间点应在 0～7200 秒之间。');
    const {url:publicUrl}=await validatePublicUrl(url);let actual=publicUrl.href;let metadata={url:actual};
    const platform=/(^|\.)(douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|youtube\.com|youtu\.be|tiktok\.com)$/i.test(publicUrl.hostname);
    let direct=/\.(mp4|mov|webm)(?:[?#]|$)/i.test(actual);
    if(!direct&&!platform)try{const head=await this.fetcher(actual,{method:'HEAD',maxBytes:1024,timeout:5000});direct=head.type?.startsWith('video/');}catch{}
    if(!direct){
      // 仅支持公开平台链接，不读取浏览器 Cookie，不绕过登录和验证码。
      if(!platform){
        const page=await this.web.read(actual);metadata={url:page.url,title:page.title,description:page.description,text:page.text?.slice(0,3000)};actual=page.videos?.[0];
        if(!actual)return {metadata,frames:[],notice:'只读取到页面文字，没有取得视频画面；不能据此描述画面或音频。'};
      }else{
        try{
          const python=this.config.pythonBin||'python';
          const env={...process.env};const bundled=join(this.config.root,'data','tools','python');try{await access(join(bundled,'yt_dlp'));env.PYTHONPATH=bundled;}catch{}
          const raw=await executeBounded(python,['-m','yt_dlp','--skip-download','--dump-single-json','--no-playlist','--socket-timeout','12','--retries','0','--no-warnings','--ignore-config','--',actual],{timeout:30000,env,maxBytes:3*1024*1024,signal});
          const data=JSON.parse(raw);metadata={url:data.webpage_url||url,title:data.title,description:data.description?.slice(0,4000),uploader:data.uploader,duration:data.duration};
          const formats=(data.formats||[]).filter(f=>f.url&&f.vcodec!=='none'&&f.protocol==='https'&&(f.ext==='mp4'||f.ext==='webm')&&(!f.filesize||f.filesize<=this.config.videoMaxBytes));
          formats.sort((a,b)=>Math.abs((a.height||480)-360)-Math.abs((b.height||480)-360));actual=formats[0]?.url||data.url;
          if(!actual){return {metadata,frames:[],notice:'已读到视频资料，但未取得可访问的视频文件；不能声称已观看画面。'};}
        }catch(error){
          let page;try{page=this.browser?await this.browser.read(url):await this.web.read(url);}catch{}
          if(page)metadata={url:page.url,title:page.title,text:page.text?.slice(0,3000)};
          if(page?.videos?.length)actual=page.videos[0];
          else return {metadata,frames:[],notice:error.message+' 目前只有页面文字或链接，没有观看画面，也没有听到音频。'};
        }
      }
    }
    const directory=await this.temporary();
    try{
      const r=await this.fetcher(actual,{maxBytes:this.config.videoMaxBytes||24*1024*1024,timeout:25000,signal,headers:{Referer:publicUrl.origin+'/','User-Agent':'Mozilla/5.0'}});const file=join(directory,'video.mp4');await writeFile(file,r.bytes);
      const executable=await ffmpegBinary(this.config);
      await executeBounded(executable,['-hide_banner','-loglevel','error','-threads','1','-protocol_whitelist','file,pipe',...(atSeconds?['-ss',String(atSeconds)]:[]),'-i',file,'-vf',"select='isnan(prev_selected_t)+gte(t-prev_selected_t,8)',scale=512:-2",'-vsync','vfr','-frames:v','4','-t','32','-an','-threads','1',join(directory,'frame-%02d.jpg')],{timeout:25000,signal});
      const names=(await readdir(directory)).filter(n=>/^frame-\d+\.jpg$/.test(n)).sort();
      if(!names.length)throw new Error('没有提取到视频画面。');
      const frames=[];for(const name of names)frames.push(await readFile(join(directory,name)));
      const resized=await Promise.all(frames.map(bytes=>sharp(bytes).resize({width:480,height:300,fit:'contain',background:'#ffffff'}).jpeg().toBuffer()));
      const contact=await sharp({create:{width:960,height:Math.ceil(resized.length/2)*300,channels:3,background:'#ffffff'}}).composite(resized.map((input,i)=>({input,left:i%2*480,top:Math.floor(i/2)*300}))).jpeg({quality:80}).toBuffer();
      let transcript='',audioNotice='尚未识别音轨，不能编造对白。';
      if(this.speech?.status().transcription){try{transcript=await this.speech.fromVideo(file,directory,{signal});audioNotice='音轨已实际转写，最多前 180 秒；转写可能有误。';}catch(error){signal?.throwIfAborted();audioNotice='音轨转写未成功，不能编造对白。';}}
      return {metadata,frames:[contact],transcript,notice:'已实际提取'+(atSeconds?'第 '+atSeconds+' 秒起':'开头')+'约 32 秒内的最多四张抽样画面（从左到右、从上到下约 '+[0,8,16,24].map(x=>x+atSeconds).join('/')+' 秒），并非完整观看；'+audioNotice};
    }finally{await rm(directory,{recursive:true,force:true});}
  }
}
