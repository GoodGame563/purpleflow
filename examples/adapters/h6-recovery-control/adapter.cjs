const fs = require('node:fs');
const path = require('node:path');
const { recordAccepted } = require('./endpoint.cjs');
const endpointParent = path.resolve("D:\\CodexAcceptance\\h6-recovery-ba43c6d\\endpoints");
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  void (async () => {
    const r = JSON.parse(raw);
    if (r.destination !== 'h6-local-control') throw new Error('QA_DESTINATION');
    const endpoint = path.resolve(r.config.endpointRoot);
    const relative = path.relative(endpointParent, endpoint);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(endpoint).isDirectory() ||
        path.resolve(fs.realpathSync(endpoint)).toLowerCase() !== endpoint.toLowerCase()) throw new Error('QA_ENDPOINT_SCOPE');
    if (!/^[0-9a-f-]{36}$/i.test(r.key) || !['preflight', 'execute', 'status'].includes(r.method) ||
        !['reply', 'reply-no-status'].includes(r.operation)) throw new Error('QA_REQUEST');
    const common = { protocol: 1, method: r.method, key: r.key, operation: r.operation };
    const externalId = 'control-' + r.key;
    const append = (file, value) => fs.appendFileSync(path.join(endpoint, file), JSON.stringify(value) + '\n');
    append('calls.jsonl', { at: new Date().toISOString(), method: r.method, key: r.key, operation: r.operation, behavior: r.input.behavior, pid: process.pid });
    const reply = (value) => process.stdout.write(JSON.stringify({ ...common, ...value }));
    if (r.method === 'preflight') {
      reply({ state: 'ready', checked: ['runtime', 'config', 'connection', 'local-control-endpoint'], facts: { destination: r.destination, capability: 'site.reply' } });
      return;
    }
    if (r.method === 'status') {
      fs.appendFileSync(path.join(endpoint, 'status.log'), r.key + '\n');
      if (r.input.behavior === 'status-unavailable') { process.exitCode = 3; return; }
      if (!fs.existsSync(path.join(endpoint, r.key + '.json'))) { reply({ state: 'unknown' }); return; }
      if (r.input.behavior === 'pending') { reply({ state: 'pending', externalId }); return; }
      reply({ state: 'succeeded', externalId, output: { receipt: 'accepted' }, artifacts: { receipt: 'accepted' } });
      return;
    }
    fs.appendFileSync(path.join(endpoint, 'execute.log'), r.key + '\n');
    const existed = fs.existsSync(path.join(endpoint, r.key + '.json'));
    const event = (kind) => fs.writeSync(2, '@harness ' + JSON.stringify({ id: 'notice-' + r.key + '-' + kind, key: r.key, kind, externalId }) + '\n');
    event('sent');
    recordAccepted(endpoint, r.key);
    event('accepted');
    event('accepted');
    await sleep(120);
    if (!existed) fs.appendFileSync(path.join(endpoint, 'started.log'), r.key + '\n');
    event('started');
    if (r.input.behavior === 'hold-after-accepted') {
      append('barriers.jsonl', { key: r.key, externalId, pid: process.pid, accepted: true, started: true, replyWritten: false, at: new Date().toISOString() });
      while (true) await sleep(1000);
    }
    if (r.input.behavior === 'pending' || r.input.behavior === 'status-unavailable' || r.operation === 'reply-no-status') {
      reply({ state: 'pending', externalId }); return;
    }
    reply({ state: 'succeeded', externalId, output: { receipt: 'accepted' }, artifacts: { receipt: 'accepted' } });
  })().catch(() => { fs.writeSync(2, 'QA_FIXTURE_ERROR\n'); process.exitCode = 64; });
});
