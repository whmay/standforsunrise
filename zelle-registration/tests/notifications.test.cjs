const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const dir = __dirname + '/../apps-script/';
const rows = [], sent = [];
let quota = 100, failSend = false, flushFails = false;
let fetched=[],fetchCode=200;
const props = {SHEET_ID:'test-private-ledger', TOKEN_SECRET:'test-secret', NOTIFICATIONS_ENABLED:'true', RECEIPT_TRIGGER_ID:'test-trigger'};
const book = {getId:()=>props.SHEET_ID, getSheetByName:()=>sheet};
function range(r,c,n=1,w=1) {
  return {
    getValues:()=>Array.from({length:n},(_,i)=>Array.from({length:w},(_,j)=>rows[r-1+i]?.[c-1+j] ?? '')),
    getValue:()=>rows[r-1]?.[c-1] ?? '',
    setValue:v=>{rows[r-1][c-1]=v;},
    setValues:values=>values.forEach((row,i)=>{rows[r-1+i] ||= []; row.forEach((v,j)=>rows[r-1+i][c-1+j]=v);}),
    setDataValidation:()=>{},
    createTextFinder:needle=>({matchEntireCell:()=>({findNext:()=>{const i=rows.findIndex((row,i)=>i>0 && row[0]===needle);return i<0?null:range(i+1,1);}})}),
    getNumRows:()=>n,getNumColumns:()=>w,getColumn:()=>c,getRow:()=>r,getSheet:()=>sheet
  };
}
const sheet = {getName:()=> 'Registrations',getParent:()=>book,getRange:range,getLastRow:()=>rows.length,getMaxRows:()=>Math.max(1000,rows.length),insertRowsAfter:()=>{},appendRow:()=>{throw new Error('appendRow must not be used');}};
const context = {
  Date, console, PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k],setProperty:(k,v)=>props[k]=v})},
  SpreadsheetApp:{openById:()=>book,flush:()=>{if(flushFails)throw Error('flush failed');},newDataValidation:()=>({requireCheckbox:()=>({build:()=>({})})})},
  LockService:{getScriptLock:()=>({waitLock:()=>{},releaseLock:()=>{}})},
  Session:{getEffectiveUser:()=>({getEmail:()=> 'contact@standforsunrise.org'})},
  ScriptApp:{getProjectTriggers:()=>[{getUniqueId:()=> 'test-trigger'}]},
  UrlFetchApp:{fetch:(url,o)=>{fetched.push({url,o});return {getResponseCode:()=>fetchCode,getContentText:()=>JSON.stringify(fetchCode===200?{id:'em_1'}:{message:'The standforsunrise.org domain is not verified.'})};}},
  MailApp:{getRemainingDailyQuota:()=>quota,sendEmail:m=>{if(failSend)throw Error('ambiguous mail failure');sent.push(m);}},
  Utilities:{base64EncodeWebSafe:b=>Buffer.from(b).toString('base64url'),computeHmacSha256Signature:(s,k)=>crypto.createHmac('sha256',k).update(s).digest(),DigestAlgorithm:{SHA_256:'sha256'},Charset:{UTF_8:'utf8'},computeDigest:(_,s)=>[...crypto.createHash('sha256').update(s).digest()]},
  HtmlService:{createHtmlOutputFromFile:()=>({getContent:()=>'<html>test terms</html>'})}
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(dir+'Code.gs','utf8')+'\n'+fs.readFileSync(dir+'Notifications.gs','utf8'),context);
rows.push([...vm.runInContext('HEADERS',context),...vm.runInContext('EMAIL_HEADERS',context)]);
function payload(method='zelle') {const nonce=crypto.randomUUID(),expires=Date.now()+60000;return {name:'Test only',email:'test@example.org',phone:'2025550100',accepted:true,nonce,expires,method,signature:context.sign_(nonce+':'+expires+':'+method),termsHash:context.termsHash_()};}
function edit(row,changes={}) {context.handleReceiptEdit_({triggerUid:'test-trigger',source:book,range:range(row,24),value:'TRUE',...changes});}
function verify(row) {Object.assign(rows[row-1],{7:'Received — verified',12:'test-transaction',13:125.50,14:'2026-12-10T16:00:00Z',15:'Test Treasurer'});}
const data=payload();const result=context.registerContribution(data);
assert.equal(result.registrationEmailSent,true);assert.equal(sent.length,1);assert.equal(rows[1][18],'Sent');assert.ok(rows[1][19]);assert.equal(rows[1][4],'');assert.equal(rows[1].length,24);
assert.match(sent[0].body,/We have received your registration/);assert.match(sent[0].body,/go ahead and complete your contribution/);assert.match(sent[0].body,/email you a receipt/);assert.ok(!/https?:\/\//.test(sent[0].body),'no links');assert.ok(!/zelle tag|refund/i.test(sent[0].body));assert.ok(!sent[0].body.includes('test-private-ledger'));assert.equal(sent[0].replyTo,'contact@standforsunrise.org');
context.registerContribution(data);assert.equal(sent.length,1,'retry must not send a second registration email');
edit(2);assert.equal(sent.length,1,'pending payment cannot receive a receipt');assert.match(rows[1][21],/^Blocked/);
verify(2);edit(2,{triggerUid:'forged'});assert.equal(sent.length,1);
edit(2);assert.equal(sent.length,2);assert.match(sent[1].body,/\$125\.50 USD/);assert.match(sent[1].body,/NOT tax-deductible/);assert.match(sent[1].body,/2026-12-10/);assert.ok(rows[1][20].startsWith('SFS-R-'));assert.ok(rows[1][22]);assert.equal(rows[1][23],false);
edit(2);assert.equal(sent.length,2,'duplicate checkbox events cannot resend receipt');
const zeffy=context.registerContribution(payload('zeffy'));assert.equal(zeffy.registrationEmailSent,true);assert.match(sent.at(-1).body,/\(Zeffy\)/);assert.match(sent.at(-1).body,/SFS-[A-F0-9]{32}/);assert.match(sent.at(-1).body,/^Hi Test,/);
verify(3);quota=0;edit(3);assert.equal(rows[2][21],'Deferred — quota exhausted');const count=sent.length;quota=10;edit(3);assert.equal(sent.length,count+1);
context.registerContribution(payload());verify(4);failSend=true;edit(4);assert.match(rows[3][21],/^Review required/);failSend=false;const before=sent.length;edit(4);assert.equal(sent.length,before,'ambiguous failure must not resend');
const next=payload();failSend=true;const saved=context.registerContribution(next);assert.equal(saved.saved,true);assert.equal(saved.registrationEmailSent,false);assert.match(rows[4][18],/^Review required/);failSend=false;context.registerContribution(next);assert.equal(sent.length,before);
verify(5);rows[4][13]='500';edit(5);assert.match(rows[4][21],/^Blocked/);rows[4][13]=500;rows[4][3]='one@example.org,two@example.org';edit(5);assert.equal(rows[4][21],'Blocked — check contributor email');assert.equal(sent.length,before);
const historical=JSON.stringify(rows.slice(1));context.setupNotifications_();assert.equal(JSON.stringify(rows.slice(1)),historical,'setup preserves historic rows');
props.NOTIFICATIONS_ENABLED='false';const disabled=context.registerContribution(payload());assert.equal(disabled.saved,true);assert.equal(disabled.registrationEmailSent,false);assert.equal(sent.length,before);assert.equal(rows.find(r=>r[0]===disabled.reference)[18],'Not sent — notifications are off');
{ // Resend delivery when RESEND_API_KEY is configured; MailApp is not used.
  props.NOTIFICATIONS_ENABLED='true'; props.RESEND_API_KEY='re_test_key'; const mailBefore=sent.length;
  const r=context.registerContribution(payload('zeffy'));
  assert.equal(r.registrationEmailSent,true); assert.equal(sent.length,mailBefore,'MailApp must not be used');
  const call=fetched.at(-1); const body=JSON.parse(call.o.payload);
  assert.equal(call.url,'https://api.resend.com/emails'); assert.equal(call.o.headers.Authorization,'Bearer re_test_key');
  assert.equal(call.o.headers['Idempotency-Key'],'registration-'+r.reference);
  assert.equal(body.from,'Stand for Sunrise <contact@standforsunrise.org>'); assert.equal(body.reply_to,'contact@standforsunrise.org');
  assert.deepEqual(body.to,['test@example.org']); assert.match(body.text,new RegExp(r.reference));
  assert.equal(rows.find(x=>x[0]===r.reference)[18],'Sent');
  fetchCode=403; const bad=context.registerContribution(payload('zelle'));
  assert.equal(bad.registrationEmailSent,false); assert.match(rows.find(x=>x[0]===bad.reference)[18],/^Review required — Email service error 403: The standforsunrise.org domain is not verified/);
  fetchCode=200; delete props.RESEND_API_KEY;
}
console.log('PASS: registration-only confirmations, verified-only receipts, explicit action, actual amount, tracking, duplicate prevention, quota handling, ambiguous failure, input checks, migration preservation, disabled notifications, Resend delivery with idempotency and visible errors.');
