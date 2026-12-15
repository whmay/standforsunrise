// Private helpers cannot be invoked through google.script.run.
const EMAIL_HEADERS = ['Registration email status', 'Registration email sent at UTC', 'Receipt number', 'Receipt email status', 'Receipt sent at UTC', 'Send receipt'];
const CONTACT_EMAIL = 'contact@standforsunrise.org';

function notificationSheet_() {
  const sheet = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID')).getSheetByName('Registrations');
  if (!sheet || sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0].join('|') !== HEADERS.join('|')) throw new Error('Ledger configuration error.');
  return sheet;
}

// Run once from the organization account before deploying this revision.
// Appends columns S:X without modifying historical contribution records.
function setupNotifications_() {
  if (Session.getEffectiveUser().getEmail().toLowerCase() !== CONTACT_EMAIL) throw new Error('Use the organization account.');
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const sheet = notificationSheet_();
    const extra = sheet.getRange(1, 19, 1, EMAIL_HEADERS.length);
    const current = extra.getValues()[0];
    if (current.some(String) && current.join('|') !== EMAIL_HEADERS.join('|')) throw new Error('Columns S:X are already in use.');
    extra.setValues([EMAIL_HEADERS]);
    sheet.getRange(2, 24, sheet.getMaxRows() - 1, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());
    const props = PropertiesService.getScriptProperties();
    let trigger = ScriptApp.getProjectTriggers().find(t => t.getUniqueId() === props.getProperty('RECEIPT_TRIGGER_ID'));
    if (!trigger) trigger = ScriptApp.newTrigger('handleReceiptEdit_').forSpreadsheet(sheet.getParent()).onEdit().create();
    props.setProperty('RECEIPT_TRIGGER_ID', trigger.getUniqueId());
    props.setProperty('NOTIFICATIONS_ENABLED', 'true');
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
}

function emailAddress_(value) {
  const address = String(value || '').replace(/^'/, '').trim();
  // Reject multiple recipients and control characters, including imported ledger rows.
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(address)) throw new Error('Check the contributor email address.');
  return address;
}

// Delivery goes through Resend (a transactional email service) when RESEND_API_KEY is set in
// Script Properties; Gmail rejected Apps Script MailApp messages from this new domain as spam.
// Without the key, MailApp is used as before. The key is never stored in code or the sheet.
const RESEND_URL = 'https://api.resend.com/emails';
function resendKey_() { return PropertiesService.getScriptProperties().getProperty('RESEND_API_KEY') || ''; }
function deliverEmail_(message) {
  const key = resendKey_();
  if (!key) { MailApp.sendEmail({ to: message.to, subject: message.subject, body: message.body, name: 'Stand for Sunrise', replyTo: CONTACT_EMAIL }); return; }
  const response = UrlFetchApp.fetch(RESEND_URL, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    // Same key for the same message: a retried request can never send a duplicate.
    headers: { Authorization: 'Bearer ' + key, 'Idempotency-Key': message.idempotencyKey },
    payload: JSON.stringify({ from: 'Stand for Sunrise <' + CONTACT_EMAIL + '>', to: [message.to], reply_to: CONTACT_EMAIL, subject: message.subject, text: message.body })
  });
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    let detail = '';
    try { detail = String(JSON.parse(response.getContentText()).message || ''); } catch (_) {}
    throw new Error('Email service error ' + code + (detail ? ': ' + detail.slice(0, 120) : ''));
  }
}

// The caller holds the script lock. Persist Sending before sending.
// A timeout or ambiguous send failure requires manual review, never an automatic resend.
function sendTrackedEmail_(sheet, rowNumber, statusColumn, sentColumn, message) {
  const status = sheet.getRange(rowNumber, statusColumn);
  const old = String(status.getValue() || '');
  if (['Sent', 'Sending'].includes(old) || old.startsWith('Review required')) return old === 'Sent';
  if (!resendKey_() && MailApp.getRemainingDailyQuota() < 1) { status.setValue('Deferred — quota exhausted'); return false; }
  status.setValue('Sending'); SpreadsheetApp.flush();
  try {
    deliverEmail_(message);
    sheet.getRange(rowNumber, sentColumn).setValue(new Date().toISOString());
    status.setValue('Sent'); SpreadsheetApp.flush();
    return true;
  } catch (error) {
    // Record the reason privately in the ledger so failures are never silent.
    status.setValue('Review required — ' + String(error && error.message || 'send failed').slice(0, 150)); SpreadsheetApp.flush();
    return false;
  }
}

