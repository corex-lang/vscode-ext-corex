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
  commands,
  CompletionItem,
  CompletionList,
  Diagnostic,
  DiagnosticRelatedInformation,
  DocumentHighlight,
  DocumentSymbol,
  EventEmitter,
  Hover,
  InlayHint,
  languages,
  Location,
  MarkdownString,
  ParameterInformation,
  Position,
  Range,
  Selection,
  SemanticTokens,
  SemanticTokensEdit,
  SemanticTokensEdits,
  SemanticTokensLegend,
  SignatureHelp,
  SignatureInformation,
  SymbolInformation,
  TextEdit,
  ThemeColor,
  Uri,
  WorkspaceEdit,
} from 'vscode';
import type {
  CancellationToken,
  CompletionItemKind,
  CompletionItemTag,
  DiagnosticCollection,
  DiagnosticSeverity,
  DiagnosticTag,
  Disposable,
  DocumentHighlightKind,
  EndOfLine,
  ExtensionContext,
  InlayHintKind,
  QuickPickItem,
  QuickPickItemKind,
  ReferenceContext,
  StatusBarAlignment,
  StatusBarItem,
  SymbolKind,
  SymbolTag,
  TextDocument,
  TextEditor,
  TextEditorDecorationType,
} from 'vscode';
import {
  assignProps,
  COREX_ID,
  COREX_TOML,
  findProjectToml,
  isInternalCoreEnabled,
  noop,
  NOT_FOUND_REASON,
  numMax,
  numMin,
  pathDirname,
  resolveCorexBinary,
  splitCsv,
  WS_LOWER,
} from '@/binary';
import {
  clearTimer,
  hasArrayProp,
  isArray,
  isCanceled,
  isJsonRpcRequestError,
  isRecord,
  isStr,
  isValidUri,
  LSP_REQUEST_CANCELED,
  notifyTextDocument,
  OFF_WORD,
  runCorexFmtCli,
  setTimer,
  startLspClient,
  STOPPED_WORD,
  TEXT_DOC_PREFIX,
  withDocUri,
} from '@/client';
import { CFG_KEYS, getCorexWorkspaceConfig, invalidateConfigCache, readCfgTuple } from '@/config';
import type { ExtensionConfigTuple } from '@/config';
import type {
  BinaryResolutionResult,
  LspClientSession,
  LspCodeAction,
  LspCompletionItem,
  LspDiagnostic,
  LspDocumentHighlight,
  LspDocumentSymbol,
  LspFileChangeType,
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
  COREX_TITLE,
  disposeLogger,
  logError,
  logInfo,
  logTrace,
  logWarn,
  showOutputChannel,
  vsWindow,
  vsWorkspace,
} from '@/utils/logger';

// ---------------------------------------- TYPES ----------------------------------------

/** Status-bar Codicon identifier (`check-all`, `check`, `sync~spin`, `warning`, `error`, `circle-slash`). */
type StatusIcon = 'check' | 'check-all' | 'circle-slash' | 'error' | 'sync~spin' | 'warning';

/** Error handling policy for `requestLsp` (`0 = swallow`, `1 = Busy on -32802`, `2 = rethrow RPC`). */
type QueryErrorMode = 0 | 1 | 2;

/** Interactive item inside the CoreX status-bar QuickPick menu (`corex.showStatusMenu`). */
interface StatusMenuEntry extends QuickPickItem {
  /** Callback invoked when the user selects this menu entry. */
  readonly cb?: () => unknown;
}

// --------------------------------------- CONSTS ----------------------------------------

/** Local aliases binding frequently referenced `vscode` values to mangleable identifiers. */
const VsColor = ThemeColor;
const VsRange = Range;
const VsTextEdit = TextEdit;
const VsUri = Uri;
const VsWsEdit = WorkspaceEdit;
const vsCmds = commands;
const vsLangs = languages;
const regCmd = vsCmds.registerCommand;

/** Shared status-bar Codicons, provider names, and common UI labels. */
const [
  LANG_SERVER_TEXT,
  BINARY_NOT_FOUND_MSG,
  SEM_TOKENS,
  START_WORD,
  STOP_WORD,
  ENABLE_WORD,
  DISABLE_WORD,
  ICON_CHECK,
  ICON_OFF,
  ICON_SPIN,
  ICON_WARN,
  ICON_ERR,
  FILE_SCHEME,
  DOC_WORD,
  DISABLED_TEXT,
  UNTRUSTED_WORD,
  FMT_BASE,
  SHOW_OUTPUT_LABEL,
  RESTART_LABEL,
  SETTINGS_LABEL,
  INLAY_HINTS_LABEL,
  CFG_WORD,
  WS_WORD,
  EDITOR_WORD,
] = splitCsv(
  'Language Server,Not found.,SemanticTokens,Start,Stop,Enable,Disable,check,circle-slash,sync~spin,warning,error,file,Document,Disabled,Untrusted,Format,Show Output,Restart,Settings,Inlay Hints,Configuration,Workspace,editor'
) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  StatusIcon,
  StatusIcon,
  StatusIcon,
  StatusIcon,
  StatusIcon,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];

/** Canonical `'Formatter'` service label derived from `FMT_BASE`. */
const FMT_WORD = `${FMT_BASE}ter`;

/** Ordered `corex.*` command IDs matching the registration array in `activate()`. */
const COREX_CMDS = splitCsv(
  `showOutputChannel,restartServer,stopServer,showStatusMenu,toggleInlayHints,toggle${FMT_BASE},fixAll`
).map((subCmd) => `${COREX_ID}.${subCmd}`);

/** Named aliases for `corex.*` command IDs referenced in status-bar links and prompts. */
const [CMD_OUTPUT, CMD_RESTART, CMD_STOP, CMD_STATUS, CMD_HINTS, CMD_FMT] = COREX_CMDS as [
  string,
  string,
  string,
  string,
  string,
  string,
];

/** Local alias binding `CodeActionKind.QuickFix`. */
const QUICK_FIX_KIND = CodeActionKind.QuickFix;

/** Built-in VS Code command opening Settings filtered by query. */
const CMD_OPEN_SETTINGS = 'workbench.action.openSettings';

/** Shared three-per-em-padded middle-dot separator (`U+2004 U+00B7 U+2004`). */
const DOT_SEP = ' · ';

// ----------------------------------- REGEX PATTERNS ------------------------------------

