// Owned synthetic actor. All mutations use public Core methods; no fake transport/platform/journal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkedPins, environment, paths, read, tools } from './accept06-api-coordinator.mjs';

const [pinsFile, root] = process.argv.slice(2);
assert.equal(typeof process.send, 'function', 'Owned coordinator IPC is required before Core opens');
const p = paths(root),
  pins = checkedPins(pinsFile),
  manifest = read(path.join(root, 'manifest.json'));
assert.equal(manifest.root, root);
assert.match(manifest.profileId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
assert.equal(fs.readFileSync(path.join(p.profile, 'background-profile-id'), 'utf8'), manifest.profileId + '\n');
const env = environment(root),
  disabled = path.join(p.home, 'not-configured-agent.exe');
assert.ok(!fs.existsSync(disabled));
let agentCalls = 0,
  closed = false,
  project = null;
const settings = {
  toolPaths: { git: tools.git, claude: disabled, codex: disabled, opencode: disabled, agy: disabled, openspec: disabled },
  enabledAgents: ['agy'],
  proxy: { baseUrl: '', apiKey: '' },
  models: { planner: '', executor: '', reviewer: '' },
  userConfig: false,
  notify: false,
  sound: false,
  agentTimeoutMin: 1,
  testTimeoutMin: 1,
};
const runner = () => {
  agentCalls++;
  throw new Error('UNEXPECTED_AGENT');
};
const { Orchestrator } = await import(pathToFileURL(path.join(pins.product, 'core/dist/index.js')).href);
const core = new Orchestrator({
  dataDir: p.data,
  promptsDir: p.prompts,
  env,
  getSettings: () => settings,
  chatTitles: false,
  runners: { claude: runner, codex: runner, opencode: runner, agy: runner },
  background: { profileId: manifest.profileId, ownerBinary: { exe: tools.owner, sha256: tools.ownerHash } },
});
await core.recover();
if (fs.existsSync(path.join(root, 'project.json'))) project = read(path.join(root, 'project.json'));
process.send({ ready: true, pid: process.pid, utc: new Date().toISOString(), agentCalls });

process.on('message', async ({ id, method, args = {} }) => {
  try {
    assert.ok(!closed && Number.isSafeInteger(id));
    let value;
    const projectRoot = () => {
      assert.ok(project);
      assert.equal(project.members[0].root, p.project);
      return p.project;
    };
    switch (method) {
      case 'createProject':
        assert.equal(project, null);
        project = await core.createProject({ parent: root, name: 'project', direction: 'code' });
        value = project;
        break;
      case 'inspect':
        value = await core.inspectProgramAdapter(projectRoot(), tools.package, tools.runtimePath);
        break;
      case 'register':
        assert.ok(['h6-test-owner', 'h6-revoked-owner'].includes(args.accountId));
        value = await core.registerProgramAdapter(projectRoot(), {
          directory: tools.package,
          runtimePath: tools.runtimePath,
          digest: tools.packageDigest,
          trust: true,
          destination: 'h6-local-control',
          accountId: args.accountId,
          config: { endpointRoot: manifest.endpoint },
          modes: { reply: 'ask', 'reply-no-status': 'ask' },
        });
        break;
      case 'preflight':
        value = await core.preflightProgramAdapter(projectRoot(), args.binding);
        break;
      case 'submit':
        value = await core.submitProgramAdapter(projectRoot(), args.call);
        break;
      case 'rows':
        value = await core.listProgramAdapterOperations(projectRoot());
        break;
      case 'connections':
        value = await core.listProgramAdapters(projectRoot());
        break;
      case 'act':
        assert.ok(['approve', 'deny'].includes(args.action));
        value = await core.actProgramAdapter(projectRoot(), args.key, args.seq, args.action);
        break;
      case 'revoke':
        value = await core.revokeProgramAdapter(projectRoot(), args.connectionId, args.epoch);
        break;
      case 'close':
        closed = true; // One close attempt, including if close itself rejects.
        await core.closeBackground();
        value = { closed: true };
        break;
      default:
        throw new Error('UNKNOWN_COMMAND');
    }
    assert.equal(agentCalls, 0);
    process.send({ id, ok: true, value, agentCalls }, () => {
      if (closed) process.disconnect();
    });
  } catch (error) {
    process.send({ id, ok: false, code: /^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'WORKER_COMMAND_FAILED', agentCalls }, () => {
      if (closed) {
        process.disconnect();
        process.exit(1);
      }
    });
  }
});
