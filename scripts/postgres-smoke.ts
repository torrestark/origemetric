// Explicit CI/local disposable PostgreSQL TCP smoke; never points to a merchant database.
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {createPostgresExecutor} from '../src/db/postgres.ts';
import {Repository} from '../src/db/repository.ts';
import {createApp} from '../src/app.ts';
import {normalizeOrder} from '../src/core/orders.ts';
const connection=process.env.PG_TEST_URL;
if(!connection)throw new Error('PG_TEST_URL must name a new disposable *_test database');
const target=new URL(connection);
if(!['localhost','127.0.0.1','postgres'].includes(target.hostname)||!target.pathname.endsWith('_test'))throw new Error('Refusing non-local/non-test PostgreSQL target');
const db=await createPostgresExecutor(connection);
try{
 const existing=await db.get("SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public'");
 if(existing?.count!==0)throw new Error('Refusing to initialize a non-empty test database');
 await db.execScript(await readFile('db/postgres-runtime.sql','utf8'));
 const repo=new Repository(db),app=createApp(repo,{APP_SECRET:'CI-fixture-only-secret'});
 const r=await app(new Request('http://local/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'postgres-fixture@example.com',password:'Local-fixture-password-42'})}));
 assert.equal(r.status,201);const u:any=await r.json();
 await repo.upsertOrder(u.dashboard,await normalizeOrder({order_id:'pg-fixture',status:'approved',amount_cents:1550}));
 const day=new Date().toISOString().slice(0,10);
 await repo.upsertSpend(u.dashboard.id,{platform:'meta',date:day,spendCents:150});
 const summary=await app(new Request(`http://local/api/dashboards/${u.dashboard.id}/summary`,{headers:{Authorization:`Bearer ${u.token}`}}));
 assert.equal(summary.status,200);const data:any=await summary.json();assert.equal(data.orders.approved,1);assert.equal(data.revenue.grossCents,1550);assert.equal(data.ads.spendCents,150);
 console.log('Disposable PostgreSQL TCP/pg smoke passed');
}finally{await db.close();}
