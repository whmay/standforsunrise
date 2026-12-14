const ORIGINS = new Set(['https://standforsunrise.org', 'https://www.standforsunrise.org']);
const METHODS = new Set(['zeffy', 'zelle']);
const encoder = new TextEncoder();
const MAX_BODY = 8192;
function reply(value, status, origin) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' };
  if (ORIGINS.has(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return new Response(JSON.stringify(value), {status, headers});
}
async function readBody(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new Error('invalid');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('invalid');
  let chunks = [], size = 0;
  for (;;) {
    const {done, value} = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { await reader.cancel(); throw new Error('invalid'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}
export async function bridge(env, op, data, fetcher = fetch) {
  const url = new URL(env.APPS_SCRIPT_URL);
  if (url.origin !== 'https://script.google.com' || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url.pathname) || url.search) throw new Error('config');
  const payload = JSON.stringify({op, data}); const timestamp = Date.now();
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.BRIDGE_SECRET), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(timestamp + '.' + payload));
  const signature = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
  const response = await fetcher(url.href, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({timestamp, payload, signature}), redirect:'follow', signal:AbortSignal.timeout(25000)});
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error('upstream');
  const result = await response.json();
  if (result.ok !== true) throw new Error('upstream');
  return result.data;
}
export async function handle(request, env, fetcher = fetch) {
  const origin = request.headers.get('Origin'); const path = new URL(request.url).pathname;
  if (!['/api/config','/api/session','/api/register','/api/terms'].includes(path)) return reply({error:'Not found'},404,origin);
  if (origin && !ORIGINS.has(origin)) return reply({error:'Not allowed'},403,origin);
  if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:ORIGINS.has(origin)?{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type','Access-Control-Max-Age':'600',Vary:'Origin'}:{}});
  const expectedMethod = ['/api/config','/api/terms'].includes(path) ? 'GET':'POST';
  if (request.method !== expectedMethod) return reply({error:'Method not allowed'},405,origin);
  if (request.method === 'POST' && !ORIGINS.has(origin)) return reply({error:'Not allowed'},403,origin);
  try {
    if (!env.BRIDGE_SECRET || env.BRIDGE_SECRET.length < 32 || !env.TURNSTILE_SECRET || !env.TURNSTILE_SITE_KEY || !env.LIMITER) throw new Error('config');
    const rate = await env.LIMITER.limit({key:request.headers.get('CF-Connecting-IP') || 'unknown'});
    if (!rate.success) return reply({error:'Please wait a minute before trying again.'},429,origin);
    if (path === '/api/config') return reply({siteKey:env.TURNSTILE_SITE_KEY},200,origin);
    if (path === '/api/terms') {
      const data = await bridge(env,'terms',{},fetcher);
      if (typeof data.html !== 'string') throw new Error('upstream');
      return new Response(data.html,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}});
    }
    const data = await readBody(request);
    if (!data || !METHODS.has(data.method)) return reply({error:'Please choose Zeffy or Zelle.'},400,origin);
    if (path === '/api/session') return reply(await bridge(env,'session',{method:data.method},fetcher),200,origin);
    if (data.accepted !== true || !/^[0-9a-f-]{36}$/.test(data.nonce || '') || typeof data.turnstileToken !== 'string' || data.turnstileToken.length > 2048) return reply({code:'FORM_VERIFICATION',error:'Please complete the form and verification.'},400,origin);
    for (const [key,max] of [['name',120],['email',254],['phone',40]]) if (typeof data[key] !== 'string' || !data[key].trim() || data[key].length > max) return reply({code:'REQUIRED_FIELDS',error:'Please check the required fields.'},400,origin);
    const verify = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:JSON.stringify({secret:env.TURNSTILE_SECRET,response:data.turnstileToken,remoteip:request.headers.get('CF-Connecting-IP')}),headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(10000)});
    const challenge = await verify.json();
    if (challenge.success !== true || !['standforsunrise.org','www.standforsunrise.org'].includes(challenge.hostname) || challenge.action !== 'contribution' || challenge.cdata !== data.nonce.replaceAll('-','')) {
      console.warn(JSON.stringify({event:'registration_verification_rejected',success:challenge.success === true,errorCodes:challenge['error-codes'] || [],hostnameMatches:['standforsunrise.org','www.standforsunrise.org'].includes(challenge.hostname),actionMatches:challenge.action === 'contribution',sessionMatches:challenge.cdata === data.nonce.replaceAll('-','')}));
      return reply({code:'VERIFICATION_FAILED',error:'Please complete verification again.'},400,origin);
    }
    // Allowlist fields; never send client-controlled receipt/payment status to Apps Script.
    const payload = Object.fromEntries(['name','email','phone','accepted','nonce','expires','signature','termsHash','method'].map(k=>[k,data[k]]));
    const result = await bridge(env,'register',payload,fetcher);
    if (result.saved !== true || result.method !== data.method || !/^SFS-[A-F0-9]{32}$/.test(result.reference)) throw new Error('upstream');
    return reply(result,200,origin);
  } catch (_) {
    // Do not log personal information, tokens, or upstream error details.
    return reply({error:'We could not confirm your registration. Retry on this page with the same details, or contact contact@standforsunrise.org.'},503,origin);
  }
}
export default {fetch(request, env) { return handle(request, env); }};
