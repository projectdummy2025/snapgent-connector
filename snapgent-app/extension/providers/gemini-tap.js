// SPDX-License-Identifier: GPL-3.0-or-later
// providers/gemini-tap.js - Gemini Quill tap (runs in the MAIN world).
//
// WHY THIS EXISTS: Gemini's composer is a Quill instance wrapped by an Angular
// ControlValueAccessor. Document.execCommand("insertText") in modern Gemini builds
// does not trigger Angular's input pipeline and fails to activate the Send button.
// An expando set by page JS (.ql-container.__quill / .ql-editor.__quill) is invisible
// from an extension content script's isolated world. This MAIN-world script has direct
// access to the Quill instance and updates the editor state with source 'user',
// immediately notifying Angular to replace the microphone with the Send button.
(() => {
  "use strict";
  if (window.__zsGeminiTap) return;
  window.__zsGeminiTap = true;

  function findQuill() {
    const ed = document.querySelector(".ql-editor");
    if (ed && ed.__quill) return ed.__quill;
    const qlc = ed ? ed.closest(".ql-container") : document.querySelector(".ql-container");
    if (qlc && qlc.__quill) return qlc.__quill;
    const rta = document.querySelector("rich-textarea");
    if (rta && rta.__quill) return rta.__quill;
    let cur = ed;
    while (cur && cur !== document.body) {
      if (cur.__quill) return cur.__quill;
      cur = cur.parentElement;
    }
    if (window.Quill && typeof window.Quill.find === "function") {
      try {
        const q = window.Quill.find(ed || qlc);
        if (q) return q;
      } catch {}
    }
    for (const el of [rta, qlc, ed]) {
      if (!el || !el.__ngContext__) continue;
      const ctx = el.__ngContext__;
      if (Array.isArray(ctx)) {
        for (const item of ctx) {
          if (item && typeof item === "object") {
            if (item.quill) return item.quill;
            if (item.__quill) return item.__quill;
            if (typeof item.setText === "function") return item;
          }
        }
      }
    }
    return null;
  }

  document.addEventListener("zs-gemini-type", (ev) => {
    let req = null;
    try { req = JSON.parse(ev.detail || "{}"); } catch { return; }
    const id = req.id;
    const text = String(req.text == null ? "" : req.text);
    const done = (out) => {
      try {
        document.dispatchEvent(new CustomEvent("zs-gemini-type-done", { detail: JSON.stringify(out) }));
      } catch {}
    };

    try {
      const q = findQuill();
      if (q && (typeof q.setText === "function" || typeof q.setContents === "function")) {
        const fullText = text + (text.endsWith("\n") ? "" : "\n");
        try {
          if (typeof q.setText === "function") {
            q.setText(fullText, "user");
          } else {
            q.setContents([{ insert: fullText }], "user");
          }
        } catch {
          if (typeof q.setText === "function") q.setText(fullText);
        }
        try { if (typeof q.emit === "function") q.emit("text-change", null, null, "user"); } catch {}
        done({ id, ok: true, len: text.length, path: "quill" });
        return;
      }

      const ed = document.querySelector(".ql-editor");
      if (ed) {
        ed.focus();
        try {
          const dt = new DataTransfer();
          dt.setData("text/plain", text);
          const pEv = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
          ed.dispatchEvent(pEv);
          done({ id, ok: true, len: text.length, path: "paste" });
          return;
        } catch {}
      }

      done({ id, ok: false, err: "no quill or paste target" });
    } catch (e) {
      done({ id, ok: false, err: String(e && e.message ? e.message : e) });
    }
  }, true);

  document.addEventListener("zs-gemini-send", (ev) => {
    let req = null;
    try { req = JSON.parse(ev.detail || "{}"); } catch {}
    const id = req && req.id;
    const done = (out) => {
      try {
        document.dispatchEvent(new CustomEvent("zs-gemini-send-done", { detail: JSON.stringify(out) }));
      } catch {}
    };
    try {
      const allButtons = [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && !b.disabled);
      const isSend = (b) => {
        const aria = (b.getAttribute("aria-label") || "").toLowerCase();
        if (/\b(send|kirim|envoyer|enviar|invia|senden)\b/i.test(aria) || aria.includes("send message") || aria.includes("kirim pesan")) return true;
        const icon = b.querySelector("mat-icon, span.google-symbols, span.material-symbols-outlined");
        if (icon) {
          const t = (icon.getAttribute("fonticon") || icon.textContent || "").trim().toLowerCase();
          if (t === "arrow_upward" || t === "send" || t === "send_spark") return true;
        }
        return false;
      };
      const btn = allButtons.find(isSend);
      if (btn) {
        btn.click();
        done({ id, ok: true, method: "button" });
        return;
      }
      const ed = document.querySelector(".ql-editor");
      if (ed) {
        const o = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
        ed.dispatchEvent(new KeyboardEvent("keydown", o));
        ed.dispatchEvent(new KeyboardEvent("keyup", o));
        done({ id, ok: true, method: "enter" });
        return;
      }
      done({ id, ok: false, err: "no send button or editor" });
    } catch (e) {
      done({ id, ok: false, err: String(e && e.message ? e.message : e) });
    }
  }, true);
})();
