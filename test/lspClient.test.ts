/**
 * Headless LSP & CLI Formatter Integration Tests – Live Stage-0 verification suite.
 *
 * Spawns the live `../corex/build/stage0/corex[.exe]` binary to verify end-to-end `corex lsp`
 * protocol negotiation, push/pull diagnostics, hover, definition, semantic tokens, completion,
 * inlay hints, hygienic rename, formatting, `--internal-core`, `runCorexFmtCli`, and extension
 * host Workspace Trust / lifecycle supervision (`src/extension.ts`).
 *
 * Terminates every spawned child process and removes temporary directories in `afterEach`.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExtensionContext } from 'vscode';
import { resolveCorexBinary } from '@/binary';
import {
  hasArrayProp,
  isJsonRpcRequestError,
  isRecord,
  isStr,
  LSP_SERVER_CANCELED,
  MAX_LSP_CONTENT_LENGTH,
  notifyTextDocument,
  requestTextDocument,
  runCorexFmtCli,
  startLspClient,
  stopLspClient,
} from '@/client';
import { invalidateConfigCache } from '@/config';
import { activate, deactivate } from '@/extension';
import type {
  LspClientSession,
  LspDiagnostic,
  LspDocumentDiagnosticReport,
  LspHover,
  LspLocation,
  LspPrepareRenameResult,
  LspPublishDiagnosticsParams,
  LspSemanticTokens,
  LspTextEdit,
  LspWorkspaceEdit,
} from '@/types';
import { disposeLogger } from '@/utils/logger';
import {
  changeMockDocument,
  Color,
  commands,
  createMockCancelToken,
  DiagnosticSeverity,
  DiagnosticTag,
  EndOfLine,
  fireWillRenameFiles,
  getMockState,
  openMockDocument,
  openMockTextEditor,
  Position,
  Range,
  resetVscodeMock,
  Selection,
  setActiveColorThemeKind,
  setMockEditorVisibleRanges,
  setMockShellPath,
  setNextDialogChoice,
  setWorkspaceConfig,
  setWorkspaceFolders,
  setWorkspaceTrusted,
  SnippetString,
  Uri,
} from './__mocks__/vscode';
import type {
  MockCodeAction,
  MockCodeLens,
  MockColor,
  MockColorInformation,
  MockColorPresentation,
  MockCompletionList,
  MockDiagnostic,
  MockDisposable,
  MockHover,
  MockLocation,
  MockMarkdownString,
  MockRange,
  MockSignatureHelp,
  MockTextDocument,
  MockTextEdit,
  MockUri,
  MockWorkspaceEdit,
} from './__mocks__/vscode';

// ---------------------------------------- TYPES ----------------------------------------

/** Structural shape of a registered `CodeActionsProvider` in `vscode` mock. */
interface CodeActionsProviderHandle {
  /** Queries quick-fix code actions overlapping `range` in `document`. */
  readonly provideCodeActions: (
    document: MockTextDocument,
    range: MockRange,
    context: { readonly diagnostics: readonly MockDiagnostic[] },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockCodeAction[] | null>;
}

/** Structural shape of a registered `DocumentFormattingEditProvider` in `vscode` mock. */
interface FormattingProviderHandle {
  /** Computes formatting text edits for `document`. */
  readonly provideDocumentFormattingEdits: (
    document: MockTextDocument,
    options: { readonly insertSpaces: boolean; readonly tabSize: number },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockTextEdit[] | null>;
}

/** Structural shape of a registered `HoverProvider` in `vscode` mock. */
interface HoverProviderHandle {
  /** Queries hover card contents at `position`. */
  readonly provideHover: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockHover | null>;
}

/** Structural shape of a registered `DefinitionProvider` in `vscode` mock. */
interface DefinitionProviderHandle {
  /** Queries definition location(s) at `position`. */
  readonly provideDefinition: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<unknown>;
}

/** Structural shape of a registered `CodeLensProvider` in `vscode` mock. */
interface CodeLensProviderHandle {
  /** Event fired when CodeLenses should be refreshed by the editor host. */
  readonly onDidChangeCodeLenses?: (listener: () => unknown) => MockDisposable;
  /** Queries inline test, benchmark, entrypoint, and trait `CodeLens` items for `document`. */
  readonly provideCodeLenses: (
    document: MockTextDocument,
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockCodeLens[] | null> | MockCodeLens[];
}

/** Structural shape of a registered `DocumentColorProvider` in `vscode` mock. */
interface ColorProviderHandle {
  /** Queries replacement color presentations for `(color, context)`. */
  readonly provideColorPresentations: (
    color: MockColor,
    context: { readonly document: MockTextDocument; readonly range: MockRange },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockColorPresentation[] | null>;
  /** Queries color swatches across `document`. */
  readonly provideDocumentColors: (
    document: MockTextDocument,
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockColorInformation[] | null>;
}

/** Structural shape of a registered `CompletionItemProvider` in `vscode` mock. */
interface CompletionProviderHandle {
  /** Queries completion items at `position` in `document`. */
  readonly provideCompletionItems: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown },
    context?: { readonly triggerCharacter?: string; readonly triggerKind: number }
  ) => Promise<MockCompletionList | null>;
}

/** Structural shape of a registered `DocumentSymbolProvider` in `vscode` mock. */
interface DocumentSymbolProviderHandle {
  /** Queries hierarchical document symbols for `document`. */
  readonly provideDocumentSymbols: (
    document: MockTextDocument,
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<readonly unknown[] | null>;
}

/** Structural shape of a registered `DocumentSemanticTokensProvider` in `vscode` mock. */
interface SemanticTokensProviderHandle {
  /** Queries full semantic tokens for `document`. */
  readonly provideDocumentSemanticTokens: (
    document: MockTextDocument,
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<{ readonly data: Uint32Array; readonly resultId?: string } | null>;
  /** Queries incremental semantic token delta edits for `document` from `previousResultId`. */
  readonly provideDocumentSemanticTokensEdits?: (
    document: MockTextDocument,
    previousResultId: string,
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<
    | { readonly data: Uint32Array; readonly resultId?: string }
    | { readonly edits: readonly unknown[]; readonly resultId?: string }
    | null
  >;
}

/** Structural shape of a registered `SignatureHelpProvider` in `vscode` mock. */
interface SignatureHelpProviderHandle {
  /** Queries call-site signature and active-parameter help at `position`. */
  readonly provideSignatureHelp: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockSignatureHelp | null>;
}

/** Structural shape of a registered `ReferenceProvider` in `vscode` mock. */
interface ReferenceProviderHandle {
  /** Queries symbol reference locations at `position` in `document`. */
  readonly provideReferences: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    context: { readonly includeDeclaration: boolean },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<readonly MockLocation[] | null>;
}

/** Structural shape of a registered `RenameProvider` in `vscode` mock. */
interface RenameProviderHandle {
  /** Validates rename target range and placeholder at `position`. */
  readonly prepareRename: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<{ readonly placeholder: string; readonly range: MockRange } | undefined>;
  /** Computes atomic workspace rename edits replacing target symbol with `newName`. */
  readonly provideRenameEdits: (
    document: MockTextDocument,
    position: { readonly character: number; readonly line: number },
    newName: string,
    token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
  ) => Promise<MockWorkspaceEdit | null>;
}

/** Absolute decoded LSP 3.17 semantic token entry unpacked from 5-int delta triples. */
interface DecodedSemanticToken {
  /** Token length in UTF-16 code units. */
  readonly length: number;
  /** Zero-based line index. */
  readonly line: number;
  /** Bitmask over `SEMANTIC_TOKEN_MODIFIERS`. */
  readonly modifiers: number;
  /** Zero-based UTF-16 starting column on `line`. */
  readonly startChar: number;
  /** Zero-based index into `SEMANTIC_TOKEN_TYPES`. */
  readonly tokenType: number;
}

/** Recorded JSON-RPC trace event captured via `onTrace`. */
interface CapturedTraceEntry {
  /** Traffic direction (`'send'` or `'receive'`). */
  readonly direction: 'send' | 'receive';
  /** Optional verbose JSON payload string. */
  readonly payload?: string;
  /** Concise trace header summary. */
  readonly summary: string;
}

// --------------------------------------- CONSTS ----------------------------------------

/** Extension repository root (`D:\GitHub\vscode-ext-corex`). */
const EXT_ROOT = path.resolve(import.meta.dirname, '..');

/** Sibling CoreX compiler repository root (`D:\GitHub\corex`). */
const COREX_ROOT = path.resolve(EXT_ROOT, '..', 'corex');

/** Canonical valid `.cx` module fixture exercising comments, contracts, calls, and locals. */
const VALID_MAIN_CX = [
  '// Verification sample module.',
  '',
  '// Computes the wrapping sum of two 32-bit signed integers.',
  '@no_alloc @no_panic',
  'pub fn add_pair(left_val: i32, right_val: i32): i32 {',
  '    return left_val +% right_val;',
  '}',
  '',
  '// Entry point combining paired sums.',
  'pub fn main(): i32 {',
  '    let total = add_pair(10, 21);',
  '    return add_pair(total, total);',
  '}',
  '',
].join('\n');

/** Invalid `.cx` module fixture containing a deliberate return-type mismatch (`str` vs `i32`). */
const INVALID_MAIN_CX = ['pub fn main(): i32 {', '    return "type_mismatch";', '}', ''].join('\n');

// -------------------------------------- INTERNALS --------------------------------------

/** Active `LspClientSession` handles spawned by the current test, drained in `afterEach`. */
const spawnedClients: LspClientSession[] = [];

/** Temporary directories created by the current test, removed in `afterEach`. */
const createdTempDirs: string[] = [];

/** Subscriptions pushed onto a mock `ExtensionContext` during `activate()`. */
const contextSubscriptions: MockDisposable[] = [];

/** Resolves the live Stage-0 `corex` binary via `COREX_LSP_BIN` or Tier 3 sibling discovery. */
function getLiveBinaryPath(): string {
  const res = resolveCorexBinary(process.env.COREX_LSP_BIN ?? '', {
    env: {},
    homeDir: path.resolve('/non-existent-home'),
    workspaceDirs: [EXT_ROOT],
  });
  expect(res.isFound).toBe(true);
  if (!res.isFound) {
    throw new Error('Stage-0 corex binary was not found under ../corex/build/stage0/.');
  }
  return res.binaryPath;
}

/** Creates an isolated temporary workspace directory registered for `afterEach` cleanup. */
async function makeTempWorkspace(): Promise<string> {
  const dirPath = await mkdtemp(path.join(tmpdir(), 'corex-lsp-test-'));
  createdTempDirs.push(dirPath);
  await writeFile(
    path.join(dirPath, 'corex.toml'),
    ['[package]', 'name = "lsp-verify"', 'version = "0.1.0"', 'edition = "2026"', ''].join('\n'),
    'utf8'
  );
  await mkdir(path.join(dirPath, 'src'), { recursive: true });
  return dirPath;
}

/** Creates a minimal `ExtensionContext` double backed by `contextSubscriptions`. */
function createMockExtensionContext(): ExtensionContext {
  return { subscriptions: contextSubscriptions } as unknown as ExtensionContext;
}

/**
 * Extracts plain or `MarkdownString` text from a mock status-bar tooltip.
 *
 * @param rawTooltip   Status-bar `tooltip` value (`string | MockMarkdownString | undefined`).
 */
function readTooltipValue(rawTooltip: string | MockMarkdownString | undefined): string {
  if (rawTooltip === undefined) {
    return '';
  }
  return typeof rawTooltip === 'string' ? rawTooltip : rawTooltip.value;
}

/**
 * Pauses for `delay` (ms) when polling asynchronous notifications or status transitions.
 *
 * @param delay   Sleep duration (ms).
 */
function sleep(delay: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delay);
  });
}

/**
 * Polls `predicate` every `20 ms` up to `timeout` (ms), throwing if not satisfied in time.
 *
 * @param predicate   Condition callback returning `true` when ready.
 * @param label       Diagnostic label included in timeout errors.
 * @param timeout     Maximum wait ceiling (ms; `25000` by default).
 */
async function waitUntil(predicate: () => boolean, label: string, timeout = 25_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

/**
 * Type guard checking `LspDocumentDiagnosticReport` payloads.
 *
 * @param value   Untrusted JSON-RPC response result.
 */
function isDiagnosticReport(value: unknown): value is LspDocumentDiagnosticReport {
  return isRecord(value) && (value.kind === 'full' || value.kind === 'unchanged');
}

/**
 * Type guard checking `LspHover` payloads.
 *
 * @param value   Untrusted JSON-RPC response result.
 */
function isHoverPayload(value: unknown): value is LspHover {
  return isRecord(value) && (isStr(value.contents) || isRecord(value.contents));
}

/**
 * Type guard checking `LspSemanticTokens` payloads.
 *
 * @param value   Untrusted JSON-RPC response result.
 */
function isSemanticTokensPayload(value: unknown): value is LspSemanticTokens {
  return hasArrayProp(value, 'data');
}

/**
 * Type guard checking `LspPrepareRenameResult` payloads.
 *
 * @param value   Untrusted JSON-RPC response result.
 */
function isPrepareRenamePayload(value: unknown): value is LspPrepareRenameResult {
  return isRecord(value) && isStr(value.placeholder) && isRecord(value.range);
}

/**
 * Type guard checking `LspWorkspaceEdit` payloads.
 *
 * @param value   Untrusted JSON-RPC response result.
 */
function isWorkspaceEditPayload(value: unknown): value is LspWorkspaceEdit {
  return isRecord(value) && isRecord(value.changes);
}

/**
 * Extracts the first file's text edits from a nullable `LspWorkspaceEdit` response.
 *
 * @param edit   Workspace edit returned by `textDocument/rename`, or `null`.
 */
function extractFirstFileEdits(edit: LspWorkspaceEdit | null): readonly LspTextEdit[] {
  if (edit?.changes === undefined) {
    return [];
  }
  return Object.values(edit.changes)[0] ?? [];
}

/**
 * Type guard checking `LspTextEdit[]` array payloads.
 *
 * @param value   Untrusted JSON-RPC response result.
 */
function isTextEditArray(value: unknown): value is readonly LspTextEdit[] {
  return Array.isArray(value);
}

/**
 * Returns `true` when `batches` contains a zero-error `publishDiagnostics` frame for `version`.
 *
 * @param batches   Recorded push diagnostic notifications.
 * @param version   Expected document version (`undefined` accepted if server omits `version`).
 */
function hasCleanDiagnosticsAtVersion(
  batches: readonly LspPublishDiagnosticsParams[],
  version: number
): boolean {
  for (const batch of batches) {
    if (
      (batch.version === undefined || batch.version === version) &&
      batch.diagnostics.length === 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` when `batches` at `version` contains at least one `severity === 1` error diagnostic.
 *
 * @param batches   Recorded push diagnostic notifications.
 * @param version   Minimum document version number.
 */
function hasErrorDiagnosticsAtVersion(
  batches: readonly LspPublishDiagnosticsParams[],
  version: number
): boolean {
  const latest = batches.at(-1);
  if (latest === undefined || (latest.version !== undefined && latest.version < version)) {
    return false;
  }
  for (const diag of latest.diagnostics) {
    if (diag.severity === 1) {
      return true;
    }
  }
  return false;
}

/**
 * Awaits the `publishDiagnostics` notification at `expectedVersion` routed through `registerResolver`.
 *
 * @param registerResolver   Hook installing the diagnostic callback.
 * @param expectedVersion    Target document version to resolve on.
 */
function waitNextBenchDiagnostic(
  registerResolver: (cb: ((params: LspPublishDiagnosticsParams) => void) | undefined) => void,
  expectedVersion: number
): Promise<LspPublishDiagnosticsParams> {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      registerResolver(undefined);
      reject(new Error(`Timed out waiting for push diagnostic v${expectedVersion}`));
    }, 3000);
    function handleFrame(params: LspPublishDiagnosticsParams): void {
      if (params.version !== undefined && params.version < expectedVersion) {
        registerResolver(handleFrame);
        return;
      }
      clearTimeout(timeoutId);
      resolve(params);
    }
    registerResolver(handleFrame);
  });
}

/**
 * Finds the first 0-based `(line, character)` of `ident` on a line containing `anchor` inside `text`.
 *
 * @param text     Full UTF-16 document text.
 * @param anchor   Line substring disambiguating the target site.
 * @param ident    Identifier token to point into.
 */
function findAnchoredPosition(
  text: string,
  anchor: string,
  ident: string
): { readonly character: number; readonly line: number } {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? '';
    if (lineText.includes(anchor) && lineText.includes(ident)) {
      return new Position(i, lineText.indexOf(ident) + 2);
    }
  }
  throw new Error(`Missing anchor "${anchor}" / "${ident}" in fixture.`);
}

/**
 * Finds the first `MockCodeAction` whose `title` contains `titleFragment`.
 *
 * @param actions         Candidate code actions returned by `provideCodeActions`.
 * @param titleFragment   Required substring inside `action.title`.
 */
function findActionByTitle(
  actions: readonly MockCodeAction[],
  titleFragment: string
): MockCodeAction | undefined {
  for (const action of actions) {
    if (action.title.includes(titleFragment)) {
      return action;
    }
  }
  return undefined;
}

/**
 * Finds the first wire `LspDiagnostic` whose `code` equals `expectedCode`.
 *
 * @param diagnostics    Wire diagnostics from `publishDiagnostics` or `textDocument/diagnostic`.
 * @param expectedCode   Exact bijective code string (e.g., `'W0122/ungrouped-numeric-literal'`).
 */
function findLspDiagByCode(
  diagnostics: readonly LspDiagnostic[],
  expectedCode: string
): LspDiagnostic | undefined {
  for (const diag of diagnostics) {
    if (diag.code === expectedCode) {
      return diag;
    }
  }
  return undefined;
}

/**
 * Finds the first `MockDiagnostic` whose `code` equals `expectedCode`.
 *
 * @param diagnostics    Mapped diagnostics from `MockDiagnosticCollection`.
 * @param expectedCode   Exact bijective code string (e.g., `'W0203/single-char-ident'`).
 */
function findMockDiagByCode(
  diagnostics: readonly MockDiagnostic[],
  expectedCode: string
): MockDiagnostic | undefined {
  for (const diag of diagnostics) {
    if (diag.code === expectedCode) {
      return diag;
    }
  }
  return undefined;
}

/**
 * Locates `needle` inside `sourceText` and returns its 0-based single-line `MockRange`.
 *
 * @param sourceText   Full `LF` or `CRLF` document text.
 * @param needle       Unique single-line substring to locate.
 */
function findSubstringRange(sourceText: string, needle: string): MockRange {
  const lines = sourceText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const col = (lines[i] ?? '').indexOf(needle);
    if (col !== -1) {
      return new Range(i, col, i, col + needle.length);
    }
  }
  throw new Error(`Missing substring ${JSON.stringify(needle)} in fixture.`);
}

/**
 * Unpacks a 5-integer-per-token delta-encoded LSP `SemanticTokens.data` buffer into absolute coordinates.
 *
 * @param rawData   Flat `[deltaLine, deltaStart, length, tokenType, modifiers, …]` buffer.
 */
function decodeSemanticTokens(rawData: ArrayLike<number>): DecodedSemanticToken[] {
  const decoded: DecodedSemanticToken[] = [];
  let curLine = 0;
  let curChar = 0;
  for (let i = 0; i + 4 < rawData.length; i += 5) {
    const deltaLine = rawData[i] ?? 0;
    const deltaStart = rawData[i + 1] ?? 0;
    if (deltaLine > 0) {
      curLine += deltaLine;
      curChar = deltaStart;
    } else {
      curChar += deltaStart;
    }
    decoded.push({
      length: rawData[i + 2] ?? 0,
      line: curLine,
      modifiers: rawData[i + 4] ?? 0,
      startChar: curChar,
      tokenType: rawData[i + 3] ?? 0,
    });
  }
  return decoded;
}

/**
 * Tests whether `modifiers` has bit `bitIndex` (`0..30`) set without bitwise operators.
 *
 * @param modifiers   Encoded semantic token modifier bitmask.
 * @param bitIndex    Zero-based modifier bit index (`8 = documentation`, `10 = mutable`).
 */
function hasSemanticModifierBit(modifiers: number, bitIndex: number): boolean {
  return Math.floor(modifiers / 2 ** bitIndex) % 2 === 1;
}

/**
 * Finds the decoded semantic token spanning `lexeme` on the first line matching `anchor`.
 *
 * @param tokens          Decoded semantic token list.
 * @param sourceText      Full document text.
 * @param anchor          Line substring identifying the target line.
 * @param lexeme          Exact token substring on that line.
 * @param expectedType    Optional `SEMANTIC_TOKEN_TYPES` index filter.
 */
function findDecodedSemanticToken(
  tokens: readonly DecodedSemanticToken[],
  sourceText: string,
  anchor: string,
  lexeme: string,
  expectedType?: number
): DecodedSemanticToken | undefined {
  const lines = sourceText.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx] ?? '';
    if (lineText.includes(anchor)) {
      const anchorPos = lineText.indexOf(anchor);
      const fromAnchor = lineText.indexOf(lexeme, anchorPos);
      const startChar = fromAnchor === -1 ? lineText.indexOf(lexeme) : fromAnchor;
      if (startChar !== -1) {
        const match = tokens.find(
          (tok) =>
            tok.line === lineIdx &&
            tok.startChar === startChar &&
            tok.length === lexeme.length &&
            (expectedType === undefined || tok.tokenType === expectedType)
        );
        if (match !== undefined) {
          return match;
        }
      }
    }
  }
  return undefined;
}

/**
 * Reads active mock diagnostics published for `mainDoc`.
 */
function readMainMockDiagnostics(mainDoc: MockTextDocument): readonly MockDiagnostic[] {
  const [firstCollection] = getMockState().collections;
  return firstCollection?.get(mainDoc.uri) ?? [];
}

/**
 * Verifies `ADR-27D` structured `/|` hover sections, clickable links, `SW-004` `<sub>` footer, and `.named_arg` `signatureHelp`.
 */
async function assertPhase114cStructuredHoverAndSigHelp(
  mainDoc: MockTextDocument,
  mainSource: string,
  hoverProvider: HoverProviderHandle,
  sigHelpProvider: SignatureHelpProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const parseRecordPos = findAnchoredPosition(
    mainSource,
    'pub unsafe fn parse_record',
    'parse_record'
  );
  const parseHover = await hoverProvider.provideHover(mainDoc, parseRecordPos, token);
  const parseHoverMd = (parseHover?.contents as MockMarkdownString | undefined)?.value || '';
  expect(parseHoverMd).toContain('fn parse_record[T: Copy, const ALIGN: usize](');
  expect(parseHoverMd).toContain('[`fs_sim.FsError.Overflow`](file:///');

  const secOrder = [
    '**Type Parameters**',
    '**Parameters**',
    '**Returns**',
    '**Errors**',
    '**None**',
    '**Safety**',
    '\n<sub><span style="color:var(--vscode-list-deemphasizedForeground);">',
  ];
  let prevIdx = -1;
  for (const secHeading of secOrder) {
    const nextIdx = parseHoverMd.indexOf(secHeading);
    expect(nextIdx, `Missing section ${secHeading} in hover:\n${parseHoverMd}`).toBeGreaterThan(
      prevIdx
    );
    prevIdx = nextIdx;
  }

  const expectedBullets = [
    '- `T` · Target decoded element type.',
    '- `ALIGN` · Guaranteed pointer alignment in bytes.',
    '- `input_buf` · Raw input slice without leading whitespace.',
    '- `mut_out` · Destination slot updated in place.',
    '- `radix_base` · Positional numeric base in `2..=36`.',
    '- Decoded element when a record header is present.',
    '`EmptyInput`](file:///',
    '`Io.PermissionDenied`](file:///',
    '`Overflow`](file:///',
    '- Header marker indicated an absent record.',
    '- Caller must uphold `ALIGN`-byte alignment invariants.',
    '**stack:**',
  ];
  for (const bullet of expectedBullets) {
    expect(parseHoverMd).toContain(bullet);
  }

  const namedArgCallPos = findAnchoredPosition(mainSource, 'radix_base=16_u32', 'radix_base');
  const namedArgHover = await hoverProvider.provideHover(mainDoc, namedArgCallPos, token);
  expect((namedArgHover?.contents as MockMarkdownString | undefined)?.value || '').toContain(
    'Positional numeric base in `2..=36`.'
  );
  const sigHelp = await sigHelpProvider.provideSignatureHelp(mainDoc, namedArgCallPos, token);
  const firstSigParams = sigHelp?.signatures[0]?.parameters;
  const hasRadixDoc = (firstSigParams || []).some((param) => {
    const docText =
      typeof param.documentation === 'string'
        ? param.documentation
        : param.documentation?.value || '';
    return docText.includes('Positional numeric base in `2..=36`.');
  });
  expect(hasRadixDoc).toBe(true);
}

/**
 * Verifies quiet `DR-33` `use` semantic tokens, bit-8 `documentation` overlays, and `[SymbolPath]` go-to-definition.
 */
async function assertPhase114cSemanticTokensAndNav(
  mainDoc: MockTextDocument,
  fsSimDoc: MockTextDocument,
  mainSource: string,
  semProvider: SemanticTokensProviderHandle,
  defProvider: DefinitionProviderHandle,
  hoverProvider: HoverProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<{ readonly character: number; readonly line: number }> {
  const semFull = await semProvider.provideDocumentSemanticTokens(mainDoc, token);
  expect(semFull).not.toBeNull();
  const decodedTokens = decodeSemanticTokens(semFull ? semFull.data : new Uint32Array());
  expect(decodedTokens.length).toBeGreaterThan(40);

  for (const tok of decodedTokens) {
    if (tok.line === 4 || tok.line === 5) {
      expect(tok.tokenType).not.toBe(18);
    }
  }
  expect(
    findDecodedSemanticToken(decodedTokens, mainSource, 'use ./codec & .CodecFlag;', 'codec', 0)
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(decodedTokens, mainSource, 'use ./codec & .CodecFlag;', 'CodecFlag', 3)
  ).toBeDefined();

  const requiredDocOverlays: readonly [string, string, number, boolean][] = [
    ['/| : T:', 'T', 5, false],
    ['/| : input_buf:', 'input_buf', 6, false],
    ['/| : mut_out:', 'mut_out', 6, true],
    ['/| ! Io.PermissionDenied:', 'PermissionDenied', 9, false],
    ['[./fs_sim.FsError]', 'FsError', 3, false],
    ['[`parse_record`]', 'parse_record', 10, false],
  ];
  for (const [anchor, lexeme, tokType, expectMut] of requiredDocOverlays) {
    const found = findDecodedSemanticToken(decodedTokens, mainSource, anchor, lexeme, tokType);
    expect(found, `Missing doc semantic token for ${lexeme} on ${anchor}`).toBeDefined();
    expect(hasSemanticModifierBit(found ? found.modifiers : 0, 8)).toBe(true);
    expect(hasSemanticModifierBit(found ? found.modifiers : 0, 10)).toBe(expectMut);
  }

  const headerFsErrPos = findAnchoredPosition(mainSource, '[./fs_sim.FsError]', 'FsError');
  const headerFsErrDef = (await defProvider.provideDefinition(mainDoc, headerFsErrPos, token)) as
    | readonly MockLocation[]
    | null;
  expect(headerFsErrDef?.[0]?.uri.toString()).toBe(fsSimDoc.uri.toString());
  expect(headerFsErrDef?.[0]?.range.start.line).toBe(15);
  expect(await hoverProvider.provideHover(mainDoc, headerFsErrPos, token)).not.toBeNull();

  const docPermDeniedPos = findAnchoredPosition(
    mainSource,
    '/| ! Io.PermissionDenied:',
    'PermissionDenied'
  );
  const docPermDeniedDef = (await defProvider.provideDefinition(
    mainDoc,
    docPermDeniedPos,
    token
  )) as readonly MockLocation[] | null;
  expect(docPermDeniedDef?.[0]?.uri.toString()).toBe(fsSimDoc.uri.toString());
  expect(docPermDeniedDef?.[0]?.range.start.line).toBe(8);

  return headerFsErrPos;
}

/**
 * Verifies bidirectional atomic `F2` `rename` across declarations, `.named_arg` call sites, and `/|` & `/#` docstrings.
 */
async function assertPhase114cBidirectionalRename(
  mainDoc: MockTextDocument,
  fsSimDoc: MockTextDocument,
  mainSource: string,
  renameProvider: RenameProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const docRadixPos = findAnchoredPosition(mainSource, '/| : radix_base:', 'radix_base');
  const prepRadix = await renameProvider.prepareRename(mainDoc, docRadixPos, token);
  expect(prepRadix?.placeholder).toBe('radix_base');
  const radixWsEdit = await renameProvider.provideRenameEdits(
    mainDoc,
    docRadixPos,
    'num_base',
    token
  );
  const radixFileEdits = radixWsEdit ? radixWsEdit.get(mainDoc.uri) : [];
  expect(radixFileEdits).toHaveLength(5);
  expect(radixFileEdits.map((ed) => ed.range.start.line)).toEqual([7, 15, 28, 33, 50]);
  for (const ed of radixFileEdits) {
    expect(ed.newText).toBe('num_base');
  }

  const docOverflowLinkPos = findAnchoredPosition(
    mainSource,
    '[fs_sim.FsError.Overflow]',
    'Overflow'
  );
  const prepOverflow = await renameProvider.prepareRename(mainDoc, docOverflowLinkPos, token);
  expect(prepOverflow?.placeholder).toBe('Overflow');
  const overflowWsEdit = await renameProvider.provideRenameEdits(
    mainDoc,
    docOverflowLinkPos,
    'MagnitudeOverflow',
    token
  );
  const fsSimEdits = overflowWsEdit ? overflowWsEdit.get(fsSimDoc.uri) : [];
  const mainOverflowEdits = overflowWsEdit ? overflowWsEdit.get(mainDoc.uri) : [];
  expect(fsSimEdits).toHaveLength(1);
  expect(fsSimEdits[0]?.range.start.line).toBe(22);
  expect(mainOverflowEdits.map((ed) => ed.range.start.line)).toEqual([9, 19, 34]);
}

/**
 * Verifies 1-keystroke `/|` snippet completions (`SnippetString` + `filterText`) and ` & .FileHandle` auto-import merging.
 */
async function assertPhase114cSnippetCompletionsAndAutoImport(
  mainDoc: MockTextDocument,
  mainSource: string,
  completionProvider: CompletionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const completionProbeText = [
    mainSource,
    '/| Completes structured contract tags and links.',
    '/|',
    '/| :',
    '/| =',
    '/| !',
    '/| ?',
    '/| u',
    '/| [',
    'pub unsafe fn draft_op[U: Copy](left_arg: U, right_arg: u32, /): U?!fs_sim.FsError {',
    '    _ = right_arg;',
    '    return .Ok(.Some(left_arg));',
    '}',
    '',
    'pub fn auto_import_probe(): FileHa {',
    '}',
    '',
  ].join('\n');
  changeMockDocument(mainDoc, completionProbeText);

  const probeLines = completionProbeText.split('\n');
  const colonLine = probeLines.indexOf('/| :');
  const [colonComp, retComp, bangComp, optComp, unsafeComp, linkComp] = await Promise.all([
    completionProvider.provideCompletionItems(mainDoc, new Position(colonLine, 4), token),
    completionProvider.provideCompletionItems(mainDoc, new Position(colonLine + 1, 4), token),
    completionProvider.provideCompletionItems(mainDoc, new Position(colonLine + 2, 4), token),
    completionProvider.provideCompletionItems(mainDoc, new Position(colonLine + 3, 4), token),
    completionProvider.provideCompletionItems(mainDoc, new Position(colonLine + 4, 4), token),
    completionProvider.provideCompletionItems(mainDoc, new Position(colonLine + 5, 4), token),
  ]);

  const colonItems = colonComp ? colonComp.items : [];
  const docAllParamsItem = colonItems.find((item) => item.label === 'Document all parameters');
  expect(
    colonItems.some((item) => item.label === ': U:' && item.insertText instanceof SnippetString)
  ).toBe(true);
  expect(
    colonItems.some(
      (item) => item.label === ': left_arg:' && item.insertText instanceof SnippetString
    )
  ).toBe(true);
  expect(docAllParamsItem?.insertText instanceof SnippetString).toBe(true);
  expect(docAllParamsItem?.filterText).toBe(':Document all parameters');

  expect(
    (retComp ? retComp.items : []).some(
      (item) =>
        item.label === '=' && item.filterText === '=' && item.insertText instanceof SnippetString
    )
  ).toBe(true);

  const bangItems = bangComp ? bangComp.items : [];
  const docAllErrsItem = bangItems.find((item) => item.label === 'Document all error variants');
  expect(
    bangItems.some(
      (item) => item.label === '! Io.PermissionDenied:' && item.insertText instanceof SnippetString
    )
  ).toBe(true);
  expect(docAllErrsItem?.insertText instanceof SnippetString).toBe(true);
  expect(docAllErrsItem?.filterText).toBe('!Document all error variants');

  expect(
    (optComp ? optComp.items : []).some(
      (item) => item.label === '?' && item.insertText instanceof SnippetString
    )
  ).toBe(true);
  expect(
    (unsafeComp ? unsafeComp.items : []).some(
      (item) => item.label === 'unsafe:' && item.insertText instanceof SnippetString
    )
  ).toBe(true);
  expect(
    (linkComp ? linkComp.items : []).some(
      (item) =>
        item.label === 'parse_record' &&
        typeof item.insertText === 'string' &&
        item.insertText.endsWith(']')
    )
  ).toBe(true);

  const autoImportLine = probeLines.findIndex((ln) =>
    ln.startsWith('pub fn auto_import_probe(): FileHa')
  );
  const autoImportComp = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(autoImportLine, 'pub fn auto_import_probe(): FileHa'.length),
    token
  );
  const fileHandleComp = (autoImportComp ? autoImportComp.items : []).find(
    (item) => item.label === 'FileHandle'
  );
  expect(fileHandleComp).toBeDefined();
  expect(fileHandleComp?.additionalTextEdits?.[0]?.newText).toBe(' & .FileHandle');
  expect(fileHandleComp?.additionalTextEdits?.[0]?.range.start.line).toBe(5);
}

/**
 * Verifies `W0420`/`W0415` omit `DiagnosticTag.Unnecessary` and incremental ranged `didChange` recovers cleanly.
 */
async function assertPhase114cDocLintsAndRangedBreakRestore(
  mainDoc: MockTextDocument,
  mainSource: string,
  headerFsErrPos: { readonly character: number; readonly line: number },
  semProvider: SemanticTokensProviderHandle,
  hoverProvider: HoverProviderHandle,
  defProvider: DefinitionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const lintCheckText = [
    mainSource,
    '/| Missing safety section and typo param.',
    '/|',
    '/| : val_tyop: Typo parameter name.',
    'pub unsafe fn needs_safety_doc(val_input: u32, /): u32 => val_input;',
    '',
  ].join('\n');
  changeMockDocument(mainDoc, lintCheckText);
  await waitUntil(() => {
    const diags = readMainMockDiagnostics(mainDoc);
    return (
      findMockDiagByCode(diags, 'W0420/missing-unsafe-doc') !== undefined &&
      findMockDiagByCode(diags, 'W0415/unknown-doc-param') !== undefined
    );
  }, 'W0420 and W0415 docstring warnings without Unnecessary dimming tag');
  const docLintDiags = readMainMockDiagnostics(mainDoc);
  expect(findMockDiagByCode(docLintDiags, 'W0420/missing-unsafe-doc')?.tags).toBeUndefined();
  expect(findMockDiagByCode(docLintDiags, 'W0415/unknown-doc-param')?.tags).toBeUndefined();

  changeMockDocument(mainDoc, mainSource);
  await waitUntil(
    () => readMainMockDiagnostics(mainDoc).length === 0,
    'clean diagnostics before ranged Phase 11.4c break/restore'
  );
  const baselineSem = await semProvider.provideDocumentSemanticTokens(mainDoc, token);
  expect(baselineSem?.resultId).toBeTypeOf('string');

  const sigBreakRange = findSubstringRange(mainSource, '): T?!fs_sim.FsError {');
  changeMockDocument(
    mainDoc,
    '): {',
    new Range(
      sigBreakRange.start.line,
      sigBreakRange.start.character,
      sigBreakRange.end.line,
      sigBreakRange.end.character
    )
  );
  await waitUntil(
    () =>
      readMainMockDiagnostics(mainDoc).some((diag) => diag.severity === DiagnosticSeverity.Error),
    'error diagnostics after ranged mid-signature break'
  );

  const [deltaDuringBreak, hoverDuringBreak, defDuringBreak] = await Promise.all([
    semProvider.provideDocumentSemanticTokensEdits?.(
      mainDoc,
      baselineSem ? baselineSem.resultId || '' : '',
      token
    ),
    hoverProvider.provideHover(mainDoc, headerFsErrPos, token),
    defProvider.provideDefinition(mainDoc, headerFsErrPos, token),
  ]);
  expect(deltaDuringBreak).not.toBeNull();
  expect(hoverDuringBreak).not.toBeNull();
  expect(defDuringBreak).not.toBeNull();

  changeMockDocument(
    mainDoc,
    '): T?!fs_sim.FsError {',
    new Range(
      sigBreakRange.start.line,
      sigBreakRange.start.character,
      sigBreakRange.start.line,
      sigBreakRange.start.character + '): {'.length
    )
  );
  expect(mainDoc.getText()).toBe(mainSource);
  await waitUntil(
    () => readMainMockDiagnostics(mainDoc).length === 0,
    '0 diagnostics after ranged mid-signature restore'
  );
}

/**
 * Asserts zero `operator` (`18`) semantic tokens appear on any line in `targetLines`.
 */
function assertNoOperatorSemanticTokensOnLines(
  decoded: readonly DecodedSemanticToken[],
  targetLines: readonly number[]
): void {
  for (const tok of decoded) {
    if (targetLines.includes(tok.line)) {
      expect(tok.tokenType).not.toBe(18);
    }
  }
}

/**
 * Requests hover Markdown at `anchor` / `lexeme` from a raw `LspClientSession`.
 */
async function fetchCorpusHoverMarkdown(
  session: LspClientSession,
  uri: string,
  text: string,
  anchor: string,
  lexeme: string
): Promise<string> {
  const pos = findAnchoredPosition(text, anchor, lexeme);
  const hover = await requestTextDocument(session, 'hover', uri, { position: pos }, isHoverPayload);
  if (!hover) {
    return '';
  }
  return isStr(hover.contents) ? hover.contents : hover.contents.value;
}

/**
 * Verifies Phase 11.4c diagnostics, quiet `DR-33` `use` tokens, and `**Safety**` hover for one real corpus `.cx` module.
 */
async function assertCorpusEntryPhase114c(
  session: LspClientSession,
  entry: { readonly relLabel: string; readonly text: string; readonly uri: string }
): Promise<void> {
  const diagReport = await requestTextDocument(
    session,
    'diagnostic',
    entry.uri,
    {},
    isDiagnosticReport
  );
  expect(diagReport?.kind, `${entry.relLabel} diagnostic kind`).toBe('full');
  if (diagReport?.kind === 'full') {
    expect(diagReport.items, `${entry.relLabel} expected 0 diagnostics`).toEqual([]);
  }

  const semTokens = await requestTextDocument(
    session,
    'semanticTokens/full',
    entry.uri,
    {},
    isSemanticTokensPayload
  );
  const rawData = semTokens ? semTokens.data : [];
  expect(
    rawData.length > 100 && rawData.length % 5 === 0,
    `${entry.relLabel} expected non-empty 5-tuple semantic tokens`
  ).toBe(true);

  const decoded = decodeSemanticTokens(rawData);
  if (entry.relLabel === 'stdlib/cx/lib.cx') {
    const colLine = findSubstringRange(entry.text, 'pub use ./col & .{Map, Set, Vec};').start.line;
    const strLine = findSubstringRange(entry.text, 'pub use ./str & .String;').start.line;
    assertNoOperatorSemanticTokensOnLines(decoded, [colLine, strLine]);
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'pub use ./col & .{Map, Set, Vec};', 'col', 0)
    ).toBeDefined();
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'pub use ./str & .String;', 'String', 2)
    ).toBeDefined();
  } else if (entry.relLabel === 'stdlib/cx/cli.cx') {
    const fsLine = findSubstringRange(entry.text, 'use ./fs.FsError;').start.line;
    const strLine = findSubstringRange(entry.text, 'use ./str & .String;').start.line;
    assertNoOperatorSemanticTokensOnLines(decoded, [fsLine, strLine]);
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'use ./fs.FsError;', 'FsError', 2)
    ).toBeDefined();
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'use ./str & .String;', 'String', 2)
    ).toBeDefined();
  } else if (entry.relLabel === 'stdlib/cx/serde.cx') {
    const serdeHoverMd = await fetchCorpusHoverMarkdown(
      session,
      entry.uri,
      entry.text,
      'pub unsafe fn from_raw(ctx: *mut opaque, vtable: *SerializerVTable',
      'from_raw'
    );
    expect(serdeHoverMd).toContain('**Safety**');
    expect(serdeHoverMd).toContain('`vtable` must be non-null');
  } else if (entry.relLabel === 'core/mem.cx') {
    const memHoverMd = await fetchCorpusHoverMarkdown(
      session,
      entry.uri,
      entry.text,
      'pub unsafe fn write_volatile_u64(',
      'write_volatile_u64'
    );
    expect(memHoverMd).toContain('**Safety**');
    expect(memHoverMd).toContain('`reg_ptr` must be 8-byte aligned');
    expect(memHoverMd).toContain('**caps:** `[unsafe_op]`');
    expect(memHoverMd).toContain('**stack:**');
  }
}

