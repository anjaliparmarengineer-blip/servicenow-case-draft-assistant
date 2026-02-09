/**
 * content.js — ISOLATED world content script
 * Receives postMessage from page-hook.js, manages case store,
 * resolves active case, injects floating button, handles composer insertion.
 */
(function () {
  'use strict';

  const MSG_SOURCE = 'sn-case-ext';
  const ACTIVITY_WINDOW_MS = 10000; // 10 seconds for active case detection
  const LOG_PREFIX = '[SN-Case-Ext][content]';

  // --- State ---
  const caseStore = {};        // sysId -> { number, title, titleSource, latestComment, lastActivity }
  let activeSysId = null;
  const seenJournalIds = new Set();
  let debugMode = false;
  let journalFieldName = 'comments';
  let floatingBtn = null;

  function log(...args) { if (debugMode) console.log(LOG_PREFIX, ...args); }
  function warn(...args) { console.warn(LOG_PREFIX, ...args); }

  // Load options
  chrome.storage.sync.get(['debugMode', 'journalFieldName'], (opts) => {
    debugMode = opts.debugMode || false;
    journalFieldName = opts.journalFieldName || 'comments';
    console.log(LOG_PREFIX, 'Loaded. debugMode =', debugMode, ', journalFieldName =', journalFieldName);
  });

  // --- Message listener from page-hook.js (MAIN world) ---
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (!event.data || event.data.source !== MSG_SOURCE) return;

    const { type, payload } = event.data;

    // Ignore debug toggle messages
    if (type === 'SET_DEBUG') return;

    if (!payload?.sysId) {
      log('Received message with no sysId, type:', type);
      return;
    }

    const sysId = payload.sysId;
    const now = Date.now();

    log('Received postMessage:', type, 'sysId:', sysId);

    // Ensure entry exists
    if (!caseStore[sysId]) {
      caseStore[sysId] = {
        number: null,
        title: null,
        titleSource: null,
        latestComment: null,
        lastActivity: now
      };
      log('Created new caseStore entry for sysId:', sysId);
    }

    const entry = caseStore[sysId];
    entry.lastActivity = now;

    switch (type) {
      case 'TIMELINE_COMMENT':
        handleTimelineComment(sysId, payload);
        break;
      case 'AGENT_ASSIST_TITLE':
        handleTitleUpdate(sysId, payload, 'agentAssist');
        break;
      case 'RECORD_FIELDS':
        handleTitleUpdate(sysId, payload, 'recordFields');
        break;
      default:
        log('Unknown message type:', type);
    }

    // Resolve active case
    resolveActiveSysId();

    // Forward to background
    forwardToBackground();

    log('State after update — activeSysId:', activeSysId);
    log('caseStore:', JSON.parse(JSON.stringify(caseStore)));
  });

  /**
   * Handle timeline comment data — dedupe and store latest.
   */
  function handleTimelineComment(sysId, payload) {
    const comment = payload.latestComment;
    if (!comment) return;

    // Dedupe by journalSysId
    const dedupeKey = comment.journalSysId || hashString(comment.createdOn + comment.text);
    if (seenJournalIds.has(dedupeKey)) {
      // Still update if this is newer than what we have
      const existing = caseStore[sysId].latestComment;
      if (existing && existing.createdOn >= comment.createdOn) return;
    }
    seenJournalIds.add(dedupeKey);

    // Only update if this is the latest comment
    const existing = caseStore[sysId].latestComment;
    if (!existing || comment.createdOn >= existing.createdOn) {
      caseStore[sysId].latestComment = {
        text: cleanHtml(comment.text),
        html: comment.html,
        createdOn: comment.createdOn,
        createdBy: comment.createdBy,
        journalSysId: comment.journalSysId
      };
    }
  }

  /**
   * Handle title updates — recordFields takes priority over agentAssist.
   */
  function handleTitleUpdate(sysId, payload, source) {
    const entry = caseStore[sysId];

    if (payload.number) {
      entry.number = payload.number;
    }

    if (payload.title) {
      // recordFields source always wins; agentAssist only if nothing better
      if (source === 'recordFields' || !entry.titleSource || entry.titleSource !== 'recordFields') {
        entry.title = payload.title;
        entry.titleSource = source;
      }
    }
  }

  /**
   * Resolve which sysId is the "active" case.
   * Strategy: most recent GraphQL activity within ACTIVITY_WINDOW_MS, else DOM heuristic.
   */
  function resolveActiveSysId() {
    const now = Date.now();
    let bestSysId = null;
    let bestTime = 0;

    for (const [sysId, entry] of Object.entries(caseStore)) {
      if (entry.lastActivity > bestTime && (now - entry.lastActivity) < ACTIVITY_WINDOW_MS) {
        bestTime = entry.lastActivity;
        bestSysId = sysId;
      }
    }

    if (bestSysId) {
      activeSysId = bestSysId;
      return;
    }

    // If no recent activity, try DOM heuristic fallback
    const domSysId = resolveFromDOM();
    if (domSysId) {
      activeSysId = domSysId;
      return;
    }

    // Keep current activeSysId if we have one
  }

  /**
   * DOM heuristic: scan for case number pattern CS\d{7} and match to caseStore.
   */
  function resolveFromDOM() {
    const casePattern = /CS\d{7}/;
    try {
      const allText = deepQuerySelectorAll('[class*="header"], [class*="title"], [class*="tab"], [class*="record"]');
      for (const el of allText) {
        const text = el.textContent || '';
        const match = text.match(casePattern);
        if (match) {
          const caseNum = match[0];
          for (const [sysId, entry] of Object.entries(caseStore)) {
            if (entry.number === caseNum) return sysId;
          }
        }
      }
    } catch (_) { /* ignore DOM errors */ }
    return null;
  }

  /**
   * Forward current state to the background service worker.
   */
  function forwardToBackground() {
    try {
      chrome.runtime.sendMessage({
        type: 'CASE_STORE_UPDATE',
        payload: {
          caseStore: JSON.parse(JSON.stringify(caseStore)),
          activeSysId
        }
      }, (response) => {
        if (chrome.runtime.lastError) {
          warn('forwardToBackground error:', chrome.runtime.lastError.message);
        } else {
          log('forwardToBackground: success, response:', response);
        }
      });
    } catch (e) {
      warn('forwardToBackground exception:', e.message);
    }
  }

  // --- Message listener from background/popup ---
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'INSERT_DRAFT') {
      insertDraftIntoComposer(msg.payload?.text || '');
      sendResponse({ success: true });
    }
    if (msg.type === 'REFRESH_REQUEST') {
      resolveActiveSysId();
      forwardToBackground();
      sendResponse({ success: true });
    }
    if (msg.type === 'GET_ACTIVE_STATE') {
      sendResponse({
        caseStore: JSON.parse(JSON.stringify(caseStore)),
        activeSysId
      });
    }
    return true; // keep channel open for async
  });

  // --- Floating "Draft Internal Note" button ---
  function injectFloatingButton() {
    if (floatingBtn && document.body.contains(floatingBtn)) return;

    floatingBtn = document.createElement('div');
    floatingBtn.id = 'sn-case-ext-draft-btn';
    floatingBtn.textContent = 'Draft Internal Note';
    floatingBtn.setAttribute('style', [
      'position: fixed',
      'bottom: 24px',
      'right: 24px',
      'z-index: 999999',
      'background: #0056b3',
      'color: #fff',
      'padding: 10px 18px',
      'border-radius: 6px',
      'font-size: 13px',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      'cursor: pointer',
      'box-shadow: 0 2px 8px rgba(0,0,0,0.25)',
      'user-select: none',
      'transition: opacity 0.2s'
    ].join('; '));

    floatingBtn.addEventListener('mouseenter', () => { floatingBtn.style.opacity = '0.85'; });
    floatingBtn.addEventListener('mouseleave', () => { floatingBtn.style.opacity = '1'; });
    floatingBtn.addEventListener('click', onFloatingBtnClick);

    document.body.appendChild(floatingBtn);
  }

  /**
   * Floating button click handler — generate draft and insert into composer.
   */
  async function onFloatingBtnClick() {
    resolveActiveSysId();

    if (!activeSysId || !caseStore[activeSysId]) {
      showNotification('No active case detected. Open a case first.');
      return;
    }

    const entry = caseStore[activeSysId];
    const opts = await getOptions();
    const template = opts.template || getDefaultTemplate();

    const draft = renderTemplate(template, {
      number: entry.number || 'N/A',
      short_description: entry.title || 'N/A',
      comment_time: entry.latestComment?.createdOn || 'N/A',
      comment_text: entry.latestComment?.text || 'No comments available'
    });

    insertDraftIntoComposer(draft);
  }

  /**
   * Get user options from chrome.storage.sync.
   */
  function getOptions() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(['template', 'debugMode', 'journalFieldName'], resolve);
    });
  }

  /**
   * Insert text into the Internal Notes / Work Notes composer.
   * Steps:
   * 1. Find and click the "Internal" / "Internal notes" tab
   * 2. Find the composer (textarea or contenteditable)
   * 3. Insert text
   * 4. Focus the input
   */
  function insertDraftIntoComposer(text) {
    if (!text) return;

    // Step 1: Try to switch to Internal notes tab
    switchToInternalNotesTab();

    // Step 2: Find the composer input
    setTimeout(() => {
      const composer = findComposerInput();
      if (!composer) {
        showNotification('Could not find the notes composer. Please open the Activity section.');
        return;
      }

      // Step 3: Insert text
      if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
        composer.focus();
        composer.value = text;
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        composer.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (composer.isContentEditable) {
        composer.focus();
        // Try execCommand first (works best with rich editors)
        const success = document.execCommand('insertText', false, text);
        if (!success) {
          composer.textContent = text;
          composer.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }

      composer.focus();
      showNotification('Draft inserted into notes composer.');
    }, 500); // Delay to let tab switch render
  }

  /**
   * Attempt to click the "Internal notes" tab in the Activity section.
   */
  function switchToInternalNotesTab() {
    // Search for buttons/tabs with "Internal" text
    const candidates = deepQuerySelectorAll('button, [role="tab"], [class*="tab"]');
    for (const el of candidates) {
      const text = (el.textContent || '').trim().toLowerCase();
      if (text.includes('internal') || text.includes('work notes')) {
        el.click();
        if (debugMode) console.log('[SN-Case-Ext] Clicked internal notes tab:', el);
        return;
      }
    }
    if (debugMode) console.log('[SN-Case-Ext] Internal notes tab not found');
  }

  /**
   * Find the notes composer input (textarea, input, or contenteditable).
   */
  function findComposerInput() {
    // Strategy 1: Look for textarea in activity/journal area
    const textareas = deepQuerySelectorAll('textarea');
    for (const ta of textareas) {
      if (isVisible(ta) && isInActivityArea(ta)) return ta;
    }

    // Strategy 2: Look for contenteditable elements
    const editables = deepQuerySelectorAll('[contenteditable="true"]');
    for (const el of editables) {
      if (isVisible(el) && isInActivityArea(el)) return el;
    }

    // Strategy 3: Broader search — any visible textarea
    for (const ta of textareas) {
      if (isVisible(ta)) return ta;
    }

    // Strategy 4: Any visible contenteditable
    for (const el of editables) {
      if (isVisible(el)) return el;
    }

    return null;
  }

  /**
   * Check if an element is visible.
   */
  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && style.opacity !== '0'
      && el.offsetHeight > 0;
  }

  /**
   * Heuristic: check if element is in an "activity" area.
   */
  function isInActivityArea(el) {
    let node = el;
    for (let i = 0; i < 15 && node; i++) {
      const cls = (node.className || '').toString().toLowerCase();
      const id = (node.id || '').toLowerCase();
      if (cls.includes('activity') || cls.includes('journal') || cls.includes('work-notes')
        || cls.includes('worknotes') || id.includes('activity') || id.includes('journal')) {
        return true;
      }
      node = node.parentElement || (node.getRootNode && node.getRootNode()?.host);
    }
    return false;
  }

  /**
   * Show a brief toast notification on the page.
   */
  function showNotification(message) {
    const toast = document.createElement('div');
    toast.textContent = message;
    toast.setAttribute('style', [
      'position: fixed',
      'top: 20px',
      'right: 20px',
      'z-index: 9999999',
      'background: #323232',
      'color: #fff',
      'padding: 12px 20px',
      'border-radius: 6px',
      'font-size: 13px',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      'box-shadow: 0 2px 8px rgba(0,0,0,0.3)',
      'transition: opacity 0.3s'
    ].join('; '));
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  // --- MutationObserver to re-inject floating button if removed ---
  const observer = new MutationObserver(() => {
    if (!document.getElementById('sn-case-ext-draft-btn')) {
      injectFloatingButton();
    }
  });

  // --- Initialize ---
  function init() {
    injectFloatingButton();
    observer.observe(document.body, { childList: true, subtree: true });
    console.log(LOG_PREFIX, 'Content script initialized on', window.location.href);
  }

  // Wait for DOM to be ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
