// Add this file to the existing Apps Script project. Do not create a new ledger.
// BRIDGE_SECRET is separate from the existing TOKEN_SECRET; store only in Script Properties and Worker secrets.
function bridgeJson_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
function doPost(e) {
  try {
    if (!e || !e.postData || e.postData.contents.length > 16384) throw new Error('invalid');
    const envelope = JSON.parse(e.postData.contents);
    const secret = PropertiesService.getScriptProperties().getProperty('BRIDGE_SECRET');
    if (!secret || secret.length < 32 || typeof envelope.payload !== 'string' || !Number.isFinite(envelope.timestamp) || Math.abs(Date.now()-envelope.timestamp)>120000 || !/^[0-9a-f]{64}$/.test(envelope.signature || '')) throw new Error('unauthorized');
    const expected = Utilities.computeHmacSha256Signature(envelope.timestamp+'.'+envelope.payload,secret).map(b=>('0'+((b+256)%256).toString(16)).slice(-2)).join('');
    let difference = 0;
    for (let i=0;i<expected.length;i++) difference |= expected.charCodeAt(i)^envelope.signature.charCodeAt(i);
    if (difference) throw new Error('unauthorized');
    const message = JSON.parse(envelope.payload);
    let data;
    if (message.op === 'terms') data = {html:HtmlService.createHtmlOutputFromFile('Terms').getContent()};
    else if (message.op === 'session') {
      const method = message.data && message.data.method;
      if (!['zeffy','zelle'].includes(method)) throw new Error('invalid');
      const nonce = Utilities.getUuid(); const expires = Date.now()+2*60*60*1000;
      data = {nonce,expires,method,signature:sign_(nonce+':'+expires+':'+method),termsHash:termsHash_()};
    } else if (message.op === 'register') data = registerContribution(message.data);
    else throw new Error('invalid');
    return bridgeJson_({ok:true,data});
  } catch (_) { return bridgeJson_({ok:false,error:'Unable to complete request.'}); }
}
