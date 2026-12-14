const ORIGINS = new Set(['https://standforsunrise.org', 'https://www.standforsunrise.org']);
const METHODS = new Set(['zeffy', 'zelle']);
const encoder = new TextEncoder();
const MAX_BODY = 8192;
// Donor-facing reasons. Messages are Worker-controlled; upstream text is never forwarded.
export const REASONS = {
  REQUIRED_FIELDS:[400,'Please fill in your full name, email address, and phone number.'],
  INVALID_INPUT:[400,'Some of the information entered could not be accepted. Please check your name, email address, and phone number (no special symbols or line breaks).'],
  INVALID_PHONE:[400,'Please enter a valid phone number using digits (for example 425-555-0100), including country code if outside the U.S.'],
  INVALID_EMAIL:[400,'Please enter a valid email address (for example name@example.com).'],
  TERMS_NOT_ACCEPTED:[400,'Please read the Contribution Terms and check the box to confirm you agree.'],
  VERIFICATION_FAILED:[400,'The security check did not pass. Please complete the verification box again, then press Register.'],
  VERIFICATION_EXPIRED:[400,'The security check expired or was already used. Please complete the verification box again, then press Register.'],
  WRONG_SITE:[403,'This registration page is not authorized. Please open it at https://standforsunrise.org/contribute.html.'],
  SESSION_EXPIRED:[400,'Your registration session has expired. Please reload this page and register again.'],
  TERMS_CHANGED:[409,'The Contribution Terms were updated since this page was opened. Please reload this page, review the terms, and register again.'],
  RATE_LIMITED:[429,'Too many attempts in a short time. Please wait one minute, then try again.'],
  VERIFICATION_UNAVAILABLE:[503,'The security check service could not be reached. Please wait a moment and try again.'],
  SAVE_FAILED:[503,'Our registration system could not save your details right now. Please wait a few minutes and try again.'],
};
const BRIDGE_CODES = new Set(['INVALID_INPUT','INVALID_PHONE','INVALID_EMAIL','REQUIRED_FIELDS','TERMS_NOT_ACCEPTED','SESSION_EXPIRED','TERMS_CHANGED']);
class Rejected extends Error { constructor(code) { super('rejected'); this.code = code; } }
const reject = (code, origin) => reply({code, error:REASONS[code][1]}, REASONS[code][0], origin);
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
// Accept common punctuation (dots, slashes) and normalize it to the characters the ledger accepts.
export function normalizePhone(value) { return value.trim().replace(/[./]/g,'-').replace(/\s+/g,' '); }
export function validPhone(phone) { const digits = phone.replace(/\D/g,''); return /^\+?[0-9 ()-]+$/.test(phone) && digits.length >= 7 && digits.length <= 15; }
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
  if (result.ok !== true) throw BRIDGE_CODES.has(result.code) ? new Rejected(result.code) : new Error('upstream');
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
  let stage = 'config';
  try {
    if (!env.BRIDGE_SECRET || env.BRIDGE_SECRET.length < 32 || !env.TURNSTILE_SECRET || !env.TURNSTILE_SITE_KEY || !env.LIMITER) throw new Error('config');
    stage = 'rate_limit';
    const rate = await env.LIMITER.limit({key:request.headers.get('CF-Connecting-IP') || 'unknown'});
    if (!rate.success) return reject('RATE_LIMITED',origin);
    if (path === '/api/config') return reply({siteKey:env.TURNSTILE_SITE_KEY},200,origin);
    stage = path.slice(5);
    if (path === '/api/terms') {
      const data = await bridge(env,'terms',{},fetcher);
      if (typeof data.html !== 'string') throw new Error('upstream');
      return new Response(data.html,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}});
    }
    const data = await readBody(request);
    if (!data || !METHODS.has(data.method)) return reply({error:'Please choose Zeffy or Zelle.'},400,origin);
    if (path === '/api/session') return reply(await bridge(env,'session',{method:data.method},fetcher),200,origin);
    for (const [key,max] of [['name',120],['email',254],['phone',40]]) if (typeof data[key] !== 'string' || !data[key].trim()) return reject('REQUIRED_FIELDS',origin); else if (data[key].length > max) return reject('INVALID_INPUT',origin);
    if (data.accepted !== true) return reject('TERMS_NOT_ACCEPTED',origin);
    if (!/^[0-9a-f-]{36}$/.test(data.nonce || '') || !Number.isFinite(data.expires) || data.expires < Date.now()) return reject('SESSION_EXPIRED',origin);
    if (typeof data.turnstileToken !== 'string' || !data.turnstileToken || data.turnstileToken.length > 2048) return reject('VERIFICATION_FAILED',origin);
    // Mirror the Apps Script ledger validation so donors get a fixable message instead of a generic save failure.
    data.phone = normalizePhone(data.phone);
    if (!validPhone(data.phone)) return reject('INVALID_PHONE',origin);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email.trim())) return reject('INVALID_EMAIL',origin);
    stage = 'turnstile';
    let challenge;
    try {
      const verify = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:JSON.stringify({secret:env.TURNSTILE_SECRET,response:data.turnstileToken,remoteip:request.headers.get('CF-Connecting-IP')}),headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(10000)});
      challenge = await verify.json();
    } catch (_) { stage = 'turnstile'; console.error(JSON.stringify({event:'registration_request_failed',path,stage,reason:'unreachable'})); return reject('VERIFICATION_UNAVAILABLE',origin); }
    if (challenge.success !== true || !['standforsunrise.org','www.standforsunrise.org'].includes(challenge.hostname) || challenge.action !== 'contribution' || challenge.cdata !== data.nonce.replaceAll('-','')) {
      console.warn(JSON.stringify({event:'registration_verification_rejected',success:challenge.success === true,errorCodes:challenge['error-codes'] || [],hostnameMatches:['standforsunrise.org','www.standforsunrise.org'].includes(challenge.hostname),actionMatches:challenge.action === 'contribution',sessionMatches:challenge.cdata === data.nonce.replaceAll('-','')}));
      const codes = challenge['error-codes'] || [];
      if (challenge.success === true && !['standforsunrise.org','www.standforsunrise.org'].includes(challenge.hostname)) return reject('WRONG_SITE',origin);
      return reject(codes.includes('timeout-or-duplicate') ? 'VERIFICATION_EXPIRED' : 'VERIFICATION_FAILED',origin);
    }
    // Allowlist fields; never send client-controlled receipt/payment status to Apps Script.
    const payload = Object.fromEntries(['name','email','phone','accepted','nonce','expires','signature','termsHash','method'].map(k=>[k,data[k]]));
    stage = 'ledger';
    const result = await bridge(env,'register',payload,fetcher);
    if (result.saved !== true || result.method !== data.method || !/^SFS-[A-F0-9]{32}$/.test(result.reference)) throw new Error('upstream');
    return reply(result,200,origin);
  } catch (error) {
    if (error instanceof Rejected) { console.warn(JSON.stringify({event:'registration_rejected',path,stage,code:error.code})); return reject(error.code,origin); }
    // Do not log personal information, tokens, or upstream error details; only the failing stage.
    console.error(JSON.stringify({event:'registration_request_failed',path,stage,reason:['config','upstream','invalid'].includes(error?.message) ? error.message : (error?.name || 'error')}));
    return reject('SAVE_FAILED',origin);
  }
}
export default {fetch(request, env) { return handle(request, env); }};
