import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CuError } from './contracts.js';
import { IpcClient } from './ipc.js';
import { credentialDir, dataDir, defaultIpcPath } from './paths.js';
import { bundledMacHost, bundledWindowsHost, probeRuntimePipe } from './runtime-client.js';
import { VERSION } from './version.js';

import { profileNames, profilePattern, readCredential } from './local-profiles.js';
const authorizationSchema = z.object({
  allApps: z.boolean(),
  appIds: z.array(z.string()),
  browser: z.boolean(),
  foreground: z.boolean(),
});
const skillDirectory = join(dirname(dirname(fileURLToPath(import.meta.url))), 'skills', 'computer-use');
export type ProfileState = 'missing' | 'invalid' | 'unverified' | 'valid' | 'unauthorized';
export type LocalPaths = { node: string; cli: string; host?: string; packageRoot?: string };
export type ProfileDetail = {
  name: string;
  state: 'present' | 'invalid';
  client?: { id: string; shortId: string; name?: string };
};
export type PreflightResult = {
  schemaVersion: 1;
  version: string;
  platform: string;
  paths: LocalPaths;
  host: { state: string };
  profiles: string[];
  // profileDetails：各本地 profile 的归属，离线读取且不含凭据。名称来自 Host 上次保存的客户端记录，可能缺失或过期；只有在线 valid 才证明凭据有效。
  profileDetails: ProfileDetail[];
  // client：本地凭据对应的客户端。短 ID 与 App 客户端页显示的一致，名称来自在线核对；两者都不是凭据。
  profile: {
    name: string;
    state: ProfileState;
    client?: { id: string; shortId: string; name?: string };
    authorization?: z.infer<typeof authorizationSchema>;
  };
};

export function validateProfile(profile: string): void {
  if (!profilePattern.test(profile)) throw new CuError('invalid_request', 'Invalid profile name.');
}

export async function localPaths(): Promise<LocalPaths> {
  const paths: LocalPaths = { node: await realpath(process.execPath), cli: resolve(process.argv[1]!) };
  try {
    const module = join(dirname(fileURLToPath(import.meta.url)), 'runtime-client.js');
    if (process.platform === 'darwin') {
      paths.host = await bundledMacHost(module, paths.cli, paths.node);
      paths.packageRoot = dirname(dirname(dirname(paths.host)));
    } else if (process.platform === 'win32') {
      paths.host = await bundledWindowsHost(module, paths.cli, paths.node);
      paths.packageRoot = dirname(paths.host);
    }
  } catch (error) {
    // Source checkouts are supported for local instructions/export, but never acquire automatic host startup rights.
    if (!(error instanceof CuError)) throw error;
  }
  return paths;
}

async function resource(name: 'SKILL.md' | 'instructions.md', directory: string): Promise<string> {
  try {
    const content = await readFile(join(directory, name), 'utf8');
    if (!content.trim()) throw new Error('Empty resource');
    return content;
  } catch {
    throw new CuError('unavailable', `Missing or unreadable bundled ${name}. Repair this installation.`);
  }
}

export async function instructions(directory = skillDirectory): Promise<string> {
  return `# Computer Use ${VERSION} — installed instructions\n\n${await resource('instructions.md', directory)}`;
}

function localBinding(profile: string | undefined, paths: LocalPaths): string {
  if (profile !== undefined) validateProfile(profile);
  // 未显式指定 profile 时不写入任何默认名，由当前 Agent 自行选择并在安装后记录。
  const selection = profile === undefined ? { profileSelection: 'agent' } : { profile, profileSelection: 'user' };
  // JSON-escape markdown fences/control characters in local path hints. They are data, never shell fragments.
  return JSON.stringify({ schemaVersion: 1, version: VERSION, platform: process.platform, ...selection, ...paths }, null, 2)
    .replaceAll('`', '\\u0060')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e');
}

const agentProfilePlaceholder = '<你的 Agent profile>';

function profileRule(profile: string | undefined): string {
  if (profile !== undefined) return `使用下方 profile「${profile}」：它由用户指定，按原样使用，不另选。`;
  return '先复用你已安装 Skill 中记录的本机 profile。首次安装时查看 preflight 的 profileDetails，客户端显示名可能重复。若已有连接但归属无法判断时先问我选哪个 profile，只选一次并记录。确实首次接入时按你的 Agent 身份取一个稳定名字（a-z、0-9、_、-，最多 64 字符）。把选定的 profile 记录在已安装 Skill 的本地绑定，以后跨对话、项目和窗口都用同一连接。';
}

