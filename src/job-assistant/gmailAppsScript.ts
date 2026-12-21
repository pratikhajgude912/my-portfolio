export const GMAIL_BATCH_APPS_SCRIPT_TEMPLATE = `function forwardJobAlerts() {
  var MAX_BATCH_MESSAGES = 40;
  var MAX_PAYLOAD_BYTES = 3600000; // ~3.43 MB safety ceiling below 5 MB server limit

  function measureUtf8Bytes(str) {
    try {
      if (typeof Utilities !== 'undefined' && Utilities && typeof Utilities.newBlob === 'function') {
        return Utilities.newBlob(str).getBytes().length;
      }
    } catch (e) {}
    return unescape(encodeURIComponent(str)).length;
  }

  var props = PropertiesService.getScriptProperties();
  var webhookUrl = props.getProperty('WEBHOOK_URL') || '<YOUR_PUBLISHED_URL>/api/job-assistant/ingest/email-alert-webhook';
  var webhookSecret = props.getProperty('WEBHOOK_SECRET') || '<JOB_ALERT_WEBHOOK_SECRET>';
  var labelName = 'JobAssistant/Processed';
  var label = GmailApp.getUserLabelByName(labelName) || GmailApp.createLabel(labelName);

  var q = 'in:anywhere -label:"' + labelName + '" (from:linkedin.com OR from:naukri.com) ' +
    '(subject:"job alert" OR subject:"jobs" OR subject:"saved job" OR subject:"recommended" OR subject:"complete your application" OR subject:"job opportunity" OR subject:"hiring")';

  var threads = GmailApp.search(q, 0, 15);
  var batch = [];
  var threadMap = {};
  var threadTotalCount = {};
  var expectedMessageIdsByThread = {};

  for (var t = 0; t < threads.length; t++) {
    var thread = threads[t];
    var threadId = thread.getId();
    var msgs = thread.getMessages();
    if (!msgs || msgs.length === 0) continue;

    // Never submit or label a partial thread if the whole thread exceeds MAX_BATCH_MESSAGES.
    if (msgs.length > MAX_BATCH_MESSAGES) {
      Logger.log('Skipping oversized thread (' + msgs.length + ' messages > ' + MAX_BATCH_MESSAGES + ') without labeling: ' + threadId);
      continue;
    }

    if (batch.length + msgs.length > MAX_BATCH_MESSAGES) {
      continue;
    }

    var threadItems = [];
    var threadMsgIds = {};
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      var msgId = m.getId();
      var html = m.getBody() || '';
      threadMsgIds[msgId] = true;
      threadItems.push({
        messageId: msgId,
        threadId: threadId,
        from: m.getFrom(),
        subject: m.getSubject(),
        html: html,
        text: html.length > 40000 ? '' : m.getPlainBody()
      });
    }

    var candidateBatch = batch.concat(threadItems);
    var candidatePayload = JSON.stringify({ emails: candidateBatch });
    var candidateBytes = measureUtf8Bytes(candidatePayload);

    // If HTML + text pushes payload over MAX_PAYLOAD_BYTES, retry stripping redundant plain text for this thread when HTML exists.
    if (candidateBytes > MAX_PAYLOAD_BYTES) {
      threadItems = threadItems.map(function(entry) {
        return {
          messageId: entry.messageId,
          threadId: entry.threadId,
          from: entry.from,
          subject: entry.subject,
          html: entry.html,
          text: entry.html ? '' : entry.text
        };
      });
      candidateBatch = batch.concat(threadItems);
      candidateBytes = measureUtf8Bytes(JSON.stringify({ emails: candidateBatch }));
    }

    if (candidateBytes > MAX_PAYLOAD_BYTES) {
      Logger.log('Skipping thread (' + threadId + ') without labeling: adding it would exceed safe ' + MAX_PAYLOAD_BYTES + '-byte payload limit (' + candidateBytes + ' bytes).');
      continue;
    }

    batch = candidateBatch;
    threadMap[threadId] = thread;
    threadTotalCount[threadId] = msgs.length;
    expectedMessageIdsByThread[threadId] = threadMsgIds;
  }

  if (batch.length === 0) {
    Logger.log('JobAssistant Gmail sync: no eligible complete threads fit within safe batch limits.');
    return;
  }

  var res = UrlFetchApp.fetch(webhookUrl, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: { 'x-webhook-secret': webhookSecret },
    payload: JSON.stringify({ emails: batch })
  });

  var code = res.getResponseCode();
  var body = {};
  try { body = JSON.parse(res.getContentText() || '{}'); } catch (e) {}
  if (code !== 200 || !body.ok || !Array.isArray(body.emailResults)) {
    Logger.log('Batch aborted without labeling any thread (HTTP ' + code + '): ' + res.getContentText());
    return;
  }

  var matchedOkByThread = {};
  var failedThread = {};
  var seenMessageIds = {};

  body.emailResults.forEach(function(item) {
    if (!item || !item.threadId || !item.messageId) return;
    var tid = item.threadId;
    var mid = item.messageId;
    if (!expectedMessageIdsByThread[tid] || !expectedMessageIdsByThread[tid][mid]) return;
    if (seenMessageIds[mid]) return;
    seenMessageIds[mid] = true;

    if (item.ok) {
      matchedOkByThread[tid] = (matchedOkByThread[tid] || 0) + 1;
    } else {
      failedThread[tid] = true;
      Logger.log('Message failed (' + mid + ' in thread ' + tid + '): ' + (item.error || 'unknown error'));
    }
  });

  Object.keys(threadMap).forEach(function(tid) {
    if (!failedThread[tid] && matchedOkByThread[tid] === threadTotalCount[tid] && threadTotalCount[tid] > 0) {
      threadMap[tid].addLabel(label);
    }
  });

  Logger.log('JobAssistant Gmail batch complete: emails=' + body.emailsSucceeded + '/' + body.emailsProcessed + ', inserted=' + (body.inserted || 0) + ', geminiCalls=' + (body.geminiCallsUsed || 0));
}`;
