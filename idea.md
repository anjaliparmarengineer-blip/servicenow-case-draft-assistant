# ServiceNow Workspace Chrome Extension — Extract Case Title + Latest Additional Comment, Draft Internal Note

You are Claude Code acting as a senior Chrome Extension engineer + ServiceNow (Next Experience / Configurable Workspace) expert. Build a production-grade Chrome Extension (Manifest V3) that runs on our ServiceNow instance and reliably extracts:

1) **Case title** (ServiceNow field: `short_description`)  
2) **Latest “Additional comments”** (journal field: `comments`)  

for the **currently opened case** inside ServiceNow **CSM/FSM Workspace** (Next Experience UI, heavy Shadow DOM).

Then the extension must help the user create an **internal note** from the latest additional comment:
- Transform the text (basic templating/formatting)
- Present it to the user
- Offer a one-click action to **insert it into the internal note / work notes composer** in the Activity section so the user can submit

We do **not** have direct access to ServiceNow REST APIs from backend systems; we must operate from the browser context. However, the UI itself performs GraphQL calls (to `/api/now/graphql`), and the extension is allowed to observe those calls in the page context and use the same UI mechanisms.

This prompt includes all known observations and constraints from prior investigation.

---

## Context & Observations

### Environment
- ServiceNow: **CSM/FSM Workspace** (Next Experience UI)
- Multiple tickets/cases can be opened (within the same browser tab) and user can switch between them; the extension must always identify the **active case** correctly.
- DOM scraping is fragile due to:
  - Shadow DOM
  - Dynamic / virtualized lists
  - Minimal server-side HTML; the real content is rendered client-side

### Reliable identifiers
- The active record has a unique `sysId` (e.g., `b8987698877c3a105bea87380cbb35b8`)
- Case number appears as `CS0559328` etc, but `sysId` is the best anchor.

### Network calls available (GraphQL)
We observed calls to:
- `https://<instance>.service-now.com/api/now/graphql`

#### A) Timeline query (good for Additional comments)
We captured a GraphQL operation similar to:
- `operationName: snComponentWorkspaceTimeline`
- variables include:
  - `input.table: "sn_customerservice_case"`
  - `input.sysId: "<caseSysId>"`
- Response includes timeline entries with journal items:
  - `entries[].journalEntry.fieldName` (e.g., `"comments"`)
  - `entries[].journalEntry.newValue` contains the comment body
  - `sysCreatedOn` / `sysCreatedOnAdjusted` timestamps

This is the **best** source for latest Additional comments.

#### B) AgentAssist query (not good for response title, but request contains short_description)
We also observed:
- `operationName: nowAgentAssist`
- Response `results[].title` refers to **search results**, not the case title.
- BUT the **request variables** include:
  - `formSysID` = `<caseSysId>`
  - `form` = JSON string containing `serialized` parameters including:
    - `sn_customerservice_case.short_description=<encoded title>`
    - `sn_customerservice_case.number=CSxxxx`

So: title can be extracted from the **request payload** as a fallback.

> Important: AgentAssist may not always fire; therefore, title extraction must be robust and preferably sourced from a “record/form fields” GraphQL call if available. If not available, use AgentAssist request parsing fallback.

---

## Goals / Requirements

### Functional Requirements
1. **Detect active case** reliably (prefer `sysId`).
2. Extract **title** = `short_description`.
3. Extract **latest Additional comment** (journal field `comments`):
   - Must always pick the most recent by timestamp.
4. Provide UI:
   - A small extension UI (popup) showing:
     - Active Case Number
     - Title
     - Latest Additional Comment
     - Derived “Internal Note Draft”
   - A page-injected UI button near the Activity composer (preferably):
     - “Create internal note from latest additional comment”
     - When clicked:
       - Insert draft into internal note field (work notes) in the Activity input editor.
       - Optionally switch to “Internal notes” tab if available.
       - DO NOT auto-submit unless user confirms/clicks submit.

### Robustness Requirements
- Must handle multiple open cases in same tab; avoid mixing data:
  - Maintain per-`sysId` state.
  - Update “active case” based on current visible record context and/or the most recent relevant network traffic.
- Must not break ServiceNow UI:
  - Network interception must be passive (observe only).
  - Use `fetch` cloning safely.
- Must handle Shadow DOM:
  - Use resilient selectors; support traversing shadow roots.
- Must handle cases where:
  - Timeline call arrives before title call.
  - Title call arrives before timeline call.
  - Title call never arrives (fallback to DOM heuristics if needed).
