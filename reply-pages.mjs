const ENDING = '\n（还有内容，回复“继续”接着看。）';

export function bytePrefix(text, limit = 1800) {
  let bytes = 0, result = '';
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > limit) break;
    result += char; bytes += size;
  }
  return result;
}

export function replyPage(text, byteLimit = 1800, maxParts = 4) {
  const chunks = []; let chunk = '', bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > byteLimit) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += char; bytes += size;
  }
  if (chunk) chunks.push(chunk);
  if (chunks.length <= maxParts) return { parts: chunks, delivered: text, remainder: '' };
  const prefix = chunks.slice(0, maxParts - 1).join('');
  const last = bytePrefix(chunks[maxParts - 1], byteLimit - Buffer.byteLength(ENDING));
  const delivered = prefix + last;
  return { parts: [...chunks.slice(0, maxParts - 1), last + ENDING], delivered, remainder: text.slice(delivered.length) };
}

export function splitReply(text, byteLimit = 1800, maxParts = 4) {
  return replyPage(text, byteLimit, maxParts).parts;
}
