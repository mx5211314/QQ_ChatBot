import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { loadConfig } from '../config.mjs';
import { AiClient } from '../ai.mjs';
import { CodexClient } from '../codex-client.mjs';
import { PROACTIVE_INSTRUCTIONS } from '../persona.mjs';

const base = resolve(import.meta.dirname, '../../../work/qq-chatbot-tests');
const conversation = [
  { role: 'user', content: '今天不忙' },
  { role: 'assistant', content: '在做什么？' },
  { role: 'user', content: '写代码' },
  { role: 'assistant', content: '下一步准备干嘛？' },
  { role: 'user', content: '有点烦。USER_PRIVATE_SENTINEL' },
];

async function config(t, extra = {}) {
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'persona-'));
  t.after(async () => {
    assert.ok(relative(base, root) && !relative(base, root).startsWith('..'));
    await rm(root, { recursive: true, force: true });
  });
  return loadConfig(root, { QQ_APP_ID: '123', QQ_APP_SECRET: 'test', AI_API_KEY: 'test', AI_MODEL: 'test', ...extra });
}

for (const style of ['responses', 'chat-completions']) {
  test(style + ' 把连续问句提示交给模型，保留原对话和主动回合指令', async t => {
    const settings = await config(t, { AI_API_STYLE: style });
    const requests = [];
    const ai = new AiClient(settings, async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json(style === 'responses' ? { output_text: '先陪你嫌弃一下它。' } : { choices: [{ message: { content: '先陪你嫌弃一下它。' } }] });
    });
    const original = structuredClone(conversation);
    await ai.reply(conversation);
    const prompt = style === 'responses' ? requests[0].instructions : requests[0].messages[0].content;
    assert.ok(prompt.includes('最近两次回复都带了问题'));
    assert.ok(!prompt.includes('USER_PRIVATE_SENTINEL'));
    assert.deepEqual(style === 'responses' ? requests[0].input : requests[0].messages.slice(1), original);
    assert.deepEqual(conversation, original);
    await ai.reply(conversation, { allowTools: false, systemContext: PROACTIVE_INSTRUCTIONS });
    const proactive = style === 'responses' ? requests[1].instructions : requests[1].messages[0].content;
    assert.ok(proactive.includes('本轮是经用户授权的主动问候'));
    assert.ok(!proactive.includes('本轮是 QQ 正常对话'));
  });
}

test('Codex 实际收到同一轮接话提示，用户正文仍仅放在对话 JSON 中', async t => {
  const settings = await config(t, { AI_BACKEND: 'codex' });
  let received = '';
  const ai = new CodexClient(settings, () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => true;
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => { received += chunk; });
    child.stdin.on('finish', () => setImmediate(() => {
      child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '这会儿先不聊代码。' } }) + '\n');
      child.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\n');
      child.emit('close', 0);
    }));
    return child;
  });
  assert.equal(await ai.reply(conversation), '这会儿先不聊代码。');
  assert.ok(received.includes('最近两次回复都带了问题'));
  assert.ok(received.endsWith(JSON.stringify(conversation)));
  assert.ok(!received.slice(0, -JSON.stringify(conversation).length).includes('USER_PRIVATE_SENTINEL'));
});
