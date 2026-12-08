import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, lstat, writeFile, copyFile, access, rm, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=dirname(fileURLToPath(import.meta.url)),[mode,...arguments_]=process.argv.slice(2),archiveArg=arguments_.find(x=>!x.startsWith('--')),mobile=arguments_.includes('--mobile');
const run=(args,{capture=false}={})=>{const result=spawnSync('docker',args,{cwd:root,encoding:'utf8',stdio:capture?'pipe':'inherit',windowsHide:true,maxBuffer:1024*1024});if(result.error||result.status!==0)throw new Error('Docker 操作未成功，请检查上方输出；保留旧容器和回退文件。');return capture?result.stdout.trim():'';};
const composeFile=join(root,'compose.qqbot.yml');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const pathInside=(base,path)=>{const rel=relative(base,path);if(!rel||rel.startsWith('..'+sep)||rel==='..')throw new Error('更新路径超出项目目录。');return path;};
async function main(){
  if(!['upgrade','rollback','check'].includes(mode))throw new Error('用法：node update-server.mjs upgrade /绝对路径/qqbot-surf-update.tar.gz [--mobile]；或 rollback 回退目录；或 check');
  if(process.platform!=='linux')throw new Error('服务器升级脚本只在 Linux 项目目录运行。');
  const files=['-f',composeFile,...(mobile?['-f',join(root,'compose.qqbot.mobile.yml')]:[])];
  const dc=args=>run(['compose',...files,...args]);
  if(mode==='check'){dc(['config','--quiet']);dc(['ps']);return;}
  if(mode==='rollback'){
    const rollback=resolve(archiveArg||'');pathInside(join(root,'.releases'),rollback);const meta=JSON.parse(await readFile(join(rollback,'release.json'),'utf8'));
    const rollbackFiles=['-f',composeFile,...(meta.mobile?['-f',join(root,'compose.qqbot.mobile.yml')]:[])];
    if(!/^qq-ai-chatbot:rollback-\d+$/u.test(meta.tag)||!Array.isArray(meta.files))throw new Error('回退记录无效。');
    for(const name of meta.files){if(!/^[^/\\]+\.(?:mjs|js|html|json|yml|md|svg|webmanifest)$|^(?:Dockerfile|\.dockerignore|\.env\.example)$/u.test(name))throw new Error('回退文件名无效。');await copyFile(join(rollback,'source',name),pathInside(root,join(root,name)));}
    const overlay=join(rollback,'rollback.yml');await writeFile(overlay,'services:\n  qqbot:\n    image: '+meta.tag+'\n    pull_policy: never\n');run(['compose',...rollbackFiles,'-f',overlay,'up','-d','--no-build','--no-deps','qqbot']);
    console.log('已恢复上一版程序和镜像。个人数据卷继续保留；数据快照位于该回退目录。');return;
  }
  if(!archiveArg)throw new Error('请提供更新包路径。');const archive=resolve(archiveArg);await access(archive);const checksum=(await readFile(archive+'.sha256','utf8')).trim().split(/\s+/u)[0];
  if(!/^[a-f0-9]{64}$/u.test(checksum)||hash(await readFile(archive))!==checksum)throw new Error('更新包校验失败，未修改程序。');
  const listing=spawnSync('tar',['--quoting-style=literal','-tzf',archive],{encoding:'utf8'});if(listing.status!==0)throw new Error('无法读取更新包。');
  const names=listing.stdout.trim().split('\n').map(x=>x.trim());if(names.some(x=>!x||x.startsWith('/')||x.includes('\\')||x.split('/').includes('..')||!(/^[^/]+\.(?:mjs|js|html|json|yml|md|svg|webmanifest)$/u.test(x)||/^(?:Dockerfile|\.dockerignore|\.env\.example|test\/[^/]+\.test\.mjs)$/u.test(x))))throw new Error('更新包含未允许的路径。');
  if(names.some(x=>x==='.env'||x.startsWith('data/')))throw new Error('更新包不应包含凭证或个人数据。');
  const id=String(Date.now()),rollback=join(root,'.releases',id),staging=join(rollback,'incoming');await mkdir(join(root,'.releases'),{recursive:true,mode:0o700});await chmod(join(root,'.releases'),0o700);await mkdir(staging,{recursive:true,mode:0o700});await mkdir(join(rollback,'source'),{recursive:true,mode:0o700});
  const extracted=spawnSync('tar',['-xzf',archive,'-C',staging,'--no-same-owner','--no-same-permissions'],{encoding:'utf8'});if(extracted.status!==0)throw new Error('解压失败。');
  for(const name of names){const item=await lstat(pathInside(staging,join(staging,name)));if(!item.isFile()||item.isSymbolicLink())throw new Error('更新包含符号链接或特殊文件。');}
  const cid=run(['compose',...files,'ps','-q','qqbot'],{capture:true});if(!cid)throw new Error('没有找到当前项目的 qqbot 容器。首次部署请按部署说明操作。');
  const image=run(['inspect','--format','{{.Image}}',cid],{capture:true}),tag='qq-ai-chatbot:rollback-'+id;run(['image','tag',image,tag]);
  const previous=[];for(const entry of await readdir(root,{withFileTypes:true}))if(entry.isFile()&&(/\.(mjs|js|html|json|yml|md|svg|webmanifest)$/u.test(entry.name)||['Dockerfile','.dockerignore','.env.example'].includes(entry.name))){await copyFile(join(root,entry.name),join(rollback,'source',entry.name));previous.push(entry.name);}
  await writeFile(join(rollback,'release.json'),JSON.stringify({tag,files:previous,mobile,createdAt:Date.now(),archiveSha256:checksum}),{mode:0o600});
  console.log('当前版本回退目录：'+rollback+'\n如升级中断，可执行：node update-server.mjs rollback '+rollback);
  let paused=false;
  try{run(['pause',cid]);paused=true;run(['cp',cid+':/app/data',join(rollback,'data')]);}finally{if(paused)run(['unpause',cid]);}
  const context=join(root,'.releases','Dockerfile.context-'+id);await writeFile(context,'services:\n  qqbot:\n    build:\n      context: '+JSON.stringify(staging)+'\n');
  try{run(['compose',...files,'-f',context,'build','qqbot']);}finally{await rm(context,{force:true});}
  for(const name of names){if(name.startsWith('test/'))continue;await copyFile(join(staging,name),pathInside(root,join(root,name)));}
  dc(['up','-d','--no-build','--no-deps','qqbot']);dc(['ps']);
  console.log('升级完成。旧镜像、程序和完整数据快照：'+rollback+'\n回退：node update-server.mjs rollback '+rollback+'\n请在 QQ 正常发消息验证；本脚本只操作 qqbot 服务。');
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
