import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Runtime } from './runtime.js';
import { CuError, type Backend, type BackendObservation, type Element, type HostEvent, type Target } from './contracts.js';

const target: Target = { id: 'window-1', kind: 'desktop', appId: 'com.example.Editor', title: 'Test document' };
const secretTarget: Target = { ...target, id: 'window-private', appId: 'com.example.Private' };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
function fakeBackend(tick: () => void = () => {}): Backend {
  return {
    kind: 'desktop',
    doctor: vi.fn(async () => ({ available: true, checks: [] })),
    targets: vi.fn(async () => [target, secretTarget]),
    observe: vi.fn(async (requested: Target): Promise<BackendObservation> => {
      tick();
      return {
        target: requested,
        bounds: { x: 100, y: 100, width: 200, height: 100 },
        imageWidth: 400,
        imageHeight: 200,
        elements: [{ id: 'button-1', label: 'Save', role: 'button' }],
        screenshot: { mimeType: 'image/png', data: 'cGl4ZWxz' },
        backendState: { private: 'must not leak' },
      };
    }),
    validate: vi.fn(async () => true),
    act: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

function observationOf(requested: Target, elements: Element[]): BackendObservation {
  return {
    target: requested,
    bounds: { x: 100, y: 100, width: 200, height: 100 },
    imageWidth: 400,
    imageHeight: 200,
    elements,
    screenshot: { mimeType: 'image/png', data: 'cGl4ZWxz' },
  };
}
type PublishedElement = { id: string; role: string; label: string; [field: string]: unknown };
type Published = {
  snapshotId: string;
  elements?: PublishedElement[];
  changes?: { since: string; unchanged: number; removed: string[] };
  screenshot?: unknown;
};

describe('Runtime authorization and execution', () => {
  let directory: string;
  let runtime: Runtime;
  let backend: Backend;
  let events: HostEvent[];
  let clock: number;
  let ackControl: boolean;
  // 让假后端返回指定元素；每次观察同样推进时钟，与默认假后端一致。
  const observeReturning = (elements: () => Element[]) =>
    vi.mocked(backend.observe).mockImplementation(async requested => {
      clock += 50;
      return observationOf(requested, elements());
    });
  const call = <T = Record<string, unknown>>(token: string | undefined, method: string, params: unknown = {}) =>
    runtime.call(token, method, params) as Promise<T>;
  async function pair(
    name = 'Test Agent',
    allow = true,
    scope: { appIds?: string[]; allApps?: boolean; browser?: boolean } = { appIds: [target.appId, target.appId], browser: false },
  ) {
    const pending = call<{ token: string; clientId: string }>(undefined, 'pair', {
      name,
      ...scope,
    });
    const event = events.findLast(e => e.event === 'pair_request');
    if (event?.event !== 'pair_request') throw new Error('Pair request not emitted');
    await runtime.control({ command: allow ? 'pair_allow' : 'pair_deny', clientId: event.clientId, allApps: event.allApps === true });
    return pending;
  }
  async function session(token: string, exclusive = false) {
    return call<{ sessionId: string }>(token, 'session_open', { targetId: target.id, exclusive });
  }
  async function observation(token: string, sessionId: string) {
    return call<{ snapshotId: string; backendState?: unknown }>(token, 'observe', { sessionId });
  }
  async function actionInput(token: string, sessionId: string) {
    const { snapshotId } = await observation(token, sessionId);
    return { requestId: randomUUID(), sessionId, snapshotId, action: { type: 'click', point: { x: 399, y: 199 } }, timeoutMs: 1000 };
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'cu-runtime-test-'));
    // Each observation advances the injected clock so bounded waits reach their deadline.
    backend = fakeBackend(() => {
      clock += 50;
    });
    events = [];
    clock = 1_000;
    ackControl = true;
    runtime = new Runtime({
      dataDir: directory,
      backends: [backend],
      emit: event => {
        events.push(event);
        if (ackControl && event.event === 'control_begin') void runtime.control({ command: 'control_ready', pid: event.pid });
      },
      now: () => clock,
      platform: 'darwin',
      dispatchGraceMs: 250,
    });
    await runtime.start();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('notifies the host when pairing expires and ignores a late approval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = call(undefined, 'pair', { name: 'Expired', appIds: [target.appId], browser: false });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'permission_denied' });
    const request = events.findLast(e => e.event === 'pair_request');
    if (request?.event !== 'pair_request') throw new Error('Missing pair request');
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    await runtime.control({ command: 'pair_allow', clientId: request.clientId });
    expect(events.filter(e => e.event === 'decision_finished')).toEqual([
      { event: 'decision_finished', requestId: request.clientId, approved: false },
    ]);
    expect(runtime.clients.clients.size).toBe(0);
  });

  it('groups only verified local profiles and preserves recent use across host restarts', async () => {
    const credentialsDir = join(directory, 'credentials');
    await mkdir(credentialsDir);
    const restart = async () => {
      await runtime.close();
      runtime = new Runtime({
        dataDir: directory,
        credentialsDir,
        backends: [backend],
        platform: 'darwin',
        emit: event => events.push(event),
        now: () => clock,
      });
      await runtime.start();
    };
    await restart();
    const mine = await pair('Same Name');
    const other = await pair('Same Name');
    await writeFile(join(credentialsDir, 'mine.json'), JSON.stringify(mine));
    await writeFile(join(credentialsDir, 'alias.json'), JSON.stringify(mine));
    await writeFile(join(credentialsDir, 'mismatch.json'), JSON.stringify({ clientId: other.clientId, token: mine.token }));
    await writeFile(join(credentialsDir, 'broken.json'), '{');
    await call(mine.token, 'targets');
    await restart();
    const list = events.findLast(e => e.event === 'clients');
    expect(list?.clients).toEqual([
      expect.objectContaining({ id: mine.clientId, profiles: ['alias', 'mine'], lastUsedAt: clock }),
      expect.objectContaining({ id: other.clientId, profiles: [] }),
    ]);
    expect(JSON.stringify(list)).not.toContain(mine.token);
    expect(JSON.stringify(await call(mine.token, 'capabilities'))).not.toContain('"profiles"');
    expect(await readFile(join(directory, 'client-activity.json'), 'utf8')).not.toContain(mine.token);
    await runtime.control({ command: 'revoke', clientId: mine.clientId });
    await restart();
    expect(await readFile(join(directory, 'client-activity.json'), 'utf8')).not.toContain(mine.clientId);
  });

  it('tells the host each client grant for display, without credentials', async () => {
    const client = await pair();
    const listed = events.findLast(e => e.event === 'clients');
    expect(listed).toEqual({
      event: 'clients',
      clients: [{ id: client.clientId, name: 'Test Agent', appIds: [target.appId], allApps: false, browser: false, foreground: true }],
    });
    expect(JSON.stringify(listed)).not.toContain(client.token);
    await runtime.control({ command: 'revoke', clientId: client.clientId });
    expect(events.findLast(e => e.event === 'clients')).toEqual({ event: 'clients', clients: [] });
  });

  it('confirms pairing only after credentials have been persisted', async () => {
    const save = vi.spyOn(runtime.clients, 'add').mockRejectedValueOnce(new Error('disk failure'));
    await expect(pair()).rejects.toThrow('disk failure');
    expect(events.findLast(e => e.event === 'decision_finished')).toMatchObject({ approved: false });
    expect(runtime.clients.clients.size).toBe(0);
    save.mockRestore();
    const client = await pair();
    expect(events.findLast(e => e.event === 'decision_finished')).toEqual({
      event: 'decision_finished',
      requestId: client.clientId,
      approved: true,
    });
    expect(JSON.parse(await readFile(join(directory, 'clients.json'), 'utf8'))).toEqual([
      expect.objectContaining({ id: client.clientId, name: 'Test Agent' }),
    ]);
  });

  it('grants foreground once at pairing and keeps it across runtime restarts without further prompts', async () => {
    const client = await pair();
    const pairRequest = events.findLast(e => e.event === 'pair_request');
    expect(pairRequest).toMatchObject({ foreground: true });
    expect(JSON.parse(await readFile(join(directory, 'clients.json'), 'utf8'))[0].grant.foreground).toBe(true);
    const first = await call<{ sessionId: string; mode: string }>(client.token, 'session_open', {
      targetId: target.id,
      mode: 'foreground',
    });
    expect(first.mode).toBe('foreground');
    await call(client.token, 'act', await actionInput(client.token, first.sessionId));
    expect(backend.act).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'foreground', expect.anything(), expect.any(Function), {
      budgetMs: expect.any(Number),
    });
    await runtime.close();
    events = [];
    runtime = new Runtime({
      dataDir: directory,
      backends: [backend],
      emit: event => events.push(event),
      now: () => clock,
      platform: 'darwin',
    });
    await runtime.start();
    await expect(call(client.token, 'session_open', { targetId: target.id, mode: 'foreground' })).resolves.toMatchObject({
      mode: 'foreground',
    });
    expect(events.some(e => e.event === 'foreground_request' || e.event === 'pair_request')).toBe(false);
  });

  it('refuses foreground for revoked clients and for clients paired before foreground was included', async () => {
    const client = await pair();
    await runtime.control({ command: 'revoke', clientId: client.clientId });
    await expect(call(client.token, 'session_open', { targetId: target.id, mode: 'foreground' })).rejects.toMatchObject({
      code: 'unauthorized',
    });
    const legacy = await pair('Legacy');
    runtime.clients.clients.get(legacy.clientId)!.grant = { appIds: [target.appId], browser: false };
    await expect(call(legacy.token, 'session_open', { targetId: target.id, mode: 'foreground' })).rejects.toMatchObject({
      code: 'permission_denied',
      message: expect.stringContaining('Allow all apps'),
    });
    await expect(call(legacy.token, 'session_open', { targetId: target.id })).resolves.toMatchObject({ mode: 'background' });
    expect(events.some(e => e.event === 'foreground_request')).toBe(false);
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('marks a macOS desktop process controlled while any of its sessions remain open', async () => {
    const desktop = { ...target, id: 'marked', pid: 4242 };
    const page = { id: 'page', kind: 'browser' as const, appId: 'browser', title: 'Page' };
    backend.targets = vi.fn(async () => [desktop, page]);
    const client = await pair();
    runtime.clients.clients.get(client.clientId)!.grant.browser = true;
    const first = await call<{ sessionId: string }>(client.token, 'session_open', { targetId: desktop.id, exclusive: false });
    const second = await call<{ sessionId: string }>(client.token, 'session_open', { targetId: desktop.id, exclusive: false });
    await call(client.token, 'session_open', { targetId: page.id, exclusive: false });
    expect(events.filter(event => event.event === 'control_begin')).toEqual([{ event: 'control_begin', pid: 4242 }]);
    await call(client.token, 'session_close', { sessionId: first.sessionId });
    expect(events.some(event => event.event === 'control_end')).toBe(false);
    await call(client.token, 'session_close', { sessionId: second.sessionId });
    expect(events.filter(event => event.event === 'control_end')).toEqual([{ event: 'control_end', pid: 4242 }]);
  });

  it('clears the control mark when the desktop session expires and skips it on Windows', async () => {
    const desktop = { ...target, id: 'expire', pid: 99 };
    backend.targets = vi.fn(async () => [desktop]);
    const { token } = await pair();
    const { sessionId } = await call<{ sessionId: string }>(token, 'session_open', { targetId: desktop.id, exclusive: false });
    clock += 120_000 + 1;
    await expect(call(token, 'observe', { sessionId })).rejects.toMatchObject({ code: 'not_found' });
    expect(events.filter(event => event.event === 'control_end')).toEqual([{ event: 'control_end', pid: 99 }]);

    const windowsTarget = { ...desktop, appId: 'win32:c:\\windows\\system32\\notepad.exe' };
    backend.targets = vi.fn(async () => [windowsTarget]);
    const windowsEvents: HostEvent[] = [];
    const windows = new Runtime({
      dataDir: join(directory, 'windows'),
      backends: [backend],
      emit: event => windowsEvents.push(event),
      now: () => clock,
      platform: 'win32',
    });
    await windows.start();
    const windowsClient = await (async () => {
      const pending = windows.call(undefined, 'pair', {
        name: 'Win',
        appIds: ['C:\\Windows\\System32\\notepad.exe'],
        browser: false,
      }) as Promise<{ token: string }>;
      const request = windowsEvents.findLast(event => event.event === 'pair_request');
      if (request?.event !== 'pair_request') throw new Error('Missing pair request');
      await windows.control({ command: 'pair_allow', clientId: request.clientId });
      return pending;
    })();
    await windows.call(windowsClient.token, 'session_open', { targetId: windowsTarget.id, exclusive: false });
    expect(windowsEvents.some(event => event.event === 'control_begin')).toBe(false);
    await windows.close();
  });

  it('still opens a desktop session when the host does not acknowledge the control mark', async () => {
    const desktop = { ...target, id: 'unacked', pid: 77 };
    backend.targets = vi.fn(async () => [desktop]);
    const { token } = await pair();
    ackControl = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = call<{ sessionId: string }>(token, 'session_open', { targetId: desktop.id, exclusive: false });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toHaveProperty('sessionId');
    expect(events.filter(event => event.event === 'control_begin')).toEqual([{ event: 'control_begin', pid: 77 }]);
  });

  it('requires local pairing approval and deduplicates the explicit application scope', async () => {
    await expect(pair('Denied', false)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(runtime.clients.clients.size).toBe(0);
    const { token } = await pair();
    expect(runtime.authenticate(token).grant.appIds).toEqual([target.appId]);
    await expect(call('wrong', 'targets')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await call(token, 'targets')).toEqual([target]);
    await expect(call(token, 'session_open', { targetId: secretTarget.id })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('approves all desktop apps once and discovers future apps and windows after restart without prompting', async () => {
    const client = await pair('All apps', true, {});
    expect(events.findLast(event => event.event === 'pair_request')).toMatchObject({
      allApps: true,
      appIds: [],
      browser: false,
      foreground: true,
    });
    expect(runtime.authenticate(client.token).grant).toEqual({ allApps: true, appIds: [], browser: false, foreground: true });
    expect(await call(client.token, 'targets')).toEqual([target, secretTarget]);
    const first = await call<{ sessionId: string; mode: string }>(client.token, 'session_open', { targetId: secretTarget.id });
    expect(first.mode).toBe('background');
    await call(client.token, 'act', await actionInput(client.token, first.sessionId));
    expect(backend.act).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'background', expect.anything(), expect.any(Function), {
      budgetMs: expect.any(Number),
    });
    await runtime.close();

    const newWindow = { ...target, id: 'window-2' };
    const newApp = { ...target, id: 'new-app-window', appId: 'com.example.NewApp' };
    const page = { ...target, id: 'browser-page', kind: 'browser' as const, appId: 'browser' };
    backend.targets = vi.fn(async () => [target, secretTarget, newWindow, newApp, page]);
    events = [];
    runtime = new Runtime({ dataDir: directory, backends: [backend], emit: event => events.push(event), now: () => clock });
    await runtime.start();
    expect(events.findLast(event => event.event === 'clients')).toMatchObject({ clients: [{ allApps: true }] });
    expect(await call(client.token, 'targets')).toEqual([target, secretTarget, newWindow, newApp]);
    for (const next of [newWindow, newApp]) {
      const opened = await call<{ sessionId: string; mode: string }>(client.token, 'session_open', { targetId: next.id });
      expect(opened.mode).toBe('background');
      await call(client.token, 'session_close', { sessionId: opened.sessionId });
    }
    await expect(call(client.token, 'session_open', { targetId: page.id })).rejects.toMatchObject({ code: 'not_found' });
    expect(events.some(event => event.event === 'pair_request' || event.event === 'foreground_request')).toBe(false);
    await runtime.control({ command: 'revoke', clientId: client.clientId });
    await expect(call(client.token, 'targets')).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('keeps approval, pause, emergency stop and revocation effective for all-app clients', async () => {
    await expect(pair('Denied all apps', false, {})).rejects.toMatchObject({ code: 'permission_denied' });
    expect(runtime.clients.clients.size).toBe(0);
    const client = await pair('All apps', true, {});
    const { sessionId } = await session(client.token);
    const request = await actionInput(client.token, sessionId);
    await runtime.control({ command: 'pause' });
    await expect(call(client.token, 'act', request)).rejects.toMatchObject({ code: 'paused' });
    expect(backend.act).not.toHaveBeenCalled();
    await runtime.control({ command: 'resume' });
    await call(client.token, 'act', request);
    expect(backend.act).toHaveBeenCalledTimes(1);
    const afterStop = await actionInput(client.token, sessionId);
    await runtime.control({ command: 'stop' });
    await expect(call(client.token, 'act', afterStop)).rejects.toMatchObject({ code: 'unavailable' });
    expect(backend.cancel).toHaveBeenCalledTimes(1);
    expect(backend.act).toHaveBeenCalledTimes(1);
    await runtime.control({ command: 'revoke', clientId: client.clientId });
    await expect(call(client.token, 'observe', { sessionId })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await readFile(join(directory, 'clients.json'), 'utf8')).toBe('[]\n');
  });

  it('upgrades a scoped client locally without replacing credentials and keeps new windows visible after restart', async () => {
    const client = await pair('Existing desktop', true, { appIds: [target.appId], browser: true });
    const before = structuredClone(runtime.authenticate(client.token));
    expect(await call(client.token, 'targets')).toEqual([target]);
    events = [];
    const command = { command: 'grant_all_apps' as const, clientId: client.clientId, requestId: randomUUID() };
    await runtime.control(command);
    const upgraded = runtime.authenticate(client.token);
    expect(upgraded).toEqual({ ...before, grant: { allApps: true, appIds: [], browser: true, foreground: true } });
    expect(events.findLast(event => event.event === 'clients')).toMatchObject({ operation: { ...command, ok: true } });
    expect(JSON.stringify(events)).not.toContain(client.token);
    expect(JSON.stringify(events)).not.toContain(before.tokenHash);
    const persisted = JSON.parse(await readFile(join(directory, 'clients.json'), 'utf8'));
    expect(persisted).toEqual([upgraded]);
    const newWindow = { ...secretTarget, id: 'later-window' };
    backend.targets = vi.fn(async () => [target, secretTarget, newWindow]);
    for (const next of [secretTarget, newWindow]) {
      const opened = await call<{ sessionId: string }>(client.token, 'session_open', { targetId: next.id });
      await observation(client.token, opened.sessionId);
      await call(client.token, 'session_close', { sessionId: opened.sessionId });
    }
    await runtime.control(command);
    expect(events.some(event => event.event === 'pair_request' || event.event === 'foreground_request')).toBe(false);
    await runtime.close();
    runtime = new Runtime({ dataDir: directory, backends: [backend], emit: event => events.push(event), now: () => clock });
    await runtime.start();
    expect(await call(client.token, 'targets')).toEqual([target, secretTarget, newWindow]);
    expect(runtime.authenticate(client.token).tokenHash).toBe(before.tokenHash);
  });

  it('reports only the authenticated client scope in capabilities and doctor', async () => {
    const scoped = await pair();
    const all = await pair('All', true, {});
    for (const method of ['capabilities', 'doctor']) {
      const result = await call(scoped.token, method);
      expect(result.authorization).toEqual({ allApps: false, appIds: [target.appId], browser: false, foreground: true });
      expect(JSON.stringify(result)).not.toContain(scoped.token);
      expect(JSON.stringify(result)).not.toContain(runtime.authenticate(scoped.token).tokenHash);
      expect((await call(all.token, method)).authorization).toMatchObject({ allApps: true, appIds: [] });
      await expect(call(undefined, method)).rejects.toMatchObject({ code: 'unauthorized' });
    }
  });

  it('keeps a failed scope upgrade restricted and rejects browser-only, revoked and public upgrade requests', async () => {
    const client = await pair();
    const command = { command: 'grant_all_apps' as const, clientId: client.clientId, requestId: randomUUID() };
    for (const method of ['grant_all_apps', 'grant_allow', 'grant_deny', 'control'])
      await expect(call(client.token, method, command)).rejects.toMatchObject({ code: 'invalid_request' });
    const save = vi
      .spyOn(runtime.clients, 'grantAllApps')
      .mockRejectedValueOnce(new CuError('unavailable', 'Could not save client authorization.'));
    await runtime.control(command);
    expect(events.findLast(event => event.event === 'clients')).toMatchObject({
      operation: { ...command, ok: false, error: { code: 'unavailable' } },
    });
    expect(await call(client.token, 'targets')).toEqual([target]);
    save.mockRestore();
    const browser = await pair('Browser', true, { browser: true });
    await runtime.control({ ...command, clientId: browser.clientId });
    expect(events.findLast(event => event.event === 'clients')).toMatchObject({
      operation: { ok: false, error: { code: 'permission_denied' } },
    });
    expect(runtime.authenticate(browser.token).grant).toMatchObject({ allApps: false, appIds: [], browser: true });
    await runtime.control({ command: 'revoke', clientId: client.clientId });
    await runtime.control(command);
    expect(events.findLast(event => event.event === 'clients')).toMatchObject({ operation: { ok: false, error: { code: 'not_found' } } });
    expect(() => runtime.authenticate(client.token)).toThrow();
  });

  it('allows scope administration during pause without resuming and refuses upgrades after emergency stop', async () => {
    const client = await pair();
    await runtime.control({ command: 'pause' });
    await runtime.control({ command: 'grant_all_apps', clientId: client.clientId, requestId: randomUUID() });
    expect((await call(client.token, 'capabilities')).paused).toBe(true);
    await expect(call(client.token, 'targets')).rejects.toMatchObject({ code: 'paused' });
    expect(runtime.authenticate(client.token).grant.allApps).toBe(true);
    await runtime.control({ command: 'stop' });
    await runtime.control({ command: 'grant_all_apps', clientId: client.clientId, requestId: randomUUID() });
    expect(events.findLast(event => event.event === 'clients')).toMatchObject({ operation: { ok: false, error: { code: 'unavailable' } } });
    expect(await call(client.token, 'capabilities')).toMatchObject({ paused: true, stopped: true });
  });

  it('preserves explicit and browser-only pairing scopes and rejects ambiguous all-app requests', async () => {
    const browser = await pair('Browser only', true, { browser: true });
    expect(runtime.authenticate(browser.token).grant).toEqual({ appIds: [], allApps: false, browser: true, foreground: true });
    expect(await call(browser.token, 'targets')).toEqual([]);
    const both = await pair('Apps and browser', true, { allApps: true, browser: true });
    expect(runtime.authenticate(both.token).grant).toMatchObject({ allApps: true, browser: true });
    const approvals = events.filter(event => event.event === 'pair_request').length;
    for (const scope of [{ allApps: true, appIds: [target.appId] }, { allApps: false }, { allApps: 'true' }]) {
      await expect(call(undefined, 'pair', { name: 'Invalid scope', ...scope })).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(events.filter(event => event.event === 'pair_request')).toHaveLength(approvals);
  });

  it('refuses all-app approval from older hosts that cannot confirm the expanded scope', async () => {
    const pending = call(undefined, 'pair', { name: 'All apps with old host' });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'permission_denied' });
    const request = events.findLast(event => event.event === 'pair_request');
    if (request?.event !== 'pair_request') throw new Error('Missing pair request');
    await runtime.control({ command: 'pair_allow', clientId: request.clientId });
    await rejected;
    expect(runtime.clients.clients.size).toBe(0);
    expect(events.findLast(event => event.event === 'decision_finished')).toMatchObject({ approved: false });
  });

  it('isolates sessions, snapshots, and action records between clients', async () => {
    const a = await pair('A'),
      b = await pair('B');
    const first = await session(a.token),
      second = await session(b.token);
    await expect(observation(b.token, first.sessionId)).rejects.toMatchObject({ code: 'not_found' });
    const request = await actionInput(a.token, first.sessionId);
    await expect(call(b.token, 'act', { ...request, sessionId: second.sessionId })).rejects.toMatchObject({ code: 'stale_snapshot' });
    await call(a.token, 'act', request);
    await expect(call(b.token, 'action_status', { requestId: request.requestId })).rejects.toMatchObject({ code: 'not_found' });
    await expect(call(b.token, 'act', request)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('does not silently elevate a background session to foreground', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    await call(token, 'act', await actionInput(token, sessionId));
    expect(backend.act).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'background', expect.anything(), expect.any(Function), {
      budgetMs: expect.any(Number),
    });
  });

  it('consumes snapshots after one action, replaces observations, and hides backend state', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const first = await observation(token, sessionId);
    expect(first).not.toHaveProperty('backendState');
    const request = await actionInput(token, sessionId);
    await expect(call(token, 'act', { ...request, snapshotId: first.snapshotId })).rejects.toMatchObject({ code: 'stale_snapshot' });
    await call(token, 'act', request);
    await expect(call(token, 'act', { ...request, requestId: randomUUID() })).rejects.toMatchObject({ code: 'stale_snapshot' });
    expect(backend.act).toHaveBeenCalledTimes(1);
  });

  it('rejects expired, changed, and out-of-bounds targets before executing', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId);
    await expect(call(token, 'act', { ...request, action: { type: 'click', point: { x: 400, y: 0 } } })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(call(token, 'act', { ...request, action: { type: 'click', point: { x: -1, y: 0 } } })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(call(token, 'act', { ...request, action: { type: 'click', elementId: 'foreign' } })).rejects.toMatchObject({
      code: 'stale_snapshot',
    });
    clock += 30_001;
    await expect(call(token, 'act', request)).rejects.toMatchObject({ code: 'stale_snapshot' });
    vi.mocked(backend.validate).mockResolvedValueOnce(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({
      state: 'failed',
      error: { code: 'stale_snapshot' },
    });
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('deduplicates identical requests and rejects ID reuse with changed arguments', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId);
    const result = await call(token, 'act', request);
    expect(await call(token, 'act', request)).toEqual(result);
    await expect(call(token, 'act', { ...request, action: { type: 'key', keys: ['ENTER'] } })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(backend.act).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('fingerprint');
    expect(result).not.toHaveProperty('clientId');
  });

  it('serializes complete actions from different sessions', async () => {
    const { token } = await pair(),
      first = await session(token),
      second = await session(token);
    const gate = deferred();
    vi.mocked(backend.act).mockImplementationOnce(async () => gate.promise);
    const a = call(token, 'act', await actionInput(token, first.sessionId));
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    const secondRequest = await actionInput(token, second.sessionId);
    const b = call(token, 'act', secondRequest);
    await vi.waitFor(() => expect(runtime.actions.records.get(secondRequest.requestId)?.state).toBe('queued'));
    expect(backend.act).toHaveBeenCalledTimes(1);
    gate.resolve();
    expect((await Promise.all([a, b])).map(r => r.state)).toEqual(['executed', 'executed']);
    expect(backend.act).toHaveBeenCalledTimes(2);
  });

  it('prevents another session from acting under an exclusive lease and expires idle leases', async () => {
    const { token } = await pair();
    const other = await session(token);
    const request = await actionInput(token, other.sessionId);
    await session(token, true);
    await expect(call(token, 'act', request)).rejects.toMatchObject({ code: 'busy' });
    await expect(session(token)).rejects.toMatchObject({ code: 'busy' });
    clock += 120_001;
    await expect(session(token)).resolves.toHaveProperty('sessionId');
  });

  it('pause rejects new actions and resume restores admission', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId);
    await runtime.control({ command: 'pause' });
    await expect(call(token, 'act', request)).rejects.toMatchObject({ code: 'paused' });
    await runtime.control({ command: 'resume' });
    expect(await call(token, 'act', request)).toMatchObject({ state: 'executed' });
  });

  it('cancels queued work without interrupting the active action or halting the runtime', async () => {
    const { token } = await pair(),
      first = await session(token),
      second = await session(token);
    const gate = deferred();
    vi.mocked(backend.act).mockImplementationOnce(async () => gate.promise);
    const active = call(token, 'act', await actionInput(token, first.sessionId));
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    const queuedRequest = await actionInput(token, second.sessionId);
    const queued = call(token, 'act', queuedRequest);
    await vi.waitFor(() => expect(runtime.actions.records.get(queuedRequest.requestId)?.state).toBe('queued'));
    const cancelled = call(token, 'cancel', { requestId: queuedRequest.requestId });
    gate.resolve();
    expect(await active).toMatchObject({ state: 'executed' });
    expect(await queued).toMatchObject({ state: 'cancelled' });
    expect(await cancelled).toMatchObject({ state: 'cancelled' });
    expect(events.some(e => e.event === 'fatal')).toBe(false);
    expect(backend.act).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'timeout'] as const)('halts after active %s and never retries an uncertain action', async interruption => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockImplementationOnce(() => new Promise(() => {}));
    const request = { ...(await actionInput(token, sessionId)), timeoutMs: interruption === 'timeout' ? 100 : 1000 };
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    if (interruption === 'cancel') await call(token, 'cancel', { requestId: request.requestId });
    expect(await pending).toMatchObject({ state: 'unknown', error: { code: 'unknown_outcome' } });
    expect(events.filter(e => e.event === 'fatal')).toHaveLength(1);
    await runtime.control({ command: 'resume' });
    await expect(session(token)).rejects.toMatchObject({ code: 'unavailable' });
    expect(await call(token, 'act', request)).toMatchObject({ state: 'unknown' });
    expect(backend.act).toHaveBeenCalledTimes(1);
  });

  it('halts on an unexpected backend exception because execution may already have occurred', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockRejectedValueOnce(new Error('private typed text'));
    const result = await call(token, 'act', await actionInput(token, sessionId));
    expect(result).toMatchObject({ state: 'unknown', error: { code: 'internal' } });
    expect(JSON.stringify(result)).not.toContain('private typed text');
    expect(events.some(e => e.event === 'fatal')).toBe(true);
    await expect(session(token)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('reserves request IDs before persistence so concurrent duplicate submissions execute once', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId),
      gate = deferred();
    vi.spyOn(runtime.actions, 'save').mockImplementationOnce(() => gate.promise);
    const first = call(token, 'act', request);
    let duplicateSettled = false;
    const duplicate = call(token, 'act', request).then(result => {
      duplicateSettled = true;
      return result;
    });
    await expect(call(token, 'act', { ...request, action: { type: 'key', keys: ['ENTER'] } })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(duplicateSettled).toBe(false);
    gate.resolve();
    expect(await duplicate).toMatchObject({ state: 'queued' });
    expect(await first).toMatchObject({ state: 'executed' });
    expect(backend.act).toHaveBeenCalledTimes(1);
  });

  describe('new desktop window candidates after an action', () => {
    const parent = { ...target, pid: 42, windowId: 1 };
    const panel = { ...parent, id: 'desktop:42:2', windowId: 2, title: 'Private panel title' };
    beforeEach(() => {
      vi.mocked(backend.targets).mockResolvedValue([parent]);
      vi.mocked(backend.act).mockResolvedValue({ effect: 'unconfirmed', newWindowIds: [panel.id] });
    });

    it('returns only matching live windows in the same app and process, without storing the hint', async () => {
      const { token } = await pair();
      const { sessionId } = await session(token);
      const request = await actionInput(token, sessionId);
      const siblingProcess = { ...panel, pid: 43, id: 'desktop:43:2' };
      const otherApp = { ...panel, appId: secretTarget.appId, id: 'other-app' };
      const page = { ...panel, kind: 'browser' as const, id: 'browser-page' };
      const listed = [parent, otherApp, page, panel, siblingProcess];
      vi.mocked(backend.targets).mockResolvedValueOnce(listed);
      vi.mocked(backend.act).mockResolvedValueOnce({
        effect: 'unconfirmed',
        newWindowIds: [...listed.map(window => window.id), panel.id, 'vanished'],
      });

      const result = await call(token, 'act', request);
      expect(result).toMatchObject({ state: 'executed', effect: 'unconfirmed' });
      expect(result.newWindowCandidates).toEqual([{ targetId: panel.id }]);
      expect(backend.targets).toHaveBeenLastCalledWith({ appIds: [parent.appId], browser: false });
      expect(await call(token, 'action_status', { requestId: request.requestId })).not.toHaveProperty('newWindowCandidates');
      expect(await call(token, 'act', request)).not.toHaveProperty('newWindowCandidates');
      expect(backend.act).toHaveBeenCalledTimes(1);
      expect(await readFile(join(directory, 'actions.json'), 'utf8')).not.toContain(panel.id);
    });

    it('discovers a panel after observing the original window even when the driver reported no events', async () => {
      const { token } = await pair();
      const { sessionId } = await session(token);
      const request = await actionInput(token, sessionId);
      const existing = { ...panel, id: 'already-open' };
      const hidden: Target = { ...panel, id: 'hidden', offScreen: 'not-visible' };
      const otherProcess = { ...panel, id: 'other-process', pid: 55 };
      const notGranted = { ...panel, id: 'other-app', appId: secretTarget.appId };
      let panelAppeared = false;
      vi.mocked(backend.act).mockResolvedValueOnce({ effect: 'unconfirmed', previousWindowIds: [parent.id, existing.id] });
      vi.mocked(backend.observe).mockImplementationOnce(async source => {
        panelAppeared = true;
        return observationOf(source, []);
      });
      vi.mocked(backend.targets).mockImplementationOnce(async () =>
        panelAppeared ? [parent, panel, otherProcess, notGranted, existing, hidden] : [parent, existing],
      );
      const result = await call(token, 'act', { ...request, observe: { elementsOnly: true } });
      expect(vi.mocked(backend.act).mock.calls[0]?.[5]).toMatchObject({ detectWindowChanges: true });
      expect(result).toMatchObject({ state: 'executed', effect: 'unconfirmed', observation: { target: { id: parent.id } } });
      expect(result.newWindowCandidates).toEqual([{ targetId: panel.id }]);
      expect(JSON.stringify(result)).not.toContain(existing.id);
      expect(await call(token, 'action_status', { requestId: request.requestId })).not.toHaveProperty('newWindowCandidates');
      expect(await readFile(join(directory, 'actions.json'), 'utf8')).not.toContain(existing.id);
    });

    it('requires a complete baseline from the source window and an attached observation to infer candidates', async () => {
      const { token } = await pair();
      const { sessionId } = await session(token);
      vi.mocked(backend.targets).mockResolvedValue([parent, panel]);
      vi.mocked(backend.act).mockResolvedValueOnce({ effect: 'confirmed', previousWindowIds: [parent.id] });
      expect(await call(token, 'act', await actionInput(token, sessionId))).not.toHaveProperty('newWindowCandidates');
      expect(vi.mocked(backend.act).mock.calls[0]?.[5]).not.toHaveProperty('detectWindowChanges');
      vi.mocked(backend.act).mockResolvedValueOnce({ effect: 'confirmed', previousWindowIds: ['unrelated-target'] });
      const result = await call(token, 'act', { ...(await actionInput(token, sessionId)), observe: { elementsOnly: true } });
      expect(result).not.toHaveProperty('newWindowCandidates');
    });

    it.each(['pause', 'stop', 'revoke', 'session_close'] as const)('discards hints when %s occurs during lookup', async command => {
      const { token, clientId } = await pair();
      const { sessionId } = await session(token);
      const entered = deferred();
      const release = deferred();
      vi.mocked(backend.targets).mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return [panel];
      });
      const pending = call(token, 'act', { ...(await actionInput(token, sessionId)), observe: { elementsOnly: true } });
      await entered.promise;
      if (command === 'session_close') await call(token, command, { sessionId });
      else if (command === 'revoke') await runtime.control({ command, clientId });
      else await runtime.control({ command });
      release.resolve();
      const result = await pending;
      expect(result.state).toBe('executed');
      expect(result).not.toHaveProperty('newWindowCandidates');
      expect(result).not.toHaveProperty('observation');
      expect(result.observationError).toMatchObject({ code: 'cancelled' });
    });

    it.each(['unavailable', 'timeout'])('preserves the completed action when candidate lookup reports %s', async failure => {
      const { token } = await pair();
      const { sessionId } = await session(token);
      const request = await actionInput(token, sessionId);
      const gate = deferred();
      vi.mocked(backend.targets).mockImplementationOnce(async () => {
        if (failure === 'unavailable') throw new Error('Private diagnostic');
        await gate.promise;
        return [panel];
      });
      try {
        const result = await call(token, 'act', request);
        expect(result).toEqual(await call(token, 'action_status', { requestId: request.requestId }));
        expect(result).toMatchObject({ state: 'executed', effect: 'unconfirmed' });
        expect(result).not.toHaveProperty('error');
        expect(result).not.toHaveProperty('newWindowCandidates');
      } finally {
        gate.resolve();
      }
    });
  });

  it('accepts cancellation while a queued action is still being persisted', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId),
      gate = deferred();
    vi.spyOn(runtime.actions, 'save').mockImplementationOnce(() => gate.promise);
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(runtime.actions.save).toHaveBeenCalledTimes(1));
    const cancelled = call(token, 'cancel', { requestId: request.requestId });
    gate.resolve();
    await cancelled;
    expect(await pending).toMatchObject({ state: 'cancelled' });
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('does not execute when cancelled during asynchronous target validation', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId),
      gate = deferred();
    vi.mocked(backend.validate).mockImplementationOnce(async () => {
      await gate.promise;
      return true;
    });
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(backend.validate).toHaveBeenCalledTimes(1));
    const cancelled = call(token, 'cancel', { requestId: request.requestId });
    gate.resolve();
    await cancelled;
    expect(await pending).toMatchObject({ state: 'cancelled' });
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('does not open a session after its client is revoked during target enumeration', async () => {
    const { token, clientId } = await pair(),
      gate = deferred();
    vi.mocked(backend.targets).mockImplementationOnce(async () => {
      await gate.promise;
      return [target];
    });
    const pending = session(token);
    const rejected = expect(pending).rejects.toMatchObject({ code: expect.stringMatching(/unauthorized|not_found/) });
    await runtime.control({ command: 'revoke', clientId });
    gate.resolve();
    await rejected;
  });

  it('withholds an in-flight observation when its client is revoked', async () => {
    const { token, clientId } = await pair(),
      { sessionId } = await session(token);
    const original = await backend.observe(target),
      gate = deferred();
    vi.mocked(backend.observe).mockImplementationOnce(async () => {
      await gate.promise;
      return original;
    });
    const pending = observation(token, sessionId);
    const rejection = expect(pending).rejects.toMatchObject({ code: expect.stringMatching(/unauthorized|not_found/) });
    await runtime.control({ command: 'revoke', clientId });
    gate.resolve();
    await rejection;
  });

  it('fails closed if the action journal cannot be persisted', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.spyOn(runtime.actions, 'save').mockRejectedValueOnce(new Error('disk unavailable'));
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({
      state: 'failed',
      error: { code: 'unavailable' },
    });
    expect(backend.act).not.toHaveBeenCalled();
    expect(events.find(e => e.event === 'fatal')).toMatchObject({ message: expect.stringContaining('Action journal') });
    await expect(session(token)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('enforces wait timeout when the backend observation never settles', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.observe).mockImplementationOnce(() => new Promise(() => {}));
    await expect(call(token, 'wait', { sessionId, timeoutMs: 100, condition: { type: 'title', includes: 'never' } })).rejects.toMatchObject(
      { code: 'timeout' },
    );
    expect(events.some(event => event.event === 'fatal')).toBe(false);
  });

  it('returns the observation that satisfied a wait without starting an unbounded second read', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const matching = await backend.observe(target);
    vi.mocked(backend.observe)
      .mockClear()
      .mockResolvedValueOnce(matching)
      .mockImplementationOnce(() => new Promise(() => {}));
    expect(await call(token, 'wait', { sessionId, timeoutMs: 100, condition: { type: 'title', includes: 'Test document' } })).toMatchObject(
      { state: 'verified', observation: { target, screenshot: matching.screenshot } },
    );
    expect(backend.observe).toHaveBeenCalledTimes(1);
  });

  it('enforces validation timeout before input starts and keeps the runtime usable', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.validate).mockImplementationOnce(() => new Promise(() => {}));
    expect(await call(token, 'act', { ...(await actionInput(token, sessionId)), timeoutMs: 100 })).toMatchObject({
      state: 'failed',
      error: { code: 'timeout' },
    });
    expect(backend.act).not.toHaveBeenCalled();
    expect(events.some(event => event.event === 'fatal')).toBe(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
  });

  it('cancels a validation that never settles without waiting for its timeout', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = { ...(await actionInput(token, sessionId)), timeoutMs: 30_000 };
    vi.mocked(backend.validate).mockImplementationOnce(() => new Promise(() => {}));
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(backend.validate).toHaveBeenCalledTimes(1));
    expect(await call(token, 'cancel', { requestId: request.requestId })).toMatchObject({ state: 'cancelled' });
    expect(await pending).toMatchObject({ state: 'cancelled' });
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('persists queued requests before reporting their status behind an active gesture', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token),
      gate = deferred();
    vi.mocked(backend.act).mockImplementationOnce(() => gate.promise);
    const active = call(token, 'act', await actionInput(token, sessionId));
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    const request = await actionInput(token, sessionId);
    const queued = call(token, 'act', request);
    try {
      expect(await call(token, 'action_status', { requestId: request.requestId })).toMatchObject({ state: 'queued' });
      const journal = JSON.parse(await readFile(join(directory, 'actions.json'), 'utf8')) as Array<{ requestId: string; state: string }>;
      expect(journal.find(record => record.requestId === request.requestId)).toMatchObject({ state: 'queued' });
    } finally {
      gate.resolve();
      await Promise.all([active, queued]);
    }
  });

  it('does not infer absence from an incomplete element tree', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const partial = { ...(await backend.observe(target)), elementsComplete: false };
    vi.mocked(backend.observe).mockResolvedValue(partial);
    const condition = { type: 'element', label: 'Missing', present: false };
    await expect(call(token, 'wait', { sessionId, timeoutMs: 100, condition })).rejects.toMatchObject({ code: 'unavailable' });
    expect(await call(token, 'act', { ...(await actionInput(token, sessionId)), verify: condition })).toMatchObject({
      state: 'executed',
      error: { code: 'unavailable' },
    });
    expect(
      await call(token, 'wait', { sessionId, timeoutMs: 100, condition: { type: 'element', label: 'Save', present: true } }),
    ).toMatchObject({ state: 'verified' });
    vi.mocked(backend.observe).mockResolvedValue({ ...partial, elementsComplete: true });
    expect(await call(token, 'wait', { sessionId, timeoutMs: 100, condition })).toMatchObject({ state: 'verified' });
  });

  it('cancels queued actions that wait past the admission limit without dispatching them', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const gate = deferred();
    vi.mocked(backend.act).mockImplementationOnce(async () => {
      await gate.promise;
      return undefined;
    });
    const first = call(token, 'act', await actionInput(token, sessionId));
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    const second = call(token, 'act', await actionInput(token, sessionId));
    clock += 15_001;
    gate.resolve();
    expect(await first).toMatchObject({ state: 'executed' });
    expect(await second).toMatchObject({ state: 'cancelled', error: { code: 'cancelled' } });
    expect(backend.act).toHaveBeenCalledTimes(1);
    expect(events.some(event => event.event === 'fatal')).toBe(false);
  });

  it('gives verification only the time left in the action budget', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = { ...(await actionInput(token, sessionId)), verify: { type: 'title', includes: 'never' } };
    vi.mocked(backend.act).mockImplementationOnce(async () => {
      clock += 950;
      return { effect: 'unconfirmed' };
    });
    const observe = vi.mocked(backend.observe);
    observe.mockClear();
    expect(await call(token, 'act', request)).toMatchObject({ state: 'executed', effect: 'unconfirmed', error: { code: 'timeout' } });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('reaps expired sessions in the background instead of only on access', async () => {
    await runtime.close();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runtime = new Runtime({
      dataDir: directory,
      backends: [backend],
      emit: event => events.push(event),
      now: () => clock,
      platform: 'darwin',
    });
    await runtime.start();
    const { token } = await pair(),
      { sessionId } = await session(token, true);
    clock += 120_001;
    await expect(observation(token, sessionId)).rejects.toMatchObject({ message: expect.stringContaining('expired') });
    const next = await session(token, true);
    clock += 120_001;
    vi.advanceTimersByTime(30_000);
    await expect(observation(token, next.sessionId)).rejects.toMatchObject({ code: 'not_found', message: 'Session not found.' });
  });

  it('bounds waits by the injected clock rather than wall time', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const observe = vi.mocked(backend.observe);
    const original = observe.getMockImplementation()!;
    observe.mockClear().mockImplementation(async requested => {
      clock += 5_000;
      return original(requested);
    });
    const started = Date.now();
    await expect(
      call(token, 'wait', { sessionId, timeoutMs: 30_000, condition: { type: 'title', includes: 'never' } }),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(observe).toHaveBeenCalledTimes(6);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports an unconfirmed dispatch as executed without halting or repeating it', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockResolvedValueOnce({ effect: 'unconfirmed' });
    const request = await actionInput(token, sessionId);
    expect(await call(token, 'act', request)).toMatchObject({ state: 'executed', effect: 'unconfirmed' });
    expect(await call(token, 'act', request)).toMatchObject({ state: 'executed', effect: 'unconfirmed' });
    expect(backend.act).toHaveBeenCalledTimes(1);
    expect(await call(token, 'act', request)).not.toHaveProperty('error');
    expect(events.some(event => event.event === 'fatal')).toBe(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
  });

  it('opens a new foreground session after closing one with a completed unconfirmed action', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockResolvedValueOnce({ effect: 'unconfirmed' });
    const request = await actionInput(token, sessionId);
    expect(await call(token, 'act', request)).toMatchObject({ state: 'executed', effect: 'unconfirmed' });
    expect(await call(token, 'session_close', { sessionId })).toEqual({ closed: true });

    const next = await call<{ sessionId: string }>(token, 'session_open', { targetId: target.id, mode: 'foreground', exclusive: true });
    expect(await observation(token, next.sessionId)).toHaveProperty('snapshotId');
    expect(await call(token, 'action_status', { requestId: request.requestId })).toMatchObject({
      state: 'executed',
      effect: 'unconfirmed',
    });
    expect(backend.act).toHaveBeenCalledTimes(1);
    expect(events.some(event => event.event === 'fatal')).toBe(false);
  });

  it('verifies unconfirmed dispatch only through an explicit successful observation', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockResolvedValue({ effect: 'unconfirmed' });
    expect(
      await call(token, 'act', { ...(await actionInput(token, sessionId)), verify: { type: 'element', label: 'Save', present: true } }),
    ).toMatchObject({ state: 'verified' });
    expect(
      await call(token, 'act', { ...(await actionInput(token, sessionId)), timeoutMs: 100, verify: { type: 'title', includes: 'never' } }),
    ).toMatchObject({ state: 'executed', effect: 'unconfirmed', error: { code: 'timeout' } });
    expect(events.some(event => event.event === 'fatal')).toBe(false);
  });

  it.each(['unknown_outcome', 'timeout'] as const)(
    'halts when an active backend throws %s instead of returning a completed dispatch',
    async code => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      vi.mocked(backend.act).mockRejectedValueOnce(new CuError(code, 'Driver did not establish completion'));
      const request = await actionInput(token, sessionId);
      expect(await call(token, 'act', request)).toMatchObject({ state: 'unknown', error: { code } });
      expect(events.find(event => event.event === 'fatal')).toMatchObject({ message: expect.stringContaining(request.requestId) });
      expect(events.find(event => event.event === 'fatal')).toMatchObject({ message: expect.stringContaining(code) });
      await expect(session(token)).rejects.toMatchObject({ code: 'unavailable' });
    },
  );

  it('recovers from an uncertain dispatch without replaying it or accepting pre-recovery sessions and snapshots', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId);
    vi.mocked(backend.act).mockRejectedValueOnce(new CuError('unknown_outcome', 'Driver disconnected after dispatch.'));
    const uncertain = await call(token, 'act', request);
    expect(uncertain).toMatchObject({ state: 'unknown', error: { code: 'unknown_outcome' } });
    expect(backend.act).toHaveBeenCalledTimes(1);
    await expect(session(token)).rejects.toMatchObject({ code: 'unavailable' });

    // A native recovery must retire the old process before creating the next runtime.
    // This new backend represents the new driver process, not a reconnect to the old input queue.
    await runtime.close();
    const recoveredBackend = fakeBackend();
    events = [];
    runtime = new Runtime({ dataDir: directory, backends: [recoveredBackend], emit: event => events.push(event), now: () => clock });
    await runtime.start();
    expect(recoveredBackend.act).not.toHaveBeenCalled();
    expect(await call(token, 'action_status', { requestId: request.requestId })).toEqual(uncertain);
    expect(await call(token, 'act', request)).toEqual(uncertain);
    await expect(observation(token, sessionId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(call(token, 'act', { ...request, requestId: randomUUID() })).rejects.toMatchObject({ code: 'not_found' });

    const fresh = await session(token);
    expect(fresh.sessionId).not.toBe(sessionId);
    await expect(call(token, 'act', { ...request, sessionId: fresh.sessionId })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(call(token, 'act', { ...request, requestId: randomUUID(), sessionId: fresh.sessionId })).rejects.toMatchObject({
      code: 'stale_snapshot',
    });
    expect(recoveredBackend.act).not.toHaveBeenCalled();
    const nextRequest = await actionInput(token, fresh.sessionId);
    expect(nextRequest.snapshotId).not.toBe(request.snapshotId);
    expect(await call(token, 'act', nextRequest)).toMatchObject({ state: 'executed' });
    expect(recoveredBackend.act).toHaveBeenCalledTimes(1);
    expect(await call(token, 'action_status', { requestId: request.requestId })).toEqual(uncertain);
    expect(events.some(event => event.event === 'pair_request')).toBe(false);
  });

  it('keeps a revoked credential unauthorized after recovering from a dispatched action failure', async () => {
    const { token, clientId } = await pair(),
      { sessionId } = await session(token);
    const request = await actionInput(token, sessionId);
    vi.mocked(backend.act).mockRejectedValueOnce(new CuError('unknown_outcome', 'Driver disconnected after dispatch.'));
    expect(await call(token, 'act', request)).toMatchObject({ state: 'unknown' });
    await runtime.control({ command: 'revoke', clientId });
    await runtime.close();

    const recoveredBackend = fakeBackend();
    runtime = new Runtime({ dataDir: directory, backends: [recoveredBackend], emit: event => events.push(event), now: () => clock });
    await runtime.start();
    for (const [method, params] of [
      ['doctor', {}],
      ['session_open', { targetId: target.id }],
      ['action_status', { requestId: request.requestId }],
      ['act', request],
    ] as const)
      await expect(call(token, method, params)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(recoveredBackend.act).not.toHaveBeenCalled();
    expect(recoveredBackend.targets).not.toHaveBeenCalled();
    expect(recoveredBackend.doctor).not.toHaveBeenCalled();
    expect(runtime.clients.clients.has(clientId)).toBe(false);
  });

  it('revokes credentials and session ownership immediately', async () => {
    const { token, clientId } = await pair(),
      { sessionId } = await session(token);
    await runtime.control({ command: 'revoke', clientId });
    await expect(observation(token, sessionId)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(runtime.clients.clients.has(clientId)).toBe(false);
  });

  it('only reports verified when an explicit observable condition succeeds', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
    expect(
      await call(token, 'act', { ...(await actionInput(token, sessionId)), verify: { type: 'element', label: 'Save', present: true } }),
    ).toMatchObject({ state: 'verified' });
    expect(
      await call(token, 'act', {
        ...(await actionInput(token, sessionId)),
        timeoutMs: 100,
        verify: { type: 'title', includes: 'Not present' },
      }),
    ).toMatchObject({ state: 'executed', error: { code: 'timeout' } });
  });

  it('fails an action that times out before dispatching input without halting the runtime', async () => {
    Object.assign(backend, { reportsDispatch: true });
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockImplementationOnce(() => new Promise(() => {}));
    expect(await call(token, 'act', { ...(await actionInput(token, sessionId)), timeoutMs: 100 })).toMatchObject({
      state: 'failed',
      error: { code: 'timeout' },
    });
    expect(events.some(event => event.event === 'fatal')).toBe(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
  });

  it('cancels an action before it dispatches input without halting the runtime', async () => {
    Object.assign(backend, { reportsDispatch: true });
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockImplementationOnce(() => new Promise(() => {}));
    const request = await actionInput(token, sessionId);
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    expect(await call(token, 'cancel', { requestId: request.requestId })).toMatchObject({ state: 'cancelled' });
    expect(await pending).toMatchObject({ state: 'cancelled', error: { code: 'cancelled' } });
    expect(events.some(event => event.event === 'fatal')).toBe(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
  });

  it('still halts when an action is interrupted after it reported dispatch', async () => {
    Object.assign(backend, { reportsDispatch: true });
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockImplementationOnce((_observation, _action, _mode, _signal, onDispatch) => {
      onDispatch?.();
      return new Promise(() => {});
    });
    expect(await call(token, 'act', { ...(await actionInput(token, sessionId)), timeoutMs: 100 })).toMatchObject({
      state: 'unknown',
      error: { code: 'unknown_outcome' },
    });
    expect(events.filter(event => event.event === 'fatal')).toHaveLength(1);
    await expect(session(token)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('lets an input that was already dispatched finish after timeoutMs instead of halting', async () => {
    Object.assign(backend, { reportsDispatch: true });
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockImplementationOnce(async (_observation, _action, _mode, _signal, onDispatch) => {
      onDispatch?.();
      await new Promise(resolve => setTimeout(resolve, 200));
      return { effect: 'unconfirmed' };
    });
    expect(await call(token, 'act', { ...(await actionInput(token, sessionId)), timeoutMs: 100 })).toMatchObject({
      state: 'executed',
      effect: 'unconfirmed',
    });
    expect(events.some(event => event.event === 'fatal')).toBe(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
  });

  it('records uncertain results from a contained backend as unknown without halting later work', async () => {
    Object.assign(backend, { reportsDispatch: true, interruptionContained: true });
    const { token } = await pair(),
      { sessionId } = await session(token);
    vi.mocked(backend.act).mockImplementationOnce(async (_observation, _action, _mode, _signal, onDispatch) => {
      onDispatch?.();
      throw new CuError('unknown_outcome', 'Browser action did not finish normally.');
    });
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({
      state: 'unknown',
      error: { code: 'unknown_outcome' },
    });
    vi.mocked(backend.act).mockImplementationOnce((_observation, _action, _mode, _signal, onDispatch) => {
      onDispatch?.();
      return new Promise(() => {});
    });
    const request = await actionInput(token, sessionId);
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(2));
    await call(token, 'cancel', { requestId: request.requestId });
    expect(await pending).toMatchObject({ state: 'unknown', error: { code: 'unknown_outcome' } });
    expect(events.some(event => event.event === 'fatal')).toBe(false);
    expect(await call(token, 'act', await actionInput(token, sessionId))).toMatchObject({ state: 'executed' });
  });

  it('rechecks the exclusive lease after waiting for the host control mark', async () => {
    const desktop = { ...target, id: 'raced', pid: 4343 };
    backend.targets = vi.fn(async () => [desktop]);
    const { token } = await pair();
    ackControl = false;
    const first = call(token, 'session_open', { targetId: desktop.id, exclusive: true });
    const rejected = expect(first).rejects.toMatchObject({ code: 'busy' });
    await vi.waitFor(() => expect(events.some(event => event.event === 'control_begin')).toBe(true));
    const second = await call(token, 'session_open', { targetId: desktop.id, exclusive: true });
    expect(second).toHaveProperty('sessionId');
    await runtime.control({ command: 'control_ready', pid: desktop.pid });
    await rejected;
    expect(events.some(event => event.event === 'control_end')).toBe(false);
  });

  it('does not register a session for a client revoked while the host control mark is pending', async () => {
    const desktop = { ...target, id: 'revoked-mark', pid: 4444 };
    backend.targets = vi.fn(async () => [desktop]);
    const { token, clientId } = await pair();
    ackControl = false;
    const pending = call(token, 'session_open', { targetId: desktop.id, exclusive: false });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'unauthorized' });
    await vi.waitFor(() => expect(events.some(event => event.event === 'control_begin')).toBe(true));
    await runtime.control({ command: 'revoke', clientId });
    await runtime.control({ command: 'control_ready', pid: desktop.pid });
    await rejected;
    expect(events.filter(event => event.event === 'control_end')).toEqual([{ event: 'control_end', pid: desktop.pid }]);
  });

  it('reports a verification cancelled while waiting as cancelled rather than an internal error', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const request = { ...(await actionInput(token, sessionId)), timeoutMs: 30_000, verify: { type: 'title', includes: 'never' } };
    const observe = vi.mocked(backend.observe);
    observe.mockClear();
    const pending = call(token, 'act', request);
    await vi.waitFor(() => expect(observe.mock.calls.length).toBeGreaterThan(1));
    const cancelled = await call(token, 'cancel', { requestId: request.requestId });
    expect(cancelled).toMatchObject({ state: 'executed', error: { code: 'cancelled' } });
    expect(await pending).toMatchObject({ state: 'executed', error: { code: 'cancelled' } });
    expect(events.some(event => event.event === 'fatal')).toBe(false);
  });

  it('asks the backend to release cached observations once no session uses the target', async () => {
    const release = vi.fn(async (_target: Target) => {});
    Object.assign(backend, { release });
    const { token } = await pair(),
      first = await session(token),
      second = await session(token);
    await observation(token, first.sessionId);
    await call(token, 'session_close', { sessionId: first.sessionId });
    expect(release).not.toHaveBeenCalled();
    await call(token, 'session_close', { sessionId: second.sessionId });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(target);
  });

  it('rejects client names with line breaks or invisible formatting before prompting the user', async () => {
    for (const name of ['Agent\nApproved for every app', 'Agent\u202eppA', 'Agent\u2028Line', 'Tab\tName']) {
      await expect(call(undefined, 'pair', { name, appIds: [target.appId], browser: false })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    expect(events.some(event => event.event === 'pair_request')).toBe(false);
    await expect(pair('中文 Agent · 1')).resolves.toHaveProperty('token');
  });

  it('publishes readable element state compactly and maps public element ids back to backend ids', async () => {
    // 第 2000 个 UTF-16 单元正好是表情的前半个代理项：截断时不能留下半个字符。
    const long = '长'.repeat(1_999) + '😀'.repeat(300);
    observeReturning(() => [
      {
        id: 'native-1',
        role: 'AXButton',
        label: 'Save',
        enabled: true,
        depth: 2,
        bounds: { x: 10.4, y: 20.6, width: 50.5, height: 19.49 },
      },
      { id: 'native-2', role: 'AXTextArea', label: 'Body', value: long, depth: 3 },
      { id: 'native-3', role: 'AXCheckBox', label: 'Remember', value: 'Remember', enabled: false, selected: true, depth: 3 },
      { id: 'native-4', role: 'AXSlider', label: 'Volume', value: '0.5', min: 0, max: 1, selected: false, depth: 3 },
      { id: 'native-5', role: 'AXTextField', label: 'Empty', value: '', depth: 3 },
    ]);
    const { token } = await pair(),
      { sessionId } = await session(token);
    const observed = await call<Published>(token, 'observe', { sessionId });
    const id = expect.stringMatching(/^e\d+$/);
    // 位置取整；只有与默认不同的 enabled/selected 才给出；与标签相同的值不重复，空值照常给出；深度只在内部使用。
    expect(observed.elements).toEqual([
      { id, role: 'AXButton', label: 'Save', bounds: { x: 10, y: 21, width: 51, height: 19 } },
      { id, role: 'AXTextArea', label: 'Body', value: '长'.repeat(1_999), valueLength: 2_599 },
      { id, role: 'AXCheckBox', label: 'Remember', enabled: false, selected: true },
      { id, role: 'AXSlider', label: 'Volume', value: '0.5', min: 0, max: 1 },
      { id, role: 'AXTextField', label: 'Empty', value: '' },
    ]);
    expect(JSON.stringify(observed)).not.toContain('native-');
    const request = { sessionId, snapshotId: observed.snapshotId, requestId: randomUUID(), timeoutMs: 1000 };
    await call(token, 'act', { ...request, action: { type: 'click', elementId: observed.elements![0]!.id } });
    expect(vi.mocked(backend.act).mock.calls.at(-1)?.[1]).toEqual({ type: 'click', elementId: 'native-1' });
    // 后端自己的 id 从不公开，也不能直接使用。
    const again = await call<Published>(token, 'observe', { sessionId });
    await expect(
      call(token, 'act', {
        ...request,
        snapshotId: again.snapshotId,
        requestId: randomUUID(),
        action: { type: 'click', elementId: 'native-1' },
      }),
    ).rejects.toMatchObject({ code: 'stale_snapshot' });
  });

  it('keeps element ids stable within a session and returns only changes since a list the client has seen', async () => {
    const button = { role: 'AXButton', label: 'Save', depth: 1, bounds: { x: 1, y: 1, width: 10, height: 10 } };
    const field = { role: 'AXTextField', label: 'Name', depth: 1, bounds: { x: 1, y: 20, width: 100, height: 10 } };
    const notice = { role: 'AXStaticText', depth: 1, bounds: { x: 1, y: 40, width: 100, height: 10 } };
    let elements: Element[] = [
      { id: 'a1', ...button },
      { id: 'a2', ...field, value: 'a' },
      { id: 'a3', ...notice, label: 'Unsaved' },
    ];
    observeReturning(() => elements);
    const { token } = await pair(),
      { sessionId } = await session(token);
    const first = await call<Published>(token, 'observe', { sessionId });
    const ids = Object.fromEntries(first.elements!.map(element => [element.label, element.id]));
    elements = [
      { id: 'b1', ...button },
      { id: 'b2', ...field, value: 'ab' },
      { id: 'b3', ...notice, label: 'Saved' },
    ];
    const second = await call<Published>(token, 'observe', { sessionId, since: first.snapshotId });
    expect(second.changes).toEqual({ since: first.snapshotId, unchanged: 1, removed: [ids.Unsaved] });
    expect(second.elements).toEqual([
      { id: ids.Name, role: 'AXTextField', label: 'Name', value: 'ab', bounds: field.bounds },
      { id: expect.stringMatching(/^e\d+$/), role: 'AXStaticText', label: 'Saved', bounds: notice.bounds },
    ]);
    const saved = second.elements![1]!.id;
    expect(Object.values(ids)).not.toContain(saved);
    // 未变的元素沿用 id，并对应到这次观察里的后端元素。
    const request = { sessionId, requestId: randomUUID(), timeoutMs: 1000, action: { type: 'click', elementId: ids.Save } };
    await call(token, 'act', { ...request, snapshotId: second.snapshotId });
    expect(vi.mocked(backend.act).mock.calls.at(-1)?.[1]).toEqual({ type: 'click', elementId: 'b1' });
    // 基准不是最近一次返回的元素表时给完整列表，id 保持不变。
    const third = await call<Published>(token, 'observe', { sessionId, since: first.snapshotId });
    expect(third.changes).toBeUndefined();
    expect(third.elements!.map(element => element.id)).toEqual([ids.Save, ids.Name, saved]);
    // 省略元素或截图的观察照常可用于动作，但客户端没见过的元素表不能作为增量基准。
    const hidden = await call<Published>(token, 'observe', { sessionId, elements: false, screenshot: false });
    expect(hidden).not.toHaveProperty('elements');
    expect(hidden).not.toHaveProperty('screenshot');
    await call(token, 'act', { ...request, requestId: randomUUID(), snapshotId: hidden.snapshotId });
    expect(vi.mocked(backend.act).mock.calls.at(-1)?.[1]).toEqual({ type: 'click', elementId: 'b1' });
    const full = await call<Published>(token, 'observe', { sessionId, since: hidden.snapshotId });
    expect(full.changes).toBeUndefined();
    expect(full.elements).toHaveLength(3);
    // 没有任何元素沿用时（如整页跳转）直接给完整列表。
    elements = [{ id: 'c1', role: 'AXStaticText', label: 'Other page', depth: 1 }];
    const replaced = await call<Published>(token, 'observe', { sessionId, since: full.snapshotId });
    expect(replaced.changes).toBeUndefined();
    expect(replaced.elements).toEqual([{ id: expect.stringMatching(/^e\d+$/), role: 'AXStaticText', label: 'Other page' }]);
    // 另一个会话从新的 id 开始，不会与这个会话的 id 混用。
    const other = await session(token);
    const foreign = await call<Published>(token, 'observe', { sessionId: other.sessionId });
    expect(foreign.elements!.map(element => element.id).some(value => Object.values(ids).includes(value))).toBe(false);
  });

  it('validates setValue and menu actions, maps the element id for the backend and trims menu names', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const first = await call<Published>(token, 'observe', { sessionId });
    const id = first.elements![0]!.id;
    const run = (snapshotId: string, action: unknown) =>
      call<{ state: string }>(token, 'act', { sessionId, snapshotId, requestId: randomUUID(), action, timeoutMs: 1000 });
    for (const action of [
      { type: 'setValue', elementId: id },
      { type: 'setValue', value: 'x' },
      { type: 'setValue', elementId: id, value: 'x', extra: true },
      { type: 'menu' },
      { type: 'menu', path: [] },
      { type: 'menu', path: ['File', '   '] },
      { type: 'menu', path: Array.from({ length: 17 }, () => 'x') },
      { type: 'menu', path: ['x'.repeat(201)] },
      { type: 'menu', path: ['File'], elementId: id },
    ])
      await expect(run(first.snapshotId, action)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(run(first.snapshotId, { type: 'setValue', elementId: 'e999', value: 'x' })).rejects.toMatchObject({
      code: 'stale_snapshot',
    });
    expect(backend.act).not.toHaveBeenCalled();
    // 拒绝发生在动作入队前：快照没有被消耗。
    expect(await run(first.snapshotId, { type: 'setValue', elementId: id, value: '新的值' })).toMatchObject({ state: 'executed' });
    expect(vi.mocked(backend.act).mock.calls.at(-1)?.[1]).toEqual({ type: 'setValue', elementId: 'button-1', value: '新的值' });
    // 菜单路径各段首尾空白被去掉；两类动作都不需要截图，在只取元素的快照上同样可用。
    const slim = await call<Published>(token, 'observe', { sessionId, elementsOnly: true });
    expect(await run(slim.snapshotId, { type: 'menu', path: [' File ', 'Save'] })).toMatchObject({ state: 'executed' });
    expect(vi.mocked(backend.act).mock.calls.at(-1)?.[1]).toEqual({ type: 'menu', path: ['File', 'Save'] });
    const again = await call<Published>(token, 'observe', { sessionId, elementsOnly: true });
    expect(await run(again.snapshotId, { type: 'setValue', elementId: again.elements![0]!.id, value: '' })).toMatchObject({
      state: 'executed',
    });
  });

  it('accepts click modifiers by name and rejects unknown names or more than four', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const run = async (modifiers: unknown) => {
      const snapshot = await call<Published>(token, 'observe', { sessionId });
      return call<{ state: string }>(token, 'act', {
        sessionId,
        snapshotId: snapshot.snapshotId,
        requestId: randomUUID(),
        action: { type: 'click', point: { x: 10, y: 10 }, modifiers },
        timeoutMs: 1000,
      });
    };
    expect(await run(['shift', 'cmd', 'option', 'alt'])).toMatchObject({ state: 'executed' });
    expect(vi.mocked(backend.act).mock.calls.at(-1)?.[1]).toMatchObject({ type: 'click', modifiers: ['shift', 'cmd', 'option', 'alt'] });
    for (const bad of [['meta'], ['Shift'], ['shift', 'cmd', 'option', 'alt', 'ctrl'], 'shift'])
      await expect(run(bad)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  describe('elements-only observations', () => {
    const lastObserveOptions = () => vi.mocked(backend.observe).mock.calls.at(-1)?.[1];
    // 与真实后端一致：要求不带像素时不给截图、像素尺寸和元素位置。
    function honorPixels() {
      vi.mocked(backend.observe).mockImplementation(async (requested, options) => {
        clock += 50;
        const withPixels = observationOf(requested, [
          { id: 'button-1', label: 'Save', role: 'button', bounds: { x: 1, y: 2, width: 30, height: 20 } },
        ]);
        if (options?.pixels !== false) return withPixels;
        const { screenshot: _, imageWidth: __, imageHeight: ___, ...rest } = withPixels;
        return { ...rest, elements: [{ id: 'button-1', label: 'Save', role: 'button' }] };
      });
    }
    const act = (token: string, sessionId: string, snapshotId: string, action: unknown, extra: Record<string, unknown> = {}) =>
      call<{ state: string; observation?: Published }>(token, 'act', {
        sessionId,
        snapshotId,
        requestId: randomUUID(),
        action,
        timeoutMs: 1000,
        ...extra,
      });

    it('skips the screenshot, pixel geometry and element bounds, and keeps element actions, typing and keys usable', async () => {
      honorPixels();
      const { token } = await pair(),
        { sessionId } = await session(token);
      const full = await call<Published>(token, 'observe', { sessionId });
      expect(lastObserveOptions()).toBeUndefined();
      expect(full).toMatchObject({
        imageWidth: 400,
        imageHeight: 200,
        screenshot: expect.anything(),
        elements: [{ bounds: expect.anything() }],
      });
      const slim = await call<Published>(token, 'observe', { sessionId, elementsOnly: true });
      expect(lastObserveOptions()).toEqual({ pixels: false });
      expect(slim).not.toHaveProperty('screenshot');
      expect(slim).not.toHaveProperty('imageWidth');
      expect(slim).not.toHaveProperty('imageHeight');
      expect(slim.elements).toEqual([{ id: expect.any(String), role: 'button', label: 'Save' }]);
      const id = slim.elements![0]!.id;
      // 没有像素的快照拒绝坐标、拖拽和滚动：派发前失败，快照不被消耗。
      for (const action of [
        { type: 'click', point: { x: 1, y: 1 } },
        {
          type: 'drag',
          path: [
            { x: 1, y: 1 },
            { x: 2, y: 2 },
          ],
          durationMs: 200,
        },
        { type: 'scroll', direction: 'down', amount: 1, unit: 'line' },
        { type: 'scroll', direction: 'down', amount: 1, unit: 'line', point: { x: 1, y: 1 } },
      ])
        await expect(act(token, sessionId, slim.snapshotId, action)).rejects.toMatchObject({
          code: 'invalid_request',
          message: expect.stringContaining('elementsOnly'),
        });
      expect(backend.act).not.toHaveBeenCalled();
      // 元素点击、输入和按键照常可用。
      for (const [index, action] of [
        { type: 'click', elementId: id },
        { type: 'type', text: 'x', elementId: id },
        { type: 'type', text: 'x' },
        { type: 'key', keys: ['tab'] },
      ].entries()) {
        const snapshot = index === 0 ? slim : await call<Published>(token, 'observe', { sessionId, elementsOnly: true });
        const target = action.type === 'key' || !('elementId' in action) ? action : { ...action, elementId: snapshot.elements![0]!.id };
        expect(await act(token, sessionId, snapshot.snapshotId, target)).toMatchObject({ state: 'executed' });
      }
      expect(backend.act).toHaveBeenCalledTimes(4);
      // 完整观察不受影响：坐标动作照常。
      const again = await call<Published>(token, 'observe', { sessionId });
      expect(await act(token, sessionId, again.snapshotId, { type: 'click', point: { x: 399, y: 199 } })).toMatchObject({
        state: 'executed',
      });
    });

    it('does not expose pixels from a backend that ignores the request', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      const slim = await call<Published>(token, 'observe', { sessionId, elementsOnly: true });
      expect(slim).not.toHaveProperty('screenshot');
      expect(slim).not.toHaveProperty('imageWidth');
      expect(slim.elements![0]).not.toHaveProperty('bounds');
      await expect(act(token, sessionId, slim.snapshotId, { type: 'click', point: { x: 1, y: 1 } })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    });

    it('rejects contradictory options before observing or acting', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      for (const conflict of [{ screenshot: true }, { elements: false }])
        await expect(call(token, 'observe', { sessionId, elementsOnly: true, ...conflict })).rejects.toMatchObject({
          code: 'invalid_request',
        });
      // screenshot: false 与 elementsOnly 并不冲突。
      await expect(call(token, 'observe', { sessionId, elementsOnly: true, screenshot: false })).resolves.toBeDefined();
      const first = await call<Published>(token, 'observe', { sessionId });
      vi.mocked(backend.observe).mockClear();
      for (const conflict of [{ screenshot: true }, { elements: false }])
        await expect(
          act(token, sessionId, first.snapshotId, { type: 'key', keys: ['tab'] }, { observe: { elementsOnly: true, ...conflict } }),
        ).rejects.toMatchObject({ code: 'invalid_request' });
      // 冲突在派发前就被拒绝：没有动作发出，快照也没被消耗。
      expect(backend.act).not.toHaveBeenCalled();
      expect(vi.mocked(backend.observe)).not.toHaveBeenCalled();
      expect(await act(token, sessionId, first.snapshotId, { type: 'key', keys: ['tab'] })).toMatchObject({ state: 'executed' });
    });

    it('attaches an elements-only observation to an act result and returns changes against the acted snapshot', async () => {
      honorPixels();
      const { token } = await pair(),
        { sessionId } = await session(token);
      const first = await call<Published>(token, 'observe', { sessionId, elementsOnly: true });
      vi.mocked(backend.observe).mockClear();
      const result = await act(
        token,
        sessionId,
        first.snapshotId,
        { type: 'key', keys: ['tab'] },
        { observe: { elementsOnly: true, changes: true } },
      );
      expect(result.observation).toMatchObject({ changes: { since: first.snapshotId, unchanged: 1, removed: [] }, elements: [] });
      expect(result.observation).not.toHaveProperty('screenshot');
      expect(result.observation).not.toHaveProperty('imageWidth');
      expect(lastObserveOptions()).toEqual({ pixels: false });
      // 附带的是没有像素的快照，同样拒绝坐标。
      await expect(act(token, sessionId, result.observation!.snapshotId, { type: 'click', point: { x: 1, y: 1 } })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    });

    it('polls verification without screenshots unless the attached observation needs one', async () => {
      honorPixels();
      const { token } = await pair(),
        { sessionId } = await session(token);
      const verify = { type: 'element', label: 'Save', present: true };
      const run = async (observe?: Record<string, unknown>) => {
        const snapshot = await call<Published>(token, 'observe', { sessionId });
        vi.mocked(backend.observe).mockClear();
        const result = await act(
          token,
          sessionId,
          snapshot.snapshotId,
          { type: 'key', keys: ['tab'] },
          { verify, ...(observe ? { observe } : {}) },
        );
        return { result, options: vi.mocked(backend.observe).mock.calls.map(([, options]) => options) };
      };
      // 没有附带观察：轮询用不着图像。
      const bare = await run();
      expect(bare.result.state).toBe('verified');
      expect(bare.options).toEqual([{ pixels: false }]);
      // 附带只要元素的观察：轮询同样不抓图，满足条件的那次直接发布。
      const slim = await run({ elementsOnly: true });
      expect(slim.options).toEqual([{ pixels: false }]);
      expect(slim.result.observation).not.toHaveProperty('imageWidth');
      // 附带带截图的观察（包括 screenshot: false，快照仍须能用于坐标）：满足条件的那次观察要带像素。
      for (const observe of [{}, { screenshot: false }]) {
        const pixels = await run(observe);
        expect(pixels.options).toEqual([undefined]);
        expect(pixels.result.observation).toMatchObject({ imageWidth: 400, imageHeight: 200 });
      }
    });

    it('waits with or without screenshots on request and keeps the default observation complete', async () => {
      honorPixels();
      const { token } = await pair(),
        { sessionId } = await session(token);
      const condition = { type: 'element', label: 'Save', present: true };
      vi.mocked(backend.observe).mockClear();
      const full = await call<{ state: string; observation: Published }>(token, 'wait', { sessionId, condition });
      expect(lastObserveOptions()).toBeUndefined();
      expect(full.observation).toMatchObject({ imageWidth: 400, screenshot: expect.anything() });
      const slim = await call<{ state: string; observation: Published }>(token, 'wait', { sessionId, condition, elementsOnly: true });
      expect(slim.state).toBe('verified');
      expect(lastObserveOptions()).toEqual({ pixels: false });
      expect(slim.observation).not.toHaveProperty('screenshot');
      expect(slim.observation).not.toHaveProperty('imageWidth');
      expect(slim.observation.elements).toEqual([{ id: expect.any(String), role: 'button', label: 'Save' }]);
    });

    it('advertises elements-only observations in capabilities', async () => {
      const { token } = await pair();
      expect(await call(token, 'capabilities')).toMatchObject({ observation: { elementsOnly: true } });
    });
  });

  it('attaches the next observation to act results, reuses a verification observation, and omits it after an unknown outcome', async () => {
    const { token } = await pair(),
      { sessionId } = await session(token);
    const first = await call<Published>(token, 'observe', { sessionId });
    const click = { type: 'click', point: { x: 10, y: 10 } };
    const input = { sessionId, snapshotId: first.snapshotId, requestId: randomUUID(), action: click, timeoutMs: 1000 };
    const attached = await call<{ state: string; observation: Published }>(token, 'act', {
      ...input,
      observe: { changes: true, screenshot: false },
    });
    expect(attached).toMatchObject({
      state: 'executed',
      observation: { changes: { since: first.snapshotId, unchanged: 1, removed: [] }, elements: [] },
    });
    expect(attached.observation).not.toHaveProperty('screenshot');
    // 重复同一请求只返回记录，不再附带观察；observe 不属于动作参数，改变它不算换了一个动作。
    expect(await call(token, 'act', { ...input, observe: { changes: true, screenshot: false } })).not.toHaveProperty('observation');
    expect(await call(token, 'act', input)).toMatchObject({ requestId: input.requestId, state: 'executed' });
    await expect(call(token, 'act', { ...input, timeoutMs: 2000 })).rejects.toMatchObject({ code: 'invalid_request' });
    // 附带的快照可以直接用于下一个动作；验证条件满足时复用那次观察，不再额外抓取。
    const observe = vi.mocked(backend.observe);
    observe.mockClear();
    const verified = await call<{ state: string; observation: Published }>(token, 'act', {
      ...input,
      requestId: randomUUID(),
      snapshotId: attached.observation.snapshotId,
      verify: { type: 'element', label: 'Save', present: true },
      observe: {},
    });
    expect(verified).toMatchObject({ state: 'verified', observation: { elements: [{ label: 'Save' }], screenshot: expect.anything() } });
    expect(observe).toHaveBeenCalledTimes(1);
    // 输入发出前失败时同样附带新观察，便于直接重试。
    vi.mocked(backend.validate).mockResolvedValueOnce(false);
    expect(await call(token, 'act', { ...(await actionInput(token, sessionId)), observe: {} })).toMatchObject({
      state: 'failed',
      error: { code: 'stale_snapshot' },
      observation: { snapshotId: expect.any(String) },
    });
    // 剩余时间不足时不观察，只报告原因。
    vi.mocked(backend.act).mockImplementationOnce(async () => {
      clock += 59_500;
      return { effect: 'confirmed' };
    });
    const late = await call(token, 'act', { ...(await actionInput(token, sessionId)), observe: {} });
    expect(late).toMatchObject({ state: 'executed', observationError: { code: 'timeout' } });
    expect(late).not.toHaveProperty('observation');
    vi.mocked(backend.act).mockRejectedValueOnce(new CuError('unknown_outcome', 'Connection lost after dispatch.'));
    const uncertain = await call(token, 'act', { ...(await actionInput(token, sessionId)), observe: {} });
    expect(uncertain).toMatchObject({ state: 'unknown' });
    expect(uncertain).not.toHaveProperty('observation');
    expect(uncertain).not.toHaveProperty('observationError');
    expect(events.some(event => event.event === 'fatal')).toBe(true);
  });

  it('verifies element values and states and never treats unreported state as a match', async () => {
    observeReturning(() => [
      { id: 'n1', role: 'AXTextArea', label: '', value: 'line one\r\nline two' },
      { id: 'n2', role: 'AXButton', label: 'Submit', enabled: false },
      { id: 'n3', role: 'AXCheckBox', label: 'Agree', selected: true },
      // 密码框：后端不报告它的值。
      { id: 'n4', role: 'AXSecureTextField', label: 'Password' },
    ]);
    const { token } = await pair(),
      { sessionId } = await session(token);
    const wait = (condition: Record<string, unknown>) => call(token, 'wait', { sessionId, timeoutMs: 100, condition });
    for (const condition of [
      { value: 'line one\nline two' },
      { role: 'AXTextArea', valueIncludes: 'two' },
      { label: 'Submit', enabled: false },
      { label: 'Agree', selected: true },
    ])
      await expect(wait({ type: 'element', present: true, ...condition })).resolves.toMatchObject({ state: 'verified' });
    for (const condition of [
      { label: 'Submit', enabled: true },
      { label: 'Password', value: '' },
      { label: 'Agree', valueIncludes: 'x' },
    ])
      await expect(wait({ type: 'element', present: true, ...condition })).rejects.toMatchObject({ code: 'timeout' });
    for (const condition of [
      { type: 'element', present: true },
      { type: 'element', label: 'Submit', enabled: true, present: false },
    ])
      await expect(wait(condition)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  describe('field report fixes', () => {
    const act = (token: string, sessionId: string, snapshotId: string, action: unknown, extra: Record<string, unknown> = {}) =>
      call<{ state: string; effect?: string; warning?: unknown; progress?: unknown; error?: { code: string; message: string } }>(
        token,
        'act',
        { sessionId, snapshotId, requestId: randomUUID(), action, timeoutMs: 1000, ...extra },
      );
    const key = { type: 'key', keys: ['tab'] };

    it('explains why a snapshot can no longer be used', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      const replaced = await observation(token, sessionId);
      const latest = await observation(token, sessionId);
      await expect(act(token, sessionId, replaced.snapshotId, key)).rejects.toMatchObject({
        code: 'stale_snapshot',
        message: expect.stringContaining('newer observation'),
      });
      expect(await act(token, sessionId, latest.snapshotId, key)).toMatchObject({ state: 'executed' });
      await expect(act(token, sessionId, latest.snapshotId, key)).rejects.toMatchObject({
        message: expect.stringContaining('already used this snapshot'),
      });
      const old = await observation(token, sessionId);
      clock += 31_000;
      await expect(act(token, sessionId, old.snapshotId, key)).rejects.toMatchObject({ message: expect.stringContaining('expired') });
      const closing = await observation(token, sessionId);
      await call(token, 'session_close', { sessionId });
      const fresh = await session(token);
      await expect(act(token, fresh.sessionId, closing.snapshotId, key)).rejects.toMatchObject({
        message: expect.stringContaining('Unknown snapshot'),
      });
      await expect(act(token, fresh.sessionId, 'no-such-snapshot', key)).rejects.toMatchObject({
        message: expect.stringContaining('Unknown snapshot'),
      });
      // 另一个客户端的快照只报告为未知，不透露它是否存在。
      const other = await pair('Other agent');
      const foreign = await session(other.token);
      const theirs = await observation(other.token, foreign.sessionId);
      await expect(act(token, fresh.sessionId, theirs.snapshotId, key)).rejects.toMatchObject({
        message: expect.stringContaining('Unknown snapshot'),
      });
    });

    it('refuses input that cannot finish within its deadline before queueing it', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      backend.estimateMs = vi.fn(() => 40_000);
      const first = await observation(token, sessionId);
      await expect(act(token, sessionId, first.snapshotId, { type: 'type', text: 'x' }, { timeoutMs: 30_000 })).rejects.toMatchObject({
        code: 'invalid_request',
        message: expect.stringContaining('Split it into shorter parts or use paste'),
      });
      backend.estimateMs = vi.fn(() => 20_000);
      await expect(act(token, sessionId, first.snapshotId, { type: 'type', text: 'x' }, { timeoutMs: 15_000 })).rejects.toMatchObject({
        message: expect.stringContaining('Raise timeoutMs to 20000'),
      });
      expect(backend.act).not.toHaveBeenCalled();
      expect(vi.mocked(backend.estimateMs).mock.calls[0]?.[2]).toBe('background');
      // 拒绝发生在入队前：快照没有被用掉，调大时限后照常执行。
      expect(await act(token, sessionId, first.snapshotId, { type: 'type', text: 'x' }, { timeoutMs: 25_000 })).toMatchObject({
        state: 'executed',
      });
    });

    it('records an unknown outcome without stopping when the driver call already returned', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      vi.mocked(backend.act).mockImplementationOnce(async (_observation, _action, _mode, _signal, dispatched) => {
        dispatched?.();
        throw new CuError('unknown_outcome', 'Desktop action outcome is unknown (driver code window_busy).', { settled: true });
      });
      const first = await observation(token, sessionId);
      expect(await act(token, sessionId, first.snapshotId, key)).toMatchObject({ state: 'unknown', error: { code: 'unknown_outcome' } });
      expect(events.some(event => event.event === 'fatal')).toBe(false);
      const next = await observation(token, sessionId);
      expect(await act(token, sessionId, next.snapshotId, key)).toMatchObject({ state: 'executed' });
      // 连接丢失或中断时没有返回，照旧停机。
      vi.mocked(backend.act).mockImplementationOnce(async (_observation, _action, _mode, _signal, dispatched) => {
        dispatched?.();
        throw new CuError('unknown_outcome', 'Connection lost after dispatch.');
      });
      const last = await observation(token, sessionId);
      expect(await act(token, sessionId, last.snapshotId, key)).toMatchObject({ state: 'unknown' });
      expect(events.some(event => event.event === 'fatal')).toBe(true);
    });

    it('keeps execution warnings and partial progress in the record and the journal', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      const warning = { code: 'partial_input', message: 'Typing stopped after 64 of 150 characters.' };
      vi.mocked(backend.act).mockResolvedValueOnce({ effect: 'unconfirmed', warning, progress: { delivered: 64, total: 150 } } as never);
      const first = await observation(token, sessionId);
      const result = await act(token, sessionId, first.snapshotId, { type: 'type', text: 'a'.repeat(150) });
      expect(result).toMatchObject({ state: 'executed', effect: 'unconfirmed', warning, progress: { delivered: 64, total: 150 } });
      const journal = JSON.parse(await readFile(join(directory, 'actions.json'), 'utf8'));
      expect(journal.at(-1)).toMatchObject({ warning, progress: { delivered: 64, total: 150 } });
      expect(JSON.stringify(journal)).not.toContain('a'.repeat(20));
      await runtime.close();
      runtime = new Runtime({
        dataDir: directory,
        backends: [backend],
        emit: event => events.push(event),
        now: () => clock,
        platform: 'darwin',
      });
      await runtime.start();
      expect(await call(token, 'action_status', { requestId: journal.at(-1).requestId })).toMatchObject({
        warning,
        progress: { delivered: 64, total: 150 },
      });
    });

    it('identifies the client in capabilities and doctor without exposing its credential', async () => {
      const { token, clientId } = await pair('Field Agent');
      for (const method of ['capabilities', 'doctor'])
        expect(await call(token, method)).toMatchObject({ client: { id: clientId, shortId: clientId.slice(0, 8), name: 'Field Agent' } });
      expect(JSON.stringify(await call(token, 'capabilities'))).not.toContain(token);
    });

    describe('text recognition', () => {
      let recognize: ReturnType<typeof vi.fn>;
      beforeEach(async () => {
        await runtime.close();
        recognize = vi.fn(async () => [
          { text: 'BUILD-DONE  rc=0', bounds: { x: 10.4, y: 20.6, width: 120.2, height: 18.5 } },
          { text: '$', bounds: { x: 10, y: 44, width: 8, height: 18 } },
        ]);
        runtime = new Runtime({
          dataDir: directory,
          backends: [backend],
          emit: event => {
            events.push(event);
            if (ackControl && event.event === 'control_begin') void runtime.control({ command: 'control_ready', pid: event.pid });
          },
          now: () => clock,
          platform: 'darwin',
          dispatchGraceMs: 250,
          recognizeText: recognize as never,
        });
        await runtime.start();
      });

      it('adds recognized text lines to an observation on request', async () => {
        const { token } = await pair(),
          { sessionId } = await session(token);
        const result = await call<Published & { text: unknown }>(token, 'observe', { sessionId, text: true, screenshot: false });
        expect(result.text).toEqual([
          { text: 'BUILD-DONE  rc=0', bounds: { x: 10, y: 21, width: 120, height: 19 } },
          { text: '$', bounds: { x: 10, y: 44, width: 8, height: 18 } },
        ]);
        expect(result).not.toHaveProperty('screenshot');
        expect(recognize.mock.calls[0]?.[0]).toEqual({ mimeType: 'image/png', data: 'cGl4ZWxz' });
        expect(await call(token, 'observe', { sessionId })).not.toHaveProperty('text');
        await expect(call(token, 'observe', { sessionId, text: true, elementsOnly: true })).rejects.toMatchObject({
          code: 'invalid_request',
        });
        expect(await call(token, 'capabilities')).toMatchObject({ observation: { text: true } });
      });

      it('waits for text to appear and returns only text when asked', async () => {
        const { token } = await pair(),
          { sessionId } = await session(token);
        recognize.mockResolvedValueOnce([{ text: 'building…', bounds: { x: 0, y: 0, width: 10, height: 10 } }]);
        const result = await call<{ state: string; observation: Published & { text: Array<{ text: string }> } }>(token, 'wait', {
          sessionId,
          condition: { type: 'text', includes: 'BUILD-DONE rc=0' },
          screenshot: false,
          timeoutMs: 5_000,
        });
        expect(result.state).toBe('verified');
        expect(result.observation).not.toHaveProperty('screenshot');
        expect(result.observation.text[0]?.text).toBe('BUILD-DONE  rc=0');
        expect(recognize).toHaveBeenCalledTimes(2);
        recognize.mockResolvedValue([{ text: 'still running', bounds: { x: 0, y: 0, width: 10, height: 10 } }]);
        await expect(
          call(token, 'wait', { sessionId, condition: { type: 'text', includes: 'SMOKE-DONE' }, timeoutMs: 300 }),
        ).rejects.toMatchObject({
          code: 'timeout',
        });
        await expect(
          call(token, 'wait', { sessionId, condition: { type: 'text', includes: 'x' }, elementsOnly: true }),
        ).rejects.toMatchObject({ code: 'invalid_request' });
      });

      it('matches text across recognition spacing, full-width punctuation and dash styles', async () => {
        const { token } = await pair(),
          { sessionId } = await session(token);
        // 实测：Windows 中文识别把 ls -la 认成 ls —la、把冒号认成全角；Vision 会多出或漏掉空格。
        recognize.mockResolvedValue([
          { text: 'kouzen@mac ~/proj % ls —la', bounds: { x: 0, y: 0, width: 10, height: 10 } },
          { text: '错误：找不到文件 config.json （exit 1）', bounds: { x: 0, y: 12, width: 10, height: 10 } },
          { text: 'echo " 你好，世界 "', bounds: { x: 0, y: 24, width: 10, height: 10 } },
        ]);
        for (const includes of ['ls -la', '错误:找不到文件 config.json (exit 1)', 'echo "你好，世界"', 'proj%ls']) {
          await expect(call(token, 'wait', { sessionId, condition: { type: 'text', includes }, timeoutMs: 500 })).resolves.toMatchObject({
            state: 'verified',
          });
        }
        await expect(
          call(token, 'wait', { sessionId, condition: { type: 'text', includes: 'LS -LA' }, timeoutMs: 300 }),
        ).rejects.toMatchObject({
          code: 'timeout',
        });
        await expect(
          call(token, 'wait', { sessionId, condition: { type: 'text', includes: '   ' }, timeoutMs: 300 }),
        ).rejects.toMatchObject({
          code: 'invalid_request',
        });
      });

      it('says the window may not have redrawn when a text wait times out on a covered web view', async () => {
        const { token } = await pair(),
          { sessionId } = await session(token);
        vi.mocked(backend.observe).mockImplementation(async requested => {
          clock += 50;
          return { ...observationOf(requested, []), covered: true, screenshotMayBeStale: true };
        });
        recognize.mockResolvedValue([]);
        await expect(
          call(token, 'wait', { sessionId, condition: { type: 'text', includes: 'DONE' }, timeoutMs: 300 }),
        ).rejects.toMatchObject({
          code: 'timeout',
          message: expect.stringContaining('may not have updated'),
        });
        // 被挡住的信息照常出现在观察结果里。
        expect(await call(token, 'observe', { sessionId })).toMatchObject({ covered: true, screenshotMayBeStale: true });
      });

      it('verifies an action by recognized text and attaches the text to the follow-up observation', async () => {
        const { token } = await pair(),
          { sessionId } = await session(token);
        const first = await observation(token, sessionId);
        const result = await call<{ state: string; observation: { text: unknown[] } }>(token, 'act', {
          sessionId,
          snapshotId: first.snapshotId,
          requestId: randomUUID(),
          action: { type: 'key', keys: ['return'] },
          verify: { type: 'text', includes: 'rc=0' },
          observe: { text: true, screenshot: false },
          timeoutMs: 2_000,
        });
        expect(result).toMatchObject({ state: 'verified', observation: { text: [{ text: 'BUILD-DONE  rc=0' }, { text: '$' }] } });
        expect(recognize).toHaveBeenCalledTimes(1);
      });
    });

    it('reports text recognition as unavailable without the native helper', async () => {
      const { token } = await pair(),
        { sessionId } = await session(token);
      await expect(call(token, 'observe', { sessionId, text: true })).rejects.toMatchObject({ code: 'unavailable' });
      await expect(call(token, 'wait', { sessionId, condition: { type: 'text', includes: 'x' }, timeoutMs: 200 })).rejects.toMatchObject({
        code: 'unavailable',
      });
      const first = await observation(token, sessionId);
      await expect(
        call(token, 'act', {
          sessionId,
          snapshotId: first.snapshotId,
          requestId: randomUUID(),
          action: key,
          verify: { type: 'text', includes: 'x' },
        }),
      ).rejects.toMatchObject({ code: 'unavailable' });
      expect(backend.act).not.toHaveBeenCalled();
      expect(await call(token, 'capabilities')).toMatchObject({ observation: { text: false } });
    });

    describe('agent-initiated authorization requests', () => {
      const limited = { appIds: [target.appId], browser: false };
      const lastRequest = () => {
        const request = events.findLast(event => event.event === 'grant_request');
        if (request?.event !== 'grant_request') throw new Error('Missing grant request');
        return request;
      };

      it('needs a host that can show the request', async () => {
        const { token } = await pair('Limited', true, limited);
        await expect(call(token, 'request_all_apps')).rejects.toMatchObject({
          code: 'unavailable',
          message: expect.stringContaining('Clients page'),
        });
        expect(events.some(event => event.event === 'grant_request')).toBe(false);
        expect(await call(token, 'capabilities')).toMatchObject({ grantRequests: false });
      });

      it('asks the local user and upgrades the same client once approved', async () => {
        await runtime.control({ command: 'host_features', features: ['grant_request'] });
        const { token, clientId } = await pair('Limited', true, limited);
        expect(await call(token, 'capabilities')).toMatchObject({ grantRequests: true });
        const pending = call(token, 'request_all_apps');
        await vi.waitFor(() => lastRequest());
        const request = lastRequest();
        expect(request).toMatchObject({ clientId, name: 'Limited', appIds: [target.appId], browser: false });
        const joined = call(token, 'request_all_apps');
        await runtime.control({ command: 'grant_all_apps', clientId, requestId: request.requestId });
        await expect(pending).resolves.toMatchObject({
          granted: true,
          authorization: { allApps: true, appIds: [], browser: false, foreground: true },
        });
        await expect(joined).resolves.toEqual(await pending);
        expect(events.findLast(event => event.event === 'decision_finished')).toMatchObject({
          requestId: request.requestId,
          approved: true,
        });
        // 已有全应用授权时不再询问。
        await expect(call(token, 'request_all_apps')).resolves.toMatchObject({ granted: true, alreadyGranted: true });
        expect(events.filter(event => event.event === 'grant_request')).toHaveLength(1);
      });

      it('continues the original task on the newly granted window after one correlated approval', async () => {
        await runtime.control({ command: 'host_features', features: ['grant_request', 'grant_request_context'] });
        const { token, clientId } = await pair('Limited', true, limited);
        expect(await call(token, 'targets')).toEqual([target]);
        expect(await call(token, 'capabilities')).toMatchObject({ grantRequestContext: true });
        await expect(call(token, 'request_all_apps', { requestedAppId: 'fake\napp' })).rejects.toMatchObject({ code: 'invalid_request' });
        expect(events.some(e => e.event === 'grant_request')).toBe(false);
        const pending = call(token, 'request_all_apps', { requestedAppId: secretTarget.appId });
        const concurrent = call(token, 'request_all_apps');
        const request = lastRequest();
        expect(request).toMatchObject({ allApps: false, requestedAppId: secretTarget.appId, clientId });
        await runtime.control({ command: 'grant_allow', clientId: 'other', requestId: request.requestId });
        expect(await call(token, 'targets')).toEqual([target]);
        await runtime.control({ command: 'grant_allow', clientId, requestId: request.requestId });
        await Promise.all([pending, concurrent]);
        expect(await call(token, 'targets')).toEqual([target, secretTarget]);
        const session = await call<{ sessionId: string }>(token, 'session_open', { targetId: secretTarget.id });
        expect(await observation(token, session.sessionId)).toHaveProperty('snapshotId');
        expect(await call(token, 'request_all_apps', { requestedAppId: secretTarget.appId })).toMatchObject({ alreadyGranted: true });
        expect(events.filter(e => e.event === 'grant_request')).toHaveLength(1);
      });

      it('shares a storage error and ignores a late answer after a denied or expired task', async () => {
        await runtime.control({ command: 'host_features', features: ['grant_request', 'grant_request_context'] });
        const { token, clientId } = await pair('Limited', true, limited);
        vi.spyOn(runtime.clients, 'grantAllApps').mockRejectedValueOnce(new CuError('unavailable', 'Could not save client authorization.'));
        const saved = Promise.all([1, 2].map(() => expect(call(token, 'request_all_apps')).rejects.toMatchObject({ code: 'unavailable' })));
        await runtime.control({ command: 'grant_allow', clientId, requestId: lastRequest().requestId });
        await saved;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const attempts = Promise.all(
          [1, 2].map(() => expect(call(token, 'request_all_apps')).rejects.toMatchObject({ code: 'permission_denied' })),
        );
        const expired = lastRequest().requestId;
        await vi.advanceTimersByTimeAsync(60_000);
        await attempts;
        await runtime.control({ command: 'grant_allow', clientId, requestId: expired });
        expect(await call(token, 'targets')).toEqual([target]);
        expect(events.filter(e => e.event === 'grant_request')).toHaveLength(2);
      });

      it('reports a denial, an expired request, a revoked client and a browser-only client', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await runtime.control({ command: 'host_features', features: ['grant_request'] });
        const { token, clientId } = await pair('Limited', true, limited);
        const denied = expect(call(token, 'request_all_apps')).rejects.toMatchObject({ code: 'permission_denied' });
        await vi.waitFor(() => lastRequest());
        await runtime.control({ command: 'grant_deny', clientId, requestId: lastRequest().requestId });
        await denied;
        const expired = call(token, 'request_all_apps');
        const expectation = expect(expired).rejects.toMatchObject({ code: 'permission_denied' });
        await vi.advanceTimersByTimeAsync(60_000);
        await expectation;
        const revoked = expect(call(token, 'request_all_apps')).rejects.toMatchObject({ code: 'unauthorized' });
        await vi.waitFor(() => expect(events.filter(event => event.event === 'grant_request')).toHaveLength(3));
        await runtime.control({ command: 'revoke', clientId });
        await revoked;
        vi.useRealTimers();
        const browser = await pair('Browser only', true, { appIds: [], browser: true, allApps: false });
        await expect(call(browser.token, 'request_all_apps')).rejects.toMatchObject({ code: 'permission_denied' });
      });
    });
  });
});