- Avoid infinite loops:
  - If extension triggers internal note posting, it may cause more timeline updates; keep a dedupe key.

### Security / Privacy
- Do not exfiltrate data.
- Store only minimal data locally (memory + optional chrome.storage with short TTL).
- Restrict host permissions to the ServiceNow domain(s) only.

---

## Implementation Plan (MV3)

### Architecture (Recommended)
- **content_script**: runs on ServiceNow pages; injects UI; communicates with background/service worker; receives extracted case data.
- **page_world script injection**: must run in the page context to wrap `window.fetch` and (optionally) XHR to observe GraphQL traffic and read response bodies.
- **background service worker**: optional; handles persistent storage, extension action popup data, and messaging.

### Data Flow
1. Inject `page-hook.js` into the page (MAIN world).
2. Hook `window.fetch`:
   - If URL contains `/api/now/graphql`
   - Parse request body JSON (may be an array for batched operations)
   - Capture operationName + variables
   - Clone response and parse JSON
3. For each operation:
   - If timeline op:
     - Extract `sysId`, table, and latest Additional comment from response.
   - If record/form op (if discovered):
     - Extract `short_description` and number.
   - Else if AgentAssist op:
     - Extract `short_description` from request `variables.form` (serialized string)
4. Post extracted data to content script via `window.postMessage`.
5. Content script maintains:
   - `caseStore[sysId] = { number, title, latestAdditionalComment, lastUpdated }`
   - `activeSysId` (see “Active case detection”)
6. Inject UI controls and extension popup reflects current active case.

---

## Active Case Detection Strategy (Must Be Correct)

Because multiple cases may be open, use a layered approach:

### Primary (best): derive `activeSysId` from UI route/state if accessible
- Attempt to read record sysId from:
  - URL / route payload state
  - Any global variable that indicates current record (e.g., workspace routing context)
- In Next Experience, the HTML contains `window.__initialRoutePayload` but it may be `classic` route sometimes; it is not sufficient alone.

### Secondary (very reliable in practice): infer active from most recent “record-scoped” GraphQL operations
- Most GraphQL operations include sysId in variables:
  - timeline: `variables.input.sysId`
  - agentassist: `variables.formSysID`
- When the user switches active case, the UI typically fires timeline/record queries for that case.
- Maintain `lastSeenBySysId[sysId] = timestamp` whenever these operations occur.
- Set `activeSysId` to the sysId with the most recent record-scoped activity within a short window (e.g. last 2–5 seconds), unless user explicitly selected a different case via DOM detection.

### Tertiary: DOM heuristic fallback
If network signals are not available, attempt:
- Find an element that displays the case number in the header area (selected tab or record heading).
- Use robust deep query through shadow DOM:
  - look for visible text matching `/\bCS\d{7}\b/`
  - then correlate to `caseStore` by number
This is fallback only.

---

## Extraction Logic Details

### A) Latest Additional Comment from timeline response
- Identify timeline response shape:
  - `now.resolutionShaperTimeline.timeLineData.entries[]`
- For each entry:
  - If `entry.journalEntry` exists:
    - `entry.journalEntry.fieldName` equals `"comments"` (Additional comments)
    - (Some instances may use other labels; but our capture showed Additional comments present in timeline.)
- Select latest:
  - Use `entry.sysCreatedOnAdjusted` if present else `sysCreatedOn`
  - Compare as datetime strings; parse safely.
- Extract:
  - `commentText = journalEntry.newValue` (may be HTML)
- Clean up:
  - convert `<br>` to newline
  - strip remaining HTML tags (optional; keep a “raw HTML” version too)

### B) Title from AgentAssist request (fallback)
- Detect operationName `"nowAgentAssist"`.
- Read `variables.form` (JSON string), then:
  - parse JSON; access `.serialized` string
  - decode URL-encoded parameters
  - extract `sn_customerservice_case.short_description`
  - also extract `sn_customerservice_case.number` if present
- Ensure mapping:
  - use `variables.formSysID` as sysId key.

### C) Prefer “record/form fields” query if present
During development, inspect GraphQL operations; implement pattern-based detection:
- Look for an operation that returns record fields for `sn_customerservice_case`
- Often returns a list of fields with `name`, `value`, `displayValue`
- If found, extract:
  - number
  - short_description
Use this as **primary** source for title if available.

---

## UI / User Experience

### Extension Popup (chrome.action)
- Shows active case summary:
  - Number
  - Title (short_description)
  - Latest Additional comment (preview + full expandable)
  - “Draft internal note” text area (editable)
- Buttons:
  - “Insert into Internal Notes”
  - “Copy Draft”

