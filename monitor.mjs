import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { freemem, totalmem } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Management } from './management.mjs';
import { createServer as createSecureServer } from 'node:https';
import { WebChat } from './web-chat.mjs';

const exec = promisify(execFile);
const mib = bytes => Math.round(bytes / 1048576 * 10) / 10;

async function childMemory(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 0;
  try {
    if (process.platform === 'linux') {
      const status = await readFile('/proc/' + pid + '/status', 'utf8');
      return Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024;
    }
    if (process.platform === 'win32') {
      const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$p=Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue; if($p){$p.WorkingSet64}'], { windowsHide: true, timeout: 4000, maxBuffer: 8192 });
      return Number(result.stdout.trim()) || 0;
    }
  } catch {}
  return null;
}

export async function startMonitor({ config, ai, bot, gateway, log }) {
  const page = await readFile(new URL('./monitor.html', import.meta.url), 'utf8');
  let cpu = process.cpuUsage(), sampledAt = performance.now(), cpuPercent = 0;
  let childRss = 0, sampledPid = null, sampling = false;
  const status = () => ({
    sampledAt: new Date().toISOString(), pid: process.pid, uptimeSeconds: Math.round(process.uptime()),
    connected: Boolean(gateway.sessionId && gateway.socket?.readyState === 1 && !gateway.stopped),
    model: config.aiModel, backend: config.aiBackend,
    capabilities:{web:Boolean(config.toolsEnabled),images:Boolean(config.toolsEnabled),media:Boolean(config.toolsEnabled),video:'sampled_frames',stream:Boolean(config.streamReplies),companion:true,proactive:Boolean(bot.proactive)},
    proactive:bot.proactive?.status()||null,
    surf:bot.surf?.status()||null,
    memory: { serviceMiB: mib(process.memoryUsage().rss), codexMiB: ai.activePid && sampledPid === ai.activePid ? (childRss === null ? null : mib(childRss)) : ai.activePid ? null : 0, hostTotalMiB: mib(totalmem()), hostFreeMiB: mib(freemem()) },
    serviceCpuPercent: cpuPercent,
    activity: { replying: Boolean(ai.activeSince), activeSince: ai.activeSince || null, modelQueued: ai.pending || 0, pendingMessages: bot.inflight.size },
    replies: bot.stats.replies, failures: bot.stats.modelFailures,
    conversation: { longMemory: config.memoryEnabled !== false, autoStickers: config.autoStickers !== false, mergeMs: config.chatMergeMs ?? 450, mergedMessages: bot.stats.mergedMessages || 0, continuations: bot.stats.continuations || 0 },
    lastReply: bot.stats.lastReply, lastModel: ai.lastMetrics || null,
  });
  const sample = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const next = process.cpuUsage(), now = performance.now();
      cpuPercent = Math.round((next.user + next.system - cpu.user - cpu.system) / ((now - sampledAt) * 1000) * 1000) / 10;
      cpu = next; sampledAt = now;
      const pid = ai.activePid || null;
      childRss = pid ? await childMemory(pid) : 0; sampledPid = pid;
    } finally { sampling = false; }
  };
  let management;
  let webchat;
  const handle=async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy','no-referrer');
    const path = new URL(request.url,'http://localhost').pathname;
    try{if(await bot.douyinH5?.handle(request,response,path)||await bot.douyinEvents?.handle(request,response,path))return;}catch{response.writeHead(400).end();return;}
    try{if(webchat&&await webchat.handle(request,response,path))return;}catch{if(!response.headersSent)response.writeHead(400,{'Content-Type':'application/json'});response.end(JSON.stringify({error:'网页聊天服务暂不可用。'}));return;}
    try{if(management&&await management.handle(request,response,path))return;}
    catch{response.writeHead(400,{'Content-Type':'application/json'});response.end(JSON.stringify({error:'管理服务读取失败，请检查本机数据目录。'}));return;}
    if(request.socket.encrypted){response.writeHead(404);response.end();return;}
    if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
    if (request.url === '/api/status') {
      response.setHeader('Content-Type', 'application/json; charset=utf-8'); response.end(JSON.stringify(status()));
    } else if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(page);
    } else { response.writeHead(404); response.end(); }
  };
  const server=createServer(handle);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.monitorPort ?? 0, config.monitorHost || '127.0.0.1', resolve); });
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  if(bot.hub){management=new Management({bot,baseUrl:url});bot.management=management;webchat=await new WebChat({bot,baseUrl:url}).initialize();bot.webchat=webchat;}
  let secure;
  if(config.managementTlsPort){
    try{
      if(!config.managementPublicUrl?.startsWith('https://')||!config.managementTlsCert||!config.managementTlsKey)throw new Error('TLS 配置不完整');
      secure=createSecureServer({cert:await readFile(config.managementTlsCert),key:await readFile(config.managementTlsKey)},handle);
      await new Promise((resolve,reject)=>{secure.once('error',reject);secure.listen(config.managementTlsPort,'0.0.0.0',resolve);});
      log('手机管理入口已启动，使用 QQ 返回的个人链接。');
    }catch{secure?.close();secure=null;log('手机 HTTPS 管理入口未启动，请检查证书、域名和端口；本机管理页继续可用。');}
  }
  await mkdir(join(config.root, 'data'), { recursive: true });
  await writeFile(join(config.root, 'data', 'runtime.json'), JSON.stringify({ pid: process.pid, url, startedAt: new Date().toISOString() }), { mode: 0o600 });
  const timer = setInterval(() => void sample().catch(() => {}), 5000); timer.unref();
  log('运行监控（仅本机）：' + url);
  return { url, status, close: async () => { clearInterval(timer); if(secure)await new Promise(resolve=>{secure.close(resolve);secure.closeAllConnections();});await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); } };
}
