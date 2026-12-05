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
  const config = await settings(t); config.aiTimeout = 25;
  let hanging;
  const slow = new CodexClient(config, () => { hanging = childProcess(); return hanging; });
  await assert.rejects(slow.reply([]), /超时/); assert.equal(hanging.killed, true);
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

test('Codex 配置拒绝未知后端和不兼容的 API 格式', async t => {
  await assert.rejects(settings(t, { AI_BACKEND: 'unknown' }), /AI_BACKEND/);
  await assert.rejects(settings(t, { AI_API_STYLE: 'chat-completions' }), /Responses|responses/);
});
