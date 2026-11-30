import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';
import { defaultRoots } from '../src/discovery.js';
import { agent, connect } from '../src/pink.agent.js';
import { digest, pluginEnabled } from '../src/runtime.js';
import { parseConfig } from '../src/json.js';
import { catalogFromControl } from '../src/gateway.js';
import { fixture } from './helpers.js';
import type { Launch } from '../src/types.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const f = await fixture();
  directories.push(f.directory);
  const configDir = path.join(f.directory, 'magpie');
  await mkdir(configDir);
  const launch: Launch = {
    home: f.directory, configDir, packageRoot: f.directory,
    workerPath: '', generation: 'test', parentPid: process.pid,
    options: { userDataDir: f.root },
  };
  const plugins = path.join(configDir, 'plugins.json');
  await writeFile(plugins, JSON.stringify({ plugins: [{ spec: f.directory }] }));
  const bridge = new Bridge(launch);
  await bridge.initialize();
  const choose = async (id = 'example/model', models = ['example/model', 'example/other']) => {
    const catalog = models.map(id => ({ id, name: id, context: 200000, output: 8192, images: true }));
    await writeFile(bridge.control, JSON.stringify({
      model: 'magpie/' + id,
      ...connect({
        gateway: { v1: 'http://127.0.0.1:3425/v1', key: 'magpie-pink' },
        model: { id },
        models: catalog,
      }),
    }));
  };
  return { ...f, launch, plugins, bridge, choose };
}

it('Agent 声明使用原生列表与自己的控制文件，不声明页面或共享 User-Agent', () => {
  expect(agent.id).toBe('pink');
  expect(agent.prefix).toBe('magpie/');
  expect(agent).not.toHaveProperty('ua');
  expect(agent).not.toHaveProperty('page');
});

