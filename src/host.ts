import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CuaBackend, connectWindowsWorker } from './backends/cua.js';
import { BrowserBackend } from './backends/browser.js';
import { credentialDir, dataDir } from './paths.js';
import { Runtime } from './runtime.js';
import { bundledMacHost, bundledWindowsHost } from './runtime-client.js';
import { createNativeHelper, type NativeHelper } from './native-helper.js';
import { listenIpc } from './ipc.js';
import { listenHttp } from './mcp.js';
import { hostCommandSchema } from './schema.js';
import type { HostEvent } from './contracts.js';
import { errorResult } from './contracts.js';
import { z } from 'zod';

const { values } = parseArgs({
  // Windows imports this entrypoint through --eval after Job assignment; Node's
  // default eval argument offset would incorrectly include the host.js path.
  args: process.argv.slice(2),
  options: {
    socket: { type: 'string' },
    'driver-socket': { type: 'string' },
    'driver-binary': { type: 'string' },
    windows: { type: 'boolean' },
    'data-dir': { type: 'string' },
  },
});
if (
  !values['data-dir'] ||
  (values.windows ? process.platform !== 'win32' || !values['driver-binary'] : !values.socket || !values['driver-socket'])
) {
  throw new Error('Launch this worker from the Computer Use host.');
}
// 两端宿主都依据 decision_finished 撤回已过期或已处理的审批弹窗。
const emit = (event: HostEvent): void => {
  process.stdout.write(JSON.stringify(event) + '\n');
};
// 截图文字识别、剪贴板会话和输入空闲时间由同包宿主的辅助模式提供。只信任已校验的完整包布局；
// 源码运行或布局不符时这些功能报告不可用，其余功能不受影响。
async function locateNativeHelper(): Promise<NativeHelper | undefined> {
  try {
    const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
    const module = join(runtimeDirectory, 'runtime-client.js');
    const entrypoint = join(runtimeDirectory, 'cli.js');
    const host = values.windows
      ? await bundledWindowsHost(module, entrypoint, process.execPath)
      : await bundledMacHost(module, entrypoint, process.execPath);
    return createNativeHelper(host, values.windows ? 'win32' : 'darwin');
  } catch {
    return undefined;
  }
}
const native = await locateNativeHelper();
const desktop = values.windows
  ? new CuaBackend(values['driver-binary']!, connectWindowsWorker, 'win32', undefined, native)
  : new CuaBackend(values['driver-socket']!, undefined, undefined, undefined, native);
const runtime = new Runtime({
  dataDir: values['data-dir'],
  ...(relative(dataDir, values['data-dir']) === '' ? { credentialsDir: credentialDir } : {}),
  backends: [desktop, new BrowserBackend(values['data-dir'])],
  emit,
  ...(native ? { recognizeText: (image, signal) => native.recognizeText(image, signal) } : {}),
});
const rpcRequest = z
  .object({
    command: z.literal('rpc_request'),
    id: z.string().min(1).max(100),
    token: z.string().max(512).optional(),
    method: z.string().min(1).max(80),
    params: z.unknown(),
  })
  .strict();
let http: Awaited<ReturnType<typeof listenHttp>> | undefined;
let ipc: Awaited<ReturnType<typeof listenIpc>> | undefined;
let closing = false;
async function close(): Promise<void> {
  if (closing) return;
  closing = true;
  const watchdog = setTimeout(() => process.exit(1), 1500);
  await Promise.allSettled([runtime.close(), http?.close(), ipc?.close()]);
  clearTimeout(watchdog);
  process.exit(0);
}
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());
process.on('uncaughtException', () => {
  emit({ event: 'fatal', message: 'Runtime failed. Restart from the local app.' });
  void close();
});
process.on('unhandledRejection', () => {
  emit({ event: 'fatal', message: 'Runtime operation failed. Restart from the local app.' });
  void close();
});
try {
  await runtime.start();
  if (!values.windows) ipc = await listenIpc(values.socket!, runtime);
  const control = createInterface({ input: process.stdin });
  let commands = Promise.resolve();
  const controlFailed = () => {
    emit({ event: 'fatal', message: 'Host control channel failed.' });
    void close();
  };
  control.on('line', line => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      emit({ event: 'fatal', message: 'Host control channel sent malformed JSON.' });
      void close();
      return;
    }
    if (values.windows && rpcRequest.safeParse(message).success) {
      const request = rpcRequest.parse(message);
      // RPC calls run independently: a pending pair or foreground decision must
      // not block the host's approval command behind it.
      void runtime
        .call(request.token, request.method, request.params)
        .then(result => emit({ event: 'rpc_response', id: request.id, result }))
        .catch(error => emit({ event: 'rpc_response', id: request.id, error: errorResult(error) }));
      return;
    }
    const result = hostCommandSchema.safeParse(message);
    if (!result.success) {
      controlFailed();
      return;
    }
    const command = result.data;
    if (command.command !== 'http_enable' && command.command !== 'http_disable') {
      // Revocation and stop must reach Runtime while a grant is being saved.
      // ClientStore serializes persistence; only listener changes need this queue.
      void runtime.control(command).catch(controlFailed);
      return;
    }
    commands = commands
      .then(async () => {
        if (command.command === 'http_enable' && !http) {
          try {
            http = await listenHttp(runtime, token => runtime.authenticate(token));
            emit({ event: 'status', message: `Local MCP: http://127.0.0.1:${http.port}/mcp` });
          } catch {
            emit({ event: 'status', message: 'HTTP listener could not start; check port 47631.' });
          }
        } else if (command.command === 'http_disable' && http) {
          await http.close();
          http = undefined;
        }
      })
      .catch(controlFailed);
  });
  control.on('close', () => void close());
  emit({ event: 'ready' });
  // 系统第一次为本 App 识别文字时要在本机编译模型（约 1 分钟）；启动后在后台先做一次，Agent 用到时就不必等。
  native?.warmUp();
} catch {
  emit({ event: 'fatal', message: 'Runtime startup failed. Check private sockets, driver and local state.' });
  await close();
}
