import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export class History {
  constructor(config) {
    this.config = config; this.memory = new Map(); this.topics = new Map();
    this.directory = join(config.root, 'data', 'history');
  }

  setTopic(userId, topic) { this.topics.set(userId, topic || '日常'); }
  key(userId, topic = this.topics.get(userId) || '日常') { return topic === '日常' ? userId : userId + '\0topic:' + topic; }
  filename(userId, topic) {
    return join(this.directory, createHash('sha256').update(this.key(userId, topic)).digest('hex') + '.json');
  }

  async get(userId, topic) {
    const key = this.key(userId, topic);
    if (this.memory.has(key)) return [...this.memory.get(key)];
    let messages = [];
    if (this.config.saveHistory) {
      try {
        messages = JSON.parse(await readFile(this.filename(userId, topic), 'utf8'));
        if (!Array.isArray(messages) || messages.some(item =>
          !['user', 'assistant'].includes(item?.role) || typeof item.content !== 'string')) {
          throw new Error('聊天记录格式无效。');
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('读取本地聊天记录失败，请检查 data/history/ 中的文件。');
      }
    }
    messages = this.trim(messages);
    this.memory.set(key, messages);
    return [...messages];
  }

  trim(messages) {
    // 主动消息可能连续由 assistant 发出；始终按 user 开始的完整话题裁剪。
    const groups=[];
    for(const message of messages){
      if(message.role==='user'||!groups.length)groups.push([]);
      groups.at(-1).push(message);
    }
    const selected=groups.slice(-this.config.historyTurns);
    const result = selected.flat();
    let chars = result.reduce((sum, item) => sum + item.content.length, 0);
    while (selected.length > 1 && chars > this.config.maxContextChars) {
      const removed=selected.shift();result.splice(0,removed.length);
      for (const item of removed) chars -= item.content.length;
    }
    return result;
  }

  async save(userId, messages, topic) {
    const result = this.trim(messages);
    if (this.config.saveHistory) {
      await mkdir(this.directory, { recursive: true });
      const destination = this.filename(userId, topic);
      const temporary = destination + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, JSON.stringify(result), { encoding: 'utf8', mode: 0o600 });
        await rename(temporary, destination);
      } finally { await rm(temporary, { force: true }); }
    }
    this.memory.set(this.key(userId, topic), result);
  }

  async clear(userId, topic) {
    if (this.config.saveHistory) await rm(this.filename(userId, topic), { force: true });
    this.memory.delete(this.key(userId, topic));
  }
}
