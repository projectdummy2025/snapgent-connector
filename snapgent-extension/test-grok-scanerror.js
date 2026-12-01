// Quick Node regression test for providers/grok.js error detection
// (run: node test-grok-scanerror.js). Not shipped.
//
// The bug this guards: scanError() used to return ANY visible alert/toast text,
// so a leftover or unrelated banner reached the core as a "context limit" and
// killed a bootstrap Grok had actually accepted. Only text that NAMES a failure
// may be reported now, and composer chrome is ignored entirely.
const fs = require("fs");
const assert = require("assert");

const els = [];
let editor = null;

const el = (text, opts = {}) => ({
  isConnected: true,
  innerText: text,
  textContent: text,
  className: opts.className || "",
  getClientRects() { return opts.hidden ? [] : [{ width: 200, height: 20 }]; },
  closest(sel) {
    if (opts.composer && /form/.test(sel)) return { tagName: "FORM" };
    if (opts.inTurn && /user|assistant/.test(sel)) return { tagName: "DIV" };
    return null;
  },
});

global.document = {
  querySelector() { return null; },
  querySelectorAll(selector) {
    if (/role="alert"/.test(selector)) return els;
    if (selector.includes('contenteditable="true"')) return editor ? [editor] : [];
    return [];
  },
};
global.location = { pathname: "/" };
global.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
global.HTMLTextAreaElement = class {};
global.HTMLInputElement = class {};
global.InputEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };

const provider = new Function(
  fs.readFileSync(__dirname + "/providers/grok.js", "utf8") + "; return ZSProvider;"
)();

const makeEditor = () => ({
  isConnected: true,
  tagName: "DIV",
  textContent: "",
  closest() { return null; },
  getClientRects() { return [{ width: 300, height: 30 }]; },
  getAttribute() { return null; },
  setAttribute() {},
  removeAttribute() {},
  querySelector() { return null; },
  dispatchEvent() {},
  focus() {},
});

// 1. Benign toast/alert text must NOT be reported as an error.
editor = makeEditor();
els.length = 0;
els.push(el("Link copied to clipboard"));
els.push(el("Thought for 3s"));
assert.strictEqual(provider.scanError(), null, "benign alerts are not errors");

// 2. Composer chrome (hints/counters inside the form) is ignored even if it
//    happens to contain an error-looking word.
els.length = 0;
els.push(el("Limit your response to 1 paragraph", { composer: true }));
assert.strictEqual(provider.scanError(), null, "composer chrome is not an error");

// 3. Text inside a chat turn is model content, not a site error.
els.length = 0;
els.push(el("context limit reached in my example", { inTurn: true }));
assert.strictEqual(provider.scanError(), null, "model content is not a site error");

// 4. A real context-limit notice IS reported.
els.length = 0;
els.push(el("This conversation has reached its context limit. Start a new chat."));
const limit = provider.scanError();
assert.ok(limit && /context limit/i.test(limit), "real context limit is reported");
assert.ok(provider.isTooLongMsg(limit), "context limit text classifies as too-long");

// 5. Rate limits are reported (the core keeps waiting on them) and tagged busy.
els.length = 0;
els.push(el("You are sending too many requests. Rate limit, try again later."));
const busy = provider.scanError();
assert.ok(busy && provider.isBusyMsg(busy), "rate limit is busy, not a context limit");
assert.strictEqual(provider.isTooLongMsg(busy), false, "rate limit is not a context limit");

// 6. Composer missing is reported (caller classifies it as site_blocked).
editor = null;
els.length = 0;
assert.ok(/input box is not available/i.test(provider.scanError()), "missing composer is reported");

// ── core/main.js wiring (source-level: the IIFE needs a live page) ─────────
// Pins the fix that keeps ANY site surface from being reported as a context
// limit: the text is classified, a pre-send (stale) surface is ignored, and a
// fatal message must persist before it ends the turn.
const main = fs.readFileSync(__dirname + "/core/main.js", "utf8");
assert.ok(main.includes("captureErrorBaseline(); // snapshot stale site banners"),
  "send path snapshots the pre-existing site banners");
assert.ok(main.includes("const cls = classifySiteError(ctx);"),
  "scanError output is classified, not assumed to be a limit");
assert.ok(!main.includes('if (ctx) return { kind: "context_limit", detail: ctx };'),
  "a bare alert can no longer abort as a context limit");
assert.ok(main.includes("if (norm === errorBaseline)"),
  "a surface that predates the send is ignored");
assert.ok(main.includes("Date.now() - pendingSince >= 1200"),
  "a fatal surface must persist before ending the turn");
assert.ok(main.includes('site said: "${detail}"'),
  "the start banner quotes the site's own words");

console.log("grok scanError: PASS");
