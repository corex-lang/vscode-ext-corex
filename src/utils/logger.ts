/**
 * Logger – Lazy monochrome logging to the dedicated `CoreX` VS Code `LogOutputChannel`.
 *
 * Defers `LogOutputChannel` allocation until the first diagnostic, lifecycle event, or JSON-RPC
 * trace entry is emitted so extension activation incurs zero host UI overhead.
 *
 * Uses native VS Code log-level channels without double-prepending manual timestamps, truncates
 * untrusted payloads to bounded sizes, and decodes Windows `NTSTATUS` and POSIX exit codes.
 */

import { window } from 'vscode';
import type { LogOutputChannel } from 'vscode';

// --------------------------------------- CONSTS ----------------------------------------

/** Output channel display name in the VS Code panel. */
const OUTPUT_CHANNEL_NAME = 'CoreX';

/** Maximum UTF-16 code-unit length for formatted error details before `…` truncation. */
const MAX_DETAIL_LENGTH = 4096;

/** Maximum UTF-16 code-unit length for verbose JSON-RPC trace payloads before `…` truncation. */
const MAX_TRACE_PAYLOAD_LENGTH = 16_384;

/** Two-to-the-32nd modulus converting signed 32-bit negative exit codes to unsigned 32-bit integers. */
const UINT32_MODULUS = 4_294_967_296;

/** Common Windows `NTSTATUS` crash codes indexed by unsigned 32-bit status code for $O(1)$ lookup. */
const WIN_NTSTATUS_NAMES: ReadonlyMap<number, string> = new Map<number, string>([
  [0x80_00_00_03, 'STATUS_BREAKPOINT'],
  [0xc0_00_00_05, 'STATUS_ACCESS_VIOLATION'],
  [0xc0_00_00_1d, 'STATUS_ILLEGAL_INSTRUCTION'],
  [0xc0_00_00_94, 'STATUS_INTEGER_DIVIDE_BY_ZERO'],
  [0xc0_00_00_fd, 'STATUS_STACK_OVERFLOW'],
  [0xc0_00_01_3a, 'STATUS_CONTROL_C_EXIT'],
  [0xc0_00_03_74, 'STATUS_HEAP_CORRUPTION'],
  [0xc0_00_04_09, 'STATUS_STACK_BUFFER_OVERRUN'],
  [0xc0_00_04_1d, 'STATUS_FATAL_USER_CALLBACK_EXCEPTION'],
]);

/** Common POSIX termination signals mapped to concise descriptions for $O(1)$ lookup. */
const POSIX_SIGNAL_DESCRIPTIONS: ReadonlyMap<string, string> = new Map<string, string>([
  ['SIGABRT', 'abort'],
  ['SIGBUS', 'bus error'],
  ['SIGFPE', 'floating-point exception'],
  ['SIGILL', 'illegal instruction'],
  ['SIGINT', 'interrupted'],
  ['SIGKILL', 'killed'],
  ['SIGPIPE', 'broken pipe'],
  ['SIGSEGV', 'segmentation fault'],
  ['SIGTERM', 'terminated'],
]);

// -------------------------------------- INTERNALS --------------------------------------

/** Lazily initialized singleton VS Code `LogOutputChannel` instance. */
let outputChannel: LogOutputChannel | undefined = undefined;

/** Returns the `CoreX` `LogOutputChannel`, creating it lazily on first access. */
function ensureChannel(): LogOutputChannel {
  outputChannel ??= window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  return outputChannel;
}

/**
 * Formats a monochrome log message with an optional bounded detail block (no manual timestamp).
 *
 * @param glyph       Monochrome prefix symbol (`•`, `⚠`, `✗`, `▸ ->`, `▸ <-`).
 * @param message     Primary log summary text.
 * @param detail      Optional caught error or JSON-RPC trace payload.
 * @param maxLength   Maximum UTF-16 code-unit length for `detail`.
 */
function formatLogEntry(
  glyph: string,
  message: string,
  detail?: unknown,
  maxLength = MAX_DETAIL_LENGTH
): string {
  let suffix = '';
  if (detail !== undefined && detail !== null && detail !== '') {
    const rawText = detail instanceof Error ? (detail.stack ?? detail.message) : String(detail);
    if (rawText.length > 0) {
      suffix = `\n${rawText.length > maxLength ? `${rawText.slice(0, maxLength)}…` : rawText}`;
    }
  }
  return `${glyph} ${message}${suffix}`;
}