/** Matches comments, multiline string openers, single-line strings/chars, `_unused`, and numeric `_type` suffixes. */
const LINE_TOKEN_RX = new RegExp(
  // oxlint-disable-next-line prefer-named-capture-group -- positional groups avoid unmangleable group keys under 25 KB bundle budget
  /\/(?:[/|#].*|\*.*?(?:\*\/|$))|(?:\b(?:(?:f|b?r)(#*)|b)|(?<![\w"#]))(")$|\b(f(?=#)|b?r)(#*)"|\bf"(?:\\.|[^"\\{]|\{\{|\{(?!\{)(?:@|\{(?:@|[^"{}'])*\}|[^"{}'])*\})*"?|(?:\bb)?(?:@|["'].*)|(_\w+)|\b(?:0(?:[xX][\da-fA-F_]+|[bBoO][\d_]+)(?=_?[iu])|\d[\d_]*(?:(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?(?=_?f))?)(?<!_)(_?(?:[iu](?:8|16|32|64|128|size)|f32|f64))\b|\w+/.source.replaceAll(
    '@',
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/.source
  ),
  'g'
);

// -------------------------------------- INTERNALS --------------------------------------

// ----------------------- Session State ------------------------

/** Active `corex lsp` session set strictly after its initial `didOpen` sweep completes. */
let activeClient: LspClientSession | undefined = undefined;

/** Promise resolving to the ready `LspClientSession` for the current startup generation. */
let sessionPromise: Promise<LspClientSession | undefined> = Promise.resolve(undefined);

/** VS Code Problems panel collection for `corex` diagnostics. */
let diagnosticCollection: DiagnosticCollection | undefined = undefined;

/** Event emitter refreshing editor inlay hints on config or server changes. */
let inlayHintsEmitter: EventEmitter<void> | undefined = undefined;

/** Lazily created status-bar item (`CoreX`). */
let statusBarItem: StatusBarItem | undefined = undefined;

/** Lazily created `[stripGuideDecoration, mutedDimDecoration]` pair for `.cx` editors. */
let editorDecos: readonly [TextEditorDecorationType, TextEditorDecorationType] | undefined =
  undefined;

/** Active `'type'` command hook subscription while a `.cx` comment selection is active. */
const commentTypeSubs: Disposable[] = [];

/** Active timers indexed by slot: `[0 = decorations, 1 = crashRetry, 2 = fsWatcher]`. */
const activeTimers: (ReturnType<typeof setTimeout> | undefined)[] = [];

/** Last binary-missing key surfaced as a toast notification to avoid repeat spam. */
let lastMissingKey: string | undefined = undefined;

/** Last status-bar icon and summary headline used to refresh dynamic config toggles. */
let lastStatusState: readonly [StatusIcon, string] | undefined = undefined;

/** Resolved extension package version (`1.0.0` fallback in headless tests). */
let extVersion: string | undefined = undefined;

/** Whether `corex lsp` was explicitly stopped via `CoreX: Stop Language Server`. */
let isManuallyStopped = false;

/** Whether the extension is currently deactivated. */
let isDeactivated = false;

/** Canonical `doc.uri.toString()` -> latest `doc.version` map of open `file:` `.cx` documents. */
const openDocVersions = new Map<string, number>();

/** Bounded LRU map (`<= 512`) of `previousResultId` tokens for `textDocument/diagnostic`. */
const pullResultIds = new Map<string, string>();

/** Coalesced watched file events awaiting the `75 ms` debounce flush. */
const pendingWatchedEvents = new Map<string, LspFileChangeType>();

/** Subscriptions for LSP-backed language feature providers. */
const lspProviderSubs: Disposable[] = [];

/** Subscriptions for document and range formatting providers. */
const formatProviderSubs: (Disposable | undefined)[] = [];

/** Epoch-millisecond timestamps of unexpected server exits within `CRASH_WINDOW_DURATION`. */
const crashTimestamps: number[] = [];

/**
 * Executes a VS Code command with optional arguments.
 *
 * @param commandId   Command identifier to invoke.
 * @param args        Optional command arguments.
 */
function execVsCmd(commandId: string, ...args: unknown[]): Thenable<unknown> {
  return vsCmds.executeCommand(commandId, ...args);
}

/**
 * Opens VS Code Settings filtered to `corex` (or `corex.<subKey>` when provided).
 *
 * @param subKey   Optional setting suffix under `corex.*`.
 */
function openCorexSettings(subKey?: string): Thenable<unknown> {
  return execVsCmd(CMD_OPEN_SETTINGS, subKey ? `${COREX_ID}.${subKey}` : COREX_ID);
}

/**
 * Constructs a `MarkdownString` with inline HTML enabled, enabling `$(icon)` Codicons and `command:` links only when `allowCmds` is `true`.
 *
 * @param value       Markdown source text.
 * @param allowCmds   When `true`, enables `supportThemeIcons` and full `command:` link trust; otherwise blocks all `command:` URIs.
 */
function mkHtmlMd(value: string, allowCmds?: boolean): MarkdownString {
  return assignProps(new MarkdownString(value, allowCmds), {
    isTrusted: allowCmds || { enabledCommands: [] },
    supportHtml: true,
  });
}

/**
 * Swallows background promise rejections already handled by internal logging.
 *
 * @param promise   Fire-and-forget async operation.
 */
function runDetached(promise: PromiseLike<unknown>): void {
  promise.then(noop, noop);
}

/**
 * Cancels `activeTimers[slot]` and schedules `callback` after `delay` (ms) if not deactivated.
 *
 * @param slot       Timer slot (`0 = decorations`, `1 = crashRetry`, `2 = fsWatcher`).
 * @param delay      Debounce or backoff delay (ms).
 * @param callback   Deferred callback.
 */
function armTimer(slot: 0 | 1 | 2, delay: number, callback?: () => void): void {
  clearTimer(activeTimers[slot]);
  activeTimers[slot] =
    callback && !isDeactivated
      ? setTimer(() => {
          activeTimers[slot] = undefined;
          if (!isDeactivated) {
            callback();
          }
        }, delay)
      : undefined;
}

/**
 * Disposes and clears a mutable array of `Disposable` subscriptions.
 *
 * @param subs   Subscription list to drain.
 */
function disposeList(subs: (Disposable | undefined)[]): void {
  subs.splice(0).map((sub) => sub?.dispose());
}

/** Returns `true` when the active VS Code workspace is trusted. */
function isWsTrusted(): boolean {
  return vsWorkspace.isTrusted;
}

/** Returns `true` when the workspace is trusted and `corex.enable` is `true`. */
function isCorexActive(): boolean {
  return isWsTrusted() && readCfgTuple()[0];
}

/** Returns `activeClient` when its `didOpen` sweep completed and the process is running. */
function getRunningClient(): LspClientSession | undefined {
  return activeClient?.isRunning() ? activeClient : undefined;
}

/** Returns the currently focused VS Code text editor, if any. */
function activeEd(): TextEditor | undefined {
  return vsWindow.activeTextEditor;
}

/**
 * Returns `true` when the extension is active and `ed` hosts a CoreX language buffer.
 *
 * @param ed   Candidate VS Code text editor.
 */
function isCxEd(ed?: TextEditor): ed is TextEditor {
  return !isDeactivated && ed?.document.languageId === COREX_ID;
}

/**
 * Reads `pos.character` from a `Position`-like coordinate.
 *
 * @param pos   Coordinate carrying `.character`.
 */
function charCol(pos: { readonly character: number }): number {
  return pos.character;
}

/**
 * Returns the canonical URI string when `uri` is a local `file:` URI within byte limits, or `false`.
 *
 * @param uri   Candidate VS Code `Uri`.
 */
function validFileUri(uri: Uri): string | false {
  const canonical = uri.toString();
  return uri.scheme === FILE_SCHEME && isValidUri(canonical) && canonical;
}

/**
 * Returns the canonical URI string when `document` is a local `file:` CoreX source document within URI byte limits.
 *
 * @param document   VS Code `TextDocument` to check.
 */
function validCxUri(document: TextDocument): string | false {
  return document.languageId === COREX_ID && validFileUri(document.uri);
}

/**
 * Runs `handler` when `activeClient` is ready and `document` is a valid `file:` CoreX document.
 *
 * @param document   Candidate document.
 * @param handler    Callback receiving `(client, canonicalUri)`.
 */
function withRunningDoc(
  document: TextDocument,
  handler: (client: LspClientSession, uri: string) => void
): void {
  const client = getRunningClient();
  const canonical = client && validCxUri(document);
  if (client && canonical) {
    handler(client, canonical);
  }
}

/** Returns all open local `file:` workspace folders. */
function getFileWsFolders(): readonly { readonly name: string; readonly uri: Uri }[] {
  return (vsWorkspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === FILE_SCHEME);
}

/**
 * Resolves the active `corex` binary, `--internal-core` flag, working directory, and workspace folders.
 *
 * @param fallbackFiles   Open `.cx` file paths consulted when no workspace folder is open.
 */
function resolveToolchain(
  fallbackFiles: readonly string[]
): readonly [BinaryResolutionResult, boolean, string | undefined, LspWorkspaceFolder[]] {
  const cfg = readCfgTuple();
  const folders = getFileWsFolders();
  const workspaceDirs = folders.map((folder) => folder.uri.fsPath);
  return [
    resolveCorexBinary(cfg[4], { workspaceDirs }),
    isInternalCoreEnabled(cfg[5], workspaceDirs, fallbackFiles),
    workspaceDirs[0] ?? (fallbackFiles[0] && pathDirname(fallbackFiles[0])),
    folders.map((folder) => ({ name: folder.name, uri: folder.uri.toString() })),
  ];
}

/**
 * Inserts or updates `(uri, value)` in `cache`, evicting the oldest entry above `512`.
 *
 * @param cache   Bounded LRU map.
 * @param uri     Canonical document URI key.
 * @param value   Cached value.
 */
function putBounded<T>(cache: Map<string, T>, uri: string, value: T): void {
  if (!cache.delete(uri) && cache.size >= 512) {
    cache.delete(cache.keys().next().value as string);
  }
  cache.set(uri, value);
}

/**
 * Wraps an element mapper into an untrusted array validator returning `R[] | null`.
 *
 * @param mapper   Element conversion callback.
 */
function buildListMapper<T, R>(
  mapper: (item: T, index: number) => R
): (rawValue: unknown) => R[] | null {
  return (rawValue) => (isArray(rawValue) ? (rawValue as readonly T[]).map(mapper) : null);
}

/**
 * Returns the VS Code `editorError-foreground` or `editorWarning-foreground` token suffix.
 *
 * @param isErr   When truthy, selects `'Error'`; otherwise `'Warning'`.
 */
function diagFg(isErr?: boolean): string {
  return `${EDITOR_WORD}${isErr ? 'Error' : 'Warning'}-foreground`;
}

/**
 * Narrows `rawVal` to `string | undefined`.
 *
 * @param rawVal   Untrusted string candidate.
 */
function optStr(rawVal: unknown): string | undefined {
  return isStr(rawVal) ? rawVal : undefined;
}

/**
 * Wraps `content` (and inline code pills) in `<span style="color:var(--vscode-<token>);">` outside High Contrast themes.
 *
 * @param content   Markdown or HTML fragment to tint.
 * @param token     VS Code CSS theme color variable suffix (`'list-deemphasizedForeground'` by default).
 */
function wrapThemeSpan(content: string, token = 'list-deemphasizedForeground'): string {
  const open = `<span style="color:var(--vscode-${token});">`;
  return !token || (vsWindow.activeColorTheme?.kind as number) > 2
    ? content
    : `${open}${content.replaceAll(/`[^`\n]+`/g, (hit) => `<code>${open}${hit.slice(1, -1)}</span></code>`)}</span>`;
}

/**
 * Formats a Markdown command link `[label](command:<cmdId>)`.
 *
 * @param label   Link display text.
 * @param cmdId   Full command identifier (`corex.*` or built-in).
 */
function buildCmdLink(label: string, cmdId: string): string {
  return `[${label}](command:${cmdId})`;
}

/**
 * Formats one status-popover service row (`$(icon) **Title[: detail]** [ • links]`).
 *
 * @param glyph    Codicon identifier.
 * @param title    Service name.
 * @param detail   Optional secondary state suffix.
 * @param color    Optional VS Code theme token suffix.
 * @param links    Optional Markdown action links.
 */
function renderSvcRow(
  glyph: string,
  title: string,
  detail = '',
  color = '',
  links?: string
): string {
  const head = wrapThemeSpan(`$(${glyph}) **${title}${detail ? `:** ${detail}` : '**'}`, color);
  return links ? `${head} • ${links}` : head;
}

/**
 * Summarizes `[client, isFmtOn, lspDetail]` for the status bar and menu.
 *
 * @param summary   Primary status headline.
 */
function describeServices(
  summary = STOPPED_WORD
): readonly [LspClientSession | undefined, boolean, string] {
  const cfg = readCfgTuple();
  const client = getRunningClient();
  let lspDetail = DISABLED_TEXT;
  if (!isWsTrusted()) {
    lspDetail = UNTRUSTED_WORD;
  } else if (client) {
    lspDetail = `PID ${client.pid}`;
  } else if (isManuallyStopped) {
    lspDetail = STOPPED_WORD;
  } else if (cfg[1]) {
    lspDetail = summary;
  }
  return [client, isCorexActive() && cfg[2], lspDetail];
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
  const [client, isFmtOn, lspDetail] = describeServices(summary);
  const trusted = isWsTrusted();
  const isFault = icon === ICON_ERR || icon === ICON_WARN;
  const isSpin = icon === ICON_SPIN;
  const isSpecial = isFault || isSpin;
  const faultColor = isFault ? diagFg(icon === ICON_ERR) : '';
  const lspRow = client
    ? renderSvcRow(
        ICON_CHECK,
        LANG_SERVER_TEXT,
        '',
        '',
        `${buildCmdLink(RESTART_LABEL, CMD_RESTART)}${DOT_SEP}${buildCmdLink(STOP_WORD, CMD_STOP)}`
      )
    : renderSvcRow(
        isSpecial ? icon : ICON_OFF,
        LANG_SERVER_TEXT,
        isSpin ? summary : lspDetail,
        faultColor,
        buildCmdLink(
          isSpin ? STOP_WORD : ([START_WORD, RESTART_LABEL] as const)[Number(isFault) as 0 | 1],
          isSpin ? CMD_STOP : CMD_RESTART
        )
      );
  const fIdx = Number(isFmtOn) as 0 | 1;
  const fmtRow =
    !trusted || (isFault && isFmtOn && !summary.startsWith('LSP'))
      ? renderSvcRow(icon, FMT_WORD, trusted ? summary : UNTRUSTED_WORD, faultColor)
      : renderSvcRow(
          ([ICON_OFF, ICON_CHECK] as const)[fIdx],
          FMT_WORD,
          ([DISABLED_TEXT, ''] as const)[fIdx],
          '',
          buildCmdLink(([ENABLE_WORD, DISABLE_WORD] as const)[fIdx], CMD_FMT)
        );
  const pillIcon = isSpecial
    ? icon
    : ([ICON_OFF, ICON_CHECK, 'check-all'] as const)[(Number(Boolean(client)) + fIdx) as 0 | 1 | 2];
  const cfg = readCfgTuple();
  const tooltip = mkHtmlMd(
    `**${COREX_TITLE}**${DOT_SEP}${summary} <sub>${wrapThemeSpan(`(ext v${extVersion})`)}</sub>\n\n${lspRow}  \n${fmtRow}\n\n${buildCmdLink(`${INLAY_HINTS_LABEL}: ${cfg[3] ? 'On' : 'Off'}`, CMD_HINTS)}${DOT_SEP}${buildCmdLink(SETTINGS_LABEL, `${CMD_OPEN_SETTINGS}?%22${COREX_ID}%22`)}${DOT_SEP}${buildCmdLink('Output', CMD_OUTPUT)}`,
    true
  );
  assignProps((statusBarItem ??= vsWindow.createStatusBarItem(2 as StatusBarAlignment, 100)), {
    backgroundColor: isFault ? new VsColor(`statusBarItem.${icon}Background`) : undefined,
    command: CMD_STATUS,
    text: `$(${pillIcon}) ${COREX_TITLE}`,
    tooltip,
  }).show();
}

// ------------------------ Type Mappers ------------------------

/**
 * Coerces an untrusted numeric field into a clamped non-negative integer (`0` on `NaN`).
 *
 * @param rawNum   Untrusted numeric coordinate or index.
 */
function toNonNegInt(rawNum: unknown): number {
  return numMax(0, Math.trunc(rawNum as number) || 0);
}

/**
 * Shifts a 1-based LSP enum value (`1..maxZero + 1`) to a clamped 0-based VS Code enum (`0..maxZero`).
 *
 * @param oneBased   1-based LSP integer discriminant.
 * @param maxZero    Maximum valid 0-based target discriminant.
 */
function shiftEnum(oneBased: number, maxZero: number): number {
  return numMin(maxZero, toNonNegInt(oneBased - 1));
}

/**
 * Wraps `range` into `{ range: LspRange }` (with optional Quick Fix `codeAction` context).
 *
 * @param range        VS Code UTF-16 range.
 * @param isQuickFix   Whether to attach `{ context: { only: [QuickFix] } }`.
 */
function toRangeParam(range: Range, isQuickFix?: boolean): Readonly<Record<string, unknown>> {
  return {
    range: { end: range.end, start: range.start },
    ...(isQuickFix && { context: { only: [QUICK_FIX_KIND] } }),
  };
}

/**
 * Converts an `LspPosition` into a clamped non-negative VS Code `Position`.
 *
 * @param position   0-based LSP position.
 */
function toVsPos(position?: Partial<LspPosition>): Position {
  return new Position(toNonNegInt(position?.line), toNonNegInt(position?.character));
}

/**
 * Converts an `LspRange` into a `Range`.
 *
 * @param range   0-based LSP range.
 */
function toVsRange(range?: Partial<LspRange>): Range {
  return new VsRange(toVsPos(range?.start), toVsPos(range?.end));
}

/**
 * Converts an untrusted `LspRange` object into a `Range | undefined`.
 *
 * @param rawRange   Untrusted range field.
 */
function tryVsRange(rawRange: unknown): Range | undefined {
  return isRecord((rawRange as Partial<LspRange> | undefined)?.start) &&
    isRecord((rawRange as LspRange).end)
    ? toVsRange(rawRange as LspRange)
    : undefined;
}

/**
 * Converts an `LspLocation` into a VS Code `Location`.
 *
 * @param location   Cross-file target location.
 */
function toVsLocation(location: LspLocation): Location {
  return new Location(
    VsUri.parse(isValidUri(location.uri) ? location.uri : 'file:///'),
    toVsRange(location.range)
  );
}

/**
 * Converts an untrusted semantic tokens response into `SemanticTokens | null`.
 *
 * @param rawValue   Untrusted LSP semantic tokens payload.
 */
function mapSemTokens(rawValue: unknown): SemanticTokens | null {
  return hasArrayProp(rawValue, 'data')
    ? new SemanticTokens(
        new Uint32Array(rawValue.data as readonly number[]),
        optStr(rawValue.resultId)
      )
    : null;
}

/**
 * Filters numeric LSP tags inside `[1, maxTag]` using an explicit loop.
 *
 * @param tags     Numeric tag array from LSP wire payload.
 * @param maxTag   Maximum valid 1-based tag (`1 = Deprecated`, `2 = DiagnosticTag.Deprecated`).
 */
function pickTags<T extends number>(
  tags: readonly number[] | undefined,
  maxTag = 1
): T[] | undefined {
  const valid = tags?.filter((tag) => tag > 0 && tag <= maxTag) as T[] | undefined;
  return valid?.[0] && valid;
}

/**
 * Converts a slice of `LspDiagnostic` items into `Diagnostic[]`.
 *
 * @param items   LSP diagnostics for a single document.
 */
function toVsDiagnostics(items: readonly LspDiagnostic[]): Diagnostic[] {
  return items.map((item) =>
    assignProps(
      new Diagnostic(
        toVsRange(item.range),
        item.message,
        shiftEnum(item.severity ?? 1, 3) as DiagnosticSeverity
      ),
      {
        code: item.code,
        relatedInformation: item.relatedInformation?.map(
          (rel) => new DiagnosticRelatedInformation(toVsLocation(rel.location), rel.message)
        ),
        source: item.source ?? COREX_ID,
        tags: pickTags<DiagnosticTag>(item.tags, 2),
      }
    )
  );
}

/** Shared validator mapping an untrusted `LspTextEdit[]` array into `TextEdit[] | null`. */
const mapEditList = buildListMapper(
  (edit: LspTextEdit) => new VsTextEdit(toVsRange(edit.range), optStr(edit.newText) ?? '')
);

/** Shared validator mapping an untrusted `LspLocation[]` array into `Location[] | null`. */
const mapLocationList = buildListMapper(toVsLocation);

/**
 * Recursively converts an `LspDocumentSymbol` tree into a `DocumentSymbol` tree.
 *
 * @param rawSym   Hierarchical LSP document symbol node.
 */
function toVsDocSymbol(rawSym: LspDocumentSymbol): DocumentSymbol {
  return assignProps(
    new DocumentSymbol(
      rawSym.name,
      rawSym.detail ?? '',
      shiftEnum(rawSym.kind, 25) as SymbolKind,
      toVsRange(rawSym.range),
      toVsRange(rawSym.selectionRange)
    ),
    { children: rawSym.children?.map(toVsDocSymbol) ?? [], tags: pickTags<SymbolTag>(rawSym.tags) }
  );
}

/**
 * Narrows `string | LspMarkupContent` into `string | MarkdownString | undefined`, styling contract footers.
 *
 * @param docVal   Untrusted documentation block.
 */
function toVsDoc(docVal: unknown): string | MarkdownString | undefined {
  if (!isRecord(docVal) || !isStr(docVal.value)) {
    return optStr(docVal);
  }
  const rawMd = docVal.value;
  return docVal.kind === 'markdown'
    ? mkHtmlMd(
        rawMd
          .replaceAll(/[⚠✗] [^\n •<]+/g, (hit) => wrapThemeSpan(hit, diagFg(hit[0] === '✗')))
          .replaceAll(
            /<sub>[\s\S]*?<\/sub>/g,
            (hit) => `<sub>${wrapThemeSpan(hit.slice(5, -6))}</sub>`
          )
      )
    : rawMd;
}

/**
 * Validates and converts an untrusted `LspWorkspaceEdit` into a `WorkspaceEdit | null`.
 *
 * @param rawEdit   Untrusted workspace edit object.
 */
function toVsWorkspaceEdit(rawEdit: unknown): WorkspaceEdit | null {
  const changes = isRecord(rawEdit) ? rawEdit.changes : null;
  if (changes !== undefined && !isRecord(changes)) {
    return null;
  }
  const edit = new VsWsEdit();
  for (const [uri, rawEdits] of Object.entries(changes ?? {})) {
    const mappedEdits = isValidUri(uri) && mapEditList(rawEdits);
    if (mappedEdits) {
      edit.set(VsUri.parse(uri), mappedEdits);
    }
  }
  return edit;
}

// --------------------- Diagnostics & Sync ---------------------

/**
 * Publishes converted `items` into `diagnosticCollection` for `targetUri`.
 *
 * @param targetUri   Document `Uri` or canonical URI string.
 * @param items       Wire LSP diagnostics.
 */
function publishDocDiags(targetUri: Uri | string, items: readonly LspDiagnostic[]): void {
  diagnosticCollection?.set(
    isStr(targetUri) ? VsUri.parse(targetUri) : targetUri,
    toVsDiagnostics(items)
  );
}

/**
 * Records `document` in `openDocVersions` and sends `textDocument/didOpen` if `activeClient` is ready.
 *
 * @param document   Open `file:` CoreX document.
 */
function syncOpenedDoc(document: TextDocument): void {
  withRunningDoc(document, (client, uri) => {
    if (
      !openDocVersions.has(uri) &&
      notifyTextDocument(client, 'didOpen', uri, {
        languageId: COREX_ID,
        text: document.getText(),
        version: document.version,
      })
    ) {
      openDocVersions.set(uri, document.version);
    }
  });
}

/**
 * Removes `document` from open/pull caches, clears its diagnostics, and notifies `didClose` when tracked.
 *
 * @param document   Closed or evicted document.
 * @param client     Optional running `LspClientSession`.
 */
function closeTrackedDoc(document: TextDocument, client = getRunningClient()): void {
  const uri = document.uri.toString();
  pullResultIds.delete(uri);
  diagnosticCollection?.delete(document.uri);
  if (openDocVersions.delete(uri) && client) {
    notifyTextDocument(client, 'didClose', uri);
  }
}

/**
 * Awaits the ready `LspClientSession`, dispatches `method`, and maps the untrusted result.
 *
 * @param method    Full LSP method name.
 * @param params    Request parameter object.
 * @param token     Cancellation token.
 * @param mapFn     Validator and converter returning `R | null`.
 * @param errMode   Error propagation mode (`0 = null`, `1 = Busy`, `2 = rethrow RPC`).
 */
async function requestLsp<R>(
  method: string,
  params: unknown,
  token: CancellationToken | undefined,
  mapFn: (rawValue: unknown) => R | null,
  errMode: QueryErrorMode = 0
): Promise<R | null> {
  const client = isCorexActive() && readCfgTuple()[1] ? await sessionPromise : undefined;
  if (client === activeClient && client?.isRunning()) {
    try {
      return mapFn(await client.request(method, params, token));
    } catch (error: unknown) {
      if (
        !isCanceled(token) &&
        errMode > 0 &&
        (!isJsonRpcRequestError(error) || error.code !== LSP_REQUEST_CANCELED)
      ) {
        throw errMode === 1 ? new Error('Busy', { cause: error }) : error;
      }
    }
  }
  return null;
}

/**
 * Executes a `textDocument/*` LSP query and maps the untrusted result.
 *
 * @param document    Target VS Code document.
 * @param subMethod   Method suffix under `textDocument/`.
 * @param extra       Additional request parameters.
 * @param token       Optional cancellation token.
 * @param mapFn       Validator and converter returning `R | null`.
 * @param errMode     Error propagation mode (`0 = null`, `1 = Busy`, `2 = rethrow RPC`).
 */
function queryDoc<R>(
  document: TextDocument,
  subMethod: string,
  extra: Readonly<Record<string, unknown>>,
  token: CancellationToken | undefined,
  mapFn: (rawValue: unknown) => R | null,
  errMode: QueryErrorMode = 0
): Promise<R | null> | null {
  const uri = validCxUri(document);
  return uri
    ? requestLsp(TEXT_DOC_PREFIX + subMethod, withDocUri(uri, extra), token, mapFn, errMode)
    : null;
}

/**
 * Executes a position-based `textDocument/*` LSP query.
 *
 * @param document    Target VS Code document.
 * @param subMethod   Method suffix under `textDocument/`.
 * @param position    Cursor position.
 * @param token       Cancellation token.
 * @param mapFn       Validator and converter returning `R | null`.
 * @param extra       Optional additional parameters.
 * @param errMode     Error propagation mode.
 */
function queryPos<R>(
  document: TextDocument,
  subMethod: string,
  position: Position,
  token: CancellationToken,
  mapFn: (rawValue: unknown) => R | null,
  extra?: Readonly<Record<string, unknown>>,
  errMode: QueryErrorMode = 0
): Promise<R | null> | null {
  return queryDoc(document, subMethod, { ...extra, position }, token, mapFn, errMode);
}

/**
 * Refreshes diagnostics, semantic tokens, and inlay hints across open `.cx` tabs.
 *
 * @param excludedUri   Optional URI already updated by `didSave` push diagnostics.
 */
function refreshSiblingDocs(excludedUri?: string): void {
  const client = getRunningClient();
  if (!client) {
    return;
  }
  if (!excludedUri || openDocVersions.size > 1) {
    inlayHintsEmitter?.fire();
  }
  for (const [uri, ver] of openDocVersions) {
    if (uri !== excludedUri) {
      const reqParams = withDocUri(uri, { previousResultId: pullResultIds.get(uri) });
      runDetached(
        client.request(`${TEXT_DOC_PREFIX}diagnostic`, reqParams).then((report) => {
          if (isRecord(report) && activeClient === client && openDocVersions.get(uri) === ver) {
            if (isStr(report.resultId)) {
              putBounded(pullResultIds, uri, report.resultId);
            }
            if (report.kind === 'full' && isArray(report.items)) {
              publishDocDiags(uri, report.items as readonly LspDiagnostic[]);
            }
          }
        })
      );
    }
  }
}

// --------------------- Language Providers ---------------------

/**
 * Expands `'#'` into `'Document'` and strips `'!'` / `'*'` markers.
 *
 * @param kind   Provider base name with optional `'!'` change-event, `'#'` prefix, or `'*'` plural marker.
 */
function cleanProviderKind(kind: string): string {
  return kind.replaceAll(/[!*]/g, '').replace('#', DOC_WORD);
}

/**
 * Registers a `vscode.languages.register<kind>Provider` (`'!'` attaches `inlayHintsEmitter`, `'#'` = `'Document'`, `'*'` = `'s'`).
 *
 * @param kind       VS Code provider base name.
 * @param provider   Provider object or single-method callback function.
 * @param extra      Optional trailing registration arguments (trigger chars, metadata).
 */
function registerLangProvider(kind: string, provider: unknown, ...extra: unknown[]): Disposable {
  const fullKind = cleanProviderKind(kind);
  return (vsLangs as unknown as Record<string, (...rest: unknown[]) => Disposable>)[
    `register${fullKind}Provider`
  ]?.(
    ...(fullKind[0] === 'W' ? [] : [{ language: COREX_ID, scheme: FILE_SCHEME }]),
    {
      ...(kind[0] === '!' && {
        [`onDidChange${fullKind.replace(DOC_WORD, '')}`]: inlayHintsEmitter?.event,
      }),
      ...(typeof provider === 'function'
        ? { [`provide${fullKind}${kind.endsWith('*') ? 's' : ''}`]: provider }
        : (provider as Record<string, unknown>)),
    },
    ...extra
  ) as Disposable;
}

/**
 * Registers a position-based `textDocument/*` provider deriving its `camelCase` LSP method name from `kind`.
 *
 * @param kind    VS Code provider base name (`'#'` = `'Document'`, trailing `'*'` = plural `'s'`).
 * @param mapFn   Validator and converter returning `R | null`.
 * @param extra   Optional trailing registration arguments.
 */
function registerPosProvider<R>(
  kind: string,
  mapFn: (rawValue: unknown) => R | null,
  ...extra: unknown[]
): Disposable {
  const base = cleanProviderKind(kind).replace('Item', '');
  const subMethod = (base[0] as string).toLowerCase() + base.slice(1);
  return registerLangProvider(
    kind,
    (document: TextDocument, position: Position, token: CancellationToken) =>
      queryPos(document, subMethod, position, token, mapFn),
    ...extra
  );
}

/** Synchronizes `DocumentFormattingEditProvider` and `DocumentRangeFormattingEditProvider` registrations. */
function syncFormatProviders(): void {
  disposeList(formatProviderSubs);
  const cfg = readCfgTuple();
  if (!isCorexActive() || !cfg[2]) {
    return;
  }

  formatProviderSubs.push(
    registerLangProvider(
      `#${FMT_BASE}tingEdit*`,
      async (document: TextDocument, options: unknown, token: CancellationToken) => {
        if (!isCorexActive() || !validCxUri(document)) {
          return null;
        }
        let edits = readCfgTuple()[1]
          ? await queryDoc(document, 'formatting', { options }, token, mapEditList)
          : null;
        if (!edits && !isCanceled(token) && !getRunningClient()) {
          const [binaryRes, isInternalCore] = resolveToolchain([document.uri.fsPath]);
          if (!binaryRes.isFound) {
            logWarn(BINARY_NOT_FOUND_MSG);
            return null;
          }
          const originalText = document.getText();
          const formattedText = await runCorexFmtCli(
            binaryRes.binaryPath,
            originalText,
            isInternalCore,
            token
          );
          if (formattedText !== null) {
            edits =
              originalText === formattedText
                ? []
                : [new VsTextEdit(new VsRange(0, 0, document.lineCount, 0), formattedText)];
          }
        }
        if (edits?.[0] && (document.eol as number) === 2) {
          edits.push(VsTextEdit.setEndOfLine(1 as EndOfLine));
        }
        return edits || null;
      }
    ),
    cfg[1]
      ? registerLangProvider(
          `#Range${FMT_BASE}tingEdit*`,
          (document: TextDocument, range: Range, options: unknown, token: CancellationToken) =>
            queryDoc(
              document,
              'rangeFormatting',
              { ...toRangeParam(range), options },
              token,
              mapEditList
            )
        )
      : undefined
  );
}

/**
 * Queries `textDocument/semanticTokens/<subPath>` with `-32802` Busy propagation.
 *
 * @param document   Target VS Code document.
 * @param subPath    Endpoint suffix under `textDocument/semanticTokens/`.
 * @param extra      Additional request parameters.
 * @param token      Cancellation token.
 * @param mapFn      Response converter (`mapSemTokens` by default).
 */
function querySem<R = SemanticTokens>(
  document: TextDocument,
  subPath: string,
  extra: Readonly<Record<string, unknown>>,
  token: CancellationToken,
  mapFn: (rawValue: unknown) => R | null = mapSemTokens as (rawValue: unknown) => R | null
): Promise<R | null> | null {
  return queryDoc(document, `semanticTokens/${subPath}`, extra, token, mapFn, 1);
}

// --------------------- Server Supervision ---------------------

/**
 * Displays an error toast with a primary command button and `'Show Output'`.
 *
 * @param message         Error message text.
 * @param primaryButton   Primary action label.
 * @param commandId       VS Code command ID to execute when `primaryButton` is selected.
 * @param commandArg      Optional argument passed to `commandId`.
 */
function showErrorPrompt(message: string, primaryButton: string, onPrimary: () => unknown): void {
  runDetached(
    vsWindow
      .showErrorMessage(message, primaryButton, SHOW_OUTPUT_LABEL)
      .then((choice) => (choice === primaryButton ? onPrimary() : choice && showOutputChannel()))
  );
}

/** Clears open-document tracking maps and diagnostics without touching `sessionPromise`. */
function clearSessionTracking(): void {
  activeClient = undefined;
  [openDocVersions, pullResultIds, diagnosticCollection].map((store) => store?.clear());
}

/**
 * Updates the status bar to `'error'` and logs `message` to the `CoreX` output channel.
 *
 * @param message   Error summary text.
 * @param error     Optional underlying error detail.
 */
function reportErrorStatus(message: string, error?: unknown): void {
  setStatus(ICON_ERR, message);
  logError(message, error);
}

/**
 * Registers all LSP-backed VS Code language feature providers once `client` is initialized.
 *
 * @param client   Initialized `LspClientSession` supplying `semanticTokensProvider.legend`.
 */
function ensureLspProviders(client: LspClientSession): void {
  if (lspProviderSubs[0] || !inlayHintsEmitter) {
    return;
  }
  const srvLegend = client.initializeResult.capabilities.semanticTokensProvider?.legend;
  const legend = new SemanticTokensLegend(
    (srvLegend?.tokenTypes as string[] | undefined) ?? [],
    (srvLegend?.tokenModifiers as string[] | undefined) ?? []
  );
  const fullSemMethod = `provide${DOC_WORD}${SEM_TOKENS}`;
  lspProviderSubs.push(
    registerLangProvider(
      `!#${SEM_TOKENS}`,
      {
        [fullSemMethod]: (document: TextDocument, token: CancellationToken) =>
          querySem(document, 'full', {}, token),
        [`${fullSemMethod}Edits`]: (
          document: TextDocument,
          previousResultId: string,
          token: CancellationToken
        ) =>
          querySem<SemanticTokens | SemanticTokensEdits>(
            document,
            'full/delta',
            { previousResultId },
            token,
            (rawValue) =>
              hasArrayProp(rawValue, 'edits')
                ? new SemanticTokensEdits(
                    (rawValue.edits as readonly LspSemanticTokensEdit[]).map(
                      (ed) =>
                        new SemanticTokensEdit(
                          ed.start,
                          ed.deleteCount,
                          ed.data && new Uint32Array(ed.data)
                        )
                    ),
                    optStr(rawValue.resultId)
                  )
                : mapSemTokens(rawValue)
          ),
      },
      legend
    ),
    registerLangProvider(
      `#Range${SEM_TOKENS}`,
      (document: TextDocument, range: Range, token: CancellationToken) =>
        querySem(document, 'range', toRangeParam(range), token),
      legend
    ),
    registerPosProvider('Hover', (rawValue) => {
      const content = isRecord(rawValue) && toVsDoc(rawValue.contents);
      return content ? new Hover(content, tryVsRange(rawValue.range)) : null;
    }),
    ...splitCsv(',Type').map((prefix) =>
      registerPosProvider(
        `${prefix}Definition`,
        (rawValue) =>
          mapLocationList(rawValue) ??
          (isRecord(rawValue) && isValidUri(rawValue.uri)
            ? toVsLocation(rawValue as unknown as LspLocation)
            : null)
      )
    ),
    registerPosProvider(
      '#Highlight*',
      buildListMapper(
        (hit: LspDocumentHighlight) =>
          new DocumentHighlight(
            toVsRange(hit.range),
            shiftEnum(hit.kind ?? 1, 2) as DocumentHighlightKind
          )
      )
    ),
    registerLangProvider(
      'Reference*',
      (
        document: TextDocument,
        position: Position,
        context: ReferenceContext,
        token: CancellationToken
      ) => queryPos(document, 'references', position, token, mapLocationList, { context })
    ),
    registerLangProvider('#Symbol*', (document: TextDocument, token: CancellationToken) =>
      queryDoc(document, 'documentSymbol', {}, token, buildListMapper(toVsDocSymbol))
    ),
    registerLangProvider(`${WS_WORD}Symbol*`, (query: string, token: CancellationToken) =>
      requestLsp(
        `${WS_LOWER}/symbol`,
        { query },
        token,
        buildListMapper((sym: LspSymbolInformation) =>
          assignProps(
            new SymbolInformation(
              sym.name,
              shiftEnum(sym.kind, 25) as SymbolKind,
              sym.containerName ?? '',
              toVsLocation(sym.location)
            ),
            { tags: pickTags<SymbolTag>(sym.tags) }
          )
        )
      )
    ),
    registerPosProvider(
      'CompletionItem*',
      (rawValue) => {
        const rawItems = hasArrayProp(rawValue, 'items') ? rawValue.items : rawValue;
        return isArray(rawItems)
          ? new CompletionList(
              (rawItems as readonly LspCompletionItem[]).map((item, i) => {
                const te = item.textEdit;
                return assignProps(
                  new CompletionItem(
                    item.label,
                    item.kind ? (shiftEnum(item.kind, 24) as CompletionItemKind) : undefined
                  ),
                  {
                    detail: item.detail,
                    documentation: toVsDoc(item.documentation),
                    insertText: te?.newText ?? item.insertText,
                    range: te && toVsRange(te.range),
                    sortText: `${1e5 + i}`,
                    tags: pickTags<CompletionItemTag>(item.tags),
                  }
                );
              }),
              Boolean((rawValue as { isIncomplete?: unknown }).isIncomplete)
            )
          : null;
      },
      ...'.@:'
    ),
    registerPosProvider(
      'SignatureHelp',
      (rawValue) =>
        hasArrayProp(rawValue, 'signatures')
          ? assignProps(new SignatureHelp(), {
              activeParameter: toNonNegInt(rawValue.activeParameter),
              activeSignature: toNonNegInt(rawValue.activeSignature),
              signatures: (rawValue.signatures as readonly LspSignatureInformation[]).map((sig) =>
                assignProps(new SignatureInformation(sig.label, toVsDoc(sig.documentation)), {
                  activeParameter: sig.activeParameter,
                  ...(sig.parameters && {
                    parameters: sig.parameters.map(
                      (param) =>
                        new ParameterInformation(
                          param.label as string | [number, number],
                          toVsDoc(param.documentation)
                        )
                    ),
                  }),
                })
              ),
            })
          : null,
      ...'(,['
    ),
    registerLangProvider(
      '!InlayHints',
      (document: TextDocument, range: Range, token: CancellationToken) =>
        readCfgTuple()[3]
          ? queryDoc(
              document,
              'inlayHint',
              toRangeParam(range),
              token,
              buildListMapper((rawHint: LspInlayHint) => {
                const pos = toVsPos(rawHint.position);
                return assignProps(new InlayHint(pos, rawHint.label), {
                  ...rawHint,
                  kind: pickTags<InlayHintKind>([rawHint.kind as number], 2)?.[0],
                  position: pos,
                  textEdits: mapEditList(rawHint.textEdits) ?? undefined,
                  tooltip: toVsDoc(rawHint.tooltip),
                });
              })
            )
          : []
    ),
    registerLangProvider(
      'CodeActions',
      (document: TextDocument, range: Range, _context: unknown, token: CancellationToken) =>
        queryDoc(
          document,
          'codeAction',
          toRangeParam(range, true),
          token,
          buildListMapper((act: LspCodeAction) =>
            assignProps(new CodeAction(act.title, QUICK_FIX_KIND), {
              ...act,
              diagnostics: act.diagnostics && toVsDiagnostics(act.diagnostics),
              edit: toVsWorkspaceEdit(act.edit) ?? undefined,
              kind: QUICK_FIX_KIND,
            })
          )
        ),
      { providedCodeActionKinds: [QUICK_FIX_KIND] }
    ),
    registerLangProvider('Rename', {
      async prepareRename(document: TextDocument, position: Position, token: CancellationToken) {
        const prep = await queryPos(document, 'prepareRename', position, token, (rawValue) => {
          const range =
            isRecord(rawValue) && isStr(rawValue.placeholder) && tryVsRange(rawValue.range);
          return range ? { placeholder: rawValue.placeholder as string, range } : null;
        });
        if (!prep && !isCanceled(token)) {
          throw new Error('No rename');
        }
        return prep;
      },
      provideRenameEdits: (
        document: TextDocument,
        position: Position,
        newName: string,
        token: CancellationToken
      ) => queryPos(document, 'rename', position, token, toVsWorkspaceEdit, { newName }, 2),
    })
  );
}

/**
 * Updates the status bar when `corex lsp` is untrusted, disabled, or manually stopped.
 *
 * @param cfg   Current configuration tuple.
 */
function applyInactiveStatus(cfg: ExtensionConfigTuple): void {
  disposeList(lspProviderSubs);
  if (!isWsTrusted()) {
    setStatus(ICON_WARN, `${UNTRUSTED_WORD}.`);
  } else if (cfg[0]) {
    setStatus(
      isManuallyStopped ? ICON_OFF : ICON_CHECK,
      isManuallyStopped ? `${STOPPED_WORD}.` : (cfg[2] && `${FMT_BASE} only`) || 'Off'
    );
  } else {
    statusBarItem?.hide();
  }
}

/**
 * Reconciles `corex lsp`, formatting providers, and status bar against Workspace Trust & config.
 *
 * @param mode   Optional transition mode (`1 = fresh reset`, `2 = manual stop`).
 */
function reconcileSession(mode?: 1 | 2): Promise<LspClientSession | undefined> {
  if (mode === 1) {
    isManuallyStopped = false;
    invalidateConfigCache();
    crashTimestamps.length = 0;
    lastMissingKey = undefined;
  } else if (mode === 2) {
    isManuallyStopped = true;
  }
  const prevPromise = sessionPromise;
  let curPromise: Promise<LspClientSession | undefined> | undefined = undefined;
  curPromise = (async (): Promise<LspClientSession | undefined> => {
    await prevPromise.catch(noop);
    armTimer(1, 0);
    const prevClient = activeClient;
    clearSessionTracking();
    await prevClient?.stop();
    const cfg = readCfgTuple();
    if (isDeactivated || sessionPromise !== curPromise) {
      return undefined;
    }
    syncFormatProviders();
    if (!isCorexActive() || !cfg[1] || isManuallyStopped) {
      applyInactiveStatus(cfg);
      return undefined;
    }

    const [binaryRes, isInternalCore, cwd, workspaceFolders] = resolveToolchain(
      vsWorkspace.textDocuments.filter(validCxUri).map((doc) => doc.uri.fsPath)
    );
    if (!binaryRes.isFound) {
      if (binaryRes.reason === NOT_FOUND_REASON) {
        setStatus(ICON_WARN, BINARY_NOT_FOUND_MSG);
        logWarn(BINARY_NOT_FOUND_MSG);
      } else {
        const candidate = binaryRes.configuredCandidate ?? cfg[4];
        const msg = `Missing ${candidate}`;
        reportErrorStatus(msg);
        if (lastMissingKey !== candidate) {
          lastMissingKey = candidate;
          showErrorPrompt(msg, SETTINGS_LABEL, () => openCorexSettings(CFG_KEYS[4]));
        }
      }
      return undefined;
    }

    lastMissingKey = undefined;
    const binPath = binaryRes.binaryPath;
    setStatus(ICON_SPIN, 'Start…');
    logInfo(binPath);

    try {
      const client = await startLspClient({
        binaryPath: binPath,
        cwd,
        isInternalCore,
        onExit: (exitCode, signal, isUnexpected) => {
          if (!isUnexpected || activeClient !== client || isDeactivated) {
            return;
          }
          clearSessionTracking();
          const now = Date.now();
          while ((crashTimestamps[0] ?? now) < now - 60_000) {
            crashTimestamps.shift();
          }
          logError(`${exitCode}/${signal}`);
          if (crashTimestamps.push(now) > 4) {
            const msg = 'LSP crash';
            reportErrorStatus(msg);
            showErrorPrompt(msg, RESTART_LABEL, () => execVsCmd(CMD_RESTART));
            return;
          }
          const delay = 125 * 2 ** crashTimestamps.length;
          setStatus(ICON_SPIN, `Retry (${delay}ms)…`);
          armTimer(1, delay, () => runDetached(reconcileSession()));
        },
        onProtocolError: logWarn,
        onPublishDiagnostics: (params: LspPublishDiagnosticsParams) => {
          if (activeClient === client) {
            const targetUri = VsUri.parse(params.uri);
            const canonicalUri = targetUri.toString();
            pullResultIds.delete(canonicalUri);
            const knownVer = openDocVersions.get(canonicalUri);
            if (knownVer !== undefined && (params.version ?? knownVer) >= knownVer) {
              publishDocDiags(targetUri, params.diagnostics);
            }
          }
        },
        onStderr: (line) => logInfo(`[lsp] ${line}`),
        onTrace: logTrace,
        traceMode: cfg[6],
        workspaceFolders,
      });

      if (isDeactivated || sessionPromise !== curPromise) {
        await client.stop();
        return undefined;
      }

      activeClient = client;
      ensureLspProviders(client);
      vsWorkspace.textDocuments.filter(validCxUri).map(syncOpenedDoc);
      inlayHintsEmitter?.fire();

      const serverVer = `v${client.initializeResult.serverInfo?.version ?? '0.1.0'}`;
      setStatus(ICON_CHECK, serverVer);
      logInfo(serverVer);
      return client;
    } catch (error: unknown) {
      if (!isDeactivated && sessionPromise === curPromise) {
        reportErrorStatus('LSP fail', error);
      }
      return undefined;
    }
  })();
  return (sessionPromise = curPromise);
}

/**
 * Updates or toggles the boolean `corex.*` setting at `CFG_KEYS[idx]` in user configuration.
 *
 * @param idx       Tuple and `CFG_KEYS` index (`1 = lsp.enable`, `2 = format.enable`, `3 = inlayHints.enable`).
 * @param nextVal   Explicit boolean value (`!readCfgTuple()[idx]` toggle when omitted).
 */
function updateCorexBool(idx: 1 | 2 | 3, nextVal = !readCfgTuple()[idx]): Thenable<void> {
  return getCorexWorkspaceConfig().update(CFG_KEYS[idx], nextVal, true);
}

/**
 * Encodes a `Position` (`character < 10^8`) into a monotonic comparable integer key.
 *
 * @param pos   VS Code UTF-16 position.
 */
function encodePosKey(pos: Position): number {
  return pos.line * 1e8 + charCol(pos);
}

/** Applies all non-overlapping `isPreferred` (`MachineApplicable`) quick-fix edits in the active `.cx` editor. */
async function fixAllSafeIssues(): Promise<boolean> {
  const doc = activeEd()?.document;
  const rawActions =
    doc &&
    (await queryDoc(
      doc,
      'codeAction',
      toRangeParam(new VsRange(0, 0, doc.lineCount, 0), true),
      undefined,
      buildListMapper((act: LspCodeAction) => act)
    ));
  const merged = new VsWsEdit();
  for (const item of rawActions ?? []) {
    for (const [uri, nextEdits] of (item.isPreferred && toVsWorkspaceEdit(item.edit)?.entries()) ||
      []) {
      const prevEdits = merged.get(uri);
      if (
        nextEdits[0] &&
        !nextEdits.some((editA) => {
          const startA = encodePosKey(editA.range.start);
          const endA = encodePosKey(editA.range.end);
          return prevEdits.some((editB) => {
            const startB = encodePosKey(editB.range.start);
            const endB = encodePosKey(editB.range.end);
            return (startA < endB && startB < endA) || (startA === startB && endA === endB);
          });
        })
      ) {
        merged.set(uri, [...prevEdits, ...nextEdits]);
      }
    }
  }
  return Boolean(merged.size && (await vsWorkspace.applyEdit(merged)));
}

/** Triggers a detached fresh session reconciliation. */
function triggerFreshReconcile(): void {
  runDetached(reconcileSession(1));
}

/** Starts or restarts `corex lsp` on user command, warning if the workspace is untrusted. */
async function restartFromCommand(): Promise<LspClientSession | undefined> {
  if (!isWsTrusted()) {
    runDetached(vsWindow.showWarningMessage(`Grant ${WS_WORD} Trust to run ${COREX_TITLE}.`));
    return undefined;
  }
  if (!readCfgTuple()[1]) {
    await updateCorexBool(1, true);
  }
  return reconcileSession(1);
}

/** Stops any running `corex lsp` server until restarted by the user or configuration change. */
function stopServerManually(): Promise<LspClientSession | undefined> | undefined {
  return isWsTrusted() ? reconcileSession(2) : undefined;
}

/**
 * Subscribes to `target.onDid<name>` (`'~'` = `'Change'`, `'#'` = `'TextDocument'`, `'$'` = `'TextEditor'`).
 *
 * @param name       Event suffix under `onDid`.
 * @param listener   Event callback.
 * @param target     VS Code event source (`vsWorkspace` by default).
 */
function subscribeDidEvent<T>(
  name: string,
  listener: (event: T) => unknown,
  target: unknown = vsWorkspace
): Disposable {
  return (target as Record<string, (cb: (event: T) => unknown) => Disposable>)[
    `onDid${name.replace('~', 'Change').replace('#', `Text${DOC_WORD}`).replace('$', 'TextEditor')}`
  ]?.(listener) as Disposable;
}

// --------------------- Editor Decorations ---------------------

/**
 * Scans `LINE_TOKEN_RX` tokens on `lineText` from `startCol`, skipping `r#"…"#` / `f#"…"#` bodies.
 *
 * @param lineText   Single source line without line terminators.
 * @param startCol   Zero-based starting UTF-16 column.
 * @param visit      Callback returning a non-`undefined` stop result when matched.
 */
function scanLineTokens<T>(
  lineText: string,
  startCol: number,
  visit: (tokMatch: RegExpExecArray) => T | undefined
): T | undefined {
  LINE_TOKEN_RX.lastIndex = startCol;
  for (
    let tokMatch = LINE_TOKEN_RX.exec(lineText);
    tokMatch;
    tokMatch = LINE_TOKEN_RX.exec(lineText)
  ) {
    if (tokMatch[3]) {
      const closeDelim = `"${tokMatch[4]}`;
      const closeIdx = lineText.indexOf(closeDelim, LINE_TOKEN_RX.lastIndex);
      LINE_TOKEN_RX.lastIndex = closeIdx === -1 ? lineText.length : closeIdx + closeDelim.length;
    } else {
      const hit = visit(tokMatch);
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  return undefined;
}

/**
 * Creates a single-line `Range` spanning `[colStart, colStart + spanLen)` on `lineIdx`.
 *
 * @param lineIdx    Zero-based line index.
 * @param colStart   Zero-based inclusive start column.
 * @param spanLen    Code-unit span length (`0` when omitted).
 */
function createLineRange(lineIdx: number, colStart: number, spanLen = 0): Range {
  return new VsRange(lineIdx, colStart, lineIdx, colStart + spanLen);
}

/**
 * Computes and applies `stripGuideDecoration` and `mutedDimDecoration` across `editor.visibleRanges`.
 *
 * @param editor   Visible CoreX text editor (`languageId === 'corex'`).
 */
function updateEditorDecorations(editor?: TextEditor): void {
  if (!isCxEd(editor)) {
    return;
  }
  const doc = editor.document;
  editorDecos ??= [
    {
      borderColor: new VsColor(`${EDITOR_WORD}IndentGuide.activeBackground1`),
      borderStyle: 'solid',
      borderWidth: '0 0 0 1px',
    },
    { opacity: '0.58' },
  ].map((options) => vsWindow.createTextEditorDecorationType(options)) as unknown as [
    TextEditorDecorationType,
    TextEditorDecorationType,
  ];

  const stripRanges: Range[] = [];
  const mutedRanges: Range[] = [];
  const lastDocLine = doc.lineCount - 1;
  let prevVisEnd = -1;
  let scannedCount = 0;

  for (const visibleRange of editor.visibleRanges) {
    const visEnd = numMin(lastDocLine, visibleRange.end.line);
    const emitStart = numMax(visibleRange.start.line, prevVisEnd + 1);
    const scanEnd = numMin(lastDocLine, visEnd + 256);
    let openLine = -1;
    let openHashes = '';

    for (
      let lineIdx = numMax(0, visibleRange.start.line - 256);
      lineIdx <= scanEnd && scannedCount < 4096;
      lineIdx += 1
    ) {
      scannedCount += 1;
      const lineText = doc.lineAt(lineIdx).text;
      let colIdx = 0;

      if (openLine >= 0) {
        // oxlint-disable-next-line prefer-named-capture-group -- positional groups avoid unmangleable group keys under 25 KB bundle budget
        const closeMatch = /^( *)"(#*)(?!\w)/.exec(lineText);
        if (closeMatch?.[2] === openHashes) {
          const colC = (closeMatch[1] as string).length;
          if (colC > 0 && lineIdx - openLine <= 256) {
            for (
              let i = numMax(openLine + 1, emitStart), stopAt = numMin(lineIdx, visEnd + 1);
              i < stopAt;
              i += 1
            ) {
              if (doc.lineAt(i).text[colC] === ' ') {
                stripRanges.push(createLineRange(i, colC));
              }
            }
          }
          openLine = -1;
          colIdx = closeMatch[0].length;
        }
      }

      if (openLine < 0) {
        const isEmittable = lineIdx >= emitStart && lineIdx <= visEnd;
        const discardMatch =
          !colIdx &&
          isEmittable &&
          // oxlint-disable-next-line prefer-named-capture-group -- positional group avoids unmangleable group keys under 25 KB bundle budget
          /^\s*(_\s*=\s*(?:[a-z][a-z0-9_]*|_\w+)\s*;)\s*(?:\/\/.*)?$/.exec(lineText);
        if (discardMatch) {
          mutedRanges.push(
            createLineRange(lineIdx, lineText.indexOf('_'), (discardMatch[1] as string).length)
          );
        } else {
          scanLineTokens(lineText, colIdx, (tokMatch) => {
            if (tokMatch[2]) {
              openLine = lineIdx;
              openHashes = tokMatch[1] ?? '';
              return 1;
            }
            const dimTok = isEmittable && (tokMatch[5] || tokMatch[6]);
            if (dimTok) {
              mutedRanges.push(
                createLineRange(
                  lineIdx,
                  tokMatch[5] ? tokMatch.index : LINE_TOKEN_RX.lastIndex - dimTok.length,
                  dimTok.length
                )
              );
            }
            return undefined;
          });
        }
      }
    }
    prevVisEnd = numMax(prevVisEnd, visEnd);
  }

  editor.setDecorations(editorDecos[0], stripRanges);
  editor.setDecorations(editorDecos[1], mutedRanges);
}

/** Schedules a `35 ms` debounced decoration pass across all visible `.cx` editors. */
function scheduleDecorations(): void {
  armTimer(0, 35, () => {
    const editors = vsWindow.visibleTextEditors;
    (editors[0] ? editors : [activeEd()]).map(updateEditorDecorations);
  });
}

/** Arms or disposes the layout-independent `'type'` surround hook for `*`, `_`, and `~` in `.cx` comments. */
function syncCommentSurround(): void {
  const editor = activeEd();
  if (
    !isCxEd(editor) ||
    !editor.selections[0] ||
    !editor.selections.every((sel) => {
      const startPos = sel.start;
      return (
        !sel.isEmpty &&
        startPos.line === sel.end.line &&
        scanLineTokens(editor.document.lineAt(startPos.line).text, 0, (tokMatch) =>
          /^\/[^*]/.test(tokMatch[0]) ? charCol(startPos) >= tokMatch.index + 2 : undefined
        )
      );
    })
  ) {
    disposeList(commentTypeSubs);
    return;
  }
  if (!commentTypeSubs[0]) {
    commentTypeSubs.push(
      regCmd('type', async (args?: { readonly text?: string }) => {
        const ch = args?.text;
        const curEd = activeEd();
        if (!ch || !'*_~'.includes(ch) || !curEd) {
          return execVsCmd('default:type', args);
        }
        const curSels = curEd.selections;
        if (
          await curEd.edit((builder) => {
            for (const sel of curSels) {
              const startPos = sel.start;
              builder.replace(
                sel,
                ch +
                  curEd.document
                    .lineAt(startPos.line)
                    .text.slice(charCol(startPos), charCol(sel.end)) +
                  ch
              );
            }
          })
        ) {
          curEd.selections = curSels.map((sel) => {
            const lineIdx = sel.start.line;
            let shift = 1;
            for (const other of curSels) {
              if (other.start.line === lineIdx && charCol(other.start) < charCol(sel.start)) {
                shift += 2;
              }
            }
            return new Selection(
              lineIdx,
              charCol(sel.anchor) + shift,
              lineIdx,
              charCol(sel.active) + shift
            );
          });
        }
        return undefined;
      })
    );
  }
}

// ------------------------------------- PUBLIC API --------------------------------------

/**
 * Activates the CoreX VS Code extension (`onLanguage:corex`, `workspaceContains:corex.toml`).
 *
 * @param context   VS Code extension host lifecycle context.
 */
export function activate(context: ExtensionContext): void {
  isDeactivated = false;
  extVersion =
    optStr(
      (
        context as {
          readonly extension?: { readonly packageJSON?: { readonly version?: unknown } };
        }
      ).extension?.packageJSON?.version
    ) ?? '1.0.0';
  diagnosticCollection = vsLangs.createDiagnosticCollection(COREX_ID);
  inlayHintsEmitter = new EventEmitter<void>();
  const watcher = vsWorkspace.createFileSystemWatcher(`**/{*.cx,${COREX_TOML},${COREX_ID}.lock}`);

  context.subscriptions.push(
    ...[
      showOutputChannel,
      restartFromCommand,
      stopServerManually,
      () => {
        const cfg = readCfgTuple();
        const [client, isFmtOn, lspDetail] = describeServices(lastStatusState?.[1]);
        const fmtKind = client ? 'LSP' : 'CLI';
        const tomlPath = findProjectToml([
          activeEd()?.document.uri.fsPath ?? '',
          ...getFileWsFolders().map((folder) => folder.uri.fsPath),
        ]);
        const menuItems = (
          [
            'Actions',
            [
              'wand',
              `${FMT_BASE} ${DOC_WORD}`,
              () => execVsCmd(`${EDITOR_WORD}.action.format${DOC_WORD}`),
              isFmtOn ? fmtKind : DISABLED_TEXT,
            ],
            ['sparkle', 'Fix All Safe Issues', fixAllSafeIssues],
            ['eye', `Toggle ${INLAY_HINTS_LABEL}`, () => updateCorexBool(3), cfg[3] ? 'On' : 'Off'],
            [
              cfg[2] ? ICON_OFF : ICON_CHECK,
              `${cfg[2] ? DISABLE_WORD : ENABLE_WORD} ${FMT_WORD}`,
              () => updateCorexBool(2),
            ],
            LANG_SERVER_TEXT,
            ['refresh', `${RESTART_LABEL} ${LANG_SERVER_TEXT}`, restartFromCommand, lspDetail],
            [
              `${client ? 'stop' : 'play'}-circle`,
              `${client ? STOP_WORD : START_WORD} ${LANG_SERVER_TEXT}`,
              client ? stopServerManually : restartFromCommand,
            ],
            CFG_WORD,
            tomlPath &&
              ([
                'go-to-file',
                'Open Project Config',
                () => execVsCmd('vscode.open', VsUri.file(tomlPath)),
                vsWorkspace.asRelativePath(tomlPath, false),
              ] as const),
            ['gear', SETTINGS_LABEL, openCorexSettings],
            ['output', SHOW_OUTPUT_LABEL, showOutputChannel, cfg[6] === OFF_WORD ? '' : cfg[6]],
          ] as const
        ).flatMap((row): StatusMenuEntry[] =>
          row
            ? [
                isStr(row)
                  ? { kind: -1 as QuickPickItemKind, label: row }
                  : { cb: row[2], description: row[3], label: `$(${row[0]}) ${row[1]}` },
              ]
            : []
        );
        return vsWindow.showQuickPick(menuItems).then((pickedItem) => pickedItem?.cb?.());
      },
      () => updateCorexBool(3),
      () => updateCorexBool(2),
      fixAllSafeIssues,
    ].map((handler, idx) => regCmd(COREX_CMDS[idx] as string, handler)),
    subscribeDidEvent(
      '~Active$',
      () => {
        scheduleDecorations();
        syncCommentSurround();
      },
      vsWindow
    ),
    subscribeDidEvent('~$Selection', syncCommentSurround, vsWindow),
    subscribeDidEvent('~$VisibleRanges', scheduleDecorations, vsWindow),
    subscribeDidEvent<TextDocument>('Open#', syncOpenedDoc),
    subscribeDidEvent<{
      readonly contentChanges: readonly { readonly range: Range; readonly text: string }[];
      readonly document: TextDocument;
    }>('~#', (ev) => {
      const doc = ev.document;
      if (ev.contentChanges[0]) {
        if (doc.languageId === COREX_ID) {
          scheduleDecorations();
        }
        withRunningDoc(doc, (client, uri) => {
          pullResultIds.delete(uri);
          if (!openDocVersions.has(uri)) {
            syncOpenedDoc(doc);
          } else if (
            notifyTextDocument(client, 'didChange', uri, {
              contentChanges: ev.contentChanges.map((ch) => ({
                ...toRangeParam(ch.range),
                text: ch.text,
              })),
              textDocument: { version: doc.version },
            })
          ) {
            openDocVersions.set(uri, doc.version);
          } else {
            closeTrackedDoc(doc, client);
          }
        });
      }
    }),
    subscribeDidEvent<TextDocument>('Save#', (document) =>
      withRunningDoc(document, (client, uri) => {
        notifyTextDocument(
          client,
          'didSave',
          uri,
          openDocVersions.has(uri) ? undefined : { text: document.getText() }
        );
        refreshSiblingDocs(uri);
      })
    ),
    subscribeDidEvent<TextDocument>('Close#', closeTrackedDoc),
    subscribeDidEvent(`Grant${WS_WORD}Trust`, triggerFreshReconcile),
    subscribeDidEvent(`~${WS_WORD}Folders`, () => isWsTrusted() && triggerFreshReconcile()),
    subscribeDidEvent<{ readonly affectsConfiguration: (section: string) => boolean }>(
      `~${CFG_WORD}`,
      (configEvent) => {
        if (configEvent.affectsConfiguration(COREX_ID)) {
          const prev = readCfgTuple();
          invalidateConfigCache();
          const next = readCfgTuple();
          if (([0, 1, 4, 5] as const).some((idx) => prev[idx] !== next[idx])) {
            triggerFreshReconcile();
          } else {
            if (prev[6] !== next[6]) {
              activeClient?.setTraceMode(next[6]);
            }
            syncFormatProviders();
            if (prev[3] !== next[3]) {
              inlayHintsEmitter?.fire();
            }
            if (lastStatusState && next[0]) {
              setStatus(...lastStatusState);
            }
          }
        }
      }
    ),
    ...splitCsv('Create,~,Delete').map((evName, idx) =>
      subscribeDidEvent<Uri>(
        evName,
        (uri) => {
          const changeType = (idx + 1) as LspFileChangeType;
          const canonicalUri = validFileUri(uri);
          if (
            isDeactivated ||
            !isCorexActive() ||
            !canonicalUri ||
            /(?:^|[\\/])(?:\.(?:corex|git)|build|node_modules|zig-out)(?:[\\/]|$)/.test(
              vsWorkspace.asRelativePath(uri, false)
            )
          ) {
            return;
          }
          if (changeType === 3) {
            pullResultIds.delete(canonicalUri);
          }
          const prevType = pendingWatchedEvents.get(canonicalUri);
          if (prevType === 1 && changeType === 3) {
            pendingWatchedEvents.delete(canonicalUri);
            return;
          }
          putBounded(pendingWatchedEvents, canonicalUri, prevType === 1 ? 1 : changeType);
          armTimer(2, 75, () => {
            const client = getRunningClient();
            if (client && pendingWatchedEvents.size) {
              client.notify(`${WS_LOWER}/didChangeWatchedFiles`, {
                changes: [...pendingWatchedEvents].map(([watchedUri, type]) => ({
                  type,
                  uri: watchedUri,
                })),
              });
              refreshSiblingDocs();
            }
            pendingWatchedEvents.clear();
          });
        },
        watcher
      )
    ),
    watcher
  );

  scheduleDecorations();
  syncCommentSurround();
  triggerFreshReconcile();
}

/** Cleanly shuts down `corex lsp` and disposes all extension host resources. */
export async function deactivate(): Promise<void> {
  isDeactivated = true;
  isManuallyStopped = false;
  activeTimers.splice(0).map(clearTimer);
  await reconcileSession();
  [
    lspProviderSubs,
    formatProviderSubs,
    commentTypeSubs,
    [...(editorDecos ?? []), statusBarItem, inlayHintsEmitter, diagnosticCollection],
  ].map(disposeList);
  [lastStatusState, editorDecos, statusBarItem] = [] as undefined[];
  pendingWatchedEvents.clear();
  crashTimestamps.length = 0;
  disposeLogger();
}
