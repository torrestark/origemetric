// Optional private staging gate. Enable before the FIRST upload; absent secrets fail closed.
// Collector and signed/token webhooks remain write-only public integration surfaces.
import { hmacHex, randomToken, timingSafeEqual, sha256Hex } from './core/crypto.ts';
export interface PreviewEnv {
 PRIVATE_PREVIEW?: string;
 PREVIEW_ACCESS_KEY?: string;
 APP_SECRET?: string;
 EXTERNAL_INTEGRATIONS_DISABLED?: string;
}
const COOKIE='trk_preview';
const AGE=8*60*60;
const HEADERS={
 'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
 'X-Frame-Options':'DENY','Referrer-Policy':'same-origin',
 'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
function page(message='',status=401) {
 return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Origemetric — private preview</title><style>body{font:18px system-ui;background:#101728;color:#eef2ff;max-width:32em;margin:12vh auto;padding:24px}input,button{font:inherit;padding:12px;margin:12px 0;width:100%;box-sizing:border-box}p{line-height:1.5}</style><h1>Private preview / Homologação</h1><p>Access is restricted. A separate application login is required after unlocking.</p><p>${message}</p><form method="post" action="/__preview/unlock"><label>Preview access key<input name="key" type="password" autocomplete="off" required maxlength="256"></label><button type="submit">Unlock / Acessar</button></form></html>`,{status,headers:HEADERS});
}
export async function previewGate(req: Request,env: PreviewEnv): Promise<Response|null> {
 if(env.PRIVATE_PREVIEW!=='true')return null;
 if(!env.APP_SECRET || !env.PREVIEW_ACCESS_KEY || env.PREVIEW_ACCESS_KEY.length<32)return new Response('Private preview is not configured.',{status:503,headers:HEADERS});
 const url=new URL(req.url);
 if(req.method==='POST' && url.pathname==='/__preview/unlock') {
  if(req.headers.get('origin')!==url.origin)return page('Invalid request origin.',403);
  if(!(req.headers.get('content-type')??'').startsWith('application/x-www-form-urlencoded'))return page('Unsupported form.',415);
  const reader=req.body?.getReader();let size=0;let text='';const decoder=new TextDecoder();
  if(reader)while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.length;if(size>4096){await reader.cancel();return page('Request too large.',413);}text+=decoder.decode(chunk.value,{stream:true});}
  text+=decoder.decode();const key=new URLSearchParams(text).get('key')??'';
  if(!timingSafeEqual(await sha256Hex(key),await sha256Hex(env.PREVIEW_ACCESS_KEY)))return page('Invalid preview key.');
  const value=`${Math.floor(Date.now()/1000)}.${randomToken(16)}`;
  const signature=await hmacHex(env.APP_SECRET,`preview:${value}:${env.PREVIEW_ACCESS_KEY}`);
  return new Response(null,{status:303,headers:{...HEADERS,Location:'/', 'Set-Cookie':`${COOKIE}=${value}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${AGE}${url.protocol==='https:'?'; Secure':''}`}});
 }
 // These endpoints cannot read app data; their normal origin/token/signature checks still run.
 if(url.pathname==='/tracker.js' || url.pathname==='/api/collect' || url.pathname==='/api/ingest/orders' || url.pathname.startsWith('/api/webhooks/'))return null;
 const cookie=(req.headers.get('cookie')??'').split(';').map(p=>p.trim()).find(p=>p.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);
 if(cookie){const [timestamp,nonce,mac,...extra]=cookie.split('.');const seconds=Number(timestamp),now=Date.now()/1000;
  if(!extra.length && /^\d+$/.test(timestamp) && /^[a-f0-9]+$/i.test(nonce??'') && seconds<=now+30 && now-seconds<=AGE){
   const expected=await hmacHex(env.APP_SECRET,`preview:${timestamp}.${nonce}:${env.PREVIEW_ACCESS_KEY}`);
   if(timingSafeEqual(mac??'',expected))return null;
  }
 }
 return page();
}
