/**
 * page-hook.js — MAIN world script
 * Hooks window.fetch to intercept ServiceNow GraphQL calls and extract case data.
 * Posts extracted data to the content script via window.postMessage.
 */
(function () {
  'use strict';

  const MSG_SOURCE = 'sn-case-ext';
  const GRAPHQL_PATH = '/api/now/graphql';
  const LOG_PREFIX = '[SN-Case-Ext][page-hook]';

  // Debug mode — always on in page-hook so we can diagnose extraction issues.
  // Controlled via a flag that content.js can toggle via postMessage.
  let DEBUG = true;

  function log(...args) { if (DEBUG) console.log(LOG_PREFIX, ...args); }
  function warn(...args) { console.warn(LOG_PREFIX, ...args); }

  const originalFetch = window.fetch;

  log('fetch hook installed');

  window.fetch = async function (...args) {
    const [resource, init] = args;
    const url = (typeof resource === 'string') ? resource : (resource?.url || '');

    // Only intercept GraphQL calls
    if (!url.includes(GRAPHQL_PATH)) {
      return originalFetch.apply(this, args);
    }

    log('GraphQL call intercepted:', url);
    log('fetch arg types: resource =', typeof resource, resource instanceof Request ? '(Request)' : '', ', init =', typeof init);

    let requestBody = null;
    try {
      // Case 1: fetch(url, { body: string })
      if (init?.body && typeof init.body === 'string') {
        requestBody = init.body;
        log('Got body from init.body (string)');
      }
      // Case 2: fetch(Request) — body is inside the Request object
      else if (resource instanceof Request) {
        try {
          const clonedReq = resource.clone();
          requestBody = await clonedReq.text();
          log('Got body from Request.clone().text(), length:', requestBody.length);
        } catch (e) {
          warn('Failed to read Request body:', e.message);
        }
      }
      // Case 3: init.body is something else (Blob, ArrayBuffer, etc.)
      else if (init?.body) {
        try {
          if (init.body instanceof Blob) {
            requestBody = await init.body.text();
            log('Got body from Blob.text()');
          } else if (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) {
            requestBody = new TextDecoder().decode(init.body);
            log('Got body from ArrayBuffer decode');
          } else {
            log('Unhandled body type:', Object.prototype.toString.call(init.body));
          }
        } catch (e) {
          warn('Failed to read init.body:', e.message);
        }
      }
    } catch (e) { warn('Error reading request body:', e.message); }

    if (!requestBody) {
      log('No request body extracted — cannot process this GraphQL call');
    }

    // Call original fetch
    const response = await originalFetch.apply(this, args);

    // Process in background — never block the response
    try {
      const cloned = response.clone();
      processGraphQL(requestBody, cloned).catch((e) => {
        warn('processGraphQL error:', e.message, e.stack);
      });
    } catch (e) { warn('Error cloning response:', e.message); }

    return response;
  };

  /**
   * Process a GraphQL request/response pair.
   */
  async function processGraphQL(requestBodyStr, clonedResponse) {
    if (!requestBodyStr) {
      log('processGraphQL: no request body string');
      return;
    }

    let requestPayload;
    try {
      requestPayload = JSON.parse(requestBodyStr);
    } catch (e) {
      warn('Failed to parse request body JSON:', e.message);
      return;
    }

    let responseData;
    try {
      responseData = await clonedResponse.json();
    } catch (e) {
      warn('Failed to parse response JSON:', e.message);
      return;
    }

    // Handle batched (array) or single requests
    const requests = Array.isArray(requestPayload) ? requestPayload : [requestPayload];
    const responses = Array.isArray(responseData) ? responseData : [responseData];

    log(`Processing ${requests.length} operation(s) in batch`);

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i];
      const res = responses[i] || responses[0];
      if (!req?.operationName) {
        log(`  [${i}] No operationName — skipping`);
        continue;
      }

      const opName = req.operationName;
      const opNameLower = opName.toLowerCase();
      const variables = req.variables || {};

      log(`  [${i}] operationName: "${opName}"`, 'variables keys:', Object.keys(variables));

      // Log sysId found in variables for correlation
      const sysIdFromVars = variables.sysId || variables.input?.sysId || variables.formSysID || 'NONE';
      log(`  [${i}] sysId from variables: ${sysIdFromVars}`);

      try {
        if (opNameLower.includes('timeline')) {
          log(`  [${i}] → matched TIMELINE handler`);
          handleTimeline(req, res);
        }

        if (opNameLower.includes('nowagentassist') || opNameLower.includes('agent_assist')) {
          log(`  [${i}] → matched AGENT ASSIST handler`);
          handleAgentAssist(req);
        }

        // Generic record/form fields detection
        handleRecordFields(req, res);
      } catch (e) {
        warn(`  [${i}] Error processing op "${opName}":`, e.message, e.stack);
      }
    }
  }

  /**
   * Extract latest Additional comment from timeline response.
   */
  function handleTimeline(req, res) {
    const sysId = req.variables?.input?.sysId;
    if (!sysId) {
      log('    TIMELINE: no sysId in variables.input.sysId');
      // Also try other common variable paths
      const altSysId = req.variables?.sysId || req.variables?.id;
      if (altSysId) log('    TIMELINE: found sysId at alternative path:', altSysId);
      else log('    TIMELINE: variables:', JSON.stringify(req.variables).substring(0, 500));
      return;
    }

    log('    TIMELINE: sysId =', sysId);

    const data = res?.data;
    if (!data) {
      log('    TIMELINE: no res.data — response keys:', Object.keys(res || {}));
      return;
    }

    log('    TIMELINE: response data top-level keys:', Object.keys(data));

    let entries = null;
    let foundPath = '';

    // Try known path: data.*.timeLineData.entries
    for (const key of Object.keys(data)) {
      const val = data[key];
      if (val?.timeLineData?.entries) {
        entries = val.timeLineData.entries;
        foundPath = `data.${key}.timeLineData.entries`;
        break;
      }
      // Also try nested: data.*.*.timeLineData.entries
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        for (const subKey of Object.keys(val)) {
          if (val[subKey]?.timeLineData?.entries) {
            entries = val[subKey].timeLineData.entries;
            foundPath = `data.${key}.${subKey}.timeLineData.entries`;
            break;
          }
        }
        if (entries) break;
      }
    }

    if (!entries || !Array.isArray(entries)) {
      log('    TIMELINE: could not find timeLineData.entries in response');
      // Dump structure hints to help find the right path
      for (const key of Object.keys(data)) {
        const val = data[key];
        if (val && typeof val === 'object') {
          log(`    TIMELINE: data.${key} keys:`, Object.keys(val).slice(0, 10));
          for (const subKey of Object.keys(val)) {
            if (val[subKey] && typeof val[subKey] === 'object' && !Array.isArray(val[subKey])) {
              log(`    TIMELINE: data.${key}.${subKey} keys:`, Object.keys(val[subKey]).slice(0, 10));
            }
          }
        }
      }
      return;
    }

    log(`    TIMELINE: found ${entries.length} entries at ${foundPath}`);

    // Log all unique fieldNames to see what journal types exist
    const fieldNames = new Set();
    let journalCount = 0;
    for (const e of entries) {
      if (e.journalEntry) {
        journalCount++;
        fieldNames.add(e.journalEntry.fieldName);
      }
    }
    log(`    TIMELINE: ${journalCount} journal entries found, fieldNames:`, [...fieldNames]);

    // Filter journal entries for "comments" (Additional comments)
    const commentEntries = entries.filter(e =>
      e.journalEntry && e.journalEntry.fieldName === 'comments'
    );

    if (commentEntries.length === 0) {
      log('    TIMELINE: no entries with fieldName === "comments"');
      // Show what fieldNames are present to help fix
      if (journalCount > 0) {
        log('    TIMELINE: Available fieldNames:', [...fieldNames], '— check if "comments" is correct or if the field name differs');
        // Show first journal entry as example
        const firstJournal = entries.find(e => e.journalEntry);
        if (firstJournal) {
          log('    TIMELINE: sample journal entry:', JSON.stringify(firstJournal).substring(0, 500));
        }
      }
      return;
    }

    log(`    TIMELINE: ${commentEntries.length} "comments" entries found`);

    // Sort by timestamp descending — pick latest
    commentEntries.sort((a, b) => {
      const ta = a.sysCreatedOnAdjusted || a.sysCreatedOn || '';
      const tb = b.sysCreatedOnAdjusted || b.sysCreatedOn || '';
      return tb.localeCompare(ta);
    });

    const latest = commentEntries[0];
    const journal = latest.journalEntry;

    log('    TIMELINE: latest comment createdOn:', latest.sysCreatedOnAdjusted || latest.sysCreatedOn);
    log('    TIMELINE: latest comment preview:', (journal.newValue || '').substring(0, 100));

    postToContentScript('TIMELINE_COMMENT', {
      sysId,
      latestComment: {
        text: journal.newValue || '',
        html: journal.newValue || '',
        createdOn: latest.sysCreatedOnAdjusted || latest.sysCreatedOn || '',
        createdBy: latest.sysCreatedBy || journal.sysCreatedBy || '',
        journalSysId: journal.sysId || ''
      }
    });

    log('    TIMELINE: posted TIMELINE_COMMENT to content script');
  }

  /**
   * Extract title/number from AgentAssist request payload (fallback source).
   */
  function handleAgentAssist(req) {
    const formSysId = req.variables?.formSysID;
    const formStr = req.variables?.form;

    log('    AGENTASSIST: formSysID =', formSysId, ', form present =', !!formStr);

    if (!formSysId || !formStr) {
      log('    AGENTASSIST: missing formSysID or form — variables keys:', Object.keys(req.variables || {}));
      return;
    }

    try {
      const formObj = JSON.parse(formStr);
      const serialized = formObj.serialized;
      if (!serialized) {
        log('    AGENTASSIST: no .serialized in form JSON — form keys:', Object.keys(formObj));
        return;
      }

      log('    AGENTASSIST: serialized preview:', serialized.substring(0, 200));

      const params = new URLSearchParams(serialized);
      const title = params.get('sn_customerservice_case.short_description');
      const number = params.get('sn_customerservice_case.number');

      log('    AGENTASSIST: extracted title =', title ? title.substring(0, 60) : 'NULL', ', number =', number);

      if (title || number) {
        postToContentScript('AGENT_ASSIST_TITLE', {
          sysId: formSysId,
          source: 'agentAssist',
          title: title ? decodeURIComponent(title) : null,
          number: number ? decodeURIComponent(number) : null
        });
        log('    AGENTASSIST: posted AGENT_ASSIST_TITLE');
      }
    } catch (e) {
      warn('    AGENTASSIST: parse error:', e.message);
    }
  }

  /**
   * Detect record/form field responses that contain short_description and number.
   * This is the preferred source for title data.
   */
  function handleRecordFields(req, res) {
    const data = res?.data;
    if (!data) return;

    const sysId = req.variables?.sysId
      || req.variables?.input?.sysId
      || req.variables?.formSysID
      || null;

    const fields = findFieldsArray(data);
    if (!fields) return; // silent — this fires for every op, most won't have fields

    log('    RECORD_FIELDS: found fields array with', fields.length, 'fields, sysId =', sysId);

    let title = null;
    let number = null;
    let foundSysId = sysId;

    for (const field of fields) {
      if (!field.name) continue;
      if (field.name === 'short_description') {
        title = field.displayValue || field.value || null;
      }
      if (field.name === 'number') {
        number = field.displayValue || field.value || null;
      }
      if (field.name === 'sys_id' && field.value) {
        foundSysId = field.value;
      }
    }

    log('    RECORD_FIELDS: title =', title ? title.substring(0, 60) : 'NULL', ', number =', number, ', sysId =', foundSysId);

    if (!foundSysId || (!title && !number)) {
      log('    RECORD_FIELDS: no sysId or no title/number — skipping');
      return;
    }

    postToContentScript('RECORD_FIELDS', {
      sysId: foundSysId,
      source: 'recordFields',
      title,
      number
    });

    log('    RECORD_FIELDS: posted RECORD_FIELDS to content script');
  }

  /**
   * Recursively search an object for an array of objects with { name, value } shape.
   */
  function findFieldsArray(obj, depth = 0) {
    if (depth > 8 || !obj || typeof obj !== 'object') return null;

    if (Array.isArray(obj)) {
      // Check if this looks like a fields array
      if (obj.length > 2 && obj[0] && typeof obj[0].name === 'string' && 'value' in obj[0]) {
        return obj;
      }
      for (const item of obj) {
        const found = findFieldsArray(item, depth + 1);
        if (found) return found;
      }
      return null;
    }

    for (const key of Object.keys(obj)) {
      const found = findFieldsArray(obj[key], depth + 1);
      if (found) return found;
    }
    return null;
  }

  /**
   * Post extracted data to the content script (ISOLATED world).
   */
  // Listen for debug toggle from content script
  window.addEventListener('message', (event) => {
    if (event.data?.source === MSG_SOURCE && event.data?.type === 'SET_DEBUG') {
      DEBUG = !!event.data.payload;
      log('Debug mode set to:', DEBUG);
    }
  });

  function postToContentScript(type, payload) {
    log('postMessage →', type, 'sysId:', payload?.sysId);
    window.postMessage({ source: MSG_SOURCE, type, payload }, '*');
  }

})();