/**
 * Asserts that `actions` includes a Quick Fix matching `titleFragment`, `isPreferred`, `expectedCode`, and `expectedText`.
 *
 * @param actions         Candidate Quick Fix actions.
 * @param docUri          Target `MockUri` edited by the Quick Fix.
 * @param titleFragment   Unique substring identifying the action title.
 * @param isPreferred     Expected `isPreferred` flag (`true` for `MachineApplicable`).
 * @param expectedCode    Expected bijective `W0xxx/slug` diagnostic code.
 * @param expectedText    Expected `newText` replacement string.
 */
function assertPrimaryQuickFix(
  actions: readonly MockCodeAction[],
  docUri: MockUri,
  titleFragment: string,
  isPreferred: boolean,
  expectedCode: string,
  expectedText: string
): void {
  const matched = findActionByTitle(actions, titleFragment);
  expect(matched).toBeDefined();
  if (matched === undefined) {
    return;
  }
  expect(matched.isPreferred).toBe(isPreferred);
  expect(matched.title.endsWith('(unsafe fix)')).toBe(!isPreferred);
  expect(matched.diagnostics?.[0]?.code).toBe(expectedCode);
  expect(matched.edit?.get(docUri)[0]?.newText).toBe(expectedText);
}

/**
 * Collects completion label strings returned by `completionProvider` at `(lineIdx, charIdx)`.
 *
 * @param mainDoc              Target mock document.
 * @param completionProvider   Registered completion provider handle.
 * @param lineIdx              Zero-based cursor line.
 * @param charIdx              Zero-based cursor column.
 * @param token                Mock cancellation token.
 */
async function collectCompletionLabelsAt(
  mainDoc: MockTextDocument,
  completionProvider: CompletionProviderHandle,
  lineIdx: number,
  charIdx: number,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<ReadonlySet<string>> {
  const list = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(lineIdx, charIdx),
    token
  );
  const labels = new Set<string>();
  const items = list ? list.items : [];
  for (const item of items) {
    labels.add(item.label);
  }
  return labels;
}

/**
 * Verifies `SEM_TOK_STRUCT` (`2`) on `@constructor Path` call sites and `/` & `/=` hover + go-to-definition.
 */
async function assertPhase114fSemTokensHoverAndDef(
  mainDoc: MockTextDocument,
  std09Source: string,
  semProvider: SemanticTokensProviderHandle,
  hoverProvider: HoverProviderHandle,
  defProvider: DefinitionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const semFull = await semProvider.provideDocumentSemanticTokens(mainDoc, token);
  expect(semFull).not.toBeNull();
  const decodedSem = decodeSemanticTokens(semFull ? semFull.data : new Uint32Array());
  for (const anchor of [
    'Path("src")',
    'path.Path("stdlib")',
    'cx.path.Path("core")',
    'Path("pkg")',
  ]) {
    expect(
      findDecodedSemanticToken(decodedSem, std09Source, anchor, 'Path', 2),
      `Expected SEM_TOK_STRUCT (2) on Path at ${anchor}`
    ).toBeDefined();
  }

  const firstSlashRange = findSubstringRange(std09Source, 'Path("src") / "mir"');
  const firstSlashPos = new Position(
    firstSlashRange.start.line,
    firstSlashRange.start.character + 'Path("src") '.length
  );
  const secondSlashPos = findSubstringRange(std09Source, '/ "sast.cx"').start;
  const slashEqRange = findSubstringRange(std09Source, 'acc /= "lib.cx"');
  const slashEqPos = new Position(
    slashEqRange.start.line,
    slashEqRange.start.character + 'acc '.length
  );

  const [joinHover, joinOwnedHover, pushHover, joinDef, joinOwnedDef, pushDef] = await Promise.all([
    hoverProvider.provideHover(mainDoc, firstSlashPos, token),
    hoverProvider.provideHover(mainDoc, secondSlashPos, token),
    hoverProvider.provideHover(mainDoc, slashEqPos, token),
    defProvider.provideDefinition(mainDoc, firstSlashPos, token),
    defProvider.provideDefinition(mainDoc, secondSlashPos, token),
    defProvider.provideDefinition(mainDoc, slashEqPos, token),
  ]);

  expect((joinHover?.contents as MockMarkdownString | undefined)?.value || '').toContain('fn join');
  expect((joinOwnedHover?.contents as MockMarkdownString | undefined)?.value || '').toContain(
    'fn join_owned'
  );
  expect((pushHover?.contents as MockMarkdownString | undefined)?.value || '').toContain('fn push');
  for (const rawDef of [joinDef, joinOwnedDef, pushDef]) {
    const defList = rawDef as readonly MockLocation[] | null;
    expect(defList?.[0]?.uri.toString() || '').toContain('stdlib/cx/path.cx');
  }
}

/**
 * Verifies cross-file `Path.` / `Path("src").` completions and `E0405` `"src" / "main.cx"` quick-fix `CodeAction`.
 */
async function assertPhase114fCompletionsAndQuickFix(
  mainDoc: MockTextDocument,
  std09Source: string,
  completionProvider: CompletionProviderHandle,
  codeActionsProvider: CodeActionsProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const staticCompText = [
    std09Source,
    'pub fn probe_static_comp() {',
    '    let res = Path.',
    '}',
    '',
  ].join('\n');
  changeMockDocument(mainDoc, staticCompText);
  const staticLabels = await collectCompletionLabelsAt(
    mainDoc,
    completionProvider,
    staticCompText.split('\n').indexOf('    let res = Path.'),
    '    let res = Path.'.length,
    token
  );
  expect(staticLabels.has('cwd')).toBe(true);
  expect(staticLabels.has('from_file_uri')).toBe(true);
  expect(staticLabels.has('Path')).toBe(false);

  const instCompText = [
    std09Source,
    'pub fn probe_inst_comp() {',
    '    let res = Path("src").',
    '}',
    '',
  ].join('\n');
  changeMockDocument(mainDoc, instCompText);
  const instLabels = await collectCompletionLabelsAt(
    mainDoc,
    completionProvider,
    instCompText.split('\n').indexOf('    let res = Path("src").'),
    '    let res = Path("src").'.length,
    token
  );
  expect(instLabels.has('join_beneath')).toBe(true);
  expect(instLabels.has('read_text')).toBe(true);

  const e0405Source = [
    '/# Phase 11.4f (`STD-09`) `E0405` Quick-Fix Probe',
    '',
    'use cx/path.Path;',
    '',
    '/| Triggers `E0405` on `"src" / "main.cx"`.',
    'pub fn bad_raw_str_slash(): usize {',
    '    let joined = "src" / "main.cx";',
    '    return joined.len();',
    '}',
    '',
  ].join('\n');
  changeMockDocument(mainDoc, e0405Source);
  await waitUntil(
    () => findMockDiagByCode(readMainMockDiagnostics(mainDoc), 'E0405') !== undefined,
    'E0405 diagnostic on "src" / "main.cx"'
  );

  const e0405Actions = await codeActionsProvider.provideCodeActions(
    mainDoc,
    new Range(0, 0, 9, 0),
    { diagnostics: readMainMockDiagnostics(mainDoc) },
    token
  );
  const actionsList = e0405Actions || [];
  let hasPathWrapQuickFix = false;
  for (const action of actionsList) {
    const edits = action.edit ? action.edit.get(mainDoc.uri) : [];
    for (const textEdit of edits) {
      if (textEdit.newText.includes('Path("src")')) {
        expect(action.isPreferred).toBe(true);
        hasPathWrapQuickFix = true;
      }
    }
  }
  expect(hasPathWrapQuickFix).toBe(true);
}

/**
 * Verifies zero diagnostics on real `stdlib/cx/{path,diff,encoding,uri}.cx` via a live `--internal-core` LSP session.
 */
async function assertPhase114fStdlibCorpusClean(): Promise<void> {
  const std09RelPaths = [
    ['stdlib', 'cx', 'path.cx'],
    ['stdlib', 'cx', 'diff.cx'],
    ['stdlib', 'cx', 'encoding.cx'],
    ['stdlib', 'cx', 'uri.cx'],
  ] as const;
  const std09Files = await Promise.all(
    std09RelPaths.map(async (segments) => {
      const filePath = path.resolve(COREX_ROOT, ...segments);
      const text = await readFile(filePath, 'utf8');
      return { relLabel: segments.join('/'), text, uri: Uri.file(filePath).toString() };
    })
  );

  const protocolErrors: string[] = [];
  const corpusSession = await startLspClient({
    binaryPath: getLiveBinaryPath(),
    cwd: COREX_ROOT,
    isInternalCore: true,
    onProtocolError: (summary) => {
      protocolErrors.push(summary);
    },
    workspaceFolders: [{ name: 'corex', uri: Uri.file(COREX_ROOT).toString() }],
  });
  spawnedClients.push(corpusSession);

  for (const entry of std09Files) {
    notifyTextDocument(corpusSession, 'didOpen', entry.uri, {
      languageId: 'corex',
      text: entry.text,
      version: 1,
    });
  }
  for (const entry of std09Files) {
    const report = await requestTextDocument(
      corpusSession,
      'diagnostic',
      entry.uri,
      {},
      isDiagnosticReport
    );
    expect(report?.kind, `${entry.relLabel} diagnostic kind`).toBe('full');
    if (report?.kind === 'full') {
      expect(report.items, `${entry.relLabel} expected 0 diagnostics`).toEqual([]);
    }
  }
  expect(protocolErrors).toEqual([]);
  await stopLspClient(corpusSession);
}

/**
 * Applies `semanticTokens/full/delta` splices onto `previousData` and returns the updated buffer.
 */
function applySemanticTokensDeltaEdits(
  previousData: readonly number[] | Uint32Array,
  deltaResult: {
    readonly data?: readonly number[] | Uint32Array;
    readonly edits?: readonly unknown[];
    readonly resultId?: string;
  } | null
): Uint32Array {
  if (deltaResult === null) {
    throw new Error('Expected non-null semanticTokens/full/delta response.');
  }
  if (deltaResult.data !== undefined) {
    return new Uint32Array(deltaResult.data);
  }
  const working = [...previousData];
  const rawEdits = (deltaResult.edits ?? []) as readonly {
    readonly data?: readonly number[] | Uint32Array;
    readonly deleteCount: number;
    readonly start: number;
  }[];
  const ordered = rawEdits.toSorted((left, right) => right.start - left.start);
  for (const edit of ordered) {
    const insertValues = edit.data === undefined ? [] : [...edit.data];
    working.splice(edit.start, edit.deleteCount, ...insertValues);
  }
  return new Uint32Array(working);
}

/**
 * Verifies custom (`SEM_TOK_METHOD` `11`) vs primitive (`SEM_TOK_OPERATOR` `18` / non-method) operator tokens in `main.cx`.
 */
function verifyPhase114gLocalOperatorClassification(
  decoded: readonly DecodedSemanticToken[],
  text: string
): void {
  const customMethodExpectations: readonly (readonly [string, string])[] = [
    ['FlagMask { bits: 1_u32 } | FlagMask { bits: 2_u32 }', '|'],
    ['mask_acc |= FlagMask { bits: 4_u32 }', '|='],
    ['ring_buf[1_usize] =', '['],
    ['ring_buf[1_usize] =', ']'],
    ['ring_buf[0_usize] +', '['],
    ['ring_buf[0_usize] +', ']'],
  ];
  for (const [anchor, lexeme] of customMethodExpectations) {
    expect(
      findDecodedSemanticToken(decoded, text, anchor, lexeme, 11),
      `Expected SEM_TOK_METHOD (11) on '${lexeme}' at '${anchor}'`
    ).toBeDefined();
  }

  expect(
    findDecodedSemanticToken(decoded, text, '(1_u32 | 2_u32)', '|', 18),
    'Expected SEM_TOK_OPERATOR (18) on primitive bitwise |'
  ).toBeDefined();

  const primitiveNonMethodSites: readonly (readonly [string, string])[] = [
    ['delta_in + 10_i32 - 2_i32', '+'],
    ['10_i32 - 2_i32', '-'],
    ['20_u32 / 4_u32', '/'],
    ['prim_quot /= 2_u32;', '/='],
    ['prim_bits |= 8_u32;', '|='],
    ['prim_slice[0_usize]', '['],
    ['prim_slice[0_usize]', ']'],
  ];
  for (const [anchor, lexeme] of primitiveNonMethodSites) {
    const anyTok = findDecodedSemanticToken(decoded, text, anchor, lexeme);
    expect(anyTok?.tokenType, `Primitive '${lexeme}' must never emit SEM_TOK_METHOD (11)`).not.toBe(
      11
    );
    if (anyTok !== undefined) {
      expect(anyTok.tokenType).toBe(18);
    }
  }
}

/**
 * Asserts custom `|`, `|=`, and `subscript` `[]` emit `SEM_TOK_METHOD` (`11`) across full & delta tokens.
 */
async function assertPhase114gCustomOperatorTokensAndDelta(
  mainDoc: MockTextDocument,
  mainSource: string,
  semProvider: SemanticTokensProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const fullSem = await semProvider.provideDocumentSemanticTokens(mainDoc, token);
  expect(fullSem).not.toBeNull();
  const baseData = fullSem ? fullSem.data : new Uint32Array();
  const baseResultId = fullSem?.resultId ?? '';
  expect(baseResultId.length).toBeGreaterThan(0);
  verifyPhase114gLocalOperatorClassification(decodeSemanticTokens(baseData), mainSource);

  const prefixComment = '// Incremental delta shift probe:\n';
  changeMockDocument(mainDoc, prefixComment, new Range(0, 0, 0, 0));
  const shiftedSource = `${prefixComment}${mainSource}`;
  await waitUntil(
    () => readMainMockDiagnostics(mainDoc).length === 0,
    'clean diagnostics after delta prefix comment insert'
  );
  const deltaResp =
    (await semProvider.provideDocumentSemanticTokensEdits?.(mainDoc, baseResultId, token)) ?? null;
  const patchedData = applySemanticTokensDeltaEdits(baseData, deltaResp);
  verifyPhase114gLocalOperatorClassification(decodeSemanticTokens(patchedData), shiftedSource);

  changeMockDocument(mainDoc, '', new Range(0, 0, 1, 0));
  expect(mainDoc.getText()).toBe(mainSource);
  await waitUntil(
    () => readMainMockDiagnostics(mainDoc).length === 0,
    'clean diagnostics after removing delta prefix comment'
  );
}

/**
 * Verifies `Ctrl+Space` inside `@my_attr(…)` suggests remaining schema fields with types, defaults, and `/|` docs.
 */
async function assertPhase114gAttrKeyCompletion(
  mainDoc: MockTextDocument,
  mainSource: string,
  completionProvider: CompletionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const attrTarget = '@my_attr(max_retries=5_u32, span_tag="alpha")';
  const attrReplacement = '@my_attr(max_retries=5_u32, )';
  const attrRange = findSubstringRange(mainSource, attrTarget);
  changeMockDocument(mainDoc, attrReplacement, attrRange);
  const compList = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(
      attrRange.start.line,
      attrRange.start.character + '@my_attr(max_retries=5_u32, '.length
    ),
    token
  );
  const compItems = compList?.items ?? [];
  const spanTagItem = compItems.find((item) => item.label === 'span_tag');
  const strictCheckItem = compItems.find((item) => item.label === 'strict_check');
  expect(compItems.some((item) => item.label === 'max_retries')).toBe(false);
  expect(spanTagItem).toBeDefined();
  expect(spanTagItem?.detail).toContain('str = "core"');
  expect(spanTagItem?.insertText).toEqual(new SnippetString('span_tag=$0'));
  const spanDoc = spanTagItem?.documentation;
  const spanDocText = typeof spanDoc === 'string' ? spanDoc : (spanDoc?.value ?? '');
  expect(spanDocText).toContain('Telemetry span tag attached to traces.');
  expect(strictCheckItem?.detail).toContain('bool = false');
  expect(strictCheckItem?.insertText).toEqual(new SnippetString('strict_check=$0'));

  changeMockDocument(
    mainDoc,
    attrTarget,
    new Range(
      attrRange.start.line,
      attrRange.start.character,
      attrRange.start.line,
      attrRange.start.character + attrReplacement.length
    )
  );
  expect(mainDoc.getText()).toBe(mainSource);
  await waitUntil(
    () => readMainMockDiagnostics(mainDoc).length === 0,
    'clean diagnostics after restoring @my_attr completion probe'
  );
}

/**
 * Verifies `@my_attr(key=…)` hover, `F12` definition, references, `Ctrl+Space` completion, and `F2` rename.
 */
async function assertPhase114gAttrKeyIntelliSense(
  mainDoc: MockTextDocument,
  schemaDoc: MockTextDocument,
  mainSource: string,
  schemaSource: string,
  hoverProvider: HoverProviderHandle,
  defProvider: DefinitionProviderHandle,
  refProvider: ReferenceProviderHandle,
  completionProvider: CompletionProviderHandle,
  renameProvider: RenameProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const retriesArgPos = findAnchoredPosition(
    mainSource,
    '@my_attr(max_retries=5_u32',
    'max_retries'
  );
  const schemaFieldLine = findSubstringRange(schemaSource, 'pub max_retries: u32 = 3_u32,').start
    .line;

  const [keyHover, keyDef, refsWithDecl, refsNoDecl, prepRename, renameWsEdit] = await Promise.all([
    hoverProvider.provideHover(mainDoc, retriesArgPos, token),
    defProvider.provideDefinition(mainDoc, retriesArgPos, token),
    refProvider.provideReferences(mainDoc, retriesArgPos, { includeDeclaration: true }, token),
    refProvider.provideReferences(mainDoc, retriesArgPos, { includeDeclaration: false }, token),
    renameProvider.prepareRename(mainDoc, retriesArgPos, token),
    renameProvider.provideRenameEdits(mainDoc, retriesArgPos, 'retry_limit', token),
  ]);

  const hoverMd = (keyHover?.contents as MockMarkdownString | undefined)?.value ?? '';
  expect(hoverMd).toContain('MyAttr');
  expect(hoverMd).toContain('pub max_retries: u32 = 3_u32');
  expect(hoverMd).toContain('Maximum retry attempts before aborting the operation.');

  const defLocations = keyDef as readonly MockLocation[] | null;
  expect(defLocations?.[0]?.uri.toString()).toBe(schemaDoc.uri.toString());
  expect(defLocations?.[0]?.range.start.line).toBe(schemaFieldLine);

  expect(refsWithDecl).toHaveLength(3);
  const allRefLocs = refsWithDecl ?? [];
  expect(
    allRefLocs.some(
      (loc) =>
        loc.uri.toString() === schemaDoc.uri.toString() && loc.range.start.line === schemaFieldLine
    )
  ).toBe(true);
  expect(refsNoDecl).toHaveLength(2);
  for (const callRef of refsNoDecl ?? []) {
    expect(callRef.uri.toString()).toBe(mainDoc.uri.toString());
  }

  expect(prepRename?.placeholder).toBe('max_retries');
  const schemaRenameEdits = renameWsEdit?.get(schemaDoc.uri) ?? [];
  const mainRenameEdits = renameWsEdit?.get(mainDoc.uri) ?? [];
  expect(schemaRenameEdits).toHaveLength(1);
  expect(schemaRenameEdits[0]?.range.start.line).toBe(schemaFieldLine);
  expect(schemaRenameEdits[0]?.newText).toBe('retry_limit');
  expect(mainRenameEdits).toHaveLength(2);
  for (const edit of mainRenameEdits) {
    expect(edit.newText).toBe('retry_limit');
  }

  await assertPhase114gAttrKeyCompletion(mainDoc, mainSource, completionProvider, token);
}

/**
 * Asserts a hover Markdown payload reports a finite `**stack:**` summary without spurious `may block`, `unbounded (recursive)`, or `<error>`.
 */
function assertCleanHoverContractFooter(mdText: string, label: string): void {
  expect(mdText.length, `Expected non-empty hover for ${label}`).toBeGreaterThan(0);
  expect(mdText, `Expected stack footer in hover for ${label}`).toContain('**stack:**');
  expect(mdText, `Unexpected 'may block' in hover for ${label}`).not.toContain('may block');
  expect(mdText, `Unexpected 'unbounded (recursive)' in hover for ${label}`).not.toContain(
    'unbounded (recursive)'
  );
  expect(mdText, `Unexpected '<error>' in hover for ${label}`).not.toContain('<error>');
}

/**
 * Verifies `W0401` unreachable statements after `: never` (`panic` & custom `: never`), `return`, `break`,
 * and `continue` emit `DiagnosticTag.Unnecessary` and editor fade decorations.
 */
