import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

type Request = { id: string; method: string; token?: string; params: Record<string, unknown> };
type Decision = { socket: Socket; request: Request };
const windows = process.platform === 'win32';
let home: string;
let endpoint: string;
let credentials: string;
let server: ReturnType<typeof createServer>;
let pending: Decision[];
let current: { clientId: string; token: string };
let identity: string | undefined;
let revoked: boolean;
let pairs: number;
let verified: number;
function reply({ socket, request }: Decision, response: object) {
  socket.end(JSON.stringify({ id: request.id, ...response }) + '\n');
}
beforeEach(async () => {
  home = await mkdtemp(join(windows ? tmpdir() : '/tmp', 'cu-connect-'));
  endpoint = windows ? '\\\\.\\pipe\\cu-connect-' + randomUUID() : join(home, 'ipc.sock');
  credentials = windows ? join(home, 'Computer Use', 'credentials') : join(home, '.config', 'computer-use');
  current = { clientId: randomUUID(), token: randomBytes(32).toString('hex') };
  identity = current.clientId;
  revoked = false;
  pairs = verified = 0;
  pending = [];
  server = createServer(socket => {
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data) as Request;
      const call = { socket, request };
      if (request.method === 'pair') {
        pairs++;
        pending.push(call);
      } else if (request.method === 'capabilities' && request.token === current.token && !revoked) {
        verified++;
        reply(call, { result: { client: { id: identity, name: 'Originally paired' } } });
      } else {
        reply(call, { error: { code: 'unauthorized', message: 'Revoked.' } });
      }
    });
  });
  server.listen(endpoint);
  await once(server, 'listening');
});
afterEach(async () => {
  for (const call of pending) call.socket.destroy();
  await new Promise<void>(done => server.close(() => done()));
  await rm(home, { recursive: true, force: true });
});

