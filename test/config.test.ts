/**
 * Configuration & Logger Tests – Unit verification for `src/config.ts` and `src/utils/logger.ts`.
 *
 * Exercises untrusted setting normalization, default fallbacks, cache invalidation, server-restart
 * diffing, lazy `OutputChannel` creation, monochrome `•`/`⚠`/`✗`/`▸` formatting, and `…` truncation.
 *
 * Resets all `vscode` host mock state and singleton caches in `afterEach` for hermetic isolation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COREX_CONFIG_SECTION,
  DEFAULT_EXTENSION_CONFIG,
  hasServerRestartConfigChange,
  invalidateConfigCache,
  isInternalCoreMode,
  isTraceServerMode,
  parseExtensionConfig,
  readExtensionConfig,
} from '@/config';
import type { ExtensionConfig } from '@/types';
import {
  disposeLogger,
  formatProcessExitDetail,
  getOutputChannel,
  logDebug,
  logError,
  logInfo,
  logTrace,
  logWarn,
  showOutputChannel,
} from '@/utils/logger';
import { getMockState, resetVscodeMock, setWorkspaceConfig } from './__mocks__/vscode';

// -------------------------------------- INTERNALS --------------------------------------

/**
 * Merges partial overrides onto `DEFAULT_EXTENSION_CONFIG`.
 *
 * @param overrides   Subset of `ExtensionConfig` fields to customize.
 */
function buildConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return { ...DEFAULT_EXTENSION_CONFIG, ...overrides };
}

// ---------------------------------------- MAIN -----------------------------------------

afterEach(() => {
  disposeLogger();
  invalidateConfigCache();
  resetVscodeMock();
});

// ---------------- Enum Guards & Normalization -----------------

describe('Configuration enum guards and parseExtensionConfig', () => {
  it('accepts exact InternalCoreMode literals and rejects malformed values', () => {
    expect(isInternalCoreMode('auto')).toBe(true);
    expect(isInternalCoreMode('always')).toBe(true);
    expect(isInternalCoreMode('never')).toBe(true);

    expect(isInternalCoreMode('AUTO')).toBe(false);
    expect(isInternalCoreMode('force')).toBe(false);
    expect(isInternalCoreMode('')).toBe(false);
    expect(isInternalCoreMode(true)).toBe(false);
    expect(isInternalCoreMode(null)).toBe(false);
    expect(isInternalCoreMode(undefined)).toBe(false);
  });

  it('accepts exact TraceServerMode literals and rejects malformed values', () => {
    expect(isTraceServerMode('off')).toBe(true);
    expect(isTraceServerMode('messages')).toBe(true);
    expect(isTraceServerMode('verbose')).toBe(true);

    expect(isTraceServerMode('debug')).toBe(false);
    expect(isTraceServerMode('VERBOSE')).toBe(false);
    expect(isTraceServerMode(0)).toBe(false);
    expect(isTraceServerMode({})).toBe(false);
  });

  it('returns canonical defaults on empty input and preserves valid overrides', () => {
    expect(COREX_CONFIG_SECTION).toBe('corex');
    expect(parseExtensionConfig({})).toEqual(DEFAULT_EXTENSION_CONFIG);

    expect(DEFAULT_EXTENSION_CONFIG.isCodeLensEnabled).toBe(true);
    const customConfig = parseExtensionConfig({
      codeLensEnable: false,
      enable: false,
      executablePath: '/usr/local/bin/corex',
      formatEnable: false,
      inlayHintsEnable: true,
      internalCore: 'always',
      lspEnable: false,
      traceServer: 'verbose',
    });
    expect(customConfig).toEqual({
      executablePath: '/usr/local/bin/corex',
      internalCore: 'always',
      isCodeLensEnabled: false,
      isEnabled: false,
      isFormatEnabled: false,
      isInlayHintsEnabled: true,
      isLspEnabled: false,
      traceServer: 'verbose',
    });
  });

  it('falls back safely when untrusted config fields carry wrong runtime types', () => {
    const sanitized = parseExtensionConfig({
      codeLensEnable: 'false',
      enable: 'false',
      executablePath: 999,
      formatEnable: 0,
      inlayHintsEnable: null,
      internalCore: 'invalid-mode',
      lspEnable: ['no'],
      traceServer: 'everything',
    });
    expect(sanitized).toEqual(DEFAULT_EXTENSION_CONFIG);
  });
});

// -------------- Workspace Caching & Restart Diff --------------