async function assertPhase114gUnreachableFading(workspaceDir: string): Promise<void> {
  const deadPath = path.join(workspaceDir, 'src', 'dead_code.cx');
  const deadSource = [
    '/# Phase 11.4g W0401 Unreachable Code Fading Probe',
    '',
    '/| Custom diverging helper returning `never`.',
    'fn abort_forever(): never => panic("halt");',
    '',
    '/| Exercises unreachable statements after `panic` and custom `: never` call.',
    'pub fn probe_never_fading(mode: u32, /): usize {',
    '    if mode == 0_u32 {',
    '        panic("boom");',
    '        let dead_after_panic: str = "λ─𐍈";',
    '        return dead_after_panic.len();',
    '    }',
    '    if mode == 1_u32 {',
    '        abort_forever();',
    '        let dead_after_never = 22_usize;',
    '        return dead_after_never;',
    '    }',
    '    if mode == 2_u32 {',
    '        return 10_usize;',
    '        let dead_after_return = 33_usize;',
    '        _ = dead_after_return;',
    '    }',
    '    var step = 0_usize;',
    '    while step < 4_usize {',
    '        step += 1_usize;',
    '        if step == 1_usize {',
    '            continue;',
    '            let dead_after_continue = 44_usize;',
    '            _ = dead_after_continue;',
    '        }',
    '        break;',
    '        let dead_after_break = 55_usize;',
    '        _ = dead_after_break;',
    '    }',
    '    return step;',
    '}',
    '',
  ].join('\n');

  await writeFile(deadPath, deadSource, 'utf8');
  const deadDoc = openMockDocument({ fsPath: deadPath, text: deadSource });
  const deadEditor = openMockTextEditor(deadDoc);

  const deadAnchors = [
    'let dead_after_panic: str = "λ─𐍈";',
    'let dead_after_never = 22_usize;',
    'let dead_after_return = 33_usize;',
    'let dead_after_continue = 44_usize;',
    'let dead_after_break = 55_usize;',
  ] as const;

  await waitUntil(() => {
    const diags = getMockState().collections[0]?.get(deadDoc.uri) ?? [];
    const w0401Count = diags.filter((diag) => diag.code === 'W0401/unreachable-pattern').length;
    const [, mutedDeco] = getMockState().decorationTypes;
    const fadeRanges = mutedDeco ? deadEditor.getDecorations(mutedDeco) : [];
    return (
      w0401Count >= 5 &&
      deadAnchors.every((anchor) => {
        const expectedLine = findSubstringRange(deadSource, anchor).start.line;
        return fadeRanges.some(
          (rng) =>
            rng.start.line === expectedLine &&
            rng.end.character - rng.start.character === anchor.length
        );
      })
    );
  }, '5 W0401/unreachable-pattern diagnostics and UTF-16 muted fade decorations');

  const deadDiags = getMockState().collections[0]?.get(deadDoc.uri) ?? [];
  const w0401Diags = deadDiags.filter((diag) => diag.code === 'W0401/unreachable-pattern');
  expect(w0401Diags.length).toBeGreaterThanOrEqual(5);
  for (const diag of w0401Diags) {
    expect(diag.severity).toBe(DiagnosticSeverity.Warning);
    expect(diag.tags).toEqual([DiagnosticTag.Unnecessary]);
  }

  const [, mutedDeco] = getMockState().decorationTypes;
  expect(mutedDeco?.options.opacity).toBe('0.58');
  const appliedFadeRanges = mutedDeco ? deadEditor.getDecorations(mutedDeco) : [];
  for (const anchor of deadAnchors) {
    const expectedLine = findSubstringRange(deadSource, anchor).start.line;
    expect(
      appliedFadeRanges.some(
        (rng) =>
          rng.start.line === expectedLine &&
          rng.end.character - rng.start.character >= anchor.length
      ),
      `Expected muted fade decoration covering '${anchor}' on line ${expectedLine}`
    ).toBe(true);
  }
}

/**
 * Exercises ranged incremental `didChange` break-and-restore across `with guard := …`, `pub mod Sub { … }`,
 * `@compile_assert(…);`, and `@my_attr(key=val)`.
 */
async function assertPhase114gRangedBreakAndRestore(
  mainDoc: MockTextDocument,
  mainSource: string,
  semProvider: SemanticTokensProviderHandle,
  hoverProvider: HoverProviderHandle,
  defProvider: DefinitionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const navProbePos = findAnchoredPosition(mainSource, 'use ./schema.my_attr;', 'my_attr');
  const rangedMutations: readonly (readonly [string, string, string])[] = [
    [
      'scoped with guard :=',
      'with mut guard_slot := (CustomGuard { token: prim_bits }) {',
      'with mut guard_slot := {',
    ],
    ['inline pub mod Sub', 'pub mod Sub {', 'pub mod Sub;'],
    [
      'top-level @compile_assert',
      '@compile_assert(@size_of[usize]() >= 4_usize, "32-bit+ pointer target required");',
      '@compile_assert(,);',
    ],
    ['@my_attr(key=…)', '@my_attr(max_retries=5_u32, span_tag="alpha")', '@my_attr(max_retries=)'],
  ];

  for (const [label, originalSlice, brokenSlice] of rangedMutations) {
    const baselineSem = await semProvider.provideDocumentSemanticTokens(mainDoc, token);
    const prevResultId = baselineSem?.resultId ?? '';
    expect(prevResultId.length).toBeGreaterThan(0);

    const targetRange = findSubstringRange(mainSource, originalSlice);
    changeMockDocument(mainDoc, brokenSlice, targetRange);
    await waitUntil(
      () =>
        readMainMockDiagnostics(mainDoc).some((diag) => diag.severity === DiagnosticSeverity.Error),
      `error diagnostics during ranged break of ${label}`
    );

    const [deltaOnBreak, hoverOnBreak, defOnBreak] = await Promise.all([
      semProvider.provideDocumentSemanticTokensEdits?.(mainDoc, prevResultId, token),
      hoverProvider.provideHover(mainDoc, navProbePos, token),
      defProvider.provideDefinition(mainDoc, navProbePos, token),
    ]);
    expect(deltaOnBreak, `Non-null semanticTokens/delta while ${label} is broken`).not.toBeNull();
    expect(hoverOnBreak, `Non-null hover while ${label} is broken`).not.toBeNull();
    expect(defOnBreak, `Non-null definition while ${label} is broken`).not.toBeNull();

    changeMockDocument(
      mainDoc,
      originalSlice,
      new Range(
        targetRange.start.line,
        targetRange.start.character,
        targetRange.start.line,
        targetRange.start.character + brokenSlice.length
      )
    );
    expect(mainDoc.getText()).toBe(mainSource);
    await waitUntil(
      () => readMainMockDiagnostics(mainDoc).length === 0,
      `0 diagnostics after ranged restore of ${label}`
    );
  }
}

/**
 * Verifies custom `/` and `/=` `SEM_TOK_METHOD` (`11`) tokens on `stdlib/cx/path.cx`.
 */
function verifyPhase114gPathSlashTokens(
  tokens: readonly DecodedSemanticToken[],
  srcText: string
): void {
  expect(
    findDecodedSemanticToken(
      tokens,
      srcText,
      'type HeapRepr = if @cfg(target.ptr_width == 64)',
      'HeapRepr',
      1
    )
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(tokens, srcText, 'Path("src") / "mir"', '/', 11),
    'Expected SEM_TOK_METHOD (11) on Path / operator'
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(tokens, srcText, 'mir" / "sast.cx"', '/', 11),
    'Expected SEM_TOK_METHOD (11) on chained Path / operator'
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(tokens, srcText, 'acc /= "types";', '/=', 11),
    'Expected SEM_TOK_METHOD (11) on PathBuf /= str operator'
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(tokens, srcText, 'acc /= Path("layout.cx");', '/=', 11),
    'Expected SEM_TOK_METHOD (11) on PathBuf /= Path operator'
  ).toBeDefined();
}

/**
 * Verifies module-specific semantic tokens, allocator hover summaries, and structured hovers across modernized
 * `stdlib/cx/*.cx` and `core/*.cx` modules.
 */
async function verifyPhase114gCorpusEntryDetails(
  corpusSession: LspClientSession,
  entry: { readonly relLabel: string; readonly text: string; readonly uri: string },
  decoded: readonly DecodedSemanticToken[]
): Promise<void> {
  if (entry.relLabel === 'stdlib/cx/path.cx') {
    verifyPhase114gPathSlashTokens(decoded, entry.text);
    const [pushHoverMd, suffixHoverMd] = await Promise.all([
      fetchCorpusHoverMarkdown(
        corpusSession,
        entry.uri,
        entry.text,
        'pub fn push[S: str | Path | &PathBuf](&mut self',
        'push'
      ),
      fetchCorpusHoverMarkdown(
        corpusSession,
        entry.uri,
        entry.text,
        'pub fn with_added_suffix(&self, extra_suffix: str',
        'with_added_suffix'
      ),
    ]);
    assertCleanHoverContractFooter(pushHoverMd, 'PathBuf.push');
    expect(suffixHoverMd).toContain('PathBuf');
    assertCleanHoverContractFooter(suffixHoverMd, 'Path.with_added_suffix');
  } else if (entry.relLabel === 'stdlib/cx/encoding.cx') {
    expect(findDecodedSemanticToken(decoded, entry.text, 'pub mod Hex {', 'Hex', 0)).toBeDefined();
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'pub mod Base64 {', 'Base64', 0)
    ).toBeDefined();
    const hexHoverMd = await fetchCorpusHoverMarkdown(
      corpusSession,
      entry.uri,
      entry.text,
      'pub fn encode_into(src: &[u8], dst: &mut [u8]',
      'encode_into'
    );
    expect(hexHoverMd).toContain('**Parameters**');
    expect(hexHoverMd).toContain('**Errors**');
    expect(hexHoverMd).not.toContain('<error>');
  } else if (entry.relLabel === 'stdlib/cx/color.cx') {
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'pub struct Color {', 'Color', 2)
    ).toBeDefined();
  } else if (entry.relLabel === 'core/mem.cx') {
    expect(
      findDecodedSemanticToken(decoded, entry.text, 'pub struct UnsafeCell[T] {', 'UnsafeCell', 2)
    ).toBeDefined();
    const unsafeCellHoverMd = await fetchCorpusHoverMarkdown(
      corpusSession,
      entry.uri,
      entry.text,
      'pub unsafe fn raw_get(cell_ptr: *UnsafeCell[T], /): *mut T',
      'raw_get'
    );
    expect(unsafeCellHoverMd).toContain('**Safety**');
    assertCleanHoverContractFooter(unsafeCellHoverMd, 'UnsafeCell.raw_get');
  }
}

/**
 * Dogfoods newly modernized `stdlib/cx/{path,encoding,color,io,ansi}.cx` & `core/mem.cx` through a live `--internal-core` `corex lsp` session.
 */
async function assertPhase114gStdlibDogfoodCorpus(): Promise<void> {
  const cleanStdlibRelPaths = [
    ['stdlib', 'cx', 'path.cx'],
    ['stdlib', 'cx', 'encoding.cx'],
    ['stdlib', 'cx', 'color.cx'],
    ['stdlib', 'cx', 'io.cx'],
    ['stdlib', 'cx', 'ansi.cx'],
    ['core', 'mem.cx'],
  ] as const;

  const corpusEntries = await Promise.all(
    cleanStdlibRelPaths.map(async (segments) => {
      const filePath = path.resolve(COREX_ROOT, ...segments);
      const text = await readFile(filePath, 'utf8');
      return { relLabel: segments.join('/'), text, uri: Uri.file(filePath).toString() };
    })
  );

  const protocolErrors: string[] = [];
  const corpusSession = await startLspClient({
    binaryPath: getLiveBinaryPath(),
    cwd: COREX_ROOT,
    isInternalCore: true,
    onProtocolError: (summary) => {
      protocolErrors.push(summary);
    },
    requestTimeoutMs: 60_000,
    workspaceFolders: [{ name: 'corex', uri: Uri.file(COREX_ROOT).toString() }],
  });
  spawnedClients.push(corpusSession);

  for (const entry of corpusEntries) {
    notifyTextDocument(corpusSession, 'didOpen', entry.uri, {
      languageId: 'corex',
      text: entry.text,
      version: 1,
    });

    const diagReport = await requestTextDocument(
      corpusSession,
      'diagnostic',
      entry.uri,
      {},
      isDiagnosticReport
    );
    expect(diagReport?.kind, `${entry.relLabel} diagnostic kind`).toBe('full');
    if (diagReport?.kind === 'full') {
      expect(diagReport.items, `${entry.relLabel} expected 0 diagnostics`).toEqual([]);
    }

    const semPayload = await requestTextDocument(
      corpusSession,
      'semanticTokens/full',
      entry.uri,
      {},
      isSemanticTokensPayload
    );
    const rawData = semPayload ? semPayload.data : [];
    expect(
      rawData.length > 100 && rawData.length % 5 === 0,
      `${entry.relLabel} expected non-empty 5-tuple semantic tokens`
    ).toBe(true);
    await verifyPhase114gCorpusEntryDetails(corpusSession, entry, decodeSemanticTokens(rawData));
  }

  expect(protocolErrors).toEqual([]);
  await stopLspClient(corpusSession);
}

/**
 * Verifies `corex.peekLocations` hydration and `corex.runMain` integrated terminal dispatch.
 */
async function assertPhase114hPeekAndRunMain(
  mainDoc: MockTextDocument,
  mainUriStr: string,
  implUriStr: string
): Promise<void> {
  const mockState = getMockState();
  const { token } = createMockCancelToken();
  const [codeLensProvider] = mockState.providers.codeLens as readonly CodeLensProviderHandle[];
  if (codeLensProvider === undefined) {
    throw new Error('Expected registered CodeLensProvider.');
  }

  const activeLenses = await codeLensProvider.provideCodeLenses(mainDoc, token);
  const [firstLens, secondLens] = activeLenses || [];
  expect(firstLens?.command?.title).toBe('1 implementation');
  expect(secondLens?.command?.title).toBe('$(play)\u00A0 Run');

  await commands.executeCommand('corex.peekLocations', ...(firstLens?.command?.arguments || []));
  const peekCall = mockState.executedCommands.find(
    (call) => call.command === 'editor.action.peekLocations'
  );
  if (peekCall === undefined) {
    throw new Error('Expected editor.action.peekLocations invocation.');
  }
  expect((peekCall.args[0] as MockUri).toString()).toBe(mainUriStr);
  expect(peekCall.args[1]).toEqual(new Position(0, 10));
  const hydratedLocs = peekCall.args[2] as readonly MockLocation[];
  expect(hydratedLocs).toHaveLength(1);
  expect(hydratedLocs[0]?.uri.toString()).toBe(implUriStr);
  expect(hydratedLocs[0]?.range).toEqual(new Range(0, 11, 0, 16));
  expect(peekCall.args[3]).toBe('peek');

  await commands.executeCommand('corex.peekLocations', 'untitled:Scratch-1', {
    character: 0,
    line: 0,
  });
  expect(
    mockState.executedCommands.filter((call) => call.command === 'editor.action.peekLocations')
  ).toHaveLength(1);

  setMockShellPath('/bin/bash');
  await commands.executeCommand('corex.runMain', mainUriStr);
  const [firstTerm] = mockState.terminals;
  expect(firstTerm ? firstTerm.sentTexts[0] : '').toBe(
    `'${process.execPath}' run '${Uri.parse(mainUriStr).fsPath}'`
  );
}

/**
 * Verifies `corex.toggleCodeLens` hot-reload without server restart and `'='` trigger forwarding.
 */
async function assertPhase114hToggleAndTrigger(mainDoc: MockTextDocument): Promise<void> {
  const mockState = getMockState();
  const { token } = createMockCancelToken();
  const [codeLensProvider] = mockState.providers.codeLens as readonly CodeLensProviderHandle[];
  const [completionProvider] = mockState.providers
    .completion as readonly CompletionProviderHandle[];
  if (codeLensProvider === undefined || completionProvider === undefined) {
    throw new Error('Expected registered CodeLensProvider and CompletionItemProvider.');
  }

  let codeLensChangeCount = 0;
  codeLensProvider.onDidChangeCodeLenses?.(() => {
    codeLensChangeCount += 1;
  });

  const [logChannel] = mockState.outputChannels;
  const outputLinesBeforeToggle = logChannel ? logChannel.lines.length : 0;
  await commands.executeCommand('corex.toggleCodeLens');
  expect(codeLensChangeCount).toBeGreaterThanOrEqual(1);
  expect(await codeLensProvider.provideCodeLenses(mainDoc, token)).toEqual([]);
  expect(logChannel ? logChannel.lines.length : 0).toBe(outputLinesBeforeToggle);

  const eqAutoList = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(1, 10),
    token,
    { triggerCharacter: '=', triggerKind: 1 }
  );
  expect(eqAutoList ? eqAutoList.items : []).toEqual([]);
  const manualList = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(1, 10),
    token,
    { triggerKind: 0 }
  );
  expect((manualList ? manualList.items : []).map((item) => item.label)).toEqual(['manual_ok']);
}

/**
 * Extracts hover Markdown string from a `MockHover` response.
 *
 * @param hoverResult   Hover card returned by `provideHover`.
 */
function readMockHoverMarkdown(hoverResult: MockHover | null): string {
  const contents = hoverResult?.contents as MockMarkdownString | string | undefined;
  if (contents === undefined) {
    return '';
  }
  return typeof contents === 'string' ? contents : contents.value;
}

/**
 * Verifies Phase 11.4h func-cyan `@intrinsics`, suppressed `=` operator tokens on `key=`, `[T; _]` hole hovers, and dual `key=` pun hover/definition.
 *
 * @param mainDoc         Open `main.cx` mock document.
 * @param mainSource      Full `main.cx` UTF-16 source text.
 * @param semProvider     Registered semantic tokens provider handle.
 * @param hoverProvider   Registered hover provider handle.
 * @param defProvider     Registered definition provider handle.
 * @param token           Mock cancellation token.
 */
async function assertPhase114hSemTokensAndHoleHovers(
  mainDoc: MockTextDocument,
  mainSource: string,
  semProvider: SemanticTokensProviderHandle,
  hoverProvider: HoverProviderHandle,
  defProvider: DefinitionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const fullSem = await semProvider.provideDocumentSemanticTokens(mainDoc, token);
  expect(fullSem).not.toBeNull();
  const decoded = decodeSemanticTokens(fullSem ? fullSem.data : new Uint32Array());

  // [1] Callable `@intrinsics` emit `SEM_TOK_FUNCTION` (`10`), while `@repr` / `@derive` emit `SEM_TOK_DECORATOR` (`19`):
  expect(
    findDecodedSemanticToken(decoded, mainSource, '@size_of[AlignedSlot]()', '@', 10)
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(decoded, mainSource, '@size_of[AlignedSlot]()', 'size_of', 10)
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(decoded, mainSource, '@repr(C, align=.CacheLine', 'repr', 19)
  ).toBeDefined();
  expect(
    findDecodedSemanticToken(decoded, mainSource, '@derive(Copy, Equatable)', 'derive', 19)
  ).toBeDefined();

  // [2] `=` in both `scale=3_u32` and punned `loc=` must NOT emit `SEM_TOK_OPERATOR` (`18`):
  const punCallRange = findSubstringRange(mainSource, 'trace_step(scale=3_u32, loc=)');
  const holeCallRange = findSubstringRange(mainSource, 'f"{trace_step(loc=)}"');
  for (const tokenEntry of decoded) {
    if (
      tokenEntry.line === punCallRange.start.line &&
      tokenEntry.startChar >= punCallRange.start.character &&
      tokenEntry.startChar < punCallRange.end.character
    ) {
      expect(tokenEntry.tokenType).not.toBe(18);
    }
    if (
      tokenEntry.line === holeCallRange.start.line &&
      tokenEntry.startChar >= holeCallRange.start.character + 'f"{'.length &&
      tokenEntry.startChar < holeCallRange.end.character - '}"'.length
    ) {
      expect(tokenEntry.tokenType).not.toBe(18);
    }
  }

  // [3] `[T; _]`, `[_; 8]`, and `[0_u8; _]` underscore hover cards display concrete inferred lengths and types:
  const lutHoleRange = findSubstringRange(mainSource, ': [u32; _] =');
  const elemHoleRange = findSubstringRange(mainSource, ': [_; 8] =');
  const repeatHoleRange = findSubstringRange(mainSource, '= [0_u8; _];');
  const punKeyPos = new Position(
    punCallRange.start.line,
    punCallRange.start.character + 'trace_step(scale=3_u32, '.length + 1
  );
  const punEqPos = new Position(
    punCallRange.start.line,
    punCallRange.start.character + 'trace_step(scale=3_u32, loc'.length
  );

  const [lutHoleHover, elemHoleHover, repeatHoleHover, punDualHover, punKeyDef, punEqDef] =
    await Promise.all([
      hoverProvider.provideHover(
        mainDoc,
        new Position(lutHoleRange.start.line, lutHoleRange.start.character + ': [u32; '.length),
        token
      ),
      hoverProvider.provideHover(
        mainDoc,
        new Position(elemHoleRange.start.line, elemHoleRange.start.character + ': ['.length),
        token
      ),
      hoverProvider.provideHover(
        mainDoc,
        new Position(
          repeatHoleRange.start.line,
          repeatHoleRange.start.character + '= [0_u8; '.length
        ),
        token
      ),
      hoverProvider.provideHover(mainDoc, punKeyPos, token),
      defProvider.provideDefinition(mainDoc, punKeyPos, token),
      defProvider.provideDefinition(mainDoc, punEqPos, token),
    ]);

  const lutHoverMd = readMockHoverMarkdown(lutHoleHover);
  expect(lutHoverMd).toContain('_ = 3_usize');
  expect(lutHoverMd).toContain('Inferred array type: `[u32; 3]`');

  const elemHoverMd = readMockHoverMarkdown(elemHoleHover);
  expect(elemHoverMd).toContain('_ = u8');
  expect(elemHoverMd).toContain('Inferred type: `u8`');

  const repeatHoverMd = readMockHoverMarkdown(repeatHoleHover);
  expect(repeatHoverMd).toContain('_ = 8_usize');
  expect(repeatHoverMd).toContain('Inferred array type: `[u8; 8]`');

  // [4] Unified dual hover & split `F12` definition on `loc=` pun (`key` -> caller local, `=` -> callee parameter):
  const punDualMd = readMockHoverMarkdown(punDualHover);
  expect(punDualMd).toContain('// parameter\nloc: u32');
  expect(punDualMd).toContain('// local\nlet loc: u32');
  expect(punDualMd).toContain('Caller site tag.');

  const localDeclLine = findSubstringRange(mainSource, 'let loc: u32 = 12;').start.line;
  const paramDeclLine = findSubstringRange(mainSource, 'pub fn trace_step(').start.line;
  const keyDefList = punKeyDef as readonly MockLocation[] | null;
  const eqDefList = punEqDef as readonly MockLocation[] | null;
  expect(keyDefList ? keyDefList[0]?.range.start.line : -1).toBe(localDeclLine);
  expect(eqDefList ? eqDefList[0]?.range.start.line : -1).toBe(paramDeclLine);
}

/**
 * Verifies 100% built-in `@attribute` (`BUILTIN_ATTRIBUTE_SPECS_MAP`) key and atom hover cards on `@repr`.
 *
 * @param mainDoc         Open `main.cx` mock document.
 * @param mainSource      Full `main.cx` UTF-16 source text.
 * @param hoverProvider   Registered hover provider handle.
 * @param token           Mock cancellation token.
 */
async function assertPhase114hBuiltinAttrHover(
  mainDoc: MockTextDocument,
  mainSource: string,
  hoverProvider: HoverProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const reprLineRange = findSubstringRange(mainSource, '@repr(C, align=.CacheLine, zero_pad=true)');
  const [cAtomHover, alignKeyHover, cacheLineHover, zeroPadKeyHover] = await Promise.all([
    hoverProvider.provideHover(
      mainDoc,
      new Position(reprLineRange.start.line, reprLineRange.start.character + '@repr('.length),
      token
    ),
    hoverProvider.provideHover(
      mainDoc,
      new Position(reprLineRange.start.line, reprLineRange.start.character + '@repr(C, al'.length),
      token
    ),
    hoverProvider.provideHover(
      mainDoc,
      new Position(
        reprLineRange.start.line,
        reprLineRange.start.character + '@repr(C, align=.Ca'.length
      ),
      token
    ),
    hoverProvider.provideHover(
      mainDoc,
      new Position(
        reprLineRange.start.line,
        reprLineRange.start.character + '@repr(C, align=.CacheLine, ze'.length
      ),
      token
    ),
  ]);

  expect(readMockHoverMarkdown(cAtomHover)).toContain('@repr(C)');
  expect(readMockHoverMarkdown(alignKeyHover)).toContain('align: usize | .CacheLine');
  expect(readMockHoverMarkdown(cacheLineHover)).toContain('.CacheLine');
  expect(readMockHoverMarkdown(zeroPadKeyHover)).toContain('zero_pad: bool = false');
}

/**
 * Verifies built-in `@repr` & `@derive` key/atom completions (`Ctrl+Space` and `'='` trigger).
 *
 * @param mainDoc              Open `main.cx` mock document.
 * @param mainSource           Full `main.cx` UTF-16 source text.
 * @param completionProvider   Registered completion provider handle.
 * @param token                Mock cancellation token.
 */
async function assertPhase114hBuiltinAttrCompletions(
  mainDoc: MockTextDocument,
  mainSource: string,
  completionProvider: CompletionProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const reprLineRange = findSubstringRange(mainSource, '@repr(C, align=.CacheLine, zero_pad=true)');

  // [1] `@repr(C, )` suggests remaining keys (`align=$0`, `packed=$0`, `zero_pad=$0`) while omitting `C`:
  const reprKeyProbe = '@repr(C, )';
  changeMockDocument(mainDoc, reprKeyProbe, reprLineRange);
  const reprKeyComp = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(reprLineRange.start.line, reprLineRange.start.character + '@repr(C, '.length),
    token
  );
  const reprItems = reprKeyComp ? reprKeyComp.items : [];
  const reprLabels = new Set<string>();
  let hasAlignSnippet = false;
  for (const compItem of reprItems) {
    reprLabels.add(compItem.label);
    if (
      compItem.label === 'align' &&
      compItem.insertText instanceof SnippetString &&
      compItem.insertText.value === 'align=$0'
    ) {
      hasAlignSnippet = true;
    }
  }
  expect(hasAlignSnippet).toBe(true);
  expect(reprLabels.has('packed')).toBe(true);
  expect(reprLabels.has('zero_pad')).toBe(true);
  expect(reprLabels.has('C')).toBe(false);

  // [2] `@repr(C, align=)` triggered by `'='` suggests `.CacheLine`:
  const reprValProbe = '@repr(C, align=)';
  changeMockDocument(
    mainDoc,
    reprValProbe,
    new Range(
      reprLineRange.start.line,
      reprLineRange.start.character,
      reprLineRange.start.line,
      reprLineRange.start.character + reprKeyProbe.length
    )
  );
  const reprValComp = await completionProvider.provideCompletionItems(
    mainDoc,
    new Position(
      reprLineRange.start.line,
      reprLineRange.start.character + '@repr(C, align='.length
    ),
    token,
    { triggerCharacter: '=', triggerKind: 1 }
  );
  const alignAtomItems = reprValComp ? reprValComp.items : [];
  const alignAtomLabels = new Set<string>();
  for (const compItem of alignAtomItems) {
    alignAtomLabels.add(compItem.label);
  }
  expect(alignAtomLabels.has('.CacheLine')).toBe(true);

  changeMockDocument(
    mainDoc,
    '@repr(C, align=.CacheLine, zero_pad=true)',
    new Range(
      reprLineRange.start.line,
      reprLineRange.start.character,
      reprLineRange.start.line,
      reprLineRange.start.character + reprValProbe.length
    )
  );

  // [3] `@derive(Copy, )` suggests remaining built-in traits (`Debug`, `Hash`) while omitting `Copy`:
  const deriveRange = findSubstringRange(mainSource, '@derive(Copy, Equatable)');
  const deriveProbe = '@derive(Copy, )';
  changeMockDocument(mainDoc, deriveProbe, deriveRange);
  const deriveLabels = await collectCompletionLabelsAt(
    mainDoc,
    completionProvider,
    deriveRange.start.line,
    deriveRange.start.character + '@derive(Copy, '.length,
    token
  );
  expect(deriveLabels.has('Debug')).toBe(true);
  expect(deriveLabels.has('Hash')).toBe(true);
  expect(deriveLabels.has('Copy')).toBe(false);

  changeMockDocument(
    mainDoc,
    '@derive(Copy, Equatable)',
    new Range(
      deriveRange.start.line,
      deriveRange.start.character,
      deriveRange.start.line,
      deriveRange.start.character + deriveProbe.length
    )
  );
  expect(mainDoc.getText()).toBe(mainSource);
  await waitUntil(
    () => readMainMockDiagnostics(mainDoc).length === 0,
    'clean diagnostics after restoring Phase 11.4h built-in attribute probes'
  );
}

/**
 * Verifies live Codicon `$(play)` test/bench/entrypoint CodeLenses and cross-file `trait` implementation count CodeLens.
 *
 * @param mainDoc            Open `main.cx` mock document.
 * @param codeLensProvider   Registered `CodeLensProvider` handle.
 * @param token              Mock cancellation token.
 */
async function assertPhase114hCodiconCodeLenses(
  mainDoc: MockTextDocument,
  codeLensProvider: CodeLensProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  const lenses = (await codeLensProvider.provideCodeLenses(mainDoc, token)) ?? [];
  const commandByTitle = new Map<string, string>();
  for (const lensEntry of lenses) {
    const lensTitle = lensEntry.command?.title;
    const lensCmd = lensEntry.command?.command;
    if (lensTitle !== undefined && lensCmd !== undefined) {
      commandByTitle.set(lensTitle, lensCmd);
    }
  }
  expect(commandByTitle.get('$(play)\u00A0 Run all tests')).toBe('corex.runTest');
  expect(commandByTitle.get('2 implementations')).toBe('corex.peekLocations');
  expect(commandByTitle.get('$(play)\u00A0 Run')).toBe('corex.runMain');
  expect(commandByTitle.get('$(play)\u00A0 Run test')).toBe('corex.runTest');
  expect(commandByTitle.get('$(play)\u00A0 Run bench')).toBe('corex.runBench');
}

/**
 * Verifies bidirectional `F2` rename expansion and contraction across `key=` punned call sites and `f"…"` holes.
 *
 * @param mainDoc          Open `main.cx` mock document.
 * @param mainSource       Full `main.cx` UTF-16 source text.
 * @param renameProvider   Registered `RenameProvider` handle.
 * @param token            Mock cancellation token.
 */