function cli(...args: string[]) {
  return startCli(args);
}
function startCli(args: string[], observeContention = false) {
  // 只观察子进程实际遇到的 SQLITE_BUSY，再释放另一个进程的批准；无需猜测 CLI 启动耗时。
  const probe = `import { DatabaseSync } from 'node:sqlite';
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      try { return exec.call(this, sql); }
      catch (error) {
        if (error.errcode === 5 && process.connected) { process.send('waiting'); process.disconnect(); }
        throw error;
      }
    };`;
  const preload = observeContention ? ['--import', 'data:text/javascript,' + encodeURIComponent(probe)] : [];
  const child = spawn(
    process.env.CU_TEST_CLI_NODE ?? process.execPath,
    [...preload, resolve('dist/cli.js'), ...args, '--socket', endpoint],
    {
      env: { ...process.env, HOME: home, LOCALAPPDATA: home },
      stdio: ['ignore', 'pipe', 'pipe', observeContention ? 'ipc' : 'ignore'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  const done = once(child, 'close').then(([code]) => {
    // Failures may include credential material; never include the output itself in this assertion.
    expect((stdout + stderr).includes(current.token)).toBe(false);
    return { code, data: stdout || stderr ? JSON.parse(stdout || stderr) : undefined };
  });
  return { child, done };
}
async function request(command: string, ...args: string[]) {
  const process = cli(command, '--profile', 'agent', ...args);
  await expect.poll(() => pending.length, { timeout: 10_000 }).toBe(1);
  return { process, decision: pending.shift()! };
}

describe('cross-process profile connection', { timeout: 45_000 }, () => {
  it('shares one first approval with simultaneous connects, reuses the authenticated identity across renames and preserves pair semantics', async () => {
    const { process, decision } = await request('pair', '--app', 'com.example.Editor');
    const other = startCli(['connect', '--profile', 'agent', '--name', 'Later name', '--all-apps'], true);
    expect(await once(other.child, 'message', { signal: AbortSignal.timeout(10_000) })).toEqual(['waiting', undefined]);
    reply(decision, { result: current });
    expect((await process.done).data).toEqual({ profile: 'agent', clientId: current.clientId, paired: true });
    expect((await other.done).data).toEqual({ profile: 'agent', clientId: current.clientId, reused: true });
    expect(decision.request.params.appIds).toEqual(['com.example.Editor']);
    expect((await cli('pair', '--profile', 'agent').done).data.error.code).toBe('invalid_request');
    expect((await cli('connect', '--profile', 'agent', '--name', 'Again').done).data.reused).toBe(true);
    expect(verified).toBe(2);
    expect(pairs).toBe(1);
  });
  it('reports both approval and denial to concurrent connects without opening a second prompt', async () => {
    for (const allowed of [false, true]) {
      const { process, decision } = await request('connect');
      const other = startCli(['connect', '--profile', 'agent'], true);
      expect(await once(other.child, 'message', { signal: AbortSignal.timeout(10_000) })).toEqual(['waiting', undefined]);
      reply(decision, allowed ? { result: current } : { error: { code: 'permission_denied', message: 'Denied or expired.' } });
      const [first, second] = await Promise.all([process.done, other.done]);
      if (allowed) {
        expect(first.data).toEqual({ profile: 'agent', clientId: current.clientId, reused: false });
        expect(second.data).toEqual({ profile: 'agent', clientId: current.clientId, reused: true });
      } else for (const result of [first, second]) expect(result.data.error.code).toBe('permission_denied');
    }
    expect(pairs).toBe(2);
  });
  it('requires an explicit profile and never repairs a revoked, mismatched, offline or malformed credential by pairing', async () => {
    expect((await cli('connect').done).data.error.code).toBe('invalid_request');
    const { process, decision } = await request('connect');
    reply(decision, { result: current });
    await process.done;
    const path = join(credentials, 'agent.json');
    const original = await readFile(path, 'utf8');
    identity = 'another-client';
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unauthorized');
    identity = undefined;
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unavailable');
    revoked = true;
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unauthorized');
    endpoint += '-offline';
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unavailable');
    expect((await readFile(path, 'utf8')) === original).toBe(true);
    await writeFile(path, '{broken');
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unavailable');
    expect(await readFile(path, 'utf8')).toBe('{broken');
    expect(pairs).toBe(1);
  });
  it('remembers a legacy profile across credential loss and does not adopt a different profile with the same agent name', async () => {
    await mkdir(credentials, { recursive: true });
    const path = join(credentials, 'agent.json');
    await writeFile(path, JSON.stringify(current));
    expect((await cli('connect', '--profile', 'agent', '--name', 'My Agent').done).data.reused).toBe(true);
    await rm(path);
    await writeFile(join(credentials, 'other.json'), JSON.stringify(current));
    expect((await cli('connect', '--profile', 'agent', '--name', 'My Agent').done).data.error.code).toBe('unauthorized');
    expect(pairs).toBe(0);
    expect(verified).toBe(1);
  });
  it('retains an uncertain result after the request was delivered but the reply was lost', async () => {
    const { process, decision } = await request('connect');
    decision.socket.destroy();
    expect((await process.done).data.error.code).toBe('unknown_outcome');
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unknown_outcome');
    expect(pairs).toBe(1);
  });
  it('preserves a credential created externally during an open pairing request', async () => {
    const { process, decision } = await request('connect');
    const original = { clientId: randomUUID(), token: randomBytes(32).toString('hex') };
    const path = join(credentials, 'agent.json');
    await writeFile(path, JSON.stringify(original), { flag: 'wx' });
    reply(decision, { result: current });
    expect((await process.done).data.error.code).toBe('unknown_outcome');
    expect((await readFile(path, 'utf8')) === JSON.stringify(original)).toBe(true);
  });
  it('detects an interrupted owner and allows a later explicit pair after review', async () => {
    const { process, decision } = await request('connect');
    process.child.kill('SIGKILL');
    await process.done;
    decision.socket.destroy();
    expect((await cli('connect', '--profile', 'agent').done).data.error.code).toBe('unknown_outcome');
    const retry = await request('pair');
    reply(retry.decision, { result: current });
    expect((await retry.process.done).data.paired).toBe(true);
    expect(pairs).toBe(2);
  });
});
