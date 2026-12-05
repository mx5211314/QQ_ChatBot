import { loadConfig } from './config.mjs';
import { AiClient } from './ai.mjs';
import { CodexClient } from './codex-client.mjs';
import { QqApi } from './qq-api.mjs';
import { History } from './history.mjs';
import { ChatBot, safeError } from './bot.mjs';
import { QqGateway } from './gateway.mjs';
import { startMonitor } from './monitor.mjs';
import { Toolkit } from './toolkit.mjs';
import { ProactiveChat } from './proactive.mjs';

function log(message) { console.log('[' + new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + '] ' + message); }

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('请安装 Node.js 24 或更高版本。');
  const config = await loadConfig();
  const toolkit=config.toolsEnabled?new Toolkit(config):null;
  const ai = config.aiBackend === 'codex' ? new CodexClient(config,undefined,toolkit) : new AiClient(config,undefined,toolkit);
  if (process.argv.includes('--check-model')) {
    const started = performance.now();
    const answer = await ai.reply([{ role: 'user', content: '连接测试，请只回复“连接成功”。' }]);
    log('模型调用成功：' + answer + '；耗时 ' + ((performance.now() - started) / 1000).toFixed(2) + ' 秒。');
    if (ai.lastMetrics) log('模型调用统计：' + JSON.stringify(ai.lastMetrics));
    await toolkit?.close();return;
  }
  if (process.argv.includes('--check')) {
    log('配置格式检查通过。模型：' + config.aiModel + '；调用方式：' + config.aiBackend + '；API 格式：' + config.aiStyle + '。');
    log('此检查不调用外部接口。实际连通性需要启动后发送一条 QQ 消息验证。'); return;
  }
  const qq = new QqApi(config);
  const history = new History(config);
  const bot = new ChatBot({ config, qq, ai, history, media:toolkit?.media, log });
  const gateway = new QqGateway({ api: qq, bot, log });
  // 主动消息与普通回复共用用户队列；新消息入队时会立即取消正在生成的主动草稿。
  const proactive=await new ProactiveChat({config,ai,qq,history,log,
    canRun:()=>Boolean(gateway.sessionId&&gateway.socket?.readyState===1&&!gateway.stopped&&!bot.inflight.size),
    runExclusive:(userId,job)=>bot.runExclusive(userId,job),
  }).initialize();
  bot.proactive=proactive;proactive.start();
  let monitor;
  try { monitor = await startMonitor({ config, ai, bot, gateway, log }); }
  catch { log('本机监控未启动；QQ 服务将继续连接。'); }
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true; log('正在结束连接并等待当前回复完成……'); gateway.stop();void proactive.stop();
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  log('正在连接 QQ。模型调用方式：' + config.aiBackend + '。聊天时请保持本程序运行，退出可按 Ctrl+C。');
  try { await gateway.run(); }
  finally {
    gateway.stop();await proactive.stop();await bot.drain();await monitor?.close();await toolkit?.close();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}

main().catch(error => { console.error('启动失败：' + safeError(error)); process.exitCode = 1; });
