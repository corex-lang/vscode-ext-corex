/**
 * Extension Entry Point – VS Code host integration for `corex lsp` and `corex fmt`.
 *
 * Activates lazily on `.cx` documents or `corex.toml` workspaces, gates all binary execution
 * behind `workspace.isTrusted`, synchronizes `file:` buffers, maps LSP 3.17 features onto the
 * VS Code host API, and supervises server restarts.
 *
 * Enforces bounded caches, `75 ms` watcher debouncing, and `<= 4` crash restarts per `60 s`.
 */

import type {
  CancellationToken,
  Command,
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
  Terminal,
  TextDocument,
  TextEditor,
  TextEditorDecorationType,
} from 'vscode';
import {
  assignProps,
  COREX_ID,
  COREX_TOML,
  ErrCtor,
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
  CodeAction,
  CodeActionKind,
  CodeLens,
  commands,
  CompletionItem,
  CompletionList,
  COREX_TITLE,
  Diagnostic,
  DiagnosticRelatedInformation,
  disposeLogger,
  DocumentHighlight,
  DocumentSymbol,
  env,
  EventEmitter,
  Hover,
  InlayHint,
  languages,
  Location,
  logError,
  logInfo,
  logTrace,
  logWarn,
  MarkdownString,
  ParameterInformation,
  Position,
  Range,
  Selection,
  SemanticTokens,
  SemanticTokensEdit,
  SemanticTokensEdits,
  SemanticTokensLegend,
  showOutputChannel,
  SignatureHelp,
  SignatureInformation,
  SymbolInformation,
  TextEdit,
  ThemeColor,
  Uri,
  vsWindow,
  vsWorkspace,
  WorkspaceEdit,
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
const VsWsEdit = WorkspaceEdit;
const parseUri = Uri.parse;
const vsLangs = languages;
const regCmd = commands.registerCommand;
const execVsCmd = commands.executeCommand;
const QUICK_FIX_KIND = CodeActionKind.QuickFix;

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
  UNTRUSTED_WORD,
  FMT_BASE,
  OUTPUT_LABEL,
  RESTART_LABEL,
  SETTINGS_LABEL,
  CFG_WORD,
  WS_WORD,
  INLAY_LABEL,
] = splitCsv(
  'Language Server,Not found.,SemanticTokens,Start,Stop,Enable,Disable,check,circle-slash,sync~spin,warning,error,file,Document,Untrusted,Format,Output,Restart,Settings,Configuration,Workspace,Inlay Hints'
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
];

/** Canonical `'Disabled'` status label derived from `DISABLE_WORD`. */
const DISABLED_TEXT = `${DISABLE_WORD}d`;

/** Canonical `'Formatter'` service label derived from `FMT_BASE`. */
const FMT_WORD = `${FMT_BASE}ter`;

/** Ordered `corex.*` command IDs matching the registration array in `activate()`. */
const COREX_CMDS = splitCsv(
  `showOutputChannel,restartServer,stopServer,showStatusMenu,toggleInlayHints,toggle${FMT_BASE},fixAll,runTest,runBench`
).map((subCmd) => `${COREX_ID}.${subCmd}`);

/** Built-in VS Code command opening Settings filtered by query. */
const CMD_OPEN_SETTINGS = 'workbench.action.openSettings';

/** Shared three-per-em-padded middle-dot separator (`U+2004 U+00B7 U+2004`). */
const DOT_SEP = ' · ';

// ----------------------------------- REGEX PATTERNS ------------------------------------

