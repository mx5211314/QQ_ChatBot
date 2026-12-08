import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { CodexClient } from '../codex-client.mjs';
import { loadConfig } from '../config.mjs';

const temporaryRoot = resolve(import.meta.dirname, '../../../work/qq-chatbot-tests');
async function settings(t, values = {}) {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'codex-'));
  t.after(async () => {
    const child = relative(temporaryRoot, directory);
    assert.ok(child && !child.startsWith('..') && resolve(temporaryRoot, child) === directory);
    await rm(directory, { recursive: true, force: true });
  });
  return loadConfig(directory, { QQ_APP_ID: '123456', QQ_APP_SECRET: 'dummy-qq-secret', AI_API_KEY: 'dummy-model-key', AI_MODEL: 'test-model', AI_BACKEND: 'codex', ...values });
}

function childProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null)); return true; };
  child.event = value => child.stdout.write(JSON.stringify(value) + '\n');
  return child;
}

test('Codex 使用实际进程、独立配置及只读权限，密钥和聊天不进入命令行', async t => {
  const config = await settings(t);
  const request = [{ role: 'user', content: '这是私密问题' }];
  let invocation;
  const ai = new CodexClient(config, (command, args, options) => {
    const child = childProcess(); let input = '';
    child.stdin.setEncoding('utf8'); child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('finish', () => setImmediate(() => {
      invocation = { command, args, options, input };
      child.event({ type: 'item.completed', item: { type: 'reasoning', text: '不应展示的推理' } });
      child.event({ type: 'item.completed', item: { type: 'agent_message', text: '中间消息' } });
      child.event({ type: 'item.completed', item: { type: 'agent_message', text: '最终回复' } });
      child.event({ type: 'turn.completed' }); child.emit('close', 0);
    }));
    return child;
  });
  assert.equal(await ai.reply(request), '最终回复');
  assert.equal(ai.lastMetrics.status, 'success');
  assert.ok(ai.lastMetrics.totalMs >= 0); assert.equal(ai.activePid, null);
  assert.equal(invocation.command, 'codex');
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.windowsHide, true);
  assert.equal(invocation.options.env.QQ_CODEX_API_KEY, 'dummy-model-key');
  assert.equal(invocation.options.env.QQ_APP_SECRET, undefined);
  assert.equal(invocation.options.env.CODEX_THREAD_ID, undefined);
  assert.ok(invocation.args.includes('--ephemeral'));
  assert.ok(invocation.args.includes('read-only'));
  assert.ok(invocation.args.includes('features.shell_tool=false'));
  assert.ok(invocation.args.includes('features.plugins=false'));
  assert.ok(!invocation.args.join(' ').includes('dummy-model-key'));
  assert.ok(!invocation.args.join(' ').includes('这是私密问题'));
  assert.ok(invocation.input.includes(JSON.stringify(request)));
});

test('Codex JSONL 可跨数据块和中文字符边界，只返回最后完成的助手消息', async t => {
  const config = await settings(t);
  const ai = new CodexClient(config, () => {
    const child = childProcess();
    setImmediate(() => {
      const bytes = Buffer.from(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '中文回复' } }) + '\n' + JSON.stringify({ type: 'turn.completed' }));
      for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
      child.emit('close', 0);
    });
    return child;
  });
  assert.equal(await ai.reply([{ role: 'user', content: '你好' }]), '中文回复');
});

test('Codex 权限失败和原始错误不泄露密钥或提示词，失败后允许再次调用', async t => {
  const config = await settings(t);
  let calls = 0;
  const ai = new CodexClient(config, () => {
    const child = childProcess(); const number = ++calls;
    setImmediate(() => {
      if (number === 1) {
        child.stderr.write('dummy-model-key 私密提示词');
        child.event({ type: 'turn.failed', error: { message: 'dummy-model-key 私密提示词' } });
        child.emit('close', 1);
      } else {
        child.event({ type: 'item.completed', item: { type: 'agent_message', text: '恢复成功' } });
        child.event({ type: 'turn.completed' }); child.emit('close', 0);
      }
    });
    return child;
  });
  await assert.rejects(ai.reply([]), error => error.message.includes('调用失败') && !error.message.includes('dummy-model-key') && !error.message.includes('私密提示词'));
  assert.equal(await ai.reply([]), '恢复成功');
});

test('Codex 超时终止进程，工具请求立即终止，未完成的回复不会发送', async t => {
  const config = await settings(t);
  let hanging;
  const slow = new CodexClient({...config,aiTimeout:250}, () => { hanging = childProcess(); return hanging; });
  await slow.initialize();
  await assert.rejects(slow.reply([]), /回复超时/); assert.equal(hanging.killed, true);
  let tool;
  const active = new CodexClient(config, () => {
    tool = childProcess();
    setImmediate(() => tool.event({ type: 'item.started', item: { type: 'command_execution', command: 'should-not-run' } }));
    return tool;
  });
  await assert.rejects(active.reply([]), /只支持文字回答/); assert.equal(tool.killed, true);
  const incomplete = new CodexClient(config, () => {
    const child = childProcess();
    setImmediate(() => { child.event({ type: 'item.completed', item: { type: 'agent_message', text: '未完成' } }); child.emit('close', 0); });
    return child;
  });
  await assert.rejects(incomplete.reply([]), /调用失败/);
});

