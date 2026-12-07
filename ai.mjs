import { requestJson } from './http.mjs';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { conversationContext } from './persona.mjs';

export class AiClient {
  constructor(config, fetchImpl = fetch, toolkit=null) { this.config = config; this.fetch = fetchImpl; this.toolkit=toolkit; }

  async reply(messages,options={}) {
    const config = this.config;
    const systemContext = options.systemContext || conversationContext(messages);
    const responses = config.aiStyle === 'responses';
    let session,client,tools=[];const input=messages.map(m=>({...m}));const started=Date.now();
    try{
    if(options.images?.length){
      const last=input.at(-1);const images=[];for(const path of options.images)images.push('data:image/jpeg;base64,'+(await readFile(path)).toString('base64'));
      last.content=responses?[{type:'input_text',text:last.content},...images.map(image_url=>({type:'input_image',image_url}))]:[{type:'text',text:last.content},...images.map(url=>({type:'image_url',image_url:{url}}))];
    }
    if(this.toolkit&&config.toolsEnabled&&options.allowTools!==false){
      session=await this.toolkit.begin(options);client=new Client({name:'qq-api-client',version:'2.0.0'});
      await client.connect(new StreamableHTTPClientTransport(new URL(session.url)));
      tools=(await client.listTools()).tools.map(t=>responses?{type:'function',name:t.name,description:t.description,parameters:t.inputSchema,strict:false}:{type:'function',function:{name:t.name,description:t.description,parameters:t.inputSchema}});
    }
    for(let round=0;round<8;round++){
    const body = responses
      ? { model: config.aiModel, instructions: config.systemPrompt+'\n'+systemContext, input, store: false }
      : { model: config.aiModel, messages: [{ role: 'system', content: config.systemPrompt+'\n'+systemContext }, ...input] };
    if(tools.length)body.tools=tools;
    const remaining=Math.min(config.aiTimeout,options.timeoutMs||config.aiTimeout)-(Date.now()-started);if(remaining<=0)throw new Error('模型调用超时。');
    const data = await requestJson(this.fetch, '模型 API',
      config.aiBase + '/' + (responses ? 'responses' : 'chat/completions'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.aiKey },
        body: JSON.stringify(body),
      }, remaining);
    const calls=responses?(data.output||[]).filter(i=>i.type==='function_call'):(data.choices?.[0]?.message?.tool_calls||[]);
    if(calls.length){
      if(!client)throw new Error('模型请求了当前未启用的工具。');
      if(responses)input.push(...(data.output||[]));else input.push(data.choices[0].message);
      for(const call of calls){
        let args;try{args=JSON.parse(responses?call.arguments:call.function.arguments);}catch{args={};}
        const result=await client.callTool({name:responses?call.name:call.function.name,arguments:args});
        const text=(result.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
        if(responses)input.push({type:'function_call_output',call_id:call.call_id,output:text||'工具返回了图片，请查看随后的实际图像。'});
        else input.push({role:'tool',tool_call_id:call.id,content:text||'工具返回了图片。'});
        const images=(result.content||[]).filter(b=>b.type==='image');
        if(images.length)input.push({role:'user',content:responses?[{type:'input_text',text:'以下是工具实际返回的图像，请结合工具说明分析。'},...images.map(b=>({type:'input_image',image_url:'data:'+b.mimeType+';base64,'+b.data}))]:[{type:'text',text:'以下是工具实际返回的图像。'},...images.map(b=>({type:'image_url',image_url:{url:'data:'+b.mimeType+';base64,'+b.data}}))]});
      }
      continue;
    }
    let text;
    if (responses) {
      text = data.output_text || (data.output || [])
        .filter(item => item.type === 'message')
        .flatMap(item => item.content || [])
        .map(part => part.type === 'output_text' ? part.text : (part.type === 'refusal' ? part.refusal : ''))
        .filter(Boolean).join('\n');
    } else {
      const content = data.choices?.[0]?.message?.content;
      text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.map(part => part.text || '').join('\n') : '';
      text ||= data.choices?.[0]?.message?.refusal || '';
    }
    if (!text?.trim()) throw new Error('模型 API 没有返回可发送的文本。请检查模型名称和 API 格式。');
    options.onText?.(text.trim());return text.trim();
    }
    throw new Error('本轮工具调用次数过多，请简化问题。');
    }finally{session?.close();await client?.close();}
  }
}
