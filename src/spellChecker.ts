// Copyright (c) 2026 MiraNova Studio
import * as vscode from 'vscode';

const DIAGNOSTIC_SOURCE = 'MiraNova Markdown';
const USER_WORDS_KEY = 'spellcheck.userWords';
const DEBOUNCE_MS = 300;
const MAX_SUGGESTIONS = 5;

interface Suggestion {
  word: string;
  wordAdjustedToMatchCase?: string;
  isPreferred?: boolean;
}

interface SpellingIssue {
  text: string;
  offset: number;
  length?: number;
  suggestions?: string[];
  suggestionsEx?: Suggestion[];
}

interface SpellModule {
  spellCheckDocument(
    document: { uri: string; text: string; languageId: string },
    options: { generateSuggestions: boolean; numSuggestions: number },
    settings: { language: string; words: string[] }
  ): Promise<{ issues: SpellingIssue[] }>;
  clearCachedFiles(): Promise<void>;
}

interface SpellingHit {
  word: string;
  offset: number;
  length: number;
  line: number;
  suggestions: string[];
}

interface DictionaryRequest {
  word: string;
  where: 'workspace' | 'user';
  uri: string;
}

const hitsByUri = new Map<string, SpellingHit[]>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const checkGeneration = new Map<string, number>();

let spellModule: Promise<SpellModule> | undefined;
let diagnostics: vscode.DiagnosticCollection;
let statusItem: vscode.StatusBarItem;
let extensionContext: vscode.ExtensionContext;

function loadSpellModule(): Promise<SpellModule> {
  // cspell-lib is ESM. A TypeScript dynamic import() is compiled into require(),
  // which cannot load it, so the import stays a real runtime import().
  const importEsm = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<SpellModule>;
  spellModule ??= importEsm('cspell-lib');
  return spellModule;
}

export function activateSpellChecker(context: vscode.ExtensionContext): void {
  extensionContext = context;
  diagnostics = vscode.languages.createDiagnosticCollection('miraMarkdown.spelling');
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'miraMarkdown.showSpelling';
  statusItem.name = 'MiraNova Markdown Spelling';

  const provider: vscode.CodeActionProvider = {
    provideCodeActions(document, _range, actionContext) {
      return actionContext.diagnostics
        .filter((diagnostic) => diagnostic.source === DIAGNOSTIC_SOURCE)
        .flatMap((diagnostic) => codeActionsFor(document, diagnostic));
    },
  };

  context.subscriptions.push(
    diagnostics,
    statusItem,
    vscode.languages.registerCodeActionsProvider(
      { language: 'markdown' },
      provider,
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    ),
    vscode.commands.registerCommand('miraMarkdown.showSpelling', () => reviewSpelling()),
    vscode.commands.registerCommand('miraMarkdown.addSpellingWord', (request: DictionaryRequest) => addWord(request)),
    vscode.commands.registerCommand('miraMarkdown.addWordToWorkspace', () => addWordAtCursor('workspace')),
    vscode.commands.registerCommand('miraMarkdown.addWordToUser', () => addWordAtCursor('user')),
    vscode.workspace.onDidOpenTextDocument((document) => schedule(document)),
    vscode.workspace.onDidChangeTextDocument((event) => schedule(event.document)),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const key = document.uri.toString();
      diagnostics.delete(document.uri);
      hitsByUri.delete(key);
      checkGeneration.delete(key);
      const timer = pendingTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        pendingTimers.delete(key);
      }
      updateStatus();
    }),
    vscode.window.onDidChangeTextEditorSelection(() => updateSpellingMenu()),
    vscode.window.onDidChangeActiveTextEditor(() => {
      const editor = vscode.window.activeTextEditor;
      if (editor && isSpellCheckEnabled() && editor.document.languageId === 'markdown') {
        if (!hitsByUri.has(editor.document.uri.toString())) {
          schedule(editor.document);
        }
      }
      updateStatus();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('miraMarkdown.spellCheck.enabled')) {
        refreshAll();
      }
    })
  );

  refreshAll();
}

function isSpellCheckEnabled(): boolean {
  return vscode.workspace.getConfiguration('miraMarkdown').get<boolean>('spellCheck.enabled', true);
}

function refreshAll(): void {
  if (!isSpellCheckEnabled()) {
    diagnostics.clear();
    hitsByUri.clear();
    updateStatus();
    return;
  }
  for (const document of vscode.workspace.textDocuments) {
    schedule(document);
  }
  updateStatus();
}