test('Codex 多用户调用串行执行，客户端缺失返回清晰错误', async t => {
  const config = await settings(t);
  let running = 0, maximum = 0;
  const ai = new CodexClient(config, () => {
    const child = childProcess(); running++; maximum = Math.max(maximum, running);
    setImmediate(() => { running--; child.event({ type: 'item.completed', item: { type: 'agent_message', text: '收到' } }); child.event({ type: 'turn.completed' }); child.emit('close', 0); });
    return child;
  });
  assert.deepEqual(await Promise.all([ai.reply([]), ai.reply([])]), ['收到', '收到']);
  assert.equal(maximum, 1);
  const missing = new CodexClient(config, () => { const child = childProcess(); setImmediate(() => child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }))); return child; });
  await assert.rejects(missing.reply([]), /CODEX_BIN/);
});

test('Codex 成功后立即返回正文，下一次调用仍等待旧进程退出', async t => {
  const config = await settings(t);
  const firstStarted = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  const children = [];
  const ai = new CodexClient(config, () => {
    const child = childProcess(); child.pid = 123 + children.length; children.push(child);
    (children.length === 1 ? firstStarted : secondStarted).resolve(child);
    return child;
  });
  const first = ai.reply([{ role: 'user', content: '第一句' }]);
  const one = await firstStarted.promise;
  one.event({ type: 'turn.started' });
  one.event({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: '第一条正文' } });
  one.event({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: '内部进度' } });
  one.event({ type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 3, output_tokens: 4 } });
  assert.equal(await first, '第一条正文');
  assert.equal(ai.activePid, 123); assert.equal(ai.activeSince, null);
  assert.equal(ai.lastMetrics.status, 'success'); assert.equal(ai.lastMetrics.inputTokens, 12);
  const firstMetrics = ai.lastMetrics, finishedAt = firstMetrics.finishedAt;
  const second = ai.reply([{ role: 'user', content: '第二句' }]);
  await new Promise(setImmediate);
  assert.equal(children.length, 1, '回答已返回，但旧进程未退出时不能启动新进程');
  one.emit('close', 0);
  const two = await secondStarted.promise;
  assert.ok(firstMetrics.cleanupMs >= 0); assert.equal(firstMetrics.finishedAt, finishedAt);
  two.event({ type: 'item.completed', item: { type: 'agent_message', text: '第二条正文' } });
  two.event({ type: 'turn.completed' }); two.emit('close', 0);
  assert.equal(await second, '第二条正文'); await ai.drain();
  assert.equal(ai.activePid, null);
});

test('Codex 中间消息或已经失败的回合不能作为提前返回的成功答案', async t => {
  const config = await settings(t);
  for (const failed of [false, true]) {
    const ai = new CodexClient(config, () => {
      const child = childProcess();
      setImmediate(() => {
        child.event({ type: 'item.completed', item: { type: 'agent_message', phase: failed ? 'final_answer' : 'commentary', text: '不能当作成功答案' } });
        if (failed) child.event({ type: 'turn.failed' });
        child.event({ type: 'turn.completed' }); child.emit('close', failed ? 1 : 0);
      });
      return child;
    });
    await assert.rejects(ai.reply([]), failed ? /调用失败/ : /没有返回/);
    assert.equal(ai.lastMetrics.status, 'failed'); await ai.drain();
  }
});

test('Codex 配置拒绝未知后端和不兼容的 API 格式', async t => {
  await assert.rejects(settings(t, { AI_BACKEND: 'unknown' }), /AI_BACKEND/);
  await assert.rejects(settings(t, { AI_API_STYLE: 'chat-completions' }), /Responses|responses/);
});

test('后台 Codex 可被用户消息取消，等旧进程退出才开始前台回复',async t=>{
  const config=await settings(t),started=Promise.withResolvers(),children=[];
  const ai=new CodexClient(config,()=>{const child=childProcess();children.push(child);if(children.length===1)started.resolve(child);return child;});
  const controller=new AbortController();const background=ai.reply([],{signal:controller.signal,background:true});
  const rejected=assert.rejects(background,{name:'AbortError'});const one=await started.promise;
  // 模拟 kill 之后还未退出的进程，串行队列必须继续占用。
  one.kill=()=>{one.killed=true;return true;};controller.abort();
  const foreground=ai.reply([{role:'user',content:'我来了'}]);await new Promise(setImmediate);assert.equal(children.length,1);
  one.event({type:'item.completed',item:{type:'agent_message',text:'取消后不能返回的旧结果'}});one.event({type:'turn.completed'});
  one.emit('close',0);await rejected;
  await new Promise(setImmediate);assert.equal(children.length,2);
  children[1].event({type:'item.completed',item:{type:'agent_message',text:'先陪你聊'}});children[1].event({type:'turn.completed'});children[1].emit('close',0);
  assert.equal(await foreground,'先陪你聊');await ai.drain();
});
