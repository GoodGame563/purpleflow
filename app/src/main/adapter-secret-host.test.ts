import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const main = fs.existsSync(path.resolve('src/main/core-host.ts')) ? path.resolve('src/main') : path.resolve('app/src/main');
test('secret resolution uses a private one-use utility reply and the owner method is absent from renderer CoreApi', () => {
  const script = `
const assert=require('node:assert/strict'),Module=require('node:module'),crypto=require('node:crypto');
const original=Module._load,messages=[];let receive,options,ownerCalls=0;
const names=require(${JSON.stringify(path.join(main, '../shared/ipc.ts'))}).coreMethodNames;
class Core{
 constructor(opts){options=opts;for(const name of names)if(!this[name])this[name]=async()=>null;}
 on(){} async recover(){} settingsChanged(){} async recoverBackground(){} nextBackgroundDue(){return null;} async tickBackground(){} async closeBackground(){}
 async adapterSecretOwner(){ownerCalls++;return{connectionId:'public',epoch:1,bindings:[]};}
}
Module._load=function(id,...args){if(id==='@purpleflow/core')return{Orchestrator:Core,killAll:async()=>{},loadLoginShellEnv:env=>env,setChatWebBridge(){},setDesignBridge(){}};return original.call(this,id,...args);};
process.parentPort={on(name,callback){receive=callback;},postMessage(message){messages.push(message);}};
require(${JSON.stringify(path.join(main, 'core-host.ts'))});
(async()=>{
 await receive({data:{kind:'init',dataDir:'fixture',promptsDir:'fixture',settings:{},background:{profileId:'fixture-profile',ownerBinary:{exe:'fixture',sha256:'a'.repeat(64)}}}});
 assert.equal(names.includes('adapterSecretOwner'),false);
 await receive({data:{kind:'call',id:900,method:'adapterSecretOwner',args:[]}});
 assert.equal(messages.find(m=>m.id===900).ok,false);assert.equal(ownerCalls,0);
 await receive({data:{kind:'adapter-secret-owner',id:901,command:{action:'list',projectPath:'fixture',connectionId:'fixture'}}});
 assert.equal(ownerCalls,1);assert.equal(messages.find(m=>m.id===901).ok,true);
 const marker=crypto.randomBytes(24).toString('base64');
 const request=options.adapterSecrets.resolve({method:'execute',scopes:[]});
 const posted=messages.find(m=>m.kind==='adapter-secret-resolve');assert.ok(posted);
 await receive({data:{kind:'adapter-secret-reply',id:posted.id,ok:true,values:{token:marker}}});
 assert.equal((await request).token===marker,true);
 await receive({data:{kind:'adapter-secret-reply',id:posted.id,ok:true,values:{token:'not-replayed'}}});
 const broken=options.adapterSecrets.resolve({method:'execute',scopes:[]});const rejectedCipher=broken.then(()=>false,error=>error.code==='ADAPTER_SECRET_CORRUPT');
 const brokenId=messages.filter(m=>m.kind==='adapter-secret-resolve').at(-1).id;
 await receive({data:{kind:'adapter-secret-reply',id:brokenId,ok:false,code:'ADAPTER_SECRET_CORRUPT'}});assert.equal(await rejectedCipher,true);
 const second=options.adapterSecrets.resolve({method:'execute',scopes:[]});
 const rejected=second.then(()=>false,error=>error.code==='ADAPTER_SECRET_HOST_UNAVAILABLE');
 await receive({data:{kind:'shutdown',id:902}});assert.equal(await rejected,true);
 assert.equal(messages.some(m=>m.kind==='event'&&JSON.stringify(m).includes(marker)),false);
 process.stdout.write('ok');
})().catch(()=>{process.exitCode=1;});`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, 'Private utility bridge test failed');
  assert.equal(result.stdout, 'ok');
});
