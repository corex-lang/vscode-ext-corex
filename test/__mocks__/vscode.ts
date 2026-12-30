/**
 * VS Code Host API Mock – Strictly typed headless double for `vscode-ext-corex` suites.
 *
 * Emulates `Uri`, geometry/editor value constructors, `EventEmitter`, `workspace`, `window`,
 * `languages`, and `commands` using plain constructor functions with zero `class` declarations.
 *
 * Exposes deterministic `resetVscodeMock` and inspection helpers so unit and integration
 * tests verify Workspace Trust gating, configuration hot-reload, and provider wiring cleanly.
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------- TYPES ----------------------------------------

// ---------------------- Core Primitives -----------------------

/** Disposable subscription handle compatible with `vscode.Disposable`. */
export interface MockDisposable {
  /** Releases the registered listener or provider. */
  readonly dispose: () => void;
}

/** Minimal cancellation token matching `vscode.CancellationToken`. */
export interface MockCancellationToken {
  /** Whether cancellation has been requested. */
  isCancellationRequested: boolean;
  /** Subscribes `listener` to cancellation events. */
  readonly onCancellationRequested: (listener: () => void) => MockDisposable;
}

/** Controllable cancellation source returned by `createMockCancelToken`. */
export interface MockCancelTokenSource {
  /** Triggers cancellation and notifies all registered listeners. */
  readonly cancel: () => void;
  /** Underlying cancellation token passed to providers or client calls. */
  readonly token: MockCancellationToken;
}

/** Event registration function matching `vscode.Event<T>`. */
export type MockEvent<T> = (listener: (eventValue: T) => unknown) => MockDisposable;

/** Strictly typed `EventEmitter<T>` mock instance. */
export interface MockEventEmitter<T> {
  /** Disposes all subscribed listeners. */
  readonly dispose: () => void;
  /** Public subscriber hook matching `vscode.EventEmitter.event`. */
  readonly event: MockEvent<T>;
  /** Broadcasts `eventValue` synchronously to all active listeners. */
  readonly fire: (...args: [T] extends [undefined] ? [eventValue?: T] : [eventValue: T]) => void;
}

/** Canonical URI mock matching `vscode.Uri`. */
export interface MockUri {
  /** Platform-native filesystem path when `scheme === 'file'`. */
  readonly fsPath: string;
  /** Normalized slash-separated URI path component. */
  readonly path: string;
  /** URI scheme (`'file'`, `'untitled'`, etc.). */
  readonly scheme: string;
  /** Canonical serialized URI string. */
  readonly toString: () => string;
}

/** Zero-based `(line, character)` UTF-16 coordinate matching `vscode.Position`. */
export interface MockPosition {
  /** Zero-based UTF-16 character column. */
  readonly character: number;
  /** Zero-based line index. */
  readonly line: number;
}

/** Half-open `[start, end)` document span matching `vscode.Range`. */
export interface MockRange {
  /** Exclusive end coordinate. */
  readonly end: MockPosition;
  /** Inclusive start coordinate. */
  readonly start: MockPosition;
}

/** Directional cursor selection matching `vscode.Selection`. */
export interface MockSelection extends MockRange {
  /** Moving cursor endpoint. */
  readonly active: MockPosition;
  /** Fixed selection anchor endpoint. */
  readonly anchor: MockPosition;
  /** Whether `start` and `end` coincide. */
  readonly isEmpty: boolean;
  /** Whether `anchor` lies strictly after `active`. */
  readonly isReversed: boolean;
}

/** Transactional edit builder passed to `TextEditor.edit`. */
export interface MockTextEditorEdit {
  /** Queues a replacement edit across `location`. */
  readonly replace: (location: MockRange, value: string) => void;
}

/** Cross-file target span matching `vscode.Location`. */
export interface MockLocation {
  /** Target span within `uri`. */
  readonly range: MockRange;
  /** Target document URI. */
  readonly uri: MockUri;
}

/** Single replacement or EOL edit matching `vscode.TextEdit`. */
export interface MockTextEdit {
  /** Optional line-ending normalization target (`EndOfLine.LF` or `EndOfLine.CRLF`). */
  readonly eol?: number;
  /** Replacement text string. */
  readonly newText: string;
  /** Replaced span inside the target document. */
  readonly range: MockRange;
}

/** Multi-URI workspace edit container matching `vscode.WorkspaceEdit`. */
export interface MockWorkspaceEdit {
  /** Returns all `[uri, edits]` pairs recorded on this edit. */
  readonly entries: () => [MockUri, MockTextEdit[]][];
  /** Returns edits recorded for `uri` (or `[]` when absent). */
  readonly get: (uri: MockUri) => MockTextEdit[];
  /** Returns `true` when edits exist for `uri`. */
  readonly has: (uri: MockUri) => boolean;
  /** Replaces the edit list associated with `uri`. */
  readonly set: (uri: MockUri, edits: readonly MockTextEdit[]) => void;
  /** Number of distinct document URIs modified by this edit. */
  readonly size: number;
}

// -------------- Diagnostics & Rich Intelligence ---------------

/** Secondary diagnostic span matching `vscode.DiagnosticRelatedInformation`. */
export interface MockDiagnosticRelatedInformation {
  /** Target secondary location. */
  readonly location: MockLocation;
  /** Secondary explanatory message. */
  readonly message: string;
}

/** Compiler or SAST diagnostic item matching `vscode.Diagnostic`. */
export interface MockDiagnostic {
  /** Diagnostic error/warning code (`'E0301'`, etc.). */
  code?: number | string | { readonly target: MockUri; readonly value: number | string };
  /** Primary human-readable message. */
  message: string;
  /** Primary document range. */
  range: MockRange;
  /** Optional secondary spans. */
  relatedInformation?: MockDiagnosticRelatedInformation[];
  /** Zero-based `DiagnosticSeverity` (`0 = Error`, `1 = Warning`, `2 = Info`, `3 = Hint`). */
  severity: number;
  /** Diagnostic producer name (`'corex'`). */
  source?: string;
  /** Optional `DiagnosticTag` array (`1 = Unnecessary`, `2 = Deprecated`). */
  tags?: number[];
}

/** Markdown documentation wrapper matching `vscode.MarkdownString`. */
export interface MockMarkdownString {
  /** Whether command links or safe inline styles (`{ enabledCommands: [] }`) are trusted inside this Markdown block. */
  isTrusted?: boolean | { readonly enabledCommands: readonly string[] };
  /** Whether safe inline HTML (`<sub>`, `<span>`, `<br>`) is enabled inside this Markdown block. */
  supportHtml?: boolean;
  /** Whether `$(icon)` Codicon syntax is enabled inside this Markdown block. */
  supportThemeIcons?: boolean;
  /** Raw Markdown source string. */
  value: string;
}

/** Hover card result matching `vscode.Hover`. */
export interface MockHover {
  /** Rendered Markdown or plain string content. */
  readonly contents: string | MockMarkdownString | readonly (string | MockMarkdownString)[];
  /** Optional highlighted token span. */
  readonly range?: MockRange;
}

/** Intra-document occurrence highlight matching `vscode.DocumentHighlight`. */
export interface MockDocumentHighlight {
  /** Zero-based `DocumentHighlightKind` (`0 = Text`, `1 = Read`, `2 = Write`). */
  readonly kind: number;
  /** Highlighted occurrence span. */
  readonly range: MockRange;
}

/** Hierarchical outline symbol node matching `vscode.DocumentSymbol`. */
export interface MockDocumentSymbol {
  /** Child outline symbols. */
  children: MockDocumentSymbol[];
  /** Signature or type detail text. */
  detail: string;
  /** Zero-based `SymbolKind`. */
  kind: number;
  /** Symbol identifier name. */
  name: string;
  /** Full declaration span. */
  range: MockRange;
  /** Identifier selection span inside `range`. */
  selectionRange: MockRange;
  /** Optional `SymbolTag` array. */
  tags?: number[];
}

/** Flat workspace symbol record matching `vscode.SymbolInformation`. */
export interface MockSymbolInformation {
  /** Enclosing module or type name. */
  containerName: string;
  /** Zero-based `SymbolKind`. */
  kind: number;
  /** Target declaration location. */
  location: MockLocation;
  /** Symbol identifier name. */
  name: string;
  /** Optional `SymbolTag` array. */
  tags?: number[];
}

/** Snippet insertion wrapper matching `vscode.SnippetString`. */
export interface MockSnippetString {
  /** Raw snippet template string (`$1`, `${1:param}`, `$0`, etc.). */
  value: string;
}

/** Completion candidate matching `vscode.CompletionItem`. */
export interface MockCompletionItem {
  /** Optional out-of-band edits applied alongside insertion (e.g., header `use` auto-imports). */
  additionalTextEdits?: MockTextEdit[];
  /** Concise type or signature detail. */
  detail?: string;
  /** Optional plain or Markdown documentation. */
  documentation?: string | MockMarkdownString;
  /** Optional filter string matched against the document prefix inside `range`. */
  filterText?: string;
  /** Replacement text or snippet inserted on acceptance. */
  insertText?: string | MockSnippetString;
  /** Zero-based `CompletionItemKind`. */
  kind?: number;
  /** Display label. */
  label: string;
  /** Optional explicit replacement range. */
  range?: MockRange;
  /** Lexicographic sort key preserving server ranking. */
  sortText?: string;
  /** Optional `CompletionItemTag` array. */
  tags?: number[];
}

/** Completion candidate list matching `vscode.CompletionList`. */
export interface MockCompletionList {
  /** Whether typing further characters should re-query the server. */
  isIncomplete: boolean;
  /** Ordered completion items. */
  items: MockCompletionItem[];
}

/** Signature parameter metadata matching `vscode.ParameterInformation`. */
export interface MockParameterInformation {
  /** Optional parameter documentation. */
  documentation?: string | MockMarkdownString;
  /** Parameter label text or `[start, end)` slice offsets. */
  label: string | [number, number];
}

/** Callable signature metadata matching `vscode.SignatureInformation`. */
export interface MockSignatureInformation {
  /** Candidate-specific active parameter index. */
  activeParameter?: number;
  /** Optional signature documentation. */
  documentation?: string | MockMarkdownString;
  /** Full signature label string. */
  label: string;
  /** Ordered parameter descriptors. */
  parameters: MockParameterInformation[];
}

/** Call-site signature help payload matching `vscode.SignatureHelp`. */
export interface MockSignatureHelp {
  /** Zero-based active parameter index. */
  activeParameter: number;
  /** Zero-based active overload index. */
  activeSignature: number;
  /** Candidate signatures. */
  signatures: MockSignatureInformation[];
}

/** Editor inlay hint matching `vscode.InlayHint`. */
export interface MockInlayHint {
  /** Optional `InlayHintKind` (`1 = Type`, `2 = Parameter`). */
  kind?: number;
  /** Rendered hint label text. */
  label: string;
  /** Whether spacing is rendered before `label`. */
  paddingLeft?: boolean;
  /** Whether spacing is rendered after `label`. */
  paddingRight?: boolean;
  /** Anchor position in the document. */
  position: MockPosition;
  /** Optional click-to-insert edits. */
  textEdits?: MockTextEdit[];
  /** Optional hover tooltip. */
  tooltip?: string | MockMarkdownString;
}

/** Quick-fix or refactor action matching `vscode.CodeAction`. */
/** Mock hierarchical `vscode.CodeActionKind` value wrapper. */
export interface MockCodeActionKind {
  /** Returns a sub-kind appending `.parts` to `value`. */
  readonly append: (parts: string) => MockCodeActionKind;
  /** Dot-delimited code-action kind identifier (`'quickfix'`, `'source.fixAll.corex'`, etc.). */
  readonly value: string;
}

export interface MockCodeAction {
  /** Diagnostics addressed by this action. */
  diagnostics?: MockDiagnostic[];
  /** Workspace edit applied when invoked. */
  edit?: MockWorkspaceEdit;
  /** Whether this quick-fix is marked preferred. */
  isPreferred?: boolean;
  /** Action kind object or string (`'quickfix'`, etc.). */
  kind?: MockCodeActionKind | string;
  /** Human-readable action title. */
  title: string;
}