function schedule(document: vscode.TextDocument): void {
  if (document.languageId !== 'markdown' || !isSpellCheckEnabled()) {
    return;
  }
  const key = document.uri.toString();
  const existing = pendingTimers.get(key);
  if (existing) {
    clearTimeout(existing);
  }
  pendingTimers.set(key, setTimeout(() => {
    pendingTimers.delete(key);
    void checkDocument(document);
  }, DEBOUNCE_MS));
}

async function checkDocument(document: vscode.TextDocument): Promise<void> {
  const key = document.uri.toString();
  const generation = (checkGeneration.get(key) ?? 0) + 1;
  checkGeneration.set(key, generation);
  const version = document.version;

  try {
    const hits = await findMisspellings(document);
    if (checkGeneration.get(key) !== generation || document.version !== version) {
      return;
    }
    hitsByUri.set(key, hits);
    diagnostics.set(document.uri, hits.map((hit) => toDiagnostic(document, hit)));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Spell check failed';
    statusItem.tooltip = message;
  }
  updateStatus();
}

async function findMisspellings(document: vscode.TextDocument): Promise<SpellingHit[]> {
  const cspell = await loadSpellModule();
  const text = maskNonProse(document.getText());
  const result = await cspell.spellCheckDocument(
    { uri: document.uri.toString(), text, languageId: 'plaintext' },
    { generateSuggestions: true, numSuggestions: MAX_SUGGESTIONS },
    { language: 'en', words: userWords() }
  );

  return result.issues.map((issue) => {
    const length = issue.length ?? issue.text.length;
    const position = document.positionAt(issue.offset);
    return {
      word: issue.text,
      offset: issue.offset,
      length,
      line: position.line,
      suggestions: suggestionLabels(issue).slice(0, MAX_SUGGESTIONS),
    };
  });
}

function suggestionLabels(issue: SpellingIssue): string[] {
  const detailed = issue.suggestionsEx ?? [];
  const ordered = [...detailed].sort((a, b) => Number(Boolean(b.isPreferred)) - Number(Boolean(a.isPreferred)));
  const labels = ordered.map((suggestion) => suggestion.wordAdjustedToMatchCase || suggestion.word);
  const combined = labels.length > 0 ? labels : (issue.suggestions ?? []);
  const seen = new Set<string>();
  return combined.filter((label) => {
    if (!label || label.toLowerCase() === issue.text.toLowerCase() || seen.has(label)) {
      return false;
    }
    seen.add(label);
    return true;
  });
}

function toDiagnostic(document: vscode.TextDocument, hit: SpellingHit): vscode.Diagnostic {
  const start = document.positionAt(hit.offset);
  const end = document.positionAt(hit.offset + hit.length);
  const suggestionText = hit.suggestions.length > 0
    ? ` — ${hit.suggestions.join(', ')}`
    : '';
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(start, end),
    `${hit.word}${suggestionText}`,
    vscode.DiagnosticSeverity.Information
  );
  diagnostic.source = DIAGNOSTIC_SOURCE;
  diagnostic.code = hit.word;
  return diagnostic;
}

function codeActionsFor(document: vscode.TextDocument, diagnostic: vscode.Diagnostic): vscode.CodeAction[] {
  const hit = hitForDiagnostic(document, diagnostic);
  if (!hit) {
    return [];
  }

  const fixes = hit.suggestions.map((suggestion, index) => {
    const action = new vscode.CodeAction(
      `Replace with “${suggestion}”`,
      vscode.CodeActionKind.QuickFix
    );
    action.diagnostics = [diagnostic];
    action.isPreferred = index === 0;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, diagnostic.range, suggestion);
    action.edit = edit;
    return action;
  });

  const workspace = dictionaryAction(document, diagnostic, hit.word, 'workspace', 'Add “' + hit.word + '” to workspace dictionary');
  const personal = dictionaryAction(document, diagnostic, hit.word, 'user', 'Add “' + hit.word + '” to your dictionary');
  return [...fixes, workspace, personal];
}

function dictionaryAction(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic,
  word: string,
  where: 'workspace' | 'user',
  title: string
): vscode.CodeAction {
  const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.command = {
    command: 'miraMarkdown.addSpellingWord',
    title,
    arguments: [{ word, where, uri: document.uri.toString() } satisfies DictionaryRequest],
  };
  return action;
}

function hitAtCursor(editor: vscode.TextEditor): SpellingHit | undefined {
  const hits = hitsByUri.get(editor.document.uri.toString());
  if (!hits) {
    return undefined;
  }
  const start = editor.document.offsetAt(editor.selection.start);
  const end = editor.document.offsetAt(editor.selection.end);
  return hits.find((hit) => {
    const hitEnd = hit.offset + hit.length;
    const overlaps = start < hitEnd && end > hit.offset;
    const caretOnWord = editor.selection.isEmpty && start >= hit.offset && start <= hitEnd;
    return overlaps || caretOnWord;
  });
}

