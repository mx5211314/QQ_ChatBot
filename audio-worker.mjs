import { readFile,writeFile } from 'node:fs/promises';
import { encode,decode } from 'silk-wasm';
const [action,source,target]=process.argv.slice(2);
try{
  const input=await readFile(source);
  const result=action==='encode'?await encode(input,24000):await decode(input,16000);
  if(result.duration>181000||!result.data.length)throw new Error('invalid_audio');
  await writeFile(target,result.data,{mode:0o600});process.stdout.write(JSON.stringify({duration:result.duration}));
}catch{process.stderr.write('语音格式转换失败。');process.exitCode=1;}