/** Command invocation descriptor attached to a `CodeLens` matching `vscode.Command`. */
export interface MockCommand {
  /** Optional positional arguments forwarded to `command`. */
  readonly arguments?: readonly unknown[];
  /** Registered VS Code command identifier. */
  readonly command: string;
  /** Human-readable label rendered inline in the editor. */
  readonly title: string;
  /** Optional hover tooltip for the command link. */
  readonly tooltip?: string;
}

/** Inline actionable annotation above a declaration matching `vscode.CodeLens`. */
export interface MockCodeLens {
  /** Command executed when the user clicks the CodeLens. */
  command?: MockCommand;
  /** Whether `command` is populated and ready to render. */
  readonly isResolved: boolean;
  /** Document span anchoring the CodeLens line. */
  range: MockRange;
}

/** Semantic token legend matching `vscode.SemanticTokensLegend`. */
export interface MockSemanticTokensLegend {
  /** Ordered modifier names. */
  readonly tokenModifiers: readonly string[];
  /** Ordered token type names. */
  readonly tokenTypes: readonly string[];
}

/** Full semantic token buffer matching `vscode.SemanticTokens`. */
export interface MockSemanticTokens {
  /** Flat 5-integer-per-token encoded array. */
  readonly data: Uint32Array;
  /** Optional snapshot identifier for delta requests. */
  readonly resultId?: string;
}

/** Single semantic token array splice matching `vscode.SemanticTokensEdit`. */
export interface MockSemanticTokensEdit {
  /** Optional replacement integer slice. */
  readonly data?: Uint32Array;
  /** Number of integers deleted at `start`. */
  readonly deleteCount: number;
  /** Start offset in previous token data. */
  readonly start: number;
}

/** Incremental semantic token delta matching `vscode.SemanticTokensEdits`. */
export interface MockSemanticTokensEdits {
  /** Ordered array edits. */
  readonly edits: readonly MockSemanticTokensEdit[];
  /** Optional updated snapshot identifier. */
  readonly resultId?: string;
}

/** Theme color reference matching `vscode.ThemeColor`. */
export interface MockThemeColor {
  /** Canonical VS Code theme color identifier. */
  readonly id: string;
}

/** Normalized RGBA color value matching `vscode.Color`. */
export interface MockColor {
  /** Opacity channel in `[0.0, 1.0]`. */
  readonly alpha: number;
  /** Blue channel in `[0.0, 1.0]`. */
  readonly blue: number;
  /** Green channel in `[0.0, 1.0]`. */
  readonly green: number;
  /** Red channel in `[0.0, 1.0]`. */
  readonly red: number;
}

/** Color swatch range and RGBA value matching `vscode.ColorInformation`. */
export interface MockColorInformation {
  /** Swatch RGBA color value. */
  color: MockColor;
  /** Swatch document span. */
  range: MockRange;
}

/** Color picker replacement item matching `vscode.ColorPresentation`. */
export interface MockColorPresentation {
  /** Optional companion edits applied alongside `textEdit`. */
  additionalTextEdits?: MockTextEdit[];
  /** Display label shown in the color picker header. */
  label: string;
  /** Optional primary replacement edit over the swatch span. */
  textEdit?: MockTextEdit;
}

// --------------------- Host Surface Types ---------------------

/** Mock VS Code output channel and `LogOutputChannel` recording appended lines for test assertions. */
export interface MockOutputChannel {
  /** Appends raw text without a trailing newline. */
  readonly append: (value: string) => void;
  /** Appends `value` as a complete log line. */
  readonly appendLine: (value: string) => void;
  /** Clears recorded output lines. */
  readonly clear: () => void;
  /** Emits a `LogOutputChannel` debug entry. */
  readonly debug: (message: string, ...args: unknown[]) => void;
  /** Marks the channel disposed. */
  readonly dispose: () => void;
  /** Emits a `LogOutputChannel` error entry. */
  readonly error: (error: string | Error, ...args: unknown[]) => void;
  /** Hides the channel in the UI mock. */
  readonly hide: () => void;
  /** Emits a `LogOutputChannel` info entry. */
  readonly info: (message: string, ...args: unknown[]) => void;
  /** Whether `dispose()` has been called. */
  isDisposed: boolean;
  /** Last `preserveFocus` boolean passed to `show()`. */
  isLastPreserveFocus?: boolean;
  /** Whether the channel was created with `{ log: true }` (`LogOutputChannel`). */
  readonly isLog: boolean;
  /** Whether the channel is currently visible. */
  isShown: boolean;
  /** Optional syntax highlighting language ID (`'log'` for `LogOutputChannel`). */
  readonly languageId?: string;
  /** Recorded lines written via `appendLine`, `append`, or `LogOutputChannel` level methods. */
  readonly lines: string[];
  /** Output channel display title (`'CoreX'`). */
  readonly name: string;
  /** Reveals the output channel. */
  readonly show: (isPreservingFocus?: boolean) => void;
  /** Emits a `LogOutputChannel` trace entry. */
  readonly trace: (message: string, ...args: unknown[]) => void;
  /** Emits a `LogOutputChannel` warning entry. */
  readonly warn: (message: string, ...args: unknown[]) => void;
}

/** Mock VS Code status-bar item recording Codicon text, color, and visibility. */
export interface MockStatusBarItem {
  /** `StatusBarAlignment` (`1 = Left`, `2 = Right`). */
  readonly alignment: number;
  /** Optional warning/error background theme color. */
  backgroundColor?: MockThemeColor;
  /** Command ID invoked on click. */
  command?: string;
  /** Disposes the status-bar item. */
  readonly dispose: () => void;
  /** Hides the status-bar item. */
  readonly hide: () => void;
  /** Whether `dispose()` has been called. */
  isDisposed: boolean;
  /** Whether `show()` is currently active. */
  isVisible: boolean;
  /** Accessible status-bar item name. */
  name?: string;
  /** Layout priority number. */
  readonly priority?: number;
  /** Shows the status-bar item. */
  readonly show: () => void;
  /** Status-bar label text (e.g., `'$(check) CoreX'`). */
  text: string;
  /** Hover tooltip string or trusted `MarkdownString`. */
  tooltip?: string | MockMarkdownString;
}

/** Mock VS Code diagnostic collection keyed by canonical URI string. */
export interface MockDiagnosticCollection {
  /** Clears diagnostics across all URIs. */
  readonly clear: () => void;
  /** Deletes diagnostics for `uri`. */
  readonly delete: (uri: MockUri) => void;
  /** Marks the collection disposed and clears entries. */
  readonly dispose: () => void;
  /** Reads diagnostics currently stored for `uri`. */
  readonly get: (uri: MockUri) => readonly MockDiagnostic[] | undefined;
  /** Returns `true` when diagnostics are stored for `uri`. */
  readonly has: (uri: MockUri) => boolean;
  /** Whether `dispose()` has been called. */
  isDisposed: boolean;
  /** Collection identifier (`'corex'`). */
  readonly name: string;
  /** Sets or clears diagnostics for `uri`. */
  readonly set: (uri: MockUri, diagnostics: readonly MockDiagnostic[] | undefined) => void;
}

/** Single line record returned by `MockTextDocument.lineAt(line)`. */
export interface MockTextLine {
  /** Zero-based line index. */
  readonly lineNumber: number;
  /** Line text without trailing `\r` or `\n`. */
  readonly text: string;
}

/** Mock `vscode.TextDocument` supporting `LF`/`CRLF` buffers and version increments. */
export interface MockTextDocument {
  /** Document line-ending mode (`EndOfLine.LF = 1`, `EndOfLine.CRLF = 2`). */
  eol: number;
  /** Returns current full buffer text, or the text spanned by `range` when provided. */
  readonly getText: (range?: MockRange) => string;
  /** Language identifier (`'corex'`, `'plaintext'`, etc.). */
  readonly languageId: string;
  /** Returns the line descriptor at zero-based `line`. */
  readonly lineAt: (line: number) => MockTextLine;
  /** Number of lines in the current buffer. */
  lineCount: number;
  /** Document URI. */
  readonly uri: MockUri;
  /** Monotonic document version number. */
  version: number;
}

/** Subset of `vscode.DecorationRenderOptions` used by CoreX editor decorations. */
export interface MockDecorationRenderOptions {
  /** Optional CSS or `ThemeColor` border color. */
  readonly borderColor?: string | MockThemeColor;
  /** Optional CSS border style (`'solid'`, etc.). */
  readonly borderStyle?: string;
  /** Optional CSS border width (`'0 0 0 1px'`, etc.). */
  readonly borderWidth?: string;
  /** Optional CSS opacity string (`'0.58'`, etc.). */
  readonly opacity?: string;
}

/** Mock `vscode.TextEditorDecorationType` handle recording options and disposal state. */
export interface MockTextEditorDecorationType {
  /** Marks this decoration type disposed. */
  readonly dispose: () => void;
  /** Whether `dispose()` has been called. */
  isDisposed: boolean;
  /** Unique decoration type key (`'deco-1'`, `'deco-2'`, etc.). */
  readonly key: string;
  /** Render options supplied to `window.createTextEditorDecorationType`. */
  readonly options: MockDecorationRenderOptions;
}

/** Mock `vscode.TextEditor` recording applied decoration ranges, selections, and visible viewport ranges. */
export interface MockTextEditor {
  /** Applied decoration ranges keyed by `MockTextEditorDecorationType.key`. */
  readonly decorations: Map<string, readonly MockRange[]>;
  /** Underlying open text document. */
  readonly document: MockTextDocument;
  /** Applies an atomic batch of replacements to `document`. */
  readonly edit: (callback: (editBuilder: MockTextEditorEdit) => void) => Promise<boolean>;
  /** Reads the most recent `MockRange[]` applied for `decorationType`. */
  readonly getDecorations: (decorationType: MockTextEditorDecorationType) => readonly MockRange[];
  /** Primary selection (`selections[0]`). */
  selection: MockSelection;
  /** Active editor selections (fires `onDidChangeTextEditorSelection` on assignment). */
  selections: readonly MockSelection[];
  /** Applies `ranges` for `decorationType` on this editor. */
  readonly setDecorations: (
    decorationType: MockTextEditorDecorationType,
    ranges: readonly MockRange[]
  ) => void;
  /** Currently visible viewport line spans in this editor. */
  visibleRanges: readonly MockRange[];
}

/** Event payload emitted on `window.onDidChangeTextEditorSelection`. */
export interface MockTextEditorSelectionChangeEvent {
  /** Updated selections on `textEditor`. */
  readonly selections: readonly MockSelection[];
  /** Editor whose selection changed. */
  readonly textEditor: MockTextEditor;
}

/** Event payload emitted on `window.onDidChangeTextEditorVisibleRanges`. */
export interface MockTextEditorVisibleRangesChangeEvent {
  /** Editor whose viewport ranges changed. */
  readonly textEditor: MockTextEditor;
  /** Updated visible ranges on `textEditor`. */
  readonly visibleRanges: readonly MockRange[];
}

/** Input options for `openMockDocument`. */
export interface OpenMockDocumentOptions {
  /** Explicit `EndOfLine` override (`1 = LF`, `2 = CRLF`; inferred from `text` when omitted). */
  readonly eol?: number;
  /** Filesystem path converted via `Uri.file(fsPath)` when `uri` is omitted. */
  readonly fsPath?: string;
  /** Language ID (`'corex'` by default). */
  readonly languageId?: string;
  /** Initial document contents. */
  readonly text: string;
  /** Explicit URI string parsed via `Uri.parse(uri)` (e.g., `'untitled:Untitled-1'`). */
  readonly uri?: string;
  /** Initial version number (`1` by default). */
  readonly version?: number;
}

/** Single content-change entry inside `MockTextDocumentChangeEvent`. */
export interface MockTextDocumentContentChange {
  /** Replaced span in the document prior to the edit. */
  readonly range: MockRange;
  /** Replacement text. */
  readonly text: string;
}

/** Event payload emitted on `workspace.onDidChangeTextDocument`. */
export interface MockTextDocumentChangeEvent {
  /** Ordered content-change entries. */
  readonly contentChanges: readonly MockTextDocumentContentChange[];
  /** Modified document handle. */
  readonly document: MockTextDocument;
}

