import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile, rename } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { userKey } from './personal-hub.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export class AutoBackup {
  constructor({ bot, now = Date.now, log = () => {} }) { Object.assign(this, { bot, now, log }); this.directory = join(bot.config.root, 'data', 'backups'); this.running = null; this.timer = null; this.lastError = false; }
  filename(user, id) {
    if (!/^\d{13}-[a-f0-9]{12}\.json\.gz$/u.test(id)) throw new Error('备份编号无效。');
    return join(this.directory, userKey(user), id);
  }
  async list(user) {
    let names; try { names = await readdir(join(this.directory, userKey(user))); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return Promise.all(names.filter(x => /^\d{13}-[a-f0-9]{12}\.json\.gz$/u.test(x)).sort().reverse().map(async id => ({ id, at: Number(id.slice(0, 13)), bytes: (await stat(this.filename(user, id))).size })));
  }
  async create(user, reason = 'automatic') {
    const backup = await this.bot.hub.exportUser(user, this.bot.companion, this.bot.history);
    const encoded = Buffer.from(JSON.stringify(backup)), checksum = hash(encoded);
    const envelope = { format: 'qq-checked-backup', version: 1, reason, checksum, backup };
    const id = String(this.now()).padStart(13, '0') + '-' + checksum.slice(0, 12) + '.json.gz', path = this.filename(user, id), temp = path + '.tmp';
    await mkdir(join(this.directory, userKey(user)), { recursive: true });
    try { await writeFile(temp, gzipSync(JSON.stringify(envelope)), { mode: 0o600 }); await rename(temp, path); } finally { await rm(temp, { force: true }); }
    await this.read(user,id);
    if(this.bot.config.backupEncryptionKey)await this.bot.encryptedBackups.create(user,{remote:Boolean(this.bot.config.backupRemoteUrl)});
    const keep = this.bot.config.backupKeep ?? 7;
    for (const old of (await this.list(user)).slice(keep)) await rm(this.filename(user, old.id), { force: true });
    return { id, checksum, at: this.now() };
  }
  async read(user, id) {
    const bytes = await readFile(this.filename(user, id));
    if (bytes.length > 40 * 1024 * 1024) throw new Error('备份文件过大。');
    const envelope = JSON.parse(gunzipSync(bytes, { maxOutputLength: 40 * 1024 * 1024 }));
    if (envelope.format !== 'qq-checked-backup' || hash(Buffer.from(JSON.stringify(envelope.backup))) !== envelope.checksum) throw new Error('备份校验失败。');
    return envelope.backup;
  }
  async restore(user, id) {
    const backup = await this.read(user, id);
    await this.create(user, 'before-restore');
    await this.bot.hub.importUser(user, backup, this.bot.companion, this.bot.history);
  }
  tick() {
    if (this.running || !this.bot.config.saveHistory) return this.running || Promise.resolve();
    this.running = (async () => {
      for (const user of await this.bot.hub.discover()) {
        if (this.bot.inflight.size || this.bot.surf?.running || this.bot.ai.activeSince) break;
        await this.bot.runExclusive(user, async () => {
          if(this.bot.inflight.size||this.bot.surf?.running||this.bot.ai.activeSince)return;
          await this.bot.life.automaticReviews(user);
          await this.bot.douyin.auth.get(user);
          if(this.bot.config.backupEnabled===false)return;
          const latest = (await this.list(user))[0];
          if (!latest || this.now() - latest.at >= (this.bot.config.backupHours ?? 24) * 3600000) await this.create(user);
        });
      }
      await this.bot.douyin.auth.maintain();
      this.lastError = false;
    })().catch(() => { this.lastError = true; this.log('自动备份未完成，请检查数据卷空间或备份状态。'); }).finally(() => { this.running = null; });
    return this.running;
  }
  start() { if (!this.timer) { this.timer = setInterval(() => void this.tick(), 60000); this.timer.unref?.(); } }
  async stop() { clearInterval(this.timer); this.timer = null; await this.running; }
}
