const fs=require('fs');const auth=JSON.parse(fs.readFileSync('.tmp/mermaid-staging-auth.json','utf8'));const api='https://api.sammy2.party';const cookie=auth.sessionCookie.split(';')[0];
async function call(path,opts={}){const r=await fetch(api+path,{...opts,headers:{cookie,origin:'https://app.sammy2.party',...opts.headers},signal:AbortSignal.timeout(30000)});if(!r.ok)throw Error(path+' HTTP '+r.status);return r.json()}
module.exports={call,cookie,api};
