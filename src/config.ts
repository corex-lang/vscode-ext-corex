/**
 * Configuration Reader – Validated access and caching for `corex.*` workspace settings.
 *
 * Narrows untrusted VS Code `WorkspaceConfiguration` values into a strictly typed
 * `ExtensionConfig` snapshot using $O(1)$ `Set` membership guards and safe fallbacks.
 *
 * Caches the resolved snapshot until explicitly invalidated on `onDidChangeConfiguration`.
 */

import { workspace } from 'vscode';
import { COREX_ID, splitCsv } from '@/binary';
// oxlint-disable-next-line no-duplicate-imports -- separate re-export keeps COREX_CONFIG_SECTION tree-shakable
export { COREX_ID as COREX_CONFIG_SECTION } from '@/binary';
import { isStr, OFF_WORD } from '@/client';
import type {
  ExtensionConfig,
  InternalCoreMode,
  RawExtensionConfigInput,
  TraceServerMode,
} from '@/types';

// ---------------------------------------- TYPES ----------------------------------------

/** Compact positional configuration tuple `[enable, lsp, fmt, hints, codeLens, execPath, internalCore, trace]`. */
export type ExtensionConfigTuple = readonly [
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
  string,
  InternalCoreMode,
  TraceServerMode,
];

// --------------------------------------- CONSTS ----------------------------------------

/** Ordered `corex.*` setting keys corresponding to `ExtensionConfigTuple` indices `0..7`. */
export const CFG_KEYS = splitCsv(
  'enable,lsp.enable,format.enable,inlayHints.enable,codeLens.enable,executablePath,internalCore,trace.server'
) as [string, string, string, string, string, string, string, string];

// -------------------------------------- INTERNALS --------------------------------------

/** Cached `[tuple, snapshot?]` pair cleared on `invalidateConfigCache()`. */
let cachedState: [ExtensionConfigTuple, ExtensionConfig?] | undefined = undefined;

/**
 * Builds an $O(1)$ `Set`-backed string literal type guard from a comma-separated list.
 *
 * @param csv   Comma-separated valid enum values.
 */
function buildEnumGuard<T extends string>(csv: string): (value: unknown) => value is T {
  const validSet: ReadonlySet<unknown> = new Set(splitCsv(csv));
  return (value): value is T => validSet.has(value);
}

/** Internal $O(1)$ `Set`-backed guard for `InternalCoreMode`. */
const checkInternalCoreMode = buildEnumGuard<InternalCoreMode>('always,auto,never');

/** Internal $O(1)$ `Set`-backed guard for `TraceServerMode`. */
const checkTraceServerMode = buildEnumGuard<TraceServerMode>(`messages,${OFF_WORD},verbose`);

/**
 * Converts a validated `ExtensionConfigTuple` into an `ExtensionConfig` record.
 *
 * @param tuple   Validated positional configuration tuple.
 */
function tupleToConfig(tuple: ExtensionConfigTuple): ExtensionConfig {
  return {
    executablePath: tuple[5],
    internalCore: tuple[6],
    isCodeLensEnabled: tuple[4],
    isEnabled: tuple[0],
    isFormatEnabled: tuple[2],
    isInlayHintsEnabled: tuple[3],
    isLspEnabled: tuple[1],
    traceServer: tuple[7],
  };
}

/**
 * Normalizes an 8-element untrusted setting array into an `ExtensionConfigTuple`.
 *
 * @param vals   Raw `[enable, lsp, fmt, hints, codeLens, execPath, internalCore, trace]` values.
 */
function parseCfgVals(vals: readonly unknown[]): ExtensionConfigTuple {
  return [
    vals[0] !== false,
    vals[1] !== false,
    vals[2] !== false,
    vals[3] === true,
    vals[4] !== false,
    isStr(vals[5]) ? vals[5] : '',
    checkInternalCoreMode(vals[6]) ? vals[6] : 'auto',
    checkTraceServerMode(vals[7]) ? vals[7] : OFF_WORD,
  ];
}

// ------------------------------------- PUBLIC API --------------------------------------

/** Type guard checking whether `value` is a valid `InternalCoreMode` in $O(1)$ time. */
export const isInternalCoreMode = checkInternalCoreMode;

/** Type guard checking whether `value` is a valid `TraceServerMode` in $O(1)$ time. */
export const isTraceServerMode = checkTraceServerMode;

/**
 * Validates and normalizes raw untrusted setting values into a typed `ExtensionConfig`.
 *
 * @param rawInput   Untrusted setting values keyed by logical field name.
 */
export function parseExtensionConfig(rawInput: RawExtensionConfigInput): ExtensionConfig {
  return tupleToConfig(
    parseCfgVals([
      rawInput.enable,
      rawInput.lspEnable,
      rawInput.formatEnable,
      rawInput.inlayHintsEnable,
      rawInput.codeLensEnable,
      rawInput.executablePath,
      rawInput.internalCore,
      rawInput.traceServer,
    ])
  );
}

/** Canonical default values matching `package.json` `contributes.configuration`. */
export const DEFAULT_EXTENSION_CONFIG: ExtensionConfig = /* @__PURE__ */ parseExtensionConfig({});

/** Clears the cached configuration snapshot so the next read re-queries VS Code. */
export function invalidateConfigCache(): void {
  cachedState = undefined;
}

/** Returns the `corex` workspace configuration view from `vscode.workspace`. */
export function getCorexWorkspaceConfig() {
  return workspace.getConfiguration(COREX_ID);
}

/** Reads, validates, and caches all `corex.*` workspace settings as a compact tuple. */
export function readCfgTuple(): ExtensionConfigTuple {
  if (!cachedState) {
    const configView = getCorexWorkspaceConfig();
    const rawVals: unknown[] = [];
    for (const key of CFG_KEYS) {
      rawVals.push(configView.get(key));
    }
    cachedState = [parseCfgVals(rawVals)];
  }
  return cachedState[0];
}

/** Reads, validates, and caches all `corex.*` workspace configuration settings. */
export function readExtensionConfig(): ExtensionConfig {
  const tuple = readCfgTuple();
  return ((cachedState as [ExtensionConfigTuple, ExtensionConfig?])[1] ??= tupleToConfig(tuple));
}

/**
 * Returns `true` when differences between `prevConfig` and `nextConfig` require restarting `corex lsp`.
 *
 * @param prevConfig   Previously active configuration snapshot.
 * @param nextConfig   Newly read configuration snapshot.
 */
export function hasServerRestartConfigChange(
  prevConfig: ExtensionConfig,
  nextConfig: ExtensionConfig
): boolean {
  for (const key of splitCsv(
    `${CFG_KEYS[5]},internalCore,isEnabled,isLspEnabled`
  ) as readonly (keyof ExtensionConfig)[]) {
    if (prevConfig[key] !== nextConfig[key]) {
      return true;
    }
  }
  return false;
}