let spellingMenuVisible = false;

function updateSpellingMenu(): void {
  const editor = vscode.window.activeTextEditor;
  const visible = editor?.document.languageId === 'markdown' && hitAtCursor(editor) !== undefined;
  if (visible === spellingMenuVisible) {
    return;
  }
  spellingMenuVisible = visible;
  void vscode.commands.executeCommand('setContext', 'miraMarkdown.spellingWord', visible);
}

async function addWordAtCursor(where: 'workspace' | 'user'): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const hit = hitAtCursor(editor);
  if (!hit) {
    return;
  }
  await addWord({ word: hit.word, where, uri: editor.document.uri.toString() });
}

function hitForDiagnostic(document: vscode.TextDocument, diagnostic: vscode.Diagnostic): SpellingHit | undefined {
  const offset = document.offsetAt(diagnostic.range.start);
  return hitsByUri.get(document.uri.toString())?.find((hit) => hit.offset === offset);
}

function updateStatus(): void {
  updateSpellingMenu();
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'markdown' || !isSpellCheckEnabled()) {
    statusItem.hide();
    return;
  }

  const hits = hitsByUri.get(editor.document.uri.toString());
  if (!hits) {
    statusItem.hide();
    return;
  }
  if (hits.length === 0) {
    statusItem.text = '$(check) Spelling';
    statusItem.tooltip = 'Spelling looks good';
    statusItem.backgroundColor = undefined;
  } else {
    const label = hits.length === 1 ? '1 suggestion' : `${hits.length} suggestions`;
    statusItem.text = `$(lightbulb) ${hits.length}`;
    statusItem.tooltip = `${label}. Click to review.`;
    statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  }
  statusItem.show();
}

async function reviewSpelling(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'markdown') {
    return;
  }
  const hits = hitsByUri.get(editor.document.uri.toString()) ?? [];
  if (hits.length === 0) {
    vscode.window.setStatusBarMessage('Spelling looks good', 2000);
    return;
  }

  const picked = await vscode.window.showQuickPick(
    hits.map((hit) => ({
      label: hit.word,
      description: `line ${hit.line + 1}`,
      detail: hit.suggestions.length > 0 ? hit.suggestions.join('   ') : 'No suggestions',
      hit,
    })),
    { title: 'Spelling', placeHolder: 'Choose a word', matchOnDescription: true, matchOnDetail: true }
  );
  if (!picked) {
    return;
  }

  const start = editor.document.positionAt(picked.hit.offset);
  const end = editor.document.positionAt(picked.hit.offset + picked.hit.length);
  editor.selection = new vscode.Selection(start, end);
  editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter);

  const choices: Array<vscode.QuickPickItem & { action: 'replace' | 'workspace' | 'user'; suggestion?: string }> = [
    ...picked.hit.suggestions.map((suggestion) => ({
      label: `$(replace) ${suggestion}`,
      action: 'replace' as const,
      suggestion,
    })),
    { label: '$(book) Add to workspace dictionary', action: 'workspace' as const },
    { label: '$(account) Add to your dictionary', action: 'user' as const },
  ];
  const choice = await vscode.window.showQuickPick(choices, {
    title: picked.hit.word,
    placeHolder: 'Choose a fix',
  });
  if (!choice) {
    return;
  }
  if (choice.action === 'replace' && choice.suggestion) {
    await replaceWord(editor.document, picked.hit, choice.suggestion);
    return;
  }
  if (choice.action === 'workspace' || choice.action === 'user') {
    await addWord({ word: picked.hit.word, where: choice.action, uri: editor.document.uri.toString() });
  }
}

async function replaceWord(document: vscode.TextDocument, hit: SpellingHit, suggestion: string): Promise<void> {
  const start = document.positionAt(hit.offset);
  const end = document.positionAt(hit.offset + hit.length);
  const range = new vscode.Range(start, end);
  if (document.getText(range) !== hit.word) {
    vscode.window.setStatusBarMessage('That word changed. Check spelling again.', 2500);
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, range, suggestion);
  await vscode.workspace.applyEdit(edit);
}

async function addWord(request: DictionaryRequest): Promise<void> {
  if (request.where === 'workspace') {
    const added = await addWorkspaceWord(request);
    if (!added) {
      return;
    }
  } else {
    await addUserWord(request.word);
    vscode.window.setStatusBarMessage(`Added “${request.word}” to your dictionary`, 2500);
  }
  const cspell = await loadSpellModule();
  await cspell.clearCachedFiles();
  refreshAll();
}

