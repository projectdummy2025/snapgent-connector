// Quick Node regression test for providers/meta.js (run: node test-meta.js).
// Not shipped.
const fs = require("fs");
const assert = require("assert");

class StubTextArea {}
Object.defineProperty(StubTextArea.prototype, "value", {
  get() { return this._value || ""; },
  set(value) { this._value = String(value); },
});
class StubInput {}
Object.defineProperty(StubInput.prototype, "value", {
  get() { return this._value || ""; },
  set(value) { this._value = String(value); },
});

global.window = { HTMLTextAreaElement: StubTextArea, HTMLInputElement: StubInput };
global.HTMLTextAreaElement = StubTextArea;
global.HTMLInputElement = StubInput;
global.Event = class { constructor(type, options) { this.type = type; Object.assign(this, options); } };
global.KeyboardEvent = class extends global.Event {};
global.InputEvent = class extends global.Event {};
global.MouseEvent = class extends global.Event {};
global.PointerEvent = class extends global.Event {};

let sendClicks = 0;
let enterDispatches = 0;

const editor = Object.assign(new StubTextArea(), {
  tagName: "TEXTAREA",
  offsetParent: {},
  attrs: {},
  focus() {},
  closest() { return null; },
  querySelector() { return null; },
  setAttribute(name, value) { this.attrs[name] = value; },
  removeAttribute(name) { delete this.attrs[name]; },
  getAttribute(name) { return this.attrs[name] ?? null; },
  dispatchEvent() {},
  getClientRects() { return [{ width: 300, height: 30 }]; },
});
const visibleEditor = {
  tagName: "DIV",
  offsetParent: {},
  attrs: {},
  textContent: "",
  focus() {},
  closest() { return null; },
  querySelector() { return null; },
  getClientRects() { return [{ width: 300, height: 30 }]; },
  setAttribute(name, value) { this.attrs[name] = value; },
  removeAttribute(name) { delete this.attrs[name]; },
  getAttribute(name) { return this.attrs[name] ?? null; },
  dispatchEvent(ev) {
    if (ev && ev.key === "Enter") enterDispatches++;
  },
};
let stopButton = null;
const sendButton = {
  tagName: "BUTTON",
  attrs: { "aria-label": "Send" },
  offsetParent: {},
  disabled: false,
  getAttribute(name) { return this.attrs[name] ?? null; },
  focus() {},
  click() {
    sendClicks++;
    // Simulate Meta accepting the prompt and switching to its generation control
    // while the hidden textarea still retains the submitted value.
    this.offsetParent = null;
    stopButton = {
      tagName: "BUTTON",
      attrs: { "aria-label": "Stop generating" },
      offsetParent: {},
      getAttribute(name) { return this.attrs[name] ?? null; },
      getClientRects() { return [{ width: 30, height: 30 }]; },
      click() {},
    };
  },
  getClientRects() { return this.offsetParent ? [{ width: 30, height: 30 }] : []; },
};

global.document = {
  querySelector() { return null; },
  querySelectorAll(selector) {
    if (selector.includes("composer-input")) return [editor, visibleEditor];
    if (selector.toLowerCase().includes("send")) return sendButton.offsetParent ? [sendButton] : [];
    if (selector.toLowerCase().includes("stop")) return stopButton ? [stopButton] : [];
    return [];
  },
};
global.location = { pathname: "/" };

const provider = new Function(
  fs.readFileSync(__dirname + "/providers/meta.js", "utf8") + "; return ZSProvider;"
)();

