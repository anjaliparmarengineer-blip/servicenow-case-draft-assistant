/**
 * background.js — Service Worker
 * Persists case state in chrome.storage.session, relays messages between content ↔ popup.
 */

// In-memory state cache
let stateCache = {
  caseStore: {},
  activeSysId: null
};

// Restore from session storage on startup
chrome.storage.session.get(['caseState'], (result) => {
  if (result.caseState) {
    stateCache = result.caseState;
  }
});

// Set default options on install
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get(['template', 'debugMode', 'journalFieldName'], (existing) => {
    const defaults = {};
    if (!existing.template) {
      defaults.template = getDefaultTemplateBackground();
    }
    if (existing.debugMode === undefined) {
      defaults.debugMode = false;
    }
    if (!existing.journalFieldName) {
      defaults.journalFieldName = 'comments';
    }
    if (Object.keys(defaults).length > 0) {
      chrome.storage.sync.set(defaults);
    }
  });
});

/**
 * Message handler — routes messages between content script and popup.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {

    // Content script updates case store
    case 'CASE_STORE_UPDATE': {
      stateCache = {
        caseStore: msg.payload.caseStore || {},
        activeSysId: msg.payload.activeSysId || null
      };
      // Persist to session storage
      chrome.storage.session.set({ caseState: stateCache });
      // Broadcast to any open popup
      chrome.runtime.sendMessage({
        type: 'STATE_UPDATED',
        payload: stateCache
      }).catch(() => {}); // popup may not be open
      sendResponse({ success: true });
      break;
    }

    // Popup requests current state
    case 'POPUP_GET_STATE': {
      sendResponse(stateCache);
      break;
    }

    // Popup requests draft insertion into the page
    case 'POPUP_INSERT_DRAFT': {
      const tabId = msg.tabId;
      if (tabId) {
        chrome.tabs.sendMessage(tabId, {
          type: 'INSERT_DRAFT',
          payload: { text: msg.payload?.text || '' }
        }).catch(() => {});
      } else {
        // Try active tab
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          if (tabs[0]?.id) {
            chrome.tabs.sendMessage(tabs[0].id, {
              type: 'INSERT_DRAFT',
              payload: { text: msg.payload?.text || '' }
            }).catch(() => {});
          }
        });
      }
      sendResponse({ success: true });
      break;
    }

    // Popup requests refresh
    case 'POPUP_REFRESH': {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]?.id) {
          chrome.tabs.sendMessage(tabs[0].id, { type: 'REFRESH_REQUEST' }, (response) => {
            // After content script refreshes, get updated state
            if (response) {
              chrome.tabs.sendMessage(tabs[0].id, { type: 'GET_ACTIVE_STATE' }, (state) => {
                if (state) {
                  stateCache = {
                    caseStore: state.caseStore || {},
                    activeSysId: state.activeSysId || null
                  };
                  chrome.storage.session.set({ caseState: stateCache });
                }
              });
            }
          });
        }
      });
      sendResponse({ success: true });
      break;
    }

    default:
      sendResponse({ error: 'Unknown message type' });
  }

  return true; // keep channel open for async responses
});

/**
 * Default template (duplicated here since utils.js is not loaded in SW context).
 */
function getDefaultTemplateBackground() {
  return `[Auto-draft from Additional comments]

Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

\u2014 End auto-draft \u2014`;
}