/** Matches comments, multiline string openers, single-line strings/chars, and numeric `_type` suffixes. */
const LINE_TOKEN_RX = new RegExp(
  // oxlint-disable-next-line prefer-named-capture-group -- positional groups avoid unmangleable group keys under 25 KB bundle budget
  /\/(?:[/|#].*|\*.*?(?:\*\/|$))|(?:\b(?:(?:f|b?r)(#*)|b)|(?<![\w"#]))(")$|\b(?:f(?=#)|b?r)(#*)"|\bf"(?:\\.|[^"\\{]|\{\{|\{(?!\{)(?:@|\{(?:@|[^"{}'])*\}|[^"{}'])*\})*"?|(?:\bb)?(?:@|["'].*)|\b(?:0(?:[xX][\da-fA-F_]+|[bBoO][\d_]+)(?=_?[iu])|\d[\d_]*(?:(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?(?=_?f))?)(?<!_)(_?(?:[iu](?:8|16|128|size)|[iuf](?:32|64)))\b|\w+/.source.replace(
    /@/g,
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

/** Reused integrated `Terminal` for `corex.runTest` / `corex.runBench`. */
let runnerTerm: Terminal | undefined = undefined;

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

/** Bounded LRU map (`<= 512`) of `0`-reference binder `Range`s from `corex lsp`. */
const unusedDocRanges = new Map<string, readonly Range[]>();

/** Coalesced watched file events awaiting the `75 ms` debounce flush. */
const pendingWatchedEvents = new Map<string, LspFileChangeType>();

/** Subscriptions for LSP-backed language feature providers. */
const lspProviderSubs: Disposable[] = [];

/** Subscriptions for document and range formatting providers. */
const formatProviderSubs: (Disposable | undefined)[] = [];

/** Epoch-millisecond timestamps of unexpected server exits within `CRASH_WINDOW_DURATION`. */
const crashTimestamps: number[] = [];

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
  activeTimers[slot] = callback && !isDeactivated ? setTimer(callback, delay) : undefined;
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
 * Extracts `holder.uri.fsPath` from a document or workspace folder record.
 *
 * @param holder   Object carrying a `Uri` property.
 */
function uriFsPath(holder: { readonly uri: Uri }): string {
  return holder.uri.fsPath;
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
  const canonical = `${uri}`;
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
  return (vsWorkspace.workspaceFolders ?? []).filter((folder) => validFileUri(folder.uri));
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
  const workspaceDirs = folders.map(uriFsPath);
  return [
    resolveCorexBinary(cfg[4], { workspaceDirs }),
    isInternalCoreEnabled(cfg[5], workspaceDirs, fallbackFiles),
    workspaceDirs[0] ?? (fallbackFiles[0] && pathDirname(fallbackFiles[0])),
    folders.map((folder) => ({ name: folder.name, uri: `${folder.uri}` })),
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
 * Wraps an element mapper into an untrusted array validator returning `R[] | undefined`.
 *
 * @param mapper   Element conversion callback.
 */
function buildListMapper<T, R>(
  mapper: (item: T, index: number) => R
): (rawValue: unknown) => R[] | undefined {
  return (rawValue) => (isArray(rawValue) ? (rawValue as readonly T[]).map(mapper) : undefined);
}

/**
 * Returns the VS Code `editorError-foreground` or `editorWarning-foreground` token suffix.
 *
 * @param isErr   When truthy, selects `'Error'`; otherwise `'Warning'`.
 */
function diagFg(isErr?: boolean): string {
  return `editor${isErr ? 'Error' : 'Warning'}-foreground`;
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
    : `${open}${content.replace(/`[^`\n]+`/g, (hit) => `<code>${open}${hit.slice(1, -1)}</span></code>`)}</span>`;
}

/**
 * Formats a Markdown command link `[label](command:corex.<cmd>)` by `COREX_CMDS` index.
 *
 * @param label    Link display text.
 * @param cmdIdx   Index into `COREX_CMDS`.
 */
function buildCmdLink(label: string, cmdIdx: number): string {
  return `[${label}](command:${COREX_CMDS[cmdIdx]})`;
}

/**
 * Formats one status-popover service row (`$(icon) **Title[: detail]** [ • links]`).
 *
 * @param glyph    Codicon identifier.
 * @param title    Service name.
 * @param detail   Optional secondary state suffix.
 * @param links    Optional Markdown action links.
 */
function renderSvcRow(glyph: StatusIcon, title: string, detail?: string, links?: string): string {
  const head = wrapThemeSpan(
    `$(${glyph}) **${title}${detail ? `:** ${detail}` : '**'}`,
    glyph === ICON_ERR || glyph === ICON_WARN ? diagFg(glyph === ICON_ERR) : ''
  );
  return links ? `${head} • ${links}` : head;
}

/**
 * Coerces an untrusted numeric field into a clamped non-negative integer (`0` on `NaN`).
 *
 * @param rawNum   Untrusted numeric coordinate or index.
 */
function toNonNegInt(rawNum: unknown): number {
  // oxlint-disable-next-line no-bitwise -- truncates finite 32-bit coordinates and maps NaN/undefined to 0
  return numMax(0, (rawNum as number) | 0);
}

/**
 * Summarizes `[client, isFmtOn, lspDetail]` for the status bar and menu.
 *
 * @param summary   Primary status headline.
 * @param cfg       Current configuration tuple.
 */
function describeServices(
  summary: string | undefined,
  cfg: ExtensionConfigTuple
): readonly [LspClientSession | undefined, boolean, string] {
  const client = getRunningClient();
  return [
    client,
    isCorexActive() && cfg[2],
    (!isWsTrusted() && UNTRUSTED_WORD) ||
      (client && `PID ${client.pid}`) ||
      (isManuallyStopped && STOPPED_WORD) ||
      (cfg[1] && (summary || STOPPED_WORD)) ||
      DISABLED_TEXT,
  ];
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
  const cfg = readCfgTuple();
  const [client, isFmtOn, lspDetail] = describeServices(summary, cfg);
  const trusted = isWsTrusted();
  const isFault = icon === ICON_ERR || icon === ICON_WARN;
  const isSpin = icon === ICON_SPIN;
  const isSpecial = isFault || isSpin;
  const cIdx = toNonNegInt(Boolean(client)) as 0 | 1;
  const fIdx = toNonNegInt(isFmtOn) as 0 | 1;
  const stopLink = buildCmdLink(STOP_WORD, 2);
  const startOrRestart = buildCmdLink(cIdx || isFault ? RESTART_LABEL : START_WORD, 1);
  const lspRow = renderSvcRow(
    cIdx || isSpecial ? icon : ICON_OFF,
    LANG_SERVER_TEXT,
    ([isSpin ? summary : lspDetail, ''] as const)[cIdx],
    ([startOrRestart, `${startOrRestart}${DOT_SEP}${stopLink}`, stopLink] as const)[
      isSpin ? 2 : cIdx
    ]
  );
  const fmtRow =
    !trusted || (isFault && isFmtOn && !summary.startsWith('LSP'))
      ? renderSvcRow(icon, FMT_WORD, trusted ? summary : UNTRUSTED_WORD)
      : renderSvcRow(
          ([ICON_OFF, ICON_CHECK] as const)[fIdx],
          FMT_WORD,
          ([DISABLED_TEXT, ''] as const)[fIdx],
          buildCmdLink(([ENABLE_WORD, DISABLE_WORD] as const)[fIdx], 5)
        );
  const pillIcon = isSpecial
    ? icon
    : ([ICON_OFF, ICON_CHECK, `${ICON_CHECK}-all` as StatusIcon] as const)[
        (cIdx + fIdx) as 0 | 1 | 2
      ];
  assignProps((statusBarItem ??= vsWindow.createStatusBarItem(2 as StatusBarAlignment, 100)), {
    backgroundColor: isFault ? new VsColor(`statusBarItem.${icon}Background`) : undefined,
    command: COREX_CMDS[3],
    text: `$(${pillIcon}) ${COREX_TITLE}`,
    tooltip: mkHtmlMd(
      `**${COREX_TITLE}**${DOT_SEP}${summary} <sub>${wrapThemeSpan(`(ext v${extVersion})`)}</sub>\n\n${lspRow}  \n${fmtRow}\n\n${buildCmdLink(`${INLAY_LABEL}: ${cfg[3] ? 'On' : 'Off'}`, 4)}${DOT_SEP}[${SETTINGS_LABEL}](command:${CMD_OPEN_SETTINGS}?%22${COREX_ID}%22)${DOT_SEP}${buildCmdLink(OUTPUT_LABEL, 0)}`,
      true
    ),
  }).show();
}

// ------------------------ Type Mappers ------------------------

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
 * Wraps `range` into `{ range: LspRange }`.
 *
 * @param range   VS Code UTF-16 range.
 */
function toRangeParam(range: Range): Readonly<Record<string, unknown>> {
  return { range: { end: range.end, start: range.start } };
}

/**
 * Converts an `LspPosition` into a clamped non-negative VS Code `Position`.
 *
 * @param position   0-based LSP position.
 */
function toVsPos(position?: Partial<LspPosition>): Position {
  return new Position(
    toNonNegInt(position?.line),
    toNonNegInt(position && charCol(position as Position))
  );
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
  return isRecord((rawRange as Partial<LspRange> | undefined)?.start)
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
    parseUri(isValidUri(location.uri) ? location.uri : 'file:///'),
    toVsRange(location.range)
  );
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
  (edit: LspTextEdit) => new VsTextEdit(toVsRange(edit.range), edit.newText || '')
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
      rawSym.detail || '',
      shiftEnum(rawSym.kind, 25) as SymbolKind,
      toVsRange(rawSym.range),
      toVsRange(rawSym.selectionRange)
    ),
    { children: rawSym.children?.map(toVsDocSymbol) || [], tags: pickTags<SymbolTag>(rawSym.tags) }
  );
}

/**
 * Narrows `string | LspMarkupContent` into `string | MarkdownString | undefined`, styling contract footers.
 *
 * @param docVal   Untrusted documentation block.
 */
function toVsDoc(docVal: unknown): string | MarkdownString | undefined {
  if (!isRecord(docVal) || !isStr(docVal.value)) {
    return isStr(docVal) ? docVal : undefined;
  }
  const rawMd = docVal.value;
  return docVal.kind === 'markdown'
    ? mkHtmlMd(
        rawMd
          .replace(/[⚠✗] [^\n •<]+/g, (hit) => wrapThemeSpan(hit, diagFg(hit[0] === '✗')))
          .replace(/(?<=\n<sub>)[\s\S]*?(?=<\/sub>)/g, (hit) => wrapThemeSpan(hit))
      )
    : rawMd;
}

/**
 * Validates and converts an untrusted `LspWorkspaceEdit` into a `WorkspaceEdit | undefined`.
 *
 * @param rawEdit   Untrusted workspace edit object.
 */
function toVsWorkspaceEdit(rawEdit: unknown): WorkspaceEdit | undefined {
  const changes = isRecord(rawEdit) ? (rawEdit.changes ?? {}) : null;
  if (!isRecord(changes)) {
    return undefined;
  }
  const edit = new VsWsEdit();
  for (const [uri, rawEdits] of Object.entries(changes)) {
    const mappedEdits = isValidUri(uri) && mapEditList(rawEdits);
    if (mappedEdits) {
      edit.set(parseUri(uri), mappedEdits);
    }
  }
  return edit;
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
  let tokMatch: RegExpExecArray | null = null;
  // oxlint-disable-next-line no-cond-assign -- idiomatic non-backtracking RegExp.exec scanner loop
  while ((tokMatch = LINE_TOKEN_RX.exec(lineText))) {
    if (tokMatch[3] !== undefined) {
      const closeIdx = lineText.indexOf(`"${tokMatch[3]}`, LINE_TOKEN_RX.lastIndex);
      LINE_TOKEN_RX.lastIndex = closeIdx === -1 ? 1e9 : closeIdx + 1 + tokMatch[3].length;
    } else {
      const hit = visit(tokMatch);
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  return undefined;
}

/** Schedules a `35 ms` debounced decoration pass across all visible `.cx` editors (`±32`-line viewport overscan). */
function scheduleDecorations(): void {
  armTimer(0, 35, () => {
    const editors = vsWindow.visibleTextEditors;
    (editors[0] ? editors : [activeEd()]).map((editor) => {
      if (!isCxEd(editor)) {
        return;
      }
      const doc = editor.document;
      editorDecos ??= [
        {
          borderColor: new VsColor('editorIndentGuide.activeBackground1'),
          borderStyle: 'solid',
          borderWidth: '0 0 0 1px',
        },
        { opacity: '0.58' },
      ].map((options) => vsWindow.createTextEditorDecorationType(options)) as unknown as [
        TextEditorDecorationType,
        TextEditorDecorationType,
      ];

      const stripRanges: Range[] = [];
      const mutedRanges: Range[] = [...(unusedDocRanges.get(`${doc.uri}`) || [])];
      const lastDocLine = doc.lineCount - 1;
      let prevVisEnd = -1;
      let scannedCount = 0;

      for (const visibleRange of editor.visibleRanges) {
        const startLine = visibleRange.start.line;
        const visEnd = numMin(lastDocLine, visibleRange.end.line + 32);
        const emitStart = numMax(startLine - 32, prevVisEnd + 1);
        const scanEnd = numMin(lastDocLine, visEnd + 224);
        let openLine = -1;
        let openHashes = '';

        for (
          let lineIdx = numMax(0, startLine - 256);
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
              if (colC && lineIdx - openLine <= 256) {
                for (let i = numMax(openLine + 1, emitStart); i < lineIdx && i <= visEnd; i += 1) {
                  if (doc.lineAt(i).text[colC] === ' ') {
                    stripRanges.push(new VsRange(i, colC, i, colC));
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
              /(?<=^\s*)_\s*=\s*(?:[a-z][a-z\d_]*|_\w+)\s*;(?=\s*(?:$|\/\/))/.exec(lineText);
            if (discardMatch) {
              mutedRanges.push(
                new VsRange(
                  lineIdx,
                  discardMatch.index,
                  lineIdx,
                  discardMatch.index + discardMatch[0].length
                )
              );
            } else {
              scanLineTokens(lineText, colIdx, (tokMatch) => {
                if (tokMatch[2]) {
                  openLine = lineIdx;
                  openHashes = tokMatch[1] || '';
                  return 1;
                }
                const dimTok = isEmittable && tokMatch[4];
                if (dimTok) {
                  const endCol = LINE_TOKEN_RX.lastIndex;
                  mutedRanges.push(new VsRange(lineIdx, endCol - dimTok.length, lineIdx, endCol));
                }
                return undefined;
              });
            }
          }
        }
        prevVisEnd = numMax(prevVisEnd, visEnd);
      }

      [stripRanges, mutedRanges].map((ranges, i) =>
        editor.setDecorations(
          (editorDecos as readonly TextEditorDecorationType[])[i] as TextEditorDecorationType,
          ranges
        )
      );
    });
  });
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
    parseUri(canonicalUri),
    toVsDiagnostics((payload.diagnostics || payload.items) as readonly LspDiagnostic[])
  );
  const unused = payload.unusedRanges;
  if (isArray(unused)) {
    putBounded(unusedDocRanges, canonicalUri, (unused as readonly LspRange[]).map(toVsRange));
    scheduleDecorations();
  }
}

// --------------------- Diagnostics & Sync ---------------------

/**
 * Sends a `textDocument/<subMethod>` notification to `client`.
 *
 * @param client      Running `LspClientSession`.
 * @param subMethod   Method suffix under `textDocument/`.
 * @param uri         Validated canonical `file://` URI.
 * @param extra       Optional outer notification fields.
 * @param docFields   Optional inner `textDocument` fields.
 */
function sendDocNotify(
  client: LspClientSession,
  subMethod: string,
  uri: string,
  extra?: Readonly<Record<string, unknown>>,
  docFields?: Readonly<Record<string, unknown>>
): boolean {
  return client.notify(TEXT_DOC_PREFIX + subMethod, withDocUri(uri, extra, docFields));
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
      sendDocNotify(client, 'didOpen', uri, undefined, {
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
 */
function closeTrackedDoc(document: TextDocument): void {
  const uri = `${document.uri}`;
  pullResultIds.delete(uri);
  unusedDocRanges.delete(uri);
  diagnosticCollection?.delete(document.uri);
  const client = openDocVersions.delete(uri) && getRunningClient();
  if (client) {
    sendDocNotify(client, 'didClose', uri);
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
  mapFn: (rawValue: unknown) => R | null | undefined,
  errMode: QueryErrorMode = 0
): Promise<R | null> {
  const client = isCorexActive() && readCfgTuple()[1] ? await sessionPromise : undefined;
  if (client && client === getRunningClient()) {
    try {
      return mapFn(await client.request(method, params, token)) ?? null;
    } catch (error: unknown) {
      if (
        !isCanceled(token) &&
        errMode > 0 &&
        (!isJsonRpcRequestError(error) || error.code !== LSP_REQUEST_CANCELED)
      ) {
        throw errMode === 1 ? new ErrCtor('Busy', { cause: error }) : error;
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
  extra: object | false | undefined,
  token: CancellationToken | undefined,
  mapFn: (rawValue: unknown) => R | null | undefined,
  errMode: QueryErrorMode = 0
): Promise<R | null> | null {
  const uri = validCxUri(document);
  return uri
    ? requestLsp(TEXT_DOC_PREFIX + subMethod, withDocUri(uri, extra), token, mapFn, errMode)
    : null;
}

/**
 * Queries `textDocument/codeAction` for `QuickFix` actions over `range` and maps them to `CodeAction[]`.
 *
 * @param document   Target VS Code document.
 * @param range      Inspected document span.
 * @param _context   Unused VS Code code-action context when invoked directly as provider callback.
 * @param token      Optional cancellation token.
 */
function fetchQuickFixes(
  document: TextDocument,
  range: Range,
  _context?: unknown,
  token?: CancellationToken
): Promise<CodeAction[] | null> | null {
  return queryDoc(
    document,
    'codeAction',
    { ...toRangeParam(range), context: { only: [QUICK_FIX_KIND] } },
    token,
    buildListMapper((act: LspCodeAction) =>
      assignProps(new CodeAction(act.title), {
        ...act,
        diagnostics: act.diagnostics && toVsDiagnostics(act.diagnostics),
        edit: toVsWorkspaceEdit(act.edit),
        kind: QUICK_FIX_KIND,
      })
    )
  );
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
              applyDocDiagnostics(uri, report);
            }
          }
        })
      );
    }
  }
}

// --------------------- Language Providers ---------------------

/**
 * Expands `'#'` into `'Document'` and strips `'!'` / `'*'` / `'+'` markers.
 *
 * @param kind   Provider base name with optional `'!'` change-event, `'#'` prefix, or `'*'`/`'+'` plural marker.
 */
function cleanProviderKind(kind: string): string {
  return kind.replace(/[!*+]/g, '').replace('#', DOC_WORD);
}

/**
 * Registers a `vscode.languages.register<kind>Provider` (`'!'` attaches `inlayHintsEmitter`, `'#'` = `'Document'`, `'*'` = `'s'`, `'+'` = `'es'`).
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
        ? {
            [`provide${fullKind}${({ '*': 's', '+': 'es' } as Record<string, string>)[kind.at(-1) as string] || ''}`]:
              provider,
          }
        : (provider as Record<string, unknown>)),
    },
    ...extra
  ) as Disposable;
}

/**
 * Registers a document- or position-based `textDocument/*` provider deriving its `camelCase` LSP method name from `kind`.
 *
 * @param kind    VS Code provider base name (`'#'` = `'Document'`, trailing `'*'` = plural `'s'`/`'es'`).
 * @param mapFn   Validator and converter returning `R | null`.
 * @param extra   Optional trailing registration arguments.
 */
function registerDocProvider<R>(
  kind: string,
  mapFn: (rawValue: unknown) => R | null | undefined,
  ...extra: unknown[]
): Disposable {
  const base = cleanProviderKind(kind).replace('Item', '');
  const subMethod = (base[0] as string).toLowerCase() + base.slice(1);
  return registerLangProvider(
    kind,
    (
      document: TextDocument,
      posOrToken: Position | CancellationToken,
      maybeToken?: CancellationToken
    ) =>
      queryDoc(
        document,
        subMethod,
        maybeToken && { position: posOrToken },
        (maybeToken ?? posOrToken) as CancellationToken,
        mapFn
      ),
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
        let edits = await queryDoc(document, 'formatting', { options }, token, mapEditList);
        if (!edits && !getRunningClient()) {
          const [binaryRes, isInternalCore] = resolveToolchain([uriFsPath(document)]);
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
          if (isStr(formattedText)) {
            edits =
              originalText === formattedText
                ? []
                : [new VsTextEdit(new VsRange(0, 0, document.lineCount, 0), formattedText)];
          }
        }
        if (edits?.[0] && (document.eol as number) === 2) {
          edits.push(VsTextEdit.setEndOfLine(1 as EndOfLine));
        }
        return edits;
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
 */
function querySem(
  document: TextDocument,
  subPath: string,
  token: CancellationToken,
  extra?: Readonly<Record<string, unknown>>
): Promise<SemanticTokens | SemanticTokensEdits | null> | null {
  return queryDoc(
    document,
    `semanticTokens/${subPath}`,
    extra,
    token,
    (rawValue) => {
      const rawId = (rawValue as { readonly resultId?: unknown })?.resultId;
      const resId = isStr(rawId) ? rawId : undefined;
      if (hasArrayProp(rawValue, 'edits')) {
        return new SemanticTokensEdits(
          (rawValue.edits as readonly LspSemanticTokensEdit[]).map(
            (ed) =>
              new SemanticTokensEdit(ed.start, ed.deleteCount, ed.data && new Uint32Array(ed.data))
          ),
          resId
        );
      }
      return hasArrayProp(rawValue, 'data')
        ? new SemanticTokens(new Uint32Array(rawValue.data as readonly number[]), resId)
        : null;
    },
    1
  );
}

// --------------------- Server Supervision ---------------------

/**
 * Displays an error toast with a primary command button and `'Output'`.
 *
 * @param message         Error message text.
 * @param primaryButton   Primary action label.
 * @param commandId       VS Code command ID to execute when `primaryButton` is selected.
 * @param commandArg      Optional argument passed to `commandId`.
 */
function showErrorPrompt(
  message: string,
  primaryButton: string,
  commandId: string,
  commandArg?: string
): void {
  runDetached(
    vsWindow
      .showErrorMessage(message, primaryButton, OUTPUT_LABEL)
      .then((choice) =>
        choice === primaryButton ? execVsCmd(commandId, commandArg) : choice && showOutputChannel()
      )
  );
}

/** Clears open-document tracking maps and diagnostics, stopping the previous `activeClient`. */
function clearSessionTracking(): Promise<void> | undefined {
  const prev = activeClient;
  activeClient = undefined;
  [openDocVersions, pullResultIds, unusedDocRanges, diagnosticCollection].map((store) =>
    store?.clear()
  );
  scheduleDecorations();
  return prev?.stop();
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
    runnerTerm?.dispose();
    [lastMissingKey, runnerTerm] = [] as undefined[];
  } else if (mode === 2) {
    if (!isWsTrusted()) {
      return sessionPromise;
    }
    isManuallyStopped = true;
  }
  const prevPromise = sessionPromise;
  let curPromise: Promise<LspClientSession | undefined> | undefined = undefined;
  /** Returns `true` when `curPromise` has been superseded or deactivated. */
  function isStale(): boolean {
    return isDeactivated || sessionPromise !== curPromise;
  }
  curPromise = (async (): Promise<LspClientSession | undefined> => {
    await prevPromise;
    armTimer(1, 0);
    await clearSessionTracking();
    const cfg = readCfgTuple();
    if (isStale()) {
      return undefined;
    }
    syncFormatProviders();
    if (!isCorexActive() || !cfg[1] || isManuallyStopped) {
      applyInactiveStatus(cfg);
      return undefined;
    }

    const [binaryRes, isInternalCore, cwd, workspaceFolders] = resolveToolchain(
      vsWorkspace.textDocuments.filter(validCxUri).map(uriFsPath)
    );
    if (!binaryRes.isFound) {
      if (binaryRes.reason === NOT_FOUND_REASON) {
        setStatus(ICON_WARN, BINARY_NOT_FOUND_MSG);
        logWarn(BINARY_NOT_FOUND_MSG);
      } else {
        const candidate = binaryRes.configuredCandidate || cfg[4];
        const msg = `Missing ${candidate}`;
        reportErrorStatus(msg);
        if (lastMissingKey !== candidate) {
          lastMissingKey = candidate;
          showErrorPrompt(msg, SETTINGS_LABEL, CMD_OPEN_SETTINGS, `${COREX_ID}.${CFG_KEYS[4]}`);
        }
      }
      return undefined;
    }

    const binPath = binaryRes.binaryPath;
    setStatus(ICON_SPIN, `${START_WORD}…`);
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
          while ((crashTimestamps[0] as number) < now - 60_000) {
            crashTimestamps.shift();
          }
          logError(`${exitCode}/${signal}`);
          if (crashTimestamps.push(now) > 4) {
            const msg = 'LSP crash';
            reportErrorStatus(msg);
            showErrorPrompt(msg, RESTART_LABEL, COREX_CMDS[1] as string);
            return;
          }
          const delay = 125 * 2 ** crashTimestamps.length;
          setStatus(ICON_SPIN, `Retry (${delay}ms)…`);
          armTimer(1, delay, () => runDetached(reconcileSession()));
        },
        onProtocolError: logWarn,
        onPublishDiagnostics: (params: LspPublishDiagnosticsParams) => {
          if (activeClient === client) {
            const canonicalUri = `${parseUri(params.uri)}`;
            pullResultIds.delete(canonicalUri);
            const knownVer = openDocVersions.get(canonicalUri) as number;
            if ((params.version ?? knownVer) >= knownVer) {
              applyDocDiagnostics(canonicalUri, params);
            }
          }
        },
        onStderr: logInfo,
        onTrace: logTrace,
        traceMode: cfg[6],
        workspaceFolders,
      });

      if (isStale()) {
        await client.stop();
        return undefined;
      }

      activeClient = client;
      const { capabilities, serverInfo } = client.initializeResult;
      if (!lspProviderSubs[0]) {
        const srvLegend = capabilities.semanticTokensProvider?.legend;
        const legend = new SemanticTokensLegend(
          (srvLegend ? srvLegend.tokenTypes : []) as string[],
          srvLegend?.tokenModifiers as string[] | undefined
        );
        const fullSemMethod = `provide${DOC_WORD}${SEM_TOKENS}`;
        lspProviderSubs.push(
          registerLangProvider(
            `!#${SEM_TOKENS}`,
            {
              [fullSemMethod]: (document: TextDocument, token: CancellationToken) =>
                querySem(document, 'full', token),
              [`${fullSemMethod}Edits`]: (
                document: TextDocument,
                previousResultId: string,
                token: CancellationToken
              ) => querySem(document, 'full/delta', token, { previousResultId }),
            },
            legend
          ),
          registerLangProvider(
            `#Range${SEM_TOKENS}`,
            (document: TextDocument, range: Range, token: CancellationToken) =>
              querySem(document, 'range', token, toRangeParam(range)),
            legend
          ),
          registerDocProvider('Hover', (rawValue) => {
            const content = toVsDoc((rawValue as { readonly contents?: unknown })?.contents);
            return content
              ? new Hover(content, tryVsRange((rawValue as { readonly range?: unknown }).range))
              : null;
          }),
          ...splitCsv(',Type').map((prefix) =>
            registerDocProvider(`${prefix}Definition`, (rawValue) =>
              mapLocationList(
                isValidUri((rawValue as { readonly uri?: unknown })?.uri) ? [rawValue] : rawValue
              )
            )
          ),
          registerDocProvider(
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
            ) => queryDoc(document, 'references', { context, position }, token, mapLocationList)
          ),
          registerDocProvider('#Symbol*', buildListMapper(toVsDocSymbol)),
          registerDocProvider(
            'CodeLens+',
            buildListMapper(
              (lens: { readonly command?: Command; readonly range?: LspRange }) =>
                new CodeLens(toVsRange(lens.range), lens.command)
            )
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
                    sym.containerName || '',
                    toVsLocation(sym.location)
                  ),
                  { tags: pickTags<SymbolTag>(sym.tags) }
                )
              )
            )
          ),
          registerDocProvider(
            'CompletionItem*',
            (rawValue) =>
              hasArrayProp(rawValue, 'items')
                ? new CompletionList(
                    (rawValue.items as readonly LspCompletionItem[]).map((item, i) => {
                      const te = item.textEdit;
                      return assignProps(
                        new CompletionItem(
                          item.label,
                          item.kind ? (shiftEnum(item.kind, 24) as CompletionItemKind) : undefined
                        ),
                        {
                          additionalTextEdits: mapEditList(item.additionalTextEdits),
                          detail: item.detail,
                          documentation: toVsDoc(item.documentation),
                          insertText: te?.newText ?? item.insertText,
                          range: te && toVsRange(te.range),
                          sortText: `${1e5 + i}`,
                          tags: pickTags<CompletionItemTag>(item.tags),
                        }
                      );
                    }),
                    rawValue.isIncomplete as boolean | undefined
                  )
                : null,
            ...'.@:/^'
          ),
          registerDocProvider(
            'SignatureHelp',
            (rawValue) =>
              hasArrayProp(rawValue, 'signatures')
                ? assignProps(new SignatureHelp(), {
                    activeParameter: toNonNegInt(rawValue.activeParameter),
                    activeSignature: toNonNegInt(rawValue.activeSignature),
                    signatures: (rawValue.signatures as readonly LspSignatureInformation[]).map(
                      (sig) =>
                        assignProps(new SignatureInformation(sig.label), {
                          ...sig,
                          documentation: toVsDoc(sig.documentation),
                          parameters:
                            sig.parameters?.map(
                              (param) =>
                                new ParameterInformation(
                                  param.label as string | [number, number],
                                  toVsDoc(param.documentation)
                                )
                            ) || [],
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
                        textEdits: mapEditList(rawHint.textEdits),
                        tooltip: toVsDoc(rawHint.tooltip),
                      });
                    })
                  )
                : []
          ),
          registerLangProvider('CodeActions', fetchQuickFixes, {
            providedCodeActionKinds: [QUICK_FIX_KIND],
          }),
          registerLangProvider('Rename', {
            prepareRename: (document: TextDocument, position: Position, token: CancellationToken) =>
              queryDoc(
                document,
                'prepareRename',
                { position },
                token,
                (rawValue) => {
                  const range =
                    isRecord(rawValue) && isStr(rawValue.placeholder) && tryVsRange(rawValue.range);
                  if (!range) {
                    throw new ErrCtor('No rename');
                  }
                  return { ...(rawValue as { placeholder: string }), range };
                },
                2
              ),
            provideRenameEdits: (
              document: TextDocument,
              position: Position,
              newName: string,
              token: CancellationToken
            ) => queryDoc(document, 'rename', { newName, position }, token, toVsWorkspaceEdit, 2),
          })
        );
      }
      vsWorkspace.textDocuments.map(syncOpenedDoc);
      inlayHintsEmitter?.fire();

      const serverVer = `v${serverInfo?.version || '0.1.0'}`;
      setStatus(ICON_CHECK, serverVer);
      logInfo(serverVer);
      return client;
    } catch (error: unknown) {
      if (!isStale()) {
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
 * Encodes `pos` into a monotonic integer coordinate (`character < 10^8`).
 *
 * @param pos   Zero-based `Position`.
 */
function posKey(pos: Position): number {
  return pos.line * 1e8 + charCol(pos);
}

/** Applies all non-overlapping `isPreferred` (`MachineApplicable`) quick-fix edits in the active `.cx` editor. */
async function fixAllSafeIssues(): Promise<boolean> {
  const doc = activeEd()?.document;
  const merged = new VsWsEdit();
  for (const item of (doc && (await fetchQuickFixes(doc, new VsRange(0, 0, doc.lineCount, 0)))) ||
    []) {
    for (const [uri, nextEdits] of (item.isPreferred && item.edit?.entries()) || []) {
      const prevEdits = merged.get(uri);
      if (
        nextEdits[0] &&
        !nextEdits.some(({ range: rangeA }) =>
          prevEdits.some(
            ({ range: rangeB }) =>
              (posKey(rangeA.start) < posKey(rangeB.end) &&
                posKey(rangeB.start) < posKey(rangeA.end)) ||
              posKey(rangeA.start) === posKey(rangeB.start)
          )
        )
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

/** Returns `true` when Workspace Trust is granted, otherwise shows a warning toast. */
function ensureTrustedToRun(): boolean {
  if (!isWsTrusted()) {
    runDetached(vsWindow.showWarningMessage(`Grant ${WS_WORD} Trust to run ${COREX_TITLE}.`));
    return false;
  }
  return true;
}

/** Starts or restarts `corex lsp` on user command, warning if the workspace is untrusted. */
async function restartFromCommand(): Promise<LspClientSession | undefined> {
  if (ensureTrustedToRun()) {
    if (!readCfgTuple()[1]) {
      await updateCorexBool(1, true);
    }
    return reconcileSession(1);
  }
  return undefined;
}

/**
 * Dispatches `corex test` or `corex bench` (`--filter <name> <file>`) inside a reused integrated `Terminal`.
 *
 * @param subCmd      CLI subcommand (`'test'` or `'bench'`).
 * @param rawUri      Optional document URI string or `Uri` forwarded from CodeLens.
 * @param rawFilter   Optional test or benchmark title string forwarded from CodeLens.
 */
function runTargetItem(subCmd: string, rawUri?: unknown, rawFilter?: unknown): void {
  if (!ensureTrustedToRun() || !readCfgTuple()[0]) {
    return;
  }
  const ed = activeEd();
  const uri = isStr(rawUri)
    ? isValidUri(rawUri) && parseUri(rawUri)
    : ((rawUri || (isCxEd(ed) && ed.document.uri)) as Uri | false | undefined);
  const targetFile = uri && validFileUri(uri) ? uri.fsPath : '';
  const [binaryRes, isInternalCore, cwd] = resolveToolchain([targetFile]);
  if (!cwd || !binaryRes.isFound) {
    if (cwd) {
      logWarn(BINARY_NOT_FOUND_MSG);
    }
    return;
  }
  if (!runnerTerm || runnerTerm.exitStatus) {
    runnerTerm?.dispose();
    runnerTerm = vsWindow.createTerminal({ cwd, name: COREX_TITLE });
  }
  const { shell } = env;
  const isPwsh = /pwsh|powershell/i.test(shell);
  const isCmd = /cmd(?:\.exe)?$/i.test(shell);
  /** Quotes `arg` safely for `cmd.exe`, PowerShell, or POSIX integrated shells. */
  function quoteShellArg(arg: string): string {
    return isCmd
      ? `"${arg.replace(/"/g, '""')}"`
      : `'${arg.replace(/'/g, isPwsh ? "''" : "'\x5c''")}'`;
  }
  runnerTerm.show(true);
  runnerTerm.sendText(
    [
      isPwsh && '&',
      quoteShellArg(binaryRes.binaryPath),
      subCmd,
      isInternalCore && INTERNAL_CORE_FLAG,
      isStr(rawFilter) && `--filter ${quoteShellArg(rawFilter.replace(/^"|"$|\\(?=")/g, ''))}`,
      targetFile && quoteShellArg(targetFile),
    ]
      .filter(Boolean)
      .join(' ')
      .replace(/[\r\n]+/g, ' ')
  );
}

/**
 * Subscribes to `onDid<name>` (`'@'` = `vsWindow`, `'~'` = `'Change'`, `'#'` = `'TextDocument'`, `'$'` = `'TextEditor'`).
 *
 * @param name       Event suffix under `onDid`.
 * @param listener   Event callback.
 * @param target     VS Code event source (`vsWindow` when `name` starts with `'@'`, else `vsWorkspace`).
 */
function subscribeDidEvent<T>(
  name: string,
  listener: (event: T) => unknown,
  target: unknown = name[0] === '@' ? vsWindow : vsWorkspace
): Disposable {
  return (target as Record<string, (cb: (event: T) => unknown) => Disposable>)[
    `onDid${name.replace(/[@~#$]/g, (ch) => ({ '#': `Text${DOC_WORD}`, $: 'TextEditor', '@': '', '~': 'Change' })[ch] as string)}`
  ]?.(listener) as Disposable;
}

// --------------------- Comment Surround -----------------------

/** Arms or disposes the layout-independent `'type'` surround hook for `*`, `_`, and `~` in `.cx` comments. */
function syncCommentSurround(): void {
  const editor = activeEd();
  const sels = isCxEd(editor) && editor.selections;
  if (
    !sels ||
    !sels[0] ||
    !sels.every((sel) => {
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
        if (!ch || !curEd || !/^[*_~]$/.test(ch)) {
          return execVsCmd('default:type', args);
        }
        const curSels = curEd.selections;
        if (
          await curEd.edit((builder) => {
            for (const sel of curSels) {
              builder.replace(sel, ch + curEd.document.getText(sel) + ch);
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
    (context as { readonly extension?: { readonly packageJSON?: { readonly version?: string } } })
      .extension?.packageJSON?.version || '1.0.0';
  diagnosticCollection = vsLangs.createDiagnosticCollection(COREX_ID);
  inlayHintsEmitter = new EventEmitter<void>();
  const watcher = vsWorkspace.createFileSystemWatcher(`**/{*.cx,${COREX_TOML},${COREX_ID}.lock}`);

  const cmdHandlers: ((...args: unknown[]) => unknown)[] = [
    showOutputChannel as () => void,
    restartFromCommand,
    () => reconcileSession(2),
    () => {
      const cfg = readCfgTuple();
      const [client, isFmtOn, lspDetail] = describeServices(lastStatusState?.[1], cfg);
      const curEd = activeEd();
      const tomlPath = findProjectToml([
        curEd ? uriFsPath(curEd.document) : '',
        ...getFileWsFolders().map(uriFsPath),
      ]);
      return vsWindow
        .showQuickPick(
          (
            [
              'Actions',
              [
                'wand',
                `${FMT_BASE} ${DOC_WORD}`,
                () => execVsCmd(`editor.action.format${DOC_WORD}`),
                (isFmtOn && (client ? 'LSP' : 'CLI')) || DISABLED_TEXT,
              ],
              ['sparkle', 'Fix Safe Issues', fixAllSafeIssues],
              ['eye', `Toggle ${INLAY_LABEL}`, cmdHandlers[4], cfg[3] ? 'On' : 'Off'],
              [
                cfg[2] ? ICON_OFF : ICON_CHECK,
                `${cfg[2] ? DISABLE_WORD : ENABLE_WORD} ${FMT_WORD}`,
                cmdHandlers[5],
              ],
              LANG_SERVER_TEXT,
              ['refresh', `${RESTART_LABEL} ${LANG_SERVER_TEXT}`, restartFromCommand, lspDetail],
              [
                `${client ? 'stop' : 'play'}-circle`,
                `${client ? STOP_WORD : START_WORD} ${LANG_SERVER_TEXT}`,
                client ? cmdHandlers[2] : restartFromCommand,
              ],
              CFG_WORD,
              ...(tomlPath
                ? ([
                    [
                      'go-to-file',
                      'Open Project Config',
                      () => execVsCmd('vscode.open', Uri.file(tomlPath)),
                      vsWorkspace.asRelativePath(tomlPath, false),
                    ],
                  ] as const)
                : []),
              ['gear', SETTINGS_LABEL, () => execVsCmd(CMD_OPEN_SETTINGS, COREX_ID)],
              ['output', OUTPUT_LABEL, showOutputChannel, cfg[6] === OFF_WORD ? '' : cfg[6]],
            ] as const
          ).map((row): StatusMenuEntry =>
            isStr(row)
              ? { kind: -1 as QuickPickItemKind, label: row }
              : { cb: row[2], description: row[3], label: `$(${row[0]}) ${row[1]}` }
          )
        )
        .then((pickedItem) => pickedItem?.cb?.());
    },
    () => updateCorexBool(3),
    () => updateCorexBool(2),
    fixAllSafeIssues,
    ...splitCsv('test,bench').map(
      (subCmd) => (uri?: unknown, name?: unknown) => runTargetItem(subCmd, uri, name)
    ),
  ];

  context.subscriptions.push(
    ...cmdHandlers.map((handler, idx) => regCmd(COREX_CMDS[idx] as string, handler)),
    subscribeDidEvent('@~Active$', () => {
      scheduleDecorations();
      syncCommentSurround();
    }),
    subscribeDidEvent('@~$Selection', syncCommentSurround),
    subscribeDidEvent('@~$VisibleRanges', scheduleDecorations),
    subscribeDidEvent<TextDocument>('Open#', syncOpenedDoc),
    subscribeDidEvent<{
      readonly contentChanges: readonly { readonly range: Range; readonly text: string }[];
      readonly document: TextDocument;
    }>('~#', ({ contentChanges, document: doc }) => {
      if (contentChanges[0]) {
        scheduleDecorations();
        withRunningDoc(doc, (client, uri) => {
          pullResultIds.delete(uri);
          if (!openDocVersions.has(uri)) {
            syncOpenedDoc(doc);
          } else if (
            sendDocNotify(
              client,
              'didChange',
              uri,
              {
                contentChanges: contentChanges.map((ch) => ({
                  ...toRangeParam(ch.range),
                  text: ch.text,
                })),
              },
              { version: doc.version }
            )
          ) {
            openDocVersions.set(uri, doc.version);
          } else {
            closeTrackedDoc(doc);
          }
        });
      }
    }),
    vsWorkspace.onWillRenameFiles((renameEvent) => {
      const files = renameEvent.files.flatMap((entry): LspFileRename[] => {
        const oldUri = validFileUri(entry.oldUri);
        const newUri = validFileUri(entry.newUri);
        return oldUri && newUri ? [{ newUri, oldUri }] : [];
      });
      if (files[0]) {
        renameEvent.waitUntil(
          requestLsp(`${WS_LOWER}/willRenameFiles`, { files }, renameEvent.token, toVsWorkspaceEdit)
        );
      }
    }),
    subscribeDidEvent<TextDocument>('Save#', (document) =>
      withRunningDoc(document, (client, uri) => {
        sendDocNotify(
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
            inlayHintsEmitter?.fire();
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
            /(?:^|\/)(?:\.(?:corex|git)|build|node_modules|zig-out)(?:\/|$)/.test(
              vsWorkspace.asRelativePath(uri, false)
            )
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
          armTimer(2, 75, () => {
            const client = getRunningClient();
            if (client && pendingWatchedEvents.size) {
              client.notify(`${WS_LOWER}/didChangeWatchedFiles`, {
                changes: Array.from(pendingWatchedEvents, ([watchedUri, type]) => ({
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
  activeTimers.splice(0).map(clearTimer);
  await reconcileSession();
  [
    lspProviderSubs,
    formatProviderSubs,
    commentTypeSubs,
    [...(editorDecos || []), runnerTerm, statusBarItem, inlayHintsEmitter, diagnosticCollection],
  ].map(disposeList);
  [lastStatusState, editorDecos, runnerTerm, statusBarItem] = [] as undefined[];
  pendingWatchedEvents.clear();
  disposeLogger();
}
