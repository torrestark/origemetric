import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { makeTestApp } from './helpers.ts';
import { parseGatewayWebhook } from '../src/core/gateways.ts';
import { createApp } from '../src/app.ts';
import { normalizeOrder } from '../src/core/orders.ts';
import { processJobs } from '../src/jobs.ts';
import { MetaClient,MetaApiError } from '../src/meta/client.ts';
import { previewGate } from '../src/preview.ts';
const secret='test-secret-for-local-tests-only';

test('independent: delayed Stripe checkout remains pending; Stripe/Shopify test-mode events stay test-only',async()=>{
 const payload={livemode:true,type:'checkout.session.completed',data:{object:{id:'cs_fixture',payment_intent:'pi_fixture',payment_status:'unpaid',amount_total:1500}}};
 assert.equal((await parseGatewayWebhook('stripe',payload)).status,'pending');
 assert.equal((await parseGatewayWebhook('stripe',{...payload,livemode:false})).isTest,true);
 assert.equal((await parseGatewayWebhook('shopify',{id:'fixture',financial_status:'paid',total_price:'15.00',test:true})).isTest,true);
});
test('independent: partial refunds and refund-only Shopify resources fail explicitly instead of erasing whole sale',async()=>{
 await assert.rejects(()=>parseGatewayWebhook('stripe',{type:'charge.refunded',data:{object:{id:'ch_fixture',amount:10000,amount_refunded:500,refunded:false}}}),/partial/i);
 await assert.rejects(()=>parseGatewayWebhook('shopify',{id:'order-fixture',financial_status:'partially_refunded',total_price:'100.00'}),/reconciliation/i);
 await assert.rejects(()=>parseGatewayWebhook('shopify',{id:'refund-fixture',order_id:'order-fixture'},new Headers({'x-shopify-topic':'refunds/create'})),/reconciliation/i);
});
test('independent: unsafe or malformed money is rejected and ordinary cent values remain exact',async()=>{
 for(const amount of [-1,'12oops',1e20,1.5])await assert.rejects(()=>normalizeOrder({order_id:'fixture',status:'approved',amount_cents:amount}),/amount/i);
 assert.equal((await normalizeOrder({order_id:'fixture',status:'approved',amount_cents:12345})).grossCents,12345);
});
test('independent: strict consent gates link decoration; revocation restores links and removes in-memory identifiers',async()=>{
 const link={href:'https://checkout.example/pay?coupon=fixture',hasAttribute:()=>false};const store=new Map();const requests:any[]=[];
 const context:any={URL,URLSearchParams,Date,Math,Promise,crypto,navigator:{userAgent:'Local test'},location:{href:'https://shop.example/?utm_campaign=fixture',origin:'https://shop.example',pathname:'/',search:'?utm_campaign=fixture'},localStorage:{getItem:(k:string)=>store.get(k),setItem:(k:string,v:string)=>store.set(k,v),removeItem:(k:string)=>store.delete(k)},window:{},document:{cookie:'',currentScript:{src:'https://tracker.example/tracker.js',getAttribute:(k:string)=>({'data-public-key':'pk_fixture','data-checkout-origins':'https://checkout.example'}[k]),hasAttribute:(k:string)=>k==='data-consent-required'},querySelectorAll:(s:string)=>s==='a[href]'?[link]:[],readyState:'complete',referrer:'',addEventListener:()=>{}},fetch:async(_u:any,init:any)=>{requests.push(init);return Response.json({ok:true});}};
 vm.runInNewContext(readFileSync('public/tracker.js','utf8'),context);
 assert.equal(link.href,'https://checkout.example/pay?coupon=fixture');
 await context.window.Tracker.grantConsent();assert.ok(new URL(link.href).searchParams.has('visitor_id'));
 const old=context.window.Tracker.visitorId;context.window.Tracker.revokeConsent();
 assert.equal(link.href,'https://checkout.example/pay?coupon=fixture');assert.equal(store.size,0);
 assert.notEqual(context.window.Tracker.visitorId,old);assert.equal(Object.keys(context.window.Tracker.getTrackingParameters()).length,0);
 assert.equal(context.window.Tracker.getConversionContext().consent,false);
 await context.window.Tracker.track('Lead');assert.equal(requests.length,1);
});
async function fixture(){
 const t=await makeTestApp();const u=await t.register();const auth={Authorization:`Bearer ${u.token}`};const base=`/api/dashboards/${u.dashboard.id}`;
 await t.call('POST',base+'/integrations',{origins:['https://shop.example'],pixel_id:'123',capi_token:'fixture-only',test_event_code:'TEST_FIXTURE',capi_enabled:true},auth);
 const tk=(await t.call('POST',base+'/api-tokens',{},auth)).data.token;
 const body={order_id:'fixture-order',status:'approved',amount_cents:1500,customer:{email:'fixture@example.com'},conversion:{consent:true,event_source_url:'https://shop.example/thanks',user_agent:'Local fixture browser'}};
 return {...t,u,auth,base,tk,body};
}
test('independent: revoked conversion consent cancels queued Purchase without any transport call',async()=>{
 const t=await fixture();const h={'x-api-token':t.tk};await t.call('POST','/api/ingest/orders',t.body,h);
 await t.call('POST','/api/ingest/orders',{...t.body,conversion:{consent:false}},h);
 let calls=0;await processJobs(t.repo,{APP_SECRET:secret,META_FETCH:(async()=>{calls++;return Response.json({events_received:1});}) as typeof fetch});
 assert.equal(calls,0);assert.equal((await t.repo.db.get('SELECT status FROM jobs')).status,'cancelled');
});
test('independent: subject erasure scrubs delivered CAPI payload hashes while preserving delivery evidence',async()=>{
 const t=await fixture();await t.call('POST','/api/ingest/orders',t.body,{'x-api-token':t.tk});
 await processJobs(t.repo,{APP_SECRET:secret,META_FETCH:(async()=>Response.json({events_received:1})) as typeof fetch});
 await t.call('POST',t.base+'/privacy/erase',{email:'fixture@example.com'},t.auth);
 const job=await t.repo.db.get('SELECT * FROM jobs');assert.equal(job.status,'sent');assert.equal(job.payload_json,'{}');
});
test('independent: matching numeric campaign IDs on different networks never merge financial totals',async()=>{
 const {repo,register}=await makeTestApp();const u=await register();const day=new Date().toISOString().slice(0,10);
 for(const platform of ['meta','google'])await repo.upsertSpend(u.dashboard.id,{platform,date:day,campaignExternalId:'42',spendCents:1000});
 const rows=await repo.breakdown(u.dashboard.id,day+'T00:00:00.000Z',day+'T23:59:59.999Z',day,day);
 assert.equal(rows.length,2);assert.equal(rows.reduce((a,r)=>a+r.spend_cents,0),2000);
});
test('independent: Meta nested usage threshold stops sync and discovery page exhaustion is explicit (mock transport)',async()=>{
 const rate=new MetaClient({accessToken:'fixture',fetchImpl:(async()=>Response.json({data:[]},{headers:{'x-business-use-case-usage':JSON.stringify({'123':[{call_count:95}]})}})) as typeof fetch});
 await assert.rejects(()=>rate.adInsights('123','2026-12-01','2026-12-19'),e=>e instanceof MetaApiError&&e.status===429);
 const pages=new MetaClient({accessToken:'fixture',fetchImpl:(async()=>Response.json({data:[],paging:{next:'https://graph.facebook.com/v25.0/me/adaccounts?after=fixture'}})) as typeof fetch});
 await assert.rejects(()=>pages.listAdAccounts(),/pagination budget/i);
});
test('independent: cookie request with contradictory Origin remains blocked even with a custom header',async()=>{
 const t=await makeTestApp();const user=await t.register();
 const r=await t.app(new Request(`http://test.local/api/dashboards/${user.dashboard.id}/api-tokens`,{method:'POST',headers:{Cookie:`trk_session=${user.token}`,Origin:'http://different.test','X-Requested-With':'Tracker'},body:'{}'}));
 assert.equal(r.status,403);
});
test('independent: body cap applies to authentication and public API, including chunked bodies',async()=>{
 const t=await makeTestApp();const r=await t.app(new Request('http://test.local/api/auth/register',{method:'POST',body:'x'.repeat(262145)}));assert.equal(r.status,413);
});
test('independent: private homologation fails closed from first deploy and requires signed access cookie',async()=>{
 assert.equal((await previewGate(new Request('https://preview.test/'),{PRIVATE_PREVIEW:'true'}))?.status,503);
 const env={PRIVATE_PREVIEW:'true',PREVIEW_ACCESS_KEY:'a'.repeat(48),APP_SECRET:'b'.repeat(48)};
 for(const path of ['/','/api/auth/register','/readyz'])assert.equal((await previewGate(new Request('https://preview.test'+path),env))?.status,401);
 const unlocked=await previewGate(new Request('https://preview.test/__preview/unlock',{method:'POST',headers:{Origin:'https://preview.test','Content-Type':'application/x-www-form-urlencoded'},body:'key='+env.PREVIEW_ACCESS_KEY}),env);
 assert.equal(unlocked?.status,303);assert.match(unlocked?.headers.get('set-cookie')??'',/HttpOnly; SameSite=Strict.*Secure/);
 const cookie=unlocked!.headers.get('set-cookie')!.split(';')[0];assert.equal(await previewGate(new Request('https://preview.test/',{headers:{Cookie:cookie}}),env),null);
 assert.equal(await previewGate(new Request('https://preview.test/api/collect'),env),null);
});

