import sharp from 'sharp';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MOODS = {
  开心:{caption:'开心！',eyes:'happy',mouth:'smile',color:'#FFF0A8'},
  点赞:{caption:'你真棒',eyes:'happy',mouth:'smile',color:'#DFF4C5'},
  无语:{caption:'我先沉默一下',eyes:'flat',mouth:'flat',color:'#DFE6FF'},
  委屈:{caption:'委屈巴巴',eyes:'sad',mouth:'sad',color:'#D8EEFF'},
  生气:{caption:'生气了！',eyes:'angry',mouth:'sad',color:'#FFD4CC'},
  晚安:{caption:'晚安，好梦',eyes:'flat',mouth:'smile',color:'#DFDBFF'},
  摸鱼:{caption:'先摸会儿鱼',eyes:'flat',mouth:'smile',color:'#CDEFE6'},
  加油:{caption:'冲呀！加油！',eyes:'happy',mouth:'open',color:'#FFE6C7'},
  偷笑:{caption:'噗，没忍住',eyes:'happy',mouth:'smile',color:'#FFE5CB'},
  得意:{caption:'这把稳了',eyes:'flat',mouth:'smile',color:'#FFEFC4'},
  敷衍:{caption:'嗯嗯，听见啦',eyes:'flat',mouth:'flat',color:'#E9EBF5'},
  安慰:{caption:'陪你待会儿',eyes:'sad',mouth:'smile',color:'#EBE4FA'},
  震惊:{caption:'啊？还有这种事',eyes:'sad',mouth:'open',color:'#FFF0D2'},
  害羞:{caption:'有点不好意思',eyes:'happy',mouth:'smile',color:'#FFE0E8'},
};
export const stickerMoods=Object.keys(MOODS);
export async function makeSticker(root,mood='开心'){
  const folder=join(root,'data','stickers');await mkdir(folder,{recursive:true});
  const custom=(await readdir(folder)).filter(name=>/\.(png|jpe?g|gif|webp)$/i.test(name)&&name.includes(mood)&&!name.includes('..'));
  if(custom.length)return {bytes:await readFile(join(folder,custom[0])),name:custom[0],caption:mood};
  const spec=MOODS[mood]||MOODS.开心;
  const eyes=spec.eyes==='happy'?'<path d="M205 285q25-42 50 0M385 285q25-42 50 0"/>':spec.eyes==='flat'?'<path d="M205 275h50m130 0h50"/>':spec.eyes==='angry'?'<path d="M200 250l60 28m120 0l60-28"/><circle cx="234" cy="295" r="8" fill="#29252d"/><circle cx="406" cy="295" r="8" fill="#29252d"/>':'<path d="M200 263l60-14m120 0l60 14"/><circle cx="234" cy="295" r="11" fill="#29252d"/><circle cx="406" cy="295" r="11" fill="#29252d"/>';
  const mouth=spec.mouth==='smile'?'<path d="M282 338q38 55 76 0"/>':spec.mouth==='flat'?'<path d="M289 350h62"/>':spec.mouth==='sad'?'<path d="M289 366q31-35 62 0"/>':'<ellipse cx="320" cy="358" rx="29" ry="36" fill="#EF8194"/>';
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640"><rect width="640" height="640" rx="64" fill="'+spec.color+'"/><path d="M148 225L130 88Q198 74 240 165Q320 128 400 165Q448 74 510 88L492 225Q565 380 451 440Q320 492 189 440Q75 380 148 225Z" fill="#fffdf5" stroke="#29252d" stroke-width="12" stroke-linejoin="round"/><path d="M150 120l62 56-50 32m328-88-62 56 50 32" fill="#FFC6D1"/><g fill="none" stroke="#29252d" stroke-width="12" stroke-linecap="round">'+eyes+mouth+'</g><ellipse cx="181" cy="330" rx="33" ry="18" fill="#FFB8C4"/><ellipse cx="459" cy="330" rx="33" ry="18" fill="#FFB8C4"/><path d="M306 312q14 18 28 0" fill="#EF8194"/><text x="320" y="559" text-anchor="middle" font-family="Microsoft YaHei,Noto Sans CJK SC,Arial,sans-serif" font-weight="bold" font-size="48" fill="#29252d">'+spec.caption+'</text></svg>';
  return {bytes:await sharp(Buffer.from(svg)).png().toBuffer(),name:'猫猫-'+mood+'.png',caption:spec.caption};
}