async function assertPhase114hPunBidirectionalRename(
  mainDoc: MockTextDocument,
  mainSource: string,
  renameProvider: RenameProviderHandle,
  token: { readonly isCancellationRequested: boolean; readonly onCancellationRequested: unknown }
): Promise<void> {
  // [1] Renaming caller local `let loc` -> `origin_loc` expands `trace_step(scale=3_u32, loc=)` -> `loc=origin_loc`:
  const localLocPos = findAnchoredPosition(mainSource, 'let loc: u32 = 12;', 'loc');
  const localPrep = await renameProvider.prepareRename(mainDoc, localLocPos, token);
  expect(localPrep?.placeholder).toBe('loc');
  const localWsEdit = await renameProvider.provideRenameEdits(
    mainDoc,
    localLocPos,
    'origin_loc',
    token
  );
  let hasExpandedLocalPun = false;
  for (const editEntry of localWsEdit?.get(mainDoc.uri) ?? []) {
    if (
      editEntry.newText === 'origin_loc' &&
      editEntry.range.start.line === editEntry.range.end.line &&
      editEntry.range.start.character === editEntry.range.end.character
    ) {
      hasExpandedLocalPun = true;
    }
  }
  expect(hasExpandedLocalPun).toBe(true);

  // [2] Renaming directly on `=` of punned `trace_step(scale=3_u32, loc=)` -> `call_site` expands AST & `f"…"` puns:
  const punCallRange = findSubstringRange(mainSource, 'trace_step(scale=3_u32, loc=)');
  const punEqPos = new Position(
    punCallRange.start.line,
    punCallRange.start.character + 'trace_step(scale=3_u32, loc'.length
  );
  const eqPrep = await renameProvider.prepareRename(mainDoc, punEqPos, token);
  expect(eqPrep?.placeholder).toBe('loc');
  const paramWsEdit = await renameProvider.provideRenameEdits(
    mainDoc,
    punEqPos,
    'call_site',
    token
  );
  let expandedParamPunCount = 0;
  for (const editEntry of paramWsEdit?.get(mainDoc.uri) ?? []) {
    if (editEntry.newText === 'call_site=loc') {
      expandedParamPunCount += 1;
    }
  }
  expect(expandedParamPunCount).toBe(2);

  // [3] Renaming `alt_loc` -> `loc` in `trace_step(scale=1_u32, loc=alt_loc)` contracts `alt_loc` to `""` (`loc=`):
  const altLocPos = findAnchoredPosition(mainSource, 'let alt_loc: u32 = 5;', 'alt_loc');
  const contractWsEdit = await renameProvider.provideRenameEdits(mainDoc, altLocPos, 'loc', token);
  let hasContractedToPun = false;
  for (const editEntry of contractWsEdit?.get(mainDoc.uri) ?? []) {
    if (editEntry.newText === '') {
      hasContractedToPun = true;
    }
  }
  expect(hasContractedToPun).toBe(true);
}

// ---------------------------------------- MAIN -----------------------------------------

afterEach(async () => {
  await deactivate();
  for (const sub of contextSubscriptions) {
    sub.dispose();
  }
  contextSubscriptions.length = 0;

  for (const client of spawnedClients) {
    await stopLspClient(client).catch(() => undefined);
  }
  spawnedClients.length = 0;

  for (const dirPath of createdTempDirs) {
    await rm(dirPath, { force: true, recursive: true }).catch(() => undefined);
  }
  createdTempDirs.length = 0;

  invalidateConfigCache();
  disposeLogger();
  resetVscodeMock();
});

// ------- 1. Standard Workspace LSP Lifecycle & Queries --------

describe('Headless corex lsp lifecycle, diagnostics, navigation, tokens, rename, and formatting', () => {
  it('negotiates UTF-16 initialize capabilities, streams push/pull diagnostics, traces JSON-RPC, and stops cleanly', async () => {
    const workspaceDir = await makeTempWorkspace();
    const mainFilePath = path.join(workspaceDir, 'src', 'main.cx');
    await writeFile(mainFilePath, VALID_MAIN_CX, 'utf8');

    const mainUri = Uri.file(mainFilePath).toString();
    const pushedDiagnostics: LspPublishDiagnosticsParams[] = [];
    const traceEvents: CapturedTraceEntry[] = [];

    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      onPublishDiagnostics: (params) => {
        if (Uri.parse(params.uri).toString() === mainUri) {
          pushedDiagnostics.push(params);
        }
      },
      onTrace: (direction, summary, payload) => {
        traceEvents.push({ direction, payload, summary });
      },
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    expect(session.getState()).toBe('running');
    expect(session.isRunning()).toBe(true);
    expect(session.negotiatedEncoding).toBe('utf-16');
    expect(session.pid).toBeTypeOf('number');

    const { capabilities } = session.initializeResult;
    expect(Boolean(capabilities.hoverProvider && capabilities.definitionProvider)).toBe(true);
    expect(Boolean(capabilities.inlayHintProvider && capabilities.renameProvider)).toBe(true);
    expect(
      Boolean(
        capabilities.documentFormattingProvider && capabilities.documentRangeFormattingProvider
      )
    ).toBe(true);
    expect(capabilities.completionProvider).toBeDefined();
    expect(capabilities.diagnosticProvider).toBeDefined();
    expect(capabilities.semanticTokensProvider?.legend).toEqual({
      tokenModifiers: [
        'declaration',
        'definition',
        'readonly',
        'static',
        'deprecated',
        'abstract',
        'async',
        'modification',
        'documentation',
        'defaultLibrary',
        'mutable',
        'consumedMove',
        'unsafe',
        'attribute',
        'linearResource',
      ],
      tokenTypes: [
        'namespace',
        'type',
        'struct',
        'enum',
        'interface',
        'typeParameter',
        'parameter',
        'variable',
        'property',
        'enumMember',
        'function',
        'method',
        'macro',
        'keyword',
        'modifier',
        'comment',
        'string',
        'number',
        'operator',
        'decorator',
      ],
    });

    notifyTextDocument(session, 'didOpen', mainUri, {
      languageId: 'corex',
      text: VALID_MAIN_CX,
      version: 1,
    });
    await waitUntil(() => pushedDiagnostics.length >= 1, 'initial valid didOpen diagnostics');
    expect(pushedDiagnostics.at(-1)?.diagnostics).toHaveLength(0);

    pushedDiagnostics.length = 0;
    notifyTextDocument(session, 'didChange', mainUri, {
      contentChanges: [{ text: INVALID_MAIN_CX }],
      textDocument: { version: 2 },
    });
    await waitUntil(
      () => (pushedDiagnostics.at(-1)?.diagnostics.length ?? 0) > 0,
      'type-error diagnostics after didChange v2'
    );
    expect(pushedDiagnostics.at(-1)?.diagnostics[0]?.severity).toBe(1);

    pushedDiagnostics.length = 0;
    notifyTextDocument(session, 'didChange', mainUri, {
      contentChanges: [{ text: VALID_MAIN_CX }],
      textDocument: { version: 3 },
    });
    await waitUntil(
      () => hasCleanDiagnosticsAtVersion(pushedDiagnostics, 3),
      'cleared diagnostics after didChange v3'
    );

    session.setTraceMode('verbose');
    const firstPull = await requestTextDocument(
      session,
      'diagnostic',
      mainUri,
      {},
      isDiagnosticReport
    );
    expect(firstPull?.kind).toBe('full');
    if (firstPull?.kind === 'full') {
      expect(firstPull.items).toHaveLength(0);
      expect(firstPull.resultId).toBeTypeOf('string');

      const secondPull = await requestTextDocument(
        session,
        'diagnostic',
        mainUri,
        { previousResultId: firstPull.resultId },
        isDiagnosticReport
      );
      expect(secondPull).toEqual({ kind: 'unchanged', resultId: firstPull.resultId });
    }

    let hasVerboseSend = false;
    let hasVerboseReceive = false;
    for (const traceItem of traceEvents) {
      if (traceItem.direction === 'send' && isStr(traceItem.payload)) {
        hasVerboseSend = true;
      }
      if (traceItem.direction === 'receive' && isStr(traceItem.payload)) {
        hasVerboseReceive = true;
      }
    }
    expect(hasVerboseSend).toBe(true);
    expect(hasVerboseReceive).toBe(true);

    await stopLspClient(session);
    expect(session.getState()).toBe('stopped');
    expect(session.isRunning()).toBe(false);
  });

  it('serves hover, go-to-definition, full & delta semantic tokens, completion, and inlay hints', async () => {
    const workspaceDir = await makeTempWorkspace();
    const mainFilePath = path.join(workspaceDir, 'src', 'main.cx');
    await writeFile(mainFilePath, VALID_MAIN_CX, 'utf8');

    const mainUri = Uri.file(mainFilePath).toString();
    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    notifyTextDocument(session, 'didOpen', mainUri, {
      languageId: 'corex',
      text: VALID_MAIN_CX,
      version: 1,
    });

    const hoverResult = await requestTextDocument(
      session,
      'hover',
      mainUri,
      { position: { character: 18, line: 10 } },
      isHoverPayload
    );
    expect(hoverResult).not.toBeNull();
    expect(
      isStr(hoverResult?.contents) ? hoverResult.contents : (hoverResult?.contents.value ?? '')
    ).toContain('add_pair');

    const rawDef = await session.request('textDocument/definition', {
      position: { character: 18, line: 10 },
      textDocument: { uri: mainUri },
    });
    const defLoc = (Array.isArray(rawDef) ? rawDef[0] : rawDef) as LspLocation | undefined;
    expect(defLoc).toBeDefined();
    if (defLoc !== undefined) {
      expect(Uri.parse(defLoc.uri).toString()).toBe(mainUri);
      expect(defLoc.range.start.line).toBe(4);
    }

    const fullTokens = await requestTextDocument(
      session,
      'semanticTokens/full',
      mainUri,
      {},
      isSemanticTokensPayload
    );
    expect((fullTokens?.data.length ?? 0) > 0).toBe(true);
    expect((fullTokens?.data.length ?? 0) % 5).toBe(0);
    expect(fullTokens?.resultId).toBeTypeOf('string');

    const deltaTokens = await session.request('textDocument/semanticTokens/full/delta', {
      previousResultId: fullTokens?.resultId,
      textDocument: { uri: mainUri },
    });
    expect(hasArrayProp(deltaTokens, 'edits')).toBe(true);

    const rawCompletion = await session.request('textDocument/completion', {
      position: { character: 14, line: 11 },
      textDocument: { uri: mainUri },
    });
    const completionItems = hasArrayProp(rawCompletion, 'items')
      ? rawCompletion.items
      : rawCompletion;
    expect(Array.isArray(completionItems)).toBe(true);
    let hasAddPairCandidate = false;
    if (Array.isArray(completionItems)) {
      for (const entry of completionItems) {
        if (isRecord(entry) && entry.label === 'add_pair') {
          hasAddPairCandidate = true;
          break;
        }
      }
    }
    expect(hasAddPairCandidate).toBe(true);

    const rawHints = await session.request('textDocument/inlayHint', {
      range: { end: { character: 0, line: 13 }, start: { character: 0, line: 0 } },
      textDocument: { uri: mainUri },
    });
    expect(Array.isArray(rawHints) && rawHints.length > 0).toBe(true);
  });

  it('executes prepareRename, hygienic workspace rename, rangeFormatting, and whole-document formatting', async () => {
    const workspaceDir = await makeTempWorkspace();
    const mainFilePath = path.join(workspaceDir, 'src', 'main.cx');
    await writeFile(mainFilePath, VALID_MAIN_CX, 'utf8');

    const mainUri = Uri.file(mainFilePath).toString();
    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    notifyTextDocument(session, 'didOpen', mainUri, {
      languageId: 'corex',
      text: VALID_MAIN_CX,
      version: 1,
    });

    const prepRename = await requestTextDocument(
      session,
      'prepareRename',
      mainUri,
      { position: { character: 9, line: 10 } },
      isPrepareRenamePayload
    );
    expect(prepRename?.placeholder).toBe('total');

    const renameEdit = await requestTextDocument(
      session,
      'rename',
      mainUri,
      { newName: 'computed_sum', position: { character: 9, line: 10 } },
      isWorkspaceEditPayload
    );
    const changedFiles = Object.values(renameEdit?.changes ?? {});
    expect(changedFiles).toHaveLength(1);
    expect(changedFiles[0]).toHaveLength(3);

    const messyUri = Uri.file(path.join(workspaceDir, 'src', 'messy.cx')).toString();
    notifyTextDocument(session, 'didOpen', messyUri, {
      languageId: 'corex',
      text: 'pub fn messy(a:i32,b:i32):i32{\nreturn a+b;\n}\n',
      version: 1,
    });

    const rangeEdits = await requestTextDocument(
      session,
      'rangeFormatting',
      messyUri,
      {
        options: { insertSpaces: true, tabSize: 4 },
        range: { end: { character: 0, line: 3 }, start: { character: 0, line: 0 } },
      },
      isTextEditArray
    );
    expect((rangeEdits?.length ?? 0) > 0).toBe(true);

    const fullFormatEdits = await requestTextDocument(
      session,
      'formatting',
      messyUri,
      { options: { insertSpaces: true, tabSize: 4 } },
      isTextEditArray
    );
    expect((fullFormatEdits?.length ?? 0) > 0).toBe(true);
  });
});

// --------- 2. --internal-core Mode on Live core/*.cx ----------

describe('Headless corex lsp --internal-core mode on ../corex/core/*.cx', () => {
  it('analyzes real core/atomic.cx and core/lib.cx with zero @intrinsic gate errors and non-empty semantic tokens', async () => {
    const atomicPath = path.resolve(COREX_ROOT, 'core', 'atomic.cx');
    const libPath = path.resolve(COREX_ROOT, 'core', 'lib.cx');
    const [atomicText, libText] = await Promise.all([
      readFile(atomicPath, 'utf8'),
      readFile(libPath, 'utf8'),
    ]);

    const atomicUri = Uri.file(atomicPath).toString();
    const libUri = Uri.file(libPath).toString();

    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: COREX_ROOT,
      isInternalCore: true,
      workspaceFolders: [{ name: 'corex', uri: Uri.file(COREX_ROOT).toString() }],
    });
    spawnedClients.push(session);

    notifyTextDocument(session, 'didOpen', libUri, {
      languageId: 'corex',
      text: libText,
      version: 1,
    });
    notifyTextDocument(session, 'didOpen', atomicUri, {
      languageId: 'corex',
      text: atomicText,
      version: 1,
    });

    const atomicDiag = await requestTextDocument(
      session,
      'diagnostic',
      atomicUri,
      {},
      isDiagnosticReport
    );
    expect(atomicDiag?.kind).toBe('full');
    if (atomicDiag?.kind === 'full') {
      expect(atomicDiag.items).toHaveLength(0);
    }

    const libDiag = await requestTextDocument(
      session,
      'diagnostic',
      libUri,
      {},
      isDiagnosticReport
    );
    expect(libDiag?.kind).toBe('full');
    if (libDiag?.kind === 'full') {
      expect(libDiag.items).toHaveLength(0);
    }

    const atomicTokens = await requestTextDocument(
      session,
      'semanticTokens/full',
      atomicUri,
      {},
      isSemanticTokensPayload
    );
    expect((atomicTokens?.data.length ?? 0) > 50).toBe(true);
    expect((atomicTokens?.data.length ?? 0) % 5).toBe(0);
  });
});

// ------------ 3. Standalone CLI Formatter Fallback ------------

describe('Standalone CLI formatter (runCorexFmtCli)', () => {
  it('formats unformatted LF and CRLF .cx buffers into canonical 4-space LF output', async () => {
    const binaryPath = getLiveBinaryPath();
    const expectedCanonical = [
      'pub fn calc(left_val: i32, right_val: i32): i32 {',
      '    return left_val + right_val;',
      '}',
      '',
    ].join('\n');

    expect(
      await runCorexFmtCli(
        binaryPath,
        'pub fn calc(left_val:i32,right_val:i32):i32{\nreturn left_val+right_val;\n}\n'
      )
    ).toBe(expectedCanonical);

    const formattedFromCrlf = await runCorexFmtCli(
      binaryPath,
      'pub fn calc(left_val:i32,right_val:i32):i32{\r\n  return left_val+right_val;\r\n}\r\n'
    );
    expect(formattedFromCrlf).toBe(expectedCanonical);
    expect(formattedFromCrlf?.includes('\r')).toBe(false);

    expect(
      await runCorexFmtCli(
        binaryPath,
        'pub fn banner(): str {\n    let msg = "\n    line one\n      line two\n    ";\n    return msg;\n}\n'
      )
    ).toBe(
      [
        'pub fn banner(): str {',
        '    let msg = "',
        '        line one',
        '          line two',
        '        ";',
        '    return msg;',
        '}',
        '',
      ].join('\n')
    );
  });

  it('returns null cleanly on syntax-error .cx buffers and pre-canceled tokens', async () => {
    const binaryPath = getLiveBinaryPath();

    expect(
      await runCorexFmtCli(
        binaryPath,
        'pub fn valid() {}\n',
        false,
        createMockCancelToken(true).token
      )
    ).toBeNull();

    expect(await runCorexFmtCli(binaryPath, 'pub fn broken( : {{{{\n')).toBeNull();
  });
});

// --------- 4. Extension Host Lifecycle & Trust Gating ---------

