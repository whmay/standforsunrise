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
// Phone formats the ledger rejects must fail early with a fixable 400, not a generic 503.
bridgeCalls = [];
const badPhone = await handle(req('/api/register',{...fields,phone:'call me'}),env,fetcher);
assert.equal(badPhone.status,400); assert.equal((await badPhone.json()).code,'INVALID_PHONE'); assert.equal(bridgeCalls.length,0);
assert.equal((await (await handle(req('/api/register',{...fields,email:'not-an-email'}),env,fetcher)).json()).code,'INVALID_EMAIL');
assert.equal((await handle(req('/api/register',{...fields,phone:'425.555.0100'}),env,fetcher)).status,200);
assert.equal(bridgeCalls.at(-1).data.phone,'425-555-0100');
assert.equal((await handle(req('/api/register',fields),env,async()=>Response.json({success:true,hostname:'evil.invalid',action:'contribution',cdata:nonce.replaceAll('-','')}))).status,403);
assert.equal((await handle(req('/api/register',fields),env,async()=>new Response('error',{status:500}))).status,503);
// Every failure returns a specific, Worker-controlled reason code and message.
const codeOf = async (body, f=fetcher) => { const r = await handle(req('/api/register',body),env,f); const j = await r.json(); assert(j.error && j.error.length > 20); return j.code; };
assert.equal(await codeOf({...fields,name:' '}),'REQUIRED_FIELDS');
assert.equal(await codeOf({...fields,accepted:false}),'TERMS_NOT_ACCEPTED');
assert.equal(await codeOf({...fields,expires:Date.now()-1000}),'SESSION_EXPIRED');
assert.equal(await codeOf({...fields,turnstileToken:''}),'VERIFICATION_FAILED');
assert.equal(await codeOf(fields,async()=>Response.json({success:false,'error-codes':['timeout-or-duplicate']})),'VERIFICATION_EXPIRED');
assert.equal(await codeOf(fields,async()=>{throw new Error('network');}),'VERIFICATION_UNAVAILABLE');
const bridgeRejects = code => async (url) => url.includes('siteverify') ? fetcher(url) : Response.json({ok:false,code,error:'Unable to complete request.'});
assert.equal(await codeOf(fields,bridgeRejects('TERMS_CHANGED')),'TERMS_CHANGED');
assert.equal(await codeOf(fields,bridgeRejects('INVALID_PHONE')),'INVALID_PHONE');
assert.equal(await codeOf(fields,bridgeRejects('SOMETHING_ELSE')),'SAVE_FAILED');
assert.equal(await codeOf(fields,bridgeRejects(undefined)),'SAVE_FAILED');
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
assert(!html.includes('google.script.run'));assert(!html.includes('id="amount"'));assert(html.includes('credentials:\'omit\''));assert(html.includes('data-src="https://standforsunrise.org/assets/zelle-qr.png'));assert(!html.includes('id="fallback"'));assert(html.includes('id="error-help"')&&html.includes('mailto:contact@standforsunrise.org'));
const inline=html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];new vm.Script(inline);
console.log('PASS: origin restrictions, signed bridge, fail-closed configuration, bot verification, rate limits, oversized bodies, field allowlist, error redaction, bridge authentication/expiry, frontend syntax and hidden QR, phone/email pre-validation, specific failure reasons, contact help. No live records or emails created.');
