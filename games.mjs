import { randomInt } from 'node:crypto';
import { newWorld } from './game-world.mjs';
const riddles = [
  ['什么东西越洗越脏？', ['水'], '洗东西用到它，它会把脏东西留下。'],
  ['有面没有口，有脚没有手，虽有四只脚，自己不会走。', ['桌子','桌'], '每天吃饭或写字时可能用到。'],
  ['什么东西你对它笑，它也对你笑？', ['镜子','镜'], '它会反射光线。'],
  ['什么门永远关不上？', ['球门'], '运动场上可以见到。'],
  ['什么东西有头有尾，没有身体？', ['硬币','钱币'], '可以装在钱包里。'],
];
const soups = [
  { title:'电梯', story:'一个人住在二十楼。晴天回家通常坐电梯到十五楼，再走楼梯；下雨时却能直接坐到二十楼。为什么？', answer:'他个子矮，平时只够得到十五楼按钮；下雨时可以用雨伞按到二十楼。', hints:['与电梯故障无关。','想想他能不能够到按钮。'], rules:[[/个子|身高|矮|够不到/,'是。'],[/伞/,'是，伞是关键。'],[/坏|故障|停电|锻炼|运动/,'不是。'],[/电梯|按钮/,'是，与按钮有关。']] },
  { title:'干燥的头发', story:'一个人没带伞也没戴帽子，在大雨里走了十分钟，头发却一点没湿。为什么？', answer:'他没有头发，是光头。', hints:['确实下着雨，也确实走在露天。','问题的关键是他有没有头发。'], rules:[[/光头|秃|没.*头发|没有头发/,'是，你找到了关键。'],[/假发|屋檐|室内|雨停|车/,'不是。'],[/头发|头/,'是，与他的头发有关。']] },
];
export function gameStart(state, type) {
  if (/海龟汤/.test(type)) { const item = soups[randomInt(soups.length)]; state.game = { active:true,type:'soup',...item,rules:item.rules.map(([p,a])=>[p.source,a]),questions:[],hintsUsed:0 }; return '海龟汤《'+item.title+'》：\n'+item.story+'\n你可以提问，我会按已知设定回答；说“提示”“揭晓”或“暂停游戏”。'; }
  if (/猜谜/.test(type)) { const item = riddles[randomInt(riddles.length)]; state.game = { active:true,type:'riddle',question:item[0],answers:item[1],hint:item[2],guesses:[],hintsUsed:0 }; return item[0]+'\n直接猜，或说“提示”“揭晓”“暂停游戏”。'; }
  state.game = { active:true,type:/冒险/.test(type)?'adventure':'story',turns:[],startedAt:Date.now(),world:newWorld() };
  return '已开始'+(state.game.type==='adventure'?'文字冒险':'接龙故事')+'。发一句开场或选择题材，我会接着推进；“暂停游戏”“继续游戏”可恢复进度。\n“查看地图”“查看背包”“查看人物”“查看任务”查看世界；“游戏存档：名称”保存独立进度。';
}
export function gameTurn(state, text) {
  const g = state.game; if (!g) return null;
  if (/^(?:暂停游戏|结束游戏|退出游戏)$/.test(text)) { g.active=false; return '已保存游戏进度，想接着玩时说“继续游戏”。'; }
  if (text==='继续游戏') { g.active=true; return g.type==='riddle'?g.question:g.type==='soup'?g.story:'已恢复'+(g.type==='adventure'?'文字冒险':'接龙故事')+'，接着上一段继续。'; }
  if (!g.active) return null;
  if (/^(?:揭晓|看答案|公布答案)$/.test(text)&&['riddle','soup'].includes(g.type)) { g.active=false; return '答案：'+(g.answer||g.answers?.join(' / ')); }
  if (g.type==='riddle') {
    if (text==='提示') { g.hintsUsed++; return g.hint; }
    g.guesses.push(text.slice(0,200));
    if (g.answers.some(a=>text.replace(/[是答案：:。！!\s]/g,'')===a)) {g.active=false;return '猜中了，是'+g.answers[0]+'！';}
    return '还没猜中。可以换个答案，或说“提示”。';
  }
  if (g.type==='soup') {
    if (text==='提示') return g.hints[Math.min(g.hintsUsed++,g.hints.length-1)];
    const rule=g.rules.find(([pattern])=>new RegExp(pattern,'u').test(text));const answer=rule?.[1]||'设定没有说明这一点，暂时无法判断；换个与关键情节有关的问题。';
    g.questions.push({question:text.slice(0,200),answer});g.questions=g.questions.slice(-60);return answer;
  }
  return null;
}
