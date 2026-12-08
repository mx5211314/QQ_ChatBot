import { ApiError } from './http.mjs';

// 一次请求同时兼容 SSE 和服务返回的普通 JSON；失败后不自动重放工具或请求。
export async function requestModel(fetchImpl, url, options, { timeout, responses, onText, signal }) {
  const response = await fetchImpl(url, { ...options, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
  if (!response.ok || !response.headers?.get('content-type')?.includes('text/event-stream')) {
    let data; try { data = await response.json(); } catch { throw new ApiError('模型 API', response.status, 'invalid_json'); }
    if (!response.ok) throw new ApiError('模型 API', response.status, String(data?.error?.code || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64));
    return data;
  }
  const decoder = new TextDecoder(), phases = new Map(), texts = new Map(), tools = new Map();
  let buffer = '', size = 0, completed = null, done = false, chatText = '', refusal = '', usage = {}, finished = false;
  const emit = text => { if (text?.trim()) onText?.(text); };
  const receive = frame => {
    const payload = frame.split('\n').filter(x => x.startsWith('data:')).map(x => x.slice(5).trimStart()).join('\n');
    if (!payload) return;
    if (payload === '[DONE]') { done = true; return; }
    let event; try { event = JSON.parse(payload); } catch { throw new Error('模型流式输出格式异常。'); }
    if (event.error || ['response.failed', 'response.incomplete', 'error'].includes(event.type)) throw new Error('模型流式回复未完整生成，请检查模型权限、网络或额度。');
    if (responses) {
      if (event.type === 'response.output_item.added' && event.item?.type === 'message') phases.set(event.item.id, event.item.phase);
      if (event.type === 'response.output_text.delta' && (!phases.get(event.item_id) || phases.get(event.item_id) === 'final_answer')) {
        texts.set(event.item_id, (texts.get(event.item_id) || '') + (event.delta || '')); emit([...texts.values()].join(''));
      }
      if (event.type === 'response.completed') {
        completed = event.response;
        if (!completed || completed.status && completed.status !== 'completed') throw new Error('模型流式回复未完整生成。');
        done = true;
      }
    } else {
      if (event.usage) usage = event.usage;
      const choice = event.choices?.[0], delta = choice?.delta || {};
      if (typeof delta.content === 'string') { chatText += delta.content; emit(chatText); }
      if (delta.refusal) refusal += delta.refusal;
      for (const part of delta.tool_calls || []) {
        const old = tools.get(part.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (part.id) old.id = part.id;
        old.function.name += part.function?.name || ''; old.function.arguments += part.function?.arguments || ''; tools.set(part.index, old);
      }
      if (choice?.finish_reason) {
        if (!['stop', 'tool_calls'].includes(choice.finish_reason)) throw new Error('模型回复被截断，未作为完整回答保存。');
        finished = true;
      }
    }
  };
  for await (const bytes of response.body) {
    signal?.throwIfAborted(); size += bytes.length;
    if (size > 4 * 1024 * 1024) throw new Error('模型流式回复超过长度限制。');
    buffer += decoder.decode(bytes, { stream: true }).replace(/\r\n/g, '\n');
    // CRLF 可能跨越网络分片，在拼接后统一处理。
    buffer = buffer.replace(/\r\n/g, '\n');
    let split; while ((split = buffer.indexOf('\n\n')) >= 0) { receive(buffer.slice(0, split)); buffer = buffer.slice(split + 2); }
  }
  buffer += decoder.decode(); if (buffer.trim()) receive(buffer);
  if (responses) { if (!completed || !done) throw new Error('模型流式连接提前结束，回复未完成。'); return completed; }
  if (!done || !finished) throw new Error('模型流式连接提前结束，回复未完成。');
  return { choices: [{ message: { role: 'assistant', content: chatText || null, refusal: refusal || undefined, ...(tools.size ? { tool_calls: [...tools.values()] } : {}) } }], usage };
}
