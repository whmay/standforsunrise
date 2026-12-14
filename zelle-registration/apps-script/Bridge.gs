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
  } catch (error) {
    const known = {'unauthorized':'BRIDGE_AUTH','invalid':'INVALID_REQUEST','This registration session has expired. Refresh the page and try again.':'SESSION_INVALID','The terms have changed. Refresh the page and review them again.':'TERMS_CHANGED','We could not confirm your registration. Please retry on this page, or contact contact@standforsunrise.org.':'LEDGER_SAVE_FAILED','Please enter a valid phone number, including country code if outside the U.S.':'PHONE_INVALID','Please enter a valid email address.':'EMAIL_INVALID','Please complete all required fields.':'MISSING_FIELD','Please check the information entered.':'FIELD_INVALID'};
    console.warn(JSON.stringify({event:'registration_bridge_rejected',code:known[error.message] || 'INTERNAL_ERROR'}));
    // Only known, donor-fixable validation errors are returned as a code; everything else stays generic.
    const donorCodes = {
      'Please complete all required fields.':'REQUIRED_FIELDS',
      'Please check the information entered.':'INVALID_INPUT',
      'Please read and confirm the Contribution Terms.':'TERMS_NOT_ACCEPTED',
      'Please enter a valid phone number, including country code if outside the U.S.':'INVALID_PHONE',
      'Please enter a valid email address.':'INVALID_EMAIL',
      'This registration session has expired. Refresh the page and try again.':'SESSION_EXPIRED',
      'The terms have changed. Refresh the page and review them again.':'TERMS_CHANGED'
    };
    const code = error && donorCodes[error.message];
    return bridgeJson_(code ? {ok:false,code,error:'Unable to complete request.'} : {ok:false,error:'Unable to complete request.'});
  }
}