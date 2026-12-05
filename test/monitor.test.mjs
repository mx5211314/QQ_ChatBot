import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { startMonitor } from '../monitor.mjs';

test('本机监控显示资源和耗时，不返回配置密钥、用户标识或正文', async t => {
  const base = resolve(import.meta.dirname, '../../../work/qq-chatbot-tests');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'monitor-'));
  t.after(async () => { const child = relative(base, root); assert.ok(child && !child.startsWith('..')); await rm(root, { recursive: true, force: true }); });
  const monitor = await startMonitor({
    config: { root, monitorPort: 0, aiModel: 'test-model', aiBackend: 'codex', aiKey: 'secret-never-return', appSecret: 'qq-secret-never-return' },
    ai: { pending: 0, activePid: null, lastMetrics: { startupMs: 50, runMs: 1000 } },
    bot: { inflight: new Map([['private-user-id', 'private-message']]), stats: { replies: 1, modelFailures: 0, lastReply: { totalMs: 1200, modelMs: 1000, sendMs: 200 } } },
    gateway: { sessionId: 'private-session-id', socket: { readyState: 1 }, stopped: false }, log() {},
  });
  t.after(() => monitor.close());
  assert.ok(monitor.url.startsWith('http://127.0.0.1:'));
  const response = await fetch(monitor.url + 'api/status');
  const text = await response.text(); const status = JSON.parse(text);
  assert.equal(status.connected, true); assert.equal(status.replies, 1);
  assert.equal(status.lastReply.totalMs, 1200); assert.ok(status.memory.serviceMiB > 0);
  for (const secret of ['secret-never-return', 'qq-secret-never-return', 'private-user-id', 'private-message', 'private-session-id']) assert.ok(!text.includes(secret));
  const page = await fetch(monitor.url).then(value => value.text());
  assert.ok(page.includes('运行监控'));
  assert.equal((await fetch(monitor.url + 'api/status', { method: 'POST' })).status, 405);
});
