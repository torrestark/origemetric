import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { makeTestApp } from "./helpers.ts";
import { createApp } from "../src/app.ts";
import { processJobs, scheduleDueSyncs } from "../src/jobs.ts";
import { MetaClient } from "../src/meta/client.ts";
const secret="test-secret-for-local-tests-only";

test("CORS collector: preflight, exact tenant origin, malformed/oversized input and no API CORS",async()=>{
 const {call,register,repo}=await makeTestApp(); const user=await register();const auth={Authorization:`Bearer ${user.token}`};
 const base=`/api/dashboards/${user.dashboard.id}`;
 assert.equal((await call("POST",base+"/integrations",{origins:["https://shop.example"]},auth)).status,200);
 const app=createApp(repo,{APP_SECRET:secret});
 const pre=await app(new Request("https://tracker.example/api/collect",{method:"OPTIONS",headers:{Origin:"https://shop.example","Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"content-type"}}));
 assert.equal(pre.status,204);assert.equal(pre.headers.get("access-control-allow-origin"),"https://shop.example");
 for(const [origin,status] of [["https://shop.example",200],["https://shop.example.evil",403]]){
 const res=await app(new Request("https://tracker.example/api/collect",{method:"POST",headers:{Origin:String(origin)},body:JSON.stringify({public_key:user.dashboard.public_key,event_name:"PageView"})}));assert.equal(res.status,status);assert.equal(res.headers.get("vary"),"Origin");}
 const bad=await app(new Request("https://tracker.example/api/collect",{method:"POST",body:"{"}));assert.equal(bad.status,400);
 const large=await app(new Request("https://tracker.example/api/collect",{method:"POST",body:"x".repeat(65537)}));assert.equal(large.status,413);
 const other=await app(new Request("https://tracker.example/api/me",{headers:{Origin:"https://shop.example"}}));assert.equal(other.headers.get("access-control-allow-origin"),null);
});

test("permissions: viewer creation, member credentials, owner demotion and cross tenant spend reference",async()=>{
 const {call,register,repo}=await makeTestApp();const a=await register(),b=await register("b@example.com"),c=await register("c@example.com");
 const auth={Authorization:`Bearer ${a.token}`}, bh={Authorization:`Bearer ${b.token}`};const base=`/api/dashboards/${a.dashboard.id}`;
 await call("POST",base+"/members",{email:"b@example.com",role:"viewer"},auth);
 assert.equal((await call("POST","/api/dashboards",{account_id:a.account_id},bh)).status,403);
 await call("POST",base+"/members",{email:"b@example.com",role:"member"},auth);
 for(const route of ["/integrations","/ad-accounts","/api-tokens"])assert.equal((await call("POST",base+route,{},bh)).status,403);
 await call("POST",base+"/members",{email:"b@example.com",role:"admin"},auth);
 await call("POST",base+"/members",{email:"ana@example.com",role:"viewer"},bh);
 assert.equal(await repo.roleInAccount(a.user.id,a.account_id),"owner");
 const external=await call("POST",`/api/dashboards/${c.dashboard.id}/ad-accounts`,{external_id:"123",platform:"meta"},{Authorization:`Bearer ${c.token}`});
 assert.equal((await call("POST",base+"/spend",{date:"2026-12-19",spend_cents:1,ad_account_id:external.data.ad_account.id},auth)).status,404);
 assert.equal((await call("GET",base+"/deliveries",undefined,{Authorization:`Bearer ${c.token}`})).status,404);
});

async function setup() {
 const t=await makeTestApp();const u=await t.register();const auth={Authorization:`Bearer ${u.token}`};const base=`/api/dashboards/${u.dashboard.id}`;
 await t.call("POST",base+"/integrations",{origins:["https://shop.example"],pixel_id:"123",capi_token:"test-only-token",test_event_code:"TEST_LOCAL",capi_enabled:true},auth);
 const token=(await t.call("POST",base+"/api-tokens",{},auth)).data.token;
 const order={order_id:"test-1",status:"approved",amount_cents:1000,customer:{email:"test@example.com"},conversion:{consent:true,event_source_url:"https://shop.example/thanks?email=private",user_agent:"Test browser"}};
 return {...t,u,auth,base,token,order};
}
test("approved order -> durable CAPI job -> real HTTP client via mock transport, concurrent dedupe and safe payload",async()=>{
 const t=await setup();const h={"x-api-token":t.token};
 await t.call("POST","/api/ingest/orders",{...t.order,isTest:true},h);assert.equal((await t.repo.db.all("SELECT * FROM jobs")).length,0);
 await t.call("POST","/api/ingest/orders",{...t.order,conversion:{consent:false}},h);assert.equal((await t.repo.db.all("SELECT * FROM jobs")).length,0);
 await t.call("POST","/api/ingest/orders",t.order,h);await t.call("POST","/api/ingest/orders",t.order,h);
 assert.equal((await t.repo.db.all("SELECT * FROM jobs")).length,1);
 const calls:any[]=[];const env={APP_SECRET:secret,META_FETCH:(async(url:any,init:any)=>{calls.push(JSON.parse(init.body));return Response.json({events_received:1});}) as typeof fetch};
 await Promise.all([processJobs(t.repo,env),processJobs(t.repo,env)]);await processJobs(t.repo,env);
 assert.equal(calls.length,1);assert.equal(calls[0].test_event_code,"TEST_LOCAL");assert.match(calls[0].data[0].event_id,/^purchase:/);assert.equal(calls[0].data[0].event_source_url,"https://shop.example/thanks");
 assert.match(calls[0].data[0].user_data.em[0],/^[a-f0-9]{64}$/);assert.ok(!JSON.stringify(calls).includes("test@example.com"));
 const safe=(await t.call("GET",t.base+"/integrations",undefined,t.auth)).data;assert.ok(!JSON.stringify(safe).includes("test-only-token"));
 assert.equal((await t.repo.db.get("SELECT * FROM jobs"))?.status,"sent");
});
test("retry, terminal failure, manual requeue and refund cancellation",async()=>{
 const t=await setup();await t.call("POST","/api/ingest/orders",t.order,{"x-api-token":t.token});
 const fail=(async()=>Response.json({error:{code:613,message:"must-not-log-token"}},{status:429})) as typeof fetch;
 await processJobs(t.repo,{APP_SECRET:secret,META_FETCH:fail});let job=await t.repo.db.get("SELECT * FROM jobs");assert.equal(job.status,"pending");assert.ok(Date.parse(job.next_at)>Date.now());assert.ok(!job.last_error.includes("must-not"));
 await t.repo.db.run("UPDATE jobs SET attempts=4,next_at=?",[new Date(0).toISOString()]);await processJobs(t.repo,{APP_SECRET:secret,META_FETCH:fail});job=await t.repo.db.get("SELECT * FROM jobs");assert.equal(job.status,"dead");
 assert.equal((await t.call("POST",t.base+`/deliveries/${job.id}/retry`,{},t.auth)).status,200);
 await t.call("POST","/api/ingest/orders",{...t.order,status:"refunded"},{"x-api-token":t.token});
 let sent=0;await processJobs(t.repo,{APP_SECRET:secret,META_FETCH:(async()=>{sent++;return Response.json({events_received:1});}) as typeof fetch});assert.equal(sent,0);assert.equal((await t.repo.db.get("SELECT * FROM jobs")).status,"cancelled");
});
test("automatic Meta sync slices accounts, uses 28-day lookback, upsert and pagination auth",async()=>{
 const t=await setup();await t.call("POST",t.base+"/ad-accounts",{external_id:"123",platform:"meta",access_token:"test-only"},t.auth);
 await scheduleDueSyncs(t.repo);await scheduleDueSyncs(t.repo);assert.equal((await t.repo.db.all("SELECT * FROM jobs")).length,1);
 const calls:any[]=[];const mock=(async(url:any,init:any)=>{calls.push({url:String(url),init});return Response.json({data:[{date_start:new Date().toISOString().slice(0,10),campaign_id:"1",adset_id:"2",ad_id:"3",spend:"2.34"}]},{headers:{"x-app-usage":'{"call_count":1}'}});}) as typeof fetch;
 await processJobs(t.repo,{APP_SECRET:secret,META_FETCH:mock});const range=JSON.parse(new URL(calls[0].url).searchParams.get("time_range")!);assert.equal((Date.parse(range.until)-Date.parse(range.since))/86400000,27);
 assert.equal(calls[0].init.headers.Authorization,"Bearer test-only");assert.equal((await t.repo.db.get("SELECT * FROM spend_daily")).spend_cents,234);
 assert.ok((await t.repo.db.get("SELECT * FROM meta_sync_state")).last_success_at);
 await scheduleDueSyncs(t.repo);assert.equal((await t.repo.db.all("SELECT * FROM jobs")).length,1);
 let page=0;const client=new MetaClient({accessToken:"test-only",fetchImpl:(async(url:any,init:any)=>{assert.equal(init.headers.Authorization,"Bearer test-only");page++;return Response.json(page===1?{data:[],paging:{next:"https://graph.facebook.com/v25.0/act_123/insights?after=x&access_token=secret"}}:{data:[]});}) as typeof fetch});await client.adInsights("123",range.since,range.until);assert.equal(page,2);
 const hostile=new MetaClient({accessToken:"test-only",fetchImpl:(async()=>Response.json({data:[],paging:{next:"https://evil.example/"}})) as typeof fetch});await assert.rejects(()=>hostile.adInsights("1",range.since,range.until),/pagination/);
});
test("actual tracker script: no unrelated link leakage, checkout preserves params, tenant storage and inbound visitor continuity",async()=>{
 const links=["https://unrelated.example/path","https://checkout.example/pay?utm_source=existing","/next","mailto:a@example.com"].map(href=>({href,hasAttribute:()=>false}));
 const storage=new Map();const requests:any[]=[];const context:any={URL,URLSearchParams,Date,Math,Promise,crypto,location:{href:"https://shop.example/?utm_source=meta&utm_campaign=demo&visitor_id=inbound",origin:"https://shop.example",pathname:"/",search:"?utm_source=meta&utm_campaign=demo&visitor_id=inbound"},localStorage:{getItem:(k:string)=>storage.get(k),setItem:(k:string,v:string)=>storage.set(k,v)},window:{},document:{currentScript:{src:"https://tracker.example/tracker.js",getAttribute:(k:string)=>({"data-public-key":"pk_test","data-checkout-origins":"https://checkout.example"}[k]),hasAttribute:()=>false},querySelectorAll:()=>links,readyState:"complete",referrer:"",addEventListener:()=>{}},fetch:async(url:any,init:any)=>{requests.push(JSON.parse(init.body));return Response.json({ok:true});}};
 vm.runInNewContext(readFileSync("public/tracker.js","utf8"),context);
 assert.equal(links[0].href,"https://unrelated.example/path");assert.equal(new URL(links[1].href).searchParams.get("utm_source"),"existing");assert.equal(new URL(links[1].href).searchParams.get("visitor_id"),"inbound");assert.equal(context.window.Tracker.visitorId,"inbound");assert.ok(storage.has("tracker_attribution_v2:pk_test"));assert.equal(requests[0].url,"https://shop.example/");
});


// Additional recovery/regression cases discovered during final review.
test("concurrent webhook replay and durable recovery between order save and enqueue",async()=>{
 const t=await setup();const h={"x-api-token":t.token};
 const replies=await Promise.all(Array.from({length:5},()=>t.call("POST","/api/ingest/orders",t.order,h)));
 assert.ok(replies.every(r=>r.status===200));assert.equal((await t.repo.db.all("SELECT * FROM orders")).length,1);
 await t.repo.db.run("DELETE FROM jobs");
 const {recoverPurchases}=await import('../src/jobs.ts');await recoverPurchases(t.repo);
 assert.equal((await t.repo.db.all("SELECT * FROM jobs")).length,1);
});
test("spend upsert deduplicates NULL dimensions and separates ad accounts",async()=>{
 const t=await setup();const a=await t.repo.upsertAdAccount(t.u.dashboard.id,'meta','111',null,null,null),b=await t.repo.upsertAdAccount(t.u.dashboard.id,'meta','222',null,null,null);
 for(const amount of [100,200]) await t.repo.upsertSpend(t.u.dashboard.id,{platform:'meta',date:'2026-12-19',adAccountId:a.id,spendCents:amount});
 await t.repo.upsertSpend(t.u.dashboard.id,{platform:'meta',date:'2026-12-19',adAccountId:b.id,spendCents:300});
 assert.equal((await t.repo.db.all("SELECT * FROM spend_daily")).length,2);assert.equal((await t.repo.db.get("SELECT SUM(spend_cents) AS total FROM spend_daily")).total,500);
 for(const [date,name] of [["2026-12-18","Old name"],["2026-12-19","New name"]]) await t.repo.upsertSpend(t.u.dashboard.id,{platform:'meta',date,campaignExternalId:'42',campaignName:name,spendCents:100});
 const breakdown=await t.repo.breakdown(t.u.dashboard.id,'2026-12-18T00:00:00Z','2026-12-19T23:59:59Z','2026-12-18','2026-12-19');assert.equal(breakdown.find(r=>r.campaign_external_id==='42').spend_cents,200);
});