describe('readExtensionConfig, invalidateConfigCache, and hasServerRestartConfigChange', () => {
  it('caches workspace settings until invalidateConfigCache is called', () => {
    setWorkspaceConfig({
      'codeLens.enable': false,
      executablePath: '/opt/corex',
      'format.enable': false,
      'inlayHints.enable': true,
      internalCore: 'never',
      'lsp.enable': true,
      'trace.server': 'messages',
    });

    const firstSnapshot = readExtensionConfig();
    expect(firstSnapshot).toEqual({
      executablePath: '/opt/corex',
      internalCore: 'never',
      isCodeLensEnabled: false,
      isEnabled: true,
      isFormatEnabled: false,
      isInlayHintsEnabled: true,
      isLspEnabled: true,
      traceServer: 'messages',
    });

    setWorkspaceConfig({ executablePath: '/opt/corex-v2', internalCore: 'always' });
    expect(readExtensionConfig()).toBe(firstSnapshot);

    invalidateConfigCache();
    const refreshedSnapshot = readExtensionConfig();
    expect(refreshedSnapshot).not.toBe(firstSnapshot);
    expect(refreshedSnapshot.executablePath).toBe('/opt/corex-v2');
    expect(refreshedSnapshot.internalCore).toBe('always');
  });

  it('sanitizes invalid workspace setting values read through vscode.workspace', () => {
    setWorkspaceConfig({
      enable: 123,
      executablePath: { bad: true },
      internalCore: 'sometimes',
      'trace.server': 42,
    });
    expect(readExtensionConfig()).toEqual(DEFAULT_EXTENSION_CONFIG);
  });

  it('triggers server restart strictly on executablePath, internalCore, isEnabled, or isLspEnabled changes', () => {
    const baseCfg = buildConfig();
    expect(hasServerRestartConfigChange(baseCfg, buildConfig())).toBe(false);

    expect(
      hasServerRestartConfigChange(
        baseCfg,
        buildConfig({
          isCodeLensEnabled: false,
          isFormatEnabled: false,
          isInlayHintsEnabled: true,
          traceServer: 'verbose',
        })
      )
    ).toBe(false);

    expect(
      hasServerRestartConfigChange(baseCfg, buildConfig({ executablePath: '/bin/corex' }))
    ).toBe(true);
    expect(hasServerRestartConfigChange(baseCfg, buildConfig({ internalCore: 'always' }))).toBe(
      true
    );
    expect(hasServerRestartConfigChange(baseCfg, buildConfig({ isEnabled: false }))).toBe(true);
    expect(hasServerRestartConfigChange(baseCfg, buildConfig({ isLspEnabled: false }))).toBe(true);
  });
});

// ------------------- Lazy Monochrome Logger -------------------

