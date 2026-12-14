import assert from 'node:assert/strict';
import {webcrypto, createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import worker, {handle, bridge} from '../worker.mjs';

const origin = 'https://standforsunrise.org';
const env = {BRIDGE_SECRET:'synthetic-test-secret-32-characters-long',TURNSTILE_SECRET:'test-only',TURNSTILE_SITE_KEY:'test-key',APPS_SCRIPT_URL:'https://script.google.com/macros/s/test/exec',LIMITER:{limit:async()=>({success:true})}};
const nonce = '12345678-1234-1234-1234-123456789abc';
const fields = {method:'zelle',name:'Synthetic Test',email:'test@example.invalid',phone:'2065550100',accepted:true,nonce,expires:Date.now()+3600000,signature:'test-session-signature',termsHash:'test-terms-hash',turnstileToken:'test-token'};
const req = (path,body,source=origin)=>new Request('https://example.workers.dev'+path,{method:'POST',headers:{Origin:source,'Content-Type':'application/json'},body:JSON.stringify(body)});
let bridgeCalls = [];
const fetcher = async (url,options)=>{
  if (url.includes('siteverify')) return Response.json({success:true,hostname:'standforsunrise.org',action:'contribution',cdata:nonce.replaceAll('-','')});
  const envelope = JSON.parse(options.body);
  assert.equal(envelope.signature,createHmac('sha256',env.BRIDGE_SECRET).update(envelope.timestamp+'.'+envelope.payload).digest('hex'));
  const message = JSON.parse(envelope.payload); bridgeCalls.push(message);
  if (message.op === 'register') return Response.json({ok:true,data:{saved:true,method:'zelle',reference:'SFS-'+nonce.replaceAll('-','').toUpperCase(),registrationEmailSent:true}});
  return Response.json({ok:true,data:{method:'zelle',nonce}});
};
assert.equal((await handle(req('/api/register',fields,'https://evil.invalid'),env,fetcher)).status,403);
assert.equal((await handle(req('/api/register',{...fields,accepted:false}),env,fetcher)).status,400);
assert.equal(bridgeCalls.length,0);
const result = await handle(req('/api/register',{...fields,paymentStatus:'Received — verified',actualAmount:999}),env,fetcher);
assert.equal(result.status,200); assert.equal((await result.json()).saved,true);
assert.equal(bridgeCalls[0].data.paymentStatus,undefined); assert.equal(bridgeCalls[0].data.actualAmount,undefined); assert.equal(bridgeCalls[0].data.turnstileToken,undefined);
assert.equal((await handle(req('/api/register',fields),env,async()=>Response.json({success:true,hostname:'evil.invalid',action:'contribution',cdata:nonce.replaceAll('-','')}))).status,400);
assert.equal((await handle(req('/api/register',fields),env,async()=>new Response('error',{status:500}))).status,503);
assert.equal((await handle(req('/api/session',{method:'zelle'}),{...env,LIMITER:{limit:async()=>({success:false})}},fetcher)).status,429);
assert.equal((await handle(req('/api/register',{...fields,name:'x'.repeat(10000)}),env,fetcher)).status,503);
assert.equal((await handle(req('/api/register',fields),{...env,BRIDGE_SECRET:''},fetcher)).status,503);
await assert.rejects(()=>bridge({...env,APPS_SCRIPT_URL:'https://evil.invalid'},'session',{},fetcher));
const responseText = await (await handle(req('/api/register',fields),env,async()=>{throw new Error('sensitive private upstream error');})).text();
assert(!responseText.includes('sensitive private'));
assert.equal((await worker.fetch(new Request('https://example.workers.dev/api/config',{headers:{Origin:origin}}),env,{waitUntil(){}})).status,200);
const source = readFileSync(new URL('../../zelle-registration/apps-script/Bridge.gs',import.meta.url),'utf8');
let registrations=0;
const context = vm.createContext({Date,JSON,Number,Error,PropertiesService:{getScriptProperties:()=>({getProperty:()=>env.BRIDGE_SECRET})},Utilities:{computeHmacSha256Signature:(value,secret)=>[...createHmac('sha256',secret).update(value).digest()]},ContentService:{MimeType:{JSON:'json'},createTextOutput:body=>({setMimeType:()=>JSON.parse(body)})},registerContribution:data=>{registrations++;return{saved:true,method:data.method};}});
vm.runInContext(source,context);
function envelope(message,ts=Date.now()) { const payload=JSON.stringify(message);return {timestamp:ts,payload,signature:createHmac('sha256',env.BRIDGE_SECRET).update(ts+'.'+payload).digest('hex')}; }
function post(data) {return context.doPost({postData:{contents:JSON.stringify(data)}});}
assert.equal(post(envelope({op:'register',data:fields})).ok,true);assert.equal(registrations,1);
assert.equal(post({...envelope({op:'register',data:fields}),signature:'0'.repeat(64)}).ok,false);
assert.equal(post(envelope({op:'register',data:fields},Date.now()-180000)).ok,false);
assert.equal(post(envelope({op:'delete',data:fields})).ok,false);assert.equal(registrations,1);
const html = readFileSync(new URL('../../register.html',import.meta.url),'utf8');
assert(!html.includes('google.script.run'));assert(!html.includes('id="amount"'));assert(html.includes('credentials:\'omit\''));assert(html.includes('data-src="https://standforsunrise.org/assets/zelle-qr.png'));
const inline=html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];new vm.Script(inline);
console.log('PASS: origin restrictions, signed bridge, fail-closed configuration, bot verification, rate limits, oversized bodies, field allowlist, error redaction, bridge authentication/expiry, frontend syntax and hidden QR. No live records or emails created.');
