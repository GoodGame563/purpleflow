import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import type { JobAgentMcpPort } from './job-agent-mcp';

test('actual main capture binds ready, pending replies and timers to one utility-host instance', async () => {
  const source = ts.createSourceFile(
    'index.ts',
    fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'captureJobAgentMcp');
  assert.ok(declaration);
  const code = ts.transpileModule(declaration.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let release!: () => void;
  const timers = new Map<number, () => void>(),
    sent: { kind: string; id: number; token: string; raw?: string }[] = [];
  let nextTimer = 0;
  const current = {
    ready: new Promise<void>((done) => (release = done)),
    stopping: false,
    pending: new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>(),
    process: { postMessage: (message: (typeof sent)[number]) => sent.push(message) },
  };
  const sandbox = vm.createContext({
    host: current,
    seq: 0,
    quitting: false,
    startupError: null,
    installAttempt: null,
    setTimeout: (callback: () => void, delay: number) => {
      assert.equal(delay, 600000);
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  vm.runInContext(code, sandbox);
  const capture = sandbox.captureJobAgentMcp as () => JobAgentMcpPort | null;
  const port = capture()!;
  const beforeReady = port.call('a'.repeat(43));
  sandbox.host = { ...current };
  release();
  await assert.rejects(beforeReady, /UNAVAILABLE/);
  assert.equal(sent.length, 0);
  sandbox.host = current;
  const active = capture()!;
  const reply = active.call('b'.repeat(43), '{"action":"list","collection":"vacancy"}');
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(sent[0].kind, 'job-agent-read');
  assert.equal(sent[0].token, 'b'.repeat(43));
  assert.equal(timers.size, 1);
  current.pending.get(sent[0].id)!.resolve({ ok: true, rows: [], next: null, truncated: false });
  assert.equal(((await reply) as { ok: boolean }).ok, true);
  assert.equal(timers.size, 0);
  const late = active.call('b'.repeat(43));
  await new Promise<void>((done) => setImmediate(done));
  sandbox.host = { ...current };
  current.pending.get(sent[1].id)!.resolve(true);
  await assert.rejects(late, /UNAVAILABLE/);
  assert.equal(timers.size, 0);
  sandbox.host = current;
  current.stopping = true;
  assert.throws(active.assertCurrent, /UNAVAILABLE/);
  sandbox.host = null;
  assert.equal(capture(), null);
});

test('actual utility message handler keeps the bearer route private and normalizes failures without raw diagnostics', () => {
  const main = fileURLToPath(new URL('.', import.meta.url));
  const script = `
    const assert=require('node:assert/strict'),Module=require('node:module');
    const original=Module._load,messages=[],calls=[];let receive;
    const methods=require(${JSON.stringify(path.join(main, '../shared/ipc.ts'))}).coreMethodNames;
    class Core {
      constructor(){for(const name of methods)if(!this[name])this[name]=async()=>null;}
      on(){} async recover(){} async recoverBackground(){} nextBackgroundDue(){return null;}
      async jobAgentRead(token,raw){calls.push([token,raw]);if(raw==='reject')throw Error('PRIVATE_RAW_DETAIL');return raw===undefined?true:{ok:false,code:'forbidden'};}
    }
    Module._load=function(id,...args){if(id==='@purpleflow/core')return{Orchestrator:Core,killAll:async()=>{},loadLoginShellEnv:env=>env,setChatWebBridge(){},setDesignBridge(){}};return original.call(this,id,...args);};
    process.parentPort={on(name,callback){receive=callback;},postMessage(message){messages.push(message);}};
    require(${JSON.stringify(path.join(main, 'core-host.ts'))});
    (async()=>{
      await receive({data:{kind:'job-agent-read',id:1,token:'opaque'}});
      assert.equal(calls.length,0);assert.equal(messages.at(-1).error,'JOB_AGENT_SCOPE_UNAVAILABLE');
      await receive({data:{kind:'init',dataDir:'owned-control',promptsDir:'owned-prompts',settings:{},background:{profileId:'owned-profile',ownerBinary:{exe:'not-executed',sha256:'a'.repeat(64)}}}});
      assert.equal(messages.at(-1).kind,'ready');
      await receive({data:{kind:'job-agent-read',id:2,token:'opaque'}});
      assert.equal(messages.at(-1).result,true);
      await receive({data:{kind:'job-agent-read',id:3,token:'opaque',raw:'payload'}});
      assert.deepEqual(messages.at(-1).result,{ok:false,code:'forbidden'});
      await receive({data:{kind:'job-agent-read',id:4,token:'opaque',raw:'reject'}});
      assert.equal(messages.at(-1).ok,false);assert.equal(messages.at(-1).error,'JOB_AGENT_SCOPE_UNAVAILABLE');
      assert.deepEqual(calls,[['opaque',undefined],['opaque','payload'],['opaque','reject']]);
      assert.equal(JSON.stringify(messages).includes('PRIVATE_RAW_DETAIL'),false);
      console.log(JSON.stringify({calls:calls.length,replies:messages.filter(row=>row.kind==='reply').length}));
    })().catch(error=>{console.error(error);process.exitCode=1;});
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=commonjs', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { calls: 3, replies: 4 });
});
