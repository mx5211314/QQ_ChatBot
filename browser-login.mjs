import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.mjs';
import { BrowserReader } from './browser-reader.mjs';

const config=await loadConfig();const profile=join(config.root,'data','browser-profile');await mkdir(profile,{recursive:true});
const binary=await new BrowserReader(config).executable();
console.log('将打开机器人专用浏览器。请自行登录抖音并通过平台验证，完成后关闭这个专用浏览器，再在 QQ 发视频链接。');
console.log('登录状态只保存在 data/browser-profile/，不会读取你平时浏览器的 Cookie，也不会发送给模型。');
const child=spawn(binary,['--user-data-dir='+profile,'--no-first-run','--disable-default-apps','https://www.douyin.com/'],{shell:false,windowsHide:false,stdio:'ignore',detached:true});child.unref();
