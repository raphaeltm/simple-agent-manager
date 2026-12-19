// @ts-expect-error Self-contained JavaScript is embedded for the native Node supervisor.
import { canonicalSourceBootstrap } from '../../../../scripts/deploy/installer-source-cache.mjs';
// The builder container's Node supervisor. It runs inside the container as
// `node -e <source>`, not in the Worker, so it stays source text: the builder
// passes it unchanged as the container entrypoint.
// Native API references: /containers/api/durable-object-container/ (2026-09-30).
export const BUILDER_SUPERVISOR: string = String.raw`
const http = require('node:http');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
let state = 'running';
// Records which setup step failed without command text: only the step, an exit
// code, or one of the installer's own fixed-string errors.
let failure;
const reason = error => { const message = String(error && error.message || ''); return /^[A-Z][A-Za-z0-9 ()]{3,100}$/.test(message) ? message : (error && Number.isSafeInteger(error.status) ? 'exit ' + error.status : 'unexpected error'); };
fs.mkdirSync('/sam/job', {recursive:true,mode:448});
if(process.env.SAM_ENGINE_CHECKPOINT)fs.writeFileSync('/sam/job/checkpoint.json',process.env.SAM_ENGINE_CHECKPOINT,{mode:384});
const boot = 'set -eu; umask 077; export DEBIAN_FRONTEND=noninteractive; apt-get update -qq; apt-get install -y -qq --no-install-recommends git ca-certificates; test "$(git -C /sam/source rev-parse HEAD)" = "$SAM_SOURCE_COMMIT"; exec bash /sam/source/scripts/deploy/installer-builder-bootstrap.sh';
async function begin(){
 try {
  if(process.env.SAM_BUILD_FIT_ONLY==='1'){const {execFileSync}=require('node:child_process');execFileSync('git',['clone','https://github.com/raphaeltm/simple-agent-manager.git','/sam/source'],{stdio:'ignore'});execFileSync('git',['-C','/sam/source','checkout','--detach',process.env.SAM_SOURCE_COMMIT],{stdio:'ignore'});}
  // The internal repo read token is needed only for the clone: the engine never sees it.
  else { try { await (${canonicalSourceBootstrap})(); } finally { delete process.env.SAM_SOURCE_TOKEN; } }
  const child = spawn('sh', ['-c', boot], {stdio:['ignore','pipe','pipe'],env:process.env});
  // Keep a short tail of the engine output for a failure report. The engine is
  // built for public CI logs; exact secret values are scrubbed again here.
  const secrets = Object.entries(process.env).filter(([name,value]) => typeof value === 'string' && value.length >= 12 && /TOKEN|SECRET|KEY|PASSPHRASE|NONCE|PASSWORD|CREDENTIAL/i.test(name)).map(([,value]) => value);
  const tail = [];
  const keep = line => { let text = String(line); for (const value of secrets) text = text.split(value).join('[redacted]'); tail.push(text.slice(0, 400)); if (tail.length > 40) tail.shift(); };
  const readline = require('node:readline');
  readline.createInterface({input:child.stdout}).on('line', keep);
  readline.createInterface({input:child.stderr}).on('line', keep);
  child.once('error', () => {failure={step:'bootstrap',tail};state='failed';});
  child.once('close', code => {if(code!==0){failure={step:'bootstrap',code,tail};state='failed';}else bundleService();});
 }catch(error){failure={step:'source',reason:reason(error)};state='failed';}
}
// After a successful deploy, build the deployed commit's own installation service
// bundle for the service's self-update. The deploy has already succeeded, so this
// step never fails the job: it only reports whether a bundle is available. It runs
// the deployed source's script with no credentials in its environment. It must also
// finish before the job deadline the builder passes, or a successful deploy would be
// recorded as timed out: with too little time left it is skipped and reported failed.
let serviceBundle;
const BUNDLE='/sam/job/service-bundle.js', BUNDLE_SCRIPT='/sam/source/apps/installer/scripts/service-artifact.mjs';
function bundleService(){
 if(!fs.existsSync(BUNDLE_SCRIPT)){serviceBundle={status:'unavailable'};state='completed';return;}
 const deadline=Number(process.env.SAM_SERVICE_BUNDLE_DEADLINE)||Infinity;
 const seconds=Math.min(Number(process.env.SAM_SERVICE_BUNDLE_TIMEOUT_SECONDS)||300,(deadline-Date.now())/1000);
 if(!(seconds>=30)){serviceBundle={status:'failed'};state='completed';return;}
 let settled=false;
 const finish=ok=>{
  if(settled)return;settled=true;clearTimeout(timer);
  let meta;try{const s=fs.statSync(BUNDLE+'.json');if(s.size<=1024)meta=JSON.parse(fs.readFileSync(BUNDLE+'.json','utf8'));}catch{}
  serviceBundle=ok&&meta&&/^[a-f0-9]{64}$/.test(meta.version)&&/^[a-f0-9]{64}$/.test(meta.sha256)&&Number.isSafeInteger(meta.bytes)?{status:'ready',version:meta.version,sha256:meta.sha256,bytes:meta.bytes}:{status:'failed'};
  state='completed';
 };
 const build=spawn(process.execPath,[BUNDLE_SCRIPT,BUNDLE],{cwd:'/sam/source',stdio:'ignore',detached:true,env:{PATH:process.env.PATH||'/usr/local/bin:/usr/bin:/bin',HOME:process.env.HOME||'/root'}});
 const timer=setTimeout(()=>{try{process.kill(-build.pid,'SIGKILL');}catch{}finish(false);},seconds*1000);
 build.once('error',()=>finish(false));
 build.once('close',code=>finish(code===0));
}
// Initial OS tooling is required before signed source storage/bootstrap.
const tools=spawn('sh',['-c','apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates curl'],{stdio:'ignore'});
tools.once('error',()=>{failure={step:'tools'};state='failed';});
tools.once('close',code=>{if(code===0)void begin();else{failure={step:'tools',code};state='failed';}});
http.createServer((req,res) => {
 if(req.method!=='GET'||(req.url!=='/status'&&req.url!=='/service-bundle')||req.headers.authorization!=='Bearer '+process.env.SAM_JOB_NONCE){res.writeHead(403);res.end();return;}
 if(req.url==='/service-bundle'){
  if(!serviceBundle||serviceBundle.status!=='ready'){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':'application/javascript','Content-Length':String(serviceBundle.bytes)});fs.createReadStream(BUNDLE).on('error',()=>res.destroy()).pipe(res);return;
 }
 let checkpoint;
 try { const s=fs.statSync('/sam/job/checkpoint.json');if(s.size<=16384)checkpoint=JSON.parse(fs.readFileSync('/sam/job/checkpoint.json','utf8')); }catch{}
 let sourceIdentity;
 try { const s=fs.statSync('/sam/source/.wrangler/installer-source-identity.json');if(s.size<=4096)sourceIdentity=JSON.parse(fs.readFileSync('/sam/source/.wrangler/installer-source-identity.json','utf8')); }catch{}
 let runtimeTrust;
 try { const s=fs.statSync('/sam/source/.wrangler/installer-runtime-trust.json');if(s.size<=4096)runtimeTrust=JSON.parse(fs.readFileSync('/sam/source/.wrangler/installer-runtime-trust.json','utf8')); }catch{}
 let result;
 try { const s=fs.statSync('/sam/job/checkpoint.json.result');if(s.size<=8192)result=JSON.parse(fs.readFileSync('/sam/job/checkpoint.json.result','utf8')); }catch{}
 res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({state,failure,checkpoint,sourceIdentity,runtimeTrust,result,serviceBundle}));
}).listen(8080,'0.0.0.0');
`;
