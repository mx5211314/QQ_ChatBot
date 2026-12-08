import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { publicFetch } from './public-web.mjs';
import { executeBounded } from './media-tools.mjs';
import {OcrService} from './ocr.mjs';

const imageAttachment=a=>a.content_type?.startsWith('image/')||/\.(png|jpe?g|gif|webp)(?:[?#]|$)/i.test(a.url||'');
const xml=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
export class MediaAssistant {
  constructor({config,hub,speech,media,fetcher=publicFetch}){Object.assign(this,{config,hub,speech,media,fetcher});this.jobs=Promise.resolve();this.ocr=new OcrService(config);}
  async prepare(user,attachments,text,{signal,includeDocuments=true}={}){
    const s=await this.hub.get(user),images=[],notices=[],transcripts=[];const now=this.hub.now();
    // 普通文字轮次不读写图片资料，也不扫描收藏目录。
    if(!attachments.length&&!s.images.length&&!s.documents.length)return {images:[],context:'',transcript:'',cleanup:async()=>{}};
    s.images=s.images.filter(x=>x.expiresAt>now);const valid=s.images.filter(x=>x.topic===s.topic);
    const prepared=new Set();
    for(const a of attachments.slice(0,4)){
      signal?.throwIfAborted();
      if(imageAttachment(a)){
        const result=await this.fetcher(a.url,{maxBytes:8*1024*1024,signal});
        const meta=await sharp(result.bytes,{animated:false,limitInputPixels:24*1024*1024}).metadata();
        const count=meta.pages||1;if((meta.width||1)*(meta.pageHeight||meta.height||1)*count>48*1024*1024)throw new Error('动态图片解码开销过大。');
        const frameIndexes=count>1?[...new Set([0,Math.floor(count/3),Math.floor(count*2/3),count-1])]:[0];
        for(const page of frameIndexes){
          const bytes=await sharp(result.bytes,{page,pages:1,limitInputPixels:24*1024*1024}).rotate().resize({width:1400,height:1400,fit:'inside',withoutEnlargement:true}).jpeg({quality:82}).toBuffer();
          const blob=await this.hub.blob(user,bytes,'jpg');const entry={blob,topic:s.topic,at:now,expiresAt:now+(this.config.imageRetentionHours??24)*3600000,label:count>1?'动态图第 '+(page+1)+' / '+count+' 帧':'用户图片'};s.images.push(entry);images.push(this.hub.blobPath(user,blob));
        }
        if(count>1)notices.push('这张动态图实际抽取了 '+frameIndexes.length+' 帧，按时间顺序提供，未完整播放。');
        if(/识别文字|截图文字|OCR|扫描|课程表|扫描合同/iu.test(text))try{notices.push('[图片实际 OCR，可能有识别误差]\n'+await this.ocr.image(result.bytes,{signal}));}catch(error){signal?.throwIfAborted();notices.push(error.message);}
      }else if(a.content_type==='voice'||a.content_type?.startsWith('audio/')||/\.(mp3|wav|ogg|m4a|amr|silk|aac|flac)(?:[?#]|$)/i.test(a.filename||a.url||'')){
        let transcript='',source='用户语音实际转写';
        if(this.speech.status().transcription)try{const started=Date.now(),url=(a.voice_wav_url||a.url).replace(/^\/\//,'https://');const result=await this.fetcher(url,{maxBytes:24*1024*1024,signal});const name=(a.voice_wav_url?'voice.wav':a.filename||new URL(a.url).pathname.split('/').at(-1)||'audio.silk').slice(-100);transcript=await this.speech.transcribe(result.bytes,name,{signal});await this.hub.measure(user,'transcription',{totalMs:Date.now()-started});}catch{signal?.throwIfAborted();}
        if(!transcript&&a.asr_refer_text){transcript=String(a.asr_refer_text).slice(0,30000);source='QQ 平台提供的语音转写，可能有识别误差';}
        if(!transcript)throw new Error('这条语音没有可用转写，请配置 AUDIO_TRANSCRIBE_MODEL，或发文字说明。');
        notices.push('['+source+']\n'+transcript);
        transcripts.push(transcript);
      }else{
        const extension=extname(a.filename||new URL(a.url).pathname).slice(1).toLowerCase();
        if(['pdf','docx','xlsx','txt','md','csv','json','log'].includes(extension)){
          const result=await this.fetcher(a.url,{maxBytes:12*1024*1024,signal});const document=await this.document(result.bytes,extension,a.filename||'附件',signal);
          document.topic=s.topic;s.documents=[...s.documents.filter(x=>x.name!==document.name||x.topic!==s.topic),document].slice(-4);prepared.add(document);await this.hub.measure(user,'document');
        }else if(a.content_type?.startsWith('video/')){const result=await this.media.inspectVideo(a.url,{signal});notices.push(JSON.stringify({metadata:result.metadata,notice:result.notice,transcript:result.transcript}));for(const bytes of result.frames){const blob=await this.hub.blob(user,bytes,'jpg');s.images.push({blob,topic:s.topic,at:now,expiresAt:now+(this.config.imageRetentionHours??24)*3600000,label:'视频实际抽样画面'});images.push(this.hub.blobPath(user,blob));}}
        else notices.push('尚不支持直接解析此附件：'+(a.filename||a.content_type||'未知格式'));
      }
    }
    if(!images.length&&/(?:这张|那张|刚才|上张|上一张|右上|左上|图片|截图|两张|对比)/u.test(text)){
      for(const image of valid.slice(-4))try{const path=this.hub.blobPath(user,image.blob);await readFile(path);images.push(path);}catch{}
      if(images.length)notices.push('本轮重新提供了当前话题之前的 '+images.length+' 张真实图片，按保存顺序排列。');
    }else if(images.length&&/(?:对比|比较|两张|上一张)/u.test(text))for(const image of valid.slice(-2))try{const path=this.hub.blobPath(user,image.blob);await readFile(path);images.unshift(path);}catch{}
    const documents=s.documents.filter(x=>x.topic===s.topic);
    if(includeDocuments&&(prepared.size||documents.length&&/(?:文档|文件|第.{0,5}页|这两份|两个版本|表格|合同|比较|对比)/u.test(text))){
      let left=18000;const selected=[];const perDocument=Math.floor(left/Math.max(1,documents.length));for(const document of documents){const item={...document,sections:[]};let quota=perDocument;for(const section of document.sections){if(quota<=0)break;const value=section.text.slice(0,quota);quota-=value.length;left-=value.length;item.sections.push({...section,text:value});}if(item.sections.length)selected.push(item);}
      notices.push('[当前话题实际读取的文档；本轮最多提供 18000 字，超出部分未提供，引用保留位置]\n'+JSON.stringify(selected));
    }
    s.images=s.images.slice(-8);await this.hub.save(user);if(this.config.saveHistory)await this.hub.prune(user);
    return {images:images.slice(-6),context:notices.join('\n'),transcript:transcripts.join('\n'),cleanup:async()=>{if(!this.config.saveHistory){for(const image of s.images)await rm(this.hub.blobPath(user,image.blob),{force:true});s.images=[];}}};
  }
  document(bytes,extension,name,signal){const job=this.jobs.catch(()=>{}).then(()=>this.parseDocument(bytes,extension,name,signal));this.jobs=job;return job;}
  async parseDocument(bytes,extension,name,signal){
    const base=join(this.config.root,'data','document-temp');await mkdir(base,{recursive:true});const directory=await mkdtemp(join(base,'read-'));const file=join(directory,'input.'+extension);
    try{await writeFile(file,bytes,{mode:0o600});const raw=await executeBounded(process.execPath,['--max-old-space-size=192',fileURLToPath(new URL('./document-worker.mjs',import.meta.url)),file,extension],{timeout:35000,maxBytes:600000,signal});const parsed=JSON.parse(raw);if(extension==='pdf'&&parsed.scannedPages?.length){try{const sections=await this.ocr.pdf(file,parsed.scannedPages,{signal});parsed.sections=[...parsed.sections,...sections].sort((a,b)=>Number(a.location.match(/\d+/)?.[0])-Number(b.location.match(/\d+/)?.[0]));parsed.notice='扫描页已实际 OCR，可能有识别误差；每份最多补识别 12 页。';let left=60000;parsed.sections=parsed.sections.map(x=>{const text=x.text.slice(0,Math.max(0,left));left-=text.length;return{...x,text};}).filter(x=>x.text);}catch(error){signal?.throwIfAborted();parsed.notice+=' '+error.message;}}return {name:name.slice(0,120),at:this.hub.now(),...parsed};}
    finally{await rm(directory,{recursive:true,force:true});}
  }
  async meme(user,{caption='',layout='caption',imageIndexes=[]}={}){
    if(!caption||caption.length>200)throw new Error('梗图文字请控制在 1～200 字。');
    const s=await this.hub.get(user),entries=s.images.filter(x=>x.expiresAt>this.hub.now()&&x.topic===s.topic);
    const selected=imageIndexes.length?imageIndexes.map(i=>entries[i]):entries.slice(layout==='collage'?-4:-1);
    if(!selected.length||selected.some(x=>!x))throw new Error('先发一张图片，再说想配的文字。');
    const frames=[];for(const image of selected.slice(0,4))frames.push(await sharp(await readFile(this.hub.blobPath(user,image.blob))).resize({width:640,height:480,fit:layout==='crop'?'cover':'contain',background:'#ffffff'}).png().toBuffer());
    const columns=frames.length>1?2:1,width=640*columns,height=480*Math.ceil(frames.length/columns),lines=Array.from(caption.matchAll(new RegExp('.{1,'+Math.floor(width/38)+'}','gu')),x=>x[0]);
    const footer='<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+(lines.length*48+28)+'"><rect width="100%" height="100%" fill="white"/>'+lines.map((line,i)=>'<text x="'+width/2+'" y="'+(46+i*48)+'" text-anchor="middle" font-family="Microsoft YaHei,Noto Sans CJK SC,sans-serif" font-size="36" fill="#222">'+xml(line)+'</text>').join('')+'</svg>';
    const bytes=await sharp({create:{width,height:height+lines.length*48+28,channels:3,background:'#ffffff'}}).composite([...frames.map((input,i)=>({input,left:i%columns*640,top:Math.floor(i/columns)*480})),{input:Buffer.from(footer),left:0,top:height}]).png().toBuffer();
    return {bytes,name:'梗图.png',type:1};
  }
}
