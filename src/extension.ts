/**
 * Extension Entry Point – VS Code host integration for `corex lsp` and `corex fmt`.
 *
 * Activates lazily on `.cx` documents or `corex.toml` workspaces, gates all binary execution
 * behind `workspace.isTrusted`, synchronizes `file:` buffers, maps LSP 3.17 features onto the
 * VS Code host API, and supervises server restarts.
 *
 * Enforces bounded caches, `75 ms` watcher debouncing, and `<= 4` crash restarts per `60 s`.
 */

import {
  CodeAction,
  CodeActionKind,
  CodeLens,
  Color,
  ColorInformation,
  ColorPresentation,
  ColorThemeKind,
  commands,
  CompletionItem,
  CompletionList,
  Diagnostic,
  DiagnosticRelatedInformation,
  DocumentHighlight,
  DocumentSymbol,
  EndOfLine,
  env,
  EventEmitter,
  Hover,
  InlayHint,
  languages,
  Location,
  MarkdownString,
  ParameterInformation,
  Position,
  QuickPickItemKind,
  Range,
  Selection,
  SemanticTokens,
  SemanticTokensEdit,
  SemanticTokensEdits,
  SemanticTokensLegend,
  SignatureHelp,
  SignatureInformation,
  SnippetString,
  StatusBarAlignment,
  SymbolInformation,
  TextEdit,
  ThemeColor,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
} from 'vscode';
import type {
  CancellationToken,
  CodeActionContext,
  Command,
  CompletionItemKind,
  CompletionItemTag,
  DiagnosticCollection,
  DiagnosticSeverity,
  DiagnosticTag,
  Disposable,
  DocumentHighlightKind,
  DocumentSelector,
  ExtensionContext,
  FormattingOptions,
  InlayHintKind,
  QuickPickItem,
  ReferenceContext,
  StatusBarItem,
  SymbolKind,
  SymbolTag,
  Terminal,
  TextDocument,
  TextEditor,
  TextEditorDecorationType,
} from 'vscode';
import {
  COREX_ID,
  COREX_TOML,
  findProjectToml,
  isInternalCoreEnabled,
  noop,
  NOT_FOUND_REASON,
  pathDirname,
  resolveCorexBinary,
} from '@/binary';
import {
  clearTimer,
  hasArrayProp,
  INTERNAL_CORE_FLAG,
  isArray,
  isCanceled,
  isJsonRpcRequestError,
  isRecord,
  isStr,
  isValidUri,
  LSP_REQUEST_CANCELED,
  OFF_WORD,
  runCorexFmtCli,
  setTimer,
  startLspClient,
  STOPPED_WORD,
  TEXT_DOC_PREFIX,
  withDocUri,
} from '@/client';
import {
  getCorexWorkspaceConfig,
  hasServerRestartConfigChange,
  invalidateConfigCache,
  readExtensionConfig,
} from '@/config';
import type {
  BinaryResolutionResult,
  ExtensionConfig,
  LspClientSession,
  LspCodeAction,
  LspColor,
  LspColorInformation,
  LspColorPresentation,
  LspCompletionItem,
  LspDiagnostic,
  LspDocumentHighlight,
  LspDocumentSymbol,
  LspFileChangeType,
  LspFileEvent,
  LspFileRename,
  LspInlayHint,
  LspLocation,
  LspPosition,
  LspPublishDiagnosticsParams,
  LspRange,
  LspSemanticTokensEdit,
  LspSignatureInformation,
  LspSymbolInformation,
  LspTextEdit,
  LspWorkspaceFolder,
} from '@/types';
import {
  disposeLogger,
  formatProcessExitDetail,
  logDebug,
  logError,
  logInfo,
  logTrace,
  logWarn,
  showOutputChannel,
} from '@/utils/logger';

// ---------------------------------------- TYPES ----------------------------------------

/** Status-bar Codicon identifier (`check-all`, `check`, `sync~spin`, `warning`, `error`, `circle-slash`). */
type StatusIcon = 'check' | 'check-all' | 'circle-slash' | 'error' | 'sync~spin' | 'warning';

/** Error handling policy for `requestLsp` (`'swallow'`, `'busy'`, or `'rethrow'`). */
type QueryErrorMode = 'busy' | 'rethrow' | 'swallow';

/** Session transition policy passed to `reconcileSession`. */
type ReconcileMode = 'fresh' | 'keep' | 'stop';

/** Theme foreground tint mode passed to `wrapThemeSpan`. */
type ThemeSpanTone = 'deemphasized' | 'error' | 'none' | 'warning';

/** Interactive item inside the CoreX status-bar QuickPick menu (`corex.showStatusMenu`). */
interface StatusMenuEntry extends QuickPickItem {
  /** Callback invoked when the user selects this menu entry. */
  readonly action?: () => unknown;
}

/** Resolved toolchain binary, `--internal-core` mode, working directory, and workspace folders. */
interface ResolvedToolchain {
  /** Binary discovery result across settings, workspace builds, `$COREX_HOME`, and `PATH`. */
  readonly binaryResult: BinaryResolutionResult;
  /** Working directory for `corex lsp` or integrated terminal commands. */
  readonly cwd: string | undefined;
  /** Whether `--internal-core` is active for this workspace. */
  readonly isInternalCore: boolean;
  /** Canonical local `file:` workspace folders sent during `initialize`. */
  readonly workspaceFolders: readonly LspWorkspaceFolder[];
}

/** Snapshot of active extension services rendered by the status bar and QuickPick menu. */
interface ServiceStatusSnapshot {
  /** Running `corex lsp` session, if initialized and active. */
  readonly client: LspClientSession | undefined;
  /** Validated `corex.*` workspace settings snapshot. */
  readonly config: ExtensionConfig;
  /** Whether document formatting is currently active. */
  readonly isFormatterActive: boolean;
  /** Human-readable Language Server status detail for menus and tooltips. */
  readonly lspDetail: string;
}

// --------------------------------------- CONSTS ----------------------------------------

/** Extension display title across status-bar, terminal, and notifications. */
const COREX_TITLE = 'CoreX';

/** Local `file:` URI scheme literal. */
const FILE_SCHEME = 'file';

/** Document selector matching local `file:` CoreX source buffers (`untitled:` excluded). */
const COREX_SELECTOR: DocumentSelector = { language: COREX_ID, scheme: FILE_SCHEME };

/** Source-level `source.fixAll.corex` code-action kind applied on save or `corex.fixAll`. */
const FIX_ALL_COREX_KIND = CodeActionKind.SourceFixAll.append(COREX_ID);

/** Single-character triggers registered on `CompletionItemProvider`. */
const COMPLETION_TRIGGERS = ['.', '@', ':', '/', '^', '=', '!', '?', '['] as const;

/** Single-character triggers registered on `SignatureHelpProvider`. */
const SIGNATURE_TRIGGERS = ['(', ',', '['] as const;

/** Command ID applying all `isPreferred` machine-applicable fixes in the active editor. */
const CMD_FIX_ALL = 'corex.fixAll';

/** Built-in VS Code command opening the Settings UI filtered by query. */
const CMD_OPEN_SETTINGS = 'workbench.action.openSettings';

/** Command ID hydrating CodeLens locations and opening VS Code's Peek Locations widget. */
const CMD_PEEK_LOCATIONS = 'corex.peekLocations';

/** Command ID starting or restarting `corex lsp`. */
const CMD_RESTART_SERVER = 'corex.restartServer';

/** Command ID running `corex bench` in the integrated terminal. */
const CMD_RUN_BENCH = 'corex.runBench';

/** Command ID running `corex run` in the integrated terminal. */
const CMD_RUN_MAIN = 'corex.runMain';

/** Command ID running `corex test` in the integrated terminal. */
const CMD_RUN_TEST = 'corex.runTest';

/** Command ID revealing the `CoreX` output channel. */
const CMD_SHOW_OUTPUT = 'corex.showOutputChannel';

/** Command ID opening the interactive CoreX status-bar QuickPick menu. */
const CMD_SHOW_STATUS_MENU = 'corex.showStatusMenu';

/** Command ID manually stopping `corex lsp`. */
const CMD_STOP_SERVER = 'corex.stopServer';

/** Command ID toggling `corex.codeLens.enable`. */
const CMD_TOGGLE_CODE_LENS = 'corex.toggleCodeLens';

/** Command ID toggling `corex.format.enable`. */
const CMD_TOGGLE_FORMAT = 'corex.toggleFormat';

/** Command ID toggling `corex.inlayHints.enable`. */
const CMD_TOGGLE_INLAY_HINTS = 'corex.toggleInlayHints';

/** Shared warning message logged and displayed when no `corex` binary is found. */
const BINARY_NOT_FOUND_MSG = 'Not found.';

/** Error message thrown when `prepareRename` rejects a non-renameable position. */
const CANNOT_RENAME_MSG = 'This symbol cannot be renamed.';

/** Shared `'Output'` action button and tooltip link label. */
const OUTPUT_LABEL = 'Output';

/** Shared `'Settings'` action button and tooltip link label. */
const SETTINGS_LABEL = 'Settings';

/** Shared `'Restart'` action button and tooltip link label. */
const RESTART_LABEL = 'Restart';

/** Three-per-em-padded middle-dot separator (`U+2004 U+00B7 U+2004`). */
const DOT_SEPARATOR = ' · ';

/** Figure-space-padded bullet separator (`U+2007 U+2022 U+2007`). */
const BULLET_SEPARATOR = ' • ';

/** Maximum entries retained in bounded URI LRU maps (`pullResultIds`, `unusedDocRanges`, `pendingWatchedEvents`). */
const MAX_BOUNDED_CACHE_ENTRIES = 512;

/** Viewport decoration debounce interval (ms). */
const DECORATION_DEBOUNCE_DELAY = 35;

/** `FileSystemWatcher` batching debounce interval (ms). */
const WATCHER_DEBOUNCE_DELAY = 75;

/** Sliding window duration for the `corex lsp` crash supervisor (ms; 60 s). */
const CRASH_WINDOW_DURATION = 60_000;

/** Maximum automatic `corex lsp` crash restarts allowed within `CRASH_WINDOW_DURATION`. */
const MAX_CRASH_RESTARTS = 4;

/** Base exponential backoff delay before the first automatic crash restart (ms). */
const BASE_CRASH_BACKOFF_DELAY = 250;

/** Single-line quoted string or character literal sub-pattern interpolated into `LINE_TOKEN_RX`. */
const QUOTED_LITERAL_SOURCE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/.source;

// ----------------------------------- REGEX PATTERNS ------------------------------------