// ------------------------------------- PUBLIC API --------------------------------------

/** Returns the `CoreX` `LogOutputChannel`, creating it lazily on first access. */
export function getOutputChannel(): LogOutputChannel {
  return ensureChannel();
}

/**
 * Reveals the `CoreX` output channel in the VS Code panel.
 *
 * @param isPreservingFocus   Whether editor focus should remain unchanged (`false` by default).
 */
export function showOutputChannel(isPreservingFocus = false): void {
  ensureChannel().show(Boolean(isPreservingFocus));
}

/**
 * Emits a debug lifecycle message (`•`) to the `CoreX` `LogOutputChannel`.
 *
 * @param message   Primary debug summary text.
 * @param detail    Optional detail payload.
 */
export function logDebug(message: string, detail?: unknown): void {
  ensureChannel().debug(formatLogEntry('•', message, detail));
}

/**
 * Emits an informational lifecycle message (`•`) to the `CoreX` `LogOutputChannel`.
 *
 * @param message   Primary informational summary text.
 * @param error     Optional detail or error payload.
 */
export function logInfo(message: string, error?: unknown): void {
  ensureChannel().info(formatLogEntry('•', message, error));
}

/**
 * Emits a non-fatal warning message (`⚠`) to the `CoreX` `LogOutputChannel`.
 *
 * @param message   Primary warning summary text.
 * @param error     Optional detail or error payload.
 */
export function logWarn(message: string, error?: unknown): void {
  ensureChannel().warn(formatLogEntry('⚠', message, error));
}

/**
 * Emits an error message (`✗`) to the `CoreX` `LogOutputChannel`.
 *
 * @param message   Primary error summary text.
 * @param error     Optional caught exception or error detail.
 */
export function logError(message: string, error?: unknown): void {
  ensureChannel().error(formatLogEntry('✗', message, error));
}

/**
 * Emits a JSON-RPC 2.0 traffic trace entry (`▸`) to the `CoreX` `LogOutputChannel`.
 *
 * @param direction   Message direction (`'send'` to server or `'receive'` from server).
 * @param summary     Concise method/id header line.
 * @param payload     Optional serialized JSON body when `corex.trace.server` is `'verbose'`.
 */
export function logTrace(direction: 'send' | 'receive', summary: string, payload?: string): void {
  ensureChannel().trace(
    formatLogEntry(
      direction === 'send' ? '▸ ->' : '▸ <-',
      summary,
      payload,
      MAX_TRACE_PAYLOAD_LENGTH
    )
  );
}

/**
 * Formats a child-process exit code and signal into a human-readable diagnostic string.
 *
 * @param exitCode   Process exit status (`number | null`), signed or unsigned 32-bit on Windows.
 * @param signal     Termination signal (`NodeJS.Signals | null`), if terminated by signal.
 */
export function formatProcessExitDetail(
  exitCode: number | null,
  signal: NodeJS.Signals | null
): string {
  const parts: string[] = [];
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) {
    const truncCode = Math.trunc(exitCode);
    const unsignedCode =
      truncCode < 0 && truncCode >= -2_147_483_648 ? truncCode + UINT32_MODULUS : truncCode;
    if (unsignedCode === 0xff_ff_ff_ff) {
      parts.push('code -1 (0xFFFFFFFF: unhandled error / panic)');
    } else if (unsignedCode >= 0x80_00_00_00 && unsignedCode <= 0xff_ff_ff_ff) {
      const hexTag = `0x${unsignedCode.toString(16).toUpperCase().padStart(8, '0')}`;
      const ntName = WIN_NTSTATUS_NAMES.get(unsignedCode);
      parts.push(
        ntName === undefined
          ? `code ${truncCode} (${hexTag})`
          : `code ${truncCode} (${hexTag} ${ntName})`
      );
    } else {
      parts.push(`code ${truncCode}`);
    }
  }
  if (typeof signal === 'string' && signal.length > 0) {
    const sigDesc = POSIX_SIGNAL_DESCRIPTIONS.get(signal);
    parts.push(sigDesc === undefined ? `signal ${signal}` : `signal ${signal} (${sigDesc})`);
  }
  return parts.length > 0 ? parts.join(', ') : 'unknown exit reason';
}

/** Disposes the `CoreX` `LogOutputChannel` if it was initialized. */
export function disposeLogger(): void {
  outputChannel?.dispose();
  outputChannel = undefined;
}
