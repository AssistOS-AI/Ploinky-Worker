// Model proxy plus declarative phased tasks. No legacy task runners.
import fs from 'node:fs';
import path from 'node:path';
import {createCore} from './core.mjs';
import {inprocFetch} from './inproc.mjs';
import {resolveProxyToken,expandHome,pworkerHome,serverHome,serverRecordFile,readServerRecord} from './settings.mjs';
import {loadLayers,ensureUserHome} from './config.mjs';
import {createPworkerClient} from './client.mjs';
import {Pworker,validateTask} from './pworker/task.mjs';
import {jobStore} from './pworker/jobs.mjs';
import {httpFetch} from './http-fetch.mjs';
import {createLocalLlmHost,OWNER_WAIT_MS} from './local-llm-host/host.mjs';
import {createLocalLlmRoutes} from './local-llm-host/routes.mjs';
import {createControl} from './control.mjs';
import {createControlRoutes} from './control-routes.mjs';
import {createHostOps} from './host-ops.mjs';
import {createWorkflowRunner} from './workflow-jobs.mjs';
import {createGpuWindow} from './gpu-window.mjs';
import {createGpuScheduler,createSensors} from './gpu-scheduler.mjs';
import {createPriorities} from './priorities.mjs';

// One proxy per Pworker home (all limits live in it; two proxies would double the effective provider rate). `pworker serve` records
// {pid, host, port} in <home>/server.json; a second serve for the same home refuses while that server answers, and clients without an
// explicit URL or port use the recorded port.
export {serverRecordFile,readServerRecord};
const alive=pid=>{try{process.kill(pid,0);return true;}catch(e){return e.code==='EPERM';}};
/** The live proxy of this home ({pid, host, port}) or null: its process exists and its /health answers on the recorded port. */
export async function liveServer(home,{fetchImpl=httpFetch}={}){
  const r=readServerRecord(home);
  if(!r||!alive(r.pid))return null;
  const host=!r.host||r.host==='0.0.0.0'||r.host==='::'?'127.0.0.1':r.host;
  try{const res=await fetchImpl(`http://${host.includes(':')?`[${host}]`:host}:${r.port}/health`,{signal:AbortSignal.timeout(1500)});await res.text().catch(()=>{});return res.ok?r:null;}catch{return null;}
}

/**
 * The request tags of a task submission (the headers of POST /v1/tasks): purpose, run, priority, cache and client name. A task's model
 * calls carry them, so the submitter's budget, run accounting, priority class and purpose rules apply to its phases; without a purpose
 * header the calls keep the server's own purpose `pworker:tasks`.
 */
export function taskTags(headers={}) {
  const get=name=>{const v=headers[name];return typeof v==='string'&&v.trim()?v.trim().slice(0,200):null;};
  const tags={purpose:get('x-pworker-purpose'),run:get('x-pworker-run'),priority:get('x-pworker-priority'),cache:get('x-pworker-cache'),client:get('x-client-name'),job:get('x-pworker-job')};
  if(tags.job&&!/^job-[a-f0-9]{12}$/.test(tags.job))tags.job=null;
  if(tags.priority&&!['interactive','high','normal','low','background'].includes(tags.priority)&&!(Number(tags.priority)>=1&&Number(tags.priority)<=100))tags.priority=null;
  if(tags.cache&&!['use','strict','record','off'].includes(tags.cache))tags.cache=null;
  const set=Object.fromEntries(Object.entries(tags).filter(([,v])=>v!=null));
  return Object.keys(set).length?set:null;
}

