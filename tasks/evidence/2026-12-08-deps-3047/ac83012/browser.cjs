require('tsx/cjs');
const fs=require('fs');const pw=require(require.resolve('@playwright/test',{paths:[process.cwd()+'/apps/web']}));
const {assertNoOverflow,assertNoClippedOverflow}=require('../apps/web/tests/playwright/audit-helpers.ts');
const {cookie}=require('./staging3047-client.cjs');const fixture=JSON.parse(fs.readFileSync('.tmp/mermaid-live/fixture.json','utf8'));
const app='https://app.sammy2.party';const errors=[];const results=[];
(async()=>{
const browser=await pw.chromium.launch({headless:true});
try{
for(const [name,viewport] of [['mobile',{width:375,height:667}],['desktop',{width:1280,height:800}]]){
const context=await browser.newContext({viewport});
const split=cookie.indexOf('=');await context.addCookies([{name:cookie.slice(0,split),value:cookie.slice(split+1),domain:'.sammy2.party',path:'/',httpOnly:true,secure:true,sameSite:'Lax'}]);
const page=await context.newPage();page.on('response',async r=>{if(r.status()===503&&r.url().includes('/api/auth/get-session')){let b=await r.json().catch(()=>({}));console.log(JSON.stringify({auth503:{path:new URL(r.url()).pathname,error:b.error,code:b.code,message:b.message}}));}});page.setDefaultTimeout(20000);page.setDefaultNavigationTimeout(30000);page.on('pageerror',e=>errors.push({viewport:name,message:e.message.slice(0,250)}));
try{
for(const path of ['/dashboard','/projects','/settings']){
const authReady=page.waitForResponse(r=>r.url().includes('/api/auth/get-session'),{timeout:30000}); const r=await page.goto(app+path,{waitUntil:'domcontentloaded'});if(!r?.ok())throw new Error('Navigation HTTP '+r?.status()); const authResponse=await authReady; if(authResponse.status()!==200)throw new Error('Browser auth HTTP '+authResponse.status()); const authPayload=await authResponse.json();if(!authPayload?.session||!authPayload?.user)throw new Error('Browser session missing');
await pw.expect(page.locator('#main-content')).toBeVisible({timeout:30000});
await pw.expect(page.getByRole('button',{name:'Sign in with GitHub',exact:true})).toHaveCount(0); await pw.expect(page.getByText('Could not verify your session.',{exact:true})).toHaveCount(0); await pw.expect(page.locator('#main-content')).not.toBeEmpty(); const heading={'/dashboard':'Simple Agent Manager','/projects':'Projects','/settings':'Settings'}[path]; await pw.expect(page.locator('#main-content').getByRole('heading',{name:heading,exact:true})).toBeVisible({timeout:30000}); await page.screenshot({path:'.tmp/mermaid-live/navigation-'+name+'-'+path.slice(1)+'.png',fullPage:true});
results.push({viewport:name,path,status:'PASS'});console.log('Navigation '+name+' '+path+' PASS');
}
const authReady=page.waitForResponse(r=>r.url().includes('/api/auth/get-session'),{timeout:30000}); await page.goto(app+'/projects/'+fixture.projectId+'/library?preview='+fixture.fileId,{waitUntil:'domcontentloaded'}); const authResponse=await authReady; if(authResponse.status()!==200)throw new Error('Browser auth HTTP '+authResponse.status()); const authPayload=await authResponse.json();if(!authPayload?.session||!authPayload?.user)throw new Error('Browser session missing');
await pw.expect(page.locator('[role="dialog"] [data-testid="mermaid-diagram"] > svg')).toHaveCount(3,{timeout:45000});
await pw.expect(page.getByText('Mermaid diagram error',{exact:true})).toHaveCount(1,{timeout:30000});
await pw.expect(page.getByText('Staging verified',{exact:true})).toBeVisible();
const inert=await page.locator('[role="dialog"] [data-testid="mermaid-diagram"]').evaluateAll(els=>els.every(el=>!el.querySelector('script,foreignObject,[onload],[onerror]')));
if(!inert||await page.evaluate(()=>window.__pwned!==undefined))throw new Error('Active SVG content');
await assertNoOverflow(page);if(typeof assertNoClippedOverflow==='function')await assertNoClippedOverflow(page);
await page.screenshot({path:'.tmp/mermaid-live/library-'+name+'.png',fullPage:true}); await page.getByText('Mermaid diagram error',{exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:'.tmp/mermaid-live/library-error-'+name+'.png',fullPage:true});
await page.getByRole('button',{name:'Close preview',exact:true}).click(); await pw.expect(page.locator('[data-testid="library-preview-root"]')).toHaveCount(0); await pw.expect(page.locator('body > div[id^="dmermaid-"]')).toHaveCount(0);results.push({viewport:name,persistedLibraryMermaid:3,invalidSourceFallback:1,inertSvg:true,previewModal:'PASS',overflow:'PASS',modalCloseCleanup:'PASS'});
}catch(e){await page.screenshot({path:'.tmp/mermaid-live/failure-'+name+'.png',fullPage:true});throw e}finally{await context.close()}
}
if(errors.length)throw new Error('Browser page errors: '+JSON.stringify(errors));
fs.writeFileSync('.tmp/mermaid-live/results.json',JSON.stringify({results,errors},null,2));console.log(JSON.stringify({results,errors}));
}finally{await browser.close()}
})().catch(e=>{fs.writeFileSync('.tmp/mermaid-live/failure.json',JSON.stringify({message:e.message,results,errors},null,2));console.error(e.message.slice(0,1000));process.exit(1)});