/** Event payload emitted on `workspace.onDidChangeConfiguration`. */
export interface MockConfigurationChangeEvent {
  /** Returns `true` when `section` matches or prefixes a modified key. */
  readonly affectsConfiguration: (section: string) => boolean;
}

/** Single file or directory rename pair inside `MockFileWillRenameEvent`. */
export interface MockFileWillRenameEntry {
  /** Destination URI after the rename or move. */
  readonly newUri: MockUri;
  /** Source URI prior to the rename or move. */
  readonly oldUri: MockUri;
}

/** Event payload emitted on `workspace.onWillRenameFiles`. */
export interface MockFileWillRenameEvent {
  /** Files or directories queued for rename. */
  readonly files: readonly MockFileWillRenameEntry[];
  /** Cancellation token scoped to the rename pre-hook. */
  readonly token: MockCancellationToken;
  /** Registers a synchronous `WorkspaceEdit` promise delaying the rename until resolved. */
  readonly waitUntil: (thenable: PromiseLike<unknown>) => void;
}

/** Workspace folder entry inside `workspace.workspaceFolders`. */
export interface MockWorkspaceFolder {
  /** Zero-based workspace folder index. */
  readonly index: number;
  /** Basename display label. */
  readonly name: string;
  /** Folder `file:` URI. */
  readonly uri: MockUri;
}

/** Controllable `FileSystemWatcher` mock with synthetic event triggers. */
export interface MockFileSystemWatcher {
  /** Disposes watcher listeners. */
  readonly dispose: () => void;
  /** Simulates a file-modified event. */
  readonly fireChange: (uri: MockUri) => void;
  /** Simulates a file-created event. */
  readonly fireCreate: (uri: MockUri) => void;
  /** Simulates a file-deleted event. */
  readonly fireDelete: (uri: MockUri) => void;
  /** Whether `dispose()` has been called. */
  isDisposed: boolean;
  /** Subscribes to file modification events. */
  readonly onDidChange: MockEvent<MockUri>;
  /** Subscribes to file creation events. */
  readonly onDidCreate: MockEvent<MockUri>;
  /** Subscribes to file deletion events. */
  readonly onDidDelete: MockEvent<MockUri>;
  /** Glob pattern passed to `createFileSystemWatcher`. */
  readonly pattern: string;
}

/** Options accepted by `window.createTerminal(options)`. */
export interface MockTerminalOptions {
  /** Optional working directory path or `Uri`. */
  readonly cwd?: string | MockUri;
  /** Optional terminal display name (`'CoreX'`). */
  readonly name?: string;
  /** Optional custom shell arguments. */
  readonly shellArgs?: readonly string[] | string;
  /** Optional custom shell executable path. */
  readonly shellPath?: string;
}

/** Mock VS Code integrated `Terminal` recording `sendText`, `show`, and lifecycle state. */
export interface MockTerminal {
  /** Creation options supplied to `window.createTerminal`. */
  readonly creationOptions: MockTerminalOptions;
  /** Working directory string or `Uri` configured at creation. */
  readonly cwd?: string | MockUri;
  /** Marks the terminal closed (`exitStatus = { code: 0 }`) and disposed. */
  readonly dispose: () => void;
  /** Undefined while active; populated once closed or disposed. */
  exitStatus: { readonly code: number | undefined } | undefined;
  /** Hides the terminal panel in the UI mock. */
  readonly hide: () => void;
  /** Whether `dispose()` has been called. */
  isDisposed: boolean;
  /** Last `preserveFocus` argument passed to `show()`. */
  isLastPreserveFocus?: boolean;
  /** Whether `show()` is currently active. */
  isShown: boolean;
  /** Display name of the terminal. */
  readonly name: string;
  /** Appends `text` to `sentTexts` (recording `shouldExecute` in `sentRequests`). */
  readonly sendText: (text: string, isExecuting?: boolean) => void;
  /** Ordered command strings dispatched via `sendText`. */
  readonly sentTexts: string[];
  /** Reveals the terminal panel. */
  readonly show: (isPreservingFocus?: boolean) => void;
}

/** Snapshot of active language providers registered via `vscode.languages`. */
export interface MockProviderRegistry {
  /** Active `CodeActionsProvider` instances. */
  readonly codeActions: unknown[];
  /** Active `CodeLensProvider` instances. */
  readonly codeLens: unknown[];
  /** Active `DocumentColorProvider` instances. */
  readonly color: unknown[];
  /** Active `CompletionItemProvider` instances. */
  readonly completion: unknown[];
  /** Trigger characters registered with the active `CompletionItemProvider`. */
  readonly completionTriggerCharacters: string[];
  /** Active `DefinitionProvider` instances. */
  readonly definition: unknown[];
  /** Active `DocumentFormattingEditProvider` instances. */
  readonly documentFormatting: unknown[];
  /** Active `DocumentHighlightProvider` instances. */
  readonly documentHighlight: unknown[];
  /** Active `DocumentRangeFormattingEditProvider` instances. */
  readonly documentRangeFormatting: unknown[];
  /** Active `DocumentRangeSemanticTokensProvider` instances. */
  readonly documentRangeSemanticTokens: unknown[];
  /** Active `DocumentSemanticTokensProvider` instances. */
  readonly documentSemanticTokens: unknown[];
  /** Active `DocumentSymbolProvider` instances. */
  readonly documentSymbol: unknown[];
  /** Active `HoverProvider` instances. */
  readonly hover: unknown[];
  /** Active `InlayHintsProvider` instances. */
  readonly inlayHints: unknown[];
  /** Active `ReferenceProvider` instances. */
  readonly references: unknown[];
  /** Active `RenameProvider` instances. */
  readonly rename: unknown[];
  /** Active `SignatureHelpProvider` instances. */
  readonly signatureHelp: unknown[];
  /** Active `TypeDefinitionProvider` instances. */
  readonly typeDefinition: unknown[];
  /** Active `WorkspaceSymbolProvider` instances. */
  readonly workspaceSymbol: unknown[];
}

/** Recorded toast notification entry for error and warning dialogs. */
export interface RecordedToastMessage {
  /** Action button labels offered on the toast. */
  readonly items: readonly string[];
  /** Primary notification text. */
  readonly message: string;
}

// ------------------- Constructor Contracts --------------------

/** Constructible `Position` factory type without `class` syntax. */
export type PositionConstructor = new (line: number, character: number) => MockPosition;

/** Constructible `Range` factory supporting 2-arg `Position` and 4-arg coordinate forms. */
export interface RangeConstructor {
  /** Creates a `MockRange` from start and end `MockPosition` objects. */
  new (start: MockPosition, end: MockPosition): MockRange;
  /** Creates a `MockRange` from `(startLine, startCharacter, endLine, endCharacter)`. */
  new (startLine: number, startCharacter: number, endLine: number, endCharacter: number): MockRange;
}

/** Constructible `Selection` factory supporting 2-arg `Position` and 4-arg coordinate forms. */
export interface SelectionConstructor {
  /** Creates a `MockSelection` from `anchor` and `active` positions. */
  new (anchor: MockPosition, active: MockPosition): MockSelection;
  /** Creates a `MockSelection` from `(anchorLine, anchorCharacter, activeLine, activeCharacter)`. */
  new (
    anchorLine: number,
    anchorCharacter: number,
    activeLine: number,
    activeCharacter: number
  ): MockSelection;
}

/** Constructible `Location` factory type. */
export type LocationConstructor = new (uri: MockUri, range: MockRange) => MockLocation;

/** Constructible `TextEdit` factory with static `replace` and `setEndOfLine` helpers. */
export interface TextEditConstructor {
  /** Creates a replacement `MockTextEdit`. */
  new (range: MockRange, newText: string): MockTextEdit;
  /** Static helper creating a replacement `MockTextEdit`. */
  readonly replace: (range: MockRange, newText: string) => MockTextEdit;
  /** Static helper creating an EOL-normalization `MockTextEdit`. */
  readonly setEndOfLine: (eol: number) => MockTextEdit;
}

/** Constructible `WorkspaceEdit` factory type. */
export type WorkspaceEditConstructor = new () => MockWorkspaceEdit;

/** Constructible `DiagnosticRelatedInformation` factory type. */
export type DiagnosticRelatedInformationConstructor = new (
  location: MockLocation,
  message: string
) => MockDiagnosticRelatedInformation;

/** Constructible `Diagnostic` factory type. */
export type DiagnosticConstructor = new (
  range: MockRange,
  message: string,
  severity?: number
) => MockDiagnostic;

/** Constructible `MarkdownString` factory type. */
export type MarkdownStringConstructor = new (
  value?: string,
  isTrusted?: boolean
) => MockMarkdownString;

/** Constructible `Hover` factory type. */
export type HoverConstructor = new (
  contents: string | MockMarkdownString | readonly (string | MockMarkdownString)[],
  range?: MockRange
) => MockHover;

/** Constructible `DocumentHighlight` factory type. */
export type DocumentHighlightConstructor = new (
  range: MockRange,
  kind?: number
) => MockDocumentHighlight;

/** Constructible `DocumentSymbol` factory type. */
export type DocumentSymbolConstructor = new (
  name: string,
  detail: string,
  kind: number,
  range: MockRange,
  selectionRange: MockRange
) => MockDocumentSymbol;

/** Constructible `SymbolInformation` factory type. */
export type SymbolInformationConstructor = new (
  name: string,
  kind: number,
  containerName: string,
  location: MockLocation
) => MockSymbolInformation;

/** Constructible `CompletionItem` factory type. */
export type CompletionItemConstructor = new (label: string, kind?: number) => MockCompletionItem;

/** Constructible `CompletionList` factory type. */
export type CompletionListConstructor = new (
  items?: MockCompletionItem[],
  isIncomplete?: boolean
) => MockCompletionList;

/** Constructible `ParameterInformation` factory type. */
export type ParameterInformationConstructor = new (
  label: string | [number, number],
  documentation?: string | MockMarkdownString
) => MockParameterInformation;

/** Constructible `SignatureInformation` factory type. */
export type SignatureInformationConstructor = new (
  label: string,
  documentation?: string | MockMarkdownString
) => MockSignatureInformation;

/** Constructible `SignatureHelp` factory type. */
export type SignatureHelpConstructor = new () => MockSignatureHelp;

/** Constructible `SnippetString` factory type. */
export type SnippetStringConstructor = new (value?: string) => MockSnippetString;

/** Constructible `InlayHint` factory type. */
export type InlayHintConstructor = new (
  position: MockPosition,
  label: string,
  kind?: number
) => MockInlayHint;

/** Constructible `CodeAction` factory type. */
export type CodeActionConstructor = new (
  title: string,
  kind?: MockCodeActionKind | string
) => MockCodeAction;

/** Constructible `CodeLens` factory type. */
export type CodeLensConstructor = new (range: MockRange, command?: MockCommand) => MockCodeLens;

/** Constructible `SemanticTokensLegend` factory type. */
export type SemanticTokensLegendConstructor = new (
  tokenTypes: readonly string[],
  tokenModifiers?: readonly string[]
) => MockSemanticTokensLegend;

/** Constructible `SemanticTokens` factory type. */
export type SemanticTokensConstructor = new (
  data: Uint32Array,
  resultId?: string
) => MockSemanticTokens;

/** Constructible `SemanticTokensEdit` factory type. */
export type SemanticTokensEditConstructor = new (
  start: number,
  deleteCount: number,
  data?: Uint32Array
) => MockSemanticTokensEdit;

/** Constructible `SemanticTokensEdits` factory type. */
export type SemanticTokensEditsConstructor = new (
  edits: readonly MockSemanticTokensEdit[],
  resultId?: string
) => MockSemanticTokensEdits;

/** Constructible `ThemeColor` factory type. */
export type ThemeColorConstructor = new (id: string) => MockThemeColor;

/** Constructible `Color` factory type. */
export type ColorConstructor = new (
  red: number,
  green: number,
  blue: number,
  alpha: number
) => MockColor;

/** Constructible `ColorInformation` factory type. */
export type ColorInformationConstructor = new (
  range: MockRange,
  color: MockColor
) => MockColorInformation;

/** Constructible `ColorPresentation` factory type. */
export type ColorPresentationConstructor = new (label: string) => MockColorPresentation;