export function createOps({config,inproc,home,hostOps=null}) {
  const store=jobStore(home);
  const waiters=new Map();
  const abort=new AbortController();let shuttingDown=false;
  const client=createPworkerClient({url:'http://pworker.local',fetchImpl:inproc,purpose:'pworker:tasks',autostart:false,env:{}});
  const worker=new Pworker({client,config,home,signal:abort.signal,hostOps,onProgress:event=>{
    if(shuttingDown)return;
    try{store.update(event.id,{...event,pid:process.pid});}catch(error){console.error(`task ${event.id}: progress not saved: ${error.message}`);}
    for(const wake of waiters.get(event.id)??[])wake();
    waiters.delete(event.id);
  }});
  let scheduled=false;
  function schedule() {
    if(scheduled)return;
    scheduled=true;
    setImmediate(()=>{scheduled=false;worker.flush().catch(error=>console.error(`task flush failed: ${error?.message??error}`));});
  }
  function view(id) {
    const row=store.view(id);
    if(!row)return null;
    return {...row,kind:'task',status:row.status==='completed'?'finished':row.status,log:[],log_total:0};
  }
  /** `tags` {purpose, run, priority, cache, client}: the submitter's request tags, given to every model call of the task (and kept for a recovery). */
  function start(kind,args,tags=null) {
    if(kind!=='task')throw new Error('Only declarative phased tasks are supported');
    if(!args||Object.keys(args).some(k=>!['task','input','currentWorkingDirectory'].includes(k)))throw new Error('Only task, input and currentWorkingDirectory are accepted');
    validateTask(args.task);
    const task=structuredClone(args.task);
    const cwd=args.currentWorkingDirectory??args.input?.currentWorkingDirectory??null;
    const directory=cwd?fs.realpathSync(path.resolve(cwd)):null;
    if(directory&&!fs.statSync(directory).isDirectory())throw new Error('Working directory is not a directory');
    const row=store.create({request:task,input:args.input??{},currentWorkingDirectory:directory});
    store.update(row.id,{pid:process.pid,executionOwner:'server',...(tags?{tags}:{})});
    worker.enqueue(task,args.input??{},{id:row.id,currentWorkingDirectory:directory,tags});
    schedule();
    return view(row.id);
  }
  async function wait(id,seconds=0) {
    const row=view(id);
    if(!row)return null;
    if(['queued','running','waiting'].includes(row.status)&&seconds>0)await new Promise(resolve=>{
      const wake=()=>{clearTimeout(timer);waiters.get(id)?.delete(wake);resolve();};
      const timer=setTimeout(wake,Math.min(seconds,60)*1000);
      if(!waiters.has(id))waiters.set(id,new Set());
      waiters.get(id).add(wake);
    });
    return view(id);
  }
  function recover(){
    for(const row of store.list({raw:true})){
      if(!['waiting','queued'].includes(row.status))continue;
      if(row.pid){try{process.kill(row.pid,0);continue;}catch(e){if(e.code!=='ESRCH')continue;}}
      const checkpoint=row.checkpoint;
      if(!checkpoint&&!(row.status==='queued'&&row.executionOwner==='server'))continue;
      try{
        const task=checkpoint?.task??row.request;validateTask(task);
        worker.enqueue(task,row.input,{id:row.id,currentWorkingDirectory:row.currentWorkingDirectory,checkpoint,tags:row.tags??null});
        store.update(row.id,{pid:process.pid,executionOwner:'server',waitingReason:'Recovered pending phase',error:null});
      }catch(error){store.update(row.id,{status:'failed',error:`Checkpoint recovery refused: ${error.message}`});}
    }
    if(worker.pending.length)schedule();
  }
  function close(){
    if(shuttingDown)return;
    shuttingDown=true;abort.abort();
    // A home whose jobs folder is gone (removed under a running server) has no pending task to hand back to the next server.
    let rows;try{rows=store.list({raw:true});}catch(error){if(error.code==='ENOENT')return;throw error;}
    for(const row of rows)if(row.executionOwner==='server'&&row.pid===process.pid&&['waiting','queued'].includes(row.status))store.update(row.id,{pid:null,waitingReason:'Waiting for worker restart'});
  }
  const cancel=id=>{const row=store.read(id);if(!row)return null;worker.cancel(id);return view(id);};
  // a hot reload: later phases read the new configuration (tiers, batching, task settings)
  const setConfig=next=>{worker.config=next;};
  return {start,wait,get:view,list:()=>store.list().slice(0,50).map(r=>view(r.id)),store,recover,close,cancel,setConfig};
}