describe('Extension host lifecycle (src/extension.ts via vscode mock)', () => {
  it('spawns zero processes and displays warning status in untrusted workspaces', async () => {
    setWorkspaceTrusted(false);
    setWorkspaceFolders([EXT_ROOT]);

    activate(createMockExtensionContext());
    await sleep(60);

    const mockState = getMockState();
    expect(mockState.providers.hover).toHaveLength(0);
    expect(mockState.providers.documentFormatting).toHaveLength(0);
    expect(mockState.statusBarItems[0]?.text).toBe('$(warning) CoreX');
    expect(mockState.statusBarItems[0]?.backgroundColor).toEqual({
      id: 'statusBarItem.warningBackground',
    });
    expect(mockState.statusBarItems[0]?.command).toBe('corex.showStatusMenu');
    const untrustedTip = readTooltipValue(mockState.statusBarItems[0]?.tooltip);
    expect(untrustedTip).toContain(
      '**CoreX** · Untrusted. <sub><span style="color:var(--vscode-list-deemphasizedForeground);">(ext v1.0.0)</span></sub>'
    );
    expect(untrustedTip).toContain(
      '<span style="color:var(--vscode-editorWarning-foreground);">$(warning) **Language Server:** Untrusted</span>'
    );
    expect(untrustedTip).toContain(
      '<span style="color:var(--vscode-editorWarning-foreground);">$(warning) **Formatter:** Untrusted</span>'
    );

    await commands.executeCommand('corex.restartServer');
    await sleep(20);
    expect(mockState.warningMessages[0]?.message).toBe('Grant Workspace Trust to run CoreX.');
  });

  it('formats CRLF documents via CLI fallback with LF normalization when corex.lsp.enable is false', async () => {
    setWorkspaceTrusted(true);
    setWorkspaceFolders([EXT_ROOT]);
    setWorkspaceConfig({ 'format.enable': true, 'lsp.enable': false });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().providers.documentFormatting.length === 1,
      'CLI formatting provider registration'
    );

    const mockState = getMockState();
    expect(mockState.providers.hover).toHaveLength(0);
    expect(mockState.providers.documentRangeFormatting).toHaveLength(0);
    expect(mockState.statusBarItems[0]?.text).toBe('$(check) CoreX');
    expect(mockState.statusBarItems[0]?.backgroundColor).toBeUndefined();
    const cliTip = readTooltipValue(mockState.statusBarItems[0]?.tooltip);
    expect(cliTip).toContain('**CoreX** · Format only');
    expect(cliTip).toContain(
      '$(circle-slash) **Language Server:** Disabled • [Start](command:corex.restartServer)'
    );
    expect(cliTip).toContain('$(check) **Formatter** • [Disable](command:corex.toggleFormat)');

    const crlfDoc = openMockDocument({
      fsPath: path.join(EXT_ROOT, 'sample_cli.cx'),
      text: 'pub fn cli_only(val:i32):i32{\r\nreturn val;\r\n}\r\n',
    });
    const edits = await (
      mockState.providers.documentFormatting[0] as FormattingProviderHandle
    ).provideDocumentFormattingEdits(
      crlfDoc,
      { insertSpaces: true, tabSize: 4 },
      createMockCancelToken().token
    );

    expect(edits).not.toBeNull();
    expect((edits?.length ?? 0) >= 2).toBe(true);
    expect(edits?.at(-1)?.eol).toBe(EndOfLine.LF);
  });

  it('activates full LSP providers in a trusted workspace, serves hover, and disposes cleanly on deactivate', async () => {
    const workspaceDir = await makeTempWorkspace();
    const docPath = path.join(workspaceDir, 'src', 'main.cx');
    await writeFile(docPath, VALID_MAIN_CX, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });

    const openedDoc = openMockDocument({ fsPath: docPath, text: VALID_MAIN_CX });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'LSP ready status bar state'
    );

    const mockState = getMockState();
    expect(mockState.commands.has('corex.fixAll')).toBe(true);
    expect(mockState.commands.has('corex.peekLocations')).toBe(true);
    expect(mockState.commands.has('corex.restartServer')).toBe(true);
    expect(mockState.commands.has('corex.runMain')).toBe(true);
    expect(mockState.commands.has('corex.showOutputChannel')).toBe(true);
    expect(mockState.commands.has('corex.showStatusMenu')).toBe(true);
    expect(mockState.commands.has('corex.stopServer')).toBe(true);
    expect(mockState.commands.has('corex.toggleCodeLens')).toBe(true);
    expect(mockState.commands.has('corex.toggleFormat')).toBe(true);
    expect(mockState.commands.has('corex.toggleInlayHints')).toBe(true);
    const readyTip = readTooltipValue(mockState.statusBarItems[0]?.tooltip);
    expect(readyTip).toContain(
      '$(check) **Language Server** • [Restart](command:corex.restartServer) · [Stop](command:corex.stopServer)'
    );
    expect(readyTip).toContain('$(check) **Formatter** • [Disable](command:corex.toggleFormat)');
    expect(readyTip).not.toContain('corex lsp');
    expect(readyTip).not.toContain('corex fmt');
    expect(readyTip).not.toContain('--internal-core');
    expect(readyTip).not.toContain('PID');
    expect(mockState.providers.hover).toHaveLength(1);
    expect(mockState.providers.definition).toHaveLength(1);
    expect(mockState.providers.completion).toHaveLength(1);
    expect(mockState.providers.inlayHints).toHaveLength(1);
    expect(mockState.providers.documentSemanticTokens).toHaveLength(1);
    expect(mockState.providers.rename).toHaveLength(1);
    expect(mockState.providers.codeActions).toHaveLength(1);
    expect(mockState.providers.documentFormatting).toHaveLength(1);
    expect(mockState.providers.documentRangeFormatting).toHaveLength(1);

    expect(
      await (mockState.providers.hover[0] as HoverProviderHandle).provideHover(
        openedDoc,
        new Position(10, 18),
        createMockCancelToken().token
      )
    ).not.toBeNull();

    const syntaxErrCrlfPath = path.join(workspaceDir, 'src', 'broken_crlf.cx');
    const syntaxErrCrlfText = 'pub fn broken( : {{{\r\n';
    await writeFile(syntaxErrCrlfPath, syntaxErrCrlfText, 'utf8');
    const syntaxErrCrlfDoc = openMockDocument({
      fsPath: syntaxErrCrlfPath,
      text: syntaxErrCrlfText,
    });
    expect(
      await (
        mockState.providers.documentFormatting[0] as FormattingProviderHandle
      ).provideDocumentFormattingEdits(
        syntaxErrCrlfDoc,
        { insertSpaces: true, tabSize: 4 },
        createMockCancelToken().token
      )
    ).toEqual([]);

    await commands.executeCommand('corex.showOutputChannel');
    expect(mockState.outputChannels[0]?.isShown).toBe(true);
    const statusTooltip = mockState.statusBarItems[0]?.tooltip as MockMarkdownString | undefined;
    expect(statusTooltip?.supportThemeIcons).toBe(true);
    expect(statusTooltip?.supportHtml).toBe(true);
    expect(statusTooltip?.isTrusted).toBe(true);

    // Exercise status-bar QuickPick menu: Open Project Config -> Disable Formatter -> Stop -> Start -> Enable:
    setNextDialogChoice('Open Project Config');
    await commands.executeCommand('corex.showStatusMenu');
    expect(mockState.quickPicks.length).toBeGreaterThanOrEqual(1);
    const menuItems = mockState.quickPicks[0] as readonly {
      readonly description?: string;
      readonly kind?: number;
      readonly label: string;
    }[];
    for (const entry of menuItems) {
      expect(entry.label.includes('`')).toBe(false);
    }
    expect(menuItems[0]?.label).toBe('Actions');
    expect(menuItems[1]?.label).toBe('$(wand) Format Document');
    expect(
      menuItems.find((entry) => entry.label.includes('Open Project Config'))?.description
    ).toBe('corex.toml');
    expect(mockState.executedCommands.some((call) => call.command === 'vscode.open')).toBe(true);

    await commands.executeCommand('corex.toggleFormat');
    expect(mockState.statusBarItems[0]?.text).toBe('$(check) CoreX');

    setNextDialogChoice('Stop Language Server');
    await commands.executeCommand('corex.showStatusMenu');
    expect(mockState.statusBarItems[0]?.text).toBe('$(circle-slash) CoreX');
    expect(readTooltipValue(mockState.statusBarItems[0]?.tooltip)).toContain(
      '**CoreX** · Stopped.'
    );

    await commands.executeCommand('corex.toggleFormat');
    expect(mockState.statusBarItems[0]?.text).toBe('$(check) CoreX');

    setNextDialogChoice('Start Language Server');
    await commands.executeCommand('corex.showStatusMenu');
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'LSP restarted from status menu'
    );

    await commands.executeCommand('corex.toggleInlayHints');
    expect(readTooltipValue(mockState.statusBarItems[0]?.tooltip)).toContain('Inlay Hints: On');
    expect(readTooltipValue(mockState.statusBarItems[0]?.tooltip)).toContain('CodeLens: On');
    await commands.executeCommand('corex.toggleCodeLens');
    expect(readTooltipValue(mockState.statusBarItems[0]?.tooltip)).toContain('CodeLens: Off');

    const [activeStatusBar] = mockState.statusBarItems;
    const [activeCollection] = mockState.collections;

    await deactivate();

    expect(activeStatusBar?.isDisposed).toBe(true);
    expect(activeCollection?.isDisposed).toBe(true);
    expect(mockState.providers.hover).toHaveLength(0);
    expect(mockState.providers.documentFormatting).toHaveLength(0);
  }, 45_000);

  it('renders LaTeX math in hover without dimming inline subscripts and dims only 0-use _foo bindings', async () => {
    const workspaceDir = await makeTempWorkspace();
    const mathUnusedPath = path.join(workspaceDir, 'src', 'math_unused.cx');
    const mathUnusedText = [
      '/| Computes element $x_i$ in $O(1)$ time.',
      'pub fn probe_math(_unused_param: i32, active: i32): i32 {',
      '    let _old_a0: i32 = active + 1;',
      '    let _unused_local: i32 = _old_a0 * 2;',
      '    return _old_a0;',
      '}',
      '',
    ].join('\n');
    await writeFile(mathUnusedPath, mathUnusedText, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });

    const mathUnusedDoc = openMockDocument({ fsPath: mathUnusedPath, text: mathUnusedText });
    const mathEditor = openMockTextEditor(mathUnusedDoc);

    activate(createMockExtensionContext());
    await waitUntil(() => {
      const [, liveMuted] = getMockState().decorationTypes;
      return liveMuted !== undefined && mathEditor.getDecorations(liveMuted).length === 2;
    }, 'live LSP unusedRanges decorations for _unused_param and _unused_local');

    const [, liveMutedDeco] = getMockState().decorationTypes;
    expect(liveMutedDeco && mathEditor.getDecorations(liveMutedDeco)).toEqual([
      new Range(1, 18, 1, 31),
      new Range(3, 8, 3, 21),
    ]);

    const mathHover = await (getMockState().providers.hover[0] as HoverProviderHandle).provideHover(
      mathUnusedDoc,
      new Position(1, 8),
      createMockCancelToken().token
    );
    const mathHoverMd = (mathHover?.contents as MockMarkdownString | undefined)?.value ?? '';
    expect(mathHoverMd).toContain('<i>x</i><sub><i>i</i></sub>');
    expect(mathHoverMd).toContain('<i>O</i>(1)');
    expect(mathHoverMd).not.toContain('</i><sub><span');
    expect(mathHoverMd).toContain('\n<sub><span style="color:var(--vscode-');

    await deactivate();
  }, 45_000);

  it('evicts VFS tracking on oversized > 16 MiB didChange and re-synchronizes via didOpen on next small edit', async () => {
    const binaryPath = getLiveBinaryPath();
    const workspaceDir = await makeTempWorkspace();
    const docPath = path.join(workspaceDir, 'src', 'main.cx');
    await writeFile(docPath, INVALID_MAIN_CX, 'utf8');

    const directSession = await startLspClient({
      binaryPath,
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(directSession);
    const directUri = Uri.file(docPath).toString();
    expect(
      notifyTextDocument(directSession, 'didOpen', directUri, {
        languageId: 'corex',
        text: VALID_MAIN_CX,
        version: 1,
      })
    ).toBe(true);
    const oversizedBuffer = 'a'.repeat(MAX_LSP_CONTENT_LENGTH + 128);
    expect(
      notifyTextDocument(directSession, 'didChange', directUri, {
        contentChanges: [{ text: oversizedBuffer }],
        textDocument: { version: 2 },
      })
    ).toBe(false);
    await stopLspClient(directSession);

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: binaryPath, 'lsp.enable': true });

    const openedDoc = openMockDocument({ fsPath: docPath, text: INVALID_MAIN_CX });
    activate(createMockExtensionContext());

    await waitUntil(
      () => (getMockState().collections[0]?.get(openedDoc.uri)?.length ?? 0) > 0,
      'initial type-mismatch diagnostics in extension host'
    );

    changeMockDocument(openedDoc, oversizedBuffer);
    expect(getMockState().collections[0]?.get(openedDoc.uri)).toBeUndefined();

    changeMockDocument(openedDoc, INVALID_MAIN_CX);
    await waitUntil(
      () => (getMockState().collections[0]?.get(openedDoc.uri)?.length ?? 0) > 0,
      're-synchronized didOpen diagnostics after oversized didChange eviction'
    );

    changeMockDocument(openedDoc, VALID_MAIN_CX);
    await waitUntil(
      () => (getMockState().collections[0]?.get(openedDoc.uri)?.length ?? -1) === 0,
      'clean diagnostics after recovering to valid code'
    );
  }, 45_000);

  it('delivers FileSystemWatcher events when /build/ is an ancestor above workspace root while ignoring <workspace>/build/*', async () => {
    const outerTempDir = await mkdtemp(path.join(tmpdir(), 'corex-parent-'));
    createdTempDirs.push(outerTempDir);
    const nestedWorkspaceDir = path.join(outerTempDir, 'build', 'nested-app');
    await mkdir(path.join(nestedWorkspaceDir, 'src'), { recursive: true });
    await writeFile(
      path.join(nestedWorkspaceDir, 'corex.toml'),
      ['[package]', 'name = "nested-app"', 'version = "0.1.0"', 'edition = "2026"', ''].join('\n'),
      'utf8'
    );
    await writeFile(path.join(nestedWorkspaceDir, 'src', 'main.cx'), VALID_MAIN_CX, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([nestedWorkspaceDir]);
    setWorkspaceConfig({
      executablePath: getLiveBinaryPath(),
      'lsp.enable': true,
      'trace.server': 'verbose',
    });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'nested /build/ workspace LSP ready'
    );

    const [watcher] = getMockState().watchers;
    expect(watcher).toBeDefined();
    const ignoredBuildUri = Uri.file(path.join(nestedWorkspaceDir, 'build', 'generated.cx'));
    const watchedSrcUri = Uri.file(path.join(nestedWorkspaceDir, 'src', 'watched_mod.cx'));

    watcher?.fireChange(ignoredBuildUri);
    watcher?.fireCreate(watchedSrcUri);

    await waitUntil(() => {
      for (const line of getMockState().outputChannels[0]?.lines ?? []) {
        if (line.includes('workspace/didChangeWatchedFiles')) {
          return true;
        }
      }
      return false;
    }, 'debounced workspace/didChangeWatchedFiles trace');

    const allLogs = (getMockState().outputChannels[0]?.lines ?? []).join('\n');
    expect(allLogs).toContain(watchedSrcUri.toString());
    expect(allLogs).not.toContain(ignoredBuildUri.toString());
  });

  it('renders 1px multiline strip-margin guides at closing quote column C > 0 across visibleRanges', async () => {
    setWorkspaceTrusted(false);
    setWorkspaceFolders([EXT_ROOT]);

    const plainNonCxDoc = openMockDocument({
      fsPath: path.join(EXT_ROOT, 'README.txt'),
      languageId: 'plaintext',
      text: 'let ignored = "\n    plain\n    ";\n',
    });
    openMockTextEditor(plainNonCxDoc);

    activate(createMockExtensionContext());
    await sleep(60);
    expect(getMockState().decorationTypes).toHaveLength(0);

    const multilineCxText = [
      'pub fn build_query() {', // 0
      '    let sql = "', // 1 (opens plain multiline with preserved indentation)
      '    SELECT', // 2 (flush header in indented block -> connected guide at col 4)
      '', // 3 (len 0 < 4 -> skipped)
      '        id', // 4 (extra space at col 4 -> triggers connected block guide at col 4)
      '    ";', // 5 (closes at colC = 4)
      '    let fmt_msg = f#"', // 6 (opens f#" multiline with preserved space at col 6)
      '       row: {id}', // 7 (space at col 6 -> guide at col 6)
      '      "#;', // 8 (closes at colC = 6)
      '    let flush_block = "', // 9 (opens flush multiline with 0 preserved spaces)
      '    flush_line_one', // 10 (no space at col 4 -> NO guide!)
      '    flush_line_two', // 11
      '    ";', // 12 (closes at colC = 4)
      '    let col_zero = "', // 13 (opens plain multiline)
      'no_margin', // 14
      '";', // 15 (closes at colC = 0 -> no strip guide)
      '}', // 16
    ].join('\n');

    const cxDoc = openMockDocument({
      fsPath: path.join(EXT_ROOT, 'multiline_guides.cx'),
      text: multilineCxText,
    });
    const cxEditor = openMockTextEditor(cxDoc);

    await waitUntil(
      () => getMockState().decorationTypes.length === 2,
      'lazy decoration type creation on .cx editor'
    );

    const [stripDeco, mutedDeco] = getMockState().decorationTypes;
    expect(stripDeco?.options.borderWidth).toBe('0 0 0 1px');
    expect(stripDeco?.options.borderStyle).toBe('solid');
    expect(stripDeco?.options.borderColor).toEqual({ id: 'editorIndentGuide.activeBackground1' });
    expect(mutedDeco?.options.opacity).toBe('0.58');

    if (stripDeco === undefined || mutedDeco === undefined) {
      throw new Error('Expected stripGuideDecoration and mutedDimDecoration.');
    }

    expect(cxEditor.getDecorations(stripDeco)).toEqual([
      new Range(4, 4, 4, 4),
      new Range(7, 6, 7, 6),
    ]);

    // Restrict viewport to lines 4..8; opening `"` on line 1 is paired via lookback context:
    setMockEditorVisibleRanges(cxEditor, [new Range(4, 0, 8, 9)]);
    await sleep(60);

    expect(cxEditor.getDecorations(stripDeco)).toEqual([
      new Range(4, 4, 4, 4),
      new Range(7, 6, 7, 6),
    ]);

    // Verify trailing spaces after `"` and `f"…{{…"` / nested `{…}` at EOL never misfire as multiline openers:
    changeMockDocument(
      cxDoc,
      [
        'pub fn edge_cases() {', // 0
        '    let trailing_sp = "   ', // 1: trailing spaces -> NOT multiline
        '    let after_sp = 1_u8;', // 2: `_u8` at [20, 23)
        '    ";', // 3: does NOT pair with line 1
        '    let esc_brace = f"escaped {{ 0_u8"', // 4: `{{` + closing `"` at EOL -> NOT multiline
        '    let after_esc = 2_u16;', // 5: `_u16` at [21, 25)
        '    let nested_brace = f"{Pt { x: 1, label: "}" }} 0_u8"', // 6: nested `{…}` at EOL -> NOT multiline
        '    let after_nested = 3_u32;', // 7: `_u32` at [24, 28)
        '    let ok_multi = "', // 8: opens genuine multiline string at EOL
        '      margin_body', // 9: preserved indent past col 4 -> strip guide at col 4
        '    ";', // 10: closes at colC = 4
        '}', // 11
      ].join('\n')
    );
    setMockEditorVisibleRanges(cxEditor, [new Range(0, 0, 11, 1)]);
    await sleep(60);

    expect(cxEditor.getDecorations(stripDeco)).toEqual([new Range(9, 4, 9, 4)]);
    expect(cxEditor.getDecorations(mutedDeco)).toEqual([
      new Range(2, 20, 2, 23),
      new Range(5, 21, 5, 25),
      new Range(7, 24, 7, 28),
    ]);

    // Verify non-backtracking O(n) decoration scan on 4000-quote unclosed f"{ adversarial lines:
    const redosStart = performance.now();
    changeMockDocument(
      cxDoc,
      [`f"{${'"'.repeat(4000)}`, `f"{${"'".repeat(4000)}`, 'let still_dimmed = 0_u8;'].join('\n')
    );
    await sleep(55);
    expect(performance.now() - redosStart).toBeLessThan(250);
    expect(cxEditor.getDecorations(mutedDeco)).toEqual([new Range(2, 20, 2, 23)]);

    await deactivate();
    expect(stripDeco.isDisposed).toBe(true);
    expect(mutedDeco.isDisposed).toBe(true);
  });

  it('dims pure _ = ident; discards and SE-13 numeric type suffixes across ±32-line viewport overscan without regex-dimming used _foo variables', async () => {
    setWorkspaceTrusted(false);
    setWorkspaceFolders([EXT_ROOT]);

    const dimSource = [
      '/# Module header with _not_in_mod_doc and 0_u8', // 0
      '/| Item doc with _not_in_item_doc and 1_u32', // 1
      'pub fn check(_unused_arg: i32, active: i32): i32 {', // 2: `_unused_arg` NOT regex-dimmed offline
      '    let _scratch = active + 1;', // 3: `_scratch` NOT regex-dimmed when used
      '    _ = active;', // 4: `_ = active;` at [4, 15)
      '    _ = _scratch; // trailing _not_in_line_comment 0_u8', // 5: `_ = _scratch;` at [4, 17)
      '    _ = run_side_effect(active);', // 6: side-effecting call -> NOT dimmed
      '    _ = ptr.*;', // 7: dereference -> NOT dimmed
      '    let plain_lit = "_not_in_plain 0_u8";', // 8: inside plain string -> NOT dimmed
      '    let raw_lit = r#"raw "_not_in_raw 0_u8" end"#;', // 9: inside raw string -> NOT dimmed
      '    let fmt_lit = f"head {"_not_in_nested"} _not_in_fmt";', // 10: inside f-string -> NOT dimmed
      '    /* retired _not_in_block 0_u8 */ let _after_block = 0_u8;', // 11: `_u8` [57, 60)
      '    let units = (20_000_usize, 1.5_f64, 0xFF_u32, 100_000, 0x10_f32, 0u8, 0..10_u64, foo_u8);', // 12
      '    return active;', // 13
      '}', // 14
    ].join('\n');

    const cxDoc = openMockDocument({
      fsPath: path.join(EXT_ROOT, 'dimming_rules.cx'),
      text: dimSource,
    });
    const cxEditor = openMockTextEditor(cxDoc);

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().decorationTypes.length === 2,
      'mutedDimDecoration applied on .cx editor'
    );
    await sleep(50);

    const [, mutedDeco] = getMockState().decorationTypes;
    expect(mutedDeco?.options.opacity).toBe('0.58');
    if (mutedDeco === undefined) {
      throw new Error('Expected mutedDimDecoration.');
    }

    const expectedStaticDimmed = [
      new Range(4, 4, 4, 15),
      new Range(5, 4, 5, 17),
      new Range(11, 57, 11, 60),
      new Range(12, 23, 12, 29),
      new Range(12, 34, 12, 38),
      new Range(12, 44, 12, 48),
      new Range(12, 70, 12, 72),
      new Range(12, 79, 12, 83),
    ];
    expect(cxEditor.getDecorations(mutedDeco)).toEqual(expectedStaticDimmed);

    // Restrict `visibleRanges` to lines `0..4` so lines `11..12` sit just below the bottom viewport edge (`<= +32` overscan):
    setMockEditorVisibleRanges(cxEditor, [new Range(0, 0, 4, 10)]);
    await sleep(60);
    expect(cxEditor.getDecorations(mutedDeco)).toEqual(expectedStaticDimmed);

    changeMockDocument(cxDoc, 'pub fn minimal(_only_one: u32) {\n    _ = _only_one;\n}\n');
    await sleep(60);

    expect(cxEditor.getDecorations(mutedDeco)).toEqual([new Range(1, 4, 1, 18)]);
  });

  it('logs request timeouts via onProtocolError and rejects with LSP_SERVER_CANCELED (-32802)', async () => {
    const mockDir = await mkdtemp(path.join(tmpdir(), 'corex-timeout-'));
    createdTempDirs.push(mockDir);
    const stalledServerScript = [
      'let buf = Buffer.alloc(0);',
      'function send(msg) {',
      '  const body = JSON.stringify(msg);',
      String.raw`  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);`,
      '}',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      String.raw`    const sep = buf.indexOf("\r\n\r\n");`,
      '    if (sep < 0) break;',
      String.raw`    const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));`,
      '    if (!m) break;',
      '    const len = Number(m[1]);',
      '    if (buf.length < sep + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(sep + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });',
      '    } else if (msg.method === "shutdown") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '    } else if (msg.method === "exit") {',
      '      process.exit(0);',
      '    }',
      '  }',
      '});',
    ].join('\n');
    await writeFile(path.join(mockDir, 'lsp'), stalledServerScript, 'utf8');

    const protocolWarnings: string[] = [];
    const session = await startLspClient({
      binaryPath: process.execPath,
      cwd: mockDir,
      onProtocolError: (summary) => {
        protocolWarnings.push(summary);
      },
      requestTimeoutMs: 40,
    });
    spawnedClients.push(session);

    let caughtErr: unknown = undefined;
    try {
      await session.request('textDocument/semanticTokens/full', {
        textDocument: { uri: Uri.file(path.join(mockDir, 'sample.cx')).toString() },
      });
    } catch (error: unknown) {
      caughtErr = error;
    }

    expect(isJsonRpcRequestError(caughtErr)).toBe(true);
    if (isJsonRpcRequestError(caughtErr)) {
      expect(caughtErr.code).toBe(LSP_SERVER_CANCELED);
      expect(caughtErr.message).toBe('Timeout');
    }
    expect(protocolWarnings).toContain('Timeout: textDocument/semanticTokens/full');
  });

  it('registers ColorProvider and round-trips provideDocumentColors and provideColorPresentations edits', async () => {
    const mockDir = await mkdtemp(path.join(tmpdir(), 'corex-color-'));
    createdTempDirs.push(mockDir);
    const colorServerScript = [
      'let buf = Buffer.alloc(0);',
      'function send(msg) {',
      '  const body = JSON.stringify(msg);',
      String.raw`  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);`,
      '}',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      String.raw`    const sep = buf.indexOf("\r\n\r\n");`,
      '    if (sep < 0) break;',
      String.raw`    const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));`,
      '    if (!m) break;',
      '    const len = Number(m[1]);',
      '    if (buf.length < sep + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(sep + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { colorProvider: true } } });',
      '    } else if (msg.method === "textDocument/documentColor") {',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: [',
      '          {',
      '            color: { red: 0.4, green: 0.46666667, blue: 1, alpha: 1 },',
      '            range: { start: { line: 1, character: 25 }, end: { line: 1, character: 31 } },',
      '          },',
      '          {',
      '            color: { red: 1, green: 0.5, blue: 0, alpha: 1 },',
      '            range: { start: { line: 2, character: 25 }, end: { line: 2, character: 45 } },',
      '          },',
      '        ],',
      '      });',
      '    } else if (msg.method === "textDocument/colorPresentation") {',
      '      const c = msg.params.color;',
      '      const r = msg.params.range;',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: [',
      '          {',
      '            label: "255_u8, 128_u8, 0_u8, 128_u8",',
      '            textEdit: { newText: "255_u8, 128_u8, 0_u8, 128_u8", range: r },',
      '            additionalTextEdits: [',
      '              {',
      '                newText: c.alpha < 1 ? "rgba(" : "rgb(",',
      '                range: { start: { line: 2, character: 21 }, end: { line: 2, character: 25 } },',
      '              },',
      '            ],',
      '          },',
      '          {',
      '            label: \'hex("#FF800080")\',',
      '            textEdit: { newText: \'"#FF800080"\', range: r },',
      '            additionalTextEdits: [',
      '              {',
      '                newText: "hex(",',
      '                range: { start: { line: 2, character: 21 }, end: { line: 2, character: 25 } },',
      '              },',
      '            ],',
      '          },',
      '        ],',
      '      });',
      '    } else if (msg.method === "shutdown") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '    } else if (msg.method === "exit") {',
      '      process.exit(0);',
      '    }',
      '  }',
      '});',
    ].join('\n');
    await writeFile(path.join(mockDir, 'lsp'), colorServerScript, 'utf8');

    const paletteSource = [
      'use cx/color.Color;',
      'const ACCENT: Color = Color.hex("#67F");',
      'const WARN: Color = Color.rgb(255_u8, 128_u8, 0_u8);',
    ].join('\n');
    const paletteDoc = openMockDocument({
      fsPath: path.join(mockDir, 'palette.cx'),
      text: paletteSource,
    });
    const untitledDoc = openMockDocument({ text: paletteSource, uri: 'untitled:Untitled-1' });

    setWorkspaceTrusted(true);
    setWorkspaceFolders([mockDir]);
    setWorkspaceConfig({ executablePath: process.execPath, 'lsp.enable': true });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'mock colorProvider LSP ready'
    );

    const mockState = getMockState();
    expect(mockState.providers.color).toHaveLength(1);
    const colorProvider = mockState.providers.color[0] as ColorProviderHandle;
    const { token } = createMockCancelToken();

    expect(await colorProvider.provideDocumentColors(untitledDoc, token)).toBeNull();

    const swatches = await colorProvider.provideDocumentColors(paletteDoc, token);
    expect(swatches).toEqual([
      { color: new Color(0.4, 0.46666667, 1, 1), range: new Range(1, 25, 1, 31) },
      { color: new Color(1, 0.5, 0, 1), range: new Range(2, 25, 2, 45) },
    ]);

    const swatchRange = new Range(2, 25, 2, 45);
    const presentations = await colorProvider.provideColorPresentations(
      new Color(1, 0.5, 0, 0.5),
      { document: paletteDoc, range: swatchRange },
      token
    );
    expect(presentations).toEqual([
      {
        additionalTextEdits: [{ newText: 'rgba(', range: new Range(2, 21, 2, 25) }],
        label: '255_u8, 128_u8, 0_u8, 128_u8',
        textEdit: { newText: '255_u8, 128_u8, 0_u8, 128_u8', range: swatchRange },
      },
      {
        additionalTextEdits: [{ newText: 'hex(', range: new Range(2, 21, 2, 25) }],
        label: 'hex("#FF800080")',
        textEdit: { newText: '"#FF800080"', range: swatchRange },
      },
    ]);
  });

  it('applies publishDiagnostics for unopened workspace .cx files (with and without version) while ignoring stale open-document versions', async () => {
    const mockDir = await mkdtemp(path.join(tmpdir(), 'corex-unopened-diag-'));
    createdTempDirs.push(mockDir);

    const openFilePath = path.join(mockDir, 'open_mod.cx');
    const unopenedVersionedUri = Uri.file(path.join(mockDir, 'unopened_versioned.cx'));
    const unopenedUnversionedUri = Uri.file(path.join(mockDir, 'unopened_unversioned.cx'));

    const diagServerScript = [
      'let buf = Buffer.alloc(0);',
      `const unopenedVerUri = ${JSON.stringify(unopenedVersionedUri.toString())};`,
      `const unopenedNoVerUri = ${JSON.stringify(unopenedUnversionedUri.toString())};`,
      'function send(msg) {',
      '  const body = JSON.stringify(msg);',
      String.raw`  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);`,
      '}',
      'const zeroSpan = { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } };',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      String.raw`    const sep = buf.indexOf("\r\n\r\n");`,
      '    if (sep < 0) break;',
      String.raw`    const match = /content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));`,
      '    if (!match) break;',
      '    const len = Number(match[1]);',
      '    if (buf.length < sep + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(sep + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });',
      '    } else if (msg.method === "textDocument/didOpen") {',
      '      const openUri = msg.params.textDocument.uri;',
      '      send({',
      '        jsonrpc: "2.0",',
      '        method: "textDocument/publishDiagnostics",',
      '        params: {',
      '          uri: unopenedVerUri,',
      '          version: 1,',
      '          diagnostics: [{ code: "E0301", message: "Unopened versioned error", range: zeroSpan, severity: 1 }],',
      '        },',
      '      });',
      '      send({',
      '        jsonrpc: "2.0",',
      '        method: "textDocument/publishDiagnostics",',
      '        params: {',
      '          uri: unopenedNoVerUri,',
      '          diagnostics: [{ code: "W0402/unused-binding", message: "Unopened unversioned warning", range: zeroSpan, severity: 2 }],',
      '        },',
      '      });',
      '      send({',
      '        jsonrpc: "2.0",',
      '        method: "textDocument/publishDiagnostics",',
      '        params: {',
      '          uri: openUri,',
      '          version: 3,',
      '          diagnostics: [{ code: "E0100", message: "Current v3 error", range: zeroSpan, severity: 1 }],',
      '        },',
      '      });',
      '      send({',
      '        jsonrpc: "2.0",',
      '        method: "textDocument/publishDiagnostics",',
      '        params: {',
      '          uri: openUri,',
      '          version: 2,',
      '          diagnostics: [],',
      '        },',
      '      });',
      '    } else if (msg.method === "shutdown") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '    } else if (msg.method === "exit") {',
      '      process.exit(0);',
      '    }',
      '  }',
      '});',
    ].join('\n');
    await writeFile(path.join(mockDir, 'lsp'), diagServerScript, 'utf8');

    const openDoc = openMockDocument({ fsPath: openFilePath, text: INVALID_MAIN_CX, version: 3 });

    setWorkspaceTrusted(true);
    setWorkspaceFolders([mockDir]);
    setWorkspaceConfig({ executablePath: process.execPath, 'lsp.enable': true });

    activate(createMockExtensionContext());
    await waitUntil(() => {
      const [collection] = getMockState().collections;
      return (
        (collection?.get(unopenedVersionedUri)?.length ?? 0) === 1 &&
        (collection?.get(unopenedUnversionedUri)?.length ?? 0) === 1 &&
        (collection?.get(openDoc.uri)?.length ?? 0) === 1
      );
    }, 'publishDiagnostics applied to unopened files and v3 open file');

    await sleep(40);
    const [collection] = getMockState().collections;
    expect(collection?.get(unopenedVersionedUri)?.[0]).toMatchObject({
      code: 'E0301',
      message: 'Unopened versioned error',
      severity: DiagnosticSeverity.Error,
    });
    expect(collection?.get(unopenedUnversionedUri)?.[0]).toMatchObject({
      code: 'W0402/unused-binding',
      message: 'Unopened unversioned warning',
      severity: DiagnosticSeverity.Warning,
    });
    expect(collection?.get(openDoc.uri)?.[0]).toMatchObject({
      code: 'E0100',
      message: 'Current v3 error',
      severity: DiagnosticSeverity.Error,
    });
  });

  it('clamps out-of-range and NaN DocumentColorProvider RGBA channels into [0, 1] and forwards colorPresentation edits', async () => {
    const mockDir = await mkdtemp(path.join(tmpdir(), 'corex-color-clamp-'));
    createdTempDirs.push(mockDir);
    const clampServerScript = [
      'let buf = Buffer.alloc(0);',
      'function send(msg) {',
      '  const body = JSON.stringify(msg);',
      String.raw`  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);`,
      '}',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      String.raw`    const sep = buf.indexOf("\r\n\r\n");`,
      '    if (sep < 0) break;',
      String.raw`    const match = /content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));`,
      '    if (!match) break;',
      '    const len = Number(match[1]);',
      '    if (buf.length < sep + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(sep + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { colorProvider: true } } });',
      '    } else if (msg.method === "textDocument/documentColor") {',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: [',
      '          {',
      '            color: { red: -0.5, green: 1.75, blue: "NaN", alpha: 0 },',
      '            range: { start: { line: 0, character: 10 }, end: { line: 0, character: 18 } },',
      '          },',
      '          {',
      '            color: { red: null, green: 0.25, blue: -99 },',
      '            range: { start: { line: 1, character: 10 }, end: { line: 1, character: 22 } },',
      '          },',
      '          {',
      '            color: { red: 2, green: 0.5, blue: 0.125, alpha: 3.5 },',
      '            range: { start: { line: 2, character: 10 }, end: { line: 2, character: 26 } },',
      '          },',
      '        ],',
      '      });',
      '    } else if (msg.method === "textDocument/colorPresentation") {',
      '      const col = msg.params.color;',
      '      const rng = msg.params.range;',
      '      const summary = [col.red, col.green, col.blue, col.alpha].join(",");',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: [',
      '          {',
      '            label: "rgba(" + summary + ")",',
      '            textEdit: { newText: summary, range: rng },',
      '            additionalTextEdits: [',
      '              {',
      '                newText: "rgba(",',
      '                range: { start: { line: 1, character: 6 }, end: { line: 1, character: 10 } },',
      '              },',
      '            ],',
      '          },',
      '          {',
      '            label: \'hex("#0000FF80")\',',
      '            textEdit: { newText: \'"#0000FF80"\', range: rng },',
      '          },',
      '        ],',
      '      });',
      '    } else if (msg.method === "shutdown") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '    } else if (msg.method === "exit") {',
      '      process.exit(0);',
      '    }',
      '  }',
      '});',
    ].join('\n');
    await writeFile(path.join(mockDir, 'lsp'), clampServerScript, 'utf8');

    const colorDoc = openMockDocument({
      fsPath: path.join(mockDir, 'clamp.cx'),
      text: [
        'const A = "#00FF0000";',
        'const B = rgb(0_u8, 64_u8, 0_u8);',
        'const C = rgba(255_u8, 128_u8, 32_u8, 255_u8);',
      ].join('\n'),
    });

    setWorkspaceTrusted(true);
    setWorkspaceFolders([mockDir]);
    setWorkspaceConfig({ executablePath: process.execPath, 'lsp.enable': true });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'mock clamp colorProvider LSP ready'
    );

    const colorProvider = getMockState().providers.color[0] as ColorProviderHandle;
    const { token } = createMockCancelToken();

    const clampedSwatches = await colorProvider.provideDocumentColors(colorDoc, token);
    expect(clampedSwatches).toEqual([
      { color: new Color(0, 1, 0, 0), range: new Range(0, 10, 0, 18) },
      { color: new Color(0, 0.25, 0, 1), range: new Range(1, 10, 1, 22) },
      { color: new Color(1, 0.5, 0.125, 1), range: new Range(2, 10, 2, 26) },
    ]);

    const targetRange = new Range(1, 10, 1, 22);
    const presentations = await colorProvider.provideColorPresentations(
      new Color(Number.NaN, -0.4, 1.8, Number.NaN),
      { document: colorDoc, range: targetRange },
      token
    );
    expect(presentations).toEqual([
      {
        additionalTextEdits: [{ newText: 'rgba(', range: new Range(1, 6, 1, 10) }],
        label: 'rgba(0,0,1,1)',
        textEdit: { newText: '0,0,1,1', range: targetRange },
      },
      { label: 'hex("#0000FF80")', textEdit: { newText: '"#0000FF80"', range: targetRange } },
    ]);
  });

  it('serves concurrent documentSymbol, semanticTokens, hover, definition, and prepareRename across dense stdlib/cx tabs', async () => {
    const openedStdlibDocs: MockTextDocument[] = [];
    for (const fileName of ['col.cx', 'str.cx', 'mem.cx', 'math.cx']) {
      const fullPath = path.join(COREX_ROOT, 'stdlib', 'cx', fileName);
      openedStdlibDocs.push(
        openMockDocument({ fsPath: fullPath, text: await readFile(fullPath, 'utf8') })
      );
    }
    const [colDoc, strDoc, memDoc, mathDoc] = openedStdlibDocs as [
      MockTextDocument,
      MockTextDocument,
      MockTextDocument,
      MockTextDocument,
    ];
    const mathText = mathDoc.getText();
    const tValPos = findAnchoredPosition(mathText, 'let err_term: f64 =', 't_val');
    const ldexpPos = findAnchoredPosition(mathText, 'return ldexp_f64(', 'ldexp_f64');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([COREX_ROOT]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'LSP ready on COREX_ROOT with 4 dense stdlib tabs'
    );

    const mockState = getMockState();
    const docSymProvider = mockState.providers.documentSymbol[0] as DocumentSymbolProviderHandle;
    const semProvider = mockState.providers
      .documentSemanticTokens[0] as SemanticTokensProviderHandle;
    const hoverProvider = mockState.providers.hover[0] as HoverProviderHandle;
    const defProvider = mockState.providers.definition[0] as DefinitionProviderHandle;
    const renameProvider = mockState.providers.rename[0] as RenameProviderHandle;
    const { token } = createMockCancelToken();

    const burstStart = performance.now();
    const [
      colOutline,
      colSticky,
      strOutline,
      memOutline,
      mathOutline,
      mathSemTokens,
      tValHover,
      tValDef,
      tValPrepRename,
      ldexpHover,
      ldexpDef,
    ] = await Promise.all([
      docSymProvider.provideDocumentSymbols(colDoc, token),
      docSymProvider.provideDocumentSymbols(colDoc, token),
      docSymProvider.provideDocumentSymbols(strDoc, token),
      docSymProvider.provideDocumentSymbols(memDoc, token),
      docSymProvider.provideDocumentSymbols(mathDoc, token),
      semProvider.provideDocumentSemanticTokens(mathDoc, token),
      hoverProvider.provideHover(mathDoc, tValPos, token),
      defProvider.provideDefinition(mathDoc, tValPos, token),
      renameProvider.prepareRename(mathDoc, tValPos, token),
      hoverProvider.provideHover(mathDoc, ldexpPos, token),
      defProvider.provideDefinition(mathDoc, ldexpPos, token),
    ]);

    expect(performance.now() - burstStart).toBeLessThan(25_000);
    expect(colOutline !== null && colOutline.length > 10).toBe(true);
    expect(colSticky?.length).toBe(colOutline?.length);
    expect(strOutline !== null && strOutline.length > 10).toBe(true);
    expect(memOutline !== null && memOutline.length > 5).toBe(true);
    expect(mathOutline !== null && mathOutline.length > 20).toBe(true);
    expect(mathSemTokens !== null && mathSemTokens.data.length > 1000).toBe(true);
    expect(tValHover).not.toBeNull();
    expect(tValDef).not.toBeNull();
    expect(tValPrepRename?.placeholder).toBe('t_val');
    expect(ldexpHover).not.toBeNull();
    expect(ldexpDef).not.toBeNull();

    // Remove `: f64` from `fn ln_f64(x: f64, /): f64 {` and verify red diagnostics + intact tokens/hover:
    changeMockDocument(
      mathDoc,
      mathText.replace('fn ln_f64(x: f64, /): f64 {', 'fn ln_f64(x, /): f64 {')
    );
    await waitUntil(
      () => (mockState.collections[0]?.get(mathDoc.uri)?.length ?? 0) > 0,
      'syntax error diagnostics after deleting : f64 in math.cx'
    );
    const brokenTokens = await semProvider.provideDocumentSemanticTokens(mathDoc, token);
    expect(brokenTokens?.data.length).toBeGreaterThan(1000);
    expect(await hoverProvider.provideHover(mathDoc, tValPos, token)).not.toBeNull();

    // Restore `: f64` and verify diagnostics clear and semantic tokens + hover + definition remain active:
    changeMockDocument(mathDoc, mathText);
    await waitUntil(
      () => (mockState.collections[0]?.get(mathDoc.uri)?.length ?? -1) === 0,
      'cleared diagnostics after restoring : f64 in math.cx'
    );
    const restoredTokens = await semProvider.provideDocumentSemanticTokens(mathDoc, token);
    expect(restoredTokens?.data.length).toBeGreaterThan(1000);
    expect(await hoverProvider.provideHover(mathDoc, tValPos, token)).not.toBeNull();
    expect(await defProvider.provideDefinition(mathDoc, ldexpPos, token)).not.toBeNull();
    expect((mockState.outputChannels[0]?.lines ?? []).join('\n')).not.toContain('Timeout:');
    expect((mockState.outputChannels[0]?.lines ?? []).join('\n')).not.toContain('⚠');
  }, 60_000);

  it('styles hover contract footers with theme-adaptive <sub> spans, omits (verified), suppresses operator hover, and uses log output highlighting', async () => {
    const workspaceDir = await makeTempWorkspace();
    const mainPath = path.join(workspaceDir, 'src', 'main.cx');
    await writeFile(mainPath, VALID_MAIN_CX, 'utf8');
    const mainDoc = openMockDocument({ fsPath: mainPath, text: VALID_MAIN_CX });

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'LSP ready for hover contract footer & operator suppression test'
    );

    expect(getMockState().outputChannels[0]?.languageId).toBe('log');

    const hoverProvider = getMockState().providers.hover[0] as HoverProviderHandle;
    const { token } = createMockCancelToken();
    const fnPos = findAnchoredPosition(VALID_MAIN_CX, 'pub fn add_pair(', 'add_pair');
    const opPos = findAnchoredPosition(VALID_MAIN_CX, 'left_val +%', '+%');

    // Operator token `+%` returns `null` hover:
    expect(await hoverProvider.provideHover(mainDoc, opPos, token)).toBeNull();

    // Dark theme (`kind = 2`) wraps contract footer in `var(--vscode-list-deemphasizedForeground)` without ✓ clutter:
    setActiveColorThemeKind(2);
    const darkHover = await hoverProvider.provideHover(mainDoc, fnPos, token);
    const darkMd = darkHover?.contents as MockMarkdownString | undefined;
    expect(darkMd?.supportHtml).toBe(true);
    expect(darkMd?.isTrusted).toEqual({ enabledCommands: [] });
    expect(darkMd?.value).not.toContain('(verified)');
    expect(darkMd?.value).not.toContain('✓');
    expect(darkMd?.value).toContain(
      '<sub><span style="color:var(--vscode-list-deemphasizedForeground);">**stack:** 16 B own · 16 B max</span></sub>'
    );
    expect(darkMd?.value).not.toContain('<br>**stack:**');

    // Light theme (`kind = 1`) uses the same native `var(--vscode-list-deemphasizedForeground)` token:
    setActiveColorThemeKind(1);
    const lightHover = await hoverProvider.provideHover(mainDoc, fnPos, token);
    expect((lightHover?.contents as MockMarkdownString | undefined)?.value).toContain(
      '<sub><span style="color:var(--vscode-list-deemphasizedForeground);">**stack:** 16 B own · 16 B max</span></sub>'
    );

    // High Contrast (`kind = 3`) uses `<sub>…</sub>` with zero color override:
    setActiveColorThemeKind(3);
    const hcHover = await hoverProvider.provideHover(mainDoc, fnPos, token);
    const hcVal = (hcHover?.contents as MockMarkdownString | undefined)?.value ?? '';
    expect(hcVal).toContain('<sub>**stack:** 16 B own · 16 B max</sub>');
    expect(hcVal).not.toContain('<span style=');
  }, 20_000);

  it('renders Unicode/hex escape hover previews and colors ⚠/✗ tooltip segments with theme tokens', async () => {
    const workspaceDir = await makeTempWorkspace();
    const escPath = path.join(workspaceDir, 'src', 'main.cx');
    const escSrc = [
      '@deprecated(since="0.2.0", reason="use modern")',
      'pub fn old_panic_fn(left_val: i32, right_val: i32): i32 {',
      String.raw`    let s = "lambda \u{03BB} space \u{2004}";`,
      '    _ = s;',
      '    return left_val / right_val;',
      '}',
      '',
    ].join('\n');
    await writeFile(escPath, escSrc, 'utf8');
    const escDoc = openMockDocument({ fsPath: escPath, text: escSrc });

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'LSP ready for escape & warning/error hover test'
    );

    const hoverProvider = getMockState().providers.hover[0] as HoverProviderHandle;
    const { token } = createMockCancelToken();
    async function readHoverMd(
      srcText: string,
      anchorLine: string,
      needle: string
    ): Promise<string> {
      const hoverRes = await hoverProvider.provideHover(
        escDoc,
        findAnchoredPosition(srcText, anchorLine, needle),
        token
      );
      return (hoverRes?.contents as MockMarkdownString | undefined)?.value ?? '';
    }

    setActiveColorThemeKind(2);
    const depMd = await readHoverMd(escSrc, 'pub fn old_panic_fn', 'old_panic_fn');
    expect(depMd).toContain(
      '<span style="color:var(--vscode-editorWarning-foreground);">⚠ **Deprecated**'
    );
    expect(depMd).toContain(
      '<span style="color:var(--vscode-editorWarning-foreground);">⚠ may panic</span>'
    );
    expect(depMd).toContain('var(--vscode-list-deemphasizedForeground)');

    const lambdaMd = await readHoverMd(escSrc, String.raw`lambda \u{03BB}`, String.raw`\u{03BB}`);
    expect(lambdaMd).toContain('**sans:** λ <i>λ</i> <b>λ</b>');
    expect(lambdaMd).toContain('GREEK SMALL LETTER LAMDA');
    expect(lambdaMd).toContain('var(--vscode-list-deemphasizedForeground)');

    const spaceMd = await readHoverMd(escSrc, String.raw`space \u{2004}`, String.raw`\u{2004}`);
    expect(spaceMd).toContain('**sans:** |\u{2004}| • **mono:** <code>|\u{2004}|</code>');
    expect(spaceMd).toContain('THREE-PER-EM SPACE');

    // High Contrast (`kind = 3`) omits `<span style=...>` on `⚠` and `✗` hover segments too:
    setActiveColorThemeKind(3);
    const hcWarnMd = await readHoverMd(escSrc, 'pub fn old_panic_fn', 'old_panic_fn');
    expect(hcWarnMd).toContain('⚠ may panic');
    expect(hcWarnMd).not.toContain('<span style=');

    // Retired `@align` and malformed `\u{D800}` render `✗` in `var(--vscode-editorError-foreground)`:
    setActiveColorThemeKind(2);
    const errSrc = [
      '@align(16)',
      'pub struct OldAligned {',
      '    pub field: u32,',
      '}',
      'pub fn broken_escape(): str {',
      String.raw`    return "bad \u{D800}";`,
      '}',
      '',
    ].join('\n');
    changeMockDocument(escDoc, errSrc);
    expect(await readHoverMd(errSrc, '@align(16)', 'align')).toContain(
      '<span style="color:var(--vscode-editorError-foreground);">✗'
    );
    expect(await readHoverMd(errSrc, String.raw`bad \u{D800}`, String.raw`\u{D800}`)).toContain(
      '<span style="color:var(--vscode-editorError-foreground);">✗ UTF-16 surrogate half'
    );

    // F-04: Backticked `` `✗ +6.50%` `` / `` `⚠ slow` `` and fenced ```cx blocks stay uncorrupted while footer `<sub>⚠ …</sub>` tints:
    const benchDocSrc = [
      '/| Formats a monochrome delta cell (`✓ -4.20%`, `✗ +6.50%`, `⚠ +1.10%`, ``✗ `raw` cell``).',
      '/|',
      '/| ```cx',
      '/| // ✗ regression sample inside fenced docstring code block',
      '/| let delta = "⚠ sample";',
      '/| ```',
      'pub fn format_delta_probe(lhs: i32, rhs: i32, /): i32 {',
      '    return lhs / rhs;',
      '}',
      '',
    ].join('\n');
    changeMockDocument(escDoc, benchDocSrc);
    const benchHoverMd = await readHoverMd(
      benchDocSrc,
      'pub fn format_delta_probe',
      'format_delta_probe'
    );
    expect(benchHoverMd).toContain('`✗ +6.50%`');
    expect(benchHoverMd).toContain('`⚠ +1.10%`');
    expect(benchHoverMd).toContain('``✗ `raw` cell``');
    expect(benchHoverMd).not.toContain('`<span');
    expect(benchHoverMd).not.toContain('✗ +6.50%</span>');
    expect(benchHoverMd).not.toContain('⚠ +1.10%</span>');
    expect(benchHoverMd).not.toContain('✗ regression sample</span>');
    expect(benchHoverMd).toContain(
      '<span style="color:var(--vscode-editorWarning-foreground);">⚠ may panic</span>'
    );
  }, 20_000);
});

