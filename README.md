# ServiceNow Case Draft Assistant

A Chrome Extension (Manifest V3) that extracts case data from Bentley's ServiceNow CSM/FSM Workspace and helps draft internal notes.

## Features

- Intercepts GraphQL network calls to extract case title and latest Additional comment
- Tracks the active case across multiple open cases in the same tab
- Provides a popup UI showing case context, comments, and an editable draft
- One-click insertion of drafted notes into the Internal Notes composer
- Configurable draft template and debug mode via options page

## Installation

1. Open Chrome and navigate to `chrome://extensions/`
2. Enable **Developer mode** (toggle in the top-right corner)
3. Click **Load unpacked**
4. Select the `extension1` folder containing `manifest.json`
5. The extension icon appears in the toolbar — pin it for easy access

## Usage

1. Navigate to `https://bentleysystems.service-now.com` and open a case in the CSM/FSM Workspace
2. The extension automatically intercepts GraphQL calls and extracts:
   - Case number and title (`short_description`)
   - Latest Additional comment from the timeline
3. Click the extension icon to open the popup:
   - **Section 1**: Active case number, title, and sys_id (debug mode)
   - **Section 2**: Latest Additional comment with timestamp and author
   - **Section 3**: Editable draft pre-filled from the configured template
   - **Section 4**: Action buttons
4. Click **Insert into Internal Notes** to inject the draft into the work notes composer
5. Click **Copy Draft** to copy to clipboard
6. Use the floating **Draft Internal Note** button on the page for quick insertion

## Configuration

Right-click the extension icon > **Options**, or go to `chrome://extensions` > SN Case Draft Assistant > Details > Extension options.

### Available Settings

| Setting | Description | Default |
|---------|-------------|---------|
| Draft Template | Mustache-style template for the internal note draft | See below |
| Journal Field Name | The timeline journal field to match | `comments` |
| Debug Mode | Shows sys_id in popup, logs to console | Off |

### Template Placeholders

| Placeholder | Value |
|------------|-------|
| `{{number}}` | Case number (e.g., CS0559328) |
| `{{short_description}}` | Case title |
| `{{comment_time}}` | Timestamp of latest Additional comment |
| `{{comment_text}}` | Body of latest Additional comment |

### Default Template

```
[Auto-draft from Additional comments]

Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

— End auto-draft —
```

## Architecture

```
Page Context (MAIN world)     Isolated World          Service Worker         Popup
+------------------+     +-------------------+     +----------------+    +-----------+
| page-hook.js     |---->| content.js        |---->| background.js  |<-->| popup.js  |
| - hooks fetch    |     | - case store      |     | - persists     |    | - displays|
| - parses GraphQL |     | - active sysId    |     | - relays msgs  |    | - actions |
| - postMessage()  |     | - injects UI btn  |     |                |    |           |
+------------------+     +-------------------+     +----------------+    +-----------+
```

### Data Flow

1. **page-hook.js** (MAIN world) intercepts `window.fetch` for `/api/now/graphql`
2. Parses request/response to extract case data from 3 operation types:
   - **Timeline ops**: latest Additional comment (`journalEntry` where `fieldName === "comments"`)
   - **AgentAssist ops**: title from `variables.form.serialized` (fallback source)
   - **Record/form ops**: title from fields array with `name`/`value` pattern (preferred source)
3. Posts extracted data via `window.postMessage` to content script
4. **content.js** (ISOLATED world) stores data per sysId, resolves active case, forwards to background
5. **background.js** (service worker) persists state in `chrome.storage.session`, relays to popup
6. **popup.js** renders UI and handles user actions

### File Overview

| File | Purpose |
|------|---------|
| `manifest.json` | MV3 manifest with dual content scripts, permissions |
| `utils.js` | Shared helpers (shadow DOM traversal, HTML cleaning, templates) |
| `page-hook.js` | MAIN world fetch interceptor |
| `content.js` | ISOLATED world state manager + UI injector |
| `background.js` | Service worker for persistence and message routing |
| `popup.html/css/js` | Extension popup UI |
| `options.html/js` | Configuration page |

## Troubleshooting

### Extension shows "Not detected yet"
- Make sure you are on `bentleysystems.service-now.com`
- Open a case in the CSM/FSM Workspace (not classic UI)
- The extension needs GraphQL calls to fire — navigate into a case or switch between cases

### Title shows "Waiting for title..."
- Title extraction depends on record/form or AgentAssist GraphQL operations
- Try switching away from and back to the case to trigger a fresh data load
- If the issue persists, the GraphQL response format may have changed

### "Insert into Internal Notes" does nothing
- Make sure the Activity section is visible on the case page
- The extension looks for textareas and contenteditable elements in the activity area
- Try clicking the "Internal notes" or "Work notes" tab first, then click Insert

### Floating button disappears
- The extension uses a MutationObserver to re-inject it
- If ServiceNow aggressive DOM cleanup removes it, it should reappear within seconds

### Debug mode
- Enable in Options to see sys_id in the popup and detailed logs in the browser console
- Open DevTools (F12) on the ServiceNow tab to see `[SN-Case-Ext]` prefixed log entries

## Known Limitations

- **Domain**: Hardcoded to `bentleysystems.service-now.com` — edit `manifest.json` to add other instances
- **No auto-submit**: The extension only inserts text; the user must click Submit
- **Shadow DOM**: The deep query selector traverses open shadow roots only; closed shadow roots cannot be accessed
- **Service worker idle**: Chrome may suspend the service worker; state is restored from `chrome.storage.session`
- **Template**: Only simple `{{key}}` placeholders are supported (no conditionals or loops)