/** Constructible generic `EventEmitter` factory type. */
export type EventEmitterConstructor = new <T = undefined>() => MockEventEmitter<T>;

// --------------------------------------- CONSTS ----------------------------------------

/** VS Code `EndOfLine` numeric enum constants. */
export const EndOfLine = { CRLF: 2, LF: 1 } as const;

/** VS Code `StatusBarAlignment` numeric enum constants. */
export const StatusBarAlignment = { Left: 1, Right: 2 } as const;

/** VS Code `QuickPickItemKind` numeric enum constants. */
export const QuickPickItemKind = { Default: 0, Separator: -1 } as const;

/** VS Code 0-based `DiagnosticSeverity` numeric enum constants. */
export const DiagnosticSeverity = { Error: 0, Hint: 3, Information: 2, Warning: 1 } as const;

/** VS Code 1-based `DiagnosticTag` numeric enum constants. */
export const DiagnosticTag = { Deprecated: 2, Unnecessary: 1 } as const;

/** VS Code 1-based `CompletionItemTag` numeric enum constants. */
export const CompletionItemTag = { Deprecated: 1 } as const;

/** VS Code 1-based `SymbolTag` numeric enum constants. */
export const SymbolTag = { Deprecated: 1 } as const;

/** VS Code 1-based `InlayHintKind` numeric enum constants. */
export const InlayHintKind = { Parameter: 2, Type: 1 } as const;

/** VS Code 0-based `DocumentHighlightKind` numeric enum constants. */
export const DocumentHighlightKind = { Read: 1, Text: 0, Write: 2 } as const;

/** VS Code `ColorThemeKind` numeric enum constants (`1 = Light`, `2 = Dark`, `3 = HighContrast`, `4 = HighContrastLight`). */
export const ColorThemeKind = { Dark: 2, HighContrast: 3, HighContrastLight: 4, Light: 1 } as const;

// ----------------------------------- REGEX PATTERNS ------------------------------------

/** Matches URI scheme prefixes (`file:`, `untitled:`, etc.) without backtracking. */
const URI_SCHEME_RX = /^(?<scheme>[a-zA-Z][a-zA-Z0-9+.-]*):(?<rest>.*)$/;

/** Matches uppercase Windows drive letters inside `file:///D:/…` URLs without backtracking. */
const FILE_URL_UPPER_DRIVE_RX = /^file:\/\/\/(?<drive>[A-Z]):/;

/** Matches `LF` or `CRLF` line breaks for line-count calculation without backtracking. */
const DOC_LINE_SPLIT_RX = /\r?\n/;

// -------------------------------------- INTERNALS --------------------------------------

// --------------------- Mutable Mock State ---------------------

/** Current Workspace Trust state (`true` by default). */
let isWorkspaceTrustedState = true;

/** Current workspace folders (`undefined` when no folder is open). */
let workspaceFoldersState: MockWorkspaceFolder[] | undefined = undefined;

/** Open text documents tracked in `workspace.textDocuments`. */
const openDocumentsState: MockTextDocument[] = [];

/** Backing key-value store for `workspace.getConfiguration()` (`'corex.enable'`, etc.). */
const configValuesState = new Map<string, unknown>();

/** Registered command callbacks keyed by command ID. */
const commandHandlersState = new Map<string, (...args: unknown[]) => unknown>();

/** Created output channels retained for test inspection. */
const outputChannelsState: MockOutputChannel[] = [];

/** Created status-bar items retained for test inspection. */
const statusBarItemsState: MockStatusBarItem[] = [];

/** Created integrated terminals retained for test inspection. */
const terminalsState: MockTerminal[] = [];

/** Simulated host shell path returned by `vscode.env.shell`. */
let shellPathState = process.platform === 'win32' ? 'pwsh.exe' : '/bin/bash';

/** Created diagnostic collections retained for test inspection. */
const diagnosticCollectionsState: MockDiagnosticCollection[] = [];

/** Created filesystem watchers retained for test inspection. */
const watchersState: MockFileSystemWatcher[] = [];

/** Recorded `window.showErrorMessage` calls. */
const errorMessagesState: RecordedToastMessage[] = [];

/** Recorded `window.showWarningMessage` calls. */
const warningMessagesState: RecordedToastMessage[] = [];

/** Recorded QuickPick item arrays passed to `window.showQuickPick`. */
const quickPicksState: (readonly unknown[])[] = [];

/** Created `TextEditorDecorationType` instances retained for test inspection. */
const decorationTypesState: MockTextEditorDecorationType[] = [];

/** Open visible `MockTextEditor` instances backing `window.visibleTextEditors`. */
const visibleEditorsState: MockTextEditor[] = [];

/** Currently focused `MockTextEditor` backing `window.activeTextEditor`. */
let activeEditorState: MockTextEditor | undefined = undefined;

/** Current `ColorThemeKind` (`2 = Dark` by default) backing `window.activeColorTheme`. */
let activeColorThemeKindState: 1 | 2 | 3 | 4 = 2;

/** Monotonic counter generating unique `MockTextEditorDecorationType.key` values. */
let nextDecorationId = 1;

/** Optional scripted button choice returned by the next `showErrorMessage` / `showWarningMessage` / `showQuickPick`. */
let nextDialogChoiceState: string | undefined = undefined;

/** Recorded `commands.executeCommand` invocations. */
const executedCommandsState: { readonly args: readonly unknown[]; readonly command: string }[] = [];

/** Active language feature providers registered via `vscode.languages`. */
const providerRegistryState: MockProviderRegistry = {
  codeActions: [],
  codeLens: [],
  color: [],
  completion: [],
  completionTriggerCharacters: [],
  definition: [],
  documentFormatting: [],
  documentHighlight: [],
  documentRangeFormatting: [],
  documentRangeSemanticTokens: [],
  documentSemanticTokens: [],
  documentSymbol: [],
  hover: [],
  inlayHints: [],
  references: [],
  rename: [],
  signatureHelp: [],
  typeDefinition: [],
  workspaceSymbol: [],
};

// -------------------- Factory Constructors --------------------

/** Instantiates a typed `MockEventEmitter<T>` without `class` syntax. */
function buildEventEmitter<T = undefined>(): MockEventEmitter<T> {
  const listeners = new Set<(eventValue: T) => unknown>();
  return {
    dispose(): void {
      listeners.clear();
    },
    event(listener: (eventValue: T) => unknown): MockDisposable {
      listeners.add(listener);
      return {
        dispose(): void {
          listeners.delete(listener);
        },
      };
    },
    fire(...args: [T] extends [undefined] ? [eventValue?: T] : [eventValue: T]): void {
      const payload = args[0] as T;
      for (const listener of listeners) {
        listener(payload);
      }
    },
  };
}

/** Event emitter backing `vscode.workspace.onDidOpenTextDocument`. */
let openDocEmitter = buildEventEmitter<MockTextDocument>();

/** Event emitter backing `vscode.workspace.onDidChangeTextDocument`. */
let changeDocEmitter = buildEventEmitter<MockTextDocumentChangeEvent>();

/** Event emitter backing `vscode.workspace.onDidSaveTextDocument`. */
let saveDocEmitter = buildEventEmitter<MockTextDocument>();

/** Event emitter backing `vscode.workspace.onDidCloseTextDocument`. */
let closeDocEmitter = buildEventEmitter<MockTextDocument>();

/** Event emitter backing `vscode.workspace.onDidGrantWorkspaceTrust`. */
let trustEmitter = buildEventEmitter();

/** Event emitter backing `vscode.workspace.onDidChangeWorkspaceFolders`. */
let foldersEmitter = buildEventEmitter();

/** Event emitter backing `vscode.workspace.onDidChangeConfiguration`. */
let configEmitter = buildEventEmitter<MockConfigurationChangeEvent>();

/** Event emitter backing `vscode.workspace.onWillRenameFiles`. */
let willRenameFilesEmitter = buildEventEmitter<MockFileWillRenameEvent>();

/** Event emitter backing `vscode.window.onDidChangeActiveTextEditor`. */
let activeEditorEmitter = buildEventEmitter<MockTextEditor | undefined>();

/** Event emitter backing `vscode.window.onDidChangeTextEditorVisibleRanges`. */
let visibleRangesEmitter = buildEventEmitter<MockTextEditorVisibleRangesChangeEvent>();

/** Event emitter backing `vscode.window.onDidChangeTextEditorSelection`. */
let editorSelectionEmitter = buildEventEmitter<MockTextEditorSelectionChangeEvent>();

/**
 * Normalizes a `file://` URL string so drive letters are lowercase (`file:///d:/…`).
 *
 * @param rawHref   URL string produced by `pathToFileURL`.
 */
function normalizeFileHref(rawHref: string): string {
  return rawHref.replace(
    FILE_URL_UPPER_DRIVE_RX,
    (_full, driveLetter: string) => `file:///${driveLetter.toLowerCase()}:`
  );
}

/**
 * Creates a canonical `file:` `MockUri` from a host filesystem path.
 *
 * @param fsPath   Filesystem path to wrap.
 */
function createFileUri(fsPath: string): MockUri {
  const resolvedPath = path.resolve(fsPath);
  const urlObj = pathToFileURL(resolvedPath);
  const canonicalHref = normalizeFileHref(urlObj.href);
  return {
    fsPath: resolvedPath,
    path: urlObj.pathname,
    scheme: 'file',
    toString: () => canonicalHref,
  };
}

/**
 * Parses a serialized URI (`file://…`, `untitled:…`, etc.) into a canonical `MockUri`.
 *
 * @param rawValue   Serialized URI string.
 */
function parseMockUri(rawValue: string): MockUri {
  if (rawValue.toLowerCase().startsWith('file://')) {
    try {
      return createFileUri(fileURLToPath(rawValue));
    } catch {
      const fallbackPath = decodeURIComponent(rawValue.slice('file://'.length));
      const normalizedHref = `file://${fallbackPath.startsWith('/') ? '' : '/'}${fallbackPath}`;
      return {
        fsPath: fallbackPath,
        path: fallbackPath,
        scheme: 'file',
        toString: () => normalizedHref,
      };
    }
  }
  const match = URI_SCHEME_RX.exec(rawValue);
  const scheme = match?.groups?.scheme?.toLowerCase() ?? 'unknown';
  const uriPath = match?.groups?.rest ?? rawValue;
  return { fsPath: '', path: uriPath, scheme, toString: () => `${scheme}:${uriPath}` };
}

/**
 * Constructor function backing `Position`.
 *
 * @param line        Zero-based line index.
 * @param character   Zero-based UTF-16 column offset.
 */
function createPosition(line: number, character: number): MockPosition {
  return { character, line };
}

/**
 * Constructor function backing `Range` (supports both 2-arg `Position` and 4-arg coordinate forms).
 *
 * @param startOrLine     Start `MockPosition` or zero-based start line.
 * @param endOrStartCol   End `MockPosition` or zero-based start character.
 * @param endLine         Optional zero-based end line.
 * @param endCol          Optional zero-based end character.
 */
function createRange(
  startOrLine: MockPosition | number,
  endOrStartCol: MockPosition | number,
  endLine?: number,
  endCol?: number
): MockRange {
  if (typeof startOrLine === 'number' && typeof endOrStartCol === 'number') {
    return {
      end: createPosition(endLine ?? startOrLine, endCol ?? endOrStartCol),
      start: createPosition(startOrLine, endOrStartCol),
    };
  }
  return { end: endOrStartCol as MockPosition, start: startOrLine as MockPosition };
}

/**
 * Constructor function backing `Selection` (supports both 2-arg `Position` and 4-arg coordinate forms).
 *
 * @param anchorOrLine     Anchor `MockPosition` or zero-based anchor line.
 * @param activeOrAncCol   Active `MockPosition` or zero-based anchor character.
 * @param activeLine       Optional zero-based active line.
 * @param activeCol        Optional zero-based active character.
 */
