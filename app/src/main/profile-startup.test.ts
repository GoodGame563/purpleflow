import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { backgroundLoginArgs, startupProfile } from './profile-args';

const main = fs.existsSync(path.resolve('src/main/profile-startup.ts')) ? path.resolve('src/main') : path.resolve('app/src/main');

test('login arguments select one canonical private profile, with explicit environment priority', () => {
  const profile = 'C:\\Users\\fixture\\Harness';
  const args = backgroundLoginArgs(profile, 'win32');
  assert.deepEqual(args, ['--background', '--background-profile=' + profile]);
  assert.equal(startupProfile(args, undefined, 'win32'), profile);
  const env = path.resolve('owned-explicit-profile');
  assert.equal(startupProfile(args, env, 'win32'), env);
  assert.equal(startupProfile([], undefined, 'win32'), null);
  assert.equal(startupProfile([], env, 'win32'), env);
  for (const value of ['', '.', 'relative', 'C:relative', 'C:\\Users\\fixture\\..\\other', 'C:\\Users\\fixture\\', 'C:\\Users\\fixture\0x'])
    assert.throws(() => startupProfile(['--background', '--background-profile=' + value], env, 'win32'), /Invalid --background-profile/);
  for (const invalid of [[args[1]], ['--background', '--background-profile'], [...args, args[1]]])
    assert.throws(() => startupProfile(invalid, undefined, 'win32'), /Invalid --background-profile/);
});

test('new process selects the background or explicit profile before actual settings load; invalid flags never inspect default data', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-startup-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ordinary = path.join(root, 'default'),
    selected = path.join(root, 'selected'),
    explicit = path.join(root, 'explicit');
  for (const dir of [ordinary, selected, explicit]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(ordinary, 'settings.json'), 'invalid default profile must remain untouched');
  fs.writeFileSync(path.join(selected, 'settings.json'), JSON.stringify({ onboarded: true, notify: false }));
  fs.writeFileSync(path.join(explicit, 'settings.json'), JSON.stringify({ onboarded: true, notify: true }));
  const run = (args: string[], envPath?: string) => {
    const script = `
      const Module=require('node:module'); const original=Module._load;
      let userData=${JSON.stringify(ordinary)}; const reads=[];
      Module._load=function(id,...args){
        if(id==='@purpleflow/core')return original.call(this,${JSON.stringify(path.resolve(main, '../../../core/src/index.ts'))},...args);
        if(id==='electron')return {app:{getPath(name){reads.push(name);return name==='userData'?userData:${JSON.stringify(root)};},setPath(name,value){if(name!=='userData')throw Error('wrong path');userData=value;}},safeStorage:{isEncryptionAvailable:()=>false}};
        return original.call(this,id,...args);
      };
      process.argv=['electron','.',...${JSON.stringify(args)}];
      ${envPath ? `process.env.PURPLEFLOW_USER_DATA=${JSON.stringify(envPath)};` : 'delete process.env.PURPLEFLOW_USER_DATA;'}
      try {
        require(${JSON.stringify(path.join(main, 'profile-startup.ts'))});
        const settings=require(${JSON.stringify(path.join(main, 'settings.ts'))}).publicSettings();
        console.log(JSON.stringify({userData,reads,onboarded:settings.onboarded,notify:settings.notify}));
      } catch(error) { console.log(JSON.stringify({error:error.message,reads,userData})); }
    `;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=commonjs', '-e', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as { userData: string; reads: string[]; notify?: boolean; onboarded?: boolean; error?: string };
  };
  const normal = run(backgroundLoginArgs(selected));
  assert.equal(normal.userData, selected);
  assert.equal(normal.error, undefined, JSON.stringify(normal));
  assert.equal(normal.onboarded, true);
  assert.equal(normal.notify, false);
  const override = run(backgroundLoginArgs(selected), explicit);
  assert.equal(override.userData, explicit);
  assert.equal(override.notify, true);
  const invalid = run(['--background', '--background-profile=relative']);
  assert.match(invalid.error!, /Invalid --background-profile/);
  assert.deepEqual(invalid.reads, []);
  assert.equal(fs.readFileSync(path.join(ordinary, 'settings.json'), 'utf8'), 'invalid default profile must remain untouched');
  assert.deepEqual(fs.readdirSync(ordinary), ['settings.json']);
  const index = fs.readFileSync(path.join(main, 'index.ts'), 'utf8');
  assert.ok(index.startsWith("import './profile-startup';"), 'profile selection must precede every static service/settings import');
});
