import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

if (process.platform !== 'win32') throw new Error('This qualification requires Windows Electron safeStorage');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outIndex = process.argv.indexOf('--out');
if (outIndex < 0 || !process.argv[outIndex + 1] || !path.isAbsolute(process.argv[outIndex + 1]))
  throw new Error('Provide --out with a new absolute directory on D: or F:');
const out = path.resolve(process.argv[outIndex + 1]);
if (!/^[DF]:\\/i.test(out) || fs.existsSync(out)) throw new Error('Qualification output must be a new directory on D: or F:');
fs.mkdirSync(out, { recursive: true });
const sourceFile = path.join(root, 'app/src/main/adapter-secret-bindings.ts');
fs.writeFileSync(
  path.join(out, 'store.cjs'),
  ts.transpileModule(fs.readFileSync(sourceFile, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText,
);
const childFile = path.join(out, 'electron-main.cjs');
// argv carries public scope only. Synthetic values are created inside Electron main,
// retained only in memory and encrypted, and never returned to the parent process.
fs.writeFileSync(
  childFile,
  `
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{app,safeStorage}=require('electron');
const {AdapterSecretBindings}=require('./store.cjs');
const profile=path.join(__dirname,'profile');fs.mkdirSync(profile,{recursive:true});app.setPath('userData',profile);
app.whenReady().then(()=>{
 let step='input';
 try{
  const data=JSON.parse(process.argv[2]);step='store';
  const store=new AdapterSecretBindings(profile,data.scope.profileId,safeStorage);
  let backend='not-reported';try{backend=safeStorage.getSelectedStorageBackend?.()??'not-reported';}catch{}
  const result={platform:process.platform,electron:process.versions.electron,available:safeStorage.isEncryptionAvailable(),backend};
  const values=[];
  if(data.phase===1){step='save';const value=crypto.randomBytes(32).toString('base64');values.push(value);store.save(data.scope,value);result.saved=true;}
  if(data.phase===2){step='reopen-replace';const value=store.resolve(data.scope,'execute');values.push(value);result.reopened=typeof value==='string'&&value.length===44;const next=crypto.randomBytes(32).toString('base64');values.push(next);store.save(data.next,next);store.remove(data.scope.referenceId);result.replaced=true;}
  if(data.phase===3){step='reopen-revoke';const value=store.resolve(data.scope,'execute');values.push(value);result.reopened=typeof value==='string'&&value.length===44;store.remove(data.scope.referenceId);let refused=false;try{store.resolve(data.scope,'execute');}catch{refused=true;}result.revoked=refused;}
  const files=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?files(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
  step='scan-cipher-store';result.plaintextFound=files(path.join(profile,'adapter-secret-bindings')).some(file=>{const bytes=fs.readFileSync(file);return values.some(value=>bytes.includes(Buffer.from(value)));});result.fileScanScope='Owned ciphertext store; Chromium system caches are outside this module check';
  process.stdout.write('@proof '+JSON.stringify(result)+'\\n');app.quit();
 }catch(error){const code=error&&typeof error.code==='string'&&/^[A-Z][A-Z0-9_]{0,80}$/.test(error.code)?error.code:'PROBE_RUNTIME';const syscall=error&&typeof error.syscall==='string'&&/^[a-zA-Z]+$/.test(error.syscall)?error.syscall:undefined;const entry=typeof error?.path==='string'?path.basename(error.path):undefined;process.stdout.write('@proof '+JSON.stringify({failed:true,code,step,type:error?.name,syscall,entry})+'\\n');app.exit(1);}
});
`,
);
const scope = {
  profileId: randomUUID(),
  projectId: randomUUID(),
  connectionId: randomUUID(),
  revision: randomUUID(),
  accountId: 'synthetic-owner',
  destination: 'synthetic-local',
  name: 'token',
  methods: ['execute'],
  referenceId: randomUUID(),
  generation: 1,
};
const next = { ...scope, referenceId: randomUUID(), generation: 2 };
const executable = path.join(root, 'node_modules/electron/dist/electron.exe');
async function run(payload) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(executable, [childFile, JSON.stringify(payload)], {
      cwd: out,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('DPAPI_CHILD_TIMEOUT'));
    }, 30000);
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stdout.on('data', (data) => {
      output += data;
    });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('DPAPI_CHILD_START'));
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      const line = output.split(/\r?\n/).find((line) => line.startsWith('@proof '));
      const reply = line ? JSON.parse(line.slice(7)) : null;
      if (code !== 0 || !reply) {
        fs.writeFileSync(path.join(out, 'failed-child.json'), JSON.stringify({ phase: payload.phase, code, reply }, null, 2));
        return reject(new Error('DPAPI_CHILD_FAILED'));
      }
      resolve(reply);
    });
  });
}
const saved = await run({ phase: 1, scope });
const replaced = await run({ phase: 2, scope, next });
const revoked = await run({ phase: 3, scope: next });
const plaintextFound = saved.plaintextFound || replaced.plaintextFound || revoked.plaintextFound;
const pass =
  saved.saved === true &&
  replaced.reopened === true &&
  replaced.replaced === true &&
  revoked.reopened === true &&
  revoked.revoked === true &&
  !plaintextFound;
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const report = {
  pass,
  scope:
    'Real Windows Electron safeStorage module across three process launches; synthetic values generated in main, no product GUI or live account',
  sourceSha256: sha256(sourceFile),
  scriptSha256: sha256(fileURLToPath(import.meta.url)),
  saved,
  replaced,
  revoked,
  plaintextFound,
};
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ pass, report: path.join(out, 'report.json'), sourceSha256: report.sourceSha256 }));
if (!pass) process.exitCode = 1;