/** What listens on `host:port`: 'pworker' when its /health has the shape of ours, else 'other' (another program, or nothing that answers). */
export async function identifyListener(host,port,{fetchImpl=httpFetch}={}){
  const target=!host||host==='0.0.0.0'||host==='::'?'127.0.0.1':host;
  try{
    const res=await fetchImpl(`http://${target.includes(':')?`[${target}]`:target}:${port}/health`,{signal:AbortSignal.timeout(1500)});
    const body=res.ok?await res.json().catch(()=>null):null;
    if(body&&body.ok===true&&typeof body.uptime_s==='number'&&body.tiers!==undefined&&body.upstreams!==undefined)return 'pworker';
    await res.body?.cancel?.().catch(()=>{});
  }catch{}
  return 'other';
}

const LOOPBACK=/^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
/** Whether a request comes from this machine (the in-process transport, or a loopback socket): the reload and drain routes are local-only. */
export const localRequest=req=>req.trusted===true||LOOPBACK.test(String(req.socket?.remoteAddress??''));
const formatReload=r=>r.ok
  ?[`configuration reloaded: ${r.changes.length?`${r.changes.length} change${r.changes.length===1?'':'s'}`:'no change'}`,...r.changes.map(l=>`  ${l}`),
    ...(r.restartNeeded?.length?[`  not applied until a restart: ${r.restartNeeded.join(', ')}`]:[]),...(r.retired?.length?[`  removed, finishing their requests: ${r.retired.join(', ')}`]:[]),...r.warnings.map(w=>`  warning: ${w}`)]
  :[`configuration reload refused${r.partial?' (partly applied)':''}; the running configuration is kept:`,...r.errors.map(e=>`  error: ${e}`),...(r.warnings??[]).map(w=>`  warning: ${w}`)];
export {formatReload};

/**
 * `localLlmOptions` are seams of the local-llm host (lib/local-llm-host/host.mjs), for tests. `loadConfig()` returns the merged
 * configuration a reload applies (serve: the same layers it started with); `onDrained()` runs after a drain (serve: exit).
 */
