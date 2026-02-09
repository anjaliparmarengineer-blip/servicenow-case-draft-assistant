/**
 * utils.js — Shared helpers for ServiceNow Case Draft Assistant
 * Loaded in ISOLATED world before content.js
 */

/**
 * Recursively traverse shadow DOM to find the first element matching selector.
 * @param {string} selector - CSS selector
 * @param {Node} [root=document] - Starting node
 * @returns {Element|null}
 */
function deepQuerySelector(selector, root = document) {
  const el = root.querySelector(selector);
  if (el) return el;

  // Check shadow roots of all child elements
  const children = root.querySelectorAll('*');
  for (const child of children) {
    if (child.shadowRoot) {
      const found = deepQuerySelector(selector, child.shadowRoot);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Recursively traverse shadow DOM to find ALL elements matching selector.
 * @param {string} selector - CSS selector
 * @param {Node} [root=document] - Starting node
 * @returns {Element[]}
 */
function deepQuerySelectorAll(selector, root = document) {
  const results = [...root.querySelectorAll(selector)];

  const children = root.querySelectorAll('*');
  for (const child of children) {
    if (child.shadowRoot) {
      results.push(...deepQuerySelectorAll(selector, child.shadowRoot));
    }
  }
  return results;
}

/**
 * Convert HTML comment body to readable plain text.
 * - Converts <br> / <br/> to newlines
 * - Strips remaining HTML tags
 * - Decodes common HTML entities
 * @param {string} html
 * @returns {string}
 */
function cleanHtml(html) {
  if (!html) return '';
  let text = html;
  // <br> variants → newline
  text = text.replace(/<br\s*\/?>/gi, '\n');
  // <p> and </p> → newline
  text = text.replace(/<\/p>/gi, '\n');
  text = text.replace(/<p[^>]*>/gi, '');
  // Strip all remaining HTML tags
  text = text.replace(/<[^>]+>/g, '');
  // Decode common entities
  text = text.replace(/&amp;/g, '&');
  text = text.replace(/&lt;/g, '<');
  text = text.replace(/&gt;/g, '>');
  text = text.replace(/&quot;/g, '"');
  text = text.replace(/&#39;/g, "'");
  text = text.replace(/&nbsp;/g, ' ');
  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/**
 * Simple mustache-style template rendering.
 * Replaces {{key}} with values from the data object.
 * @param {string} template
 * @param {Object} data
 * @returns {string}
 */
function renderTemplate(template, data) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    return data[key] !== undefined ? data[key] : match;
  });
}

/**
 * Returns the default internal note draft template.
 * @returns {string}
 */
function getDefaultTemplate() {
  return `[Auto-draft from Additional comments]

Case: {{number}}
Title: {{short_description}}

Latest additional comment ({{comment_time}}):
{{comment_text}}

\u2014 End auto-draft \u2014`;
}

/**
 * Simple string hash for deduplication.
 * @param {string} str
 * @returns {string}
 */
function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + ch;
    hash |= 0; // Convert to 32-bit int
  }
  return hash.toString(36);
}
