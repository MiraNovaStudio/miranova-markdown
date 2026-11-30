// Copyright (c) 2026 MiraNova Studio
import * as vscode from 'vscode';

const HEADING_REGEX = /^(#{1,6})\s+(.+)$/;
const DEBOUNCE_MS = 200;

// Font size is injected through textDecoration because the decoration API has
// no fontSize field. The editor still lays the line out at the normal size, so
// a scaled line cannot be edited: the caret and the glyphs disagree. The
// heading under the cursor uses the normal size in every mode. A mouse click
// on a scaled heading is remapped onto the character that was painted.
const scaledStyles: Record<number, { scale: number; options: vscode.DecorationRenderOptions }> = {
  1: { scale: 1.6, options: { fontWeight: 'bold', textDecoration: 'none; font-size: 1.6em' } },
  2: { scale: 1.4, options: { fontWeight: 'bold', textDecoration: 'none; font-size: 1.4em' } },
  3: { scale: 1.2, options: { fontWeight: 'bold', textDecoration: 'none; font-size: 1.2em' } },
};

const boldType = vscode.window.createTextEditorDecorationType({ fontWeight: 'bold' });
const scaledTypes = new Map<number, vscode.TextEditorDecorationType>();
for (const [level, style] of Object.entries(scaledStyles)) {
  scaledTypes.set(Number(level), vscode.window.createTextEditorDecorationType(style.options));
}

const scaledLines = new WeakMap<vscode.TextEditor, Map<number, number>>();
let correctingCursor = false;

function selectionTouchesLine(editor: vscode.TextEditor, line: number): boolean {
  return editor.selections.some(
    (selection) => line >= selection.start.line && line <= selection.end.line
  );
}

function updateDecorations(editor: vscode.TextEditor): void {
  if (editor.document.languageId !== 'markdown') {
    scaledLines.delete(editor);
    return;
  }

  const scaledRanges = new Map<number, vscode.Range[]>();
  for (const level of scaledTypes.keys()) {
    scaledRanges.set(level, []);
  }
  const boldRanges: vscode.Range[] = [];
  const scales = new Map<number, number>();

  for (let i = 0; i < editor.document.lineCount; i++) {
    const line = editor.document.lineAt(i);
    const match = HEADING_REGEX.exec(line.text);
    if (!match) {
      continue;
    }

    const level = match[1].length;
    const scaled = scaledStyles[level];
    if (scaled && !selectionTouchesLine(editor, i)) {
      scaledRanges.get(level)!.push(line.range);
      scales.set(i, scaled.scale);
    } else {
      boldRanges.push(line.range);
    }
  }

  scaledLines.set(editor, scales);
  for (const [level, type] of scaledTypes) {
    editor.setDecorations(type, scaledRanges.get(level)!);
  }
  editor.setDecorations(boldType, boldRanges);
}

function correctMouseSelection(editor: vscode.TextEditor): void {
  const scales = scaledLines.get(editor);
  if (!scales || scales.size === 0) {
    return;
  }

  let changed = false;
  const next = editor.selections.map((selection) => {
    const anchor = correctPosition(editor, scales, selection.anchor);
    const active = correctPosition(editor, scales, selection.active);
    if (anchor.isEqual(selection.anchor) && active.isEqual(selection.active)) {
      return selection;
    }
    changed = true;
    return new vscode.Selection(anchor, active);
  });

  if (changed) {
    editor.selections = next;
  }
}

function correctPosition(
  editor: vscode.TextEditor,
  scales: Map<number, number>,
  position: vscode.Position
): vscode.Position {
  const scale = scales.get(position.line);
  if (!scale) {
    return position;
  }
  const lineLength = editor.document.lineAt(position.line).text.length;
  const character = Math.min(lineLength, Math.max(0, Math.round(position.character / scale)));
  return new vscode.Position(position.line, character);
}

let debounceTimer: NodeJS.Timeout | undefined;

function debouncedUpdate(editor: vscode.TextEditor): void {
  if (debounceTimer) {
    globalThis.clearTimeout(debounceTimer);
  }
  debounceTimer = globalThis.setTimeout(() => updateDecorations(editor), DEBOUNCE_MS);
}

export function activateHeadingDecorations(context: vscode.ExtensionContext): void {
  if (vscode.window.activeTextEditor) {
    updateDecorations(vscode.window.activeTextEditor);
  }

  context.subscriptions.push(
    boldType,
    ...scaledTypes.values(),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        updateDecorations(editor);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor.document.languageId !== 'markdown') {
        return;
      }
      if (!correctingCursor && event.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
        correctingCursor = true;
        try {
          correctMouseSelection(event.textEditor);
        } finally {
          correctingCursor = false;
        }
      }
      updateDecorations(event.textEditor);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      const editor = vscode.window.activeTextEditor;
      if (editor && event.document === editor.document) {
        debouncedUpdate(editor);
      }
    })
  );
}