describe('Lazy OutputChannel logger (src/utils/logger.ts)', () => {
  it('defers OutputChannel allocation until first log or showOutputChannel call', () => {
    expect(getMockState().outputChannels).toHaveLength(0);
    disposeLogger();
    expect(getMockState().outputChannels).toHaveLength(0);

    const channel = getOutputChannel();
    expect(getMockState().outputChannels).toHaveLength(1);
    expect(channel.name).toBe('CoreX');
    expect(getMockState().outputChannels[0]?.isLog).toBe(true);
    expect(getMockState().outputChannels[0]?.languageId).toBe('log');
    expect(getOutputChannel()).toBe(channel);

    showOutputChannel(true);
    expect(getMockState().outputChannels[0]?.isShown).toBe(true);
    expect(getMockState().outputChannels[0]?.isLastPreserveFocus).toBe(true);

    showOutputChannel();
    expect(getMockState().outputChannels[0]?.isLastPreserveFocus).toBe(false);
  });

  it('formats info, warning, error, debug, and JSON-RPC trace lines on native LogOutputChannel without manual timestamps', () => {
    logInfo('Language server initialized');
    logWarn('Slow workspace scan', 'took 120 ms');
    logError('Handshake failed', new Error('broken pipe'));
    logDebug('Formatter CLI probe');
    logTrace('send', 'textDocument/hover (3)', '{"id":3}');
    logTrace('receive', 'initialized');

    const recordedLines = getMockState().outputChannels[0]?.lines ?? [];
    expect(recordedLines).toHaveLength(6);
    expect(recordedLines[0]).toBe('[info] • Language server initialized');
    expect(recordedLines[0]).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(recordedLines[1]).toBe('[warn] ⚠ Slow workspace scan\ntook 120 ms');
    expect(recordedLines[2]).toContain('[error] ✗ Handshake failed\n');
    expect(recordedLines[2]).toContain('broken pipe');
    expect(recordedLines[3]).toBe('[debug] • Formatter CLI probe');
    expect(recordedLines[4]).toBe('[trace] ▸ -> textDocument/hover (3)\n{"id":3}');
    expect(recordedLines[5]).toBe('[trace] ▸ <- initialized');
    expect(recordedLines[5]).not.toContain('\n');
  });

  it('decodes Windows NTSTATUS codes, -1/0xFFFFFFFF panics, and POSIX signals in formatProcessExitDetail', () => {
    expect(formatProcessExitDetail(0, null)).toBe('code 0');
    expect(formatProcessExitDetail(1, null)).toBe('code 1');
    expect(formatProcessExitDetail(-1, null)).toBe('code -1 (0xFFFFFFFF: unhandled error / panic)');
    expect(formatProcessExitDetail(0xff_ff_ff_ff, null)).toBe(
      'code -1 (0xFFFFFFFF: unhandled error / panic)'
    );
    expect(formatProcessExitDetail(-1_073_741_819, null)).toBe(
      'code -1073741819 (0xC0000005 STATUS_ACCESS_VIOLATION)'
    );
    expect(formatProcessExitDetail(0xc0_00_00_05, null)).toBe(
      'code 3221225477 (0xC0000005 STATUS_ACCESS_VIOLATION)'
    );
    expect(formatProcessExitDetail(-1_073_741_571, null)).toBe(
      'code -1073741571 (0xC00000FD STATUS_STACK_OVERFLOW)'
    );
    expect(formatProcessExitDetail(0xc0_00_04_09, null)).toBe(
      'code 3221226505 (0xC0000409 STATUS_STACK_BUFFER_OVERRUN)'
    );
    expect(formatProcessExitDetail(0xc0_00_03_74, null)).toBe(
      'code 3221226356 (0xC0000374 STATUS_HEAP_CORRUPTION)'
    );
    expect(formatProcessExitDetail(null, 'SIGSEGV')).toBe('signal SIGSEGV (segmentation fault)');
    expect(formatProcessExitDetail(null, 'SIGKILL')).toBe('signal SIGKILL (killed)');
    expect(formatProcessExitDetail(null, null)).toBe('unknown exit reason');
  });

  it('truncates oversized error details (4096) and trace payloads (16384) with single Unicode ellipsis …', () => {
    logError('Oversized stderr', 'e'.repeat(5000));
    logTrace('receive', 'textDocument/semanticTokens/full (4)', 't'.repeat(20_000));

    const recordedLines = getMockState().outputChannels[0]?.lines ?? [];
    expect(recordedLines).toHaveLength(2);

    const errorSuffix = (recordedLines[0] ?? '').split('\n')[1] ?? '';
    expect(errorSuffix.length).toBe(4097);
    expect(errorSuffix.endsWith('…')).toBe(true);
    expect(errorSuffix.endsWith('...')).toBe(false);

    const traceSuffix = (recordedLines[1] ?? '').split('\n')[1] ?? '';
    expect(traceSuffix.length).toBe(16_385);
    expect(traceSuffix.endsWith('…')).toBe(true);
    expect(traceSuffix.endsWith('...')).toBe(false);

    const [firstChannel] = getMockState().outputChannels;
    disposeLogger();
    expect(firstChannel?.isDisposed).toBe(true);

    logInfo('Reopened after dispose');
    expect(getMockState().outputChannels).toHaveLength(2);
  });
});

// ------------- Manifest & Icon Asset Drift Guard --------------

describe('Extension manifest and packaged brand icon assets', () => {
  it('wires icon.png for Marketplace and logo-dark.png / logo-light.png for .cx file icons and .vscodeignore', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      contributes?: {
        languages?: readonly { icon?: { dark?: string; light?: string }; id?: string }[];
      };
      icon?: string;
    };
    const vscodeIgnore = fs.readFileSync(path.join(repoRoot, '.vscodeignore'), 'utf8');

    expect(pkgJson.icon).toBe('./assets/icon.png');
    expect(pkgJson.contributes?.languages?.[0]?.id).toBe('corex');
    expect(pkgJson.contributes?.languages?.[0]?.icon).toEqual({
      dark: './assets/logo-dark.png',
      light: './assets/logo-light.png',
    });

    for (const relAsset of ['assets/icon.png', 'assets/logo-dark.png', 'assets/logo-light.png']) {
      const assetBytes = fs.readFileSync(path.join(repoRoot, relAsset));
      // PNG signature (`89 50 4E 47 0D 0A 1A 0A`) + `512x512` `IHDR` dimensions:
      expect(assetBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(
        true
      );
      expect(assetBytes.readUInt32BE(16)).toBe(512);
      expect(assetBytes.readUInt32BE(20)).toBe(512);
      expect(vscodeIgnore).toContain(`!${relAsset}`);
    }
  });
});
