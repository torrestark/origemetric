// Independent browser audit. Default targets local private preview only; no production integration calls.
import {chromium} from '@playwright/test';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
const base=process.env.AUDIT_BASE_URL ?? 'http://127.0.0.1:8795';
if(!['localhost','127.0.0.1'].includes(new URL(base).hostname))throw new Error('This audit writes local fixtures; remote execution is disabled.');
await mkdir('work',{recursive:true});await mkdir('docs/validation',{recursive:true});
const vars=Object.fromEntries((await readFile('work/.dev.vars','utf8').catch(()=>readFile('.dev.vars','utf8'))).split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]));
const channel=process.env.E2E_BROWSER_CHANNEL || (process.platform==='win32'?'msedge':undefined);
const browser=await chromium.launch({...(channel?{channel}:{}),headless:true});const context=await browser.newContext();const page=await context.newPage();
const checks=[],errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error'&&/Content Security Policy|Uncaught|SyntaxError/.test(m.text()))errors.push(m.text());});
const check=(ok,message)=>{if(!ok)throw new Error(message);checks.push(message);};
async function unlock(p){await p.goto(base);await p.locator('input[name=key]').fill(vars.PREVIEW_ACCESS_KEY);await p.getByRole('button',{name:'Unlock / Acessar'}).click();await p.locator('#auth-form').waitFor();}
async function register(p,email){await p.locator('#tab-register').click();await p.locator('#auth-form [name=name]').fill('Independent local audit');await p.locator('#auth-form [name=email]').fill(email);await p.locator('#auth-form [name=password]').fill('Local-fixture-password-42');await p.locator('#auth-submit').click();await p.locator('#app-view').waitFor({state:'visible'});await p.locator('#kpis .kpi').first().waitFor();}
async function api(p,path,method='GET',data){return p.evaluate(async ({path,method,data})=>{const r=await fetch(path,{method,credentials:'same-origin',headers:{'Content-Type':'application/json','X-Requested-With':'Tracker'},body:data===undefined?undefined:JSON.stringify(data)});return {status:r.status,data:await r.json().catch(()=>({}))};},{path,method,data});}
const server=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end(`<a id="pay" href="http://127.0.0.1:8797/pay?coupon=fixture">Checkout</a><script src="${base}/tracker.js" data-public-key="${server.publicKey??''}" data-consent-required data-checkout-origins="http://127.0.0.1:8797"></script>`);});
let started=false;
try {
 for(const path of ['/','/api/auth/register','/readyz']){const r=await fetch(base+path);check(r.status===401,'Private preview protects anonymous '+path);}
 await unlock(page);const ownerEmail=`audit-owner-${Date.now()}@example.com`;await register(page,ownerEmail);check(true,'Private preview unlock and real UI registration');
 const me=(await api(page,'/api/me')).data,dash=me.dashboards[0],d=`/api/dashboards/${dash.id}`;server.publicKey=dash.public_key;
 await page.locator('.nav-tab[data-view=integrations]').click();await page.locator('#integrations-form [name=origins]').fill('http://127.0.0.1:8796');await page.locator('#integrations-form button[type=submit]').click();await page.getByText('Configuração salva.',{exact:true}).waitFor();check(true,'Integration origin configured through UI');
 const tk=(await api(page,d+'/api-tokens','POST',{name:'Independent local fixture'})).data.token;
 await new Promise(r=>server.listen(8796,'127.0.0.1',r));started=true;
 const landing=await browser.newPage();let posts=0;landing.on('request',r=>{if(r.url().includes('/api/collect')&&r.method()==='POST')posts++;});
 await landing.goto('http://127.0.0.1:8796/?utm_source=meta&utm_campaign=Independent%7C991');
 check(posts===0,'No collector network request before consent');check(!(await landing.locator('#pay').getAttribute('href')).includes('visitor_id'),'No checkout identifier before consent');
 const collected=landing.waitForResponse(r=>r.url().includes('/api/collect')&&r.request().method()==='POST');await landing.evaluate(()=>window.Tracker.grantConsent());check((await collected).status()===200,'Granted consent sends actual cross-origin POST/preflight to private preview collector');
 const visitor=await landing.evaluate(()=>window.Tracker.visitorId);check((await landing.locator('#pay').getAttribute('href')).includes('visitor_id'),'Checkout decorated after consent');
 await landing.evaluate(()=>window.Tracker.revokeConsent());check(!(await landing.locator('#pay').getAttribute('href')).includes('visitor_id'),'Revocation restores original checkout URL');
 const h={'Content-Type':'application/json','x-api-token':tk};const fixture={order_id:'independent-'+Date.now(),status:'approved',amount_cents:1550,visitor_id:visitor};
 const testResult=await (await fetch(base+'/api/ingest/orders',{method:'POST',headers:h,body:JSON.stringify({...fixture,isTest:true})})).json();check(testResult.test&&testResult.saved===false,'isTest validates without saving');
 check((await fetch(base+'/api/ingest/orders',{method:'POST',headers:h,body:JSON.stringify(fixture)})).status===200,'Authenticated local gateway sample received');
 const summary=(await api(page,d+'/summary')).data;check(summary.orders.approved===1&&summary.revenue.grossCents===1550,'Financial summary matches independently known fixture');check(summary.breakdown.some(r=>r.campaign_name==='Independent'),'Visitor touch attributes approved order');
 check((await api(page,d+'/meta/oauth/start','POST',{})).status===503,'Homologation disables outbound Meta routes');
 const otherContext=await browser.newContext(),other=await otherContext.newPage();await unlock(other);const otherEmail=`audit-viewer-${Date.now()}@example.com`;await register(other,otherEmail);
 check((await api(other,d+'/summary')).status===404,'Second account cannot read first account report');
 await api(page,d+'/members','POST',{email:otherEmail,role:'viewer'});check((await api(other,d+'/summary')).status===200,'Explicit viewer membership grants intended report access');
 check((await api(other,d+'/integrations','POST',{origins:[]})).status===403,'Viewer cannot change integration credentials');
 await page.locator('.nav-tab[data-view=overview]').click();await page.locator('#refresh').click();await page.screenshot({path:'docs/validation/independent-private-preview.png',fullPage:true});
 await page.getByRole('button',{name:'Sair',exact:true}).click();await page.locator('#auth-view').waitFor({state:'visible'});check((await api(page,'/api/me')).status===401,'Logout revokes actual browser session');
 await page.locator('#auth-form [name=email]').fill(ownerEmail);await page.locator('#auth-form [name=password]').fill('Local-fixture-password-42');await page.locator('#auth-submit').click();await page.locator('#app-view').waitFor({state:'visible'});check(true,'Existing account signs back in through UI');
 check(errors.length===0,'No JavaScript or CSP errors during independent browser path');
 const result={runtime:'Wrangler local private preview + D1 + Queues',checks,external_integrations:'disabled; no Meta/gateway provider calls',synthetic_local_fixtures:true};await writeFile('docs/validation/independent-browser.json',JSON.stringify(result,null,2));console.log(JSON.stringify({ok:true,count:checks.length,checks},null,2));
}finally{if(started)await new Promise(r=>server.close(r));await browser.close();}