function createSelection(
  anchorOrLine: MockPosition | number,
  activeOrAncCol: MockPosition | number,
  activeLine?: number,
  activeCol?: number
): MockSelection {
  const anchor =
    typeof anchorOrLine === 'number' && typeof activeOrAncCol === 'number'
      ? createPosition(anchorOrLine, activeOrAncCol)
      : (anchorOrLine as MockPosition);
  const active =
    typeof anchorOrLine === 'number' && typeof activeOrAncCol === 'number'
      ? createPosition(activeLine ?? anchorOrLine, activeCol ?? activeOrAncCol)
      : (activeOrAncCol as MockPosition);
  const isReversed =
    anchor.line > active.line ||
    (anchor.line === active.line && anchor.character > active.character);
  const start = isReversed ? active : anchor;
  const end = isReversed ? anchor : active;
  return {
    active,
    anchor,
    end,
    isEmpty: start.line === end.line && start.character === end.character,
    isReversed,
    start,
  };
}

/**
 * Constructor function backing `Location`.
 *
 * @param uri     Target document URI.
 * @param range   Target span within `uri`.
 */
function createLocation(uri: MockUri, range: MockRange): MockLocation {
  return { range, uri };
}

/**
 * Constructor function backing `TextEdit`.
 *
 * @param range     Target span to replace.
 * @param newText   Replacement text.
 */
function createTextEdit(range: MockRange, newText: string): MockTextEdit {
  return { newText, range };
}

/**
 * Static helper creating an EOL-normalization `MockTextEdit`.
 *
 * @param eol   Target `EndOfLine` constant (`1 = LF`, `2 = CRLF`).
 */
function createEolTextEdit(eol: number): MockTextEdit {
  return { eol, newText: '', range: createRange(createPosition(0, 0), createPosition(0, 0)) };
}

/** Constructor function backing `WorkspaceEdit`. */
function createWorkspaceEdit(): MockWorkspaceEdit {
  const editMap = new Map<string, [MockUri, MockTextEdit[]]>();
  return {
    entries(): [MockUri, MockTextEdit[]][] {
      return [...editMap.values()];
    },
    get(uri: MockUri): MockTextEdit[] {
      return editMap.get(uri.toString())?.[1] ?? [];
    },
    has(uri: MockUri): boolean {
      return editMap.has(uri.toString());
    },
    set(uri: MockUri, edits: readonly MockTextEdit[]): void {
      editMap.set(uri.toString(), [uri, [...edits]]);
    },
    get size(): number {
      return editMap.size;
    },
  };
}

/**
 * Constructor function backing `DiagnosticRelatedInformation`.
 *
 * @param location   Secondary target location.
 * @param message    Explanatory message.
 */
function createDiagnosticRelatedInformation(
  location: MockLocation,
  message: string
): MockDiagnosticRelatedInformation {
  return { location, message };
}

/**
 * Constructor function backing `Diagnostic`.
 *
 * @param range      Primary span.
 * @param message    Diagnostic summary text.
 * @param severity   Zero-based severity (`0 = Error` by default).
 */
function createDiagnostic(range: MockRange, message: string, severity = 0): MockDiagnostic {
  return { message, range, severity };
}

/**
 * Constructor function backing `MarkdownString`.
 *
 * @param value       Initial Markdown string (`''` by default).
 * @param isTrusted   Optional trust flag.
 */
function createMarkdownString(value = '', supportThemeIcons?: boolean): MockMarkdownString {
  return { supportThemeIcons, value };
}

/**
 * Constructor function backing `Hover`.
 *
 * @param contents   Hover Markdown or plain string content.
 * @param range      Optional highlighted token range.
 */
function createHover(
  contents: string | MockMarkdownString | readonly (string | MockMarkdownString)[],
  range?: MockRange
): MockHover {
  return { contents, range };
}

/**
 * Constructor function backing `DocumentHighlight`.
 *
 * @param range   Occurrence range.
 * @param kind    Zero-based highlight kind (`0 = Text` by default).
 */
function createDocumentHighlight(range: MockRange, kind = 0): MockDocumentHighlight {
  return { kind, range };
}

/**
 * Constructor function backing `DocumentSymbol`.
 *
 * @param name             Symbol name.
 * @param detail           Signature detail text.
 * @param kind             Zero-based `SymbolKind`.
 * @param range            Full declaration span.
 * @param selectionRange   Identifier selection span.
 */
function createDocumentSymbol(
  name: string,
  detail: string,
  kind: number,
  range: MockRange,
  selectionRange: MockRange
): MockDocumentSymbol {
  return { children: [], detail, kind, name, range, selectionRange };
}

/**
 * Constructor function backing `SymbolInformation`.
 *
 * @param name            Symbol name.
 * @param kind            Zero-based `SymbolKind`.
 * @param containerName   Enclosing scope label.
 * @param location        Declaration location.
 */
function createSymbolInformation(
  name: string,
  kind: number,
  containerName: string,
  location: MockLocation
): MockSymbolInformation {
  return { containerName, kind, location, name };
}

/**
 * Constructor function backing `CompletionItem`.
 *
 * @param label   Primary completion label.
 * @param kind    Optional zero-based `CompletionItemKind`.
 */
function createCompletionItem(label: string, kind?: number): MockCompletionItem {
  return { kind, label };
}

/**
 * Constructor function backing `CompletionList`.
 *
 * @param items          Initial completion candidates.
 * @param isIncomplete   Whether additional typing should re-query.
 */
function createCompletionList(
  items: MockCompletionItem[] = [],
  isIncomplete = false
): MockCompletionList {
  return { isIncomplete, items };
}

/**
 * Constructor function backing `ParameterInformation`.
 *
 * @param label           Parameter label text or `[start, end)` offsets.
 * @param documentation   Optional parameter documentation.
 */
function createParameterInformation(
  label: string | [number, number],
  documentation?: string | MockMarkdownString
): MockParameterInformation {
  return { documentation, label };
}

/**
 * Constructor function backing `SignatureInformation`.
 *
 * @param label           Full signature text.
 * @param documentation   Optional signature documentation.
 */
function createSignatureInformation(
  label: string,
  documentation?: string | MockMarkdownString
): MockSignatureInformation {
  return { documentation, label, parameters: [] };
}

/** Constructor function backing `SignatureHelp`. */
function createSignatureHelp(): MockSignatureHelp {
  return { activeParameter: 0, activeSignature: 0, signatures: [] };
}

/**
 * Constructor function backing `SnippetString`.
 *
 * @param value   Initial snippet template string (`''` by default).
 */
function createSnippetString(value = ''): MockSnippetString {
  return Object.assign(Object.create(createSnippetString.prototype) as MockSnippetString, {
    value,
  });
}

/**
 * Constructor function backing `InlayHint`.
 *
 * @param position   Anchor position.
 * @param label      Rendered label text.
 * @param kind       Optional `InlayHintKind`.
 */
function createInlayHint(position: MockPosition, label: string, kind?: number): MockInlayHint {
  return { kind, label, position };
}

/**
 * Creates a hierarchical `MockCodeActionKind` instance matching `vscode.CodeActionKind`.
 *
 * @param value   Dot-delimited kind string.
 */
function createCodeActionKind(value: string): MockCodeActionKind {
  return {
    append: (parts: string): MockCodeActionKind =>
      createCodeActionKind(value ? `${value}.${parts}` : parts),
    value,
  };
}

/**
 * Constructor function backing `CodeAction`.
 *
 * @param title   Human-readable quick-fix title.
 * @param kind    Optional `CodeActionKind` instance or string.
 */
function createCodeAction(title: string, kind?: MockCodeActionKind | string): MockCodeAction {
  return { kind, title };
}

/**
 * Constructor function backing `CodeLens`.
 *
 * @param range     Anchor span in the document.
 * @param command   Optional command descriptor invoked on click.
 */
function createCodeLens(range: MockRange, command?: MockCommand): MockCodeLens {
  return {
    command,
    get isResolved(): boolean {
      return command !== undefined;
    },
    range,
  };
}

/**
 * Constructor function backing `SemanticTokensLegend`.
 *
 * @param tokenTypes       Ordered token type names.
 * @param tokenModifiers   Ordered modifier names.
 */
function createSemanticTokensLegend(
  tokenTypes: readonly string[],
  tokenModifiers: readonly string[] = []
): MockSemanticTokensLegend {
  return { tokenModifiers: [...tokenModifiers], tokenTypes: [...tokenTypes] };
}

/**
 * Constructor function backing `SemanticTokens`.
 *
 * @param data       Encoded token integer array.
 * @param resultId   Optional snapshot identifier.
 */
function createSemanticTokens(data: Uint32Array, resultId?: string): MockSemanticTokens {
  return { data, resultId };
}

/**
 * Constructor function backing `SemanticTokensEdit`.
 *
 * @param start         Start index in previous array.
 * @param deleteCount   Number of deleted integers.
 * @param data          Optional replacement slice.
 */
function createSemanticTokensEdit(
  start: number,
  deleteCount: number,
  data?: Uint32Array
): MockSemanticTokensEdit {
  return { data, deleteCount, start };
}

/**
 * Constructor function backing `SemanticTokensEdits`.
 *
 * @param edits      Ordered splice edits.
 * @param resultId   Optional updated snapshot identifier.
 */
function createSemanticTokensEdits(
  edits: readonly MockSemanticTokensEdit[],
  resultId?: string
): MockSemanticTokensEdits {
  return { edits: [...edits], resultId };
}

/**
 * Constructor function backing `ThemeColor`.
 *
 * @param id   Theme color token identifier.
 */
function createThemeColor(id: string): MockThemeColor {
  return { id };
}

/**
 * Constructor function backing `Color`.
 *
 * @param red     Red channel in `[0.0, 1.0]`.
 * @param green   Green channel in `[0.0, 1.0]`.
 * @param blue    Blue channel in `[0.0, 1.0]`.
 * @param alpha   Opacity channel in `[0.0, 1.0]`.
 */
function createColor(red: number, green: number, blue: number, alpha: number): MockColor {
  return { alpha, blue, green, red };
}

/**
 * Constructor function backing `ColorInformation`.
 *
 * @param range   Swatch span in the document.
 * @param color   Normalized RGBA color value.
 */
function createColorInformation(range: MockRange, color: MockColor): MockColorInformation {
  return { color, range };
}

/**
 * Constructor function backing `ColorPresentation`.
 *
 * @param label   Display label for the color picker candidate.
 */
function createColorPresentation(label: string): MockColorPresentation {
  return { label };
}

/**
 * Registers `provider` in `bucket` and returns a `MockDisposable` that removes it on `dispose()`.
 *
 * @param bucket     Target provider array inside `providerRegistryState`.
 * @param provider   Language provider object.
 */
function registerProviderInBucket(bucket: unknown[], provider: unknown): MockDisposable {
  bucket.push(provider);
  return {
    dispose(): void {
      for (let i = 0; i < bucket.length; i += 1) {
        if (bucket[i] === provider) {
          bucket.splice(i, 1);
          break;
        }
      }
    },
  };
}

/** Mutable text storage keyed by `MockTextDocument` reference. */
const documentBuffers = new WeakMap<MockTextDocument, string>();

/**
 * Splices `replacement` over `range` inside `prevText` (preserving LF/CRLF line terminators).
 *
 * @param prevText      Full document buffer prior to the edit.
 * @param range         Zero-based UTF-16 start/end positions to replace.
 * @param replacement   Inserted text for `range`.
 */
function spliceRangeInText(prevText: string, range: MockRange, replacement: string): string {
  const lineOffsets: number[] = [0];
  for (let idx = 0; idx < prevText.length; idx += 1) {
    if (prevText.codePointAt(idx) === 10) {
      lineOffsets.push(idx + 1);
    }
  }
  const startOff = (lineOffsets[range.start.line] ?? prevText.length) + range.start.character;
  const endOff = (lineOffsets[range.end.line] ?? prevText.length) + range.end.character;
  return prevText.slice(0, startOff) + replacement + prevText.slice(endOff);
}

/**
 * Mutates `document`'s text, increments `document.version`, and fires `onDidChangeTextDocument`.
 *
 * @param document      Open mock document to update.
 * @param nextText      Replacement text (full buffer when `changeRange` is omitted).
 * @param changeRange   Optional replaced span corresponding to `nextText`.
 */
