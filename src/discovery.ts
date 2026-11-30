import { createHash } from 'node:crypto';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { object, parseConfig, UserError, errorMessage } from './json.js';
import type { Instance, Profile } from './types.js';

interface DefaultRootOptions {
  platform: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

/** 按探测顺序返回正式版、开发启动脚本和调试配置使用的目录 */
export function defaultRoots(options: DefaultRootOptions): [string, string, string] {
  const { platform, home, env } = options;
  const platformPath = platform === 'win32' ? path.win32 : path.posix;
  let appData: string;
  if (platform === 'win32') {
    appData = env.APPDATA || platformPath.join(home, 'AppData', 'Roaming');
  } else if (platform === 'darwin') {
    appData = platformPath.join(home, 'Library', 'Application Support');
  } else {
    appData = env.XDG_CONFIG_HOME || platformPath.join(home, '.config');
  }

  return [
    platformPath.join(appData, 'PinK'),
    platformPath.join(appData, 'pink-dev'),
    platformPath.join(home, '.pink-dev'),
  ];
}

/** 检查 PinK 是否已在该位置创建 User 目录
 *
 * 只有目录缺失时才继续探测，权限等访问错误交给调用方处理
 */
async function hasUserDirectory(root: string): Promise<boolean> {
  try {
    return (await stat(path.join(root, 'User'))).isDirectory();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/** 找到所有已初始化的默认数据目录 */
export async function findDefaultRoots(options: DefaultRootOptions): Promise<string[]> {
  const roots = new Set<string>();
  for (const root of defaultRoots(options)) {
    if (await hasUserDirectory(root)) roots.add(await canonicalRoot(root));
  }
  return [...roots];
}

export function instanceId(root: string): string {
  const canonical = process.platform === 'win32' ? root.toLowerCase() : root;
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export async function canonicalRoot(input: string): Promise<string> {
  const expanded = input.startsWith('~/') ? path.join(os.homedir(), input.slice(2)) : input;
  if (!path.isAbsolute(expanded)) throw new UserError('请输入 PinK 数据目录的绝对路径');
  let root = await realpath(expanded).catch(() => {
    throw new UserError('数据目录不存在');
  });
  if (path.basename(root) === 'User') root = path.dirname(root);
  if (!await hasUserDirectory(root)) {
    throw new UserError('该目录下没有 User 文件夹，请选择 PinK 的用户数据目录');
  }
  return root;
}

/** 解析 Profile 的本地目录
 *
 * 仅接受当前实例 profiles 目录内的位置，其他位置返回 undefined。
 */
export function profileLocation(userDir: string, location: unknown): string | undefined {
  let candidate: string;
  if (typeof location === 'string') {
    if (location.startsWith('file:')) {
      candidate = fileURLToPath(location);
    } else if (path.isAbsolute(location)) {
      candidate = location;
    } else {
      candidate = path.join(userDir, 'profiles', location);
    }
  } else if (object(location)) {
    if (typeof location.scheme === 'string' && location.scheme !== 'file') return;
    if (typeof location.fsPath === 'string') {
      candidate = location.fsPath;
    } else if (typeof location.path === 'string') {
      candidate = location.path;
      if (process.platform === 'win32' && /^\/[a-z]:/i.test(candidate)) candidate = candidate.slice(1);
    } else {
      return;
    }
  } else {
    return;
  }

  const base = path.join(userDir, 'profiles');
  const relative = path.relative(base, path.resolve(candidate));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
  return path.resolve(candidate);
}

export async function inspectInstance(root: string): Promise<Instance> {
  const userDir = path.join(root, 'User');
  const profiles: Profile[] = [{
    id: 'default', name: '默认 Profile',
    modelsPath: path.join(userDir, 'chatLanguageModels.json'),
    settingsPath: path.join(userDir, 'settings.json'),
    mcpPath: path.join(userDir, 'mcp.json'),
    inheritsModels: false,
  }];
  const instance: Instance = { id: instanceId(root), root, name: 'PinK', profiles };
  try {
    const file = path.join(userDir, 'globalStorage', 'storage.json');
    const content = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    });
    const storage = parseConfig(content, 'Profile 登记信息');
    const entries = object(storage) && Array.isArray(storage.userDataProfiles)
      ? storage.userDataProfiles : [];
    for (const entry of entries) {
      if (!object(entry)) continue;
      const directory = profileLocation(userDir, entry.location);
      if (!directory) continue;
      const exists = await access(directory).then(() => true, () => false);
      if (!exists) continue;

      const flags = object(entry.useDefaultFlags) ? entry.useDefaultFlags : {};
      const id = path.basename(directory);
      if (profiles.some(profile => profile.id === id)) continue;
      profiles.push({
        id,
        name: typeof entry.name === 'string' ? entry.name : id,
        modelsPath: path.join(flags.languageModels ? userDir : directory, 'chatLanguageModels.json'),
        settingsPath: path.join(flags.settings ? userDir : directory, 'settings.json'),
        mcpPath: path.join(flags.mcp ? userDir : directory, 'mcp.json'),
        inheritsModels: flags.languageModels === true,
      });
    }
  } catch (error) {
    instance.error = errorMessage(error);
  }
  return instance;
}

export async function discover(roots: string[]): Promise<Instance[]> {
  const found = new Map<string, Instance>();
  for (const candidate of roots) {
    try {
      const root = await canonicalRoot(candidate);
      const instance = await inspectInstance(root);
      found.set(instance.id, instance);
    } catch (error) {
      found.set(instanceId(candidate), {
        id: instanceId(candidate), name: 'PinK', root: candidate,
        profiles: [], error: errorMessage(error),
      });
    }
  }
  return [...found.values()];
}
