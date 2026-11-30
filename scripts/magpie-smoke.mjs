import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createProbe } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const root = path.resolve(process.env.PINK_PLUGIN_PACKAGE || process.cwd());
const binary = process.env.MAGPIE_BIN;
const bun = process.env.MAGPIE_BUN;
if (!binary || !bun) throw new Error('请设置 MAGPIE_BIN 和 MAGPIE_BUN，指向官方 Magpie 与其 Bun');
const home = await mkdtemp(path.join(os.tmpdir(), 'pink-official-magpie-'));
const configDir = path.join(home, '.config', 'magpie');
const stateDir = path.join(home, '.config', 'magpie-pink');
let userDataDir;
if (process.platform === 'darwin') {
  userDataDir = path.join(home, 'Library', 'Application Support', 'PinK');
} else if (process.platform === 'win32') {
  userDataDir = path.join(home, 'AppData', 'PinK');
} else {
  userDataDir = path.join(home, '.config', 'PinK');
}
const user = path.join(userDataDir, 'User');
const models = path.join(user, 'chatLanguageModels.json');
const settings = path.join(user, 'settings.json');
const mcp = path.join(user, 'mcp.json');
const original = '{"chat.defaultModel":"original"}\n';
const devUser = path.join(path.dirname(userDataDir), 'pink-dev', 'User');
const devModels = path.join(devUser, 'chatLanguageModels.json');
const devSettings = path.join(devUser, 'settings.json');
const devMcp = path.join(devUser, 'mcp.json');
const devOriginal = '{"chat.defaultModel":"dev-original"}\n';
const providerId = 'pink-check-' + randomBytes(4).toString('hex');
const imageModel = 'gpt-image-1';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr3sAAAAASUVORK5CYII=';
const env = {
  ...process.env, HOME: home, USERPROFILE: home,
  APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'LocalAppData'),
  XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
  MAGPIE_BUN: bun,
  PATH: [path.dirname(binary), process.env.PATH].join(path.delimiter),
};
delete env.MAGPIE_ADDR;

async function freePort() {
  const probe = createProbe().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

const gatewayPort = await freePort();
const webPort = await freePort();
const endpoint = `http://127.0.0.1:${gatewayPort}`;
let drawingModel;
const upstream = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.url === '/v1/images/generations') {
    drawingModel = JSON.parse(Buffer.concat(chunks)).model;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [{ b64_json: image }] }));
    return;
  }
  const data = request.method === 'POST' ? {
    id: 'pink-plugin-fixture', object: 'chat.completion', model: 'two',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'PINK_PLUGIN_OK' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 },
  } : { data: [{ id: 'one' }, { id: 'two' }, { id: imageModel }] };
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(data));
}).listen(0, '127.0.0.1');
await once(upstream, 'listening');
let web;

async function startWeb() {
  web = spawn(binary, ['web', '--addr', `127.0.0.1:${webPort}`, '--no-open'], {
    env, cwd: configDir, stdio: 'ignore',
  });
  await until(async () => {
    const list = await fetch(endpoint + '/v1/models', { signal: AbortSignal.timeout(500) })
      .then(response => response.json()).catch(() => null);
    return list?.data?.some(model => model.id === `${providerId}/two`);
  }, '隔离网关未就绪');
}

async function stopWeb() {
  if (!web || web.exitCode !== null || web.signalCode !== null) return;
  const exited = once(web, 'exit');
  web.kill();
  const timeout = setTimeout(() => web.kill('SIGKILL'), 3000);
  await exited;
  clearTimeout(timeout);
}

