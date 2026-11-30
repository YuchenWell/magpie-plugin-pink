import { afterEach, expect, it } from 'vitest';
import { mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalRoot, defaultRoots, inspectInstance, profileLocation } from '../src/discovery.js';
import { fixture } from './helpers.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(p => rm(p, { recursive: true, force: true })));
});

it('三个平台按正式版、开发脚本、调试配置的顺序探测，并尊重 XDG 和 APPDATA', () => {
  expect(defaultRoots({ platform: 'darwin', home: '/home/me', env: {} })).toEqual([
    '/home/me/Library/Application Support/PinK',
    '/home/me/Library/Application Support/pink-dev',
    '/home/me/.pink-dev',
  ]);
  expect(defaultRoots({ platform: 'linux', home: '/home/me', env: {} })).toEqual([
    '/home/me/.config/PinK', '/home/me/.config/pink-dev', '/home/me/.pink-dev',
  ]);
  expect(defaultRoots({ platform: 'linux', home: '/home/me', env: { XDG_CONFIG_HOME: '/custom' } }))
    .toEqual(['/custom/PinK', '/custom/pink-dev', '/home/me/.pink-dev']);
  const home = 'C:\\Users\\me';
  expect(defaultRoots({ platform: 'win32', home, env: {} })).toEqual([
    'C:\\Users\\me\\AppData\\Roaming\\PinK',
    'C:\\Users\\me\\AppData\\Roaming\\pink-dev',
    'C:\\Users\\me\\.pink-dev',
  ]);
  expect(defaultRoots({ platform: 'win32', home, env: { APPDATA: 'D:\\Config' } }))
    .toEqual(['D:\\Config\\PinK', 'D:\\Config\\pink-dev', 'C:\\Users\\me\\.pink-dev']);
});

it('不允许 Profile 登记信息越过 profiles 目录', () => {
  const user = path.resolve('data', 'User');
  expect(profileLocation(user, '../../other')).toBeUndefined();
  expect(profileLocation(user, { scheme: 'vscode-remote', path: '/server/path' })).toBeUndefined();
  expect(profileLocation(user, 'work')).toBe(path.join(user, 'profiles', 'work'));
});

it('读取 Profile 继承标记，并忽略已删除的目录', async () => {
  const f = await fixture();
  directories.push(f.directory);
  await mkdir(path.join(f.user, 'profiles', 'work'), { recursive: true });
  await f.writeProfiles([
    { name: '工作', location: 'work', useDefaultFlags: { settings: true } },
    { name: '已删除', location: 'gone' },
  ]);
  const instance = await inspectInstance(f.root);
  expect(instance.profiles).toHaveLength(2);
  expect(instance.profiles[1]).toMatchObject({
    name: '工作', settingsPath: f.settings,
    modelsPath: path.join(f.user, 'profiles', 'work', 'chatLanguageModels.json'),
  });
});

it('允许显式指定 pink-dev 或其 User 目录', async () => {
  const f = await fixture();
  directories.push(f.directory);
  const dev = path.join(f.directory, 'pink-dev');
  const user = path.join(dev, 'User');
  await mkdir(user, { recursive: true });
  const root = await realpath(dev);
  await expect(canonicalRoot(dev)).resolves.toBe(root);
  await expect(canonicalRoot(user)).resolves.toBe(root);
});