export function changeMockDocument(
  document: MockTextDocument,
  nextText: string,
  changeRange?: MockRange
): void {
  const prevText = document.getText();
  const prevLines = prevText.split(DOC_LINE_SPLIT_RX);
  const lastLineIdx = Math.max(0, prevLines.length - 1);
  const fullSpan = createRange(
    createPosition(0, 0),
    createPosition(lastLineIdx, (prevLines[lastLineIdx] ?? '').length)
  );
  const fullUpdatedText = changeRange
    ? spliceRangeInText(prevText, changeRange, nextText)
    : nextText;
  documentBuffers.set(document, fullUpdatedText);
  document.version += 1;
  document.lineCount = fullUpdatedText.split(DOC_LINE_SPLIT_RX).length;
  document.eol = fullUpdatedText.includes('\r\n') ? EndOfLine.CRLF : EndOfLine.LF;
  changeDocEmitter.fire({
    contentChanges: [{ range: changeRange ?? fullSpan, text: nextText }],
    document,
  });
}

/**
 * Mutates `configValuesState` and optionally broadcasts `onDidChangeConfiguration`.
 *
 * @param values          Map of full keys (`'corex.enable'`) or short keys (`'enable'`) to values.
 * @param isFiringEvent   Whether to emit `onDidChangeConfiguration`.
 */
function applyMockConfigValues(
  values: Readonly<Record<string, unknown>>,
  isFiringEvent: boolean
): void {
  const changedFullKeys: string[] = [];
  for (const [rawKey, val] of Object.entries(values)) {
    const fullKey =
      rawKey.includes('.') && rawKey.startsWith('corex.') ? rawKey : `corex.${rawKey}`;
    changedFullKeys.push(fullKey);
    if (val === undefined) {
      configValuesState.delete(fullKey);
    } else {
      configValuesState.set(fullKey, val);
    }
  }
  if (isFiringEvent) {
    configEmitter.fire({
      affectsConfiguration(section: string): boolean {
        for (const fullKey of changedFullKeys) {
          if (fullKey === section || fullKey.startsWith(`${section}.`)) {
            return true;
          }
        }
        return false;
      },
    });
  }
}

// ------------------------------------- PUBLIC API --------------------------------------

// ------------------- Constructible Exports --------------------

/** Mock `vscode.Uri` namespace. */
export const Uri = { file: createFileUri, parse: parseMockUri } as const;

/** Mock `vscode.Position` constructor. */
export const Position: PositionConstructor = createPosition as unknown as PositionConstructor;

/** Mock `vscode.Range` constructor. */
export const Range: RangeConstructor = createRange as unknown as RangeConstructor;

/** Mock `vscode.Selection` constructor. */
export const Selection: SelectionConstructor = createSelection as unknown as SelectionConstructor;

/** Mock `vscode.Location` constructor. */
export const Location: LocationConstructor = createLocation as unknown as LocationConstructor;

/** Mock `vscode.TextEdit` constructor with `replace` and `setEndOfLine`. */
export const TextEdit: TextEditConstructor = Object.assign(createTextEdit, {
  replace: createTextEdit,
  setEndOfLine: createEolTextEdit,
}) as unknown as TextEditConstructor;

/** Mock `vscode.WorkspaceEdit` constructor. */
export const WorkspaceEdit: WorkspaceEditConstructor =
  createWorkspaceEdit as unknown as WorkspaceEditConstructor;

/** Mock `vscode.DiagnosticRelatedInformation` constructor. */
export const DiagnosticRelatedInformation: DiagnosticRelatedInformationConstructor =
  createDiagnosticRelatedInformation as unknown as DiagnosticRelatedInformationConstructor;

/** Mock `vscode.Diagnostic` constructor. */
export const Diagnostic: DiagnosticConstructor =
  createDiagnostic as unknown as DiagnosticConstructor;

/** Mock `vscode.MarkdownString` constructor. */
export const MarkdownString: MarkdownStringConstructor =
  createMarkdownString as unknown as MarkdownStringConstructor;

/** Mock `vscode.Hover` constructor. */
export const Hover: HoverConstructor = createHover as unknown as HoverConstructor;

/** Mock `vscode.DocumentHighlight` constructor. */
export const DocumentHighlight: DocumentHighlightConstructor =
  createDocumentHighlight as unknown as DocumentHighlightConstructor;

/** Mock `vscode.DocumentSymbol` constructor. */
export const DocumentSymbol: DocumentSymbolConstructor =
  createDocumentSymbol as unknown as DocumentSymbolConstructor;

/** Mock `vscode.SymbolInformation` constructor. */
export const SymbolInformation: SymbolInformationConstructor =
  createSymbolInformation as unknown as SymbolInformationConstructor;

/** Mock `vscode.CompletionItem` constructor. */
export const CompletionItem: CompletionItemConstructor =
  createCompletionItem as unknown as CompletionItemConstructor;

/** Mock `vscode.CompletionList` constructor. */
export const CompletionList: CompletionListConstructor =
  createCompletionList as unknown as CompletionListConstructor;

/** Mock `vscode.ParameterInformation` constructor. */
export const ParameterInformation: ParameterInformationConstructor =
  createParameterInformation as unknown as ParameterInformationConstructor;

/** Mock `vscode.SignatureInformation` constructor. */
export const SignatureInformation: SignatureInformationConstructor =
  createSignatureInformation as unknown as SignatureInformationConstructor;

/** Mock `vscode.SignatureHelp` constructor. */
export const SignatureHelp: SignatureHelpConstructor =
  createSignatureHelp as unknown as SignatureHelpConstructor;

/** Mock `vscode.SnippetString` constructor. */
export const SnippetString: SnippetStringConstructor =
  createSnippetString as unknown as SnippetStringConstructor;

/** Mock `vscode.InlayHint` constructor. */
export const InlayHint: InlayHintConstructor = createInlayHint as unknown as InlayHintConstructor;

/** Mock `vscode.CodeAction` constructor. */
export const CodeAction: CodeActionConstructor =
  createCodeAction as unknown as CodeActionConstructor;

/** Mock `vscode.CodeActionKind` hierarchical constants. */
export const CodeActionKind = {
  Empty: createCodeActionKind(''),
  QuickFix: createCodeActionKind('quickfix'),
  Refactor: createCodeActionKind('refactor'),
  Source: createCodeActionKind('source'),
  SourceFixAll: createCodeActionKind('source.fixAll'),
} as const;

/** Mock `vscode.CodeLens` constructor. */
export const CodeLens: CodeLensConstructor = createCodeLens as unknown as CodeLensConstructor;

/** Mock `vscode.SemanticTokensLegend` constructor. */
export const SemanticTokensLegend: SemanticTokensLegendConstructor =
  createSemanticTokensLegend as unknown as SemanticTokensLegendConstructor;

/** Mock `vscode.SemanticTokens` constructor. */
export const SemanticTokens: SemanticTokensConstructor =
  createSemanticTokens as unknown as SemanticTokensConstructor;

/** Mock `vscode.SemanticTokensEdit` constructor. */
export const SemanticTokensEdit: SemanticTokensEditConstructor =
  createSemanticTokensEdit as unknown as SemanticTokensEditConstructor;

/** Mock `vscode.SemanticTokensEdits` constructor. */
export const SemanticTokensEdits: SemanticTokensEditsConstructor =
  createSemanticTokensEdits as unknown as SemanticTokensEditsConstructor;

/** Mock `vscode.ThemeColor` constructor. */
export const ThemeColor: ThemeColorConstructor =
  createThemeColor as unknown as ThemeColorConstructor;

/** Mock `vscode.Color` constructor. */
export const Color: ColorConstructor = createColor as unknown as ColorConstructor;

/** Mock `vscode.ColorInformation` constructor. */
export const ColorInformation: ColorInformationConstructor =
  createColorInformation as unknown as ColorInformationConstructor;

/** Mock `vscode.ColorPresentation` constructor. */
export const ColorPresentation: ColorPresentationConstructor =
  createColorPresentation as unknown as ColorPresentationConstructor;

/** Mock `vscode.EventEmitter` constructor. */
export const EventEmitter: EventEmitterConstructor =
  buildEventEmitter as unknown as EventEmitterConstructor;

// ---------------------- Host Namespaces -----------------------

/** Mock `vscode.env` namespace exposing the host default shell path. */
export const env = {
  get shell(): string {
    return shellPathState;
  },
} as const;

/** Mock `vscode.workspace` namespace. */
export const workspace = {
  applyEdit(edit: MockWorkspaceEdit): Promise<boolean> {
    for (const [targetUri, edits] of edit.entries()) {
      for (const doc of openDocumentsState) {
        if (doc.uri.toString() === targetUri.toString()) {
          const lines = doc.getText().split('\n');
          const lineOffsets: number[] = [];
          let runningOffset = 0;
          for (const lineText of lines) {
            lineOffsets.push(runningOffset);
            runningOffset += lineText.length + 1;
          }
          const sortedEdits = edits.toSorted(
            (left, right) =>
              right.range.start.line - left.range.start.line ||
              right.range.start.character - left.range.start.character
          );
          let updated = doc.getText();
          for (const item of sortedEdits) {
            if (item.eol === undefined) {
              const startOff =
                (lineOffsets[item.range.start.line] ?? 0) + item.range.start.character;
              const endOff = (lineOffsets[item.range.end.line] ?? 0) + item.range.end.character;
              updated = updated.slice(0, startOff) + item.newText + updated.slice(endOff);
            }
          }
          changeMockDocument(doc, updated);
        }
      }
    }
    return Promise.resolve(true);
  },
  asRelativePath(pathOrUri: string | MockUri, isIncludingWorkspaceFolder?: boolean): string {
    const rawFsPath = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
    const resolvedTarget = path.resolve(rawFsPath);
    const folders = workspaceFoldersState ?? [];
    for (const folder of folders) {
      const relPath = path.relative(path.resolve(folder.uri.fsPath), resolvedTarget);
      if (relPath === '') {
        return isIncludingWorkspaceFolder ? folder.name : '';
      }
      if (!relPath.startsWith('..') && !path.isAbsolute(relPath)) {
        const normalizedRel = relPath.replaceAll('\\', '/');
        return (isIncludingWorkspaceFolder ?? folders.length > 1)
          ? `${folder.name}/${normalizedRel}`
          : normalizedRel;
      }
    }
    return rawFsPath.replaceAll('\\', '/');
  },
  createFileSystemWatcher(globPattern: string): MockFileSystemWatcher {
    const createEmitter = buildEventEmitter<MockUri>();
    const changeEmitter = buildEventEmitter<MockUri>();
    const deleteEmitter = buildEventEmitter<MockUri>();
    const watcher: MockFileSystemWatcher = {
      dispose(): void {
        watcher.isDisposed = true;
        createEmitter.dispose();
        changeEmitter.dispose();
        deleteEmitter.dispose();
      },
      fireChange: (uri: MockUri): void => changeEmitter.fire(uri),
      fireCreate: (uri: MockUri): void => createEmitter.fire(uri),
      fireDelete: (uri: MockUri): void => deleteEmitter.fire(uri),
      isDisposed: false,
      onDidChange: changeEmitter.event,
      onDidCreate: createEmitter.event,
      onDidDelete: deleteEmitter.event,
      pattern: globPattern,
    };
    watchersState.push(watcher);
    return watcher;
  },
  getConfiguration(section?: string) {
    const prefix = section ? `${section}.` : '';
    return {
      get<T = unknown>(key: string, defaultValue?: T): T | undefined {
        const fullKey = `${prefix}${key}`;
        return configValuesState.has(fullKey)
          ? (configValuesState.get(fullKey) as T)
          : defaultValue;
      },
      has(key: string): boolean {
        return configValuesState.has(`${prefix}${key}`);
      },
      update(key: string, value: unknown): Promise<void> {
        applyMockConfigValues({ [`${prefix}${key}`]: value }, true);
        return Promise.resolve();
      },
    };
  },
  get isTrusted(): boolean {
    return isWorkspaceTrustedState;
  },
  get onDidChangeConfiguration(): MockEvent<MockConfigurationChangeEvent> {
    return configEmitter.event;
  },
  get onDidChangeTextDocument(): MockEvent<MockTextDocumentChangeEvent> {
    return changeDocEmitter.event;
  },
  get onDidChangeWorkspaceFolders(): MockEvent<undefined> {
    return foldersEmitter.event;
  },
  get onDidCloseTextDocument(): MockEvent<MockTextDocument> {
    return closeDocEmitter.event;
  },
  get onDidGrantWorkspaceTrust(): MockEvent<undefined> {
    return trustEmitter.event;
  },
  get onDidOpenTextDocument(): MockEvent<MockTextDocument> {
    return openDocEmitter.event;
  },
  get onDidSaveTextDocument(): MockEvent<MockTextDocument> {
    return saveDocEmitter.event;
  },
  get onWillRenameFiles(): MockEvent<MockFileWillRenameEvent> {
    return willRenameFilesEmitter.event;
  },
  get textDocuments(): readonly MockTextDocument[] {
    return openDocumentsState;
  },
  get workspaceFolders(): readonly MockWorkspaceFolder[] | undefined {
    return workspaceFoldersState;
  },
};