async function cli(...args) {
  try {
    return await execute(binary, args, {
      env, cwd: configDir, timeout: 45000, maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    throw new Error(`${args.join(' ')}: ${error.stderr || error.stdout || error.message}`);
  }
}

async function optional(file) {
  return readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function until(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(`${label}\n${await optional(path.join(stateDir, 'status.json'))}`);
}

async function workerExited(label) {
  const lease = JSON.parse(await optional(path.join(stateDir, 'worker.json')) ?? 'null');
  await until(async () => {
    if (await optional(path.join(stateDir, 'worker.json')) !== null) return false;
    if (!lease) return true;
    try {
      process.kill(lease.pid, 0);
      return false;
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      return true;
    }
  }, label, 5000);
}

async function verifyImageMcp(server) {
  const project = path.join(home, 'Cocos Project');
  await mkdir(project);
  const child = spawn(server.command, server.args, {
    cwd: home, env: { ...env, ...server.env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  let id = 0;
  let askedForProject = false;
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(method, params) {
    send({ id: ++id, method, params });
    for (let line = await messages.next(); !line.done; line = await messages.next()) {
      const message = JSON.parse(line.value);
      if (message.method === 'roots/list') {
        askedForProject = true;
        send({ id: message.id, result: { roots: [{ uri: pathToFileURL(project).href }] } });
        continue;
      }
      if (message.id !== id) continue;
      assert.equal(message.error, undefined);
      return message.result;
    }
    throw new Error(`Magpie Image 未响应 ${method}`);
  }
  try {
    await request('initialize', {
      protocolVersion: '2024-11-05', capabilities: { roots: {} }, clientInfo: { name: 'pink', version: '1' },
    });
    send({ method: 'notifications/initialized' });
    const list = await request('tools/list', {});
    const tool = list.tools.find(tool => tool.name === 'generate_image');
    assert.equal(tool?.inputSchema.properties.path.type, 'string');
    const result = await request('tools/call', {
      name: 'generate_image', arguments: { prompt: 'A pixel art tank', path: 'assets/tank.png' },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(askedForProject, true);
    assert.equal(drawingModel, imageModel);
    assert.deepEqual(await readFile(path.join(project, 'assets', 'tank.png')), Buffer.from(image, 'base64'));
  } finally {
    child.stdin.end();
    await exited;
    clearTimeout(timer);
  }
}

let added = false;
try {
  await mkdir(configDir, { recursive: true });
  await mkdir(user, { recursive: true });
  await mkdir(devUser, { recursive: true });
  await writeFile(settings, original);
  await writeFile(devSettings, devOriginal);
  await writeFile(path.join(configDir, 'settings.json'), JSON.stringify({
    port: gatewayPort, noAccountDiscovery: true, imageGen: `${providerId}/${imageModel}`,
  }));
  await writeFile(path.join(configDir, 'providers.json'), JSON.stringify({ providers: [{
    id: providerId, name: 'Local test fixture', key: 'fixture-only',
    chat: `http://127.0.0.1:${upstream.address().port}/v1`, models: ['one', 'two', imageModel],
  }] }));
  await writeFile(path.join(configDir, 'plugins.json'), '{"plugins":[]}');
  await cli('plugin', 'add', root);
  added = true;
  await until(async () => !!await optional(path.join(stateDir, 'control.json')), '官方宿主未初始化插件');
  await workerExited('CLI 安装结束后同步器未退出');

  // 离线 CLI 只保证记录选择，运行中的 Magpie 宿主负责实际同步
  await cli('pink', `magpie/${providerId}/one`);
  await workerExited('离线 CLI 结束后同步器未退出');
  await startWeb();
  await until(
    async () => (await optional(settings))?.includes(`${providerId}/one`)
      && (await optional(devSettings))?.includes(`${providerId}/one`),
    '正式版和开发版未同时接入',
  );
  assert.ok((await readFile(models, 'utf8')).includes('Bearer magpie-pink'));
  assert.equal(await readFile(devModels, 'utf8'), await readFile(models, 'utf8'));
  const connectedMcp = await readFile(mcp, 'utf8');
  assert.equal(await readFile(devMcp, 'utf8'), connectedMcp);
  const mcpServers = JSON.parse(connectedMcp).servers;
  assert.deepEqual(Object.keys(mcpServers), ['magpie-image']);
  await cli('pink', `magpie/${providerId}/two`);
  await until(
    async () => (await optional(settings))?.includes(`${providerId}/two`)
      && (await optional(devSettings))?.includes(`${providerId}/two`),
    '正式版和开发版未同时切换模型',
  );

  const answer = await fetch(endpoint + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer magpie-pink' },
    body: JSON.stringify({
      model: `${providerId}/two`, stream: false,
      messages: [{ role: 'user', content: 'Local fixture validation' }],
    }),
    signal: AbortSignal.timeout(10000),
  }).then(response => response.json());
  assert.equal(answer.choices?.[0]?.message?.content, 'PINK_PLUGIN_OK');
  const usage = await fetch(endpoint + '/v1/magpie/usage/requests?agent=pink&period=all')
    .then(response => response.json());
  assert.equal(usage.calls, 1);
  assert.equal(usage.input, 21);
  assert.equal(usage.output, 7);
  assert.equal(usage.rows[0].agentName, 'PinK');
  assert.equal(await readFile(mcp, 'utf8'), connectedMcp);
  await verifyImageMcp(mcpServers['magpie-image']);
  const connectedModels = await readFile(models, 'utf8');
  const connectedSettings = await readFile(settings, 'utf8');
  await stopWeb();
  await workerExited('官方 Magpie 退出后同步器未退出');
  assert.equal(await readFile(models, 'utf8'), connectedModels);
  assert.equal(await readFile(settings, 'utf8'), connectedSettings);

  await cli('pink', 'default');
  await workerExited('离线断开命令结束后同步器未退出');
  await startWeb();
  await until(
    async () => await optional(models) === null && await optional(devModels) === null,
    '断开后未恢复两套配置',
  );
  assert.equal(await readFile(settings, 'utf8'), original);
  assert.equal(await readFile(devSettings, 'utf8'), devOriginal);
  assert.equal(await optional(mcp), null);
  assert.equal(await optional(devMcp), null);

  await cli('pink', `magpie/${providerId}/one`);
  await until(async () => !!await optional(models), '第二次连接失败');
  await cli('plugin', 'off', root);
  await until(async () => await optional(models) === null, '官方停用插件未恢复');
  await until(async () => await optional(path.join(stateDir, 'worker.json')) === null, '停用后同步器未退出');
  assert.equal(await optional(mcp), null);
  assert.equal(await optional(devMcp), null);
  await cli('plugin', 'on', root);
  await cli('pink', `magpie/${providerId}/two`);
  await until(async () => !!await optional(models), '重新启用后连接失败');
  await cli('plugin', 'rm', root);
  added = false;
  await until(async () => await optional(models) === null, '官方移除插件未恢复');
  await until(async () => await optional(path.join(stateDir, 'worker.json')) === null, '移除后同步器未退出');
  assert.equal(await readFile(settings, 'utf8'), original);
  assert.equal(await readFile(devSettings, 'utf8'), devOriginal);
  console.log('官方 Magpie：双目录接入、模型切换、生图落盘、断开恢复与用量归属通过（模拟上游）');
} finally {
  if (added) await cli('plugin', 'rm', root).catch(() => {});
  await writeFile(path.join(configDir, 'plugins.json'), '{"plugins":[]}').catch(() => {});
  await until(async () => await optional(path.join(stateDir, 'worker.json')) === null, '清理同步器')
    .catch(() => {});
  await stopWeb();
  await new Promise(resolve => upstream.close(resolve));
  await rm(home, { recursive: true, force: true });
}