export async function createPworkerServer({config,env=process.env,coreOptions={},localLlmOptions={},loadConfig=()=>loadLayers({env}).config,onDrained=null,log:say=line=>console.error(line)}={}) {
  const http=await import('node:http');
  const dataDir=expandHome(config.dataDir??path.join(pworkerHome(env),'data'));
  const home=serverHome(config,env);
  // A proxy that never starts a model (neverStartModels) has no local-llm engine host either: no runner ownership, no reaping.
  if(config.neverStartModels)config={...config,localLlm:{...(config.localLlm??{}),enabled:false}};
  let ops,controlRoutes,listenUrl=null;
  const routes=async(req,res,url,{sendJson,readJson})=>{
    const p=url.pathname;
    // Hot reload and drain (pworker reload, pworker stop --drain): authenticated like every route, and only from this machine.
    if(req.method==='POST'&&(p==='/v1/control/reload'||p==='/v1/control/drain')){
      if(!localRequest(req))return sendJson(res,403,{error:{type:'forbidden',message:`${p} is accepted only from this machine`}});
      if(p==='/v1/control/reload'){const r=reload();return sendJson(res,r.ok?200:422,{...r,summary:formatReload(r)});}
      const body=await readJson(req)??{};
      const timeoutS=Math.max(0,Math.min(Number(body.timeoutS??600)||0,86400));
      const started=drain({timeoutMs:timeoutS*1000});
      return sendJson(res,202,{draining:true,in_flight:started.inFlight,timeout_s:timeoutS});
    }
    if(core.draining&&req.method==='POST'&&(p==='/v1/tasks'||p==='/v1/control/jobs'))return sendJson(res,503,{error:{type:'draining',message:'the proxy is stopping (pworker stop --drain); submit again shortly'}},{'retry-after':'15'});
    // The engine's admin routes (/v1/local-llm/*); they answer before the task routes and before the request admission.
    const engine=await engineRoutes(req,res,url,{sendJson});
    if(engine!==false)return engine;
    // The control plane (/v1/control/*): jobs, the GPU window, the status.
    const controlled=await controlRoutes(req,res,url,{sendJson,readJson});
    if(controlled!==false)return controlled;
    if(req.method==='POST'&&/^\/v1\/tasks\/[^/]+\/cancel$/.test(p)){
      try{const row=ops.cancel(decodeURIComponent(p.split('/')[3]));return row?sendJson(res,200,row):sendJson(res,404,{error:{type:'not_found',message:'No such task'}});}
      catch(error){return sendJson(res,400,{error:{type:'invalid_task_id',message:error.message}});}
    }
    if(/^\/v1\/(?:lambdas|run|jobs|calls)(?:\/|$)/.test(p))return sendJson(res,410,{error:{type:'unsupported_task_format',message:'Legacy execution and call APIs were removed. Submit a declarative phase map to /v1/tasks.'}});
    if(req.method==='POST'&&p==='/v1/tasks') {
      try {
        const body=await readJson(req);
        if(!body||typeof body!=='object'||Array.isArray(body))throw new Error('A task request object is required');
        const op=ops.start('task',body,taskTags(req.headers));
        return sendJson(res,202,{id:op.id,kind:'task',status:op.status,phase:op.phase});
      } catch(error){return sendJson(res,400,{error:{type:'invalid_task',message:error.message}});}
    }
    if(req.method==='GET'&&p==='/v1/ops')return sendJson(res,200,{data:ops.list()});
    if(req.method==='GET'&&p.startsWith('/v1/ops/')) {
      try {
        const row=await ops.wait(decodeURIComponent(p.slice('/v1/ops/'.length)),Math.max(0,Math.min(Number(url.searchParams.get('wait'))||0,60)));
        return row?sendJson(res,200,row):sendJson(res,404,{error:{type:'not_found',message:'No such task'}});
      } catch(error){return sendJson(res,400,{error:{type:'invalid_task_id',message:error.message}});}
    }
    return false;
  };
  // One local-llm host per Pworker home; nothing is created or bound until serve() acquires the home or the engine is first used. The home
  // is the server's own (serverHome: config.taskHome, else the Pworker home of `env`), whatever its data folder is, so a server built
  // for a scratch folder with a taskHome never reaches the real ~/.pworker; for `pworker serve` it is PWORKER_HOME.
  const localLlm=createLocalLlmHost({config,home,env,log:line=>console.error(line),...localLlmOptions});
  const engineRoutes=createLocalLlmRoutes({host:localLlm,gate:()=>Object.values(core.gates)[0]??null});
  let core=null;
  // The priorities file (config.priorities: a Markdown file with one json block) decides the class of every request and job.
  const priorities=createPriorities({file:config.priorities?expandHome(config.priorities):null,log:line=>console.error(line)});
  const control=createControl({home,limiters:()=>core?.limiters??{},priorities,log:line=>console.error(line)});
  core=createCore({config,env,dataDir,proxyToken:resolveProxyToken(config,env),localLlm,control,priorities,...coreOptions,routes});
  const inproc=inprocFetch(core.handle);
  const hostOps=createHostOps({ops:config.hostOps??{},logDir:path.join(home,'logs'),proxyUrl:()=>listenUrl??''});
  ops=createOps({config,inproc,home,hostOps});
  const jobClient=createPworkerClient({url:'http://pworker.local',fetchImpl:inproc,purpose:'pworker:jobs',autostart:false,env:{}});
  const workflows=createWorkflowRunner({control,home,log:line=>console.error(line),makeWorker:()=>new Pworker({client:jobClient,config,hostOps,home})});
  const gpuWindow=config.gpuWindow&&config.gpuWindow.enabled!==false?createGpuWindow({config:config.gpuWindow,restoreOnlyIfHealthy:config.neverStartModels===true,control,home,log:line=>console.error(line),
    inFlight:name=>(core.limiters[name]?.active??0)+(core.limiters[name]?.depth??0)}):null;
  // The GPU scheduler (gpu-scheduler.mjs): only with a GPU window to run exclusive steps in, and only when enabled.
  // neverStartModels: the scheduler never restarts the model server either (a server stopped on purpose stays stopped)
  const sc=config.scheduler&&config.neverStartModels?{...config.scheduler,qwen:{...(config.scheduler.qwen??{}),autoRestart:false}}:config.scheduler;
  const scheduler=gpuWindow&&sc&&sc.enabled!==false?createGpuScheduler({config:sc,home,control,gpuWindow,launcher:config.gpuWindow.launcher,sharedEnv:sc.sharedEnv??{},
    limiter:()=>core.limiters[sc.upstream??config.gpuWindow.upstream]??null,log:line=>console.error(line),priorities,
    sense:createSensors({diskPath:sc.disk?.path??'/',serverUrl:core.upstreams[sc.upstream??config.gpuWindow.upstream]?.baseUrl??null})}):null;
  controlRoutes=createControlRoutes({control,workflows,gpuWindow,hostOps,core,scheduler,priorities,home,kindsDir:sc?.kindsDir??null});
  const server=http.createServer((req,res)=>{core.handle(req,res).catch(()=>{try{res.destroy();}catch{}});});
  server.requestTimeout=0;server.headersTimeout=30000;server.keepAliveTimeout=5000;
  /** Re-reads the configuration (loadConfig) and applies it in place (core.reload); -> its report. Nothing changes on any error. */
  function reload(){
    let next;
    try{next=loadConfig();}catch(error){const r={ok:false,errors:[`the configuration could not be read: ${error.message}`],warnings:[]};for(const l of formatReload(r))say(l);return r;}
    const r=core.reload(next);
    if(r.ok){config=next;ops.setConfig(next);}
    for(const l of formatReload(r))say(l);
    return r;
  }
  /** Stops taking new requests and resolves once the requests in progress have finished, or after `timeoutMs`; then onDrained. */
  let drainPromise=null;
  function drain({timeoutMs=600_000}={}){
    const first=drainPromise==null,started=core.drain();
    if(first){
      say(`draining: no new requests; ${started.inFlight} in progress${timeoutMs?`, waiting up to ${Math.round(timeoutMs/1000)} s`:''}`);
      drainPromise=(async()=>{
        const deadline=Date.now()+timeoutMs;
        // a moment first: the answer to the drain request goes out before an idle proxy closes its connections
        await new Promise(r=>setTimeout(r,250));
        while(core.inFlight()>0&&Date.now()<deadline)await new Promise(r=>setTimeout(r,200));
        const left=core.inFlight();
        say(left?`drain timeout: ${left} requests still in progress are cut`:'drained: every request in progress has finished');
        // the in-process tasks and workflow jobs stop and are handed to the next proxy before their held calls are answered 503
        try{workflows.close();ops.close();}catch(error){say(`drain: handing tasks back failed: ${error?.message??error}`);}
        core.drainDone();
        await onDrained?.({left});
        return {left};
      })();
    }
    return started;
  }
  return {core,ops,server,reload,drain,drained:()=>drainPromise,localLlm,control,workflows,gpuWindow,hostOps,scheduler,handle:core.handle,fetch:inproc,
    address:()=>server.address(),
    listen:(port,host='127.0.0.1')=>new Promise((resolve,reject)=>{
      server.once('error',reject);server.listen(port,host,()=>{
        server.off('error',reject);
        const a=server.address();listenUrl=`http://${!host||host==='0.0.0.0'||host==='::'?'127.0.0.1':host.includes(':')?`[${host}]`:host}:${a.port}`;
        core.boot();ops.recover();workflows.recover();gpuWindow?.recover();scheduler?.start();resolve(a);
      });
    }),
    close:async()=>{
      // The listener is released and the engine drained even when handing the pending tasks back fails; that error is raised after.
      let failure=null;
      try{scheduler?.stop();workflows.close();control.flush();}catch(error){failure=error;}
      try{ops.close();}catch(error){failure=error;}
      server.close();server.closeAllConnections?.();
      // The engine is drained before close() returns, so the process that exits next leaves no runner and no ownership behind.
      await Promise.all([...Object.values(core.starters).map(s=>s.stop?.()),localLlm.drain()]);
      if(failure)throw failure;
    },
  };
}

