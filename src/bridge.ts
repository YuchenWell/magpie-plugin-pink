import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ConnectionManager, imageMcpServer } from './connections.js';
import { canonicalRoot, findDefaultRoots, inspectInstance } from './discovery.js';
import { catalogFromControl } from './gateway.js';
import { editJson, errorMessage, object, UserError } from './json.js';
import { digest, pluginEnabled, stateDirectory } from './runtime.js';
import { readOptional, replaceFile, StateStore } from './store.js';
import type { BridgeStatus, Catalog, Connection, Launch } from './types.js';

export class Bridge {
  readonly directory: string;
  readonly control: string;
  readonly statusPath: string;
  private readonly store: StateStore;
  private readonly manager: ConnectionManager;
  private catalog?: Catalog;

  constructor(readonly launch: Launch) {
    this.directory = stateDirectory(launch.home);
    this.control = path.join(this.directory, 'control.json');
    this.statusPath = path.join(this.directory, 'status.json');
    this.store = new StateStore(this.directory);
    this.manager = new ConnectionManager(this.store, async () => {
      if (!this.catalog) throw new UserError('尚未收到 Magpie 模型目录');
      return this.catalog;
    }, { magpieCommand: launch.magpieCommand });
  }

  async status(): Promise<BridgeStatus> {
    const text = await readOptional(this.statusPath);
    if (!text) return { state: 'idle', updatedAt: '' };
    return JSON.parse(text) as BridgeStatus;
  }

  private async publish(status: Omit<BridgeStatus, 'updatedAt'>): Promise<void> {
    const previous = await this.status();
    if (digest({ ...previous, updatedAt: '' }) === digest({ ...status, updatedAt: '' })) return;

    const updated = { ...status, updatedAt: new Date().toISOString() };
    await replaceFile(this.statusPath, JSON.stringify(updated, null, 2));
  }

  /** 解析要同步的用户数据目录及其中选定的 Profile */
  private async targets(connections: Connection[]) {
    const { userDataDir, profileIds } = this.launch.options;
    const roots = userDataDir === undefined
      ? await findDefaultRoots({
        platform: process.platform, home: this.launch.home, env: process.env,
      })
      : [await canonicalRoot(userDataDir)];

    if (userDataDir === undefined) {
      for (const connection of connections) {
        if (!roots.includes(connection.root)) roots.push(await canonicalRoot(connection.root));
      }
    }
    if (!roots.length) {
      throw new UserError('找不到 PinK 用户数据目录，请先启动一次 PinK 或设置 userDataDir');
    }

    const instances = await Promise.all([...new Set(roots)].map(inspectInstance));
    for (const instance of instances) {
      if (instance.error) throw new UserError(`${instance.root}：${instance.error}`);
    }

    // Profile ID 只在各自的数据目录内有效，可通过同一组 ID 选择多个目录中的 Profile
    const requested = new Set(profileIds);
    const targets = instances.map(instance => ({
      instance,
      profileIds: instance.profiles
        .filter(profile => !profileIds || requested.has(profile.id))
        .map(profile => profile.id),
    }));
    if (profileIds && [...requested].some(id => !targets.some(target => target.profileIds.includes(id)))) {
      throw new UserError('找不到指定的 Profile，请核对 profileIds');
    }
    const selected = targets.filter(target => target.profileIds.length);
    if (!selected.length) throw new UserError('请至少选择一个 Profile');
    return selected;
  }

  /** 找到用户数据目录后创建检测标记，让原生 Agent 列表显示 PinK */
  async initialize(): Promise<void> {
    await this.manager.initialize();
    const { connections } = await this.store.read();
    const targets = await this.targets(connections);
    await mkdir(path.join(this.directory, 'detected'), { recursive: true, mode: 0o700 });

    // 不覆盖 Magpie 正在管理的控制文件
    if (await readOptional(this.control) === null) {
      await replaceFile(this.control, '{}\n');
    }
    const roots = connections.length
      ? connections.map(connection => connection.root)
      : targets.map(target => target.instance.root);
    return this.publish({ ...(await this.status()), root: roots[0], roots });
  }

  async restore(): Promise<string[]> {
    const conflicts: string[] = [];
    const { connections } = await this.store.read();
    for (const connection of connections) {
      try {
        conflicts.push(...await this.manager.disconnect(connection.id));
      } catch (error) {
        conflicts.push(`${connection.root}：${errorMessage(error)}`);
      }
    }
    await this.publish({
      state: conflicts.length ? 'error' : 'disconnected',
      ...(conflicts.length ? { error: conflicts.join('\n') } : {}),
    });
    return conflicts;
  }

  /** 将原生 Agent 选择同步到 PinK 配置
   *
   * 应用失败时回退到最近成功的模型，并返回该模型是否存在；断开分支返回 false。
   */
  async reconcile(): Promise<boolean> {
    const enabled = await pluginEnabled(this.launch);
    if (!enabled) {
      await this.restore();
      return false;
    }

    const before = await readOptional(this.control);
    const current: unknown = JSON.parse(before ?? '{}');
    if (!object(current)) throw new UserError('Agent 控制文件格式无效');
    const selected = typeof current.model === 'string' ? current.model : '';
    const wantsConnection = selected.startsWith('magpie/')
      && typeof current.key === 'string' && !!current.key;
    const status = await this.status();
    const controlDigest = digest(before);

    if (!wantsConnection) {
      if (status.failedControl === controlDigest) return false;
      await this.restore();
      return false;
    }
    if (status.failedControl === controlDigest) return !!status.appliedModel;

    try {
      this.catalog = catalogFromControl(current);
      const model = selected.slice('magpie/'.length);
      if (!this.catalog.models.some(item => item.id === model)) throw new UserError('所选模型不在目录中');
      const { connections } = await this.store.read();
      const targets = await this.targets(connections);
      const desired = digest([
        model, this.catalog, imageMcpServer(this.catalog.baseUrl, this.launch.magpieCommand),
        targets.map(({ instance, profileIds }) => [
          instance.root, instance.profiles.filter(profile => profileIds.includes(profile.id))
            .map(profile => [profile.id, profile.mcpPath]),
        ]),
      ]);
      if (status.state === 'connected' && status.appliedDigest === desired
        && connections.length === targets.length) return true;

      const connectedIds = new Set(connections.map(connection => connection.id));
      const modelChanged = status.appliedModel !== selected;
      await this.manager.connectAll(targets.map(target => ({
        ...target,
        defaultModelId: modelChanged || !connectedIds.has(target.instance.id) ? model : undefined,
      })), {
        preserveScope: true,
        includeNewProfiles: this.launch.options.profileIds === undefined,
      });
      const roots = targets.map(target => target.instance.root);
      await this.publish({
        state: 'connected', root: roots[0], roots, appliedModel: selected, appliedDigest: desired,
      });
      return true;
    } catch (error) {
      // 失败时原生列表退回上次成功的模型，不把新选择长期显示为已应用
      if (before !== null && await readOptional(this.control) === before) {
        await replaceFile(this.control, editJson(before, ['model'], status.appliedModel));
      }
      await this.publish({
        ...status, state: 'error', error: errorMessage(error),
        failedControl: digest(await readOptional(this.control)),
      });
      return !!status.appliedModel;
    }
  }

  async report(error: unknown): Promise<void> {
    await this.publish({ ...(await this.status()), state: 'error', error: errorMessage(error) });
  }
}
