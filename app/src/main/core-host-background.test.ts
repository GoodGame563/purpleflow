import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const main = fs.existsSync(path.resolve('src/main/core-host.ts')) ? path.resolve('src/main') : path.resolve('app/src/main');
for (const [refusedClose, failedDue] of [
  [false, false],
  [true, false],
  [false, true],
]) {
  test(`actual utility host factory recovers before ticking and ${failedDue ? 'preserves a reported due-read failure' : refusedClose ? 'retains a failed close' : 'drains before shutdown acknowledgement'}`, () => {
    const script = `
      const assert=require('node:assert/strict'),Module=require('node:module');
      const original=Module._load, messages=[],order=[];let receive,options,due=0,dueFailure=${failedDue};
      function gate(){let release;const promise=new Promise(resolve=>release=resolve);return{promise,release};}
      const ordinary=gate(),background=gate(),closed=gate();
      const methods=require(${JSON.stringify(path.join(main, '../shared/ipc.ts'))}).coreMethodNames;
      class Core {
        constructor(opts){options=opts;for(const name of methods)if(!this[name])this[name]=async()=>null;}
        on(){}
        async recover(){order.push('recover');await ordinary.promise;order.push('recovered');}
        async recoverBackground(){order.push('background-recover');await background.promise;order.push('background-ready');}
        nextBackgroundDue(){if(dueFailure)throw Error('NOTIFICATION_COORDINATOR_UNAVAILABLE');return due;}
        async tickBackground(){order.push('tick');due=null;}
        async closeBackground(){order.push('close');await closed.promise;if(${refusedClose})throw Error('close not confirmed');order.push('closed');}
        settingsChanged(){}
      }
      Module._load=function(id,...args){if(id==='@purpleflow/core')return{Orchestrator:Core,killAll:async()=>order.push('killAll'),loadLoginShellEnv:env=>env,setChatWebBridge(){},setDesignBridge(){}};return original.call(this,id,...args);};
      process.parentPort={on(name,callback){assert.equal(name,'message');receive=callback;},postMessage(message){messages.push(message);}};
      require(${JSON.stringify(path.join(main, 'core-host.ts'))});
      const timers=new Map();let sequence=0;
      global.setTimeout=(work,delay)=>{const id=++sequence;timers.set(id,{work,delay});return id;};global.clearTimeout=id=>timers.delete(id);
      const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
      (async()=>{
        const init=receive({data:{kind:'init',dataDir:'owned-fixture-data',promptsDir:'owned-prompts',settings:{},background:{profileId:'owned-private-profile',ownerBinary:{exe:'owned-helper',sha256:'a'.repeat(64)}}}});
        await settle();assert.deepEqual(order,['recover']);assert.equal(timers.size,0);
        ordinary.release();await settle();assert.deepEqual(order,['recover','recovered','background-recover']);assert.equal(timers.size,0);
        background.release();await init;assert.equal(messages.at(-1).kind,'ready');assert.equal(timers.size,${failedDue ? 0 : 1});
        if(${failedDue}){assert.equal(messages.filter(x=>x.kind==='background-status').at(-1).error,'NOTIFICATION_COORDINATOR_UNAVAILABLE');dueFailure=false;options.background.onChange();assert.equal(timers.size,1);}
        assert.equal(typeof options.background.onChange,'function');assert.equal(options.background.profileId,'owned-private-profile');
        options.background.onChange();assert.equal(timers.size,1);
        await receive({data:{kind:'background-resume'}});assert.equal(timers.size,1);
        const [id,timer]=[...timers][0];timers.delete(id);timer.work();await settle();assert.equal(order.filter(x=>x==='tick').length,1);assert.equal(timers.size,0);
        due=1000;options.background.onChange();assert.equal(timers.size,1);
        const stop=receive({data:{kind:'shutdown',id:71}});await settle();assert.equal(order.at(-1),'close');assert.equal(timers.size,0);assert.equal(messages.some(x=>x.id===71),false);assert.equal(order.includes('killAll'),false);
        await receive({data:{kind:'background-resume'}});assert.equal(timers.size,0);
        closed.release();await stop;const reply=messages.find(x=>x.id===71);assert.equal(reply.ok,!${refusedClose});
        if(${refusedClose}){assert.match(reply.error,/Background shutdown failed/);assert.equal(order.includes('killAll'),false);}
        else assert.deepEqual(order.slice(-3),['close','closed','killAll']);
        console.log(JSON.stringify({reply,order,timers:timers.size}));
      })().catch(error=>{console.error(error);process.exitCode=1;});
    `;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=commonjs', '-e', script], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout) as { timers: number; reply: { ok: boolean }; order: string[] };
    assert.equal(result.timers, 0);
    assert.equal(result.reply.ok, !refusedClose);
  });
}