it('原生选择同步模型与默认值，断开后恢复', async () => {
  const f = await setup();
  await writeFile(f.settings, '{"chat.defaultModel":"original"}\n');
  await f.choose();
  expect(await f.bridge.reconcile()).toBe(true);
  expect(parseConfig(await readFile(f.settings, 'utf8'), '')).toMatchObject({
    'chat.defaultModel': 'example/model',
  });
  expect(await readFile(f.models, 'utf8')).toContain('Bearer magpie-pink');
  expect(await readFile(f.mcp, 'utf8')).toContain('magpie-image');
  await f.choose('example/other');
  await f.bridge.reconcile();
  expect((await f.bridge.status()).appliedModel).toBe('magpie/example/other');
  await writeFile(f.bridge.control, '{}');
  expect(await f.bridge.reconcile()).toBe(false);
  expect(await readFile(f.settings, 'utf8')).toBe('{"chat.defaultModel":"original"}\n');
  expect(await readFile(f.models, 'utf8').catch(() => null)).toBeNull();
  await expect(readFile(f.mcp)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('升级已有连接时自动补上 MCP 配置', async () => {
  const f = await setup();
  await f.choose();
  await f.bridge.reconcile();
  const statePath = path.join(f.bridge.directory, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const connection = state.connections[0];
  delete connection.imageMcp;
  await writeFile(statePath, JSON.stringify(state));
  await rm(f.mcp);
  const control = JSON.parse(await readFile(f.bridge.control, 'utf8'));
  const status = await f.bridge.status();
  status.appliedDigest = digest([
    'example/model', catalogFromControl(control), [[connection.root, connection.profileIds]],
  ]);
  await writeFile(f.bridge.statusPath, JSON.stringify(status));

  const restarted = new Bridge(f.launch);
  expect(await restarted.reconcile()).toBe(true);
  expect(await readFile(f.mcp, 'utf8')).toContain('magpie-image');
});

function automaticTargets(launch: Launch) {
  vi.stubEnv('APPDATA', path.join(launch.home, 'AppData', 'Roaming'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(launch.home, '.config'));
  launch.options = {};
  return defaultRoots({ platform: process.platform, home: launch.home, env: process.env })
    .map(root => ({
      root,
      user: path.join(root, 'User'),
      models: path.join(root, 'User', 'chatLanguageModels.json'),
      settings: path.join(root, 'User', 'settings.json'),
    }));
}

it('已有正式版连接自动加入两个开发目录，断开后各自恢复', async () => {
  const f = await setup();
  const [release, ...development] = automaticTargets(f.launch);
  await mkdir(release!.user, { recursive: true });
  const original = '{"chat.defaultModel":"before-magpie"}\n';
  await writeFile(release!.settings, original);
  await f.choose();
  expect(await f.bridge.reconcile()).toBe(true);
  expect((await f.bridge.status()).roots).toEqual([await realpath(release!.root)]);

  for (const target of development) {
    await mkdir(target.user, { recursive: true });
    await writeFile(target.settings, original);
  }
  const profile = path.join(release!.user, 'profiles', 'new-profile');
  const profileModels = path.join(profile, 'chatLanguageModels.json');
  const storage = path.join(release!.user, 'globalStorage');
  await mkdir(profile, { recursive: true });
  await mkdir(storage);
  await writeFile(path.join(storage, 'storage.json'), JSON.stringify({
    userDataProfiles: [{ name: '新增 Profile', location: 'new-profile' }],
  }));

  const restarted = new Bridge(f.launch);
  await restarted.initialize();
  expect(await restarted.reconcile()).toBe(true);
  const targets = [release!, ...development];
  expect((await restarted.status()).roots).toEqual(await Promise.all(targets.map(t => realpath(t.root))));
  expect(await readFile(profileModels, 'utf8')).toContain('Magpie (PinK)');
  for (const target of targets) {
    expect(await readFile(target.models, 'utf8')).toContain('Magpie (PinK)');
    expect(JSON.parse(await readFile(target.settings, 'utf8'))['chat.defaultModel']).toBe('example/model');
  }

  await writeFile(restarted.control, '{}');
  expect(await restarted.reconcile()).toBe(false);
  await expect(readFile(profileModels)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const target of targets) {
    await expect(readFile(target.models)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(target.settings, 'utf8')).toBe(original);
  }
});

it('开发版配置损坏时，连接不会留下只写入正式版的配置', async () => {
  const f = await setup();
  const [release, dev] = automaticTargets(f.launch);
  await mkdir(release!.user, { recursive: true });
  await mkdir(dev!.user, { recursive: true });
  await writeFile(dev!.models, '[broken');
  await f.choose();
  expect(await f.bridge.reconcile()).toBe(false);
  await expect(readFile(release!.models)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(release!.settings)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(dev!.models, 'utf8')).toBe('[broken');
});

it('目录同步保留用户自己设置的默认模型', async () => {
  const f = await setup();
  await f.choose();
  await f.bridge.reconcile();
  await writeFile(f.settings, '{"chat.defaultModel":"user-choice"}');
  await f.choose('example/model', ['example/model', 'example/other', 'example/new']);
  await f.bridge.reconcile();
  expect(await readFile(f.models, 'utf8')).toContain('example/new');
  expect(await readFile(f.settings, 'utf8')).toContain('user-choice');
});

it('首次连接失败会撤回原生模型选择，显式重试可以恢复', async () => {
  const f = await setup();
  await writeFile(f.models, '[broken');
  await f.choose();
  expect(await f.bridge.reconcile()).toBe(false);
  expect((await f.bridge.status()).state).toBe('error');
  expect(JSON.parse(await readFile(f.bridge.control, 'utf8')).model).toBeUndefined();
  await f.bridge.reconcile();
  expect((await f.bridge.status()).state).toBe('error');
  await writeFile(f.models, '[]');
  await f.choose();
  expect(await f.bridge.reconcile()).toBe(true);
  expect((await f.bridge.status()).state).toBe('connected');
});

it('切换失败回退到上次成功模型，不覆盖 PinK 的手动更改', async () => {
  const f = await setup();
  await f.choose();
  await f.bridge.reconcile();
  const modified = '{"chat.defaultModel":"user-choice"}';
  await writeFile(f.settings, modified);
  await f.choose('example/other');
  await f.bridge.reconcile();
  expect(JSON.parse(await readFile(f.bridge.control, 'utf8')).model).toBe('magpie/example/model');
  expect(await readFile(f.settings, 'utf8')).toBe(modified);
  expect((await f.bridge.status()).state).toBe('error');
});

it('停用或移除插件时恢复，即使控制文件已经损坏', async () => {
  const f = await setup();
  await f.choose();
  await f.bridge.reconcile();
  await writeFile(f.bridge.control, '{bad');
  await writeFile(f.plugins, JSON.stringify({ plugins: [{ spec: f.directory, off: true }] }));
  expect(await f.bridge.reconcile()).toBe(false);
  expect(await readFile(f.models, 'utf8').catch(() => null)).toBeNull();
  await expect(readFile(f.mcp)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await f.bridge.status()).state).toBe('disconnected');
});

it('插件列表不可读时不视为卸载，不动已有配置', async () => {
  const f = await setup();
  await f.choose();
  await f.bridge.reconcile();
  const before = await readFile(f.models, 'utf8');
  await writeFile(f.plugins, '{bad');
  await expect(f.bridge.reconcile()).rejects.toThrow();
  expect(await readFile(f.models, 'utf8')).toBe(before);
});

it('支持带版本的 npm 安装标识', async () => {
  const f = await setup();
  await writeFile(f.plugins, JSON.stringify({ plugins: [{ spec: 'magpie-plugin-pink@0.1.0' }] }));
  expect(await pluginEnabled(f.launch)).toBe(true);
  await writeFile(f.plugins, JSON.stringify({ plugins: [] }));
  expect(await pluginEnabled(f.launch)).toBe(false);
});
