import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Kernel } from './kernel.js';
import { listOpencodeModels, listAgyModels } from './services/connection.js';
import { checkMcp, searchMcp } from './services/mcpstore.js';
import { searchSkills } from './services/skillstore.js';
import type { CoreSettings } from './types.js';
import { personalEnv, personalProxy, retiredConfigError, retiredEndpoint } from './retired-provider.js';
import { claudeEnv, runClaude } from './agents/claude.js';
import { codexArgs, runCodex } from './agents/codex.js';
import { runOpencode } from './agents/opencode.js';
import { agyEnv, runAgy } from './agents/agy.js';

const legacy = 'https://app.purpleschool.ru/api-v2/public/ai-proxy/anthropic';
const empty = { baseUrl: '', codexBaseUrl: '', apiKey: '' };

test('retired endpoints and their keys cannot be passed to agents; custom endpoints remain explicit', () => {
  for (const url of [legacy, 'https://errors.purplecode.ru/5', 'https://APP.PURPLESCHOOL.RU./api']) {
    assert.ok(retiredEndpoint(url));
    assert.deepEqual(personalProxy({ baseUrl: url, apiKey: 'old-secret' }), empty);
  }
  assert.deepEqual(personalProxy({ baseUrl: '', apiKey: 'old-secret' }), empty);
  assert.deepEqual(personalProxy({ baseUrl: 'https://own.example/api', codexBaseUrl: legacy, apiKey: 'old-secret' }), empty);
  assert.deepEqual(personalProxy({ baseUrl: 'https://own.example/api', apiKey: 'ppk_old' }), empty);
  const custom = { baseUrl: 'https://own.example/api', codexBaseUrl: 'https://own.example/v1', apiKey: 'own-secret' };
  assert.deepEqual(personalProxy(custom), custom);
  const codexOnly = { ...custom, baseUrl: '' };
  assert.deepEqual(personalProxy(codexOnly), codexOnly);
  assert.ok(codexArgs({ cwd: '/w', sandbox: 'read-only', proxy: codexOnly }, { lastFile: '/l' }).join(' ').includes(custom.codexBaseUrl));
  assert.equal(claudeEnv({ env: {}, proxy: codexOnly }).ANTHROPIC_API_KEY, undefined);
  assert.equal(claudeEnv({ env: {}, proxy: custom }).ANTHROPIC_API_KEY, 'own-secret');
  assert.equal(agyEnv({ env: {}, proxy: custom }).GEMINI_API_KEY, 'own-secret');
  assert.ok(codexArgs({ cwd: '/w', sandbox: 'read-only', proxy: custom }, { lastFile: '/l' }).join(' ').includes(custom.codexBaseUrl));
  assert.equal(claudeEnv({ env: {}, proxy: { baseUrl: legacy, apiKey: 'old-secret' }, claudeAuth: 'env' }).ANTHROPIC_API_KEY, undefined);
});

test('inherited endpoint credentials are quarantined together, with no remote feature switches', () => {
  const env = personalEnv({
    PATH: '/bin',
    ANTHROPIC_BASE_URL: legacy,
    ANTHROPIC_API_KEY: 'old-a',
    ANTHROPIC_AUTH_TOKEN: 'old-token',
    OPENAI_BASE_URL: 'https://app.purpleschool.ru/openai',
    OPENAI_API_KEY: 'old-o',
    GOOGLE_GEMINI_BASE_URL: 'https://app.purpleschool.ru/gemini',
    GEMINI_API_KEY: 'old-g',
    PURPLEFLOW_MEDIA_KEY: 'old-media',
    PURPLEFLOW_OPENAI_API_KEY: 'old-proxy',
    PURPLEFLOW_ACCOUNT: 'on',
    PURPLEFLOW_API_URL: legacy,
    PURPLEFLOW_ERROR_REPORTS: 'on',
    PURPLEFLOW_USAGE_EVENTS: 'on',
  });
  assert.deepEqual(env, { PATH: '/bin' });
  assert.deepEqual(personalEnv({ OPENAI_BASE_URL: 'https://own.example/v1', OPENAI_API_KEY: 'own' }), {
    OPENAI_BASE_URL: 'https://own.example/v1',
    OPENAI_API_KEY: 'own',
  });
});

test('known global and project CLI configs fail closed before a child can start, without edits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-retired-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  const env = { HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, '.codex'), XDG_CONFIG_HOME: path.join(dir, '.config') };
  const cases = [
    {
      agent: 'claude' as const,
      file: '.claude/settings.json',
      text: JSON.stringify({ env: { ANTHROPIC_BASE_URL: legacy } }),
      run: runClaude,
    },
    { agent: 'codex' as const, file: '.codex/config.toml', text: `[profiles.old]\nbase_url = "${legacy}"`, run: runCodex },
    {
      agent: 'opencode' as const,
      file: '.config/opencode/opencode.json',
      text: JSON.stringify({ provider: { old: { options: { baseURL: legacy } } } }),
      run: runOpencode,
    },
    {
      agent: 'agy' as const,
      file: '.gemini/config/mcp_config.json',
      text: JSON.stringify({ mcpServers: { old: { url: legacy } } }),
      run: runAgy,
    },
  ];
  for (const entry of cases) {
    const file = path.join(dir, entry.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entry.text);
    assert.match(retiredConfigError(entry.agent, { cwd, env }) ?? '', /отключённый сервис/);
    const result = await entry.run({
      bin: 'does-not-exist-harness-test',
      cwd,
      env,
      prompt: 'hello',
      timeoutMs: 1000,
      group: 'quarantine-test',
      onOutput: () => {},
      sandbox: 'read-only',
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /отключённый сервис/);
    assert.equal(fs.readFileSync(file, 'utf8'), entry.text);
    fs.unlinkSync(file);
    assert.equal(retiredConfigError(entry.agent, { cwd, env }), undefined);
  }
  const file = path.join(cwd, '.mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { old: { url: legacy } } }));
  assert.match(retiredConfigError('claude', { cwd, env }) ?? '', /отключённый сервис/);
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { own: { url: 'https://own.example/mcp' } } }));
  assert.equal(retiredConfigError('claude', { cwd, env }), undefined);
});