/** Mock `vscode.window` namespace. */
export const window = {
  get activeColorTheme(): { readonly kind: 1 | 2 | 3 | 4 } {
    return { kind: activeColorThemeKindState };
  },
  get activeTextEditor(): MockTextEditor | undefined {
    return activeEditorState;
  },
  createOutputChannel(
    channelName: string,
    optionsOrLang?: string | { readonly log?: boolean }
  ): MockOutputChannel {
    const lines: string[] = [];
    const isLog = typeof optionsOrLang === 'object' && Boolean(optionsOrLang?.log);
    let resolvedLang: string | undefined = undefined;
    if (typeof optionsOrLang === 'string') {
      resolvedLang = optionsOrLang;
    } else if (isLog) {
      resolvedLang = 'log';
    }
    function recordLevel(level: string, value: string | Error): void {
      lines.push(`[${level}] ${value instanceof Error ? (value.stack ?? value.message) : value}`);
    }
    const channel: MockOutputChannel = {
      append(value: string): void {
        lines.push(value);
      },
      appendLine(value: string): void {
        lines.push(value);
      },
      clear(): void {
        lines.length = 0;
      },
      debug(message: string): void {
        recordLevel('debug', message);
      },
      dispose(): void {
        channel.isDisposed = true;
      },
      error(errorValue: string | Error): void {
        recordLevel('error', errorValue);
      },
      hide(): void {
        channel.isShown = false;
      },
      info(message: string): void {
        recordLevel('info', message);
      },
      isDisposed: false,
      isLog,
      isShown: false,
      languageId: resolvedLang,
      lines,
      name: channelName,
      show(isPreservingFocus?: boolean): void {
        channel.isShown = true;
        channel.isLastPreserveFocus = isPreservingFocus;
      },
      trace(message: string): void {
        recordLevel('trace', message);
      },
      warn(message: string): void {
        recordLevel('warn', message);
      },
    };
    outputChannelsState.push(channel);
    return channel;
  },
  createStatusBarItem(alignment = 2, priority?: number): MockStatusBarItem {
    const item: MockStatusBarItem = {
      alignment,
      dispose(): void {
        item.isDisposed = true;
        item.isVisible = false;
      },
      hide(): void {
        item.isVisible = false;
      },
      isDisposed: false,
      isVisible: false,
      priority,
      show(): void {
        item.isVisible = true;
      },
      text: '',
    };
    statusBarItemsState.push(item);
    return item;
  },
  createTerminal(
    nameOrOptions?: string | MockTerminalOptions,
    shellPath?: string,
    shellArgs?: readonly string[] | string
  ): MockTerminal {
    const options: MockTerminalOptions =
      typeof nameOrOptions === 'string' || nameOrOptions === undefined
        ? { name: nameOrOptions, shellArgs, shellPath }
        : nameOrOptions;
    const sentTexts: string[] = [];
    const terminal: MockTerminal = {
      creationOptions: options,
      cwd: options.cwd,
      dispose(): void {
        terminal.isDisposed = true;
        terminal.isShown = false;
        terminal.exitStatus ??= { code: 0 };
      },
      exitStatus: undefined,
      hide(): void {
        terminal.isShown = false;
      },
      isDisposed: false,
      isShown: false,
      name: options.name ?? 'Terminal',
      sendText(text: string): void {
        sentTexts.push(text);
      },
      sentTexts,
      show(isPreservingFocus?: boolean): void {
        terminal.isShown = true;
        terminal.isLastPreserveFocus = isPreservingFocus;
      },
    };
    terminalsState.push(terminal);
    return terminal;
  },
  createTextEditorDecorationType(
    options: MockDecorationRenderOptions
  ): MockTextEditorDecorationType {
    const key = `deco-${nextDecorationId}`;
    nextDecorationId += 1;
    const decorationType: MockTextEditorDecorationType = {
      dispose(): void {
        decorationType.isDisposed = true;
      },
      isDisposed: false,
      key,
      options,
    };
    decorationTypesState.push(decorationType);
    return decorationType;
  },
  get onDidChangeActiveTextEditor(): MockEvent<MockTextEditor | undefined> {
    return activeEditorEmitter.event;
  },
  get onDidChangeTextEditorSelection(): MockEvent<MockTextEditorSelectionChangeEvent> {
    return editorSelectionEmitter.event;
  },
  get onDidChangeTextEditorVisibleRanges(): MockEvent<MockTextEditorVisibleRangesChangeEvent> {
    return visibleRangesEmitter.event;
  },
  showErrorMessage(message: string, ...items: string[]): Promise<string | undefined> {
    errorMessagesState.push({ items, message });
    const chosen = nextDialogChoiceState;
    nextDialogChoiceState = undefined;
    return Promise.resolve(chosen);
  },
  showQuickPick<T extends { readonly label: string }>(items: readonly T[]): Promise<T | undefined> {
    quickPicksState.push(items);
    const chosenLabel = nextDialogChoiceState;
    nextDialogChoiceState = undefined;
    if (chosenLabel === undefined) {
      return Promise.resolve(undefined);
    }
    for (const item of items) {
      if (item.label === chosenLabel || item.label.includes(chosenLabel)) {
        return Promise.resolve(item);
      }
    }
    return Promise.resolve(undefined);
  },
  showWarningMessage(message: string, ...items: string[]): Promise<string | undefined> {
    warningMessagesState.push({ items, message });
    const chosen = nextDialogChoiceState;
    nextDialogChoiceState = undefined;
    return Promise.resolve(chosen);
  },
  get visibleTextEditors(): readonly MockTextEditor[] {
    return visibleEditorsState;
  },
};

/** Mock `vscode.languages` namespace. */
export const languages = {
  createDiagnosticCollection(collectionName = 'default'): MockDiagnosticCollection {
    const entries = new Map<string, readonly MockDiagnostic[]>();
    const collection: MockDiagnosticCollection = {
      clear(): void {
        entries.clear();
      },
      delete(uri: MockUri): void {
        entries.delete(uri.toString());
      },
      dispose(): void {
        collection.isDisposed = true;
        entries.clear();
      },
      get(uri: MockUri): readonly MockDiagnostic[] | undefined {
        return entries.get(uri.toString());
      },
      has(uri: MockUri): boolean {
        return entries.has(uri.toString());
      },
      isDisposed: false,
      name: collectionName,
      set(uri: MockUri, diagnostics: readonly MockDiagnostic[] | undefined): void {
        if (diagnostics === undefined) {
          entries.delete(uri.toString());
        } else {
          entries.set(uri.toString(), [...diagnostics]);
        }
      },
    };
    diagnosticCollectionsState.push(collection);
    return collection;
  },
  registerCodeActionsProvider(
    _selector: unknown,
    provider: unknown,
    _metadata?: unknown
  ): MockDisposable {
    return registerProviderInBucket(providerRegistryState.codeActions, provider);
  },
  registerCodeLensProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.codeLens, provider);
  },
  registerColorProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.color, provider);
  },
  registerCompletionItemProvider(
    _selector: unknown,
    provider: unknown,
    ...triggers: string[]
  ): MockDisposable {
    providerRegistryState.completionTriggerCharacters.splice(
      0,
      providerRegistryState.completionTriggerCharacters.length,
      ...triggers
    );
    return registerProviderInBucket(providerRegistryState.completion, provider);
  },
  registerDefinitionProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.definition, provider);
  },
  registerDocumentFormattingEditProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.documentFormatting, provider);
  },
  registerDocumentHighlightProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.documentHighlight, provider);
  },
  registerDocumentRangeFormattingEditProvider(
    _selector: unknown,
    provider: unknown
  ): MockDisposable {
    return registerProviderInBucket(providerRegistryState.documentRangeFormatting, provider);
  },
  registerDocumentRangeSemanticTokensProvider(
    _selector: unknown,
    provider: unknown,
    _legend: unknown
  ): MockDisposable {
    return registerProviderInBucket(providerRegistryState.documentRangeSemanticTokens, provider);
  },
  registerDocumentSemanticTokensProvider(
    _selector: unknown,
    provider: unknown,
    _legend: unknown
  ): MockDisposable {
    return registerProviderInBucket(providerRegistryState.documentSemanticTokens, provider);
  },
  registerDocumentSymbolProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.documentSymbol, provider);
  },
  registerHoverProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.hover, provider);
  },
  registerInlayHintsProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.inlayHints, provider);
  },
  registerReferenceProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.references, provider);
  },
  registerRenameProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.rename, provider);
  },
  registerSignatureHelpProvider(
    _selector: unknown,
    provider: unknown,
    ..._triggers: unknown[]
  ): MockDisposable {
    return registerProviderInBucket(providerRegistryState.signatureHelp, provider);
  },
  registerTypeDefinitionProvider(_selector: unknown, provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.typeDefinition, provider);
  },
  registerWorkspaceSymbolProvider(provider: unknown): MockDisposable {
    return registerProviderInBucket(providerRegistryState.workspaceSymbol, provider);
  },
};

/** Mock `vscode.commands` namespace. */
export const commands = {
  async executeCommand(commandId: string, ...args: unknown[]): Promise<unknown> {
    executedCommandsState.push({ args, command: commandId });
    const handler = commandHandlersState.get(commandId);
    return handler ? await handler(...args) : undefined;
  },
  registerCommand(commandId: string, handler: (...args: unknown[]) => unknown): MockDisposable {
    commandHandlersState.set(commandId, handler);
    return {
      dispose(): void {
        if (commandHandlersState.get(commandId) === handler) {
          commandHandlersState.delete(commandId);
        }
      },
    };
  },
};

// ---------------- Test Reset & Inspection API -----------------

/** Resets all mutable mock workspace, configuration, UI, command, and provider state. */
export function resetVscodeMock(): void {
  isWorkspaceTrustedState = true;
  workspaceFoldersState = undefined;
  openDocumentsState.length = 0;
  configValuesState.clear();
  commandHandlersState.clear();
  executedCommandsState.length = 0;
  outputChannelsState.length = 0;
  statusBarItemsState.length = 0;
  terminalsState.length = 0;
  shellPathState = process.platform === 'win32' ? 'pwsh.exe' : '/bin/bash';
  diagnosticCollectionsState.length = 0;
  watchersState.length = 0;
  errorMessagesState.length = 0;
  warningMessagesState.length = 0;
  quickPicksState.length = 0;
  decorationTypesState.length = 0;
  visibleEditorsState.length = 0;
  activeEditorState = undefined;
  activeColorThemeKindState = 2;
  nextDecorationId = 1;
  nextDialogChoiceState = undefined;
  for (const key of Object.keys(providerRegistryState) as (keyof MockProviderRegistry)[]) {
    providerRegistryState[key].length = 0;
  }
  openDocEmitter.dispose();
  changeDocEmitter.dispose();
  saveDocEmitter.dispose();
  closeDocEmitter.dispose();
  trustEmitter.dispose();
  foldersEmitter.dispose();
  configEmitter.dispose();
  willRenameFilesEmitter.dispose();
  activeEditorEmitter.dispose();
  visibleRangesEmitter.dispose();
  editorSelectionEmitter.dispose();
  openDocEmitter = buildEventEmitter<MockTextDocument>();
  changeDocEmitter = buildEventEmitter<MockTextDocumentChangeEvent>();
  saveDocEmitter = buildEventEmitter<MockTextDocument>();
  closeDocEmitter = buildEventEmitter<MockTextDocument>();
  trustEmitter = buildEventEmitter();
  foldersEmitter = buildEventEmitter();
  configEmitter = buildEventEmitter<MockConfigurationChangeEvent>();
  willRenameFilesEmitter = buildEventEmitter<MockFileWillRenameEvent>();
  activeEditorEmitter = buildEventEmitter<MockTextEditor | undefined>();
  visibleRangesEmitter = buildEventEmitter<MockTextEditorVisibleRangesChangeEvent>();
  editorSelectionEmitter = buildEventEmitter<MockTextEditorSelectionChangeEvent>();
}