(async () => {
  provider.setInputLock(true);
  assert.strictEqual(editor.getAttribute("readonly"), null, "hidden controlled textarea stays writable");

  sendClicks = 0;
  enterDispatches = 0;
  await provider.typeAndSend("startup prompt");

  assert.strictEqual(editor.value, "startup prompt", "Meta may retain the submitted mirror value");
  assert.ok(stopButton, "Meta exposes its generation control");
  assert.strictEqual(sendClicks, 1, "send button clicked exactly once");
  assert.strictEqual(enterDispatches, 0, "fallback Enter was not triggered when send button succeeded");
  provider.setInputLock(false);

  // Regression test: click succeeds but confirmation is delayed beyond 1.5 seconds.
  // Prompt must be sent only once (no duplicate Enter dispatch during the wait).
  sendClicks = 0;
  enterDispatches = 0;
  stopButton = null;
  sendButton.offsetParent = {};
  sendButton.click = () => {
    sendClicks++;
    // Confirmation arrives after 1800ms (beyond the earlier 1.5s window)
    setTimeout(() => {
      sendButton.offsetParent = null;
      stopButton = {
        tagName: "BUTTON",
        attrs: { "aria-label": "Stop generating" },
        offsetParent: {},
        getAttribute(name) { return this.attrs[name] ?? null; },
        getClientRects() { return [{ width: 30, height: 30 }]; },
        click() {},
      };
    }, 1800);
  };
  visibleEditor.textContent = "delayed prompt";
  await provider.typeAndSend("delayed prompt");
  assert.strictEqual(sendClicks, 1, "send button clicked exactly once for delayed confirmation");
  assert.strictEqual(enterDispatches, 0, "fallback Enter was not triggered while waiting for delayed confirmation");
  assert.ok(stopButton, "delayed submission succeeded");

  // Test fallback: button click is known to have failed (throws an error), so fallback Enter is used
  sendClicks = 0;
  enterDispatches = 0;
  stopButton = null;
  sendButton.offsetParent = {};
  sendButton.click = () => {
    sendClicks++;
    throw new Error("send button click failed in DOM");
  };
  visibleEditor.textContent = "fallback prompt";
  visibleEditor.dispatchEvent = (ev) => {
    if (ev && ev.type === "keydown" && ev.key === "Enter") {
      enterDispatches++;
      // Simulate Enter successfully starting generation
      stopButton = {
        tagName: "BUTTON",
        attrs: { "aria-label": "Stop generating" },
        offsetParent: {},
        getAttribute(name) { return this.attrs[name] ?? null; },
        getClientRects() { return [{ width: 30, height: 30 }]; },
        click() {},
      };
    }
  };
  await provider.typeAndSend("fallback prompt");
  assert.strictEqual(sendClicks, 1, "send button was attempted first and threw");
  assert.strictEqual(enterDispatches, 1, "fallback Enter was triggered exactly once after click failed");
  assert.ok(stopButton, "fallback submission succeeded");

  // Restore sendButton.click
  sendButton.click = function () {
    sendClicks++;
    this.offsetParent = null;
    stopButton = {
      tagName: "BUTTON",
      attrs: { "aria-label": "Stop generating" },
      offsetParent: {},
      getAttribute(name) { return this.attrs[name] ?? null; },
      getClientRects() { return [{ width: 30, height: 30 }]; },
      click() {},
    };
  };

  const input = Object.assign(new StubInput(), {
    tagName: "INPUT",
    offsetParent: {},
    attrs: {},
    focus() {},
    closest() { return null; },
    getClientRects() { return [{ width: 200, height: 30 }]; },
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; },
    getAttribute(name) { return this.attrs[name] ?? null; },
    dispatchEvent() {},
  });
  global.document.querySelectorAll = (selector) => {
    if (selector.includes("input[aria-label=\"Ask Meta AI\"]") || selector.toLowerCase().includes("meta ai") || selector.includes("input")) return [input];
    if (selector.toLowerCase().includes("send")) return sendButton.offsetParent ? [sendButton] : [];
    if (selector.toLowerCase().includes("stop")) return stopButton ? [stopButton] : [];
    return [];
  };
  stopButton = null;
  sendButton.offsetParent = {};
  sendButton.attrs["aria-label"] = "Send";
  input.value = "";
  sendClicks = 0;
  enterDispatches = 0;
  provider.setInputLock(true);
  assert.strictEqual(provider.getEditor(), input, "current Meta input is detected");
  await provider.typeAndSend("current composer prompt");
  assert.strictEqual(input.value, "current composer prompt", "current input value can be submitted");
  assert.strictEqual(sendClicks, 1, "input path also triggers send exactly once");
  provider.setInputLock(false);

  console.log("PASS Meta send is accepted when generation starts before the mirror textarea clears");
  console.log("PASS single submission path is used with fallback only when click fails");
  console.log("PASS delayed confirmation beyond 1.5s does not dispatch duplicate Enter");
  console.log("PASS current Meta AI input and aria-labelled Send/Stop controls are supported");

  // ── Thinking / Reasoning Mode & JSON Code Block Tests ───────────────────────
  const ZSParse = new Function(
    fs.readFileSync(__dirname + "/core/parser.js", "utf8") + "; return ZSParse;"
  )();

  function mkTxt(val) {
    return { nodeType: 3, nodeValue: val, textContent: val, childNodes: [] };
  }
  function mkEl(tag, opts, children) {
    const o = opts || {};
    const classes = (o.class || "").split(/\s+/).filter(Boolean);
    const attrs = o.attrs || {};
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      classList: {
        contains: (c) => classes.includes(c),
        add: (c) => { if (!classes.includes(c)) classes.push(c); },
        remove: (c) => { const idx = classes.indexOf(c); if (idx >= 0) classes.splice(idx, 1); },
      },
      get className() { return classes.join(" "); },
      getAttribute: (n) => (n in attrs ? attrs[n] : null),
      setAttribute: (n, v) => { attrs[n] = String(v); },
      get textContent() {
        return (this.childNodes || []).map((c) => c.textContent || c.nodeValue || "").join("");
      },
      set textContent(v) {
        this.childNodes = [mkTxt(v)];
      },
      get children() {
        return (this.childNodes || []).filter((c) => c.nodeType === 1);
      },
      matches: (sel) => {
        return sel.split(",").some((part) => {
          const s = part.trim();
          if (/^[a-z][\w-]*$/i.test(s)) return tag.toUpperCase() === s.toUpperCase();
          if (s.startsWith(".") && classes.includes(s.slice(1))) return true;
          const attrM = /^\[([a-zA-Z0-9_-]+)(?:([*^$]?=)["']?([^"']+)["']?)?\]$/.exec(s);
          if (attrM) {
            const [, name, op, val] = attrM;
            const cur = attrs[name] ?? null;
            if (cur === null) return false;
            if (!op) return true;
            if (op === "=") return cur === val;
            if (op === "*=") return cur.toLowerCase().includes(val.toLowerCase());
          }
          return false;
        });
      },
      querySelector: function(sel) {
        const all = this.querySelectorAll(sel);
        return all.length ? all[0] : null;
      },
      querySelectorAll: function(sel) {
        const res = [];
        const walk = (n) => {
          for (const c of (n.childNodes || [])) {
            if (c.nodeType === 1) {
              if (c.matches && c.matches(sel)) res.push(c);
              walk(c);
            }
          }
        };
        walk(this);
        return res;
      },
      contains: function(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest: function(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches && cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      dispatchEvent: () => {},
      click: function() {
        if (typeof this._onClick === "function") this._onClick();
      },
    };
    node.childNodes = (children || []).map((c) => {
      const child = typeof c === "string" ? mkTxt(c) : c;
      child.parentElement = node;
      return child;
    });
    return node;
  }

  // 1. Simulate an assistant turn with "Show thinking" reasoning block and an interactive JSON block
  const thinkBtn = mkEl("button", { class: "thinking-toggle" }, ["Show thinking"]);
  const thinkContent = mkEl("div", { attrs: { "data-testid": "subagent-cot-list" } }, [
    "Thinking Process:\n1. The user wants to start the session.\n2. Call list_commands for vscode."
  ]);
  const thinkBlock = mkEl("div", { class: "thinking-container" }, [thinkBtn, thinkContent]);

  const rawBtn = mkEl("button", { attrs: { role: "tab" } }, ["Raw"]);
  let rawClicked = false;
  rawBtn._onClick = () => { rawClicked = true; };
  const treeBtn = mkEl("button", { attrs: { role: "tab", class: "active" } }, ["Tree"]);
  const codeToolbar = mkEl("div", { class: "code-header" }, [mkEl("span", {}, ["JSON"]), treeBtn, rawBtn]);
  const codeContent = mkEl("div", { class: "tree-content" }, [
    '{"command":"list_commands","params":{"server":"vscode"}}'
  ]);
  const codeWrapper = mkEl("div", { class: "ur-code-block" }, [codeToolbar, codeContent]);

  const asstBody = mkEl("div", { attrs: { "data-testid": "assistant-message" } }, [
    thinkBlock,
    codeWrapper
  ]);
  const turnItem = mkEl("div", { class: "turn" }, [asstBody]);
  const userTurn = mkEl("div", { class: "turn" }, ["Start agent for VS Code"]);
  const turnList = mkEl("div", { class: "flex flex-col" }, [userTurn, turnItem]);

  // Hook turnList into document
  const origQuerySelector = global.document.querySelector;
  const origQuerySelectorAll = global.document.querySelectorAll;

  global.document.querySelector = (sel) => {
    if (sel.includes("assistant-message")) return asstBody;
    return turnList.querySelector(sel);
  };
  global.document.querySelectorAll = (sel) => {
    return turnList.querySelectorAll(sel);
  };

  // Test readAssistant with thinking and JSON command
  const turnData = provider.readAssistant();
  assert.strictEqual(turnData.present, true, "assistant turn detected");
  assert.ok(turnData.thinking.includes("Thinking Process"), "reasoning text captured in thinking field");
  assert.ok(!turnData.reply.includes("Thinking Process"), "thinking text is excluded from reply");
  assert.ok(turnData.reply.includes('"command":"list_commands"'), "command JSON preserved in reply");

  // Verify parser can parse tool calls from the reply
  const calls = ZSParse.parseToolCalls(turnData.reply);
  assert.strictEqual(calls.length, 1, "exactly 1 tool call parsed");
  assert.strictEqual(calls[0].tool, "list_commands", "parsed tool is list_commands");
  assert.strictEqual(calls[0].arguments.server, "vscode", "parameter server is vscode");

  // Verify snapshot returns th and rp
  const snap = provider.snapshot();
  assert.ok(snap.th > 0, "snapshot includes non-zero thinking length");
  assert.ok(snap.rp > 0, "snapshot includes non-zero reply length");

  // Verify findToolBlockSpot masks the command wrapper
  const hid = provider.findToolBlockSpot(turnItem);
  assert.ok(hid, "findToolBlockSpot located the command wrapper");
  assert.ok(codeWrapper.classList.contains("zs-tool-hide"), "code wrapper marked with zs-tool-hide");

  // 2. Test turn when still ONLY reasoning (no reply output yet)
  const thinkingOnlyBody = mkEl("div", { attrs: { "data-testid": "assistant-message" } }, [
    mkEl("div", { attrs: { "data-testid": "thinking-status" } }, ["Thinking deeply..."])
  ]);
  const thinkingOnlyTurn = mkEl("div", { class: "turn" }, [thinkingOnlyBody]);
  const thinkingOnlyList = mkEl("div", { class: "flex flex-col" }, [userTurn, thinkingOnlyTurn]);
  global.document.querySelector = (sel) => {
    if (sel.includes("assistant-message")) return thinkingOnlyBody;
    return thinkingOnlyList.querySelector(sel);
  };
  global.document.querySelectorAll = (sel) => {
    return thinkingOnlyList.querySelectorAll(sel);
  };

  const thinkingOnlyData = provider.readAssistant();
  assert.ok(thinkingOnlyData.thinking.includes("Thinking deeply"), "thinking captured");
  assert.strictEqual(thinkingOnlyData.reply, "", "reply is empty while reasoning is in progress");

  // 3. Test dynamic in-progress action label (e.g. "Listing..." with left-bordered callout) as shown in Image 0
  const spinnerSvg = mkEl("svg", { class: "animate-spin" }, []);
  const listingStatus = mkEl("span", {}, ["Listing..."]);
  const statusHeader = mkEl("div", { class: "flex items-center gap-2" }, [spinnerSvg, listingStatus]);
  const reasoningCallout = mkEl("div", { class: "border-l-2 pl-3 text-zinc-400" }, [
    "I'm starting by calling list_commands so I can see which tools are exposed before planning..."
  ]);
  const dynamicThinkingContainer = mkEl("div", { class: "thinking-block" }, [statusHeader, reasoningCallout]);
  const dynamicAsstBody = mkEl("div", { attrs: { "data-testid": "assistant-message" } }, [
    dynamicThinkingContainer
  ]);
  const dynamicTurn = mkEl("div", { class: "turn" }, [dynamicAsstBody]);
  const dynamicList = mkEl("div", { class: "flex flex-col" }, [userTurn, dynamicTurn]);

  global.document.querySelector = (sel) => {
    if (sel.includes("assistant-message")) return dynamicAsstBody;
    return dynamicList.querySelector(sel);
  };
  global.document.querySelectorAll = (sel) => {
    return dynamicList.querySelectorAll(sel);
  };

  const dynamicData = provider.readAssistant();
  assert.ok(dynamicData.thinking.includes("Listing..."), "dynamic action verb captured in thinking");
  assert.ok(dynamicData.thinking.includes("I'm starting by calling list_commands"), "callout reasoning captured in thinking");
  assert.strictEqual(dynamicData.reply, "", "reply MUST be empty during dynamic reasoning in progress");

  const dynamicSnap = provider.snapshot();
  assert.ok(dynamicSnap.th > 0, "snapshot.th is non-zero during dynamic thinking");
  assert.strictEqual(dynamicSnap.rp, 0, "snapshot.rp is 0 during dynamic thinking");
  assert.strictEqual(provider.isGenerating(), true, "genActive() is true during dynamic thinking");

  // 4. Test dynamic thinking transition to completed code block with action bar (Image 1)
  const showThinkingHeader = mkEl("button", { class: "cursor-pointer" }, ["Show thinking"]);
  const collapsedThinkingContainer = mkEl("div", { class: "thinking-block" }, [showThinkingHeader]);
  const codeJsonViewer = mkEl("div", { class: "ur-code-block" }, [
    mkEl("div", { class: "code-tabs" }, [
      mkEl("span", {}, ["JSON"]),
      mkEl("button", { attrs: { role: "tab" } }, ["Tree"]),
      mkEl("button", { attrs: { role: "tab", class: "active" } }, ["Raw"]),
    ]),
    mkEl("pre", {}, [
      '{"command": "list_commands", "params": {"server": "vscode"}}'
    ])
  ]);
  const actionBar = mkEl("div", { class: "actions flex gap-2" }, [
    mkEl("button", { attrs: { "aria-label": "Like" } }, ["thumb_up"]),
    mkEl("button", { attrs: { "aria-label": "Dislike" } }, ["thumb_down"]),
    mkEl("button", { attrs: { "aria-label": "Copy" } }, ["copy"]),
    mkEl("button", { attrs: { "aria-label": "Share" } }, ["share"]),
  ]);
  const finishedAsstBody = mkEl("div", { attrs: { "data-testid": "assistant-message" } }, [
    collapsedThinkingContainer,
    codeJsonViewer,
    actionBar
  ]);
  const finishedTurn = mkEl("div", { class: "turn" }, [finishedAsstBody]);
  const finishedList = mkEl("div", { class: "flex flex-col" }, [userTurn, finishedTurn]);

  global.document.querySelector = (sel) => {
    if (sel.includes("assistant-message")) return finishedAsstBody;
    return finishedList.querySelector(sel);
  };
  global.document.querySelectorAll = (sel) => {
    return finishedList.querySelectorAll(sel);
  };

  const finishedData = provider.readAssistant();
  assert.ok(finishedData.thinking.includes("Show thinking"), "thinking captures collapsed header");
  assert.ok(finishedData.reply.includes('"command": "list_commands"'), "reply captures JSON command block");
  assert.ok(!finishedData.reply.includes("Show thinking"), "reply does not contain thinking header");

  const parsedCalls = ZSParse.parseToolCalls(finishedData.reply);
  assert.strictEqual(parsedCalls.length, 1, "parsed tool call count is 1");
  assert.strictEqual(parsedCalls[0].tool, "list_commands", "tool is list_commands");
  assert.strictEqual(parsedCalls[0].arguments.server, "vscode", "server argument is vscode");

  // Restore mocks
  global.document.querySelector = origQuerySelector;
  global.document.querySelectorAll = origQuerySelectorAll;

  console.log("PASS Meta AI thinking mode extracts reasoning and excludes it from command reply");
  console.log("PASS Meta AI JSON viewer in Tree view is cleaned and parsed into tool call");
  console.log("PASS Meta AI snapshot and camouflage work seamlessly with thinking mode");
  console.log("PASS Meta AI reasoning in progress maintains empty reply until output begins");
  console.log("PASS Meta AI dynamic action label (Listing...) and callout box detected as thinking");
  console.log("PASS Meta AI finished turn parses list_commands tool call successfully");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
