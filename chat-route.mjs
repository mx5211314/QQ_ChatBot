// 仅给确定不需要工具的简单闲聊省去工具连接，其他输入继续让模型判断。
export function chatRoute(text, attachments = []) {
  const plain = String(text || '').trim();
  if (attachments.length || plain.length > 100 || /https?:|搜索|上网|查|新闻|天气|价格|提醒|收藏|表情|记住|图片|视频|抖音|语音|文件|草稿|游戏/u.test(plain)) return { allowTools: true };
  return { allowTools: !/^(?:你好[呀啊]?|嗨|在吗|早[上好安]*|晚安|哈[哈]+|嘿[嘿]+|嗯[嗯]*|好[呀啊哦的吧]*|行[吧呀啊]*|谢谢[你啦啊]?|不客气|笑死[我了]*|我(?:今天|现在|这会儿)?(?:好|有点|特别|真的|很|太)?(?:烦|累|开心|难过|无聊|困|委屈)[了啊呀。！!～~]*)[。！!～~？?]*$/u.test(plain) };
}