/**
 * Replaces or merges `corex.*` configuration keys and optionally fires `onDidChangeConfiguration`.
 *
 * @param values          Map of full keys (`'corex.enable'`) or short keys (`'enable'`) to values.
 * @param isFiringEvent   Whether to emit `onDidChangeConfiguration` (`false` by default).
 */
export function setWorkspaceConfig(
  values: Readonly<Record<string, unknown>>,
  isFiringEvent = false
): void {
  applyMockConfigValues(values, isFiringEvent);
}

/**
 * Updates `workspace.isTrusted` and optionally fires `onDidGrantWorkspaceTrust`.
 *
 * @param isTrustedNext   New Workspace Trust boolean value.
 * @param isFiringGrant   Whether to fire `onDidGrantWorkspaceTrust` when `isTrustedNext` is `true`.
 */
export function setWorkspaceTrusted(isTrustedNext: boolean, isFiringGrant = false): void {
  isWorkspaceTrustedState = isTrustedNext;
  if (isTrustedNext && isFiringGrant) {
    trustEmitter.fire();
  }
}

/**
 * Sets `workspace.workspaceFolders` from filesystem directory paths and optionally fires change events.
 *
 * @param dirPaths        Workspace root directories (`undefined` for single-file / empty window).
 * @param isFiringEvent   Whether to emit `onDidChangeWorkspaceFolders`.
 */
export function setWorkspaceFolders(
  dirPaths: readonly string[] | undefined,
  isFiringEvent = false
): void {
  if (dirPaths === undefined) {
    workspaceFoldersState = undefined;
  } else {
    const folders: MockWorkspaceFolder[] = [];
    for (let i = 0; i < dirPaths.length; i += 1) {
      const folderPath = dirPaths[i];
      if (folderPath !== undefined) {
        folders.push({
          index: i,
          name: path.basename(folderPath) || folderPath,
          uri: createFileUri(folderPath),
        });
      }
    }
    workspaceFoldersState = folders;
  }
  if (isFiringEvent) {
    foldersEmitter.fire();
  }
}

/**
 * Creates a `MockTextDocument`, appends it to `workspace.textDocuments`, and fires `onDidOpenTextDocument`.
 *
 * @param options   Document path/URI, text, EOL mode, language ID, and initial version.
 */
export function openMockDocument(options: OpenMockDocumentOptions): MockTextDocument {
  const docUri =
    options.uri !== undefined
      ? parseMockUri(options.uri)
      : createFileUri(options.fsPath ?? path.resolve('mock.cx'));
  const document: MockTextDocument = {
    eol: options.eol ?? (options.text.includes('\r\n') ? EndOfLine.CRLF : EndOfLine.LF),
    getText(range?: MockRange): string {
      const fullText = documentBuffers.get(document) ?? '';
      if (range === undefined) {
        return fullText;
      }
      const lines = fullText.split(DOC_LINE_SPLIT_RX);
      const startLine = lines[range.start.line] ?? '';
      if (range.start.line === range.end.line) {
        return startLine.slice(range.start.character, range.end.character);
      }
      const selectedLines = [startLine.slice(range.start.character)];
      for (let lineIdx = range.start.line + 1; lineIdx < range.end.line; lineIdx += 1) {
        selectedLines.push(lines[lineIdx] ?? '');
      }
      selectedLines.push((lines[range.end.line] ?? '').slice(0, range.end.character));
      return selectedLines.join(document.eol === EndOfLine.CRLF ? '\r\n' : '\n');
    },
    languageId: options.languageId ?? 'corex',
    lineAt(line: number): MockTextLine {
      const lines = document.getText().split(DOC_LINE_SPLIT_RX);
      const clampedIdx = Math.max(0, Math.min(lines.length - 1, Math.trunc(line)));
      return { lineNumber: clampedIdx, text: lines[clampedIdx] ?? '' };
    },
    lineCount: options.text.split(DOC_LINE_SPLIT_RX).length,
    uri: docUri,
    version: options.version ?? 1,
  };
  documentBuffers.set(document, options.text);
  openDocumentsState.push(document);
  openDocEmitter.fire(document);
  return document;
}

/**
 * Fires `onDidSaveTextDocument` for `document`.
 *
 * @param document   Open mock document to save.
 */
export function saveMockDocument(document: MockTextDocument): void {
  saveDocEmitter.fire(document);
}

/**
 * Removes `document` from `workspace.textDocuments` and fires `onDidCloseTextDocument`.
 *
 * @param document   Open mock document to close.
 */
export function closeMockDocument(document: MockTextDocument): void {
  for (let i = 0; i < openDocumentsState.length; i += 1) {
    if (openDocumentsState[i] === document) {
      openDocumentsState.splice(i, 1);
      break;
    }
  }
  closeDocEmitter.fire(document);
}

/**
 * Creates a controllable `MockCancelTokenSource` (`{ cancel, token }`).
 *
 * @param isInitiallyCanceled   Whether `token.isCancellationRequested` starts `true`.
 */
export function createMockCancelToken(isInitiallyCanceled = false): MockCancelTokenSource {
  const cancelEmitter = buildEventEmitter();
  const token: MockCancellationToken = {
    isCancellationRequested: isInitiallyCanceled,
    onCancellationRequested(listener: () => void): MockDisposable {
      if (token.isCancellationRequested) {
        listener();
        return { dispose: () => undefined };
      }
      return cancelEmitter.event(listener);
    },
  };
  return {
    cancel(): void {
      if (!token.isCancellationRequested) {
        token.isCancellationRequested = true;
        cancelEmitter.fire();
      }
    },
    token,
  };
}

/**
 * Scripts the button label returned by the next `window.showErrorMessage` or `showWarningMessage` call.
 *
 * @param choice   Button label to resolve (or `undefined` to dismiss).
 */
export function setNextDialogChoice(choice: string | undefined): void {
  nextDialogChoiceState = choice;
}

/**
 * Opens a `MockTextEditor` for `document`, sets it as active, and fires `onDidChangeActiveTextEditor`.
 *
 * @param document        Open mock text document to display.
 * @param visibleRanges   Optional initial visible ranges (defaults to the entire document).
 */
export function openMockTextEditor(
  document: MockTextDocument,
  visibleRanges?: readonly MockRange[]
): MockTextEditor {
  const decorations = new Map<string, readonly MockRange[]>();
  const lastLine = Math.max(0, document.lineCount - 1);
  let currentSels: readonly MockSelection[] = [createSelection(0, 0, 0, 0)];
  const editor: MockTextEditor = {
    decorations,
    document,
    edit(callback: (editBuilder: MockTextEditorEdit) => void): Promise<boolean> {
      const queued: MockTextEdit[] = [];
      callback({
        replace(location: MockRange, value: string): void {
          queued.push(createTextEdit(location, value));
        },
      });
      const wsEdit = createWorkspaceEdit();
      wsEdit.set(document.uri, queued);
      return workspace.applyEdit(wsEdit);
    },
    getDecorations(decorationType: MockTextEditorDecorationType): readonly MockRange[] {
      return decorations.get(decorationType.key) ?? [];
    },
    get selection(): MockSelection {
      return currentSels[0] ?? createSelection(0, 0, 0, 0);
    },
    set selection(nextSel: MockSelection) {
      editor.selections = [nextSel];
    },
    get selections(): readonly MockSelection[] {
      return currentSels;
    },
    set selections(nextSels: readonly MockSelection[]) {
      currentSels = [...nextSels];
      editorSelectionEmitter.fire({ selections: currentSels, textEditor: editor });
    },
    setDecorations(
      decorationType: MockTextEditorDecorationType,
      ranges: readonly MockRange[]
    ): void {
      decorations.set(decorationType.key, [...ranges]);
    },
    visibleRanges: visibleRanges ?? [
      createRange(0, 0, lastLine, document.lineAt(lastLine).text.length),
    ],
  };
  visibleEditorsState.push(editor);
  activeEditorState = editor;
  activeEditorEmitter.fire(editor);
  return editor;
}

/**
 * Updates `editor.visibleRanges` and broadcasts `window.onDidChangeTextEditorVisibleRanges`.
 *
 * @param editor          Target mock editor.
 * @param visibleRanges   Replacement viewport line ranges.
 */
export function setMockEditorVisibleRanges(
  editor: MockTextEditor,
  visibleRanges: readonly MockRange[]
): void {
  editor.visibleRanges = [...visibleRanges];
  visibleRangesEmitter.fire({ textEditor: editor, visibleRanges: editor.visibleRanges });
}

/**
 * Sets `window.activeColorTheme.kind` (`1 = Light`, `2 = Dark`, `3 = HighContrast`, `4 = HighContrastLight`).
 *
 * @param kind   Target VS Code `ColorThemeKind` numeric value.
 */
export function setActiveColorThemeKind(kind: 1 | 2 | 3 | 4): void {
  activeColorThemeKindState = kind;
}

/**
 * Sets `vscode.env.shell` for cross-platform terminal shell-escaping verification.
 *
 * @param nextShellPath   Simulated default shell executable path.
 */
export function setMockShellPath(nextShellPath: string): void {
  shellPathState = nextShellPath;
}

/**
 * Fires `workspace.onWillRenameFiles` synchronously, awaits all `waitUntil` promises, and applies returned `WorkspaceEdit`s.
 *
 * @param files   Ordered `{ oldUri, newUri }` rename entries.
 * @param token   Optional cancellation token (`createMockCancelToken().token` by default).
 */
export async function fireWillRenameFiles(
  files: readonly MockFileWillRenameEntry[],
  token: MockCancellationToken = createMockCancelToken().token
): Promise<MockWorkspaceEdit[]> {
  const pending: PromiseLike<unknown>[] = [];
  let isDispatching = true;
  willRenameFilesEmitter.fire({
    files,
    token,
    waitUntil(thenable: PromiseLike<unknown>): void {
      if (!isDispatching) {
        throw new Error('FileWillRenameEvent.waitUntil must be called synchronously.');
      }
      pending.push(thenable);
    },
  });
  isDispatching = false;
  const applied: MockWorkspaceEdit[] = [];
  for (const resolved of await Promise.all(pending)) {
    if (
      typeof resolved === 'object' &&
      resolved !== null &&
      typeof (resolved as Partial<MockWorkspaceEdit>).entries === 'function'
    ) {
      const wsEdit = resolved as MockWorkspaceEdit;
      applied.push(wsEdit);
      await workspace.applyEdit(wsEdit);
    }
  }
  return applied;
}

/** Returns live references to recorded UI surfaces, providers, commands, and watchers. */
export function getMockState() {
  return {
    collections: diagnosticCollectionsState,
    commands: commandHandlersState,
    decorationTypes: decorationTypesState,
    editors: visibleEditorsState,
    errorMessages: errorMessagesState,
    executedCommands: executedCommandsState,
    outputChannels: outputChannelsState,
    providers: providerRegistryState,
    quickPicks: quickPicksState,
    statusBarItems: statusBarItemsState,
    terminals: terminalsState,
    warningMessages: warningMessagesState,
    watchers: watchersState,
  };
}

export {
  changeMockDocument as __changeMockDocument,
  closeMockDocument as __closeMockDocument,
  createMockCancelToken as __createMockCancelToken,
  getMockState as __getMockState,
  openMockDocument as __openMockDocument,
  resetVscodeMock as __resetVscodeMock,
  saveMockDocument as __saveMockDocument,
  setNextDialogChoice as __setNextDialogChoice,
  setWorkspaceConfig as __setWorkspaceConfig,
  setWorkspaceFolders as __setWorkspaceFolders,
  setWorkspaceTrusted as __setWorkspaceTrusted,
};