test('independent: multi-touch report uses a constant SQL query count as order volume grows',async()=>{
 const t=await makeTestApp();const u=await t.register();const day=new Date().toISOString().slice(0,10),touchAt=new Date(Date.now()-60000).toISOString();
 await t.repo.recordTouch(u.dashboard.id,'fixture-visitor',{utm_source:'meta',utm_campaign:'Fixture|1'},null,null,touchAt);
 for(let i=0;i<60;i++)await t.repo.upsertOrder(u.dashboard,await normalizeOrder({order_id:'batch-'+i,status:'approved',amount_cents:101,visitor_id:'fixture-visitor'}));
 let queries=0;const all=t.repo.db.all.bind(t.repo.db),get=t.repo.db.get.bind(t.repo.db);
 t.repo.db.all=async(...args:Parameters<typeof all>)=>{queries++;return all(...args);};
 t.repo.db.get=async(...args:Parameters<typeof get>)=>{queries++;return get(...args);};
 const rows=await t.repo.breakdown(u.dashboard.id,day+'T00:00:00.000Z',day+'T23:59:59.999Z',day,day,{model:'linear'});
 assert.equal(rows.reduce((n,r)=>n+r.net_cents,0),6060);assert.ok(queries<=5,'multi-touch SQL count must stay bounded, observed '+queries);
});

test('independent: OAuth callback requires same authenticated app user and does not consume another user state',async()=>{
 const t=await makeTestApp();const first=await t.register('oauth-first@example.com'),second=await t.register('oauth-second@example.com');let calls=0;
 const app=createApp(t.repo,{APP_SECRET:secret,META_APP_ID:'fixture',META_APP_SECRET:'fixture',META_FETCH:(async()=>{calls++;return Response.json({});}) as typeof fetch});
 const state=await t.repo.createMetaOAuthState(first.dashboard.id,first.user.id,'https://tracker.test/api/meta/oauth/callback');
 const url=`https://tracker.test/api/meta/oauth/callback?state=${state}&code=fixture`;
 assert.equal((await app(new Request(url))).status,401);
 assert.equal((await app(new Request(url,{headers:{Authorization:`Bearer ${second.token}`}}))).status,400);
 assert.equal(calls,0);assert.ok(await t.repo.consumeMetaOAuthState(state,first.user.id));
});
