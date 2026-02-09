/**
 * options.js — Options page logic
 * Reads/writes user preferences to chrome.storage.sync.
 */
(function () {
  'use strict';

  const elTemplate = document.getElementById('template');
  const elJournalFieldName = document.getElementById('journalFieldName');
  const elDebugMode = document.getElementById('debugMode');
  const elBtnSave = document.getElementById('btn-save');
  const elBtnReset = document.getElementById('btn-reset');
  const elStatus = document.getElementById('status');

  const DEFAULT_TEMPLATE = `[Auto-draft from Additional comments]

Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

\u2014 End auto-draft \u2014`;

  // --- Load saved options ---
  chrome.storage.sync.get(['template', 'debugMode', 'journalFieldName'], (opts) => {
    elTemplate.value = opts.template || DEFAULT_TEMPLATE;
    elJournalFieldName.value = opts.journalFieldName || 'comments';
    elDebugMode.checked = opts.debugMode || false;
  });

  // --- Save ---
  elBtnSave.addEventListener('click', () => {
    const template = elTemplate.value.trim();
    const journalFieldName = elJournalFieldName.value.trim() || 'comments';
    const debugMode = elDebugMode.checked;

    chrome.storage.sync.set({ template, journalFieldName, debugMode }, () => {
      showStatus('Options saved.', 'success');
    });
  });

  // --- Reset to defaults ---
  elBtnReset.addEventListener('click', () => {
    elTemplate.value = DEFAULT_TEMPLATE;
    elJournalFieldName.value = 'comments';
    elDebugMode.checked = false;

    chrome.storage.sync.set({
      template: DEFAULT_TEMPLATE,
      journalFieldName: 'comments',
      debugMode: false
    }, () => {
      showStatus('Reset to defaults.', 'success');
    });
  });

  function showStatus(message, type) {
    elStatus.textContent = message;
    elStatus.className = 'status' + (type ? ' ' + type : '');
    setTimeout(() => {
      elStatus.textContent = '';
      elStatus.className = 'status';
    }, 3000);
  }

})();