function sendRegistrationEmail_(sheet, rowNumber, reference, email, method, name) {
  // Always leave a visible reason in column S when no email is sent, so a skipped email is never silent.
  if (sheet.getRange(1, 19, 1, EMAIL_HEADERS.length).getValues()[0].join('|') !== EMAIL_HEADERS.join('|')) {
    console.warn(JSON.stringify({event:'registration_email_skipped',reason:'notification_columns_missing'}));
    return false;
  }
  if (PropertiesService.getScriptProperties().getProperty('NOTIFICATIONS_ENABLED') !== 'true') {
    sheet.getRange(rowNumber, 19).setValue('Not sent — notifications are off');
    console.warn(JSON.stringify({event:'registration_email_skipped',reason:'notifications_disabled'}));
    return false;
  }
  // Keep this short, personal and link-free: Gmail rejected a longer automated version with a
  // payment link and payment-app details as likely spam ("Message rejected", answer 69585) for
  // this new sending domain. Payment instructions are already shown on the website after registering.
  const greeting = name ? 'Hi ' + String(name).replace(/^'/, '').split(/\s+/)[0] + ',' : 'Hello,';
  return sendTrackedEmail_(sheet, rowNumber, 19, 20, {
    idempotencyKey: 'registration-' + reference,
    to: emailAddress_(email),
    subject: 'Your Stand for Sunrise registration',
    body: greeting + '\n\nThank you for registering with Stand for Sunrise. We have received your registration.\n\nYour reference number is ' + reference + ' (' + method + ').\n\nPlease go ahead and complete your contribution using the instructions shown on our website after you registered. If you have already done so, no further action is needed.\n\nOnce our team has verified your contribution, we will email you a receipt. Please note that contributions are not tax-deductible.\n\nThank you for your support!\n\nStand for Sunrise\n' + CONTACT_EMAIL
  });
}

// Installable spreadsheet edit trigger; no public receipt-sending endpoint.
// The Treasurer checks column X only after reconciling the payment.
function handleReceiptEdit_(event) {
  const props = PropertiesService.getScriptProperties();
  if (!event || props.getProperty('NOTIFICATIONS_ENABLED') !== 'true' || !event.triggerUid || String(event.triggerUid) !== props.getProperty('RECEIPT_TRIGGER_ID')) return;
  if (!event.source || event.source.getId() !== props.getProperty('SHEET_ID')) return;
  const range = event.range;
  if (!range || range.getNumRows() !== 1 || range.getNumColumns() !== 1 || range.getColumn() !== 24 || range.getRow() < 2 || event.value !== 'TRUE' || range.getSheet().getName() !== 'Registrations') return;
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const sheet = notificationSheet_();
    const rowNumber = range.getRow();
    sheet.getRange(rowNumber, 24).setValue(false);
    if (sheet.getRange(1, 19, 1, EMAIL_HEADERS.length).getValues()[0].join('|') !== EMAIL_HEADERS.join('|')) throw new Error('Notification columns are not configured.');
    const row = sheet.getRange(rowNumber, 1, 1, 24).getValues()[0];
    if (['Sent', 'Sending'].includes(String(row[21])) || String(row[21]).startsWith('Review required')) return;
    const reference = String(row[0]);
    const amount = row[13];
    const received = row[14] instanceof Date ? row[14] : new Date(row[14]);
    if (!/^SFS-[A-F0-9]{32}$/.test(reference) || row[7] !== 'Received — verified' || row[8] !== true || !row[10] || !row[12] || !row[15] || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001 || !row[14] || !Number.isFinite(received.getTime())) {
      sheet.getRange(rowNumber, 22).setValue('Blocked — complete verified payment details'); return;
    }
    let email;
    try { email = emailAddress_(row[3]); }
    catch (error) { sheet.getRange(rowNumber, 22).setValue('Blocked — check contributor email'); return; }
    // One deterministic receipt per registration, stable across retries and sorting.
    const receiptNumber = 'SFS-R-' + reference.slice(4);
    sheet.getRange(rowNumber, 21).setValue(receiptNumber);
    sendTrackedEmail_(sheet, rowNumber, 22, 23, {
      idempotencyKey: 'receipt-' + receiptNumber,
      to: email,
      subject: 'Contribution received — thank you!',
      body: 'Thank you! We have verified receipt of your $' + amount.toFixed(2) + ' USD contribution to Stand for Sunrise.\n\nReceipt number: ' + receiptNumber + '\nDate received (UTC): ' + received.toISOString().slice(0, 10) + '\nPayment method: ' + String(row[6]) + '\nReference: ' + reference + '\n\nContributions are NOT tax-deductible as charitable contributions. Any return of unused funds is subject to the Contribution Terms and is not guaranteed.\n\nContribution Terms: https://standforsunrise.org/contributor-agreement.html\nQuestions? ' + CONTACT_EMAIL
    });
  } finally { lock.releaseLock(); }
}
