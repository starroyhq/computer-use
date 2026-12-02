import { randomUUID } from 'node:crypto';
import { link, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { CuError, type ErrorCode, type RpcService } from './contracts.js';
import { readCredential } from './local-profiles.js';
import { privateDirectory } from './storage.js';

const credentialSchema = z.object({ clientId: z.string().min(1), token: z.string().min(20).max(512) });
const verifiedClient = z.object({ client: z.object({ id: z.string().min(1) }) });
const interrupted = () =>
  new CuError(
    'unknown_outcome',
    'Pairing was interrupted. Check Clients in the local app and revoke any unused approval before explicitly running pair.',
  );
const alreadyExists = () => new CuError('invalid_request', 'Profile already exists; choose another profile or remove it explicitly.');

async function publishCredential(path: string, credential: z.infer<typeof credentialSchema>): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(credential, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    // 发布完整文件；其他进程在最后一刻写入的凭据也不能被替换。
    await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

// EXCLUSIVE 模式在事务提交后保持文件锁，进程退出由操作系统释放。
// 先提交 pending，再发送 RPC：中断后的等待者能认出不确定结果，不能自行重发。
async function acquire(db: DatabaseSync): Promise<boolean> {
  db.exec('PRAGMA locking_mode=EXCLUSIVE');
  const deadline = performance.now() + 120_000;
  let waited = false;
  for (;;) {
    try {
      db.exec('BEGIN EXCLUSIVE');
      db.exec('CREATE TABLE IF NOT EXISTS attempt (id INTEGER PRIMARY KEY CHECK (id = 1), finished REAL, code TEXT); COMMIT');
      return waited;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
      if (performance.now() >= deadline) throw new CuError('busy', 'Pairing is still in progress for this profile. Check the local app.');
      waited = true;
      await delay(60);
    }
  }
}

type Options = {
  mode: 'connect' | 'pair';
  profile: string;
  directory: string;
  client: RpcService;
  scope: { name: string; appIds: string[]; allApps?: boolean | undefined; browser: boolean };
};
export async function connectProfile({ mode, profile, directory, client, scope }: Options): Promise<{ clientId: string; reused: boolean }> {
  async function verify(credential: z.infer<typeof credentialSchema>) {
    const response = verifiedClient.safeParse(await client.call(credential.token, 'capabilities', {}));
    if (!response.success)
      throw new CuError('unavailable', 'The host did not return a client identity. Update the app to verify this profile.');
    if (response.data.client.id !== credential.clientId)
      throw new CuError('unauthorized', 'The verified client does not match this profile. Review the local connection.');
    return { clientId: credential.clientId, reused: true };
  }
  const state = join(directory, '.connections');
  await privateDirectory(directory);
  await privateDirectory(state);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(state, profile + '.sqlite'));
  try {
    const waited = await acquire(db);
    const stored = await readCredential(directory, profile);
    const previous = db.prepare('SELECT finished, code FROM attempt WHERE id = 1').get();
    if (stored.credential || stored.invalid) {
      // 旧版已经写入的凭据同样建立绑定记录，后来文件缺失也不会自动重配。
      if (!previous || previous.finished === null || previous.code !== null)
        db.exec('INSERT OR REPLACE INTO attempt (id, finished, code) VALUES (1, 0, NULL)');
      if (stored.invalid || !stored.credential)
        throw new CuError('unavailable', 'This credential profile is unreadable or invalid. Check its local file before continuing.');
      if (mode === 'pair') throw alreadyExists();
      // 返回 Promise 后 finally 先释放锁，常规认证可以并发进行。
      return verify(stored.credential);
    }
    if (previous && previous.finished !== null && previous.code === null && mode === 'connect')
      throw new CuError(
        'unauthorized',
        'The credential for this previously bound profile is missing. Restore it or review Clients before explicitly running pair.',
      );
    if (previous?.finished === null && (mode === 'connect' || waited)) throw interrupted();
    if (previous && typeof previous.finished === 'number' && (waited || previous.finished >= performance.timeOrigin)) {
      if (!previous.code) throw interrupted();
      throw new CuError(
        previous.code as ErrorCode,
        'The concurrent pairing request for this profile failed. Check its result in the local app.',
      );
    }
    db.exec('INSERT OR REPLACE INTO attempt (id, finished, code) VALUES (1, NULL, NULL)');
    const finish = db.prepare('UPDATE attempt SET finished = ?, code = ? WHERE id = 1');
    let response: unknown;
    try {
      response = await client.call(undefined, 'pair', scope);
    } catch (error) {
      const code = error instanceof CuError ? error.code : 'internal';
      // 已发出但丢失回包时保留 pending，下一次 connect 也不能重复发起配对。
      if (code !== 'unknown_outcome') finish.run(performance.timeOrigin + performance.now(), code);
      throw error;
    }
    const credential = credentialSchema.safeParse(response);
    if (!credential.success) throw interrupted();
    try {
      await publishCredential(join(directory, profile + '.json'), credential.data);
    } catch {
      throw new CuError(
        'unknown_outcome',
        'The local app approved pairing but this profile could not be saved. Review Clients before trying again.',
      );
    }
    finish.run(performance.timeOrigin + performance.now(), null);
    return { clientId: credential.data.clientId, reused: false };
  } finally {
    db.close();
  }
}
