import { readFile, writeFile, rm,mkdir,mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ffmpegBinary, executeBounded } from './media-tools.mjs';

export class SpeechService {
  constructor(config, { fetchImpl=fetch }={}) {this.config=config;this.fetch=fetchImpl;this.lastProbe=null;}
  status(){return {transcription:Boolean(this.config.audioTranscribeModel),speech:Boolean(this.config.audioSpeechModel)};}
  description(){const s=this.status();return '语音识别：'+(s.transcription?'已配置':'待配置 AUDIO_TRANSCRIBE_MODEL')+'；语音合成：'+(s.speech?'已配置':'待配置 AUDIO_SPEECH_MODEL')+'。\n音频接口：'+(this.config.audioBase||this.config.aiBase)+'\n配置检查不等于实际可用；管理页可测试识别和合成，测试会调用当前音频服务。';}
  async probe(){
    const configured=this.status(),result={at:Date.now(),transcription:{configured:configured.transcription,ok:null},speech:{configured:configured.speech,ok:null},qqEncoding:{ok:null}};
    if(configured.speech)try{const media=await this.speech('你好，这是语音连接测试。');result.speech.ok=true;try{const converted=await this.forQq(media);result.qqEncoding={ok:Boolean(converted.bytes.length),bytes:converted.bytes.length};}catch{result.qqEncoding.ok=false;}}catch{result.speech.ok=false;}
    if(configured.transcription)try{
      const samples=16000,wav=Buffer.alloc(44+samples*2);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(samples*2,40);
      const c=this.config,form=new FormData();form.set('file',new Blob([wav],{type:'audio/wav'}),'test.wav');form.set('model',c.audioTranscribeModel);form.set('response_format','json');const response=await this.fetch((c.audioBase||c.aiBase)+'/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+(c.audioKey||c.aiKey)},body:form,signal:AbortSignal.timeout(30000)});if(!response.ok)throw new Error('failed');const body=await response.json();result.transcription.ok=typeof body.text==='string';result.transcription.notice='静音音频仅检查接口，真实人声识别仍需在 QQ 验证。';
    }catch{result.transcription.ok=false;}
    this.lastProbe=result;return result;
  }
  async normalize(bytes,name,{signal}={}){
    const {isSilk}=await import('silk-wasm');
    if(!isSilk(bytes)&&/\.(?:wav|mp3|m4a|ogg|webm|mp4|mpeg|mpga|flac)$/i.test(name))return {bytes,name};
    const base=join(this.config.root,'data','audio-temp');await mkdir(base,{recursive:true});const directory=await mkdtemp(join(base,'convert-'));
    try{
      const source=join(directory,isSilk(bytes)?'source.silk':'source.audio');await writeFile(source,bytes,{mode:0o600});let input=source,extra=[];
      if(isSilk(bytes)){input=join(directory,'decoded.pcm');await executeBounded(process.execPath,['--max-old-space-size=96',fileURLToPath(new URL('./audio-worker.mjs',import.meta.url)),'decode',source,input],{timeout:20000,signal});extra=['-f','s16le','-ar','16000','-ac','1'];}
      const output=join(directory,'voice.wav');await executeBounded(await ffmpegBinary(this.config),['-hide_banner','-loglevel','error','-threads','1',...extra,'-protocol_whitelist','file,pipe','-i',input,'-t','180','-ac','1','-ar','16000',output],{timeout:25000,signal});return {bytes:await readFile(output),name:'voice.wav'};
    }finally{await rm(directory,{recursive:true,force:true});}
  }
  async forQq(media,{signal}={}){
    const base=join(this.config.root,'data','audio-temp');await mkdir(base,{recursive:true});const directory=await mkdtemp(join(base,'send-'));
    try{const source=join(directory,'reply.mp3'),pcm=join(directory,'reply.pcm'),silk=join(directory,'reply.silk');await writeFile(source,media.bytes,{mode:0o600});await executeBounded(await ffmpegBinary(this.config),['-hide_banner','-loglevel','error','-threads','1','-protocol_whitelist','file,pipe','-i',source,'-t','120','-ac','1','-ar','24000','-f','s16le',pcm],{timeout:25000,signal});await executeBounded(process.execPath,['--max-old-space-size=96',fileURLToPath(new URL('./audio-worker.mjs',import.meta.url)),'encode',pcm,silk],{timeout:20000,signal});return {bytes:await readFile(silk),name:'语音回复.silk',type:3};}
    finally{await rm(directory,{recursive:true,force:true});}
  }
  async transcribe(bytes,name='audio.mp3',{signal}={}){
    const c=this.config;if(!c.audioTranscribeModel)throw new Error('尚未配置语音识别服务，请设置 AUDIO_TRANSCRIBE_MODEL 和兼容接口地址。');
    if(bytes.length>24*1024*1024)throw new Error('音频文件超过 24MB。');
    const normalized=await this.normalize(bytes,name,{signal});bytes=normalized.bytes;name=normalized.name;
    const form=new FormData();form.set('file',new Blob([bytes]),name);form.set('model',c.audioTranscribeModel);form.set('response_format','json');
    const response=await this.fetch((c.audioBase||c.aiBase)+'/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+(c.audioKey||c.aiKey)},body:form,signal:signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000)});
    if(!response.ok)throw new Error('语音识别服务未成功（HTTP '+response.status+'）。');
    const result=await response.json();if(typeof result.text!=='string'||!result.text.trim())throw new Error('语音服务没有返回可读文字。');
    return result.text.slice(0,30000);
  }
  async speech(text,{signal}={}){
    const c=this.config;if(!c.audioSpeechModel)throw new Error('尚未配置语音合成服务，请设置 AUDIO_SPEECH_MODEL。');
    const response=await this.fetch((c.audioBase||c.aiBase)+'/audio/speech',{method:'POST',headers:{Authorization:'Bearer '+(c.audioKey||c.aiKey),'Content-Type':'application/json'},body:JSON.stringify({model:c.audioSpeechModel,input:String(text).slice(0,1800),voice:c.audioVoice||'alloy',response_format:'mp3'}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(45000)]):AbortSignal.timeout(45000)});
    if(!response.ok)throw new Error('语音合成服务未成功（HTTP '+response.status+'）。');
    const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>5*1024*1024){await response.body.cancel().catch(()=>{});throw new Error('语音合成文件过大。');}chunks.push(chunk);}
    const bytes=Buffer.concat(chunks);if(!bytes.length)throw new Error('语音服务返回了空音频。');return {bytes,name:'语音回复.mp3',type:3};
  }
  async fromVideo(file,directory,{signal}={}){
    signal?.throwIfAborted();const target=join(directory,'audio-'+randomUUID()+'.wav');
    try{await executeBounded(await ffmpegBinary(this.config),['-hide_banner','-loglevel','error','-threads','1','-protocol_whitelist','file,pipe','-i',file,'-t','180','-vn','-ac','1','-ar','16000',target],{timeout:30000,signal});return await this.transcribe(await readFile(target),'video-audio.wav',{signal});}
    finally{await rm(target,{force:true});}
  }
}