### In-Page Button
Inject a small unobtrusive button into the ServiceNow Activity area:
- Label: “Draft internal note”
- On click:
  1) Ensure active case identified.
  2) Generate draft from latest Additional comment.
  3) Insert into internal note composer input.
  4) Focus the input so user can review.
  5) Do NOT auto-submit by default.

### Draft transformation
Define a default template (configurable):
- Example:

[Auto-draft from Additional comments]
Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

— End auto-draft —


Include an options page to customize template strings and whether HTML is preserved.

---

## Handling Shadow DOM (must work)
Implement robust “deep query” utilities:
- `deepQuerySelector(selector)` and `deepQuerySelectorAll(selector)` that traverse:
  - document
  - shadow roots offering open mode
- Provide fallback strategies:
  - locate Activity composer by role/aria-label
  - locate “Internal notes” tab/button if present

---

## Avoiding “Paste Disabled” in Console Issue
This is unrelated to extension; sometimes browsers block pasting in console for security (“allow pasting”). The extension must not rely on console usage.

---

## Technical Deliverables

### 1) Manifest V3
- Permissions:
  - `scripting`
  - `storage`
  - `activeTab`
- Host permissions:
  - `https://bentleysystems.service-now.com/*` (or configurable)
- Content scripts:
  - matches above host
  - run_at: document_start (for early injection), but careful not to break page

### 2) Files
- `manifest.json`
- `content.js` (content script)
- `page-hook.js` (injected into MAIN world)
- `ui.js` (optional, in-page UI logic)
- `popup.html`, `popup.js`, `popup.css`
- `options.html`, `options.js`
- `background.js` (service worker)
- `utils.js` (shared helpers)

### 3) Messaging
- `page-hook.js` -> `content.js`: `window.postMessage({ source: 'sn-ext', type, payload }, '*')`
- `content.js` -> background/popup: `chrome.runtime.sendMessage`
- Use a structured schema and version it.

---

## Required Behaviors & Edge Cases

1) **Batched GraphQL**: request body may be an array of operations. Must iterate.
2) **Response cloning**: use `const cloned = res.clone(); await cloned.json();` safely, and don’t consume original stream.
3) **Large responses**: avoid logging full payload; extract minimal fields.
4) **Dedupe**: timeline entries can repeat; dedupe on `journalEntry.sysId` or `(sysCreatedOn + newValue hash)`.
5) **Case switching**: update `activeSysId` based on most recent record-scoped GraphQL within time window.
6) **No title available**: show “Title not available yet” and keep listening.
7) **No additional comments**: show “No additional comments found”.
8) **Permissions**: do not use `webRequest` responseBody (MV3 limitations). Use in-page hook or chrome.debugger (avoid unless necessary). Prefer in-page hook.

---

## Implementation Details (Concrete Guidance)

### Hooking fetch (page context)
Pseudo-approach:
- Save original fetch
- Override window.fetch = async (...args) => { … }
- Determine request URL
- If graphql:
  - read request body (string)
  - parse JSON: either array or object
  - call original fetch
  - clone response; parse JSON
  - For each op in request, match with response item index (batch order)
  - Extract sysId/title/comment accordingly
  - postMessage extracted minimal data

### Timeline extraction function
Input: graphqlResponseItem
Output: `{ sysId, table, latestAdditionalComment: { text, html, createdOn, createdBy, journalSysId } }`

### Title extraction function
Primary:
- detect record/form response and read `short_description`
Fallback:
- AgentAssist request parsing:
  - `variables.form` JSON parse
  - read `.serialized`
  - parse as querystring key-value pairs
  - decode and extract `sn_customerservice_case.short_description`

### Insert into internal note composer
Because DOM is complex:
- Create a robust locator:
  1) find Activity container region by visible labels or aria
  2) find composer input (textarea/contenteditable)
  3) optionally switch to internal notes tab
- Insert text:
  - if textarea: set value + dispatch input/change events
  - if contenteditable: set innerText / execCommand insertText + dispatch input

---

## Testing Plan

### Local dev setup
- Load unpacked extension
- Navigate to a case in CSM/FSM workspace
- Verify popup shows:
  - number (if available)
  - title once extracted
  - latest additional comment once extracted
- Open multiple cases; switch between them:
  - active case in popup updates correctly
  - insert drafts into the correct case’s internal note composer

### Logging
- Provide a debug toggle in options.
- When enabled, log:
  - observed graphql operation names
  - extracted sysId/number/title presence
  - timeline comment extraction summary (count, latest timestamp)

---