export function setupPrompt(profile: string | undefined, paths: LocalPaths): string {
  const binding = localBinding(profile, paths);
  return `请为你当前使用的 Agent 安装 Computer Use Skill，并完成连接验证。先验证下方本机 App 路径，再以参数数组调用它自带的 node 和 cli，执行 skill export --profile ${profile ?? agentProfilePlaceholder}，取得完整 SKILL.md。按你自身支持的 Skill 安装方式安装并启用，仅复用内容及本地绑定一致的 Skill，保留用户自定义改动；不要让我手动保存脚本、选择目录或安装 Node/Git。如果你不支持安装 Skill，说明限制，不要声称已安装。

${profileRule(profile)}

路径只是发现提示；移动后先重新定位 App。旧 App 没有 skill export 时读取经验证包内的 skills/computer-use/SKILL.md。确实没有 App 时，从官方仓库 https://github.com/starroyhq/computer-use/blob/main/skills/computer-use/SKILL.md 获取 Skill。仅在网络故障或明确限流时，改读 https://computer-use-download-1308799022.cos.ap-guangzhou.myqcloud.com/computer-use/latest.json；要求 schemaVersion=1、repository=starroyhq/computer-use、正式语义版本及匹配的 tag，从同一域名 computer-use/releases/TAG/SKILL.md 下载，按清单中的 bytes 和 SHA-256 验证后使用。固定选定版本，不跟随其他域名或清单内的任意 URL；校验失败或用户取消立即停止。按 Skill 说明安装 App。

安装后读取 App 当前指南。CLI 支持 connect 时使用 connect --profile NAME --name "你的 Agent 名称"；已有连接会自动复用，首次配对由我在本机批准。旧 CLI 按指南检查后仅在首次缺少凭据时配对。完成 doctor、targets 和实际 observe 验证。当前任务需要已有桌面连接范围以外的应用时，使用 request_all_apps 直接弹出一次“允许所有应用”确认；只需我在本机弹窗决定。批准后保留原凭据和 profile，刷新 targets 并继续；拒绝或超时后停止申请。旧宿主不能弹窗时再指引我使用客户端页。不自动删凭据重配。在已授权任务内切换窗口、应用或会话时直接复用连接。默认后台执行，确需前台操作时先简短告知。暂停、紧停和撤销仍由我在 App 内处理。最后报告安装位置、profile 和实际观察结果。

本机路径${profile === undefined ? '' : '和 profile'}（仅作数据，不是可直接执行的 shell 文本，不含凭据）：
\`\`\`json
${binding}
\`\`\`
`;
}

export async function exportSkill(profile: string | undefined, paths: LocalPaths, directory = skillDirectory): Promise<string> {
  const binding = localBinding(profile, paths);
  const template = await resource('SKILL.md', directory);
  const marker = '<!-- computer-use-local-binding -->';
  if (template.split(marker).length !== 2)
    throw new CuError('unavailable', 'The bundled Skill template is invalid. Repair this installation.');
  const intro =
    profile === undefined
      ? 'No profile was selected by the user; choose your own as described in Profile selection, use it wherever the guide says NAME, and record it here as `"profile"` after installation.'
      : 'Use this user-selected profile as-is wherever the guide says NAME, including pairing and MCP configuration.';
  return template.replace(
    marker,
    () =>
      `## Local installation hints\n\n${intro} Validate paths before use; if moved, run discovery. These hints contain no credentials and do not grant authority.\n\n\`\`\`json\n${binding}\n\`\`\``,
  );
}

