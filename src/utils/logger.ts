/**
 * Logger – Lazy monochrome logging to the dedicated `CoreX` VS Code output channel.
 *
 * Defers `OutputChannel` allocation until the first diagnostic, lifecycle event, or JSON-RPC
 * trace entry is emitted so extension activation incurs zero host UI overhead.
 *
 * Truncates untrusted error details and trace payloads to bounded sizes using monochrome glyphs.
 */

// oxlint-disable-next-line unicorn/prefer-export-from -- value binding avoids esbuild CJS getter re-export overhead
import {
  CodeAction,
  CodeActionKind,
  CodeLens,
  commands,
  CompletionItem,
  CompletionList,
  Diagnostic,
  DiagnosticRelatedInformation,
  DocumentHighlight,
  DocumentSymbol,
  env,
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
  SnippetString,
  SymbolInformation,
  TextEdit,
  ThemeColor,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
} from 'vscode';
import type { OutputChannel } from 'vscode';
import { ErrCtor } from '@/binary';

// --------------------------------------- CONSTS ----------------------------------------

/** Shared display title (`'CoreX'`). */
export const COREX_TITLE = 'CoreX';

/** Shared mangleable alias for `vscode.window`. */
export const vsWindow = window;

/** Shared mangleable alias for `vscode.workspace`. */
export const vsWorkspace = workspace;

export {
  CodeAction,
  CodeActionKind,
  CodeLens,
  commands,
  CompletionItem,
  CompletionList,
  Diagnostic,
  DiagnosticRelatedInformation,
  DocumentHighlight,
  DocumentSymbol,
  env,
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
  SnippetString,
  SymbolInformation,
  TextEdit,
  ThemeColor,
  Uri,
  WorkspaceEdit,
};

// -------------------------------------- INTERNALS --------------------------------------

/** Lazily initialized singleton VS Code output channel instance. */
let outputChannel: OutputChannel | undefined = undefined;

/** Returns the `CoreX` `'log'` output channel, creating it lazily on first access. */
function ensureChannel(): OutputChannel {
  return (outputChannel ??= vsWindow.createOutputChannel(COREX_TITLE, 'log'));
}

/**
 * Appends a timestamped monochrome log line with an optional bounded detail block.
 *
 * @param glyph       Monochrome prefix symbol (`•`, `⚠`, `✗`, `▸ ->`, `▸ <-`).
 * @param message     Primary log summary text.
 * @param detail      Optional caught error or JSON-RPC trace payload.
 * @param maxLength   Maximum UTF-16 code-unit length for `detail`.
 */
function appendLogLine(glyph: string, message: string, detail?: unknown, maxLength = 4096): void {
  const errText = detail instanceof ErrCtor ? (detail.stack ?? detail.message) : `${detail ?? ''}`;
  ensureChannel().appendLine(
    `[${new Date().toISOString()}] ${glyph} ${message}${
      errText && `\n${errText.length > maxLength ? `${errText.slice(0, maxLength)}…` : errText}`
    }`
  );
}

// ------------------------------------- PUBLIC API --------------------------------------

/** Returns the `CoreX` `'log'` output channel, creating it lazily on first access. */
export const getOutputChannel = ensureChannel;

/**
 * Reveals the `CoreX` output channel in the VS Code panel.
 *
 * @param isPreservingFocus   Whether editor focus should remain unchanged (`false` by default).
 */
export function showOutputChannel(isPreservingFocus?: boolean): void {
  ensureChannel().show(Boolean(isPreservingFocus));
}

/** Appends informational, warning, and error lifecycle messages to the `CoreX` output channel. */
export const [logInfo, logWarn, logError] = ([...'•⚠✗'] as [string, string, string]).map(
  (glyph) => (message: string, error?: unknown) => appendLogLine(glyph, message, error)
) as [
  (message: string, error?: unknown) => void,
  (message: string, error?: unknown) => void,
  (message: string, error?: unknown) => void,
];

/**
 * Appends a JSON-RPC 2.0 traffic trace entry to the `CoreX` output channel.
 *
 * @param direction   Message direction (`'send'` to server or `'receive'` from server).
 * @param summary     Concise method/id header line.
 * @param payload     Optional serialized JSON body when `corex.trace.server` is `'verbose'`.
 */
export function logTrace(direction: 'send' | 'receive', summary: string, payload?: string): void {
  appendLogLine(`▸ ${direction[0] === 's' ? '->' : '<-'}`, summary, payload, 16_384);
}

/** Disposes the `CoreX` output channel if it was initialized. */
export function disposeLogger(): void {
  outputChannel?.dispose();
  outputChannel = undefined;
}
