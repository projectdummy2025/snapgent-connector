// SPDX-License-Identifier: GPL-3.0-or-later
// providers/meta.js - the Meta AI (www.meta.ai) provider.
// Exports the same ZSProvider interface as providers/deepseek.js; the core
// (core/main.js) is provider-agnostic. To DISABLE Meta AI support, remove this
// file from manifest.json (and its URL from background.js PROVIDER_URLS).
//
// Meta AI DOM notes (validated live, 2026-07-13):
//  - React app. The message list is a <div class="flex flex-col"> whose direct
//    children are the turns (each a <div> with `starting:opacity-0` animate-in
//    classes). A leading `pointer-events-none absolute h-px w-px` spacer child
//    is NOT a turn (skipped: no text, no assistant-message).
//  - An ASSISTANT turn contains a <div data-testid="assistant-message">; a USER
//    turn does not (and carries plain text). Reasoning ("Réflexion" mode) renders
//    INSIDE the assistant-message as [data-testid="thinking-status"] +
//    [data-testid="subagent-cot-list"] - both are excluded from the read text so
//    a chain-of-thought never counts as model output or a command.
//  - Composer = real <textarea data-testid="composer-input"> (native value setter
//    + input event, like Arena/DeepSeek). Send = [data-testid="composer-send-button"]
//    (aria "Envoyer"); DURING generation it is replaced by
//    [data-testid="composer-stop-button"] (aria "Arrêter") and the send testid
//    disappears - that stop button present = generation active.
//  - New chat = [data-testid="new-chat-button"] → path "/". A conversation is
//    /prompt/<uuid>.
//  - TWO code-rendering traps (both handled here):
//    (a) a ```json fenced block renders as a custom INTERACTIVE JSON VIEWER
//        (.ur-code-block with a JSON/Tree/Raw toolbar). Its visible text is
//        "JSONTreeRaw▶{...}"; the {...} braces stay intact and the prefix has no
//        braces, so the parser's brace-matched extractToolAnywhere reads a JSON
//        command with NO special handling.
//    (b) a plain ``` fenced block (used for the ###LUA### execute_luau form) is a
//        real <pre><code> whose lines are separate <span class="block …counter…">
//        with NO newline text nodes → textContent COLLAPSES onto one line, which
//        would break multi-line Lua. textWithout() special-cases <pre> and joins
//        its line spans with "\n" to rebuild the source (same fix class as GLM's
//        .cm-line / Qwen's Monaco).
//  - IMPORTANT (viability): Meta AI's guardrail REFUSES to emit command JSON when
//    the framing is thin; the FULL snapgentV3 system prompt (with the "commands
//    are NOT function calls, just TYPE the JSON" reassurance) defuses it and it
//    complies. Nothing to do in code - just never bootstrap with a stripped prompt.
// eslint-disable-next-line no-unused-vars
const ZSProvider = (() => {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let diag = () => {}; // injected by core via init()
  // Identity of the last image set STAGED into the composer. The core reuses the
  // same array reference across submitAndGetBase's typeAndSend retries, so keying
  // on it makes the attach idempotent; a new capture is a new array.
  let _attachedImages = null;
  // Whether the composer is locked (agent working). React re-renders the composer
  // and restores the placeholder/contenteditable, so setInputLock's effects must
  // be RE-ASSERTED every sweep (enforceComposer) while this is true.
  let _locked = false;

  const S = {
    asst: '[data-testid="assistant-message"]',
    // The composer SWAPS element when media is attached: text-only it is a
    // <textarea data-testid="composer-input">; once an image is staged Meta hides
    // that textarea and shows a Lexical contenteditable <div data-testid=
    // "composer-input"> with the image inline. So key on the testid (not the tag)
    // and pick the visible one - see getEditor().
    input: [
      '[data-testid="composer-input"]',
      'div[contenteditable="true"]',
      '[contenteditable="true"]',
      'textarea[placeholder*="Meta AI"]',
      'input[placeholder*="Meta AI"]',
      'textarea[aria-label*="Meta AI"]',
      'input[aria-label*="Meta AI"]',
      'textarea',
    ].join(","),
    sendBtn: [
      '[data-testid="composer-send-button"]',
      '[data-testid*="send" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Submit" i]',
      'button[aria-label*="Envoyer" i]',
      'button[type="submit"]',
    ].join(","),
    stopBtn: [
      '[data-testid="composer-stop-button"]',
      'button[aria-label*="Stop"]',
      'button[aria-label*="stop"]',
      'button[aria-label*="Arrêter"]',
      'button[aria-label*="arrêter"]',
    ].join(","),
    newChat: '[data-testid="new-chat-button"]',
    // Response-mode dropdown: the button shows the current mode ("Instantané" /
    // "Réflexion"); its menu options are think_fast (Instantané) and think_hard
    // (Réflexion). We force think_hard - Instantané gives markedly worse replies.
    modeBtn: '[data-testid="composer-mode-dropdown-button"]',
    modeOptHard: '[data-testid="composer-mode-option-think_hard"]',
    thinkToggle: [
      'button[aria-label*="thinking" i]',
      'button[data-testid*="thinking" i]',
      '[role="button"][aria-label*="thinking" i]',
      '[role="button"][data-testid*="thinking" i]',
    ].join(","),
    reasoning: [
      '[data-testid="thinking-status"]',
      '[data-testid="subagent-cot-list"]',
      '[data-testid*="thinking" i]',
      '[data-testid*="thought" i]',
      '[data-testid*="reasoning" i]',
      '[data-testid*="cot" i]',
      '[class*="thinking" i]',
      '[class*="reasoning" i]',
    ].join(","),
    codeWrap: [
      ".ur-code-block",
      '[class*="code-block" i]',
      '[class*="code_block" i]',
      '[data-testid*="code-block" i]',
      '[data-testid*="code_block" i]',
      '[data-testid*="codeviewer" i]',
      '[class*="codeviewer" i]',
      '[class*="code-viewer" i]',
    ].join(","),
    errorSurfaces:
      '[role="alert"],[class*="toast"],[class*="error"],[class*="alert"]',
  };

  const RE = {
    contextLimit: new RegExp(
      [
        "conversation.{0,20}(too long|trop long)",
        "context.{0,20}(limit|exceeded|d\\u00e9pass\\u00e9)",
        "please.{0,30}(start|cr\\u00e9er).{0,20}(new|nouveau).{0,20}(chat|conversation)",
        "(token|context).{0,10}limit",
        "maximum.{0,20}context",
        "this conversation has reached",
      ].join("|"),
      "i"
    ),
    tooLong: /conversation .{0,20}(too long|getting too long|trop longue)/i,
    busy: /something went wrong|une erreur s.est produite|try again later|réessayer plus tard|rate limit|too many requests|trop de requ[êe]tes/i,
  };

  // Meta streams with a hard stop-button signal for the WHOLE generation (incl.
  // the "Réflexion" reasoning phase), so idle windows can be tight (like Gemini).
  const timings = {
    GEN_IDLE_MS: 3500,
    REASON_IDLE_MS: 15000,
    WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000,
    STABLE_MS: 9000,
    RESPONSE_TIMEOUT_MS: 300000,
  };

  // ── Turn list ──────────────────────────────────────────────────────────────
  // The message list is the <div class="flex flex-col"> that holds an
  // assistant-message and >1 child turn. Climb from any assistant-message to it;
  // fall back to the nearest such container. Returns null on a fresh/empty chat.
  function listEl() {
    const any = document.querySelector(S.asst);
    if (!any) return null;
    let n = any.parentElement;
    for (let i = 0; i < 12 && n; i++, n = n.parentElement) {
      if (
        n.classList.contains("flex") &&
        n.classList.contains("flex-col") &&
        n.children.length >= 2 &&
        n.querySelector(S.asst)
      ) {
        return n;
      }
    }
    return null;
  }

  // A real turn child (excludes the tiny `pointer-events-none absolute h-px w-px`
  // scroll spacer, which has no text and no assistant-message).
  // Use textContent, NOT innerText: the core hides a whole injected turn (the
  // bootstrap system prompt and every "Output of '…'" result) with display:none,
  // and innerText returns "" for a display:none node - which dropped those turns
  // from allItems() so classify() never built their sys / "· result" chips (the
  // result box rendered as literally nothing). textContent ignores CSS, so the
  // hidden turns stay enumerated and get decorated.
  function isTurnChild(c) {
    if (!c) return false;
    if (c.classList.contains("pointer-events-none") && c.classList.contains("absolute")) return false;
    return !!c.querySelector(S.asst) || (c.textContent || "").trim().length > 0;
  }
  function domTurns() {
    const list = listEl();
    if (!list) return [];
    return [...list.children].filter(isTurnChild);
  }

  const isAssistantItem = (item) => !!item && !!item.querySelector(S.asst);
  const isUserItem = (item) => !!item && !isAssistantItem(item);

  // The assistant-message body element inside an assistant turn (reasoning still
  // nested; excluded when we read it). For a user turn it is the turn itself.
  function bodyOf(item) {
    if (!item) return null;
    if (!isAssistantItem(item)) return item;
    const asst = item.querySelector(S.asst);
    if (!asst) return item;
    // Defensive check: if the assistant message container doesn't contain the command block
    // but the turn item does (e.g. widget rendered as a sibling), use the turn item.
    if (!asst.querySelector(S.codeWrap) && !asst.querySelector("pre") &&
        (item.querySelector(S.codeWrap) || item.querySelector("pre") || /"(?:command|tool)"\s*:/.test(item.textContent || ""))) {
      return item;
    }
    return asst;
  }

  // True if element is a trigger for reasoning / thinking mode (button or dynamic action status)
  function isThinkingTrigger(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest && el.closest(S.codeWrap + ", pre, code, .zs-chip")) return false;
    const txt = (el.textContent || "").trim();
    // 1. "Show thinking", "Hide thinking", "Thinking", etc.
    if (/^(?:show|hide|tampilkan|sembunyikan|afficher|masquer)\s+(?:thinking|pemikiran|r[ée]flexion)|thinking\s*(?:process|status)?$/i.test(txt)) {
      return true;
    }
    // 2. Action verbs with ellipsis (e.g. "Listing...", "Thinking...", "Searching...", etc.)
    if (/^(?:thinking|listing|searching|planning|analyzing|reading|working|browsing|evaluating|executing|calling)\b.*(?:\.{2,3}|…)/i.test(txt)) {
      return true;
    }
    // 3. Any short action verb + "..." (up to 30 chars) if accompanied by SVG or spinner
    if (/^[A-Za-z\s_-]{3,25}(?:\.{2,3}|…)$/.test(txt)) {
      if (el.querySelector && el.querySelector("svg, [class*='spin'], [class*='loader']")) return true;
      if (el.previousElementSibling && (el.previousElementSibling.tagName === "SVG" || (el.previousElementSibling.matches && el.previousElementSibling.matches("svg, [class*='spin']")))) return true;
      if (el.parentElement && el.parentElement.querySelector("svg, [class*='spin']")) return true;
    }
    return false;
  }

  // Climb from a thinking trigger to its enclosing thinking container, without including the reply code block.
  function findThinkingContainer(el, root) {
    if (!el) return null;
    const directAncestor = el.closest ? el.closest(S.reasoning + ', details, [data-testid*="cot" i], [data-testid*="thought" i]') : null;
    if (directAncestor && root && root.contains(directAncestor) && directAncestor !== root) {
      return directAncestor;
    }
    let cur = el;
    while (cur && cur.parentElement && cur.parentElement !== root) {
      const p = cur.parentElement;
      if (p.querySelector) {
        // If the parent already contains the response code block or message action buttons, cur is the thinking block child
        if (p.querySelector(S.codeWrap) || p.querySelector("pre") ||
            p.querySelector('button[aria-label*="Copy" i], button[aria-label*="Copier" i], button[aria-label*="Share" i]') ||
            (cur.nextElementSibling && (cur.nextElementSibling.querySelector(S.codeWrap) || cur.nextElementSibling.querySelector("pre")))) {
          return cur;
        }
      }
      cur = p;
    }
    return cur || el;
  }

  // Find Meta AI's reasoning / "Thinking" section within a turn.
  function thinkingEl(item) {
    if (!item) return null;
    const direct = item.querySelector ? item.querySelector(S.reasoning) : null;
    if (direct) return direct;

    const b = bodyOf(item) || item;
    const candidates = b.querySelectorAll
      ? [...b.querySelectorAll('button, [role="button"], summary, [aria-expanded], [class*="status" i], div, span')]
      : [];
    for (const el of candidates) {
      if (isThinkingTrigger(el)) {
        return findThinkingContainer(el, b);
      }
    }

    // Callout box with left border (Meta AI reasoning box style seen in in-progress turns)
    const callouts = b.querySelectorAll ? [...b.querySelectorAll('[class*="border-l"], blockquote')] : [];
    for (const c of callouts) {
      if (c.closest && c.closest(S.codeWrap + ", pre, .zs-chip")) continue;
      return findThinkingContainer(c, b);
    }

    return null;
  }

  // True if `item` has begun reasoning/thinking but produced no actual answer yet.
  function reasoningInProgress(item) {
    if (!item) return false;
    const th = thinkingEl(item);
    if (!th) return false;
    const b = bodyOf(item);
    if (!b) return true;
    const replyTxt = textWithout(b, ".zs-chip").trim();
    return replyTxt.length === 0;
  }

  const allItems = () => domTurns();
  const assistantItems = () => allItems().filter(isAssistantItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => allItems().filter(isUserItem).length;
  const lastAssistant = () => {
    const it = assistantItems();
    return it.length ? it[it.length - 1] : null;
  };

  // Stable per-NODE id for the latest assistant turn (the core prefers this over
  // count-based detection). A WeakMap assigns each turn a monotonic id on first
  // sight, so a genuinely new reply node yields a new id immediately.
  const _idMap = new WeakMap();
  let _idSeq = 0;
  function lastAssistantId() {
    const it = lastAssistant();
    if (!it) return null;
    let id = _idMap.get(it);
    if (!id) { id = ++_idSeq; _idMap.set(it, id); }
    return id;
  }

  const chatIsEmpty = () => allItems().length === 0;

  // ── Text extraction ─────────────────────────────────────────────────────────
  // Identify Meta AI's JSON-viewer widget (interactive Tree/Raw widget with toolbar,
  // or a code block carrying command JSON).
  function isCodeViewer(n) {
    if (!n || n.nodeType !== 1) return false;
    if (n.tagName === "PRE") return false;
    if (n.querySelector && n.querySelector("pre")) return false; // has a real pre -> preText handles it
    if (n.matches && n.matches(S.codeWrap)) return true;
    const txt = n.textContent || "";
    if (/"(?:command|tool)"\s*:/.test(txt)) {
      const btns = n.querySelectorAll ? [...n.querySelectorAll('button, [role="tab"], [role="button"], span, div')] : [];
      const hasRaw = btns.some((b) => (b.textContent || "").trim().toLowerCase() === "raw");
      const hasTree = btns.some((b) => (b.textContent || "").trim().toLowerCase() === "tree");
      if (hasRaw || hasTree) return true;
    }
    return false;
  }

  // Walk the tree skipping the core's chip, the reasoning blocks, and any extra
  // excluded subtree. A <pre> is special-cased: Meta renders each code line as a
  // block <span> with NO newline text node, so plain textContent collapses the
  // block onto one line (breaks multi-line Lua). Rebuild it by joining the code
  // element's line children with "\n".
  function textWithout(root, excludeSel) {
    if (!root) return "";
    const skip = ".zs-chip, " + S.reasoning + (excludeSel ? ", " + excludeSel : "");
    const th = thinkingEl(root);
    let t = "";
    const walk = (n) => {
      if (n.nodeType === 3) { t += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if (n.matches && n.matches(skip)) return;
      // Exclude the thinking container and all its descendants so reasoning never leaks into reply
      if (th && (th === n || th.contains(n))) return;
      // A ```json fence renders as the INTERACTIVE JSON-VIEWER widget (a
      // .ur-code-block with a JSON/Tree/Raw toolbar and a collapsible tree), NOT
      // a <pre>. In its Tree view it injects a ▶/▼ expander glyph BEFORE every
      // nested object/array key - and those glyphs land INSIDE the braces, e.g.
      // `{"command":"get_studio_state",▶"params":{}}`. That corrupted JSON made
      // JSON.parse fail → a "bad JSON" parse_error every time the model emitted a
      // command with a nested object, then it retried, re-rendered, and failed
      // again (the reported spam). Detect the viewer and hand the parser the
      // cleaned JSON instead of the raw tree text.
      if (isCodeViewer(n)) {
        // Flip command-shaped viewers to Raw; the widget then renders a real <pre>
        // and the branch below reads the complete JSON.
        ensureRawView(n);
        t += cleanJsonViewer(n.textContent || "");
        return;
      }
      if (n.tagName === "PRE") { t += preText(n); return; }
      for (const c of n.childNodes) walk(c);
    };
    walk(root);
    return t;
  }
  // Switch a JSON-viewer widget from its Tree view to Raw, once. Tree ABRIDGES
  // long values ("[1 item]") and interleaves ▶ glyphs; Raw is the verbatim source
  // inside a real <pre>. Only touched for command-shaped blocks so a viewer the
  // user is reading for their own sake is left alone. React may not have rendered
  // the Raw <pre> by the time this call returns - that is fine: the core re-reads
  // the reply every sweep, so the following read picks up the complete text (a
  // partial read just looks like one more streaming tick).
  const _rawSwitched = new WeakSet();
  function ensureRawView(wrap) {
    try {
      if (_rawSwitched.has(wrap)) return;
      const txt = wrap.textContent || "";
      if (!/"(?:command|tool)"\s*:/.test(txt)) return;
      const btns = wrap.querySelectorAll
        ? [...wrap.querySelectorAll('button, [role="tab"], [role="button"], div, span')]
        : [];
      const btn = btns.find(
        (b) => (b.textContent || "").trim().toLowerCase() === "raw"
      );
      if (!btn) return;
      _rawSwitched.add(wrap);
      const fire = (el, type) => {
        try {
          el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0 }));
        } catch {}
      };
      fire(btn, "pointerdown");
      fire(btn, "pointerup");
      try { btn.click(); } catch {}
      diag("meta.jsonviewer.raw", { len: txt.length });
    } catch {}
  }
  // Strip the JSON-viewer widget's chrome so only the JSON object is left:
  // remove the tree-expander triangles (▶ ▼ ► ◀ ▲ ▾ …) that Meta interleaves
  // between JSON tokens, then drop the leading "JSONTreeRaw" toolbar text that
  // precedes the first "{". Trailing toolbar/Copy chrome after the JSON is
  // harmless - the core's brace-matched extractor stops at the closing brace.
  function cleanJsonViewer(text) {
    const t = text.replace(/[▲▴▶▸►▼▾◀◂]/g, "");
    const i = t.indexOf("{");
    return i >= 0 ? t.slice(i) : t;
  }
  // Rebuild a <pre>'s source: join the code element's per-line block children
  // with "\n". A single-line block (no element children) falls back to textContent.
  function preText(pre) {
    const code = pre.querySelector("code") || pre;
    const lines = [...code.children].filter((c) => c.nodeType === 1);
    if (lines.length) return lines.map((l) => l.textContent).join("\n");
    return code.textContent || "";
  }

  function itemText(item) {
    const b = bodyOf(item);
    return b ? textWithout(b) : "";
  }
  function classifyText(item, excludeSel) {
    const b = bodyOf(item);
    if (!b) return "";
    return textWithout(b, excludeSel);
  }

  // ── Chip anchor ─────────────────────────────────────────────────────────────
  // Anchor the chip inside the assistant-message body so it sits under the reply.
  // React reconciles the turn subtree on stream updates; ensureOwnedChip rebuilds
  // the chip after each wipe (same as the other providers).
  function chipAnchor(item) {
    const body = bodyOf(item);
    if (!body) return item;
    // Anchor into the reply's CENTERED content column (mx-auto max-w-3xl flex-col),
    // not the full-width assistant-message: the latter stretched the chip across
    // the whole turn and dropped it BELOW the like/copy action bar. This column
    // caps the chip to the text width, left-aligns it (with align-self:flex-start
    // in overlay.css), and sits before the actions group so the chip reads right
    // under the reply text.
    const col = [...body.querySelectorAll("div")].find((e) => {
      const c = e.className || "";
      return /mx-auto/.test(c) && /max-w-/.test(c) && /flex-col/.test(c) && !/actions/.test(c);
    });
    return col || body;
  }

  // ── Composer ────────────────────────────────────────────────────────────────
  // Meta's composer is a Lexical contenteditable <div data-testid="composer-input">,
  // MIRRORED by a hidden <textarea data-testid="composer-input"> that acts as the
  // controlled input: writing to that textarea via the native value setter drives
  // the visible editor (text appears, send enables) and clears it cleanly - even
  // with an image staged inline (validated live 2026-07-13). So we treat the
  // textarea as the source of truth for READ/WRITE, and the visible div for
  // geometry (barAnchor) and user-event targeting (installSendHooks).
  const editorEls = () => [...document.querySelectorAll(S.input)].filter((e) =>
    !e.closest("#zs-root") && !e.closest('[data-testid="user-message"],[data-testid="assistant-message"]')
  );
  const isValueEditor = (e) => !!e && (e.tagName === "TEXTAREA" || e.tagName === "INPUT");
  // getEditor() = the ON-SCREEN editor (the Lexical div). The core anchors the
  // "Agent is working…" cover and the .zs-typing mask to P.getEditor(), so it MUST
  // be the visible node (the hidden mirror textarea has a 0x0 rect and put the
  // cover off-screen). Layout (barAnchor) and event targeting use this too.
  const getEditor = () => {
    const all = editorEls();
    return all.find((e) => !isValueEditor(e) && e.getClientRects().length > 0) ||
           all.find((e) => e.getClientRects().length > 0) || all[0] || null;
  };
  const visibleEditor = getEditor; // alias (kept for call-site clarity)
  // Prefer Meta's controlled textarea/input when present; otherwise use its
  // contenteditable editor directly.
  const writeEl = () => editorEls().find((e) => e.tagName === "TEXTAREA") ||
    editorEls().find((e) => e.tagName === "INPUT") || getEditor();
  const editorText = () => {
    const v = visibleEditor();
    if (v && !isValueEditor(v) && v.textContent && v.textContent.trim()) return v.textContent;
    const e = writeEl();
    if (!e) return "";
    return isValueEditor(e) ? (e.value || "") : (e.textContent || "");
  };
  // No <form> around the composer; the rounded card is the closest stable frame.
  const composerFrame = () => barAnchor() || (visibleEditor() && visibleEditor().parentElement) || null;

  // A fresh chat: root path "/" with the composer present and no turns.
  const isFreshChat = () => chatIsEmpty() && location.pathname === "/" && !!getEditor();

  // Meta is a React app that reconciles the composer subtree, so we do NOT insert
  // #zs-bar into it. barAnchor() returns the rounded composer card; the core
  // keeps the bar in #zs-root and hugs the card's top edge.
  function barAnchor() {
    const ed = visibleEditor();
    if (!ed) return null;
    let n = ed;
    for (let i = 0; i < 10 && n; i++, n = n.parentElement) {
      if ([...n.classList].some((c) => c.startsWith("rounded"))) return n;
    }
    return (ed && ed.parentElement) || null;
  }

  // The element the "Agent is working…" cover is sized to: the text-entry band
  // ONLY, never the controls row. The rounded composer card has two children -
  // [0] the scroller band that holds the editor, [1] the controls row (attach /
  // Réflexion-Instantané mode toggle / send). Return band [0] (the card child that
  // contains the editor) so the cover leaves the controls - and the ZS bar above -
  // uncovered and usable. Falls back to the editor if the structure changes.
  function coverTarget() {
    const card = barAnchor();
    const ed = getEditor();
    if (!card || !ed) return ed;
    let n = ed;
    while (n && n.parentElement && n.parentElement !== card) n = n.parentElement;
    return (n && n.parentElement === card) ? n : ed;
  }

  // ── Input lock ──────────────────────────────────────────────────────────────
  // Block user edits through the visible Lexical editor while keeping Meta's
  // hidden controlled textarea writable for typeAndSend.
  function setInputLock(on) {
    _locked = on;
    applyLock();
  }
  // Apply the lock state to the live composer nodes. Called by setInputLock AND
  // re-asserted every sweep (enforceComposer) because Meta's React re-renders the
  // composer and would otherwise restore the placeholder / editability mid-lock.
  function applyLock() {
    const div = getEditor();
    if (div && !isValueEditor(div)) div.setAttribute("contenteditable", _locked ? "false" : "true");
    const controlled = writeEl();
    if (controlled && isValueEditor(controlled)) {
      if (_locked && controlled === div) controlled.setAttribute("readonly", "");
      else controlled.removeAttribute("readonly");
    }
    // Hide Meta's own composer placeholder ("Demandez à Meta AI…") while locked:
    // it is an absolute, pointer-events-none sibling overlapping the editor and
    // would otherwise show THROUGH the core's "Agent is working…" cover (double
    // text).
    const ph = placeholderEl();
    if (ph) ph.style.visibility = _locked ? "hidden" : "";
  }
  // Meta's Lexical placeholder = a `div.pointer-events-none.absolute` inside the
  // editor's nearest `.relative` container.
  function placeholderEl() {
    const div = getEditor();
    const rel = div && div.closest && div.closest(".relative");
    return rel ? rel.querySelector("div.pointer-events-none.absolute") : null;
  }

  // ── Buttons / generation detection ──────────────────────────────────────────
  const sendButton = () => [...document.querySelectorAll(S.sendBtn)].find((b) =>
    b.getClientRects().length > 0 &&
    !/stop|arrêter/i.test((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-testid") || ""))
  ) || null;
  const stopButton = () =>
    [...document.querySelectorAll(S.stopBtn)].find((b) => b.getClientRects().length > 0) || null;

  function streamText(item) {
    if (!item) return "";
    const b = bodyOf(item);
    const th = thinkingEl(item);
    const thTxt = th ? (th.textContent || "") : "";
    const rTxt = b ? textWithout(b, ".zs-chip") : "";
    return thTxt ? (thTxt + "\n" + rTxt) : rTxt;
  }
  const streamLen = (item) => streamText(item === undefined ? lastAssistant() : item).length;

  function snapshot() {
    try {
      const it = lastAssistant();
      if (!it) return { th: 0, rp: 0 };
      const th = thinkingEl(it);
      const b = bodyOf(it);
      return {
        th: th ? (th.textContent || "").length : 0,
        rp: b ? textWithout(b).length : 0,
      };
    } catch { return { th: 0, rp: 0 }; }
  }

  // True if Meta AI has rendered the final response action buttons (Thumbs Up, Thumbs Down, Copy, Share).
  // These buttons are only rendered when generation has fully completed.
  function hasTurnActions(item) {
    if (!item) return false;
    const b = bodyOf(item) || item;
    const btns = b.querySelectorAll ? [...b.querySelectorAll('button, [role="button"]')] : [];
    return btns.some((btn) => {
      if (btn.closest && btn.closest(S.codeWrap + ", pre, .zs-chip")) return false;
      const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
      const testid = (btn.getAttribute("data-testid") || "").toLowerCase();
      const txt = (btn.textContent || "").toLowerCase();
      return /like|dislike|thumb|copier|copy|share|partager/i.test(aria + " " + testid + " " + txt);
    });
  }

  let _lastSnap = { th: 0, rp: 0 }, _streamAt = 0, _streamItem = null;
  function sampleStream() {
    const item = lastAssistant();
    const snap = snapshot();
    const now = Date.now();
    if (item !== _streamItem) {
      _streamItem = item;
      _lastSnap = snap;
      _streamAt = (snap.th > 0 || snap.rp > 0) ? now : 0;
      return;
    }
    // If either thinking text grew OR reply text grew, stream is actively producing tokens!
    if (snap.th > _lastSnap.th || snap.rp > _lastSnap.rp) {
      _streamAt = now;
    }
    _lastSnap = snap;
  }
  const grewWithin = (ms) => (_lastSnap.th > 0 || _lastSnap.rp > 0) && Date.now() - _streamAt < ms;

  function genActive() {
    sampleStream();
    // The stop button is Meta's authoritative "still working" signal when present.
    if (stopButton()) return true;
    const it = lastAssistant();
    if (reasoningInProgress(it)) {
      return grewWithin(timings.REASON_IDLE_MS);
    }
    // While the assistant turn has not rendered its completion action bar (copy/share/like),
    // allow a wider idle window so pauses between thinking and JSON generation do not finalize early.
    if (it && !hasTurnActions(it)) {
      return grewWithin(timings.GEN_IDLE_MS * 2);
    }
    return grewWithin(timings.GEN_IDLE_MS);
  }
  const isGenerating = genActive;
  const isBusyNow = genActive;
  const isHardGenerating = () => !!stopButton();

  // Meta exposes no per-turn "stopped"/"continue" markers.
  const turnHalted = () => false;
  const findContinueBtn = () => null;
  const clickContinueBtn = () => false;

  function readAssistant() {
    const item = lastAssistant();
    if (!item) return { present: false, reply: "", thinking: "", item: null };
    const b = bodyOf(item);
    const th = thinkingEl(item);
    const thTxt = th ? (th.textContent || "").trim() : "";
    return {
      present: true,
      reply: b ? textWithout(b, ".zs-chip").trim() : "",
      thinking: thTxt,
      item,
    };
  }

  async function waitFor(pred, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (pred()) return true;
      await sleep(120);
    }
    return false;
  }

  // ── Image attachment (validated live 2026-07-13) ────────────────────────────
  // Meta's composer holds ONE hidden multi-file input[type=file] (accepts image
  // png/jpeg/webp/gif …). Setting its .files + dispatching `change` stages the
  // image: the composer SWAPS to a Lexical contenteditable and the image mounts
  // inline as <span class="inline-image-node"> … <img alt="<filename>">, with a
  // per-image button[aria-label="Remove image"]. Meta keeps a local blob preview
  // and only uploads on SEND (like Arena), so "attach done" = the preview img is
  // present. NOTE: the end-to-end send-with-image path is wired from the DOM
  // contract but not yet exercised live (the test account's message quota was
  // exhausted) - verify with a real screen_capture round-trip.
  function fileFromImage(img, i) {
    const mime = img.mimeType || "image/jpeg";
    const bin = atob(img.data);
    const arr = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
    const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : mime.includes("gif") ? "gif" : "jpg";
    return new File([arr], `snapgentV3_${Date.now()}_${i}.${ext}`, { type: mime });
  }
  const fileInputEl = () => {
    for (const inp of document.querySelectorAll('input[type="file"]')) {
      if (!inp.closest("#zs-root")) return inp;
    }
    return null;
  };
  // The staged preview is an <img> INSIDE a composer-input (the contenteditable).
  // A SENT image lands in the chat turn instead, so scoping to composer-input
  // naturally excludes history.
  const pendingPreview = () => {
    for (const ci of editorEls()) {
      const img = ci.querySelector("img");
      if (img) return img;
    }
    return null;
  };
  const hasPendingAttachment = () => !!pendingPreview();
  let _imgSeq = 0;
  function tagImages(images) {
    if (images && images.__zsId == null) {
      try { Object.defineProperty(images, "__zsId", { value: ++_imgSeq, enumerable: false }); }
      catch { images.__zsId = ++_imgSeq; }
    }
    return images;
  }
  async function attachImages(images) {
    const inp = fileInputEl();
    if (!inp || !images || !images.length) return false;
    tagImages(images);
    const dt = new DataTransfer();
    images.forEach((img, i) => { try { dt.items.add(fileFromImage(img, i)); } catch {} });
    if (!dt.items.length) return false;
    try {
      inp.files = dt.files;
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    } catch { return false; }
    const ok = await waitFor(hasPendingAttachment, 15000);
    diag("meta.attach.preview", { ok });
    return ok;
  }
  function clearAttachments() {
    try {
      document.querySelectorAll('button[aria-label="Remove image"]').forEach((b) => { try { b.click(); } catch {} });
    } catch {}
    _attachedImages = null;
  }

  // ── Sending ─────────────────────────────────────────────────────────────────
  function setEditorText(ed, text) {
    if (!ed) return;
    if (isValueEditor(ed)) {
      setTextareaValue(ed, text);
      return;
    }
    ed.setAttribute("contenteditable", "true");
    if (typeof ed.focus === "function") ed.focus();
    try {
      const sel = window.getSelection && window.getSelection();
      const range = document.createRange && document.createRange();
      if (sel && range && typeof document.execCommand === "function") {
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
        const inserted = document.execCommand("insertText", false, text);
        if (inserted) return;
      }
    } catch {}
    ed.textContent = text;
    try {
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } catch {
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function setTextareaValue(el, v) {
    const ctor = el.tagName === "INPUT" ? window.HTMLInputElement : window.HTMLTextAreaElement;
    const proto = ctor && ctor.prototype;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (setter && setter.set) setter.set.call(el, v);
    else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function typeAndSend(text, images) {
    // Images FIRST: staging swaps in the inline image; the mirror textarea still
    // drives the composed text alongside it. Idempotent across the core's up-to-4
    // retries via the _attachedImages identity guard.
    if (images && images.length && images !== _attachedImages) {
      if (hasPendingAttachment()) clearAttachments();
      try {
        const ok = await attachImages(images);
        if (ok) _attachedImages = images;
        diag("meta.tas.attached", { ok, imgId: images.__zsId });
      } catch (e) { diag("meta.tas.attachErr", { msg: String((e && e.message) || e) }); }
    }
    const visEd = visibleEditor();
    const controlled = writeEl();
    const targetEditor = visEd || controlled;
    if (!targetEditor) throw new Error("Meta AI input box not found");
    const usersBeforeSend = userCount();
    if (typeof targetEditor.focus === "function") targetEditor.focus();
    if (visEd) setEditorText(visEd, text);
    if (controlled && controlled !== visEd && isValueEditor(controlled)) {
      setTextareaValue(controlled, text);
    }
    const sendReady = () => {
      const b = sendButton();
      return !!b && !b.disabled && b.getAttribute("aria-disabled") !== "true";
    };
    const ready = await waitFor(sendReady, 30000);
    if (!ready) throw new Error("Meta AI send button did not become available.");

    const isSubmitted = () =>
      (editorText().trim() === "" && !hasPendingAttachment()) ||
      userCount() > usersBeforeSend ||
      !!stopButton();

    let clickSucceeded = false;
    const b = sendButton();

    // Primary submission path: click the send button once
    if (b) {
      if (typeof b.focus === "function") b.focus();
      try {
        b.click();
        clickSucceeded = true;
      } catch {}
    }

    // Fallback path: only if clicking the send button is known to have failed (e.g. absent or threw)
    if (!clickSucceeded) {
      const edTarget = visEd || targetEditor;
      if (edTarget) {
        if (typeof edTarget.focus === "function") edTarget.focus();
        try {
          edTarget.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          edTarget.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        } catch {}
      }
    }

    const sent = await waitFor(isSubmitted, 10000);
    if (sent) _attachedImages = null;
    diag("meta.tas.sent", {
      sent,
      editorLen: editorText().length,
      newUserTurn: userCount() > usersBeforeSend,
      generating: !!stopButton(),
    });
    if (!sent) {
      const send = sendButton();
      throw new Error(
        `Meta AI did not confirm the message was sent (composer text: ${editorText().length} chars, ` +
        `send button: ${!!send}, stop button: ${!!stopButton()}). Check the composer and try again.`
      );
    }
  }

  function stopGeneration() {
    const b = stopButton();
    if (b) { try { b.click(); } catch {} }
  }

  // ── Response mode (Instantané vs Réflexion / Thinking) ───────────────────────
  // A fresh account defaults to "Instantané" (think_fast), which gives markedly
  // worse replies; "Réflexion" (think_hard / Thinking toggle) reasons before answering.
  // We prefer thinking mode so the model follows instructions reliably.
  const modeBtn = () => document.querySelector(S.modeBtn);
  const isReflexion = () => {
    // 1. Check modern "Thinking" toggle button in composer
    const toggle = document.querySelector(S.thinkToggle) ||
      [...document.querySelectorAll('button, [role="button"]')].find((b) =>
        /thinking/i.test((b.textContent || "") + " " + (b.getAttribute("aria-label") || ""))
      );
    if (toggle) {
      const pressed = toggle.getAttribute("aria-pressed") === "true" ||
        toggle.getAttribute("aria-checked") === "true" ||
        toggle.getAttribute("data-state") === "on" ||
        toggle.getAttribute("data-state") === "checked" ||
        [...toggle.classList].some((c) => /active|selected|checked|on/i.test(c));
      if (pressed) return true;
    }
    // 2. Legacy Radix dropdown
    const b = modeBtn();
    return !!b && /r[ée]flexion|think.?hard/i.test((b.textContent || "") + (b.getAttribute("data-testid") || ""));
  };
  let _modeInFlight = false;
  async function ensureThinkMode() {
    if (_modeInFlight) return;
    if (isReflexion()) return; // absent or already in thinking mode
    _modeInFlight = true;
    try {
      // 1. Try modern toggle button first
      const toggle = document.querySelector(S.thinkToggle) ||
        [...document.querySelectorAll('button, [role="button"]')].find((b) =>
          /thinking/i.test((b.textContent || "") + " " + (b.getAttribute("aria-label") || ""))
        );
      if (toggle) {
        const fire = (el, t) => {
          try {
            el.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0 }));
          } catch {}
        };
        fire(toggle, "pointerdown");
        fire(toggle, "pointerup");
        try { toggle.click(); } catch {}
        diag("meta.mode.toggle", { ok: true });
        return;
      }
      // 2. Fall back to legacy Radix dropdown
      const b = modeBtn();
      if (b) {
        const fire = (el, t) => {
          try {
            el.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0 }));
          } catch {}
        };
        fire(b, "pointerdown"); fire(b, "pointerup"); try { b.click(); } catch {}
        const opened = await waitFor(() => !!document.querySelector(S.modeOptHard), 2000);
        if (opened) {
          const opt = document.querySelector(S.modeOptHard);
          try { opt.click(); } catch {}
          await waitFor(isReflexion, 2000);
        }
        // Close the menu if it is still open (Radix closes on select, but be safe).
        if (document.querySelector(S.modeOptHard)) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        }
      }
      diag("meta.mode.set", { reflexion: isReflexion() });
    } catch (e) {
      diag("meta.mode.err", { msg: String((e && e.message) || e) });
    } finally {
      _modeInFlight = false;
    }
  }

  // ── Composer readiness ──────────────────────────────────────────────────────
  function dismissDiscardPrompt() {
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      if (/discard prompt/i.test(d.textContent || "")) {
        const discardBtn = [...d.querySelectorAll("button")].find((b) => /discard/i.test(b.textContent || ""));
        if (discardBtn) {
          try { discardBtn.click(); } catch {}
          return true;
        }
      }
    }
    return false;
  }

  function enforceComposer() {
    dismissDiscardPrompt();
    if (_locked) applyLock();
    return { ready: true };
  }

  async function ensureComposerReady(reason) {
    dismissDiscardPrompt();
    // Force Réflexion before the session runs (Instantané is much weaker). Fire and
    // forget - readiness never blocks on it (the mode flip is best-effort).
    ensureThinkMode();
    diag("mode_ready", { reason, provider: "meta", ready: !!getEditor() });
    return { ready: !!getEditor() };
  }
  const modeWarning = () => "";
  const captchaPresent = () => false;
  function overlayBlocking() {
    dismissDiscardPrompt();
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      if (d.closest("#zs-root")) continue;
      if (/discard prompt/i.test(d.textContent || "")) continue;
      const r = d.getBoundingClientRect();
      if (r.width > 40 && r.height > 40 && r.top < innerHeight && r.bottom > 0) return true;
    }
    return false;
  }

  // ── Error / limit detection (site chrome only, never model output) ───────────
  function scanError() {
    try {
      const list = listEl();
      for (const el of document.querySelectorAll(S.errorSurfaces)) {
        if (el.offsetParent === null) continue;
        if (list && list.contains(el)) continue; // inside a chat turn ⇒ model content
        const t = (el.innerText || "").trim();
        if (t.length > 8 && t.length < 600 && RE.contextLimit.test(t)) return t.slice(0, 240);
      }
    } catch {}
    if (!getEditor()) return "The input box disappeared (session ended?).";
    return null;
  }
  const isTooLongMsg = (text) => RE.tooLong.test(text);
  const isBusyMsg = (text) => RE.busy.test(text);

  // /  = a fresh chat with no conversation id yet → "" (never persisted as
  // "started"). A real conversation is /prompt/<uuid>.
  const conversationKey = () => (location.pathname === "/" ? "" : location.pathname);

  // ── User-send interception ──────────────────────────────────────────────────
  function installSendHooks(handlers) {
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
        // The user types in the on-screen Lexical div, so match the event target
        // against THAT (getEditor() is the hidden mirror textarea).
        const editor = visibleEditor();
        if (!editor || !editor.contains(e.target)) return;
        if (editorText().trim() === "") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return; // existing conversation → not ours to gate
          handlers.onBlockedAttempt();
          return;
        }
        handlers.onUserMessage(assistantCount());
      },
      true
    );

    document.addEventListener(
      "click",
      (e) => {
        if (!getEditor()) return;
        const btn = e.target && e.target.closest && e.target.closest("button");
        if (!btn) return;
        if (btn.matches(S.stopBtn) || btn.closest(S.stopBtn)) { handlers.onNativeStop(); return; }
        if (!(btn.matches(S.sendBtn) || btn.closest(S.sendBtn))) return;
        if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return;
          handlers.onBlockedAttempt();
          return;
        }
        handlers.onUserMessage(assistantCount());
      },
      true
    );
  }

  // ── Tool-block location for camouflage ───────────────────────────────────────
  // Meta renders a command block as a .ur-code-block (the JSON viewer widget OR a
  // plain <pre>). Hide every such wrapper carrying a command shape, plus any bare
  // top-level block holding an inline command. React recreates the rendered
  // subtree on stream settle and on the next send, so also mark the assistant body
  // (its identity survives) with .zs-cmd-mask; the overlay.css rule keeps recreated
  // code wrappers hidden.
  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*lua|###mcp_tool###/i;
  function findToolBlockSpot(item /*, chip */) {
    const b = bodyOf(item);
    if (!b) return null;
    const th = thinkingEl(item);
    let hidAny = null;
    // 1. Code wrappers (JSON viewer or <pre>) carrying a command.
    b.querySelectorAll(S.codeWrap).forEach((cw) => {
      if (cw.closest(".zs-chip") || (th && th.contains(cw))) return;
      if (CMD_SHAPE.test(cw.textContent || "")) {
        cw.classList.add("zs-tool-hide");
        b.classList.add("zs-cmd-mask");
        hidAny = hidAny || { parent: cw.parentElement, ref: cw };
      }
    });
    // 2. Bare blocks with an inline command (no code wrapper). In long
    // conversations Meta stops fencing the emitted JSON, so the raw
    // {"command": …} renders as a plain paragraph - seen live 2026-07-16.
    // The command may sit a level or two below the body, so walk p/div
    // descendants and hide the TOPMOST matching block (document order puts
    // parents first; skip anything under an already-hidden ancestor).
    b.querySelectorAll("p, div").forEach((el) => {
      if (el.closest(".zs-chip, .zs-tool-hide, " + S.codeWrap) || (th && th.contains(el))) return;
      if (el.querySelector(S.codeWrap)) return;
      const t = (el.textContent || "").trim();
      // A block that STARTS with the command JSON / marker is a command no
      // matter its size (execute_luau payloads run thousands of chars); the
      // 600-char cap only guards blocks where the shape appears mid-text.
      const t0 = t.replace(/^json\s*/i, "");
      const startsAsCmd = /^\{\s*"(?:command|tool)"\s*:/.test(t0) || /^###\s*(?:lua|mcp_tool)/i.test(t0);
      if ((startsAsCmd || t.length < 600) && CMD_SHAPE.test(t) && /^[{#]/.test(t0)) {
        el.classList.add("zs-tool-hide");
        hidAny = hidAny || { parent: el.parentElement, ref: el };
      }
    });
    return hidAny;
  }

  return {
    id: "meta",
    displayName: "Meta AI",
    // Meta's composer accepts image uploads (hidden multi-file input → inline
    // Lexical preview → uploaded on send; see attachImages). Vision-capable, so
    // screen_capture is exposed (main.js BLOCKED_TOOLS gate). The send-with-image
    // path is wired from the live DOM contract but not yet exercised end-to-end.
    supportsVision: true,
    timings,
    // React reconciles a turn's content subtree on every update, wiping a chip
    // placed inside it. Anchor chips at the turn-element level instead.
    chipAtItemLevel: true,
    chipAnchor,
    chipAppend: true,
    // Turn elements are not virtualized away, so assistantCount() reliably
    // increases for every reply - the core's watcher uses this.
    reliableCounts: true,
    thinkingSel: S.reasoning,
    init({ diag: d } = {}) { if (d) diag = d; },
    // turns
    allItems, isUserItem, isAssistantItem, itemText, classifyText,
    assistantCount, userCount, lastAssistant, lastAssistantId, readAssistant,
    streamLen, snapshot,
    // composer / state
    getEditor, editorText, chatIsEmpty, isFreshChat, composerFrame, barAnchor,
    // The "Agent is working…" cover is sized to coverTarget() so it blankets the
    // whole text-entry band (blocking clicks that would otherwise focus the editor
    // and let the user type behind it) WITHOUT covering the controls row - the
    // attach button, the Réflexion/Instantané mode toggle, and the send button must
    // stay visible & usable - nor the ZS bar anchored above. coverMaxH lifts the
    // core's 200px clamp so a grown (multi-line, up to the zs-typing 140px cap)
    // band is still fully covered.
    coverTarget,
    coverMaxH: 260,
    setInputLock, typeAndSend, stopGeneration,
    isGenerating, isBusyNow, isHardGenerating,
    enforceComposer, ensureComposerReady, modeWarning, captchaPresent, overlayBlocking,
    turnHalted, findContinueBtn, clickContinueBtn,
    scanError, isTooLongMsg, isBusyMsg,
    // actions
    attachImages, clearAttachments, conversationKey, installSendHooks, findToolBlockSpot,
  };
})();