async function addWorkspaceWord(request: DictionaryRequest): Promise<boolean> {
  const documentUri = vscode.Uri.parse(request.uri);
  const folder = vscode.workspace.getWorkspaceFolder(documentUri) ?? vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    await addUserWord(request.word);
    vscode.window.setStatusBarMessage(`Added “${request.word}” to your dictionary`, 2500);
    return true;
  }

  const configUri = vscode.Uri.joinPath(folder.uri, 'cspell.json');
  let settings: { version?: string; words?: unknown; language?: string } = {};
  let exists = true;
  try {
    const raw = await vscode.workspace.fs.readFile(configUri);
    settings = JSON.parse(Buffer.from(raw).toString('utf8')) as typeof settings;
  } catch (error) {
    const missing = error instanceof vscode.FileSystemError && error.code === 'FileNotFound';
    if (!missing) {
      vscode.window.showErrorMessage('Could not read cspell.json. The word was not added.');
      return false;
    }
    exists = false;
    settings = { version: '0.2', language: 'en', words: [] };
  }

  const words = Array.isArray(settings.words) ? settings.words.filter((word): word is string => typeof word === 'string') : [];
  if (!words.some((word) => word.toLowerCase() === request.word.toLowerCase())) {
    words.push(request.word);
    words.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }
  settings.words = words;
  if (!settings.version) {
    settings.version = '0.2';
  }
  await vscode.workspace.fs.writeFile(configUri, Buffer.from(`${JSON.stringify(settings, null, 2)}\n`, 'utf8'));
  const where = exists ? 'cspell.json' : 'a new cspell.json';
  vscode.window.setStatusBarMessage(`Added “${request.word}” to ${where}`, 2500);
  return true;
}

async function addUserWord(word: string): Promise<void> {
  const words = userWords();
  if (!words.some((existing) => existing.toLowerCase() === word.toLowerCase())) {
    words.push(word);
    words.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    await extensionContext.globalState.update(USER_WORDS_KEY, words);
  }
}

function userWords(): string[] {
  return extensionContext.globalState.get<string[]>(USER_WORDS_KEY, []).slice();
}

function maskNonProse(source: string): string {
  return applyMasks(source, proseMaskRanges(source));
}

function proseMaskRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const frontMatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(source);
  if (frontMatter && frontMatter.index === 0) {
    ranges.push([0, frontMatter[0].length]);
  }

  for (const match of source.matchAll(/<!--[\s\S]*?-->/g)) {
    const start = match.index ?? 0;
    ranges.push([start, start + match[0].length]);
  }

  const lines = source.split('\n');
  let offset = 0;
  let fence: { char: string; count: number; check: boolean } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const content = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const lineStart = offset;
    const lineEnd = lineStart + content.length;

    if (fence) {
      const close = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(content);
      if (close && close[2][0] === fence.char && close[2].length >= fence.count) {
        ranges.push([lineStart, lineEnd]);
        fence = undefined;
      } else if (fence.check) {
        maskInline(content, lineStart, ranges);
      } else {
        ranges.push([lineStart, lineEnd]);
      }
    } else {
      const open = /^( {0,3})(`{3,}|~{3,})[ \t]*([^`~\n]*)$/.exec(content);
      if (open) {
        const marker = open[2];
        const info = open[3].trim().split(/\s+/)[0] ?? '';
        ranges.push([lineStart, lineEnd]);
        fence = { char: marker[0], count: marker.length, check: info.toLowerCase() === 'lyric' };
      } else {
        maskInline(content, lineStart, ranges);
      }
    }

    offset += raw.length;
    if (index < lines.length - 1) {
      offset += 1;
    }
  }
  return ranges;
}

function maskInline(line: string, lineStart: number, ranges: Array<[number, number]>): void {
  const patterns = [
    /(`+)(?:(?!\1).)+\1/g,
    /https?:\/\/[^\s<>)]+/gi,
    /\]\([^)\n]+\)/g,
    /<\/?[A-Za-z][^>\n]*>/g,
    /^ {0,3}\[[^\]]+\]:[ \t]+\S+/g,
  ];
  for (const pattern of patterns) {
    for (const match of line.matchAll(pattern)) {
      const start = match.index ?? 0;
      ranges.push([lineStart + start, lineStart + start + match[0].length]);
    }
  }
}

function applyMasks(source: string, ranges: Array<[number, number]>): string {
  const merged: Array<[number, number]> = [];
  for (const range of ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1]) {
      previous[1] = Math.max(previous[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }

  let output = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    const from = Math.max(start, cursor);
    const to = Math.min(end, source.length);
    if (to <= from) {
      continue;
    }
    output += source.slice(cursor, from);
    output += source.slice(from, to).replace(/[^\n\r]/g, ' ');
    cursor = to;
  }
  output += source.slice(cursor);
  return output;
}