// --------- 5. DR-25 Linter, Quick Fixes & Ranged Sync ---------

describe('Headless corex lsp DR-25 linter diagnostics, Quick Fix code actions, and ranged didChange resilience', () => {
  it('publishes bijective W0xxx/slug Warning diagnostics (never Error) and DiagnosticTag.Unnecessary on unused items', async () => {
    const workspaceDir = await makeTempWorkspace();
    const helperPath = path.join(workspaceDir, 'src', 'helper.cx');
    const mainPath = path.join(workspaceDir, 'src', 'main.cx');
    const lintFixture = [
      'use ./helper.spare_helper;',
      '',
      'pub fn inspect_lints(): u32 {',
      '    let c = 0xdeadbeef_u32;',
      '    let hex_mask = 0xdead_beef_u32;',
      '    let unused_local = 42_u32;',
      '    return c ^ hex_mask;',
      '}',
      '',
    ].join('\n');
    await writeFile(helperPath, 'pub fn spare_helper(): u32 {\n    return 1_u32;\n}\n', 'utf8');
    await writeFile(mainPath, lintFixture, 'utf8');

    const mainUri = Uri.file(mainPath).toString();
    const pushedBatches: LspPublishDiagnosticsParams[] = [];

    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      onPublishDiagnostics: (params) => {
        if (Uri.parse(params.uri).toString() === mainUri) {
          pushedBatches.push(params);
        }
      },
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    notifyTextDocument(session, 'didOpen', mainUri, {
      languageId: 'corex',
      text: lintFixture,
      version: 1,
    });
    await waitUntil(() => pushedBatches.length >= 1, 'DR-25 push lint diagnostics');

    const wireDiags = pushedBatches.at(-1)?.diagnostics ?? [];
    expect(wireDiags.length).toBeGreaterThanOrEqual(5);
    for (const wireDiag of wireDiags) {
      expect(wireDiag.severity).toBe(2);
      expect(wireDiag.severity).not.toBe(1);
      expect(wireDiag.source).toBe('corex');
    }

    expect(findLspDiagByCode(wireDiags, 'W0203/single-char-ident')?.tags).toBeUndefined();
    expect(findLspDiagByCode(wireDiags, 'W0122/ungrouped-numeric-literal')?.tags).toBeUndefined();
    expect(findLspDiagByCode(wireDiags, 'W0123/non-upper-hex-literal')?.tags).toBeUndefined();
    expect(findLspDiagByCode(wireDiags, 'W0402/unused-binding')?.tags).toEqual([1]);
    expect(findLspDiagByCode(wireDiags, 'W0404/unused-import')?.tags).toEqual([1]);

    const pullReport = await requestTextDocument(
      session,
      'diagnostic',
      mainUri,
      {},
      isDiagnosticReport
    );
    expect(pullReport?.kind).toBe('full');
    if (pullReport?.kind === 'full') {
      expect(findLspDiagByCode(pullReport.items, 'W0203/single-char-ident')?.severity).toBe(2);
      expect(findLspDiagByCode(pullReport.items, 'W0404/unused-import')?.tags).toEqual([1]);
    }
    await stopLspClient(session);

    // Verify extension-host mapping into 0-based `vscode.DiagnosticSeverity.Warning` (`1`, never `Error` `0`):
    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });
    const openedDoc = openMockDocument({ fsPath: mainPath, text: lintFixture });

    activate(createMockExtensionContext());
    await waitUntil(
      () => (getMockState().collections[0]?.get(openedDoc.uri)?.length ?? 0) >= 5,
      'mapped VS Code Warning diagnostics in DiagnosticCollection'
    );

    const mappedDiags = getMockState().collections[0]?.get(openedDoc.uri) ?? [];
    for (const mappedDiag of mappedDiags) {
      expect(mappedDiag.severity).toBe(DiagnosticSeverity.Warning);
      expect(mappedDiag.severity).not.toBe(DiagnosticSeverity.Error);
    }
    expect(findMockDiagByCode(mappedDiags, 'W0203/single-char-ident')).toBeDefined();
    expect(findMockDiagByCode(mappedDiags, 'W0122/ungrouped-numeric-literal')).toBeDefined();
    expect(findMockDiagByCode(mappedDiags, 'W0123/non-upper-hex-literal')).toBeDefined();
    expect(findMockDiagByCode(mappedDiags, 'W0402/unused-binding')?.tags).toEqual([
      DiagnosticTag.Unnecessary,
    ]);
    expect(findMockDiagByCode(mappedDiags, 'W0404/unused-import')?.tags).toEqual([
      DiagnosticTag.Unnecessary,
    ]);
  }, 45_000);

  it('serves Quick Fix code actions with isPreferred gating, (unsafe fix) labels, and @expect suppression', async () => {
    const workspaceDir = await makeTempWorkspace();
    const fixesPath = path.join(workspaceDir, 'src', 'main.cx');
    const initialFixesCx = [
      'pub fn verify_quick_fixes(): u32 {',
      '    let big_dec = 100000_u32;',
      '    let low_hex = 0xdead_beef_u32;',
      '    let unused_slot = 7_u32;',
      '    let lookalike_txt = "\u0421ache";',
      '    _ = lookalike_txt;',
      '    return big_dec ^ low_hex;',
      '}',
      '',
    ].join('\n');
    await writeFile(fixesPath, initialFixesCx, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });
    const fixesDoc = openMockDocument({ fsPath: fixesPath, text: initialFixesCx });

    activate(createMockExtensionContext());
    await waitUntil(
      () => (getMockState().collections[0]?.get(fixesDoc.uri)?.length ?? 0) >= 4,
      'initial Quick Fix candidate diagnostics'
    );

    const codeActionsProvider = getMockState().providers
      .codeActions[0] as CodeActionsProviderHandle;
    const { token } = createMockCancelToken();
    const actions = await codeActionsProvider.provideCodeActions(
      fixesDoc,
      new Range(0, 0, 8, 0),
      { diagnostics: [] },
      token
    );
    expect(actions).not.toBeNull();
    if (actions === null) {
      throw new Error('Expected Quick Fix actions array.');
    }

    // [1] `MachineApplicable` (`isPreferred: true`) vs. `MaybeIncorrect` (`isPreferred: false`, `(unsafe fix)`):
    assertPrimaryQuickFix(
      actions,
      fixesDoc.uri,
      'digit-group separators',
      true,
      'W0122/ungrouped-numeric-literal',
      '100_000'
    );
    assertPrimaryQuickFix(
      actions,
      fixesDoc.uri,
      'normalize hexadecimal literal',
      true,
      'W0123/non-upper-hex-literal',
      '0xDEAD_BEEF'
    );
    assertPrimaryQuickFix(
      actions,
      fixesDoc.uri,
      'prefix the unused binding',
      false,
      'W0402/unused-binding',
      '_unused_slot'
    );
    assertPrimaryQuickFix(
      actions,
      fixesDoc.uri,
      'ambiguous Unicode character',
      false,
      'W0104/ambiguous-unicode-text',
      'C'
    );

    // [2] Secondary `@expect` suppression actions carry `isPreferred: false` for all four rules:
    for (const slug of [
      'ungrouped-numeric-literal',
      'non-upper-hex-literal',
      'unused-binding',
      'ambiguous-unicode-text',
    ]) {
      const suppressAction = findActionByTitle(actions, `Suppress \`${slug}\` with \`@expect\``);
      expect(suppressAction).toBeDefined();
      if (suppressAction !== undefined) {
        expect(suppressAction.isPreferred).toBe(false);
        expect((suppressAction.edit?.get(fixesDoc.uri).length ?? 0) > 0).toBe(true);
      }
    }

    // [2.5] `corex.fixAll` applies strictly `isPreferred` (`MachineApplicable`) fixes and skips unsafe fixes:
    openMockTextEditor(fixesDoc);
    expect(await commands.executeCommand('corex.fixAll')).toBe(true);
    expect(fixesDoc.getText()).toContain('let big_dec = 100_000_u32;');
    expect(fixesDoc.getText()).toContain('let low_hex = 0xDEAD_BEEF_u32;');
    expect(fixesDoc.getText()).toContain('let unused_slot = 7_u32;');
    expect(fixesDoc.getText()).toContain('"\u0421ache"');

    // [3] Verify in-code `@expect` suppresses fulfilled rules while `W0002` flags unfulfilled selectors:
    changeMockDocument(
      fixesDoc,
      [
        '@expect(single-char-ident, non-upper-hex-literal, reason="RFC wire mask")',
        'pub fn verify_quick_fixes(): u32 {',
        '    let c = 0xDEAD_BEEF_u32;',
        '    return c ^ (c >> 16_u32);',
        '}',
        '',
      ].join('\n')
    );
    await waitUntil(() => {
      const currentDiags = getMockState().collections[0]?.get(fixesDoc.uri) ?? [];
      return currentDiags.length === 1 && currentDiags[0]?.code === 'W0002/unused-suppression';
    }, 'W0002 unused-suppression on unfulfilled non-upper-hex-literal selector');

    const [staleCollection] = getMockState().collections;
    const staleDiag = staleCollection?.get(fixesDoc.uri)?.[0];
    expect(staleDiag).toMatchObject({
      severity: DiagnosticSeverity.Warning,
      tags: [DiagnosticTag.Unnecessary],
    });

    const pruneActions = await codeActionsProvider.provideCodeActions(
      fixesDoc,
      new Range(0, 0, 1, 0),
      { diagnostics: [] },
      token
    );
    expect(pruneActions?.[0]?.isPreferred).toBe(true);

    changeMockDocument(
      fixesDoc,
      [
        '@expect(single-char-ident, reason="RFC wire mask")',
        'pub fn verify_quick_fixes(): u32 {',
        '    let c = 0xDEAD_BEEF_u32;',
        '    return c ^ (c >> 16_u32);',
        '}',
        '',
      ].join('\n')
    );
    await waitUntil(
      () => (staleCollection?.get(fixesDoc.uri)?.length ?? -1) === 0,
      'zero diagnostics once @expect matches active rule set'
    );
  }, 20_000);

  it('survives LF & CRLF ranged mid-function break/restore edits and serves < 2 ms warm lint turnaround', async () => {
    const workspaceDir = await makeTempWorkspace();
    const protocolErrors: string[] = [];
    const pushedByUri = new Map<string, LspPublishDiagnosticsParams[]>();
    let pendingBenchDiagResolver: ((params: LspPublishDiagnosticsParams) => void) | undefined =
      undefined;
    let benchTargetUri = '';

    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      onProtocolError: (summary) => {
        protocolErrors.push(summary);
      },
      onPublishDiagnostics: (params) => {
        const normUri = Uri.parse(params.uri).toString();
        const history = pushedByUri.get(normUri) ?? [];
        history.push(params);
        pushedByUri.set(normUri, history);
        if (normUri === benchTargetUri && pendingBenchDiagResolver !== undefined) {
          const resolver = pendingBenchDiagResolver;
          pendingBenchDiagResolver = undefined;
          resolver(params);
        }
      },
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    // [1] Ranged mid-function break-and-restore resilience across both `LF` (`\n`) and `CRLF` (`\r\n`):
    for (const [variantLabel, eolSeq] of [
      ['lf', '\n'],
      ['crlf', '\r\n'],
    ] as const) {
      const filePath = path.join(workspaceDir, 'src', `ranged_${variantLabel}.cx`);
      const cleanSource = [
        'pub fn helper_calc(val_in: i32): i32 {',
        '    return val_in * 2_i32;',
        '}',
        '',
        'pub fn compute_pipeline(seed_val: i32): i32 {',
        '    let step_val = helper_calc(seed_val);',
        '    return step_val + 10_i32;',
        '}',
        '',
      ].join(eolSeq);
      await writeFile(filePath, cleanSource, 'utf8');
      const docUri = Uri.file(filePath).toString();

      notifyTextDocument(session, 'didOpen', docUri, {
        languageId: 'corex',
        text: cleanSource,
        version: 1,
      });
      await waitUntil(
        () => hasCleanDiagnosticsAtVersion(pushedByUri.get(docUri) ?? [], 1),
        `initial clean ${variantLabel} diagnostics`
      );

      const initialTokens = await requestTextDocument(
        session,
        'semanticTokens/full',
        docUri,
        {},
        isSemanticTokensPayload
      );
      expect((initialTokens?.data.length ?? 0) > 20).toBe(true);

      const tailExprRange = findSubstringRange(cleanSource, 'return step_val + 10_i32;');
      const callPos = findAnchoredPosition(cleanSource, 'let step_val =', 'helper_calc');

      // Step A: Ranged mid-function syntax break (`return step_val + 10_i32;` -> `return step_val +`):
      notifyTextDocument(session, 'didChange', docUri, {
        contentChanges: [
          {
            range: {
              end: { character: tailExprRange.end.character, line: tailExprRange.end.line },
              start: { character: tailExprRange.start.character, line: tailExprRange.start.line },
            },
            text: 'return step_val +',
          },
        ],
        textDocument: { version: 2 },
      });
      await waitUntil(
        () =>
          (pushedByUri.get(docUri)?.at(-1)?.version ?? 0) >= 2 &&
          (pushedByUri.get(docUri)?.at(-1)?.diagnostics.length ?? 0) > 0,
        `syntax-error diagnostics on ${variantLabel} ranged didChange v2`
      );
      expect(pushedByUri.get(docUri)?.at(-1)?.diagnostics[0]?.severity).toBe(1);

      const [brokenHover, brokenDef, brokenSem] = await Promise.all([
        requestTextDocument(session, 'hover', docUri, { position: callPos }, isHoverPayload),
        session.request('textDocument/definition', {
          position: callPos,
          textDocument: { uri: docUri },
        }),
        requestTextDocument(session, 'semanticTokens/full', docUri, {}, isSemanticTokensPayload),
      ]);
      expect(brokenHover).not.toBeNull();
      expect(brokenDef).not.toBeNull();
      expect((brokenSem?.data.length ?? 0) > 20).toBe(true);

      // Step B: Ranged mid-function type break (`return step_val +` -> `return step_val + "wrong_ret_type";`):
      const typeBreakExpr = 'return step_val + "wrong_ret_type";';
      notifyTextDocument(session, 'didChange', docUri, {
        contentChanges: [
          {
            range: {
              end: {
                character: tailExprRange.start.character + 'return step_val +'.length,
                line: tailExprRange.start.line,
              },
              start: { character: tailExprRange.start.character, line: tailExprRange.start.line },
            },
            text: typeBreakExpr,
          },
        ],
        textDocument: { version: 3 },
      });
      await waitUntil(
        () => hasErrorDiagnosticsAtVersion(pushedByUri.get(docUri) ?? [], 3),
        `type-error diagnostics on ${variantLabel} ranged didChange v3`
      );
      const [typeErrHover, typeErrDef, typeErrSem] = await Promise.all([
        requestTextDocument(session, 'hover', docUri, { position: callPos }, isHoverPayload),
        session.request('textDocument/definition', {
          position: callPos,
          textDocument: { uri: docUri },
        }),
        requestTextDocument(session, 'semanticTokens/full', docUri, {}, isSemanticTokensPayload),
      ]);
      expect(typeErrHover).not.toBeNull();
      expect(typeErrDef).not.toBeNull();
      expect((typeErrSem?.data.length ?? 0) > 20).toBe(true);

      // Step C: Ranged mid-function restore (`return step_val + "wrong_ret_type";` -> `return step_val + 10_i32;`) back to 0 diagnostics:
      notifyTextDocument(session, 'didChange', docUri, {
        contentChanges: [
          {
            range: {
              end: {
                character: tailExprRange.start.character + typeBreakExpr.length,
                line: tailExprRange.start.line,
              },
              start: { character: tailExprRange.start.character, line: tailExprRange.start.line },
            },
            text: 'return step_val + 10_i32;',
          },
        ],
        textDocument: { version: 4 },
      });
      await waitUntil(
        () => hasCleanDiagnosticsAtVersion(pushedByUri.get(docUri) ?? [], 4),
        `restored 0 diagnostics on ${variantLabel} ranged didChange v4`
      );
    }

    // [2] Measure `< 2 ms` warm incremental lint turnaround over ranged single-char `didChange` edits:
    const benchPath = path.join(workspaceDir, 'src', 'warm_lint.cx');
    const benchSource = [
      'pub fn mask_word(word_in: u32): u32 {',
      '    let mask_val = 0xDEAD_BEEF_u32;',
      '    return word_in ^ mask_val;',
      '}',
      '',
    ].join('\n');
    await writeFile(benchPath, benchSource, 'utf8');
    benchTargetUri = Uri.file(benchPath).toString();
    const beefSpan = findSubstringRange(benchSource, 'BEEF');
    const singleCharRange = {
      end: { character: beefSpan.end.character, line: beefSpan.end.line },
      start: { character: beefSpan.end.character - 1, line: beefSpan.end.line },
    };

    notifyTextDocument(session, 'didOpen', benchTargetUri, {
      languageId: 'corex',
      text: benchSource,
      version: 1,
    });
    await waitUntil(
      () => hasCleanDiagnosticsAtVersion(pushedByUri.get(benchTargetUri) ?? [], 1),
      'warm_lint initial clean didOpen'
    );

    function setBenchResolver(
      nextCb: ((params: LspPublishDiagnosticsParams) => void) | undefined
    ): void {
      pendingBenchDiagResolver = nextCb;
    }
    for (let i = 0; i < 4; i += 1) {
      const isLowerHex = i % 2 === 0;
      const nextVer = 2 + i;
      const pushWait = waitNextBenchDiagnostic(setBenchResolver, nextVer);
      notifyTextDocument(session, 'didChange', benchTargetUri, {
        contentChanges: [{ range: singleCharRange, text: isLowerHex ? 'f' : 'F' }],
        textDocument: { version: nextVer },
      });
      const diagBatch = await pushWait;
      expect(diagBatch.diagnostics).toHaveLength(isLowerHex ? 1 : 0);
    }

    // Coalesced 12-edit ranged burst (`v6..v17`) + warm `previousResultId` diagnostic pull (`< 2 ms`):
    const burstWait = waitNextBenchDiagnostic(setBenchResolver, 17);
    const burstStart = performance.now();
    for (let i = 0; i < 12; i += 1) {
      notifyTextDocument(session, 'didChange', benchTargetUri, {
        contentChanges: [{ range: singleCharRange, text: i % 2 === 0 ? 'f' : 'F' }],
        textDocument: { version: 6 + i },
      });
    }
    const burstDiag = await burstWait;
    expect((performance.now() - burstStart) / 12).toBeLessThan(2);
    expect(burstDiag.diagnostics).toHaveLength(0);

    const seedPull = await requestTextDocument(
      session,
      'diagnostic',
      benchTargetUri,
      {},
      isDiagnosticReport
    );
    expect(seedPull?.kind).toBe('full');
    let bestWarmPullElapsed = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 6; i += 1) {
      const pullStart = performance.now();
      const pullRes = await requestTextDocument(
        session,
        'diagnostic',
        benchTargetUri,
        { previousResultId: seedPull?.resultId },
        isDiagnosticReport
      );
      bestWarmPullElapsed = Math.min(bestWarmPullElapsed, performance.now() - pullStart);
      expect(pullRes?.kind).toBe('unchanged');
    }
    expect(bestWarmPullElapsed).toBeLessThan(2);
    expect(protocolErrors).toEqual([]);
    await stopLspClient(session);
  }, 25_000);

  it('reloads corex.toml [lint].disable live via FileSystemWatcher and updates open .cx diagnostics', async () => {
    const workspaceDir = await makeTempWorkspace();
    const tomlPath = path.join(workspaceDir, 'corex.toml');
    const reloadMainPath = path.join(workspaceDir, 'src', 'main.cx');
    const reloadMainSource = [
      'pub fn config_probe(): u32 {',
      '    let c = 0xdead_beef_u32;',
      '    return c ^ (c >> 16_u32);',
      '}',
      '',
    ].join('\n');
    await writeFile(reloadMainPath, reloadMainSource, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });
    const reloadDoc = openMockDocument({ fsPath: reloadMainPath, text: reloadMainSource });

    activate(createMockExtensionContext());
    await waitUntil(
      () => (getMockState().collections[0]?.get(reloadDoc.uri)?.length ?? 0) === 2,
      'initial W0203 + W0123 warnings before corex.toml disable reload'
    );

    const [watcher] = getMockState().watchers;
    expect(watcher).toBeDefined();
    const tomlUri = Uri.file(tomlPath);

    await writeFile(
      tomlPath,
      [
        '[package]',
        'name = "lsp-verify"',
        'version = "0.1.0"',
        'edition = "2026"',
        '',
        '[lint]',
        'disable = ["single-char-ident"]',
        '',
      ].join('\n'),
      'utf8'
    );
    watcher?.fireChange(tomlUri);
    await waitUntil(() => {
      const activeDiags = getMockState().collections[0]?.get(reloadDoc.uri) ?? [];
      return activeDiags.length === 1 && activeDiags[0]?.code === 'W0123/non-upper-hex-literal';
    }, 'warm corex.toml reload disabling single-char-ident');

    await writeFile(
      tomlPath,
      [
        '[package]',
        'name = "lsp-verify"',
        'version = "0.1.0"',
        'edition = "2026"',
        '',
        '[lint]',
        'disable = ["W0203", "non-upper-hex-literal"]',
        '',
      ].join('\n'),
      'utf8'
    );
    watcher?.fireChange(tomlUri);
    await waitUntil(
      () => (getMockState().collections[0]?.get(reloadDoc.uri)?.length ?? -1) === 0,
      'warm corex.toml reload disabling both W0203 and non-upper-hex-literal'
    );
  }, 25_000);

  it('surrounds selections inside //, /|, and /# comments with *, _, and ~ while leaving code untouched', async () => {
    setWorkspaceTrusted(false);
    activate(createMockExtensionContext());

    const docText = [
      '/| Highlights bold and italic in docstrings.',
      '/# Module header note.',
      '// Inline code comment.',
      'pub fn demo() { let ident = "https://a.b/c"; }',
    ].join('\n');
    const doc = openMockDocument({
      fsPath: path.join(EXT_ROOT, 'comment_surround.cx'),
      text: docText,
    });
    const editor = openMockTextEditor(doc);

    // Empty cursor has zero 'type' command registered:
    expect(getMockState().commands.has('type')).toBe(false);

    // Select `bold` inside `/|` docstring (line 0, cols 14..18) and press `*` twice -> `**bold**`:
    editor.selections = [new Selection(0, 14, 0, 18)];
    expect(getMockState().commands.has('type')).toBe(true);
    await commands.executeCommand('type', { text: '*' });
    expect(doc.lineAt(0).text).toBe('/| Highlights *bold* and italic in docstrings.');
    expect(editor.selection.start).toEqual({ character: 15, line: 0 });
    expect(editor.selection.end).toEqual({ character: 19, line: 0 });

    await commands.executeCommand('type', { text: '*' });
    expect(doc.lineAt(0).text).toBe('/| Highlights **bold** and italic in docstrings.');
    expect(editor.selection.start).toEqual({ character: 16, line: 0 });
    expect(editor.selection.end).toEqual({ character: 20, line: 0 });

    // Select `italic` in reverse (`anchor > active`) on line 0 (cols 33..27) and press `_` -> `_italic_`:
    editor.selections = [new Selection(0, 33, 0, 27)];
    await commands.executeCommand('type', { text: '_' });
    expect(doc.lineAt(0).text).toBe('/| Highlights **bold** and _italic_ in docstrings.');
    expect(editor.selection.isReversed).toBe(true);

    // Select `code` inside `//` comment on line 2 (cols 10..14) and `header` inside `/#` on line 1 (cols 10..16):
    editor.selections = [new Selection(1, 10, 1, 16), new Selection(2, 10, 2, 14)];
    await commands.executeCommand('type', { text: '~' });
    expect(doc.lineAt(1).text).toBe('/# Module ~header~ note.');
    expect(doc.lineAt(2).text).toBe('// Inline ~code~ comment.');

    // Typing a normal character (`x`) delegates to `default:type`:
    await commands.executeCommand('type', { text: 'x' });
    expect(
      getMockState().executedCommands.some(
        (entry) =>
          entry.command === 'default:type' && (entry.args[0] as { text?: string })?.text === 'x'
      )
    ).toBe(true);

    // Selecting `ident` or `"https://…"` in code immediately disposes the `'type'` hook:
    editor.selections = [new Selection(3, 20, 3, 25)];
    expect(getMockState().commands.has('type')).toBe(false);
    editor.selections = [new Selection(3, 37, 3, 40)];
    expect(getMockState().commands.has('type')).toBe(false);
  });

  it('serves documentSymbol outline, textDocument/codeLens, and hover across STD-04 test/bench and @cli_command items', async () => {
    const workspaceDir = await makeTempWorkspace();
    const std04FilePath = path.join(workspaceDir, 'src', 'main.cx');
    const std04Source = [
      '/# STD-04 Extension Outline & CodeLens Probe',
      '/#',
      '/# Verifies test, async test, bench, and @cli_command outline and CodeLens surfaces.',
      '',
      'use cx/cli;',
      '',
      '/| Minimal CLI configuration struct.',
      '@cli_command(name="probe", version="0.0.1")',
      '@derive(Copy, Equatable, Clone, Debug, Default, Serialize, Deserialize, Arbitrary)',
      'pub struct ProbeArgs {',
      '    /| Verbose output toggle.',
      '    @flag(short=\'v\', long="verbose")',
      '    pub is_verbose: bool = false,',
      '}',
      '',
      '/| Parses `raw_args` into `ProbeArgs`.',
      '@no_alloc',
      'pub fn run_probe(raw_args: &[str], /): ProbeArgs!cli.CliError {',
      '    return cli.parse_from_slice[ProbeArgs](raw_args);',
      '}',
      '',
      'test "unit parse empty args" {',
      '    let empty: [str; 1] = ["probe"];',
      '    let res = run_probe(&empty);',
      '    assert(res is .Ok(_));',
      '}',
      '',
      'async test "async test item outline" {',
      '    let val = @black_box(1_u64);',
      '    assert(val == 1_u64);',
      '}',
      '',
      'bench "probe parse microbench" (bencher: &mut Bencher) {',
      '    let args: [str; 1] = ["probe"];',
      '    bencher.iter(|| run_probe(&args));',
      '}',
      '',
    ].join('\n');
    await writeFile(std04FilePath, std04Source, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: getLiveBinaryPath(), 'lsp.enable': true });
    const doc = openMockDocument({ fsPath: std04FilePath, text: std04Source });

    activate(createMockExtensionContext());
    await waitUntil(
      () =>
        getMockState().providers.documentSymbol.length === 1 &&
        getMockState().providers.codeLens.length === 1 &&
        (getMockState().collections[0]?.get(doc.uri)?.length ?? -1) === 0,
      'clean STD-04 diagnostics and registered documentSymbol/codeLens providers'
    );
    expect(getMockState().commands.has('corex.runTest')).toBe(true);
    expect(getMockState().commands.has('corex.runBench')).toBe(true);

    const { token } = createMockCancelToken();
    const [codeLensProvider] = getMockState().providers
      .codeLens as readonly CodeLensProviderHandle[];
    const mappedLenses = await codeLensProvider?.provideCodeLenses(doc, token);
    expect(
      (mappedLenses ?? []).map((lens) => [
        lens.range.start.line,
        lens.command?.command,
        lens.command?.title,
      ])
    ).toEqual([
      [0, 'corex.runTest', '$(play)\u00A0 Run all tests'],
      [7, 'corex.runMain', '$(play)\u00A0 Run'],
      [21, 'corex.runTest', '$(play)\u00A0 Run test'],
      [27, 'corex.runTest', '$(play)\u00A0 Run test'],
      [32, 'corex.runBench', '$(play)\u00A0 Run bench'],
    ]);

    const [symProvider] = getMockState().providers
      .documentSymbol as readonly DocumentSymbolProviderHandle[];
    const symbols = (await symProvider?.provideDocumentSymbols(doc, token)) as
      | readonly { readonly name: string }[]
      | null;
    expect(symbols).not.toBeNull();
    const symbolNames = new Set<string>();
    for (const sym of symbols ?? []) {
      symbolNames.add(sym.name);
    }
    expect(symbolNames.has('ProbeArgs')).toBe(true);
    expect(symbolNames.has('run_probe')).toBe(true);
    expect(symbolNames.has('"unit parse empty args"')).toBe(true);
    expect(symbolNames.has('"async test item outline"')).toBe(true);
    expect(symbolNames.has('"probe parse microbench"')).toBe(true);

    const [hoverProvider] = getMockState().providers.hover as readonly HoverProviderHandle[];
    const parsePos = findAnchoredPosition(std04Source, 'cli.parse_from_slice', 'parse_from_slice');
    const hoverRes = await hoverProvider?.provideHover(doc, parsePos, token);
    const hoverMd =
      typeof hoverRes?.contents === 'string'
        ? hoverRes.contents
        : ((hoverRes?.contents as MockMarkdownString | undefined)?.value ?? '');
    expect(hoverMd).toContain('parse_from_slice');

    // Direct wire check on `textDocument/codeLens` over the live Stage-0 server:
    const lensClient = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(lensClient);
    const docUriStr = doc.uri.toString();
    notifyTextDocument(lensClient, 'didOpen', docUriStr, {
      languageId: 'corex',
      text: std04Source,
      version: 1,
    });
    const rawLenses = await lensClient.request('textDocument/codeLens', {
      textDocument: { uri: docUriStr },
    });
    expect(Array.isArray(rawLenses)).toBe(true);
    const lenses = rawLenses as readonly {
      readonly command?: {
        readonly arguments?: readonly unknown[];
        readonly command?: string;
        readonly title?: string;
      };
    }[];
    expect(lenses.map((lens) => [lens.command?.command, lens.command?.title])).toEqual([
      ['corex.runTest', '$(play)\u00A0 Run all tests'],
      ['corex.runMain', '$(play)\u00A0 Run'],
      ['corex.runTest', '$(play)\u00A0 Run test'],
      ['corex.runTest', '$(play)\u00A0 Run test'],
      ['corex.runBench', '$(play)\u00A0 Run bench'],
    ]);
  }, 45_000);

  it('hydrates corex.peekLocations arguments, dispatches corex.runMain, forwards = completion trigger context, and gates provideCodeLenses on corex.codeLens.enable', async () => {
    const mockDir = await mkdtemp(path.join(tmpdir(), 'corex-phase114h-codelens-'));
    createdTempDirs.push(mockDir);
    await mkdir(path.join(mockDir, 'src'), { recursive: true });
    const mainPath = path.join(mockDir, 'src', 'main.cx');
    const implPath = path.join(mockDir, 'src', 'impls.cx');
    const mainUriStr = Uri.file(mainPath).toString();
    const implUriStr = Uri.file(implPath).toString();
    const sampleText = 'pub trait Marker {}\npub fn main() {}\n';
    await writeFile(mainPath, sampleText, 'utf8');
    await writeFile(implPath, 'pub struct ImplA {}\n', 'utf8');

    const mockServerScript = [
      'let buf = Buffer.alloc(0);',
      'let lastCompletionContext = null;',
      'function send(msg) {',
      '  const body = JSON.stringify(msg);',
      String.raw`  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);`,
      '}',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      String.raw`    const sep = buf.indexOf("\r\n\r\n");`,
      '    if (sep < 0) break;',
      String.raw`    const match = /content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));`,
      '    if (!match) break;',
      '    const len = Number(match[1]);',
      '    if (buf.length < sep + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(sep + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { codeLensProvider: {} } } });',
      '    } else if (msg.method === "textDocument/codeLens") {',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: [',
      '          {',
      '            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 16 } },',
      '            command: {',
      '              title: "1 implementation",',
      '              command: "corex.peekLocations",',
      `              arguments: [${JSON.stringify(mainUriStr)}, { line: 0, character: 10 }, [{ uri: ${JSON.stringify(implUriStr)}, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 16 } } }]],`,
      '            },',
      '          },',
      '          {',
      '            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 13 } },',
      String.raw`            command: { title: "$(play)\u00A0 Run", command: "corex.runMain", arguments: [msg.params.textDocument.uri] },`,
      '          },',
      '        ],',
      '      });',
      '    } else if (msg.method === "textDocument/completion") {',
      '      lastCompletionContext = msg.params.context || null;',
      '      const isSuppressedEq = lastCompletionContext && lastCompletionContext.triggerKind === 2 && lastCompletionContext.triggerCharacter === "=";',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: { isIncomplete: false, items: isSuppressedEq ? [] : [{ label: "manual_ok", kind: 6 }] },',
      '      });',
      '    } else if (msg.method === "shutdown") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '    } else if (msg.method === "exit") {',
      '      process.exit(0);',
      '    }',
      '  }',
      '});',
    ].join('\n');
    await writeFile(path.join(mockDir, 'lsp'), mockServerScript, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([mockDir]);
    setWorkspaceConfig({ executablePath: process.execPath, 'lsp.enable': true });
    const mainDoc = openMockDocument({ fsPath: mainPath, text: sampleText });
    openMockTextEditor(mainDoc);

    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'Phase 11.4h mock CodeLens LSP ready'
    );

    await assertPhase114hPeekAndRunMain(mainDoc, mainUriStr, implUriStr);
    await assertPhase114hToggleAndTrigger(mainDoc);
  });

  it('dispatches corex.runTest and corex.runBench in a reused integrated terminal across shells and gates untrusted workspaces', async () => {
    const workspaceDir = await makeTempWorkspace();
    const testFilePath = path.join(workspaceDir, 'src', 'main.cx');
    const sourceText = 'test "unit parse empty args" {\n    assert(true);\n}\n';
    await writeFile(testFilePath, sourceText, 'utf8');

    const binPath = getLiveBinaryPath();
    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({ executablePath: binPath, 'lsp.enable': false });
    const doc = openMockDocument({ fsPath: testFilePath, text: sourceText });
    const directDocPath = doc.uri.fsPath;
    const parsedDocPath = Uri.parse(doc.uri.toString()).fsPath;
    openMockTextEditor(doc);

    activate(createMockExtensionContext());
    await waitUntil(
      () =>
        getMockState().commands.has('corex.runTest') &&
        getMockState().commands.has('corex.runBench'),
      'registered corex.runTest and corex.runBench commands'
    );

    // PowerShell: prefixes `&`, quotes with `'…'`, doubles `'`, strips outer wire quotes, and reuses terminal.
    setMockShellPath(String.raw`C:\Program Files\PowerShell\7\pwsh.exe`);
    await commands.executeCommand(
      'corex.runTest',
      doc.uri.toString(),
      '"unit parse \'empty\' args"'
    );
    expect(getMockState().terminals).toHaveLength(1);
    const [firstTerm] = getMockState().terminals;
    expect(firstTerm?.name).toBe('CoreX');
    expect(firstTerm?.cwd).toBe(Uri.file(workspaceDir).fsPath);
    expect(firstTerm?.isShown).toBe(true);
    expect(firstTerm?.isLastPreserveFocus).toBe(true);
    expect(firstTerm?.sentTexts).toEqual([
      `& '${binPath}' test --filter 'unit parse ''empty'' args' '${parsedDocPath}'`,
    ]);

    await commands.executeCommand('corex.runBench', doc.uri, 'probe parse microbench');
    expect(getMockState().terminals).toHaveLength(1);
    expect(firstTerm?.sentTexts).toEqual([
      `& '${binPath}' test --filter 'unit parse ''empty'' args' '${parsedDocPath}'`,
      `& '${binPath}' bench --filter 'probe parse microbench' '${directDocPath}'`,
    ]);

    // Missing filter argument falls back cleanly to active `.cx` file without `--filter`.
    await commands.executeCommand('corex.runTest');
    expect(firstTerm?.sentTexts[2]).toBe(`& '${binPath}' test '${directDocPath}'`);

    // Exited terminal is disposed and recreated; POSIX shell omits `&` and escapes `'` as `'\''`.
    if (firstTerm) {
      firstTerm.exitStatus = { code: 0 };
    }
    setMockShellPath('/bin/bash');
    await commands.executeCommand('corex.runTest', doc.uri.toString(), "it's green");
    expect(firstTerm?.isDisposed).toBe(true);
    expect(getMockState().terminals).toHaveLength(2);
    const [, posixTerm] = getMockState().terminals;
    expect(posixTerm?.sentTexts).toEqual([
      String.raw`'${binPath}' test --filter 'it'\''s green' '${parsedDocPath}'`,
    ]);

    // `cmd.exe` wraps arguments in double quotes and escapes embedded `"` as `""`.
    if (posixTerm) {
      posixTerm.exitStatus = { code: 0 };
    }
    setMockShellPath(String.raw`C:\Windows\System32\cmd.exe`);
    await commands.executeCommand('corex.runBench', doc.uri.toString(), 'quote "x" bench');
    expect(getMockState().terminals).toHaveLength(3);
    const cmdTerm = getMockState().terminals.at(-1);
    expect(cmdTerm?.sentTexts).toEqual([
      `"${binPath}" bench --filter "quote ""x"" bench" "${parsedDocPath}"`,
    ]);

    // Untrusted workspace blocks execution and displays a Workspace Trust warning toast.
    setWorkspaceTrusted(false);
    await commands.executeCommand('corex.runTest', doc.uri.toString(), 'blocked');
    expect(cmdTerm?.sentTexts).toHaveLength(1);
    expect(getMockState().warningMessages[0]?.message).toBe('Grant Workspace Trust to run CoreX.');

    await deactivate();
    expect(cmdTerm?.isDisposed).toBe(true);
  });

  it('registers [".", "@", ":", "/", "^", "=", "!", "?", "["] completion triggers, wraps insertTextFormat=2 SnippetString, maps additionalTextEdits, and applies workspace/willRenameFiles edits', async () => {
    const mockDir = await mkdtemp(path.join(tmpdir(), 'corex-phase114a-mock-'));
    createdTempDirs.push(mockDir);
    await mkdir(path.join(mockDir, 'src'), { recursive: true });
    const mainPath = path.join(mockDir, 'src', 'main.cx');
    const oldModPath = path.join(mockDir, 'src', 'old_mod.cx');
    const newModPath = path.join(mockDir, 'src', 'new_mod.cx');
    const mainUriStr = Uri.file(mainPath).toString();
    const initialMainText = [
      'use ./old_mod.Helper;',
      '',
      'pub fn run(): u32 => Helper.calc();',
      '',
    ].join('\n');
    await writeFile(mainPath, initialMainText, 'utf8');

    const mockServerScript = [
      'let buf = Buffer.alloc(0);',
      'let renameCalls = 0;',
      'function send(msg) {',
      '  const body = JSON.stringify(msg);',
      String.raw`  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);`,
      '}',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      String.raw`    const sep = buf.indexOf("\r\n\r\n");`,
      '    if (sep < 0) break;',
      String.raw`    const match = /content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));`,
      '    if (!match) break;',
      '    const len = Number(match[1]);',
      '    if (buf.length < sep + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(sep + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: {',
      '          capabilities: {',
      '            completionProvider: { triggerCharacters: [".", "@", ":", "/", "^", "=", "!", "?", "["] },',
      '          },',
      '          serverInfo: { name: "corex-lsp-mock", version: "0.1.0" },',
      '        },',
      '      });',
      '    } else if (msg.method === "textDocument/completion") {',
      '      send({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: {',
      '          isIncomplete: false,',
      '          items: [',
      '            {',
      '              label: "File",',
      '              kind: 22,',
      '              insertTextFormat: 1,',
      '              detail: "pub struct File (auto-import cx/fs)",',
      '              textEdit: {',
      '                newText: "File",',
      '                range: { start: { line: 2, character: 21 }, end: { line: 2, character: 23 } },',
      '              },',
      '              additionalTextEdits: [',
      '                {',
      String.raw`                  newText: "use cx/fs.File;\n",`,
      '                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },',
      '                },',
      '              ],',
      '            },',
      '            {',
      '              label: "Helper",',
      '              kind: 22,',
      '              detail: "pub struct Helper",',
      '            },',
      '            {',
      '              label: ": input:",',
      '              kind: 15,',
      '              filterText: ":input",',
      '              insertTextFormat: 2,',
      '              detail: "Document parameter `input`",',
      '              textEdit: {',
      String.raw`                newText: ": input: \${1:description}\$0",`,
      '                range: { start: { line: 1, character: 3 }, end: { line: 1, character: 4 } },',
      '              },',
      '            },',
      '            {',
      '              label: "=> return",',
      '              kind: 15,',
      '              insertTextFormat: 2,',
      String.raw`              insertText: "=> \$0",`,
      '              detail: "Return value semantics",',
      '            },',
      '          ],',
      '        },',
      '      });',
      '    } else if (msg.method === "workspace/willRenameFiles") {',
      '      renameCalls += 1;',
      '      const files = (msg.params && msg.params.files) || [];',
      '      if (renameCalls === 1 && files.length === 1) {',
      '        send({',
      '          jsonrpc: "2.0",',
      '          id: msg.id,',
      '          result: {',
      '            changes: {',
      `              [${JSON.stringify(mainUriStr)}]: [`,
      '                {',
      '                  newText: "use ./new_mod.Helper;",',
      '                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 21 } },',
      '                },',
      '              ],',
      '            },',
      '          },',
      '        });',
      '      } else {',
      '        send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '      }',
      '    } else if (msg.method === "shutdown") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
      '    } else if (msg.method === "exit") {',
      '      process.exit(0);',
      '    }',
      '  }',
      '});',
    ].join('\n');
    await writeFile(path.join(mockDir, 'lsp'), mockServerScript, 'utf8');

    setWorkspaceTrusted(true);
    setWorkspaceFolders([mockDir]);
    setWorkspaceConfig({
      executablePath: process.execPath,
      'lsp.enable': true,
      'trace.server': 'verbose',
    });

    const mainDoc = openMockDocument({ fsPath: mainPath, text: initialMainText });
    activate(createMockExtensionContext());
    await waitUntil(
      () => getMockState().statusBarItems[0]?.text === '$(check-all) CoreX',
      'Phase 11.4c mock LSP server ready'
    );

    // [1] Registered completion trigger characters include `/`, `^`, and DR-27 docstring `=`, `!`, `?`, `[`:
    expect(getMockState().providers.completionTriggerCharacters).toEqual([
      '.',
      '@',
      ':',
      '/',
      '^',
      '=',
      '!',
      '?',
      '[',
    ]);

    // [2] `provideCompletionItems` forwards `additionalTextEdits` and wraps `insertTextFormat === 2` in `SnippetString`:
    const [completionProvider] = getMockState().providers
      .completion as readonly CompletionProviderHandle[];
    if (completionProvider === undefined) {
      throw new Error('Expected registered CompletionItemProvider.');
    }
    const completionList = await completionProvider.provideCompletionItems(
      mainDoc,
      new Position(2, 23),
      createMockCancelToken().token
    );
    if (completionList === null) {
      throw new Error('Expected non-null CompletionList.');
    }
    expect(completionList.isIncomplete).toBe(false);
    expect(completionList.items).toHaveLength(4);
    const [fileItem, helperItem, paramSnippetItem, retSnippetItem] = completionList.items;
    expect(fileItem).toMatchObject({
      additionalTextEdits: [{ newText: 'use cx/fs.File;\n', range: new Range(0, 0, 0, 0) }],
      insertText: 'File',
      label: 'File',
      range: new Range(2, 21, 2, 23),
    });
    expect(helperItem).toMatchObject({
      additionalTextEdits: undefined,
      insertText: undefined,
      label: 'Helper',
    });
    expect(paramSnippetItem?.insertText instanceof SnippetString).toBe(true);
    expect(paramSnippetItem).toMatchObject({
      filterText: ':input',
      insertText: { value: [': input: $', '{1:description}$0'].join('') },
      label: ': input:',
      range: new Range(1, 3, 1, 4),
    });
    expect(retSnippetItem?.insertText instanceof SnippetString).toBe(true);
    expect(retSnippetItem).toMatchObject({
      insertText: { value: '=> $0' },
      label: '=> return',
      range: undefined,
    });

    // [3] `workspace.onWillRenameFiles` filters non-`file:` URIs and applies cross-file `use` edits:
    const appliedEdits = await fireWillRenameFiles([
      { newUri: Uri.file(newModPath), oldUri: Uri.file(oldModPath) },
      { newUri: Uri.parse('untitled:Scratch-2'), oldUri: Uri.parse('untitled:Scratch-1') },
    ]);
    expect(appliedEdits).toHaveLength(1);
    expect(mainDoc.getText()).toContain('use ./new_mod.Helper;');

    // [4] `null` server response and non-`file:`-only renames resolve cleanly without spurious edits:
    const nullEdits = await fireWillRenameFiles([
      { newUri: Uri.file(oldModPath), oldUri: Uri.file(newModPath) },
    ]);
    expect(nullEdits).toEqual([]);

    const traceLinesBeforeVirtual = getMockState().outputChannels[0]?.lines.length ?? 0;
    const virtualOnlyEdits = await fireWillRenameFiles([
      { newUri: Uri.parse('untitled:Virtual-B'), oldUri: Uri.parse('untitled:Virtual-A') },
    ]);
    expect(virtualOnlyEdits).toEqual([]);
    expect(getMockState().outputChannels[0]?.lines.length).toBe(traceLinesBeforeVirtual);
  });

  it('verifies live Stage-0 Phase 11.4a multi-target impl, ^label rename, and ranged : ReturnType break/restore', async () => {
    const workspaceDir = await makeTempWorkspace();
    const geomPath = path.join(workspaceDir, 'src', 'geom.cx');
    const mainPath = path.join(workspaceDir, 'src', 'lib.cx');
    const geomSource = [
      '/# Geometry fixture for Phase 11.4a live LSP verification.',
      '',
      '@soa',
      '@derive(Copy, Equatable, Debug)',
      'pub struct Particle {',
      '    pub pos_x: i32,',
      '    pub pos_y: i32,',
      '}',
      '',
      'pub fn make_particle(pos_x: i32, pos_y: i32, /): Particle => Particle { pos_x, pos_y };',
      '',
    ].join('\n');
    const mainSource = [
      '/# Root library exercising Phase 11.4a LSP surfaces.',
      '',
      'use ./geom.{Particle, make_particle};',
      '',
      'pub struct AlphaBox { pub val: i32 }',
      'pub struct BetaBox { pub val: i32 }',
      '',
      'impl AlphaBox | BetaBox {',
      '    pub fn shared_step(&self, delta: i32, /): i32 => self.val + delta;',
      '}',
      '',
      'pub fn run_pipeline(items: &[i32], alpha: AlphaBox, beta: BetaBox, /): i32 {',
      '    let pt: Particle = make_particle(1_i32, 2_i32);',
      '    var total = pt.pos_x + alpha.shared_step(1_i32) + beta.shared_step(2_i32);',
      '    let bonus: i32? = ^scan_loop for entry, idx in items {',
      '        match entry {',
      '            whole := candidate where candidate > (idx as% i32) => {',
      '                _ = whole;',
      '                break ^scan_loop candidate;',
      '            }',
      '            _ => continue ^scan_loop,',
      '        }',
      '    };',
      '    total +%= bonus orelse 0_i32;',
      '    return total;',
      '}',
      '',
    ].join('\n');
    await writeFile(geomPath, geomSource, 'utf8');
    await writeFile(mainPath, mainSource, 'utf8');

    const geomUri = Uri.file(geomPath).toString();
    const mainUri = Uri.file(mainPath).toString();
    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    notifyTextDocument(session, 'didOpen', geomUri, {
      languageId: 'corex',
      text: geomSource,
      version: 1,
    });
    notifyTextDocument(session, 'didOpen', mainUri, {
      languageId: 'corex',
      text: mainSource,
      version: 1,
    });

    const cleanDiag = await requestTextDocument(
      session,
      'diagnostic',
      mainUri,
      {},
      isDiagnosticReport
    );
    expect(cleanDiag).toMatchObject({ items: [], kind: 'full' });

    // [1] Multi-target `impl AlphaBox | BetaBox` hover (`Self ∈ {AlphaBox, BetaBox}`) and 3-site deduplicated rename:
    const selfPos = findAnchoredPosition(mainSource, '=> self.val + delta;', 'self');
    const selfHover = await requestTextDocument(
      session,
      'hover',
      mainUri,
      { position: selfPos },
      isHoverPayload
    );
    expect(JSON.stringify(selfHover)).toContain('Self ∈ {AlphaBox, BetaBox}');

    const stepCallPos = findAnchoredPosition(mainSource, 'beta.shared_step(2_i32)', 'shared_step');
    const stepRename = await requestTextDocument(
      session,
      'rename',
      mainUri,
      { newName: 'advance_val', position: stepCallPos },
      isWorkspaceEditPayload
    );
    expect(extractFirstFileEdits(stepRename)).toHaveLength(3);

    // [2] Symmetric `^scan_loop` prepareRename & 3-site rename (`^scan_loop for`, `break ^scan_loop`, `continue ^scan_loop`):
    const caretRange = findSubstringRange(mainSource, '^scan_loop candidate');
    const prepCaret = await requestTextDocument(
      session,
      'prepareRename',
      mainUri,
      { position: { character: caretRange.start.character, line: caretRange.start.line } },
      isPrepareRenamePayload
    );
    expect(prepCaret).toMatchObject({ placeholder: 'scan_loop' });

    const lblRename = await requestTextDocument(
      session,
      'rename',
      mainUri,
      {
        newName: 'find_item',
        position: { character: caretRange.start.character + 2, line: caretRange.start.line },
      },
      isWorkspaceEditPayload
    );
    expect(extractFirstFileEdits(lblRename)).toHaveLength(3);

    // [3] Ranged `didChange` break-and-restore deleting `: i32` return type after `:`:
    const retSpan = findSubstringRange(mainSource, '): i32 {');
    const delRange = {
      end: { character: retSpan.start.character + 6, line: retSpan.start.line },
      start: { character: retSpan.start.character + 3, line: retSpan.start.line },
    };
    notifyTextDocument(session, 'didChange', mainUri, {
      contentChanges: [{ range: delRange, text: '' }],
      textDocument: { version: 2 },
    });
    const brokenPull = await requestTextDocument(
      session,
      'diagnostic',
      mainUri,
      {},
      isDiagnosticReport
    );
    expect(brokenPull).toMatchObject({ kind: 'full' });
    if (brokenPull?.kind === 'full') {
      expect(brokenPull.items.length).toBeGreaterThan(0);
    }

    const liveHover = await requestTextDocument(
      session,
      'hover',
      mainUri,
      { position: selfPos },
      isHoverPayload
    );
    expect(liveHover).not.toBeNull();

    notifyTextDocument(session, 'didChange', mainUri, {
      contentChanges: [{ range: { end: delRange.start, start: delRange.start }, text: 'i32' }],
      textDocument: { version: 3 },
    });
    const restoredPull = await requestTextDocument(
      session,
      'diagnostic',
      mainUri,
      {},
      isDiagnosticReport
    );
    expect(restoredPull).toMatchObject({ items: [], kind: 'full' });
  }, 30_000);

  it('verifies live Stage-0 Phase 11.4a : TypeHole, / VFS & ImportMap completions, and workspace/willRenameFiles', async () => {
    const workspaceDir = await makeTempWorkspace();
    const geomPath = path.join(workspaceDir, 'src', 'geom.cx');
    const mainPath = path.join(workspaceDir, 'src', 'lib.cx');
    const geomSource = 'pub struct UnimportedMatrix {\n    pub diag: i32,\n}\n';
    const mainSource =
      'use ./geom.UnimportedMatrix;\n\npub fn check(mat: UnimportedMatrix): i32 => mat.diag;\n';
    await writeFile(geomPath, geomSource, 'utf8');
    await writeFile(mainPath, mainSource, 'utf8');

    const geomUri = Uri.file(geomPath).toString();
    const mainUri = Uri.file(mainPath).toString();
    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    expect(session.initializeResult.capabilities.completionProvider?.triggerCharacters).toEqual(
      expect.arrayContaining(['.', '@', ':', '/', '^'])
    );

    notifyTextDocument(session, 'didOpen', geomUri, {
      languageId: 'corex',
      text: geomSource,
      version: 1,
    });
    notifyTextDocument(session, 'didOpen', mainUri, {
      languageId: 'corex',
      text: mainSource,
      version: 1,
    });

    const probeUri = Uri.file(path.join(workspaceDir, 'src', 'probe.cx')).toString();
    notifyTextDocument(session, 'didOpen', probeUri, {
      languageId: 'corex',
      text: 'use cx/\npub fn make_mat(): UnimportedM {\n}\n',
      version: 1,
    });
    const slashComp = await session.request('textDocument/completion', {
      position: { character: 7, line: 0 },
      textDocument: { uri: probeUri },
    });
    expect(JSON.stringify(slashComp)).toContain('"label":"fs"');

    const holeComp = await session.request('textDocument/completion', {
      position: { character: 30, line: 1 },
      textDocument: { uri: probeUri },
    });
    const holeJson = JSON.stringify(holeComp);
    expect(holeJson).toContain('"label":"UnimportedMatrix"');
    expect(holeJson).toContain('use ./geom.UnimportedMatrix;');
    notifyTextDocument(session, 'didClose', probeUri, {});

    const movedGeomUri = Uri.file(path.join(workspaceDir, 'src', 'math', 'geom2d.cx')).toString();
    const fileMoveEdit = await session.request('workspace/willRenameFiles', {
      files: [{ newUri: movedGeomUri, oldUri: geomUri }],
    });
    expect(JSON.stringify(fileMoveEdit)).toContain('"newText":"./math/geom2d"');

    const fixUri = Uri.file(path.join(workspaceDir, 'src', 'fix_save.cx')).toString();
    notifyTextDocument(session, 'didOpen', fixUri, {
      languageId: 'corex',
      text: `// ${'x'.repeat(155)}.\npub fn demo(name: str): str {\n    let _a = f#"static"#;\n    let _b = f#"hi {name}"#;\n    return name;\n}\n`,
      version: 1,
    });
    const fixDiag = await session.request('textDocument/diagnostic', {
      textDocument: { uri: fixUri },
    });
    expect(JSON.stringify(fixDiag)).toContain('W0124/line-too-long');
    const fixAllActs = await session.request('textDocument/codeAction', {
      context: { diagnostics: [], only: ['source.fixAll.corex'] },
      range: { end: { character: 0, line: 6 }, start: { character: 0, line: 0 } },
      textDocument: { uri: fixUri },
    });
    const fixAllJson = JSON.stringify(fixAllActs);
    expect(fixAllJson).toContain('"kind":"source.fixAll.corex"');
    expect(fixAllJson).toContain(String.raw`\"static\"`);
    expect(fixAllJson).toContain(String.raw`f\"hi {name}\"`);
  }, 30_000);

  it('verifies live Stage-0 Phase 11.4b modal casts, bit_field Int[W] hover, tuple .0, SW-035 := rename, and ranged break/restore', async () => {
    const workspaceDir = await makeTempWorkspace();
    const showcasePath = path.join(workspaceDir, 'src', 'phase114b.cx');
    const showcaseSource = [
      'pub trait ByteProbe {',
      '    fn read_byte(&self): u8;',
      '}',
      '',
      '@derive(Copy, Equatable, Debug)',
      'pub enum WireOp: u8[4] {',
      '    Cont = 0,',
      '    Ping = 9,',
      '}',
      '',
      '@derive(Copy, Equatable, Debug)',
      'pub bit_field WireHeader: u16 {',
      '    pub fin: bool,',
      '    _: 3 = 0,',
      '    pub opcode_raw: u8[4],',
      '    _: 1 = 0,',
      '    pub pay_len: u8[7],',
      '}',
      '',
      '@repr(transparent) @derive(Copy, Equatable, Debug)',
      'pub struct SlotId(pub u32);',
      '',
      'pub struct CellPair {',
      '    pub cells: [u32; 2],',
      '}',
      '',
      'impl CellPair {',
      '    pub subscript(idx: usize, /): u32 {',
      '        & => self.cells[idx],',
      '        &mut => &mut self.cells[idx],',
      '    }',
      '}',
      '',
      'pub fn probe_phase114b(slot_id: SlotId, raw_val: u64, scale_val: f64, reader_view: &dyn ByteProbe): u32 {',
      '    let low_byte = raw_val as% u8;',
      '    let sat_byte = scale_val as| u8;',
      '    let wire_op: WireOp = (low_byte & 0x0F_u8) as? WireOp orelse .Cont;',
      '    let hdr = WireHeader {',
      '        fin: wire_op == .Ping,',
      '        opcode_raw: low_byte & 0x0F_u8,',
      '        pay_len: sat_byte & 0x7F_u8,',
      '    };',
      '    var pair = CellPair { cells: [slot_id.0, hdr.pay_len as u32] };',
      '    let first_cell: u32 = pair[0_usize];',
      '    pair[1_usize] = first_cell + 1_u32;',
      '    let null_ptr: *mut u8 = .null;',
      '    let fmt_txt = f"{tag_txt: str := "ok"}-{tag_txt}";',
      '    _ = (reader_view, null_ptr, fmt_txt);',
      '    return pair[1_usize];',
      '}',
      '',
    ].join('\n');
    await writeFile(showcasePath, showcaseSource, 'utf8');

    const showcaseUri = Uri.file(showcasePath).toString();
    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: workspaceDir,
      workspaceFolders: [{ name: 'lsp-verify-114b', uri: Uri.file(workspaceDir).toString() }],
    });
    spawnedClients.push(session);

    notifyTextDocument(session, 'didOpen', showcaseUri, {
      languageId: 'corex',
      text: showcaseSource,
      version: 1,
    });

    const cleanDiag = await session.request('textDocument/diagnostic', {
      textDocument: { uri: showcaseUri },
    });
    expect(JSON.stringify(cleanDiag)).toContain('"items":[]');

    const payLenHover = await session.request('textDocument/hover', {
      position: { character: 9, line: 16 },
      textDocument: { uri: showcaseUri },
    });
    const payLenJson = JSON.stringify(payLenHover);
    expect(payLenJson).toContain('pay_len');
    expect(payLenJson).toContain('9..=15');

    const tupleProjHover = await session.request('textDocument/hover', {
      position: { character: 42, line: 42 },
      textDocument: { uri: showcaseUri },
    });
    expect(JSON.stringify(tupleProjHover)).toContain('.0: u32');

    const walrusRename = await session.request('textDocument/rename', {
      newName: 'tag_label',
      position: { character: 23, line: 46 },
      textDocument: { uri: showcaseUri },
    });
    expect(JSON.stringify(walrusRename)).toContain('tag_label');

    // Incremental ranged break (`as%` -> `as` triggering E0451 + Quick Fix) and restore:
    notifyTextDocument(session, 'didChange', showcaseUri, {
      contentChanges: [
        {
          range: { end: { character: 30, line: 34 }, start: { character: 27, line: 34 } },
          text: 'as',
        },
      ],
      version: 2,
    });
    const lossyDiag = (await session.request('textDocument/diagnostic', {
      textDocument: { uri: showcaseUri },
    })) as { items?: unknown[] };
    expect(JSON.stringify(lossyDiag)).toContain('E0451');

    const castQuickFixes = await session.request('textDocument/codeAction', {
      context: { diagnostics: lossyDiag.items ?? [] },
      range: { end: { character: 29, line: 34 }, start: { character: 27, line: 34 } },
      textDocument: { uri: showcaseUri },
    });
    expect(JSON.stringify(castQuickFixes)).toContain('as%');

    notifyTextDocument(session, 'didChange', showcaseUri, {
      contentChanges: [
        {
          range: { end: { character: 29, line: 34 }, start: { character: 27, line: 34 } },
          text: 'as%',
        },
      ],
      version: 3,
    });
    const restoredDiag = await session.request('textDocument/diagnostic', {
      textDocument: { uri: showcaseUri },
    });
    expect(JSON.stringify(restoredDiag)).toContain('"items":[]');
  }, 30_000);

  it('verifies live Stage-0 Phase 11.4c ADR-27D structured hover, bit-8 documentation semantic tokens, snippet completions, [SymbolPath] nav, bidirectional F2 rename, & . auto-import merge, and ranged didChange', async () => {
    const workspaceDir = await makeTempWorkspace();
    const fsSimPath = path.join(workspaceDir, 'src', 'fs_sim.cx');
    const codecPath = path.join(workspaceDir, 'src', 'codec.cx');
    const mainPath = path.join(workspaceDir, 'src', 'main.cx');

    const fsSimSource = [
      '/# Filesystem Error and Handle Fixture',
      '/#',
      '/# Links [FsError] and [FileHandle] for Phase 11.4c live LSP verification.',
      '',
      '/| Leaf stream failure classification.',
      '@derive(Copy, Equatable, Debug)',
      'pub enum IoLeafError {',
      '    /| Caller lacked read access to stream.',
      '    PermissionDenied,',
      '    /| Stream closed before end of frame.',
      '    UnexpectedEof,',
      '}',
      '',
      '/| Composite filesystem failure wrapping [IoLeafError].',
      '@derive(Copy, Equatable, Debug, From)',
      'pub enum FsError {',
      '    /| Input buffer had zero bytes.',
      '    EmptyInput,',
      '    /| Wrapped leaf stream failure.',
      '    @from',
      '    Io(IoLeafError),',
      '    /| Decoded magnitude exceeded target bounds.',
      '    Overflow,',
      '}',
      '',
      '/| Open file descriptor handle exported for auto-import merge checks.',
      '@derive(Copy, Equatable, Debug)',
      'pub struct FileHandle {',
      '    /| Underlying OS descriptor number.',
      '    pub raw_fd: i32,',
      '}',
      '',
    ].join('\n');

    const codecSource = [
      '/# Auxiliary Codec Module for DR-33 Dual Import Checks',
      '',
      '/| Framing flag exported alongside `codec` module namespace.',
      '@derive(Copy, Equatable, Debug)',
      'pub enum CodecFlag {',
      '    /| Strict canonical framing mode.',
      '    Strict,',
      '    /| Relaxed streaming mode.',
      '    Lenient,',
      '}',
      '',
      '/| Returns `1` when `flag` is `.Strict`.',
      '@no_alloc @no_panic',
      'pub fn flag_weight(flag: CodecFlag, /): u32 =>',
      '    match flag {',
      '        .Strict => 1_u32,',
      '        .Lenient => 0_u32,',
      '    };',
      '',
    ].join('\n');

    const mainSource = [
      '/# Phase 11.4c Structured Docstring and Dual-Import Probe',
      '/#',
      '/# Links [./fs_sim.FsError] and [`parse_record`] across module headers.',
      '',
      'use ./codec & .CodecFlag;',
      'use ./fs_sim;',
      '',
      '/| Decodes a base-`radix_base` record into `mut_out`, or `.None` when empty.',
      '/|',
      '/| Rejects out-of-range digits with [fs_sim.FsError.Overflow].',
      '/|',
      '/| : T: Target decoded element type.',
      '/| : ALIGN: Guaranteed pointer alignment in bytes.',
      '/| : input_buf: Raw input slice without leading whitespace.',
      '/| : mut_out: Destination slot updated in place.',
      '/| : radix_base: Positional numeric base in `2..=36`.',
      '/| = Decoded element when a record header is present.',
      '/| ! EmptyInput: `input_buf` had zero length.',
      '/| ! Io.PermissionDenied: Underlying stream lacked read access.',
      '/| ! Overflow: Magnitude exceeded target bounds.',
      '/| ? Header marker indicated an absent record.',
      '/| unsafe: Caller must uphold `ALIGN`-byte alignment invariants.',
      '@no_alloc @no_panic',
      'pub unsafe fn parse_record[T: Copy, const ALIGN: usize](',
      '    input_buf: &[u8],',
      '    mut_out: &mut T,',
      '    /,',
      '    *,',
      '    radix_base: u32 = 10_u32,',
      '): T?!fs_sim.FsError {',
      '    if input_buf.is_empty() {',
      '        return .Err(.EmptyInput);',
      '    }',
      '    if radix_base > 36_u32 {',
      '        return .Err(.Overflow);',
      '    }',
      '    if input_buf.get_copy(0_usize) == .Some(0_u8) {',
      '        return .Ok(.None);',
      '    }',
      '    let copied_val: T = mut_out.*;',
      '    mut_out.* = copied_val;',
      '    return .Ok(.Some(copied_val));',
      '}',
      '',
      '/| Invokes [`parse_record`] with explicit `.named_arg` syntax and `codec` dual import.',
      '@no_alloc @no_panic',
      'pub fn invoke_parser(buf: &[u8], slot: &mut u32, /): u32?!fs_sim.FsError {',
      '    let bonus: u32 = codec.flag_weight(CodecFlag.Strict);',
      '    slot.* +%= bonus;',
      '    return unsafe {',
      '        parse_record[u32, 4_usize](buf, slot, radix_base=16_u32)',
      '    };',
      '}',
      '',
    ].join('\n');

    await Promise.all([
      writeFile(fsSimPath, fsSimSource, 'utf8'),
      writeFile(codecPath, codecSource, 'utf8'),
      writeFile(mainPath, mainSource, 'utf8'),
    ]);

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({
      executablePath: getLiveBinaryPath(),
      'lsp.enable': true,
      'trace.server': 'verbose',
    });
    setActiveColorThemeKind(2);

    const fsSimDoc = openMockDocument({ fsPath: fsSimPath, text: fsSimSource });
    const codecDoc = openMockDocument({ fsPath: codecPath, text: codecSource });
    const mainDoc = openMockDocument({ fsPath: mainPath, text: mainSource });

    activate(createMockExtensionContext());
    await waitUntil(() => {
      const state = getMockState();
      const [coll] = state.collections;
      return (
        state.statusBarItems[0]?.text === '$(check-all) CoreX' &&
        coll?.get(mainDoc.uri)?.length === 0 &&
        coll?.get(fsSimDoc.uri)?.length === 0 &&
        coll?.get(codecDoc.uri)?.length === 0
      );
    }, 'live Phase 11.4c workspace ready with 0 diagnostics');

    const mockState = getMockState();
    const { token } = createMockCancelToken();
    const hoverProvider = mockState.providers.hover[0] as HoverProviderHandle;
    const defProvider = mockState.providers.definition[0] as DefinitionProviderHandle;
    const semProvider = mockState.providers
      .documentSemanticTokens[0] as SemanticTokensProviderHandle;
    const completionProvider = mockState.providers.completion[0] as CompletionProviderHandle;
    const sigHelpProvider = mockState.providers.signatureHelp[0] as SignatureHelpProviderHandle;
    const renameProvider = mockState.providers.rename[0] as RenameProviderHandle;

    await assertPhase114cStructuredHoverAndSigHelp(
      mainDoc,
      mainSource,
      hoverProvider,
      sigHelpProvider,
      token
    );
    const headerFsErrPos = await assertPhase114cSemanticTokensAndNav(
      mainDoc,
      fsSimDoc,
      mainSource,
      semProvider,
      defProvider,
      hoverProvider,
      token
    );
    await assertPhase114cBidirectionalRename(mainDoc, fsSimDoc, mainSource, renameProvider, token);
    await assertPhase114cSnippetCompletionsAndAutoImport(
      mainDoc,
      mainSource,
      completionProvider,
      token
    );
    await assertPhase114cDocLintsAndRangedBreakRestore(
      mainDoc,
      mainSource,
      headerFsErrPos,
      semProvider,
      hoverProvider,
      defProvider,
      token
    );

    const traceLog = (mockState.outputChannels[0]?.lines ?? []).join('\n');
    expect(traceLog).not.toContain('-32603');
    expect(traceLog).not.toContain('internal compiler error');
  }, 45_000);

  it('verifies live Stage-0 Phase 11.4c zero diagnostics, quiet DR-33 use semantic tokens, and Safety hover on real stdlib/cx/{lib,cli,serde}.cx and core/mem.cx', async () => {
    const corpusRelPaths = [
      ['stdlib', 'cx', 'lib.cx'],
      ['stdlib', 'cx', 'cli.cx'],
      ['stdlib', 'cx', 'serde.cx'],
      ['core', 'mem.cx'],
    ] as const;

    const corpusFiles = await Promise.all(
      corpusRelPaths.map(async (segments) => {
        const filePath = path.resolve(COREX_ROOT, ...segments);
        const text = await readFile(filePath, 'utf8');
        return { filePath, relLabel: segments.join('/'), text, uri: Uri.file(filePath).toString() };
      })
    );

    const protocolErrors: string[] = [];
    const session = await startLspClient({
      binaryPath: getLiveBinaryPath(),
      cwd: COREX_ROOT,
      isInternalCore: true,
      onProtocolError: (summary) => {
        protocolErrors.push(summary);
      },
      workspaceFolders: [{ name: 'corex', uri: Uri.file(COREX_ROOT).toString() }],
    });
    spawnedClients.push(session);

    for (const entry of corpusFiles) {
      notifyTextDocument(session, 'didOpen', entry.uri, {
        languageId: 'corex',
        text: entry.text,
        version: 1,
      });
    }

    for (const entry of corpusFiles) {
      await assertCorpusEntryPhase114c(session, entry);
    }

    expect(protocolErrors).toEqual([]);
    await stopLspClient(session);
  }, 60_000);

  it('verifies live Stage-0 Phase 11.4f STD-09 @constructor Path SEM_TOK_STRUCT, / & /= hover and definition, cross-file Path completions, E0405 quick-fix CodeAction, and zero diagnostics on stdlib/cx/{path,diff,encoding,uri}.cx', async () => {
    const workspaceDir = await makeTempWorkspace();
    const mainPath = path.join(workspaceDir, 'src', 'main.cx');
    const std09Source = [
      '/# Phase 11.4f (`STD-09`) Live LSP Verification Probe',
      '',
      'use cx/fs;',
      'use cx/path & .{Path, PathBuf};',
      'use cx/uri;',
      '',
      '/| Exercises `@constructor Path`, sealed `/` & `/=`, and cross-file `Path` methods.',
      'pub fn inspect_std09(): usize {',
      '    let chained: PathBuf = Path("src") / "mir" / "sast.cx";',
      '    let mod_view: Path = path.Path("stdlib");',
      '    let root_view: Path = cx.path.Path("core");',
      '    var acc: PathBuf = mod_view / root_view;',
      '    acc /= "lib.cx";',
      '    let interp = f"{Path("pkg") / "mod.cx"}";',
      '    let exists_flag = fs.Path("src").exists();',
      '    let parsed_uri = uri.Uri.parse("file:///a");',
      '    _ = exists_flag;',
      '    _ = parsed_uri.ok();',
      '    return chained.len() + acc.len() + interp.len();',
      '}',
      '',
    ].join('\n');

    await writeFile(mainPath, std09Source, 'utf8');
    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({
      executablePath: getLiveBinaryPath(),
      'lsp.enable': true,
      'trace.server': 'verbose',
    });

    const mainDoc = openMockDocument({ fsPath: mainPath, text: std09Source });
    activate(createMockExtensionContext());
    await waitUntil(() => {
      const state = getMockState();
      return (
        state.statusBarItems[0]?.text === '$(check-all) CoreX' &&
        (state.collections[0]?.get(mainDoc.uri)?.length ?? -1) === 0
      );
    }, 'live Phase 11.4f STD-09 workspace ready with 0 diagnostics');

    const mockState = getMockState();
    const { token } = createMockCancelToken();
    const semProvider = mockState.providers
      .documentSemanticTokens[0] as SemanticTokensProviderHandle;
    const hoverProvider = mockState.providers.hover[0] as HoverProviderHandle;
    const defProvider = mockState.providers.definition[0] as DefinitionProviderHandle;
    const completionProvider = mockState.providers.completion[0] as CompletionProviderHandle;
    const codeActionsProvider = mockState.providers.codeActions[0] as CodeActionsProviderHandle;

    await assertPhase114fSemTokensHoverAndDef(
      mainDoc,
      std09Source,
      semProvider,
      hoverProvider,
      defProvider,
      token
    );
    await assertPhase114fCompletionsAndQuickFix(
      mainDoc,
      std09Source,
      completionProvider,
      codeActionsProvider,
      token
    );

    const traceLog = (mockState.outputChannels[0]?.lines ?? []).join('\n');
    expect(traceLog).not.toContain('-32603');
    expect(traceLog).not.toContain('internal compiler error');
    await deactivate();

    await assertPhase114fStdlibCorpusClean();
  }, 60_000);

  it('verifies live Stage-0 Phase 11.4g func-cyan custom operators, @attr(key=val) IntelliSense, W0401 unreachable fading, accurate allocator hover summaries, ranged didChange resilience, and stdlib/cx/{path,encoding,color}.cx & core/mem.cx dogfooding', async () => {
    const workspaceDir = await makeTempWorkspace();
    const schemaPath = path.join(workspaceDir, 'src', 'schema.cx');
    const mainPath = path.join(workspaceDir, 'src', 'main.cx');

    const schemaSource = [
      '/# Custom Attribute Schema Fixture for Phase 11.4g Live LSP Verification',
      '',
      '/| Declarative route metadata schema for `@my_attr(…)` annotations.',
      '@attribute_schema(targets=.Function | .Struct) @derive(Copy, Equatable, Debug)',
      'pub struct MyAttr {',
      '    /| Maximum retry attempts before aborting the operation.',
      '    pub max_retries: u32 = 3_u32,',
      '    /| Telemetry span tag attached to traces.',
      '    pub span_tag: str = "core",',
      '    /| Enables strict payload verification when `true`.',
      '    pub strict_check: bool = false,',
      '}',
      '',
    ].join('\n');

    const mainSource = [
      '/# Phase 11.4g Live LSP Verification Probe',
      '',
      'use ./schema.my_attr;',
      '',
      '@compile_assert(@size_of[usize]() >= 4_usize, "32-bit+ pointer target required");',
      '',
      '/| Bitflag wrapper exercising custom `|` and `|=` `SEM_TOK_METHOD` (`11`) styling via `merge`.',
      '@derive(Copy, Equatable, Debug)',
      'pub struct FlagMask {',
      '    /| Packed flag bits.',
      '    pub bits: u32,',
      '}',
      '',
      'impl FlagMask {',
      '    /| Merges `rhs` over `self` (`self | rhs` and `self |= rhs`).',
      '    @no_alloc @no_panic',
      '    pub fn merge(self, rhs: Self, /): Self => Self { bits: self.bits | rhs.bits };',
      '}',
      '',
      '/| Scoped RAII guard exercising `Phase 11.4g` `with` context-manager finalization.',
      'pub struct CustomGuard {',
      '    /| Guard payload token.',
      '    pub token: u32,',
      '}',
      '',
      'impl AutoDrop for CustomGuard {',
      '    /| Discharges `self` automatically on `with` scope exit.',
      '    @no_alloc @no_panic',
      '    pub fn drop(&mut self) {',
      '        self.token = 0_u32;',
      '    }',
      '}',
      '',
      '/| Two-cell ring exercising custom `subscript` `[` and `]` `SEM_TOK_METHOD` tokens.',
      'pub struct RingPair {',
      '    /| Backing fixed two-element storage.',
      '    pub slots: [u32; 2],',
      '}',
      '',
      'impl RingPair {',
      '    /| Indexes `self.slots` by shared or mutable borrow.',
      '    @no_alloc',
      '    pub subscript(idx: usize, /): u32 {',
      '        & => self.slots[idx],',
      '        &mut => &mut self.slots[idx],',
      '    }',
      '}',
      '',
      '/| Inline lexical sub-module exercising `SW-047` `[pub] mod Sub { … }`.',
      'pub mod Sub {',
      '    /| Returns the constant sub-module base offset.',
      '    @no_alloc @no_panic',
      '    pub fn base_offset(): u32 => 7_u32;',
      '}',
      '',
      '/| Route configuration annotated with `@my_attr`.',
      '@my_attr(max_retries=5_u32, span_tag="alpha")',
      'pub struct RouteCfg {',
      '    /| Base port number.',
      '    pub port: u32,',
      '}',
      '',
      '/| Exercises custom operators, `with` guards, `Sub`, and `@my_attr`.',
      '@my_attr(max_retries=2_u32, strict_check=true)',
      'pub fn exercise_phase114g(prim_slice: &[u32], delta_in: i32, /): usize {',
      '    var mask_acc = FlagMask { bits: 1_u32 } | FlagMask { bits: 2_u32 };',
      '    mask_acc |= FlagMask { bits: 4_u32 };',
      '',
      '    var ring_buf = RingPair { slots: [3_u32, 4_u32] };',
      '    ring_buf[1_usize] = ring_buf[0_usize] + Sub.base_offset();',
      '',
      '    let prim_math: i32 = delta_in + 10_i32 - 2_i32;',
      '    var prim_quot: u32 = 20_u32 / 4_u32;',
      '    prim_quot /= 2_u32;',
      '    var prim_bits: u32 = (1_u32 | 2_u32) + prim_slice[0_usize] + prim_quot;',
      '    prim_bits |= 8_u32;',
      '    var guard_sum = prim_bits + mask_acc.bits;',
      '    with mut guard_slot := (CustomGuard { token: prim_bits }) {',
      '        guard_slot.token +%= 1_u32;',
      '        guard_sum +%= guard_slot.token + (RouteCfg { port: 80_u32 }.port);',
      '    }',
      '    if prim_math > 0_i32 and prim_math < 100_i32 {',
      '        guard_sum +%= 1_u32;',
      '    }',
      '    return guard_sum as usize;',
      '}',
      '',
    ].join('\n');

    await Promise.all([
      writeFile(schemaPath, schemaSource, 'utf8'),
      writeFile(mainPath, mainSource, 'utf8'),
    ]);

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({
      executablePath: getLiveBinaryPath(),
      'lsp.enable': true,
      'trace.server': 'verbose',
    });

    const schemaDoc = openMockDocument({ fsPath: schemaPath, text: schemaSource });
    const mainDoc = openMockDocument({ fsPath: mainPath, text: mainSource });
    activate(createMockExtensionContext());
    await waitUntil(
      () => {
        const state = getMockState();
        const [coll] = state.collections;
        return (
          state.statusBarItems[0]?.text === '$(check-all) CoreX' &&
          coll?.get(schemaDoc.uri)?.length === 0 &&
          coll?.get(mainDoc.uri)?.length === 0
        );
      },
      'live Phase 11.4g workspace ready with 0 diagnostics',
      20_000
    );

    const mockState = getMockState();
    const { token } = createMockCancelToken();
    const semProvider = mockState.providers
      .documentSemanticTokens[0] as SemanticTokensProviderHandle;
    const hoverProvider = mockState.providers.hover[0] as HoverProviderHandle;
    const defProvider = mockState.providers.definition[0] as DefinitionProviderHandle;
    const refProvider = mockState.providers.references[0] as ReferenceProviderHandle;
    const completionProvider = mockState.providers.completion[0] as CompletionProviderHandle;
    const renameProvider = mockState.providers.rename[0] as RenameProviderHandle;

    await assertPhase114gCustomOperatorTokensAndDelta(mainDoc, mainSource, semProvider, token);
    await assertPhase114gAttrKeyIntelliSense(
      mainDoc,
      schemaDoc,
      mainSource,
      schemaSource,
      hoverProvider,
      defProvider,
      refProvider,
      completionProvider,
      renameProvider,
      token
    );
    const fnHover = await hoverProvider.provideHover(
      mainDoc,
      findAnchoredPosition(mainSource, 'pub fn exercise_phase114g(', 'exercise_phase114g'),
      token
    );
    assertCleanHoverContractFooter(
      (fnHover?.contents as MockMarkdownString | undefined)?.value ?? '',
      'exercise_phase114g'
    );
    await assertPhase114gRangedBreakAndRestore(
      mainDoc,
      mainSource,
      semProvider,
      hoverProvider,
      defProvider,
      token
    );
    await assertPhase114gUnreachableFading(workspaceDir);

    const traceLog = (mockState.outputChannels[0]?.lines ?? []).join('\n');
    expect(traceLog).not.toContain('-32603');
    expect(traceLog).not.toContain('internal compiler error');
    await deactivate();

    await assertPhase114gStdlibDogfoodCorpus();
  }, 120_000);

  it('verifies live Stage-0 Phase 11.4h DR-34 key=val & key= punning, [T; _] hover, func-cyan @intrinsics, 100% @attribute key/atom hover+completion, Codicon CodeLenses, and F2 pun rename', async () => {
    const workspaceDir = await makeTempWorkspace();
    const extraImplPath = path.join(workspaceDir, 'src', 'extra_impl.cx');
    const mainPath = path.join(workspaceDir, 'src', 'main.cx');

    const extraImplSource = [
      '/# Sibling Trait Implementation Fixture for Phase 11.4h Live CodeLens Verification',
      '',
      'use ./main.Measurable;',
      '',
      '// ---------------------------------------- TYPES ----------------------------------------',
      '',
      '/| Secondary implementor discovered across workspace modules.',
      'pub struct RemoteMeter {',
      '    /| Base reading.',
      '    pub reading: u32,',
      '}',
      '',
      '// ------------------------------------- PUBLIC API --------------------------------------',
      '',
      'impl Measurable for RemoteMeter {',
      '    /| Returns the remote meter reading.',
      '    pub fn measure(&self): u32 => self.reading;',
      '}',
      '',
    ].join('\n');

    const mainSource = [
      '/# Phase 11.4h (`DR-34`) Live Stage-0 LSP Verification Probe',
      '',
      'pub use ./extra_impl.RemoteMeter;',
      '',
      '// ---------------------------------------- TYPES ----------------------------------------',
      '',
      '/| Trait exercising cross-file `2 implementations` Codicon-paired CodeLens.',
      'pub trait Measurable {',
      '    /| Computes a 32-bit metric.',
      '    fn measure(&self): u32;',
      '}',
      '',
      '/| Cache-line aligned record exercising `BUILTIN_ATTRIBUTE_SPECS_MAP` key/atom hover & completion.',
      '@repr(C, align=.CacheLine, zero_pad=true)',
      '@derive(Copy, Equatable)',
      'pub struct AlignedSlot {',
      '    /| Slot value.',
      '    pub word: u32,',
      '}',
      '',
      '// --------------------------------------- CONSTS ----------------------------------------',
      '',
      '/| Lookup table exercising `[u32; _]` inferred-length hover (`_ = 3_usize`).',
      'pub const SAMPLE_LUT: [u32; _] = [10_u32, 20_u32, 30_u32];',
      '',
      '// ------------------------------------- PUBLIC API --------------------------------------',
      '',
      'impl Measurable for AlignedSlot {',
      '    /| Returns the aligned slot word.',
      '    pub fn measure(&self): u32 => self.word;',
      '}',
      '',
      '/| Scales `loc` for `key=val` and postfix `key=` punning verification.',
      '/|',
      '/| : scale: Multiplicative weight.',
      '/| : loc: Caller site tag.',
      '/| = Weighted step score.',
      'pub fn trace_step(*, scale: u32 = 2_u32, loc: u32): u32 => loc * scale;',
      '',
      '/| Formats punned `trace_step(loc=)` inside an `f"…"` interpolation hole.',
      'pub comptime fn render_hole(loc: u32, /): str => f"{trace_step(loc=)}";',
      '',
      '/| Exercises `[_; 8] = [0_u8; _]`, func-cyan `@size_of`, and `alt_loc` pun contraction.',
      'pub fn probe_alt_contraction(): usize {',
      '    let zero_buf: [_; 8] = [0_u8; _];',
      '    let alt_loc: u32 = 5;',
      '    let step_val: u32 = trace_step(scale=1_u32, loc=alt_loc);',
      '    return @size_of[AlignedSlot]() + zero_buf.len() + (step_val as usize);',
      '}',
      '',
      '// ---------------------------------------- MAIN -----------------------------------------',
      '',
      '/| Executable entrypoint surfacing `$(play) Run` CodeLens.',
      'pub fn main(): i32 {',
      '    let loc: u32 = 12;',
      '    let direct_val: u32 = trace_step(scale=3_u32, loc=);',
      '    let hole_str: str = comptime render_hole(4_u32);',
      '    let slot = AlignedSlot { word: SAMPLE_LUT[0] };',
      '    let remote = RemoteMeter { reading: SAMPLE_LUT[1] };',
      '    let total = direct_val + slot.measure() + remote.measure() + (hole_str.len() as% u32);',
      '    return (total as% i32) + (probe_alt_contraction() as% i32);',
      '}',
      '',
      '// ---------------------------------------- TESTS ----------------------------------------',
      '',
      'test "dr34 lut length" {',
      '    @compile_assert(SAMPLE_LUT.len() == 3_usize);',
      '}',
      '',
      'test "dr34 aligned slot size" {',
      '    @compile_assert(@size_of[AlignedSlot]() >= 64_usize);',
      '}',
      '',
      'bench "dr34 trace step" (bencher: &mut Bencher) {',
      '    _ = bencher;',
      '    _ = trace_step(scale=2_u32, loc=1_u32);',
      '}',
      '',
    ].join('\n');

    await Promise.all([
      writeFile(extraImplPath, extraImplSource, 'utf8'),
      writeFile(mainPath, mainSource, 'utf8'),
    ]);

    setWorkspaceTrusted(true);
    setWorkspaceFolders([workspaceDir]);
    setWorkspaceConfig({
      'codeLens.enable': true,
      executablePath: getLiveBinaryPath(),
      'lsp.enable': true,
      'trace.server': 'verbose',
    });

    const extraImplDoc = openMockDocument({ fsPath: extraImplPath, text: extraImplSource });
    const mainDoc = openMockDocument({ fsPath: mainPath, text: mainSource });
    activate(createMockExtensionContext());
    await waitUntil(
      () => {
        const state = getMockState();
        const [coll] = state.collections;
        return (
          state.statusBarItems[0]?.text === '$(check-all) CoreX' &&
          coll?.get(extraImplDoc.uri)?.length === 0 &&
          coll?.get(mainDoc.uri)?.length === 0
        );
      },
      'live Phase 11.4h DR-34 workspace ready with 0 diagnostics',
      20_000
    );

    const mockState = getMockState();
    const { token } = createMockCancelToken();
    const semProvider = mockState.providers
      .documentSemanticTokens[0] as SemanticTokensProviderHandle;
    const hoverProvider = mockState.providers.hover[0] as HoverProviderHandle;
    const defProvider = mockState.providers.definition[0] as DefinitionProviderHandle;
    const completionProvider = mockState.providers.completion[0] as CompletionProviderHandle;
    const codeLensProvider = mockState.providers.codeLens[0] as CodeLensProviderHandle;
    const renameProvider = mockState.providers.rename[0] as RenameProviderHandle;

    await assertPhase114hSemTokensAndHoleHovers(
      mainDoc,
      mainSource,
      semProvider,
      hoverProvider,
      defProvider,
      token
    );
    await assertPhase114hBuiltinAttrHover(mainDoc, mainSource, hoverProvider, token);
    await assertPhase114hBuiltinAttrCompletions(mainDoc, mainSource, completionProvider, token);
    await assertPhase114hCodiconCodeLenses(mainDoc, codeLensProvider, token);
    await assertPhase114hPunBidirectionalRename(mainDoc, mainSource, renameProvider, token);

    const traceLog = (mockState.outputChannels[0]?.lines ?? []).join('\n');
    expect(traceLog).not.toContain('-32603');
    expect(traceLog).not.toContain('internal compiler error');
    await deactivate();
  }, 60_000);
});