/** `localLlmOptions` and `ownerWaitMs` are seams for tests (see createPworkerServer and the local-llm host). */
export async function serve({port=null,host=null,project=null,env=process.env,log=console.log,localLlmOptions={},ownerWaitMs=OWNER_WAIT_MS}={}) {
  const home=ensureUserHome(env);
  for(const file of home.written)log(`wrote ${file}`);
  const other=await liveServer(home.home);
  if(other){log(`a Ploinky Workers proxy for ${home.home} already runs (pid ${other.pid}, port ${other.port}); one proxy per home keeps the provider limits shared`);return {already:true,...other};}
  const {config,layers}=loadLayers({project,env});
  // a reload reads the same layers again; a drain ends with the normal shutdown (tasks handed back, local models stopped) and exit
  const server=await createPworkerServer({config,env,localLlmOptions:{log:line=>log(line),...localLlmOptions},log:line=>log(line),
    loadConfig:()=>loadLayers({project,env}).config,onDrained:async()=>{try{await server.close();}finally{process.exit(0);}}});
  const p=Number(port??env.PWORKER_PORT??config.server?.port??18080),h=host??config.server?.host??'127.0.0.1';
  // Ownership of the home's engine, and the reaping of runners an earlier process left behind, come first: a predecessor that is
  // still draining is waited for (OWNER_WAIT_MS). Another pworker of this home means this one must not run; any other refusal
  // leaves the proxy up with the engine unavailable, and the refusal is what every engine use reports.
  try{await server.localLlm.acquire({waitMs:ownerWaitMs});}
  catch(error){
    if(error?.code==='owner_held'){await server.close();log(`a Ploinky Workers proxy for ${home.home} already runs the local models (${error.message})`);return {already:true};}
    log(`the local-llm engine is unavailable: ${error?.message??error}`);
  }
  if(server.localLlm.capsRefusal)log(`the local-llm engine is unavailable: ${server.localLlm.capsRefusal.message}`);
  try{await server.listen(p,h);}catch(error){
    await server.close();
    if(error.code==='EADDRINUSE'){
      if(await identifyListener(h,p)==='pworker'){log(`a Ploinky Workers proxy already listens on ${h}:${p}`);return {already:true};}
      log(`port ${p} on ${h} is taken by another program, not by a Ploinky Workers proxy; stop it or choose another port with --port`);
      return {conflict:true};
    }
    throw error;
  }
  const address=server.address?.()??null,actual=typeof address?.port==='number'?address.port:p;
  const recordFile=serverRecordFile(home.home);
  fs.writeFileSync(recordFile,JSON.stringify({pid:process.pid,host:h,port:actual,startedAt:new Date().toISOString()})+'\n',{mode:0o600});
  process.on('exit',()=>{try{if(readServerRecord(home.home)?.pid===process.pid)fs.unlinkSync(recordFile);}catch{}});
  log(`Ploinky Workers listening on http://${h}:${actual} (layers: ${layers.join(' < ')})`);
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{await server.close();process.exit(0);});
  // SIGHUP: the same hot reload as `pworker reload` (the report goes to this log)
  process.on('SIGHUP',()=>{try{server.reload();}catch(error){log(`configuration reload failed: ${error?.message??error}`);}});
  return server;
}