## Output Expectations from Claude Code
Produce the full extension codebase with:
- Clean structure
- Inline comments where important
- Production-quality event handling and dedupe
- Robust shadow DOM traversal utilities
- README with install + usage + troubleshooting

---

## Acceptance Criteria
- On an open case:
  - title (short_description) and latest additional comment are displayed correctly.
- With 2–3 cases open and switching:
  - extension always identifies the active case correctly and drafts for that case.
- “Insert internal note draft” populates internal note composer reliably without breaking the page.
- No excessive CPU usage; no infinite loops; no UI breakage.
- Works after reload and across navigation within ServiceNow workspace.

---

## Notes / Constraints
- Do not hardcode field names beyond:
  - `sn_customerservice_case.short_description`
  - timeline journal `fieldName: "comments"`
- Allow configuration for:
  - host domain
  - journal field names (comments/work_notes) if instance differs
  - draft template

---

## Start Here
Implement the base extension with:
1) fetch hook + parsing + message pipeline
2) data store + active sysId resolver
3) popup UI
4) in-page “Draft internal note” button with insertion logic

Then refine selectors, edge cases, and configuration.

## Popup UI Specification (MANDATORY)

The Chrome extension **MUST** include a popup UI (opened via the extension icon) that clearly displays the extracted data so users can verify correctness before inserting anything into ServiceNow.

This popup is the **source of truth** for:
- Which case is considered “active”
- What title (short_description) was extracted
- What the latest Additional comment is
- What internal note draft will be inserted

### Popup Layout (Required Fields)

#### Section 1: Active Case Context
Display the following fields prominently at the top:

- **Case Number**
  - Example: `CS0559328`
  - If unavailable, display: `Not detected yet`

- **Case Title (short_description)**
  - Example: `Iray mode exprot time duration`
  - If unavailable, display: `Waiting for title…`
  - This must **NOT** come from AgentAssist response search result titles.
  - It must come from:
    1) record/form GraphQL response (preferred), or
    2) AgentAssist request payload (`variables.form.serialized`) fallback.

- **Case sys_id** (debug-only, optional toggle)
  - Example: `b8987698877c3a105bea87380cbb35b8`

---

#### Section 2: Latest Additional Comment
Show the **most recent journal entry** where:

- `journalEntry.fieldName === "comments"`

Display:
- **Timestamp** (use `sysCreatedOnAdjusted` if available)
- **Author** (if present in response)
- **Comment Body**
  - Rendered as readable text
  - Preserve line breaks
  - Strip unsafe HTML (or provide a “View raw HTML” toggle)

If no additional comments are found:
- Display: `No Additional comments found for this case`

---

#### Section 3: Internal Note Draft (Editable)
Provide an **editable textarea** pre-filled using the configured template.

Default template example:
[Auto-draft from Additional comments]

Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

— End auto-draft —


Rules:
- User MUST be able to edit this text before insertion
- This draft must be regenerated when:
  - Active case changes
  - New Additional comment is detected

---

#### Section 4: Actions
Provide the following buttons:

1) **Insert into Internal Notes**
   - Inserts the draft text into the ServiceNow **Internal Notes / Work Notes** input
   - Focuses the input so the user can review and submit
   - MUST NOT auto-submit the form

2) **Copy Draft**
   - Copies the draft text to clipboard

3) *(Optional, debug)* **Refresh from Page**
   - Forces re-evaluation of active case and data

---

### Popup Behavior Rules (Strict)

- The popup must always reflect the **currently active case**, not just the last seen case.
- If multiple cases are open:
  - Popup content must change when the active case changes.
- The popup must **never mix data between cases**.
- If required data is missing:
  - Show a clear placeholder (`Waiting for timeline…`, `Waiting for title…`)
  - Do NOT show stale data from another case.

---

### Data Flow Requirements (Non-Negotiable)

- Popup must receive data from the content script / background via messaging.
- Popup must **not** scrape the DOM directly.
- All displayed data must be traceable to:
  - GraphQL timeline response (for Additional comments)
  - GraphQL record/form response OR AgentAssist request payload (for title)

---

### UX / Visual Guidelines
- Keep layout compact and readable
- Use monospace or highlighted blocks for long text
- Make it obvious which case the data belongs to
- Prioritize correctness and clarity over styling

---

### Acceptance Criteria (Popup)
- User can open popup and immediately confirm:
  - “Yes, this is the correct case”
  - “Yes, this is the correct title”
  - “Yes, this is the latest Additional comment”
- User can safely insert an internal note knowing it targets the correct case.

Failure to implement this popup exactly as specified is considered **incomplete functionality**.
