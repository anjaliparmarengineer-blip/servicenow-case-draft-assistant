/**
 * popup.js — Popup logic
 * Loads state from background, renders UI, handles Insert/Copy/Refresh actions.
 */
(function () {
  'use strict';

  // DOM references
  const elCaseNumber = document.getElementById('case-number');
  const elCaseTitle = document.getElementById('case-title');
  const elCaseSysId = document.getElementById('case-sysid');
  const elSysIdRow = document.getElementById('sysid-row');
  const elCommentMeta = document.getElementById('comment-meta');
  const elCommentTime = document.getElementById('comment-time');
  const elCommentAuthor = document.getElementById('comment-author');
  const elCommentBody = document.getElementById('comment-body');
  const elDraftTextarea = document.getElementById('draft-textarea');
  const elBtnInsert = document.getElementById('btn-insert');
  const elBtnCopy = document.getElementById('btn-copy');
  const elBtnRefresh = document.getElementById('btn-refresh');
  const elStatusBar = document.getElementById('status-bar');

  let currentActiveSysId = null;
  let userEditedDraft = false;

  // --- Init ---
  loadState();

  // Track user edits to the draft
  elDraftTextarea.addEventListener('input', () => {
    userEditedDraft = true;
  });

  // --- Button handlers ---
  elBtnInsert.addEventListener('click', () => {
    const text = elDraftTextarea.value;
    if (!text.trim()) {
      showStatus('Draft is empty.', 'error');
      return;
    }
    chrome.runtime.sendMessage({
      type: 'POPUP_INSERT_DRAFT',
      payload: { text }
    }, () => {
      showStatus('Draft sent to page for insertion.', 'success');
    });
  });

  elBtnCopy.addEventListener('click', async () => {
    const text = elDraftTextarea.value;
    if (!text.trim()) {
      showStatus('Draft is empty.', 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showStatus('Draft copied to clipboard.', 'success');
    } catch (err) {
      // Fallback
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showStatus('Draft copied to clipboard.', 'success');
    }
  });

  elBtnRefresh.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'POPUP_REFRESH' }, () => {
      showStatus('Refreshing...', '');
      setTimeout(loadState, 800);
    });
  });

  // --- Listen for live updates from background ---
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'STATE_UPDATED') {
      renderState(msg.payload);
    }
  });

  /**
   * Load state from background service worker.
   */
  function loadState() {
    chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, (state) => {
      if (chrome.runtime.lastError) {
        showStatus('Could not connect to extension.', 'error');
        return;
      }
      if (state) {
        renderState(state);
      }
    });

    // Also load debug setting
    chrome.storage.sync.get(['debugMode'], (opts) => {
      if (opts.debugMode) {
        elSysIdRow.style.display = 'flex';
      }
    });
  }

  /**
   * Render the current state into the popup UI.
   */
  function renderState(state) {
    const { caseStore, activeSysId } = state || {};

    if (!activeSysId || !caseStore || !caseStore[activeSysId]) {
      elCaseNumber.textContent = 'Not detected yet';
      elCaseTitle.textContent = 'Waiting for title\u2026';
      elCaseSysId.textContent = '\u2014';
      elCommentMeta.style.display = 'none';
      elCommentBody.textContent = 'No active case. Navigate to a case in ServiceNow Workspace.';
      if (!userEditedDraft) elDraftTextarea.value = '';
      currentActiveSysId = null;
      return;
    }

    const entry = caseStore[activeSysId];

    // Section 1: Case context
    elCaseNumber.textContent = entry.number || 'Not detected yet';
    elCaseTitle.textContent = entry.title || 'Waiting for title\u2026';
    elCaseSysId.textContent = activeSysId;

    // Show sysid row if debug mode
    chrome.storage.sync.get(['debugMode'], (opts) => {
      elSysIdRow.style.display = opts.debugMode ? 'flex' : 'none';
    });

    // Section 2: Latest comment
    if (entry.latestComment) {
      elCommentMeta.style.display = 'flex';
      elCommentTime.textContent = entry.latestComment.createdOn || '';
      elCommentAuthor.textContent = entry.latestComment.createdBy ? `by ${entry.latestComment.createdBy}` : '';
      elCommentBody.textContent = entry.latestComment.text || 'Empty comment';
    } else {
      elCommentMeta.style.display = 'none';
      elCommentBody.textContent = 'No additional comments found for this case';
    }

    // Section 3: Draft — regenerate if active case changed
    const caseChanged = currentActiveSysId !== activeSysId;
    if (caseChanged || !userEditedDraft) {
      generateDraft(entry, activeSysId);
      userEditedDraft = false;
    }
    currentActiveSysId = activeSysId;
  }

  /**
   * Generate draft text from template and case data.
   */
  function generateDraft(entry) {
    chrome.storage.sync.get(['template'], (opts) => {
      const template = opts.template || getDefaultTemplatePopup();
      const draft = renderTemplatePopup(template, {
        number: entry.number || 'N/A',
        short_description: entry.title || 'N/A',
        comment_time: entry.latestComment?.createdOn || 'N/A',
        comment_text: entry.latestComment?.text || 'No comments available'
      });
      elDraftTextarea.value = draft;
    });
  }

  /**
   * Simple mustache-style template rendering (local copy for popup context).
   */
  function renderTemplatePopup(template, data) {
    return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
      return data[key] !== undefined ? data[key] : match;
    });
  }

  /**
   * Default template (local copy for popup context).
   */
  function getDefaultTemplatePopup() {
    return `[Auto-draft from Additional comments]

Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

\u2014 End auto-draft \u2014`;
  }

  /**
   * Show a status message in the status bar.
   */
  function showStatus(message, type) {
    elStatusBar.textContent = message;
    elStatusBar.className = 'status-bar' + (type ? ' ' + type : '');
    if (type) {
      setTimeout(() => {
        elStatusBar.textContent = '';
        elStatusBar.className = 'status-bar';
      }, 3000);
    }
  }

})();