/** Matches comments, multiline string openers, single-line strings/chars, and numeric `_type` suffixes. */
const LINE_TOKEN_RX = new RegExp(
  [
    /\/(?:[/|#].*|\*.*?(?:\*\/|$))/.source,
    /(?:\b(?:(?:f|b?r)(?<openHashes>#*)|b)|(?<![\w"#]))(?<openQuote>")$/.source,
    /\b(?:f(?=#)|b?r)(?<inlineHashes>#*)"/.source,
    /\bf"(?:\\.|[^"\\{]|\{\{|\{(?!\{)(?:@|\{(?:@|[^"{}'])*\}|[^"{}'])*\})*"?/.source,
    /(?:\bb)?(?:@|["'].*)/.source,
    [
      /\b(?:0(?:[xX][\da-fA-F_]+|[bBoO][\d_]+)(?=_?[iu])|\d[\d_]*(?:(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?(?=_?f))?)/
        .source,
      /(?<!_)(?<numSuffix>_?(?:[iu](?:8|16|128|size)|[iuf](?:32|64)))\b/.source,
    ].join(''),
    /\w+/.source,
  ]
    .join('|')
    .replaceAll('@', QUOTED_LITERAL_SOURCE),
  'g'
);

/** Matches the leading-indentation closing delimiter (`"…` or `"###`) of a multiline CoreX string. */
const MULTILINE_CLOSE_RX = /^(?<indent> *)"(?<hashes>#*)(?!\w)/;

/** Matches pure `_ = ident;` discard statements eligible for muted opacity dimming. */
const PURE_DISCARD_RX = /(?<=^\s*)_\s*=\s*(?:[a-z][a-z\d_]*|_\w+)\s*;(?=\s*(?:$|\/\/))/;

/** Matches inline Markdown `` `code` `` spans inside themed HTML status or hover text. */
const INLINE_CODE_SPAN_RX = /`[^`\n]+`/g;

/** Matches fenced/inline Markdown code spans (to skip) or `⚠`/`✗` hover callout segments (to tint). */
const HOVER_CALLOUT_OR_CODE_RX =
  /```[\s\S]*?```|~~~[\s\S]*?~~~|``[^`\n]*(?:`(?!`)[^`\n]*)*``|`[^`\n]*`|[⚠✗] [^\n •<]+/g;

/** Matches trailing `\n<sub>…</sub>` contract footers inside hover Markdown blocks. */
const HOVER_FOOTER_SUB_RX = /(?<=\n<sub>)[\s\S]*?(?=<\/sub>)/g;

/** Matches `//`, `/|`, or `/#` line-comment token prefixes (excluding `/*` block comments). */
const LINE_COMMENT_PREFIX_RX = /^\/[^*]/;

/** Matches Markdown inline emphasis/strikethrough surround characters inside `.cx` comments. */
const COMMENT_SURROUND_CHAR_RX = /^[*_~]$/;

/** Matches workspace-relative build, cache, and VCS directories ignored by `FileSystemWatcher`. */
const IGNORED_WATCHER_PATH_RX = /(?:^|\/)(?:\.(?:corex|git)|build|node_modules|zig-out)(?:\/|$)/;

/** Matches PowerShell executable names (`pwsh` or `powershell`). */
const PWSH_SHELL_RX = /pwsh|powershell/i;

/** Matches Windows `cmd.exe` shell paths. */
const CMD_SHELL_RX = /cmd(?:\.exe)?$/i;

/** Matches outer wire quotes and escaped inner quotes on CodeLens test/bench filter arguments. */
const WIRE_FILTER_QUOTE_RX = /^"|"$|\\(?=")/g;

/** Matches `CR` or `LF` characters for single-line integrated terminal command normalization. */
const NEWLINE_COLLAPSE_RX = /[\r\n]+/g;

// -------------------------------------- INTERNALS --------------------------------------

// ----------------------- Session State ------------------------

/** Active `corex lsp` session set strictly after initialization succeeds. */
let activeClient: LspClientSession | undefined = undefined;

/** Promise resolving to the ready `LspClientSession` for the current startup generation. */
let sessionPromise: Promise<LspClientSession | undefined> = Promise.resolve(undefined);

/** VS Code Problems panel collection for `corex` diagnostics. */
let diagnosticCollection: DiagnosticCollection | undefined = undefined;

/** Event emitter refreshing inline CodeLenses on config or server changes. */
let codeLensEmitter: EventEmitter<void> | undefined = undefined;

/** Event emitter refreshing editor inlay hints and semantic tokens on config or server changes. */
let inlayHintsEmitter: EventEmitter<void> | undefined = undefined;

/** Lazily created status-bar item (`CoreX`). */
let statusBarItem: StatusBarItem | undefined = undefined;

/** Reused integrated `Terminal` instance for `corex.runTest` and `corex.runBench`. */
let runnerTerminal: Terminal | undefined = undefined;

/** Lazily created 1px vertical strip-margin guide decoration for multiline CoreX strings. */
let stripGuideDecoration: TextEditorDecorationType | undefined = undefined;

/** Lazily created muted-opacity decoration for `0`-use bindings, `_ = id;`, and numeric suffixes. */
let mutedDimDecoration: TextEditorDecorationType | undefined = undefined;

/** Debounce timer handle for viewport editor decorations. */
let decorationTimer: ReturnType<typeof setTimeout> | undefined = undefined;

/** Backoff timer handle for automatic `corex lsp` crash restarts. */
let crashRetryTimer: ReturnType<typeof setTimeout> | undefined = undefined;

/** Debounce timer handle for batched `FileSystemWatcher` notifications. */
let watcherTimer: ReturnType<typeof setTimeout> | undefined = undefined;

/** Last binary-missing candidate surfaced as a toast notification to suppress duplicate alerts. */
let lastMissingKey: string | undefined = undefined;

/** Last status-bar icon and summary headline used to refresh dynamic config toggles. */
let lastStatusState: readonly [StatusIcon, string] | undefined = undefined;

/** Resolved extension package version (`'1.0.0'` fallback in headless tests). */
let extensionVersion = '1.0.0';

/** Whether `corex lsp` was explicitly stopped via `CoreX: Stop Language Server`. */
let isManuallyStopped = false;

/** Whether the extension is currently deactivated. */
let isDeactivated = false;

/** Canonical `doc.uri.toString()` -> latest `doc.version` map of open `file:` `.cx` documents. */
const openDocVersions = new Map<string, number>();

/** Bounded LRU map (`<= 512`) of `previousResultId` tokens for `textDocument/diagnostic`. */
const pullResultIds = new Map<string, string>();

/** Bounded LRU map (`<= 512`) of `0`-use binder ranges received from `corex lsp` diagnostics. */
const unusedDocRanges = new Map<string, readonly Range[]>();

/** Coalesced watched file events awaiting the `75 ms` debounce flush. */
const pendingWatchedEvents = new Map<string, LspFileChangeType>();

/** Active `'type'` command hook subscription while a `.cx` comment selection is non-empty. */
const commentTypeSubs: Disposable[] = [];

/** Subscriptions for LSP-backed language feature providers. */
const lspProviderSubs: Disposable[] = [];

/** Subscriptions for document and range formatting providers. */
const formatProviderSubs: Disposable[] = [];

/** Epoch-millisecond timestamps of unexpected server exits within `CRASH_WINDOW_DURATION`. */
const crashTimestamps: number[] = [];

/**
 * Disposes and clears a mutable array of `Disposable` subscriptions.
 *
 * @param subscriptions   Subscription list to drain and dispose.
 */
function disposeList(subscriptions: (Disposable | undefined)[]): void {
  for (const subscription of subscriptions.splice(0)) {
    subscription?.dispose();
  }
}

/** Returns `true` when the active VS Code workspace is trusted. */
function isWorkspaceTrusted(): boolean {
  return workspace.isTrusted;
}

/** Returns `true` when the workspace is trusted and `corex.enable` is `true`. */
function isCorexActive(): boolean {
  return isWorkspaceTrusted() && readExtensionConfig().isEnabled;
}

/** Returns `activeClient` when initialized and its child process is running. */
function getRunningClient(): LspClientSession | undefined {
  return activeClient?.isRunning() ? activeClient : undefined;
}

/**
 * Returns `true` when the extension is active and `editor` hosts a CoreX buffer.
 *
 * @param editor   Candidate VS Code text editor.
 */
function isCorexEditor(editor: TextEditor | undefined): editor is TextEditor {
  return !isDeactivated && editor?.document.languageId === COREX_ID;
}

/**
 * Returns the canonical URI string when `uri` is a local `file:` URI within byte limits.
 *
 * @param uri   Candidate VS Code `Uri`.
 */
function getValidFileUri(uri: Uri): string | undefined {
  if (uri.scheme !== FILE_SCHEME) {
    return undefined;
  }
  const canonicalUri = uri.toString();
  return isValidUri(canonicalUri) ? canonicalUri : undefined;
}

/**
 * Returns the canonical URI string when `document` is a local `file:` CoreX source document.
 *
 * @param document   VS Code `TextDocument` to inspect.
 */
function getValidCorexUri(document: TextDocument): string | undefined {
  return document.languageId === COREX_ID ? getValidFileUri(document.uri) : undefined;
}

/**
 * Invokes `handler` when `activeClient` is running and `document` is a valid `file:` CoreX buffer.
 *
 * @param document   Candidate VS Code document.
 * @param handler    Callback receiving `(client, canonicalUri)`.
 */
function withRunningDoc(
  document: TextDocument,
  handler: (client: LspClientSession, canonicalUri: string) => void
): void {
  const client = getRunningClient();
  if (client === undefined) {
    return;
  }
  const canonicalUri = getValidCorexUri(document);
  if (canonicalUri !== undefined) {
    handler(client, canonicalUri);
  }
}

/** Collects all open local `file:` workspace folders. */
function getFileWorkspaceFolders(): readonly { readonly name: string; readonly uri: Uri }[] {
  const rawFolders = workspace.workspaceFolders;
  if (rawFolders === undefined) {
    return [];
  }
  const validFolders: { readonly name: string; readonly uri: Uri }[] = [];
  for (const folder of rawFolders) {
    if (getValidFileUri(folder.uri) !== undefined) {
      validFolders.push(folder);
    }
  }
  return validFolders;
}

/**
 * Resolves the `corex` binary, `--internal-core` mode, working directory, and LSP workspace folders.
 *
 * @param fallbackFiles   Open `.cx` filesystem paths consulted when no workspace folder is open.
 */
function resolveToolchain(fallbackFiles: readonly string[]): ResolvedToolchain {
  const config = readExtensionConfig();
  const folders = getFileWorkspaceFolders();
  const workspaceDirs: string[] = [];
  const workspaceFolders: LspWorkspaceFolder[] = [];
  for (const folder of folders) {
    workspaceDirs.push(folder.uri.fsPath);
    workspaceFolders.push({ name: folder.name, uri: folder.uri.toString() });
  }
  const [firstFallback] = fallbackFiles;
  return {
    binaryResult: resolveCorexBinary(config.executablePath, { workspaceDirs }),
    cwd:
      workspaceDirs[0] ??
      (firstFallback !== undefined && firstFallback.length > 0
        ? pathDirname(firstFallback)
        : undefined),
    isInternalCore: isInternalCoreEnabled(config.internalCore, workspaceDirs, fallbackFiles),
    workspaceFolders,
  };
}

/**
 * Inserts or updates `(uri, value)` in `cache`, evicting the oldest entry above `MAX_BOUNDED_CACHE_ENTRIES`.
 *
 * @param cache   Bounded LRU map.
 * @param uri     Canonical document URI key.
 * @param value   Cached value to store.
 */
function putBounded<T>(cache: Map<string, T>, uri: string, value: T): void {
  if (!cache.delete(uri) && cache.size >= MAX_BOUNDED_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(uri, value);
}

/**
 * Narrows an untrusted numeric field into a clamped non-negative integer (`0` on non-finite input).
 *
 * @param rawNumber   Untrusted numeric coordinate or index.
 */
function clampNonNegativeInt(rawNumber: unknown): number {
  if (typeof rawNumber !== 'number' || !Number.isFinite(rawNumber)) {
    return 0;
  }
  return Math.max(0, Math.trunc(rawNumber));
}

/**
 * Narrows an untrusted RGBA color channel into a finite number clamped to `[0, 1]`.
 *
 * @param rawChannel   Untrusted wire color channel value.
 * @param fallback     Default value used when `rawChannel` is non-numeric or non-finite (`0` by default).
 */
function clampUnitChannel(rawChannel: unknown, fallback = 0): number {
  if (typeof rawChannel !== 'number' || !Number.isFinite(rawChannel)) {
    return fallback;
  }
  if (rawChannel < 0) {
    return 0;
  }
  if (rawChannel > 1) {
    return 1;
  }
  return rawChannel;
}

// ---------------------- Status Bar & UI -----------------------

/**
 * Constructs a `MarkdownString` with inline HTML enabled, trusting `command:` links only when requested.
 *
 * @param value                Markdown source text.
 * @param isAllowingCommands   When `true`, enables Codicons and full `command:` link execution.
 */
function createHtmlMarkdown(value: string, isAllowingCommands = false): MarkdownString {
  const markdown = new MarkdownString(value, isAllowingCommands);
  markdown.isTrusted = isAllowingCommands ? true : { enabledCommands: [] };
  markdown.supportHtml = true;
  return markdown;
}

/**
 * Wraps `content` (and inline `` `code` `` pills) in a theme-colored `<span>` outside High Contrast themes.
 *
 * @param content   Markdown or HTML fragment to tint.
 * @param tone      Theme foreground token category (`'deemphasized'` by default).
 */
function wrapThemeSpan(content: string, tone: ThemeSpanTone = 'deemphasized'): string {
  const themeKind = window.activeColorTheme?.kind;
  if (
    tone === 'none' ||
    themeKind === ColorThemeKind.HighContrast ||
    themeKind === ColorThemeKind.HighContrastLight
  ) {
    return content;
  }
  let tokenName = 'list-deemphasizedForeground';
  if (tone === 'error') {
    tokenName = 'editorError-foreground';
  } else if (tone === 'warning') {
    tokenName = 'editorWarning-foreground';
  }
  const openTag = `<span style="color:var(--vscode-${tokenName});">`;
  return `${openTag}${content.replace(
    INLINE_CODE_SPAN_RX,
    (codeSpan) => `<code>${openTag}${codeSpan.slice(1, -1)}</span></code>`
  )}</span>`;
}

/**
 * Formats a Markdown command link `[label](command:<commandId>)`.
 *
 * @param label       Link display text.
 * @param commandId   Target VS Code command identifier.
 */
function buildCommandLink(label: string, commandId: string): string {
  return `[${label}](command:${commandId})`;
}

/**
 * Formats one status-popover service row (`$(icon) **Title[: detail]** [ • links]`).
 *
 * @param glyph    Codicon identifier.
 * @param title    Service display name.
 * @param detail   Optional secondary state suffix.
 * @param links    Optional Markdown action links.
 */
function renderServiceRow(
  glyph: StatusIcon,
  title: string,
  detail?: string,
  links?: string
): string {
  let tone: ThemeSpanTone = 'none';
  if (glyph === 'error') {
    tone = 'error';
  } else if (glyph === 'warning') {
    tone = 'warning';
  }
  const header = wrapThemeSpan(`$(${glyph}) **${title}${detail ? `:** ${detail}` : '**'}`, tone);
  return links ? `${header}${BULLET_SEPARATOR}${links}` : header;
}

/**
 * Summarizes the current Language Server and Formatter state for status-bar and QuickPick rendering.
 *
 * @param summary   Primary status headline (`lastStatusState?.[1]` by default).
 */
function describeServices(summary = lastStatusState?.[1]): ServiceStatusSnapshot {
  const config = readExtensionConfig();
  const client = getRunningClient();
  let lspDetail = 'Disabled';
  if (!isWorkspaceTrusted()) {
    lspDetail = 'Untrusted';
  } else if (client !== undefined) {
    lspDetail = `PID ${client.pid}`;
  } else if (isManuallyStopped) {
    lspDetail = STOPPED_WORD;
  } else if (config.isLspEnabled) {
    lspDetail = summary || STOPPED_WORD;
  }
  return {
    client,
    config,
    isFormatterActive: isCorexActive() && config.isFormatEnabled,
    lspDetail,
  };
}

/**
 * Computes the status-bar pill Codicon from `icon` and the active service flags.
 *
 * @param icon                Requested status icon.
 * @param hasRunningClient    Whether `corex lsp` is currently running.
 * @param isFormatterActive   Whether CoreX formatting is currently active.
 */
function resolveStatusPillIcon(
  icon: StatusIcon,
  hasRunningClient: boolean,
  isFormatterActive: boolean
): StatusIcon {
  if (icon === 'error' || icon === 'warning' || icon === 'sync~spin') {
    return icon;
  }
  const activeCount = Number(hasRunningClient) + Number(isFormatterActive);
  if (activeCount === 2) {
    return 'check-all';
  }
  return activeCount === 1 ? 'check' : 'circle-slash';
}

/**
 * Formats the Language Server status-bar hover row.
 *
 * @param icon       Requested status icon.
 * @param summary    Primary status headline.
 * @param snapshot   Current service status snapshot.
 */
function formatLspStatusRow(
  icon: StatusIcon,
  summary: string,
  snapshot: ServiceStatusSnapshot
): string {
  const hasRunningClient = snapshot.client !== undefined;
  const isFault = icon === 'error' || icon === 'warning';
  const isSpinning = icon === 'sync~spin';
  const stopLink = buildCommandLink('Stop', CMD_STOP_SERVER);
  const startOrRestartLink = buildCommandLink(
    hasRunningClient || isFault ? RESTART_LABEL : 'Start',
    CMD_RESTART_SERVER
  );

  let links = startOrRestartLink;
  let detail = snapshot.lspDetail;
  if (isSpinning) {
    links = stopLink;
    detail = summary;
  } else if (hasRunningClient) {
    links = `${startOrRestartLink}${DOT_SEPARATOR}${stopLink}`;
    detail = '';
  }

  return renderServiceRow(
    hasRunningClient || isFault || isSpinning ? icon : 'circle-slash',
    'Language Server',
    detail,
    links
  );
}

/**
 * Formats the Formatter status-bar hover row.
 *
 * @param icon                Requested status icon.
 * @param summary             Primary status headline.
 * @param isFormatterActive   Whether CoreX formatting is currently active.
 */
function formatFormatterStatusRow(
  icon: StatusIcon,
  summary: string,
  isFormatterActive: boolean
): string {
  const isTrusted = isWorkspaceTrusted();
  const isFault = icon === 'error' || icon === 'warning';
  if (!isTrusted || (isFault && isFormatterActive && !summary.startsWith('LSP'))) {
    return renderServiceRow(icon, 'Formatter', isTrusted ? summary : 'Untrusted');
  }
  return renderServiceRow(
    isFormatterActive ? 'check' : 'circle-slash',
    'Formatter',
    isFormatterActive ? '' : 'Disabled',
    buildCommandLink(isFormatterActive ? 'Disable' : 'Enable', CMD_TOGGLE_FORMAT)
  );
}

/**
 * Updates (and lazily creates) the `CoreX` status-bar indicator using monochrome Codicons.
 *
 * @param icon      Requested status icon (`'check-all'`, `'check'`, `'sync~spin'`, `'warning'`, `'error'`, `'circle-slash'`).
 * @param summary   Concise status headline included in the dual-service hover tooltip.
 */
function setStatus(icon: StatusIcon, summary: string): void {
  if (isDeactivated) {
    return;
  }
  lastStatusState = [icon, summary];
  const snapshot = describeServices(summary);
  const { client, config, isFormatterActive } = snapshot;
  const isFault = icon === 'error' || icon === 'warning';
  const pillIcon = resolveStatusPillIcon(icon, client !== undefined, isFormatterActive);
  const lspRow = formatLspStatusRow(icon, summary, snapshot);
  const fmtRow = formatFormatterStatusRow(icon, summary, isFormatterActive);

  statusBarItem ??= window.createStatusBarItem(StatusBarAlignment.Right, 100);
  statusBarItem.backgroundColor = isFault
    ? new ThemeColor(
        icon === 'error' ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground'
      )
    : undefined;
  statusBarItem.command = CMD_SHOW_STATUS_MENU;
  statusBarItem.text = `$(${pillIcon}) ${COREX_TITLE}`;
  const inlayLink = buildCommandLink(
    `Inlay Hints: ${config.isInlayHintsEnabled ? 'On' : 'Off'}`,
    CMD_TOGGLE_INLAY_HINTS
  );
  const codeLensLink = buildCommandLink(
    `CodeLens: ${config.isCodeLensEnabled ? 'On' : 'Off'}`,
    CMD_TOGGLE_CODE_LENS
  );
  const settingsLink = `[${SETTINGS_LABEL}](command:${CMD_OPEN_SETTINGS}?%22${COREX_ID}%22)`;
  const outputLink = buildCommandLink(OUTPUT_LABEL, CMD_SHOW_OUTPUT);
  statusBarItem.tooltip = createHtmlMarkdown(
    [
      `**${COREX_TITLE}**${DOT_SEPARATOR}${summary} <sub>${wrapThemeSpan(`(ext v${extensionVersion})`)}</sub>`,
      `${lspRow}  \n${fmtRow}`,
      `${inlayLink}${DOT_SEPARATOR}${codeLensLink}${DOT_SEPARATOR}${settingsLink}${DOT_SEPARATOR}${outputLink}`,
    ].join('\n\n'),
    true
  );
  statusBarItem.show();
}

// ------------------------ Type Mappers ------------------------

/**
 * Shifts a 1-based LSP enum value (`1..maxZero + 1`) to a clamped 0-based VS Code enum (`0..maxZero`).
 *
 * @param oneBased   1-based LSP integer discriminant (`1` by default).
 * @param maxZero    Maximum valid 0-based target discriminant (`25` by default).
 */
function shiftEnum(oneBased = 1, maxZero = 25): number {
  return Math.min(maxZero, clampNonNegativeInt(oneBased - 1));
}

/**
 * Converts a VS Code `Position` into a plain `LspPosition` wire object.
 *
 * @param position   0-based VS Code UTF-16 position.
 */
function toLspPosition(position: Position): LspPosition {
  return { character: position.character, line: position.line };
}

/**
 * Converts a VS Code `Range` into a plain `LspRange` wire object.
 *
 * @param range   0-based VS Code UTF-16 range.
 */
function toLspRange(range: Range): LspRange {
  return { end: toLspPosition(range.end), start: toLspPosition(range.start) };
}

/**
 * Converts a VS Code `Color` into a clamped `[0, 1]` `LspColor` wire object.
 *
 * @param color   VS Code RGBA color value.
 */
function toLspColor(color: Color): LspColor {
  return {
    alpha: clampUnitChannel(color.alpha, 1),
    blue: clampUnitChannel(color.blue),
    green: clampUnitChannel(color.green),
    red: clampUnitChannel(color.red),
  };
}

/**
 * Converts an untrusted `LspColor` record into a clamped `[0, 1]` VS Code `Color`.
 *
 * @param rawColor   Optional untrusted wire RGBA color object.
 */
function toVsColor(rawColor?: Partial<LspColor>): Color {
  return new Color(
    clampUnitChannel(rawColor?.red),
    clampUnitChannel(rawColor?.green),
    clampUnitChannel(rawColor?.blue),
    clampUnitChannel(rawColor?.alpha, 1)
  );
}

/**
 * Converts an `LspPosition` into a clamped non-negative VS Code `Position`.
 *
 * @param position   0-based LSP wire position.
 */
function toVsPosition(position?: Partial<LspPosition>): Position {
  return new Position(
    clampNonNegativeInt(position?.line),
    clampNonNegativeInt(position?.character)
  );
}

/**
 * Converts an `LspRange` into a VS Code `Range`.
 *
 * @param range   0-based LSP wire range.
 */
function toVsRange(range?: Partial<LspRange>): Range {
  return new Range(toVsPosition(range?.start), toVsPosition(range?.end));
}

/**
 * Returns a whole-document `[0:0 .. lineCount:0)` `Range` for `document`.
 *
 * @param document   Target VS Code document.
 */
function fullDocumentRange(document: TextDocument): Range {
  return new Range(0, 0, document.lineCount, 0);
}

/**
 * Converts an `LspLocation` into a VS Code `Location`.
 *
 * @param location   Cross-file target location.
 */
function toVsLocation(location: LspLocation): Location {
  return new Location(
    Uri.parse(isValidUri(location.uri) ? location.uri : 'file:///'),
    toVsRange(location.range)
  );
}

/**
 * Converts an `LspTextEdit` into a VS Code `TextEdit`.
 *
 * @param edit   Wire text replacement edit.
 */
function toVsTextEdit(edit?: Partial<LspTextEdit>): TextEdit {
  return new TextEdit(toVsRange(edit?.range), isStr(edit?.newText) ? edit.newText : '');
}

/**
 * Filters numeric LSP tags inside `[1, maxTag]` using an explicit loop without intermediate arrays on miss.
 *
 * @param tags     Optional numeric tag list from LSP wire payload.
 * @param maxTag   Maximum valid 1-based tag (`1 = Deprecated`, `2 = DiagnosticTag.Deprecated`).
 */
function pickTags<T extends number>(
  tags: readonly number[] | undefined,
  maxTag = 1
): T[] | undefined {
  if (!isArray(tags)) {
    return undefined;
  }
  const validTags: T[] = [];
  for (const tag of tags) {
    if (typeof tag === 'number' && tag > 0 && tag <= maxTag) {
      validTags.push(tag as T);
    }
  }
  return validTags.length > 0 ? validTags : undefined;
}

/**
 * Validates and converts an untrusted `LspDiagnostic[]` array into `Diagnostic[] | undefined`.
 *
 * @param rawItems   Untrusted wire diagnostic array.
 */
function toVsDiagnostics(rawItems: unknown): Diagnostic[] | undefined {
  if (!isArray(rawItems)) {
    return undefined;
  }
  const diagnostics: Diagnostic[] = [];
  for (const rawItem of rawItems as readonly LspDiagnostic[]) {
    const diagnostic = new Diagnostic(
      toVsRange(rawItem.range),
      rawItem.message,
      shiftEnum(rawItem.severity, 3) as DiagnosticSeverity
    );
    diagnostic.code = rawItem.code;
    if (isArray(rawItem.relatedInformation)) {
      const relatedList: DiagnosticRelatedInformation[] = [];
      for (const related of rawItem.relatedInformation) {
        relatedList.push(
          new DiagnosticRelatedInformation(toVsLocation(related.location), related.message)
        );
      }
      diagnostic.relatedInformation = relatedList;
    }
    diagnostic.source = rawItem.source ?? COREX_ID;
    diagnostic.tags = pickTags<DiagnosticTag>(rawItem.tags, 2);
    diagnostics.push(diagnostic);
  }
  return diagnostics;
}

/**
 * Validates and converts an untrusted `LspTextEdit[]` array into `TextEdit[] | undefined`.
 *
 * @param rawEdits   Untrusted wire text-edit array.
 */
function mapEditList(rawEdits: unknown): TextEdit[] | undefined {
  if (!isArray(rawEdits)) {
    return undefined;
  }
  const edits: TextEdit[] = [];
  for (const rawEdit of rawEdits as readonly Partial<LspTextEdit>[]) {
    edits.push(toVsTextEdit(rawEdit));
  }
  return edits;
}

/**
 * Validates and converts an untrusted `LspLocation[]` array into `Location[] | undefined`.
 *
 * @param rawLocations   Untrusted wire location array.
 */
function mapLocationList(rawLocations: unknown): Location[] | undefined {
  if (!isArray(rawLocations)) {
    return undefined;
  }
  const locations: Location[] = [];
  for (const rawLocation of rawLocations as readonly LspLocation[]) {
    locations.push(toVsLocation(rawLocation));
  }
  return locations;
}

/**
 * Recursively converts an `LspDocumentSymbol` tree into a VS Code `DocumentSymbol` tree.
 *
 * @param rawSymbol   Hierarchical LSP document symbol node.
 */
function toVsDocumentSymbol(rawSymbol: LspDocumentSymbol): DocumentSymbol {
  const symbol = new DocumentSymbol(
    rawSymbol.name,
    rawSymbol.detail || '',
    shiftEnum(rawSymbol.kind) as SymbolKind,
    toVsRange(rawSymbol.range),
    toVsRange(rawSymbol.selectionRange)
  );
  const children: DocumentSymbol[] = [];
  if (isArray(rawSymbol.children)) {
    for (const rawChild of rawSymbol.children) {
      children.push(toVsDocumentSymbol(rawChild));
    }
  }
  symbol.children = children;
  const tags = pickTags<SymbolTag>(rawSymbol.tags);
  if (tags !== undefined) {
    symbol.tags = tags;
  }
  return symbol;
}

/**
 * Narrows `string | LspMarkupContent` into `string | MarkdownString | undefined`, styling contract footers.
 *
 * @param rawDoc   Untrusted documentation string or `MarkupContent` record.
 */
function toVsDocumentation(rawDoc: unknown): string | MarkdownString | undefined {
  if (isStr(rawDoc)) {
    return rawDoc;
  }
  if (!isRecord(rawDoc) || !isStr(rawDoc.value)) {
    return undefined;
  }
  if (rawDoc.kind !== 'markdown') {
    return rawDoc.value;
  }
  return createHtmlMarkdown(
    rawDoc.value
      .replace(HOVER_CALLOUT_OR_CODE_RX, (segment) => {
        if (segment < '⚠') {
          return segment;
        }
        return wrapThemeSpan(segment, segment[0] === '✗' ? 'error' : 'warning');
      })
      .replace(HOVER_FOOTER_SUB_RX, (footer) => wrapThemeSpan(footer))
  );
}

/**
 * Validates and converts an untrusted `LspWorkspaceEdit` into a `WorkspaceEdit | undefined`.
 *
 * @param rawEdit   Untrusted workspace edit payload.
 */
function toVsWorkspaceEdit(rawEdit: unknown): WorkspaceEdit | undefined {
  if (!isRecord(rawEdit)) {
    return undefined;
  }
  const rawChanges = rawEdit.changes ?? {};
  if (!isRecord(rawChanges)) {
    return undefined;
  }
  const workspaceEdit = new WorkspaceEdit();
  for (const [uri, rawEdits] of Object.entries(rawChanges)) {
    if (isValidUri(uri)) {
      const mappedEdits = mapEditList(rawEdits);
      if (mappedEdits !== undefined) {
        workspaceEdit.set(Uri.parse(uri), mappedEdits);
      }
    }
  }
  return workspaceEdit;
}

// --------------------- Editor Decorations ---------------------

/**
 * Scans `LINE_TOKEN_RX` tokens on `lineText` from `startCol`, skipping `r#"…"#` and `f#"…"#` bodies.
 *
 * @param lineText   Single source line without line terminators.
 * @param startCol   Zero-based starting UTF-16 column.
 * @param visit      Visitor returning a non-`undefined` result to stop early.
 */
function scanLineTokens<T>(
  lineText: string,
  startCol: number,
  visit: (tokenMatch: RegExpExecArray) => T | undefined
): T | undefined {
  LINE_TOKEN_RX.lastIndex = startCol;
  let tokenMatch: RegExpExecArray | null = null;
  // oxlint-disable-next-line no-cond-assign -- idiomatic non-backtracking RegExp.exec scanner loop
  while ((tokenMatch = LINE_TOKEN_RX.exec(lineText)) !== null) {
    const inlineHashes = tokenMatch.groups?.inlineHashes;
    if (inlineHashes !== undefined) {
      const closeIdx = lineText.indexOf(`"${inlineHashes}`, LINE_TOKEN_RX.lastIndex);
      LINE_TOKEN_RX.lastIndex =
        closeIdx === -1 ? lineText.length + 1 : closeIdx + 1 + inlineHashes.length;
    } else {
      const result = visit(tokenMatch);
      if (result !== undefined) {
        return result;
      }
    }
  }
  return undefined;
}

/**
 * Appends 1px vertical strip-margin guide ranges for a closed multiline CoreX string block.
 *
 * @param document       Target CoreX document.
 * @param openLine       Zero-based line index of the opening quote.
 * @param closeLine      Zero-based line index of the closing quote.
 * @param marginColumn   Leading space count before the closing quote.
 * @param emitStart      First visible/overscan line eligible for decoration emission.
 * @param visibleEnd     Last visible/overscan line eligible for decoration emission.
 * @param stripRanges    Output accumulator receiving strip-guide ranges.
 */
function appendStripGuideRanges(
  document: TextDocument,
  openLine: number,
  closeLine: number,
  marginColumn: number,
  emitStart: number,
  visibleEnd: number,
  stripRanges: Range[]
): void {
  if (marginColumn <= 0 || closeLine - openLine > 256) {
    return;
  }
  const firstBodyLine = Math.max(openLine + 1, emitStart);
  const lastBodyLine = Math.min(closeLine - 1, visibleEnd);
  for (let i = firstBodyLine; i <= lastBodyLine; i += 1) {
    if (document.lineAt(i).text[marginColumn] === ' ') {
      stripRanges.push(new Range(i, marginColumn, i, marginColumn));
    }
  }
}

/**
 * Sorts and merges overlapping or adjacent single-line muted decoration ranges so CSS opacity never stacks.
 *
 * @param ranges   Candidate single-line muted decoration ranges.
 */
function coalesceMutedRanges(ranges: readonly Range[]): Range[] {
  if (ranges.length <= 1) {
    return [...ranges];
  }
  const sorted = ranges.toSorted(
    (left, right) =>
      left.start.line - right.start.line ||
      left.start.character - right.start.character ||
      right.end.character - left.end.character
  );
  let [activeRange] = sorted;
  if (activeRange === undefined) {
    return [];
  }
  const merged: Range[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const nextRange = sorted[i];
    if (nextRange !== undefined) {
      if (
        activeRange.start.line === activeRange.end.line &&
        nextRange.start.line === nextRange.end.line &&
        nextRange.start.line === activeRange.start.line &&
        nextRange.start.character <= activeRange.end.character
      ) {
        if (nextRange.end.character > activeRange.end.character) {
          activeRange = new Range(activeRange.start, nextRange.end);
        }
      } else {
        merged.push(activeRange);
        activeRange = nextRange;
      }
    }
  }
  merged.push(activeRange);
  return merged;
}

/**
 * Computes and applies multiline strip-margin guides and muted-opacity ranges on `editor`.
 *
 * @param editor   Visible CoreX text editor to decorate.
 */
function decorateCorexEditor(editor: TextEditor): void {
  const { document } = editor;
  stripGuideDecoration ??= window.createTextEditorDecorationType({
    borderColor: new ThemeColor('editorIndentGuide.activeBackground1'),
    borderStyle: 'solid',
    borderWidth: '0 0 0 1px',
  });
  mutedDimDecoration ??= window.createTextEditorDecorationType({ opacity: '0.58' });

  const stripRanges: Range[] = [];
  const mutedRanges: Range[] = [...(unusedDocRanges.get(document.uri.toString()) ?? [])];
  const lastDocLine = document.lineCount - 1;
  let prevVisibleEnd = -1;
  let scannedCount = 0;

  for (const visibleRange of editor.visibleRanges) {
    const startLine = visibleRange.start.line;
    const visibleEnd = Math.min(lastDocLine, visibleRange.end.line + 32);
    const emitStart = Math.max(startLine - 32, prevVisibleEnd + 1);
    const scanEnd = Math.min(lastDocLine, visibleEnd + 224);
    let openLine = -1;
    let openHashes = '';

    for (
      let lineIdx = Math.max(0, startLine - 256);
      lineIdx <= scanEnd && scannedCount < 4096;
      lineIdx += 1
    ) {
      scannedCount += 1;
      const lineText = document.lineAt(lineIdx).text;
      let columnIdx = 0;

      if (openLine >= 0) {
        const closeMatch = MULTILINE_CLOSE_RX.exec(lineText);
        if (closeMatch?.groups?.hashes === openHashes) {
          appendStripGuideRanges(
            document,
            openLine,
            lineIdx,
            (closeMatch.groups.indent ?? '').length,
            emitStart,
            visibleEnd,
            stripRanges
          );
          openLine = -1;
          columnIdx = closeMatch[0].length;
        }
      }

      if (openLine < 0) {
        const isEmittable = lineIdx >= emitStart && lineIdx <= visibleEnd;
        const discardMatch = columnIdx === 0 && isEmittable ? PURE_DISCARD_RX.exec(lineText) : null;
        if (discardMatch !== null) {
          mutedRanges.push(
            new Range(
              lineIdx,
              discardMatch.index,
              lineIdx,
              discardMatch.index + discardMatch[0].length
            )
          );
        } else {
          scanLineTokens(lineText, columnIdx, (tokenMatch) => {
            if (tokenMatch.groups?.openQuote !== undefined) {
              openLine = lineIdx;
              openHashes = tokenMatch.groups.openHashes ?? '';
              return true;
            }
            const numericSuffix = isEmittable ? tokenMatch.groups?.numSuffix : undefined;
            if (numericSuffix !== undefined) {
              const endColumn = LINE_TOKEN_RX.lastIndex;
              mutedRanges.push(
                new Range(lineIdx, endColumn - numericSuffix.length, lineIdx, endColumn)
              );
            }
            return undefined;
          });
        }
      }
    }
    prevVisibleEnd = Math.max(prevVisibleEnd, visibleEnd);
  }

  editor.setDecorations(stripGuideDecoration, stripRanges);
  editor.setDecorations(mutedDimDecoration, coalesceMutedRanges(mutedRanges));
}

/** Schedules a `35 ms` debounced decoration pass across all visible `.cx` editors (`±32`-line viewport overscan). */
function scheduleDecorations(): void {
  clearTimer(decorationTimer);
  if (isDeactivated) {
    decorationTimer = undefined;
    return;
  }
  decorationTimer = setTimer(() => {
    decorationTimer = undefined;
    const visibleEditors = window.visibleTextEditors;
    const targetEditors: readonly (TextEditor | undefined)[] =
      visibleEditors.length > 0 ? visibleEditors : [window.activeTextEditor];
    for (const editor of targetEditors) {
      if (isCorexEditor(editor)) {
        decorateCorexEditor(editor);
      }
    }
  }, DECORATION_DEBOUNCE_DELAY);
}

/**
 * Applies push or pull diagnostic payloads (including optional `unusedRanges`) onto `canonicalUri`.
 *
 * @param canonicalUri   Canonical `file://` URI string.
 * @param payload        Push `publishDiagnostics` or pull `full` diagnostic report record.
 */
function applyDocDiagnostics(
  canonicalUri: string,
  payload: {
    readonly diagnostics?: readonly LspDiagnostic[];
    readonly items?: unknown;
    readonly unusedRanges?: unknown;
  }
): void {
  diagnosticCollection?.set(
    Uri.parse(canonicalUri),
    toVsDiagnostics(payload.diagnostics ?? payload.items)
  );
  if (isArray(payload.unusedRanges)) {
    const mappedUnused: Range[] = [];
    for (const rawRange of payload.unusedRanges as readonly LspRange[]) {
      mappedUnused.push(toVsRange(rawRange));
    }
    putBounded(unusedDocRanges, canonicalUri, mappedUnused);
    scheduleDecorations();
  }
}

// --------------------- Diagnostics & Sync ---------------------

/**
 * Sends a `textDocument/<subMethod>` notification to `client`.
 *
 * @param client         Running `LspClientSession`.
 * @param subMethod      Method suffix under `textDocument/` (`'didOpen'`, `'didChange'`, `'didSave'`, `'didClose'`).
 * @param canonicalUri   Validated canonical `file://` URI.
 * @param extra          Optional outer notification fields.
 * @param docFields      Optional inner `textDocument` fields.
 */
function sendDocNotification(
  client: LspClientSession,
  subMethod: 'didChange' | 'didClose' | 'didOpen' | 'didSave',
  canonicalUri: string,
  extra?: Readonly<Record<string, unknown>>,
  docFields?: Readonly<Record<string, unknown>>
): boolean {
  return client.notify(
    `${TEXT_DOC_PREFIX}${subMethod}`,
    withDocUri(canonicalUri, extra, docFields)
  );
}

/**
 * Records `document` in `openDocVersions` and sends `textDocument/didOpen` when `activeClient` is ready.
 *
 * @param document   Open `file:` CoreX document.
 */
function syncOpenedDoc(document: TextDocument): void {
  withRunningDoc(document, (client, canonicalUri) => {
    if (
      !openDocVersions.has(canonicalUri) &&
      sendDocNotification(client, 'didOpen', canonicalUri, undefined, {
        languageId: COREX_ID,
        text: document.getText(),
        version: document.version,
      })
    ) {
      openDocVersions.set(canonicalUri, document.version);
    }
  });
}

/**
 * Removes `document` from open/pull caches, clears its diagnostics, and notifies `didClose` when tracked.
 *
 * @param document   Closed or evicted document.
 */
function closeTrackedDoc(document: TextDocument): void {
  const canonicalUri = document.uri.toString();
  pullResultIds.delete(canonicalUri);
  unusedDocRanges.delete(canonicalUri);
  diagnosticCollection?.delete(document.uri);
  if (openDocVersions.delete(canonicalUri)) {
    const client = getRunningClient();
    if (client !== undefined) {
      sendDocNotification(client, 'didClose', canonicalUri);
    }
  }
}

/**
 * Awaits the ready `LspClientSession`, dispatches `method`, and maps the untrusted response without falsy coercion.
 *
 * @param method      Full LSP method name.
 * @param params      Request parameter object.
 * @param token       Optional cancellation token.
 * @param mapFn       Validator and converter returning `R | null | undefined`.
 * @param errorMode   Error propagation policy (`'swallow'` by default).
 */
async function requestLsp<R>(
  method: string,
  params: unknown,
  token: CancellationToken | undefined,
  mapFn: (rawValue: unknown) => R | null | undefined,
  errorMode: QueryErrorMode = 'swallow'
): Promise<R | null> {
  if (!isCorexActive() || !readExtensionConfig().isLspEnabled) {
    return null;
  }
  const client = await sessionPromise;
  if (client !== undefined && client === getRunningClient()) {
    try {
      return mapFn(await client.request(method, params, token)) ?? null;
    } catch (error: unknown) {
      if (
        !isCanceled(token) &&
        errorMode !== 'swallow' &&
        (!isJsonRpcRequestError(error) || error.code !== LSP_REQUEST_CANCELED)
      ) {
        throw errorMode === 'busy' ? new Error('Busy', { cause: error }) : error;
      }
    }
  }
  return null;
}

/**
 * Executes a `textDocument/*` LSP request on `document` and maps the untrusted result.
 *
 * @param document    Target VS Code document.
 * @param subMethod   Method suffix under `textDocument/`.
 * @param token       Optional cancellation token.
 * @param mapFn       Validator and converter returning `R | null | undefined`.
 * @param extra       Optional additional request parameters.
 * @param errorMode   Error propagation policy (`'swallow'` by default).
 */
function queryDoc<R>(
  document: TextDocument,
  subMethod: string,
  token: CancellationToken | undefined,
  mapFn: (rawValue: unknown) => R | null | undefined,
  extra?: Readonly<Record<string, unknown>>,
  errorMode: QueryErrorMode = 'swallow'
): Promise<R | null> | null {
  const canonicalUri = getValidCorexUri(document);
  if (canonicalUri === undefined) {
    return null;
  }
  return requestLsp(
    `${TEXT_DOC_PREFIX}${subMethod}`,
    withDocUri(canonicalUri, extra),
    token,
    mapFn,
    errorMode
  );
}

/**
 * Queries `textDocument/codeAction` for `QuickFix` or `SourceFixAll` actions overlapping `range`.
 *
 * @param document   Target VS Code document.
 * @param range      Inspected document span.
 * @param context    Optional VS Code code-action filter context.
 * @param token      Optional cancellation token.
 */
function fetchCodeActions(
  document: TextDocument,
  range: Range,
  context?: Pick<CodeActionContext, 'only'>,
  token?: CancellationToken
): Promise<CodeAction[] | null> | null {
  const requestedKind = context?.only ?? CodeActionKind.QuickFix;
  return queryDoc(
    document,
    'codeAction',
    token,
    (rawValue) => {
      if (!isArray(rawValue)) {
        return undefined;
      }
      const actions: CodeAction[] = [];
      for (const rawAction of rawValue as readonly LspCodeAction[]) {
        const action = new CodeAction(rawAction.title);
        action.diagnostics = toVsDiagnostics(rawAction.diagnostics);
        action.edit = toVsWorkspaceEdit(rawAction.edit);
        action.isPreferred = rawAction.isPreferred;
        action.kind = rawAction.kind?.startsWith('source')
          ? FIX_ALL_COREX_KIND
          : CodeActionKind.QuickFix;
        actions.push(action);
      }
      return actions;
    },
    { context: { only: [requestedKind.value] }, range: toLspRange(range) }
  );
}

/**
 * Refreshes diagnostics, semantic tokens, and inlay hints across open `.cx` tabs.
 *
 * @param excludedUri   Optional URI already updated by `didSave` push diagnostics.
 */
function refreshSiblingDocs(excludedUri?: string): void {
  const client = getRunningClient();
  if (client === undefined) {
    return;
  }
  if (excludedUri === undefined || openDocVersions.size > 1) {
    inlayHintsEmitter?.fire();
    codeLensEmitter?.fire();
  }
  for (const [uri, version] of openDocVersions) {
    if (uri !== excludedUri) {
      client
        .request(
          `${TEXT_DOC_PREFIX}diagnostic`,
          withDocUri(uri, { previousResultId: pullResultIds.get(uri) })
        )
        .then((report) => {
          if (isRecord(report) && activeClient === client && openDocVersions.get(uri) === version) {
            if (isStr(report.resultId)) {
              putBounded(pullResultIds, uri, report.resultId);
            }
            if (report.kind === 'full' && isArray(report.items)) {
              applyDocDiagnostics(uri, report);
            }
          }
        }, noop);
    }
  }
}

/** Flushes coalesced `FileSystemWatcher` events over `workspace/didChangeWatchedFiles`. */
function flushPendingWatchedEvents(): void {
  watcherTimer = undefined;
  const client = getRunningClient();
  if (client !== undefined && pendingWatchedEvents.size > 0) {
    const changes: LspFileEvent[] = [];
    for (const [watchedUri, watchedType] of pendingWatchedEvents) {
      changes.push({ type: watchedType, uri: watchedUri });
    }
    client.notify('workspace/didChangeWatchedFiles', { changes });
    refreshSiblingDocs();
  }
  pendingWatchedEvents.clear();
}

/**
 * Coalesces a `FileSystemWatcher` disk event into `pendingWatchedEvents` and arms the `75 ms` flush timer.
 *
 * @param uri          Affected filesystem `Uri`.
 * @param changeType   LSP `FileChangeType` (`1 = Created`, `2 = Changed`, `3 = Deleted`).
 */
function recordWatchedEvent(uri: Uri, changeType: LspFileChangeType): void {
  const canonicalUri = getValidFileUri(uri);
  if (
    isDeactivated ||
    !isCorexActive() ||
    canonicalUri === undefined ||
    IGNORED_WATCHER_PATH_RX.test(workspace.asRelativePath(uri, false))
  ) {
    return;
  }
  const prevType = pendingWatchedEvents.get(canonicalUri);
  if (changeType === 3) {
    pullResultIds.delete(canonicalUri);
    if (prevType === 1) {
      pendingWatchedEvents.delete(canonicalUri);
      return;
    }
  }
  putBounded(pendingWatchedEvents, canonicalUri, prevType === 1 ? 1 : changeType);
  clearTimer(watcherTimer);
  if (!isDeactivated) {
    watcherTimer = setTimer(flushPendingWatchedEvents, WATCHER_DEBOUNCE_DELAY);
  }
}

// --------------------- Language Providers ---------------------

/** Synchronizes `DocumentFormattingEditProvider` and `DocumentRangeFormattingEditProvider` registrations. */
function syncFormatProviders(): void {
  disposeList(formatProviderSubs);
  const config = readExtensionConfig();
  if (!isCorexActive() || !config.isFormatEnabled) {
    return;
  }

  formatProviderSubs.push(
    languages.registerDocumentFormattingEditProvider(COREX_SELECTOR, {
      async provideDocumentFormattingEdits(
        document: TextDocument,
        options: FormattingOptions,
        token: CancellationToken
      ): Promise<TextEdit[] | null> {
        let edits = await queryDoc(document, 'formatting', token, mapEditList, { options });
        if (
          edits === null &&
          getRunningClient() === undefined &&
          isCorexActive() &&
          getValidCorexUri(document) !== undefined
        ) {
          const { binaryResult, isInternalCore } = resolveToolchain([document.uri.fsPath]);
          if (binaryResult.isFound) {
            logDebug(
              `[Formatter] Running CLI fallback (${binaryResult.binaryPath} fmt${isInternalCore ? ` ${INTERNAL_CORE_FLAG}` : ''})`
            );
            const originalText = document.getText();
            const formattedText = await runCorexFmtCli(
              binaryResult.binaryPath,
              originalText,
              isInternalCore,
              token
            );
            if (isStr(formattedText)) {
              edits =
                originalText === formattedText
                  ? []
                  : [new TextEdit(fullDocumentRange(document), formattedText)];
            } else if (!isCanceled(token)) {
              logWarn(`[Formatter] CLI fallback failed for ${document.uri.fsPath}`);
            }
          } else {
            logWarn(`[Formatter] ${BINARY_NOT_FOUND_MSG}`);
          }
        }
        if (edits !== null && edits.length > 0 && document.eol === EndOfLine.CRLF) {
          edits.push(TextEdit.setEndOfLine(EndOfLine.LF));
        }
        return edits;
      },
    })
  );

  if (config.isLspEnabled) {
    formatProviderSubs.push(
      languages.registerDocumentRangeFormattingEditProvider(COREX_SELECTOR, {
        provideDocumentRangeFormattingEdits(
          document: TextDocument,
          range: Range,
          options: FormattingOptions,
          token: CancellationToken
        ): Promise<TextEdit[] | null> | null {
          return queryDoc(document, 'rangeFormatting', token, mapEditList, {
            options,
            range: toLspRange(range),
          });
        },
      })
    );
  }
}

/**
 * Queries `textDocument/semanticTokens/<subPath>` with `-32802` Busy propagation.
 *
 * @param document   Target VS Code document.
 * @param subPath    Endpoint suffix under `textDocument/semanticTokens/`.
 * @param token      Cancellation token.
 * @param extra      Optional additional request parameters.
 */
function querySemanticTokens(
  document: TextDocument,
  subPath: 'full' | 'full/delta' | 'range',
  token: CancellationToken,
  extra?: Readonly<Record<string, unknown>>
): Promise<SemanticTokens | SemanticTokensEdits | null> | null {
  return queryDoc(
    document,
    `semanticTokens/${subPath}`,
    token,
    (rawValue) => {
      const rawResultId = isRecord(rawValue) ? rawValue.resultId : undefined;
      const resultId = isStr(rawResultId) ? rawResultId : undefined;
      if (hasArrayProp(rawValue, 'edits')) {
        const mappedEdits: SemanticTokensEdit[] = [];
        for (const rawEdit of rawValue.edits as readonly LspSemanticTokensEdit[]) {
          mappedEdits.push(
            new SemanticTokensEdit(
              rawEdit.start,
              rawEdit.deleteCount,
              rawEdit.data ? new Uint32Array(rawEdit.data) : undefined
            )
          );
        }
        return new SemanticTokensEdits(mappedEdits, resultId);
      }
      if (hasArrayProp(rawValue, 'data')) {
        return new SemanticTokens(new Uint32Array(rawValue.data as readonly number[]), resultId);
      }
      return null;
    },
    extra,
    'busy'
  );
}

/**
 * Maps a single-`Location` or `Location[]` wire response from `definition` or `typeDefinition`.
 *
 * @param rawValue   Untrusted definition response payload.
 */
function mapDefinitionResult(rawValue: unknown): Location[] | undefined {
  if (isRecord(rawValue) && isValidUri(rawValue.uri)) {
    return mapLocationList([rawValue]);
  }
  return mapLocationList(rawValue);
}

/**
 * Registers all LSP-backed VS Code language providers using direct, statically type-checked host APIs.
 *
 * @param legend   Negotiated semantic token legend from `initializeResult.capabilities`.
 */
function registerLspProviders(legend: SemanticTokensLegend): void {
  lspProviderSubs.push(
    languages.registerDocumentSemanticTokensProvider(
      COREX_SELECTOR,
      {
        onDidChangeSemanticTokens: inlayHintsEmitter?.event,
        provideDocumentSemanticTokens(document, token) {
          return querySemanticTokens(
            document,
            'full',
            token
          ) as Promise<SemanticTokens | null> | null;
        },
        provideDocumentSemanticTokensEdits(document, previousResultId, token) {
          return querySemanticTokens(document, 'full/delta', token, { previousResultId });
        },
      },
      legend
    ),
    languages.registerDocumentRangeSemanticTokensProvider(
      COREX_SELECTOR,
      {
        provideDocumentRangeSemanticTokens(document, range, token) {
          return querySemanticTokens(document, 'range', token, {
            range: toLspRange(range),
          }) as Promise<SemanticTokens | null> | null;
        },
      },
      legend
    ),
    languages.registerHoverProvider(COREX_SELECTOR, {
      provideHover(document, position, token) {
        return queryDoc(
          document,
          'hover',
          token,
          (rawValue) => {
            if (!isRecord(rawValue)) {
              return null;
            }
            const content = toVsDocumentation(rawValue.contents);
            if (content === undefined) {
              return null;
            }
            const rawRange = rawValue.range as Partial<LspRange> | undefined;
            return new Hover(content, isRecord(rawRange?.start) ? toVsRange(rawRange) : undefined);
          },
          { position: toLspPosition(position) }
        );
      },
    }),
    languages.registerDefinitionProvider(COREX_SELECTOR, {
      provideDefinition(document, position, token) {
        return queryDoc(document, 'definition', token, mapDefinitionResult, {
          position: toLspPosition(position),
        });
      },
    }),
    languages.registerTypeDefinitionProvider(COREX_SELECTOR, {
      provideTypeDefinition(document, position, token) {
        return queryDoc(document, 'typeDefinition', token, mapDefinitionResult, {
          position: toLspPosition(position),
        });
      },
    }),
    languages.registerDocumentHighlightProvider(COREX_SELECTOR, {
      provideDocumentHighlights(document, position, token) {
        return queryDoc(
          document,
          'documentHighlight',
          token,
          (rawValue) => {
            if (!isArray(rawValue)) {
              return undefined;
            }
            const highlights: DocumentHighlight[] = [];
            for (const hit of rawValue as readonly LspDocumentHighlight[]) {
              highlights.push(
                new DocumentHighlight(
                  toVsRange(hit.range),
                  shiftEnum(hit.kind, 2) as DocumentHighlightKind
                )
              );
            }
            return highlights;
          },
          { position: toLspPosition(position) }
        );
      },
    }),
    languages.registerReferenceProvider(COREX_SELECTOR, {
      provideReferences(
        document: TextDocument,
        position: Position,
        context: ReferenceContext,
        token: CancellationToken
      ) {
        return queryDoc(document, 'references', token, mapLocationList, {
          context: { includeDeclaration: context.includeDeclaration },
          position: toLspPosition(position),
        });
      },
    }),
    languages.registerDocumentSymbolProvider(COREX_SELECTOR, {
      provideDocumentSymbols(document, token) {
        return queryDoc(document, 'documentSymbol', token, (rawValue) => {
          if (!isArray(rawValue)) {
            return undefined;
          }
          const symbols: DocumentSymbol[] = [];
          for (const rawSymbol of rawValue as readonly LspDocumentSymbol[]) {
            symbols.push(toVsDocumentSymbol(rawSymbol));
          }
          return symbols;
        });
      },
    }),
    languages.registerCodeLensProvider(COREX_SELECTOR, {
      onDidChangeCodeLenses: codeLensEmitter?.event,
      provideCodeLenses(document, token) {
        if (!readExtensionConfig().isCodeLensEnabled) {
          return [];
        }
        return queryDoc(document, 'codeLens', token, (rawValue) => {
          if (!isArray(rawValue)) {
            return undefined;
          }
          const lenses: CodeLens[] = [];
          for (const rawLens of rawValue as readonly {
            readonly command?: Command;
            readonly range?: LspRange;
          }[]) {
            lenses.push(new CodeLens(toVsRange(rawLens.range), rawLens.command));
          }
          return lenses;
        });
      },
    }),
    languages.registerWorkspaceSymbolProvider({
      provideWorkspaceSymbols(query, token) {
        return requestLsp('workspace/symbol', { query }, token, (rawValue) => {
          if (!isArray(rawValue)) {
            return undefined;
          }
          const symbols: SymbolInformation[] = [];
          for (const rawSymbol of rawValue as readonly LspSymbolInformation[]) {
            const symbol = new SymbolInformation(
              rawSymbol.name,
              shiftEnum(rawSymbol.kind) as SymbolKind,
              rawSymbol.containerName || '',
              toVsLocation(rawSymbol.location)
            );
            const tags = pickTags<SymbolTag>(rawSymbol.tags);
            if (tags !== undefined) {
              symbol.tags = tags;
            }
            symbols.push(symbol);
          }
          return symbols;
        });
      },
    }),
    languages.registerCompletionItemProvider(
      COREX_SELECTOR,
      {
        provideCompletionItems(document, position, token, context) {
          const lspContext =
            context === undefined
              ? undefined
              : {
                  triggerCharacter: context.triggerCharacter,
                  triggerKind: clampNonNegativeInt(context.triggerKind) + 1,
                };
          return queryDoc(
            document,
            'completion',
            token,
            (rawValue) => {
              if (!hasArrayProp(rawValue, 'items')) {
                return null;
              }
              const rawItems = rawValue.items as readonly LspCompletionItem[];
              const items: CompletionItem[] = [];
              for (let i = 0; i < rawItems.length; i += 1) {
                const rawItem = rawItems[i];
                if (rawItem !== undefined) {
                  const completionItem = new CompletionItem(rawItem.label);
                  completionItem.additionalTextEdits = mapEditList(rawItem.additionalTextEdits);
                  completionItem.detail = rawItem.detail;
                  completionItem.documentation = toVsDocumentation(rawItem.documentation);
                  completionItem.filterText = rawItem.filterText;
                  const { textEdit } = rawItem;
                  const rawInsertText = textEdit?.newText ?? rawItem.insertText;
                  completionItem.insertText =
                    rawItem.insertTextFormat === 2
                      ? new SnippetString(rawInsertText ?? rawItem.label)
                      : rawInsertText;
                  if (rawItem.kind !== undefined) {
                    completionItem.kind = shiftEnum(rawItem.kind, 24) as CompletionItemKind;
                  }
                  completionItem.range =
                    textEdit === undefined ? undefined : toVsRange(textEdit.range);
                  completionItem.sortText = String(100_000 + i);
                  completionItem.tags = pickTags<CompletionItemTag>(rawItem.tags);
                  items.push(completionItem);
                }
              }
              return new CompletionList(items, Boolean(rawValue.isIncomplete));
            },
            lspContext === undefined
              ? { position: toLspPosition(position) }
              : { context: lspContext, position: toLspPosition(position) }
          );
        },
      },
      ...COMPLETION_TRIGGERS
    ),
    languages.registerSignatureHelpProvider(
      COREX_SELECTOR,
      {
        provideSignatureHelp(document, position, token) {
          return queryDoc(
            document,
            'signatureHelp',
            token,
            (rawValue) => {
              if (!hasArrayProp(rawValue, 'signatures')) {
                return null;
              }
              const signatureHelp = new SignatureHelp();
              signatureHelp.activeParameter = clampNonNegativeInt(rawValue.activeParameter);
              signatureHelp.activeSignature = clampNonNegativeInt(rawValue.activeSignature);
              const signatures: SignatureInformation[] = [];
              for (const rawSignature of rawValue.signatures as readonly LspSignatureInformation[]) {
                const signatureInfo = new SignatureInformation(
                  rawSignature.label,
                  toVsDocumentation(rawSignature.documentation)
                );
                if (rawSignature.activeParameter !== undefined) {
                  signatureInfo.activeParameter = rawSignature.activeParameter;
                }
                const parameters: ParameterInformation[] = [];
                if (isArray(rawSignature.parameters)) {
                  for (const rawParam of rawSignature.parameters) {
                    parameters.push(
                      new ParameterInformation(
                        rawParam.label as string | [number, number],
                        toVsDocumentation(rawParam.documentation)
                      )
                    );
                  }
                }
                signatureInfo.parameters = parameters;
                signatures.push(signatureInfo);
              }
              signatureHelp.signatures = signatures;
              return signatureHelp;
            },
            { position: toLspPosition(position) }
          );
        },
      },
      ...SIGNATURE_TRIGGERS
    ),
    languages.registerInlayHintsProvider(COREX_SELECTOR, {
      onDidChangeInlayHints: inlayHintsEmitter?.event,
      provideInlayHints(document, range, token) {
        if (!readExtensionConfig().isInlayHintsEnabled) {
          return [];
        }
        return queryDoc(
          document,
          'inlayHint',
          token,
          (rawValue) => {
            if (!isArray(rawValue)) {
              return undefined;
            }
            const hints: InlayHint[] = [];
            for (const rawHint of rawValue as readonly LspInlayHint[]) {
              const hintKind =
                rawHint.kind === undefined
                  ? undefined
                  : pickTags<InlayHintKind>([rawHint.kind], 2)?.[0];
              const inlayHint = new InlayHint(
                toVsPosition(rawHint.position),
                rawHint.label,
                hintKind
              );
              inlayHint.kind = hintKind;
              inlayHint.paddingLeft = rawHint.paddingLeft;
              inlayHint.paddingRight = rawHint.paddingRight;
              inlayHint.textEdits = mapEditList(rawHint.textEdits);
              inlayHint.tooltip = toVsDocumentation(rawHint.tooltip);
              hints.push(inlayHint);
            }
            return hints;
          },
          { range: toLspRange(range) }
        );
      },
    }),
    languages.registerColorProvider(COREX_SELECTOR, {
      provideColorPresentations(color, context, token) {
        return queryDoc(
          context.document,
          'colorPresentation',
          token,
          (rawValue) => {
            if (!isArray(rawValue)) {
              return undefined;
            }
            const presentations: ColorPresentation[] = [];
            for (const rawPresentation of rawValue as readonly Partial<LspColorPresentation>[]) {
              const presentation = new ColorPresentation(
                isStr(rawPresentation?.label) ? rawPresentation.label : ''
              );
              if (rawPresentation?.textEdit !== undefined) {
                presentation.textEdit = toVsTextEdit(rawPresentation.textEdit);
              }
              const additionalEdits = mapEditList(rawPresentation?.additionalTextEdits);
              if (additionalEdits !== undefined) {
                presentation.additionalTextEdits = additionalEdits;
              }
              presentations.push(presentation);
            }
            return presentations;
          },
          { color: toLspColor(color), range: toLspRange(context.range) }
        );
      },
      provideDocumentColors(document, token) {
        return queryDoc(document, 'documentColor', token, (rawValue) => {
          if (!isArray(rawValue)) {
            return undefined;
          }
          const colors: ColorInformation[] = [];
          for (const rawInfo of rawValue as readonly Partial<LspColorInformation>[]) {
            colors.push(new ColorInformation(toVsRange(rawInfo?.range), toVsColor(rawInfo?.color)));
          }
          return colors;
        });
      },
    }),
    languages.registerCodeActionsProvider(
      COREX_SELECTOR,
      { provideCodeActions: fetchCodeActions },
      { providedCodeActionKinds: [CodeActionKind.QuickFix, FIX_ALL_COREX_KIND] }
    ),
    languages.registerRenameProvider(COREX_SELECTOR, {
      prepareRename(document, position, token) {
        return queryDoc(
          document,
          'prepareRename',
          token,
          (rawValue) => {
            const rawRange = isRecord(rawValue)
              ? (rawValue.range as Partial<LspRange> | undefined)
              : undefined;
            if (!isRecord(rawValue) || !isStr(rawValue.placeholder) || !isRecord(rawRange?.start)) {
              throw new Error(CANNOT_RENAME_MSG);
            }
            return { placeholder: rawValue.placeholder, range: toVsRange(rawRange) };
          },
          { position: toLspPosition(position) },
          'rethrow'
        );
      },
      provideRenameEdits(document, position, newName, token) {
        return queryDoc(
          document,
          'rename',
          token,
          toVsWorkspaceEdit,
          { newName, position: toLspPosition(position) },
          'rethrow'
        );
      },
    })
  );
}

// --------------------- Server Supervision ---------------------

/** Clears open-document tracking maps and diagnostics, stopping the previous `activeClient`. */
function clearSessionTracking(): Promise<void> | undefined {
  const previousClient = activeClient;
  activeClient = undefined;
  openDocVersions.clear();
  pullResultIds.clear();
  unusedDocRanges.clear();
  diagnosticCollection?.clear();
  scheduleDecorations();
  return previousClient?.stop();
}

/**
 * Updates the status bar to `'error'`, logs `message`, and optionally surfaces an action toast.
 *
 * @param message         Error summary text.
 * @param error           Optional underlying error detail.
 * @param primaryButton   Optional primary toast button label.
 * @param commandId       Optional VS Code command ID to execute when `primaryButton` is selected.
 * @param commandArg      Optional argument passed to `commandId`.
 */
function reportErrorStatus(
  message: string,
  error?: unknown,
  primaryButton?: string,
  commandId?: string,
  commandArg?: string
): void {
  setStatus('error', message);
  logError(`[LSP] ${message}`, error);
  if (primaryButton !== undefined && commandId !== undefined) {
    window.showErrorMessage(message, primaryButton, OUTPUT_LABEL).then((choice) => {
      if (choice === primaryButton) {
        return commands.executeCommand(commandId, commandArg);
      }
      if (choice === OUTPUT_LABEL) {
        showOutputChannel();
      }
      return undefined;
    }, noop);
  }
}

/**
 * Updates the status bar when `corex lsp` is untrusted, disabled, or manually stopped.
 *
 * @param config   Current validated extension configuration.
 */
function applyInactiveStatus(config: ExtensionConfig): void {
  disposeList(lspProviderSubs);
  if (!isWorkspaceTrusted()) {
    setStatus('warning', 'Untrusted.');
  } else if (config.isEnabled) {
    let summary = 'Off';
    if (isManuallyStopped) {
      summary = `${STOPPED_WORD}.`;
    } else if (config.isFormatEnabled) {
      summary = 'Format only';
    }
    setStatus(isManuallyStopped ? 'circle-slash' : 'check', summary);
  } else {
    statusBarItem?.hide();
  }
}

/**
 * Surfaces missing-binary status and toast notifications when `resolveCorexBinary` fails.
 *
 * @param binaryResult   Failed binary resolution result.
 * @param config         Current validated extension configuration.
 */
function reportMissingBinary(
  binaryResult: Extract<BinaryResolutionResult, { readonly isFound: false }>,
  config: ExtensionConfig
): void {
  if (binaryResult.reason === NOT_FOUND_REASON) {
    setStatus('warning', BINARY_NOT_FOUND_MSG);
    logWarn(`[LSP] ${BINARY_NOT_FOUND_MSG}`);
    return;
  }
  const candidate = binaryResult.configuredCandidate || config.executablePath;
  const isNewMissing = lastMissingKey !== candidate;
  lastMissingKey = candidate;
  reportErrorStatus(
    `Missing ${candidate}`,
    undefined,
    isNewMissing ? SETTINGS_LABEL : undefined,
    CMD_OPEN_SETTINGS,
    'corex.executablePath'
  );
}

/**
 * Supervises unexpected `corex lsp` exits with bounded exponential backoff (`<= 4` per `60 s`).
 *
 * @param exitedClient   Client session that exited.
 * @param exitCode       Child process exit code.
 * @param signal         Termination signal, if any.
 * @param onRetry        Callback scheduling the next `'keep'` session reconciliation.
 */
function handleUnexpectedServerExit(
  exitedClient: LspClientSession,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  onRetry: () => void
): void {
  if (activeClient !== exitedClient || isDeactivated) {
    return;
  }
  clearSessionTracking();
  const now = Date.now();
  while (crashTimestamps[0] !== undefined && crashTimestamps[0] < now - CRASH_WINDOW_DURATION) {
    crashTimestamps.shift();
  }
  logError(`[LSP] Exited unexpectedly (${formatProcessExitDetail(exitCode, signal)})`);
  if (crashTimestamps.push(now) > MAX_CRASH_RESTARTS) {
    reportErrorStatus('LSP crash', undefined, RESTART_LABEL, CMD_RESTART_SERVER);
    return;
  }
  const backoffDelay = BASE_CRASH_BACKOFF_DELAY * 2 ** (crashTimestamps.length - 1);
  setStatus('sync~spin', `Retry (${backoffDelay}ms)…`);
  clearTimer(crashRetryTimer);
  if (!isDeactivated) {
    crashRetryTimer = setTimer(() => {
      crashRetryTimer = undefined;
      onRetry();
    }, backoffDelay);
  }
}

/**
 * Activates a newly initialized `client`, registers language providers, opens buffered `.cx` tabs, and updates status.
 *
 * @param client   Newly initialized `corex lsp` client session.
 */
function activateReadyClient(client: LspClientSession): LspClientSession {
  activeClient = client;
  const { capabilities, serverInfo } = client.initializeResult;
  if (lspProviderSubs.length === 0) {
    const serverLegend = capabilities.semanticTokensProvider?.legend;
    registerLspProviders(
      new SemanticTokensLegend(
        serverLegend ? [...serverLegend.tokenTypes] : [],
        serverLegend ? [...serverLegend.tokenModifiers] : undefined
      )
    );
  }

  for (const document of workspace.textDocuments) {
    syncOpenedDoc(document);
  }
  inlayHintsEmitter?.fire();
  codeLensEmitter?.fire();

  const serverVersion = `v${serverInfo?.version || '0.1.0'}`;
  setStatus('check', serverVersion);
  logInfo(`[LSP] Ready (${serverVersion}, PID ${client.pid ?? 'unknown'})`);
  return client;
}

/**
 * Reconciles `corex lsp`, formatting providers, and status bar against Workspace Trust and config.
 *
 * @param mode   Transition mode (`'fresh'` reset by default, `'stop'` manual stop, or `'keep'`).
 */
function reconcileSession(mode: ReconcileMode = 'fresh'): Promise<LspClientSession | undefined> {
  if (mode === 'fresh') {
    isManuallyStopped = false;
    invalidateConfigCache();
    crashTimestamps.length = 0;
    runnerTerminal?.dispose();
    runnerTerminal = undefined;
    lastMissingKey = undefined;
  } else if (mode === 'stop') {
    if (!isWorkspaceTrusted()) {
      return sessionPromise;
    }
    isManuallyStopped = true;
  }

  const previousPromise = sessionPromise;
  const currentPromise = (async (): Promise<LspClientSession | undefined> => {
    /** Returns `true` when `currentPromise` has been superseded or the extension deactivated. */
    function isStale(): boolean {
      return isDeactivated || sessionPromise !== currentPromise;
    }

    await previousPromise;
    clearTimer(crashRetryTimer);
    crashRetryTimer = undefined;
    await clearSessionTracking();

    const config = readExtensionConfig();
    if (isStale()) {
      return undefined;
    }
    syncFormatProviders();
    if (!isCorexActive() || !config.isLspEnabled || isManuallyStopped) {
      applyInactiveStatus(config);
      return undefined;
    }

    const openCorexFiles: string[] = [];
    for (const document of workspace.textDocuments) {
      if (getValidCorexUri(document) !== undefined) {
        openCorexFiles.push(document.uri.fsPath);
      }
    }
    const { binaryResult, cwd, isInternalCore, workspaceFolders } =
      resolveToolchain(openCorexFiles);

    if (!binaryResult.isFound) {
      reportMissingBinary(binaryResult, config);
      return undefined;
    }

    const { binaryPath } = binaryResult;
    setStatus('sync~spin', 'Start…');
    logInfo(
      `[LSP] Starting ${binaryPath} lsp --stdio${isInternalCore ? ` ${INTERNAL_CORE_FLAG}` : ''}`
    );

    try {
      const client = await startLspClient({
        binaryPath,
        cwd,
        isInternalCore,
        onExit: (exitCode, signal, isUnexpected) => {
          if (isUnexpected) {
            handleUnexpectedServerExit(client, exitCode, signal, () => {
              reconcileSession('keep');
            });
          } else {
            logInfo(`[LSP] Stopped (${formatProcessExitDetail(exitCode, signal)})`);
          }
        },
        onProtocolError: (summary, detail) => {
          logWarn(`[LSP] ${summary}`, detail);
        },
        onPublishDiagnostics: (params: LspPublishDiagnosticsParams) => {
          if (activeClient === client) {
            const canonicalUri = Uri.parse(params.uri).toString();
            pullResultIds.delete(canonicalUri);
            const knownVersion = openDocVersions.get(canonicalUri);
            if (
              knownVersion === undefined ||
              params.version === undefined ||
              params.version >= knownVersion
            ) {
              applyDocDiagnostics(canonicalUri, params);
            }
          }
        },
        onStderr: (stderrLine) => {
          logInfo(`[LSP] ${stderrLine}`);
        },
        onTrace: logTrace,
        traceMode: config.traceServer,
        workspaceFolders,
      });

      if (isStale()) {
        await client.stop();
        return undefined;
      }

      return activateReadyClient(client);
    } catch (error: unknown) {
      if (!isStale()) {
        reportErrorStatus('LSP fail', error);
      }
      return undefined;
    }
  })();

  sessionPromise = currentPromise;
  return currentPromise;
}

// ---------------------- Comment Surround ----------------------

/**
 * Checks whether every selection in `editor` lies strictly inside a single-line `//`, `/|`, or `/#` comment.
 *
 * @param editor   Candidate active text editor.
 */
function hasActiveCommentSelections(editor: TextEditor | undefined): boolean {
  if (!isCorexEditor(editor) || editor.selections.length === 0) {
    return false;
  }
  for (const selection of editor.selections) {
    if (selection.isEmpty || selection.start.line !== selection.end.line) {
      return false;
    }
    const lineText = editor.document.lineAt(selection.start.line).text;
    const isInsideComment = scanLineTokens(lineText, 0, (tokenMatch) =>
      LINE_COMMENT_PREFIX_RX.test(tokenMatch[0])
        ? selection.start.character >= tokenMatch.index + 2
        : undefined
    );
    if (!isInsideComment) {
      return false;
    }
  }
  return true;
}

/**
 * Intercepts `*`, `_`, and `~` typing while a `.cx` comment selection is active to wrap selections symmetrically.
 *
 * @param args   VS Code `'type'` command payload.
 */
async function handleCommentSurroundType(args?: { readonly text?: string }): Promise<unknown> {
  const typedChar = args?.text;
  const currentEditor = window.activeTextEditor;
  if (!typedChar || !currentEditor || !COMMENT_SURROUND_CHAR_RX.test(typedChar)) {
    return commands.executeCommand('default:type', args);
  }
  const currentSelections = currentEditor.selections;
  const isApplied = await currentEditor.edit((editBuilder) => {
    for (const selection of currentSelections) {
      editBuilder.replace(
        selection,
        `${typedChar}${currentEditor.document.getText(selection)}${typedChar}`
      );
    }
  });
  if (isApplied) {
    const shiftedSelections: Selection[] = [];
    for (const selection of currentSelections) {
      const lineIdx = selection.start.line;
      let shift = 1;
      for (const other of currentSelections) {
        if (other.start.line === lineIdx && other.start.character < selection.start.character) {
          shift += 2;
        }
      }
      shiftedSelections.push(
        new Selection(
          lineIdx,
          selection.anchor.character + shift,
          lineIdx,
          selection.active.character + shift
        )
      );
    }
    currentEditor.selections = shiftedSelections;
  }
  return undefined;
}

/** Arms or disposes the layout-independent `'type'` surround hook for `*`, `_`, and `~` in `.cx` comments. */
function syncCommentSurround(): void {
  if (!hasActiveCommentSelections(window.activeTextEditor)) {
    disposeList(commentTypeSubs);
  } else if (commentTypeSubs.length === 0) {
    commentTypeSubs.push(commands.registerCommand('type', handleCommentSurroundType));
  }
}

// ---------------------- Menu & Commands -----------------------

/** Returns `true` when Workspace Trust is granted, otherwise surfaces a Workspace Trust warning toast. */
function ensureTrustedToRun(): boolean {
  if (isWorkspaceTrusted()) {
    return true;
  }
  window.showWarningMessage(`Grant Workspace Trust to run ${COREX_TITLE}.`).then(noop, noop);
  return false;
}

/** Starts or restarts `corex lsp`, enabling `corex.lsp.enable` first if currently disabled. */
async function restartServerCommand(): Promise<LspClientSession | undefined> {
  if (!ensureTrustedToRun()) {
    return undefined;
  }
  if (!readExtensionConfig().isLspEnabled) {
    await getCorexWorkspaceConfig().update('lsp.enable', true, true);
  }
  return reconcileSession('fresh');
}

/** Manually stops `corex lsp` until restarted by the user or a configuration reset. */
function stopServerCommand(): Promise<LspClientSession | undefined> {
  return reconcileSession('stop');
}

/** Toggles `corex.inlayHints.enable` in global user settings. */
function toggleInlayHintsCommand(): Thenable<void> {
  return getCorexWorkspaceConfig().update(
    'inlayHints.enable',
    !readExtensionConfig().isInlayHintsEnabled,
    true
  );
}

/** Toggles `corex.codeLens.enable` in global user settings. */
function toggleCodeLensCommand(): Thenable<void> {
  return getCorexWorkspaceConfig().update(
    'codeLens.enable',
    !readExtensionConfig().isCodeLensEnabled,
    true
  );
}

/** Toggles `corex.format.enable` in global user settings. */
function toggleFormatCommand(): Thenable<void> {
  return getCorexWorkspaceConfig().update(
    'format.enable',
    !readExtensionConfig().isFormatEnabled,
    true
  );
}

/** Applies all `source.fixAll.corex` machine-applicable fixes to the active `.cx` editor. */
async function runFixAllCommand(): Promise<boolean> {
  const document = window.activeTextEditor?.document;
  if (document === undefined) {
    return false;
  }
  const actions = await fetchCodeActions(document, fullDocumentRange(document), {
    only: FIX_ALL_COREX_KIND,
  });
  const firstEdit = actions?.[0]?.edit;
  return Boolean(firstEdit !== undefined && (await workspace.applyEdit(firstEdit)));
}

/** Opens the interactive CoreX status-bar QuickPick menu (`corex.showStatusMenu`). */
function showStatusMenuCommand(): Thenable<unknown> {
  const { client, config, isFormatterActive, lspDetail } = describeServices();
  const seedPaths: string[] = [window.activeTextEditor?.document.uri.fsPath ?? ''];
  for (const folder of getFileWorkspaceFolders()) {
    seedPaths.push(folder.uri.fsPath);
  }
  const projectTomlPath = findProjectToml(seedPaths);
  const hasClient = client !== undefined;
  let formatDescription = 'Disabled';
  if (isFormatterActive) {
    formatDescription = hasClient ? 'LSP' : 'CLI';
  }

  const menuEntries: StatusMenuEntry[] = [
    { kind: QuickPickItemKind.Separator, label: 'Actions' },
    {
      action: () => commands.executeCommand('editor.action.formatDocument'),
      description: formatDescription,
      label: '$(wand) Format Document',
    },
    { action: runFixAllCommand, label: '$(sparkle) Fix Safe Issues' },
    {
      action: toggleInlayHintsCommand,
      description: config.isInlayHintsEnabled ? 'On' : 'Off',
      label: '$(eye) Toggle Inlay Hints',
    },
    {
      action: toggleCodeLensCommand,
      description: config.isCodeLensEnabled ? 'On' : 'Off',
      label: '$(references) Toggle CodeLens',
    },
    {
      action: toggleFormatCommand,
      label: config.isFormatEnabled
        ? '$(circle-slash) Disable Formatter'
        : '$(check) Enable Formatter',
    },
    { kind: QuickPickItemKind.Separator, label: 'Language Server' },
    {
      action: restartServerCommand,
      description: lspDetail,
      label: '$(refresh) Restart Language Server',
    },
    {
      action: hasClient ? stopServerCommand : restartServerCommand,
      label: hasClient
        ? '$(stop-circle) Stop Language Server'
        : '$(play-circle) Start Language Server',
    },
    { kind: QuickPickItemKind.Separator, label: 'Configuration' },
  ];

  if (projectTomlPath !== undefined) {
    menuEntries.push({
      action: () => commands.executeCommand('vscode.open', Uri.file(projectTomlPath)),
      description: workspace.asRelativePath(projectTomlPath, false),
      label: '$(go-to-file) Open Project Config',
    });
  }

  menuEntries.push(
    {
      action: () => commands.executeCommand(CMD_OPEN_SETTINGS, COREX_ID),
      label: `$(gear) ${SETTINGS_LABEL}`,
    },
    {
      action: () => showOutputChannel(),
      description: config.traceServer === OFF_WORD ? '' : config.traceServer,
      label: `$(output) ${OUTPUT_LABEL}`,
    }
  );

  return window.showQuickPick(menuEntries).then((pickedItem) => pickedItem?.action?.());
}

/**
 * Quotes `arg` safely for `cmd.exe`, PowerShell, or POSIX integrated shells.
 *
 * @param arg            Command-line argument string to quote.
 * @param isCmdShell     Whether the integrated shell is Windows `cmd.exe`.
 * @param isPowerShell   Whether the integrated shell is PowerShell (`pwsh` / `powershell`).
 */
function quoteShellArg(arg: string, isCmdShell: boolean, isPowerShell: boolean): string {
  if (isCmdShell) {
    return `"${arg.replaceAll('"', '""')}"`;
  }
  return `'${arg.replaceAll("'", isPowerShell ? "''" : String.raw`'\''`)}'`;
}

/**
 * Hydrates raw JSON CodeLens arguments into `vscode` instances and opens the inline Peek Locations widget.
 *
 * @param rawUri         Target `file:` URI string or `Uri` instance.
 * @param rawPosition    0-based `{ line, character }` anchor coordinate.
 * @param rawLocations   Raw `LspLocation[]` array to display in the peek view.
 */
function peekLocationsCommand(
  rawUri?: unknown,
  rawPosition?: unknown,
  rawLocations?: unknown
): Thenable<unknown> | undefined {
  let targetUri: Uri | undefined = undefined;
  if (isStr(rawUri)) {
    if (isValidUri(rawUri)) {
      targetUri = Uri.parse(rawUri);
    }
  } else if (rawUri !== undefined && rawUri !== null && isStr((rawUri as Uri).scheme)) {
    targetUri = rawUri as Uri;
  }
  if (targetUri === undefined || getValidFileUri(targetUri) === undefined) {
    return undefined;
  }
  return commands.executeCommand(
    'editor.action.peekLocations',
    targetUri,
    toVsPosition(isRecord(rawPosition) ? (rawPosition as Partial<LspPosition>) : undefined),
    mapLocationList(rawLocations) ?? [],
    'peek'
  );
}

/**
 * Dispatches `corex run`, `corex test`, or `corex bench` inside a reused `CoreX` integrated terminal.
 *
 * @param subcommand   CLI subcommand (`'bench'`, `'run'`, or `'test'`).
 * @param rawUri       Optional target `file:` URI string or `Uri` object from CodeLens.
 * @param rawFilter    Optional test or benchmark name filter from CodeLens.
 */
function dispatchCorexSubcommand(
  subcommand: 'bench' | 'run' | 'test',
  rawUri?: unknown,
  rawFilter?: unknown
): void {
  if (!ensureTrustedToRun() || !readExtensionConfig().isEnabled) {
    return;
  }
  const activeEditor = window.activeTextEditor;
  let resolvedUri: Uri | undefined = undefined;
  if (isStr(rawUri)) {
    if (isValidUri(rawUri)) {
      resolvedUri = Uri.parse(rawUri);
    }
  } else if (rawUri !== undefined && rawUri !== null) {
    resolvedUri = rawUri as Uri;
  } else if (isCorexEditor(activeEditor)) {
    resolvedUri = activeEditor.document.uri;
  }

  const targetFile =
    resolvedUri !== undefined && getValidFileUri(resolvedUri) !== undefined
      ? resolvedUri.fsPath
      : '';
  const { binaryResult, cwd, isInternalCore } = resolveToolchain([targetFile]);
  if (cwd === undefined || !binaryResult.isFound) {
    if (cwd !== undefined) {
      logWarn(BINARY_NOT_FOUND_MSG);
    }
    return;
  }

  if (runnerTerminal === undefined || runnerTerminal.exitStatus !== undefined) {
    runnerTerminal?.dispose();
    runnerTerminal = window.createTerminal({ cwd, name: COREX_TITLE });
  }

  const shellPath = env.shell;
  const isPowerShell = PWSH_SHELL_RX.test(shellPath);
  const isCmdShell = CMD_SHELL_RX.test(shellPath);
  const commandParts: string[] = [];
  if (isPowerShell) {
    commandParts.push('&');
  }
  commandParts.push(quoteShellArg(binaryResult.binaryPath, isCmdShell, isPowerShell), subcommand);
  if (isInternalCore) {
    commandParts.push(INTERNAL_CORE_FLAG);
  }
  if (isStr(rawFilter)) {
    const cleanFilter = rawFilter.replace(WIRE_FILTER_QUOTE_RX, '');
    commandParts.push(`--filter ${quoteShellArg(cleanFilter, isCmdShell, isPowerShell)}`);
  }
  if (targetFile.length > 0) {
    commandParts.push(quoteShellArg(targetFile, isCmdShell, isPowerShell));
  }

  runnerTerminal.show(true);
  runnerTerminal.sendText(commandParts.join(' ').replace(NEWLINE_COLLAPSE_RX, ' '));
}

// ------------------------------------- PUBLIC API --------------------------------------

/**
 * Activates the CoreX VS Code extension (`onLanguage:corex`, `workspaceContains:corex.toml`).
 *
 * @param context   VS Code extension host lifecycle context.
 */
export function activate(context: ExtensionContext): void {
  isDeactivated = false;
  const rawVersion = (
    context as { readonly extension?: { readonly packageJSON?: { readonly version?: unknown } } }
  ).extension?.packageJSON?.version;
  extensionVersion = isStr(rawVersion) && rawVersion.length > 0 ? rawVersion : '1.0.0';
  diagnosticCollection = languages.createDiagnosticCollection(COREX_ID);
  codeLensEmitter = new EventEmitter<void>();
  inlayHintsEmitter = new EventEmitter<void>();
  const watcher = workspace.createFileSystemWatcher(`**/{*.cx,${COREX_TOML},${COREX_ID}.lock}`);

  context.subscriptions.push(
    commands.registerCommand(CMD_SHOW_OUTPUT, () => showOutputChannel()),
    commands.registerCommand(CMD_RESTART_SERVER, restartServerCommand),
    commands.registerCommand(CMD_STOP_SERVER, stopServerCommand),
    commands.registerCommand(CMD_SHOW_STATUS_MENU, showStatusMenuCommand),
    commands.registerCommand(CMD_TOGGLE_INLAY_HINTS, toggleInlayHintsCommand),
    commands.registerCommand(CMD_TOGGLE_CODE_LENS, toggleCodeLensCommand),
    commands.registerCommand(CMD_TOGGLE_FORMAT, toggleFormatCommand),
    commands.registerCommand(CMD_FIX_ALL, runFixAllCommand),
    commands.registerCommand(CMD_PEEK_LOCATIONS, peekLocationsCommand),
    commands.registerCommand(CMD_RUN_MAIN, (rawUri?: unknown) => {
      dispatchCorexSubcommand('run', rawUri);
    }),
    commands.registerCommand(CMD_RUN_TEST, (rawUri?: unknown, rawFilter?: unknown) => {
      dispatchCorexSubcommand('test', rawUri, rawFilter);
    }),
    commands.registerCommand(CMD_RUN_BENCH, (rawUri?: unknown, rawFilter?: unknown) => {
      dispatchCorexSubcommand('bench', rawUri, rawFilter);
    }),
    window.onDidChangeActiveTextEditor(() => {
      scheduleDecorations();
      syncCommentSurround();
    }),
    window.onDidChangeTextEditorSelection(syncCommentSurround),
    window.onDidChangeTextEditorVisibleRanges(scheduleDecorations),
    workspace.onDidOpenTextDocument(syncOpenedDoc),
    workspace.onDidChangeTextDocument((changeEvent) => {
      if (changeEvent.contentChanges.length > 0) {
        scheduleDecorations();
        const { document } = changeEvent;
        withRunningDoc(document, (client, canonicalUri) => {
          pullResultIds.delete(canonicalUri);
          if (!openDocVersions.has(canonicalUri)) {
            syncOpenedDoc(document);
          } else {
            const contentChanges: { readonly range: LspRange; readonly text: string }[] = [];
            for (const change of changeEvent.contentChanges) {
              contentChanges.push({ range: toLspRange(change.range), text: change.text });
            }
            if (
              sendDocNotification(
                client,
                'didChange',
                canonicalUri,
                { contentChanges },
                { version: document.version }
              )
            ) {
              openDocVersions.set(canonicalUri, document.version);
            } else {
              closeTrackedDoc(document);
            }
          }
        });
      }
    }),
    workspace.onWillRenameFiles((renameEvent) => {
      const files: LspFileRename[] = [];
      for (const entry of renameEvent.files) {
        const oldUri = getValidFileUri(entry.oldUri);
        const newUri = getValidFileUri(entry.newUri);
        if (oldUri !== undefined && newUri !== undefined) {
          files.push({ newUri, oldUri });
        }
      }
      if (files.length > 0) {
        renameEvent.waitUntil(
          requestLsp('workspace/willRenameFiles', { files }, renameEvent.token, toVsWorkspaceEdit)
        );
      }
    }),
    workspace.onDidSaveTextDocument((document) => {
      withRunningDoc(document, (client, canonicalUri) => {
        sendDocNotification(
          client,
          'didSave',
          canonicalUri,
          openDocVersions.has(canonicalUri) ? undefined : { text: document.getText() }
        );
        refreshSiblingDocs(canonicalUri);
      });
    }),
    workspace.onDidCloseTextDocument(closeTrackedDoc),
    workspace.onDidGrantWorkspaceTrust(() => {
      reconcileSession('fresh');
    }),
    workspace.onDidChangeWorkspaceFolders(() => {
      if (isWorkspaceTrusted()) {
        reconcileSession('fresh');
      }
    }),
    workspace.onDidChangeConfiguration((configEvent) => {
      if (configEvent.affectsConfiguration(COREX_ID)) {
        const previousConfig = readExtensionConfig();
        invalidateConfigCache();
        const nextConfig = readExtensionConfig();
        if (hasServerRestartConfigChange(previousConfig, nextConfig)) {
          reconcileSession('fresh');
        } else {
          if (previousConfig.traceServer !== nextConfig.traceServer) {
            activeClient?.setTraceMode(nextConfig.traceServer);
          }
          syncFormatProviders();
          inlayHintsEmitter?.fire();
          if (previousConfig.isCodeLensEnabled !== nextConfig.isCodeLensEnabled) {
            codeLensEmitter?.fire();
          }
          if (lastStatusState !== undefined && nextConfig.isEnabled) {
            setStatus(lastStatusState[0], lastStatusState[1]);
          }
        }
      }
    }),
    watcher.onDidCreate((uri) => {
      recordWatchedEvent(uri, 1);
    }),
    watcher.onDidChange((uri) => {
      recordWatchedEvent(uri, 2);
    }),
    watcher.onDidDelete((uri) => {
      recordWatchedEvent(uri, 3);
    }),
    watcher
  );

  scheduleDecorations();
  syncCommentSurround();
  reconcileSession('fresh');
}

/** Cleanly shuts down `corex lsp` and disposes all extension host resources. */
export async function deactivate(): Promise<void> {
  isDeactivated = true;
  clearTimer(decorationTimer);
  clearTimer(crashRetryTimer);
  clearTimer(watcherTimer);
  decorationTimer = undefined;
  crashRetryTimer = undefined;
  watcherTimer = undefined;
  await reconcileSession('keep');
  disposeList(lspProviderSubs);
  disposeList(formatProviderSubs);
  disposeList(commentTypeSubs);
  stripGuideDecoration?.dispose();
  mutedDimDecoration?.dispose();
  runnerTerminal?.dispose();
  statusBarItem?.dispose();
  codeLensEmitter?.dispose();
  inlayHintsEmitter?.dispose();
  diagnosticCollection?.dispose();
  stripGuideDecoration = undefined;
  mutedDimDecoration = undefined;
  runnerTerminal = undefined;
  statusBarItem = undefined;
  codeLensEmitter = undefined;
  inlayHintsEmitter = undefined;
  diagnosticCollection = undefined;
  lastStatusState = undefined;
  pendingWatchedEvents.clear();
  disposeLogger();
}