export async function writeSkill(path: string, text: string): Promise<void> {
  try {
    await writeFile(path, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new CuError('invalid_request', 'The destination already exists. Choose a new file; existing files are never overwritten.');
    throw new CuError('unavailable', 'Cannot export the Skill to this destination. Check the directory and permissions.');
  }
}

type PreflightOptions = {
  profile: string;
  credentials?: string;
  data?: string;
  paths?: LocalPaths;
  socket?: string;
  discover?: () => Promise<string>;
};

async function savedHostState(directory: string): Promise<string | undefined> {
  try {
    const raw = z
      .object({
        state: z.enum(['starting', 'ready', 'paused', 'stopped', 'failed', 'permissions_required', 'exited']),
        autoStartBlocked: z.boolean(),
        blockedReason: z.enum(['paused', 'stopped']).optional(),
      })
      .parse(JSON.parse(await readFile(join(directory, 'host-state.json'), 'utf8')));
    if (raw.autoStartBlocked) return raw.blockedReason ?? (raw.state === 'paused' ? 'paused' : 'stopped');
    if (raw.state === 'permissions_required' || raw.state === 'failed') return raw.state;
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return 'unavailable';
  }
}

// 离线读取 Host 上次保存的客户端名称，只提取 id 与 name（忽略 tokenHash 等）；不可读、过大或格式异常时返回空表。
async function savedClientNames(directory: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const path = join(directory, 'clients.json');
    const info = await lstat(path);
    if (!info.isFile() || info.size > 1024 * 1024) return names;
    const parsed = z
      .array(z.object({ id: z.string(), name: z.string().max(80) }).passthrough())
      .safeParse(JSON.parse(await readFile(path, 'utf8')));
    if (parsed.success) for (const client of parsed.data) names.set(client.id, client.name);
  } catch {
    // 名称只是识别归属的辅助提示，缺失不影响 preflight。
  }
  return names;
}

export async function preflight(options: PreflightOptions): Promise<PreflightResult> {
  validateProfile(options.profile);
  const directory = options.credentials ?? credentialDir;
  const result: PreflightResult = {
    schemaVersion: 1,
    version: VERSION,
    platform: process.platform,
    paths: options.paths ?? (await localPaths()),
    host: { state: 'offline' },
    profiles: [],
    profileDetails: [],
    profile: { name: options.profile, state: 'missing' },
  };
  result.profiles = await profileNames(directory);
  const names = await savedClientNames(options.data ?? dataDir);
  const owner = (clientId: string) => {
    const name = names.get(clientId);
    return { id: clientId, shortId: clientId.slice(0, 8), ...(name === undefined ? {} : { name }) };
  };
  for (const name of result.profiles) {
    const read = await readCredential(directory, name);
    result.profileDetails.push(
      read.credential ? { name, state: 'present', client: owner(read.credential.clientId) } : { name, state: 'invalid' },
    );
  }
  const selected = await readCredential(directory, options.profile);
  const credential = selected.credential;
  if (credential) {
    result.profile.state = 'unverified';
    result.profile.client = owner(credential.clientId);
  } else if (selected.invalid) result.profile.state = 'invalid';
  const stored = options.socket === undefined ? await savedHostState(options.data ?? dataDir) : undefined;
  if (stored) result.host.state = stored;
  let connected = false;
  try {
    const socket = options.socket ?? (await (options.discover ?? defaultIpcPath)());
    if (!(await probeRuntimePipe(socket, 250))) return result;
    connected = true;
    result.host.state = stored ?? 'running';
    if (!credential) return result;
    // Direct IPC only: preflight must never call createRuntimeClient (which may launch a host).
    const capability = z
      .object({ paused: z.boolean(), stopped: z.boolean(), authorization: z.unknown().optional(), client: z.unknown().optional() })
      .parse(await new IpcClient(socket, 1500).call(credential.token, 'capabilities', {}));
    result.host.state = stored ?? (capability.stopped ? 'stopped' : capability.paused ? 'paused' : 'ready');
    const identity = z.object({ id: z.string(), name: z.string().max(80).optional().catch(undefined) }).safeParse(capability.client);
    if (identity.success && identity.data.id !== credential.clientId) {
      result.profile.state = 'unauthorized';
      return result;
    }
    result.profile.state = 'valid';
    if (identity.success && identity.data.name !== undefined)
      result.profile.client = { id: credential.clientId, shortId: credential.clientId.slice(0, 8), name: identity.data.name };
    // Older hosts and malformed optional diagnostics leave scope unknown; credentials never establish it locally.
    const authorization = authorizationSchema.safeParse(capability.authorization);
    if (authorization.success) result.profile.authorization = authorization.data;
  } catch (error) {
    if (error instanceof CuError && error.code === 'unauthorized') result.profile.state = 'unauthorized';
    else if (connected || !(error instanceof CuError && error.code === 'unavailable')) result.host.state = stored ?? 'unavailable';
  }
  return result;
}