test('MCP health and registry paths never fetch retired hosts or forward their saved headers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-mcp-retired-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => dir);
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const configs = {
    'opencode.json': { mcp: { old: { type: 'remote', url: legacy, headers: { Authorization: 'Bearer old-secret' } } } },
    '.mcp.json': { mcpServers: { old: { type: 'http', url: legacy } } },
  };
  for (const [file, data] of Object.entries(configs)) fs.writeFileSync(path.join(project, file), JSON.stringify(data));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    throw new Error('network must not start');
  });
  for (const agent of ['opencode', 'claude'] as const) {
    const settings = { enabledAgents: [agent], toolPaths: {}, proxy: { baseUrl: '', apiKey: '' } } as unknown as CoreSettings;
    const kernel = new Kernel({ dataDir: path.join(dir, 'data'), promptsDir: dir, env: { HOME: dir }, getSettings: () => settings });
    const result = await checkMcp(kernel, project);
    assert.equal(result.find((item) => item.name === 'old')?.status, 'failed');
  }
  const previous = process.env.PURPLEFLOW_MCP_REGISTRY_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.PURPLEFLOW_MCP_REGISTRY_URL;
    else process.env.PURPLEFLOW_MCP_REGISTRY_URL = previous;
  });
  process.env.PURPLEFLOW_MCP_REGISTRY_URL = legacy;
  await assert.rejects(searchMcp('design'), /адрес реестра MCP недоступен/);
  const previousSkills = process.env.PURPLEFLOW_SKILLS_SEARCH_URL;
  t.after(() => {
    if (previousSkills === undefined) delete process.env.PURPLEFLOW_SKILLS_SEARCH_URL;
    else process.env.PURPLEFLOW_SKILLS_SEARCH_URL = previousSkills;
  });
  process.env.PURPLEFLOW_SKILLS_SEARCH_URL = legacy;
  await assert.rejects(searchSkills('design'), /Адрес каталога скиллов недоступен/);
  assert.deepEqual(personalEnv({ PURPLEFLOW_MEDIA_MCP_URL: legacy, PURPLEFLOW_MEDIA_KEY: 'old-secret' }), {});
  assert.equal(requests, 0);
});

test('key-only CLI leftovers and Windows mixed-case inherited variables cannot redirect credentials', (t) => {
  assert.deepEqual(personalEnv({ Anthropic_Base_Url: legacy, Anthropic_Api_Key: 'old', Anthropic_Auth_Token: 'token' }), {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-old-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.codex'));
  const file = path.join(dir, '.codex', 'config.toml');
  const text = '[model_providers.custom]\nbase_url = "https://own.example/v1"\nexperimental_bearer_token = "ppk_old_secret"';
  fs.writeFileSync(file, text);
  const error = retiredConfigError('codex', { env: { HOME: dir }, cwd: dir });
  assert.match(error ?? '', /отключённый сервис/);
  assert.doesNotMatch(error ?? '', /ppk_old_secret/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('model discovery refuses retired CLI configs before running models or version commands', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-model-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => dir);
  fs.mkdirSync(path.join(dir, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.config', 'opencode', 'opencode.json'), JSON.stringify({ mcp: { old: { url: legacy } } }));
  fs.mkdirSync(path.join(dir, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { old: { url: legacy } } }));
  const kernel = {
    opts: { env: { HOME: dir, OPENCODE_CONFIG_DIR: path.join(dir, 'additional-config') }, getSettings: () => ({ proxy: { baseUrl: '' } }) },
    hasTool: async () => true,
    tools: async () => ({ opencode: 'must-not-run', agy: 'must-not-run' }),
  } as unknown as Kernel;
  await assert.rejects(listOpencodeModels(kernel, dir), /отключённый сервис/);
  await assert.rejects(listAgyModels(kernel), /отключённый сервис/);
});

test('OpenCode relative additional config resolves from the child project, alongside its global config', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-opencode-relative-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  const file = path.join(cwd, 'custom.json');
  const text = JSON.stringify({ provider: { old: { options: { baseURL: legacy, apiKey: 'old-secret' } } } });
  fs.writeFileSync(file, text);
  const env = { HOME: dir, OPENCODE_CONFIG: './custom.json', OPENCODE_CONFIG_DIR: './clean-directory' };
  assert.match(retiredConfigError('opencode', { env, cwd }) ?? '', /отключённый сервис/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  fs.writeFileSync(file, JSON.stringify({ provider: { own: { options: { baseURL: 'https://own.example/v1' } } } }));
  assert.equal(retiredConfigError('opencode', { env, cwd }), undefined);
});
