/**
 * Monaco RAPID editor, side-by-side diff view, fallback textarea,
 * line decorations (live PP / simulator), and simulation issue markers.
 */

import { $, toast } from "./ui.js";

const RAPID_KEYWORDS = [
  "MODULE", "ENDMODULE", "PROC", "ENDPROC", "FUNC", "ENDFUNC", "TRAP", "ENDTRAP",
  "VAR", "PERS", "CONST", "LOCAL", "TASK", "GLOBAL", "TOOLDATA", "WOBJDATA",
  "SPEEDDATA", "ZONEDATA", "IF", "THEN", "ELSE", "ENDIF", "FOR", "FROM", "TO",
  "STEP", "ENDFOR", "WHILE", "ENDWHILE", "TEST", "CASE", "DEFAULT", "ENDTEST",
  "WAITTIME", "MoveL", "MoveJ", "MoveC", "MoveAbsJ", "Set", "Reset", "PulseDO",
  "WaitUntil", "TPWrite", "ErrWrite", "Stop", "EXIT", "RETURN", "CALL",
];

function registerRapidLanguage() {
  monaco.languages.register({ id: "rapid" });
  monaco.languages.setMonarchTokensProvider("rapid", {
    defaultToken: "",
    tokenPostfix: "",
    keywords: RAPID_KEYWORDS,
    operators: [":=", "=", "+", "-", "*", "/", "<", ">", "<=", ">=", "<>", "\\", "%"],
    symbols: /[:=><~&|+\-*\/\^%]+/,
    tokenizer: {
      root: [
        [/!.*$/, "comment"],
        [/[a-zA-Z_][\w_]*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
        [/[0-9]+(\.[0-9]+)?/, "number"],
        [/"/, "string", "@string"],
        [/[\[\]\(\)\{\},;]/, "delimiter"],
        [/@symbols/, { cases: { "@operators": "operator", "@default": "" } }],
      ],
      string: [[/[^"]+/, "string"], [/"/, "string", "@pop"]],
    },
  });
}

export function createEditorController({
  getActiveContent,
  hasOpenTabs,
  isDark,
  onChange,
  onReady,
  onStatus,
  onDiffChange,
}) {
  let monacoEditor = null, monacoDiffEditor = null, fallbackEditor = null;
  let monacoReady = false, monacoFailed = false, monacoLoadTimer = null;
  let suppressChange = false, diffMode = false;
  const decorations = new Map();

  function init() {
    if (!monacoLoadTimer) monacoLoadTimer = setTimeout(() => { monacoFailed = true; ensure(); }, 3000);
    if (typeof require === "undefined") { setTimeout(init, 100); return; }
    require.config({ paths: { vs: "https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs" } });
    require(["vs/editor/editor.main"], () => {
      clearTimeout(monacoLoadTimer);
      monacoLoadTimer = null;
      registerRapidLanguage();
      monacoReady = true;
      monaco.editor.setTheme(isDark() ? "vs-dark" : "vs");
      ensure();
    }, () => { monacoFailed = true; ensure(); });
  }

  function setValue(content) {
    if (diffMode) closeDiff();
    suppressChange = true;
    if (monacoEditor) monacoEditor.setValue(content);
    if (fallbackEditor) fallbackEditor.value = content;
    suppressChange = false;
  }

  function ensure() {
    if (!hasOpenTabs()) return;
    $("editor-placeholder").style.display = "none";
    if (monacoEditor || monacoDiffEditor) {
      setValue(getActiveContent());
      layout();
      return;
    }
    if (monacoReady) {
      if (fallbackEditor) { fallbackEditor.remove(); fallbackEditor = null; }
      monacoEditor = monaco.editor.create($("editor-container"), {
        value: getActiveContent(),
        language: "rapid",
        theme: isDark() ? "vs-dark" : "vs",
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
      });
      monacoEditor.onDidChangeModelContent(() => {
        if (!suppressChange) onChange(monacoEditor.getValue());
      });
      onReady?.();
      return;
    }
    if (monacoFailed && !fallbackEditor) {
      fallbackEditor = document.createElement("textarea");
      fallbackEditor.className = "editor-fallback";
      fallbackEditor.spellcheck = false;
      fallbackEditor.addEventListener("input", () => {
        if (!suppressChange) onChange(fallbackEditor.value);
      });
      $("editor-container").appendChild(fallbackEditor);
    }
    setValue(getActiveContent());
  }

  function showDiff(original, modified, statusText = "Diff: robot left, editor right") {
    if (!monacoReady) {
      toast("The editor is still loading — try Compare again in a moment.", { type: "info" });
      return;
    }
    diffMode = true;
    if (fallbackEditor) { fallbackEditor.remove(); fallbackEditor = null; }
    if (monacoEditor) { monacoEditor.dispose(); monacoEditor = null; decorations.clear(); }
    if (!monacoDiffEditor) {
      monacoDiffEditor = monaco.editor.createDiffEditor($("editor-container"), {
        theme: isDark() ? "vs-dark" : "vs",
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
        renderSideBySide: true,
        originalEditable: false,
      });
    }
    const prev = monacoDiffEditor.getModel();
    monacoDiffEditor.setModel({
      original: monaco.editor.createModel(original, "rapid"),
      modified: monaco.editor.createModel(modified, "rapid"),
    });
    prev?.original?.dispose();
    prev?.modified?.dispose();
    $("btn-diff-draft").textContent = "Close compare";
    onStatus?.(statusText);
    onDiffChange?.(true);
  }

  function closeDiff() {
    if (!diffMode && !monacoDiffEditor) return;
    diffMode = false;
    if (monacoDiffEditor) {
      const m = monacoDiffEditor.getModel();
      m?.original?.dispose();
      m?.modified?.dispose();
      monacoDiffEditor.dispose();
      monacoDiffEditor = null;
    }
    $("btn-diff-draft").textContent = "Compare";
    ensure();
    onDiffChange?.(false);
  }

  function setLineHighlight(channel, line, className, glyphClass) {
    if (!monacoEditor || diffMode) return false;
    const model = monacoEditor.getModel();
    const valid = Boolean(line && model && line <= model.getLineCount());
    const prev = decorations.get(channel) || [];
    decorations.set(channel, monacoEditor.deltaDecorations(
      prev,
      valid ? [{ range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className, linesDecorationsClassName: glyphClass } }] : []
    ));
    return valid;
  }

  function clearLineHighlight(channel) {
    if (!monacoEditor) { decorations.delete(channel); return; }
    const prev = decorations.get(channel) || [];
    if (prev.length) decorations.set(channel, monacoEditor.deltaDecorations(prev, []));
  }

  function revealLine(line, { center = true, focus = false } = {}) {
    if (!monacoEditor || !line) return;
    if (center) monacoEditor.revealLineInCenter(line);
    else monacoEditor.revealLineInCenterIfOutsideViewport(line);
    if (focus) {
      monacoEditor.setPosition({ lineNumber: line, column: 1 });
      monacoEditor.focus();
    }
  }

  function setSimIssues(issues, activeModule) {
    if (!monacoEditor || !monacoReady) return;
    const model = monacoEditor.getModel();
    if (!model) return;
    const sev = { error: monaco.MarkerSeverity.Error, warning: monaco.MarkerSeverity.Warning, info: monaco.MarkerSeverity.Info };
    monaco.editor.setModelMarkers(model, "rapid-sim", issues
      .filter((i) => i.line && i.module === activeModule && i.line <= model.getLineCount())
      .map((i) => ({
        severity: sev[i.severity] ?? monaco.MarkerSeverity.Info,
        message: `Simulation: ${i.message}`,
        startLineNumber: i.line,
        startColumn: model.getLineFirstNonWhitespaceColumn(i.line) || 1,
        endLineNumber: i.line,
        endColumn: model.getLineMaxColumn(i.line),
      })));
  }

  function clearSimIssues() {
    if (monacoEditor && monacoReady) monaco.editor.setModelMarkers(monacoEditor.getModel(), "rapid-sim", []);
  }

  function layout() { monacoEditor?.layout(); monacoDiffEditor?.layout(); }
  function resetCursor() { monacoEditor?.setScrollTop(0); monacoEditor?.setPosition({ lineNumber: 1, column: 1 }); }
  function setTheme(dark) { if (monacoReady) monaco.editor.setTheme(dark ? "vs-dark" : "vs"); }

  return {
    init, ensure, setValue, resetCursor, setTheme, layout,
    isDiffMode: () => diffMode,
    showDiff, closeDiff,
    setLineHighlight, clearLineHighlight, revealLine,
    setSimIssues, clearSimIssues,
  };
}
