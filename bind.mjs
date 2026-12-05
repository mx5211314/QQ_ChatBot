import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { projectDir } from './config.mjs';

export async function saveBinding(credentials, root = projectDir) {
  const { appId, appSecret } = credentials || {};
  if (typeof appId !== 'string' || !/^\d+$/.test(appId)
    || typeof appSecret !== 'string' || !appSecret || /['\r\n]/.test(appSecret)) {
    throw new Error('QQ 返回的凭证格式不正确，未保存。');
  }
  const destination = join(root, '.env');
  let current;
  try { current = await readFile(destination, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    current = await readFile(join(projectDir, '.env.example'), 'utf8');
  }
  for (const [name, value] of Object.entries({ QQ_APP_ID: appId, QQ_APP_SECRET: appSecret })) {
    const expression = new RegExp('^' + name + '=.*$', 'm');
    const line = name + "='" + value + "'";
    current = expression.test(current) ? current.replace(expression, () => line) : current.trimEnd() + '\n' + line + '\n';
  }
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, current, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, destination);
  } finally { await rm(temporary, { force: true }); }
}

async function main() {
  let qrConnect;
  try { ({ qrConnect } = await import('@tencent-connect/qqbot-connector')); }
  catch {
    throw new Error('扫码组件尚未安装。请先在当前目录运行 npm install --ignore-scripts，然后重试。');
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  try {
    console.log('请用手机 QQ 扫描下面的官方绑定二维码，选择你要连接的 QQ 机器人。');
    console.log('凭证只保存到本机 .env，程序不会把 AppSecret 打印出来。取消可按 Ctrl+C。');
    const credentials = await qrConnect({ signal: controller.signal });
    if (!Array.isArray(credentials) || credentials.length !== 1) throw new Error('没有收到唯一的机器人绑定结果。');
    await saveBinding(credentials[0]);
    console.log('QQ 机器人绑定成功，凭证已写入 .env。请继续填写 AI_API_KEY、AI_MODEL 和需要时的 AI_BASE_URL。');
  } finally { process.removeListener('SIGINT', stop); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('扫码绑定未完成。请检查网络或重试；未安装扫码组件时先执行 npm install --ignore-scripts。'); process.exitCode = 1; });
}
