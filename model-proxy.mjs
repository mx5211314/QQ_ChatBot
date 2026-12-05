import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

// 请求仍由真实 Codex CLI 生成；本机转发器仅观察最终回答文本用于 QQ 流式显示。
export async function startModelProxy(config,onText){
  const token=randomBytes(24).toString('hex'),controllers=new Set();let fullText='';
  const server=createServer(async(req,res)=>{
    if(req.url!=='/'+token+'/responses'||req.method!=='POST'||req.headers.origin){res.writeHead(404).end();return;}
    const controller=new AbortController();controllers.add(controller);
    try{
      const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>8*1024*1024)throw new Error('请求过大');chunks.push(chunk);}
      const headers={};for(const [key,value]of Object.entries(req.headers)){if(value&&!['host','connection','content-length','accept-encoding'].includes(key))headers[key]=value;}
      const upstream=await fetch(config.aiBase+'/responses',{method:'POST',headers,body:Buffer.concat(chunks),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(config.aiTimeout)])});
      res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')||'application/json','Cache-Control':'no-store'});
      const decoder=new TextDecoder();let buffer='';const phases=new Map();
      const observe=line=>{
        if(!line.startsWith('data:'))return;let event;try{event=JSON.parse(line.slice(5));}catch{return;}
        if(event.type==='response.output_item.added'&&event.item?.type==='message')phases.set(event.item.id,event.item.phase);
        if(event.type==='response.output_text.delta'&&phases.get(event.item_id)==='final_answer'){fullText+=event.delta||'';try{onText(fullText);}catch{}}
      };
      for await(const bytes of upstream.body){
        if(res.destroyed){controller.abort();break;}res.write(bytes);buffer+=decoder.decode(bytes,{stream:true});let newline;
        while((newline=buffer.indexOf('\n'))>=0){observe(buffer.slice(0,newline).replace(/\r$/,''));buffer=buffer.slice(newline+1);}if(buffer.length>1024*1024)buffer='';
      }
      res.end();
    }catch{if(!res.headersSent)res.writeHead(502,{'Content-Type':'application/json'}).end('{"error":{"code":"upstream_unavailable"}}');else res.end();}
    finally{controllers.delete(controller);}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {base:'http://127.0.0.1:'+server.address().port+'/'+token,close:async()=>{for(const c of controllers)c.abort();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}};
}
