/**
 * Binary Discovery – Host-agnostic `corex` executable lookup and `--internal-core` detection.
 *
 * Resolves the `corex` binary across explicit configuration, workspace build outputs,
 * sibling `../corex` toolchain trees, `$COREX_HOME`, `~/.corex/bin`, and `PATH`.
 *
 * Contains zero `vscode` runtime imports so headless `vitest` suites verify every tier directly,
 * enforces `<= 32` ancestor-hop caps, and fails closed when `corex.executablePath` is missing.
 */

// oxlint-disable-next-line unicorn/prefer-export-from -- value binding avoids esbuild CJS getter re-export overhead
import { promises, statSync } from 'node:fs';
// oxlint-disable-next-line unicorn/prefer-export-from -- value binding avoids esbuild CJS getter re-export overhead
import { homedir, tmpdir } from 'node:os';
// oxlint-disable-next-line unicorn/import-style -- named imports avoid esbuild CJS __toESM wrapper overhead
import { dirname as rawDirname, join as rawJoin, resolve as rawResolve } from 'node:path';
import type {
  BinaryFileStat,
  BinaryProbeEnv,
  BinaryResolutionResult,
  BinaryResolutionSource,
  InternalCoreMode,
} from '@/types';

// --------------------------------------- CONSTS ----------------------------------------

/** Canonical lowercase language, binary, and settings namespace identifier (`'corex'`). */
export const COREX_ID = 'corex';

/** Shared lowercase `'workspace'` word reused across binary discovery and LSP methods. */
export const WS_LOWER = 'workspace';

/** Canonical project manifest filename (`'corex.toml'`). */
export const COREX_TOML = `${COREX_ID}.toml`;

/** Shared alias binding `fs.promises` so downstream modules share one `node:fs` import. */
export const fsAsync = promises;

/** Returns the host OS temporary directory path. */
export const getHostTmpdir = tmpdir;

/** Shared alias binding `path.dirname` to a mangleable identifier. */
export const pathDirname = rawDirname;

/** Shared alias binding `path.join` to a mangleable identifier. */
export const pathJoin = rawJoin;

/** Shared alias binding `Math.max` and `Math.min` to mangleable identifiers. */
export const { max: numMax, min: numMin } = Math;

/** Shared alias binding `Object.assign` to a mangleable identifier. */
export const assignProps = Object.assign;

/** Shared alias binding `Error` to a mangleable identifier. */
export const ErrCtor = Error;

/** Canonical path resolver binding `path.resolve`. */
const resolvePath = rawResolve;

/** Whether the current Node host OS is Windows (`'win32'`). */
const IS_HOST_WIN = process.platform === 'win32';

/** Maximum parent directory hops walked upward during workspace and toolchain discovery. */
export const MAX_ANCESTOR_HOPS = 32;

/** Shared `'not-found'` reason suffix. */
export const NOT_FOUND_REASON = 'not-found';

/** Shared `'configured-path'` binary discovery source literal. */
const SRC_CFG: BinaryResolutionSource = 'configured-path';

/**
 * Splits a comma-separated literal table into an array of strings.
 *
 * @param csv   Comma-delimited string literal.
 */
export function splitCsv(csv: string): string[] {
  return csv.split(',');
}

/** Ordered build subdirectories probed relative to `<root>/build` (`../zig-out/bin` escapes `build/`). */
const BUILD_SUBDIRS = splitCsv('stage0,../zig-out/bin,,stage3,stage2,stage1');

/** VS Code workspace folder variable token. */
const WORKSPACE_FOLDER_TOKEN = `\${${WS_LOWER}Folder}`;

// -------------------------------------- INTERNALS --------------------------------------

// -------------------- Path & Stat Helpers ---------------------

/**
 * Queries `fs.statSync` safely, returning `null` on `ENOENT`, permission errors, or invalid paths.
 *
 * @param candidatePath   Filesystem path to stat.
 */
function statHostPath(candidatePath: string): BinaryFileStat | null {
  try {
    return statSync(candidatePath);
  } catch {
    return null;
  }
}

/**
 * Strips leading/trailing whitespace and matching outer `"…"` or `'…'` quotes.
 *
 * @param rawValue   Raw path or `PATH` segment string.
 */
function stripOuterQuotes(rawValue: string): string {
  const trimmed = rawValue.trim();
  // oxlint-disable-next-line prefer-named-capture-group -- positional backreference avoids unmangleable group keys under 25 KB bundle budget
  return /^(['"])(.+)\1$/.exec(trimmed)?.[2]?.trim() ?? trimmed;
}

/**
 * Converts a nullable candidate hit into a `BinaryResolutionResult`.
 *
 * @param hit      Matched executable path, or falsy when missing.
 * @param source   Discovery tier that produced `hit` (`'configured-path'` by default).
 * @param miss     Optional explicit configured path that failed validation.
 */
function finishProbe(
  hit: string | false | null,
  source: BinaryResolutionSource = SRC_CFG,
  miss?: string
): BinaryResolutionResult {
  return {
    binaryPath: hit || null,
    ...(miss && !hit && { configuredCandidate: miss }),
    isFound: Boolean(hit),
    ...(hit ? { source } : { reason: miss ? `${SRC_CFG}-${NOT_FOUND_REASON}` : NOT_FOUND_REASON }),
  } as BinaryResolutionResult;
}

/**
 * Collects deduplicated directories walking up to `MAX_ANCESTOR_HOPS` parent hops from `startDirs`.
 *
 * @param startDirs   Initial directory paths to normalize and walk upward from.
 * @param isWindows   Whether target OS is `'win32'` (case-insensitive deduplication).
 */
function collectAncestorDirs(startDirs: readonly string[], isWindows = IS_HOST_WIN): string[] {
  const visited = new Set<string>();
  const dirs: string[] = [];
  for (const rawStart of startDirs) {
    for (let current = rawStart && resolvePath(rawStart), hop = 0; current && hop <= 32; hop += 1) {
      const key = isWindows ? current.toLowerCase() : current;
      if (!visited.has(key)) {
        visited.add(key);
        dirs.push(current);
      }
      current = pathDirname(current);
    }
  }
  return dirs;
}

// ------------------------------------- PUBLIC API --------------------------------------

/** Shared no-op callback avoiding repeated empty arrow allocations. */
export function noop(): void {
  // Intentionally empty callback.
}

/**
 * Walks up to `MAX_ANCESTOR_HOPS` parent directories from `seedDirs` to locate the nearest `corex.toml`.
 *
 * @param seedDirs   Initial file/workspace directories to search upward from.
 */
export function findProjectToml(seedDirs: readonly string[]): string | undefined {
  for (const dirPath of collectAncestorDirs(seedDirs)) {
    const candidate = pathJoin(dirPath, COREX_TOML);
    if (statHostPath(candidate)?.isFile()) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Returns `true` when `dirPath` is the CoreX compiler/stdlib repository root (`core/lib.cx` + `stage0/` or `compiler/`).
 *
 * @param dirPath      Candidate directory path to inspect.
 * @param statLookup   Optional stat function override for unit tests.
 */
export function isCorexToolchainRoot(
  dirPath: string,
  statLookup: (candidatePath: string) => BinaryFileStat | null = statHostPath
): boolean {
  return Boolean(
    statLookup(pathJoin(dirPath, 'core/lib.cx'))?.isFile() &&
    splitCsv(`${BUILD_SUBDIRS[0]},compiler`).some((sub) =>
      statLookup(pathJoin(dirPath, sub))?.isDirectory()
    )
  );
}

/**
 * Determines whether `--internal-core` should be passed to `corex lsp` and `corex fmt`.
 *
 * @param mode            Configured `corex.internalCore` policy (`'auto'`, `'always'`, `'never'`).
 * @param workspaceDirs   Active workspace root directories.
 * @param openFilePaths   Optional open `.cx` file paths consulted only when `workspaceDirs` is empty.
 * @param statLookup      Optional stat function override for unit tests.
 */
export function isInternalCoreEnabled(
  mode: InternalCoreMode,
  workspaceDirs: readonly string[],
  openFilePaths: readonly string[] = [],
  statLookup: (candidatePath: string) => BinaryFileStat | null = statHostPath
): boolean {
  return (
    mode === 'always' ||
    (mode === 'auto' &&
      collectAncestorDirs(
        workspaceDirs[0]
          ? workspaceDirs
          : openFilePaths.map((filePath) => filePath && pathDirname(filePath))
      ).some((dirPath) => isCorexToolchainRoot(dirPath, statLookup)))
  );
}

/**
 * Resolves the `corex` executable path across explicit settings, workspace builds, `$COREX_HOME`, `~/.corex`, and `PATH`.
 *
 * @param configuredPath   Raw `corex.executablePath` setting value.
 * @param probeEnv         Workspace roots, environment variables, and platform metadata.
 */
export function resolveCorexBinary(
  configuredPath: string,
  probeEnv: BinaryProbeEnv = { workspaceDirs: [] }
): BinaryResolutionResult {
  const env = probeEnv.env || process.env;
  const homeDir = probeEnv.homeDir ?? homedir();
  const { workspaceDirs } = probeEnv;
  const isWindows = probeEnv.platform ? probeEnv.platform === 'win32' : IS_HOST_WIN;
  const checkStat = probeEnv.statFn || statHostPath;
  const hasPosixBits = !isWindows && (checkStat !== statHostPath || !IS_HOST_WIN);

  /** Returns `true` when `filePath` is on Windows and lacks a `.exe`/`.com` extension. */
  function lacksWinExt(filePath: string): boolean {
    return isWindows && !/\.(?:exe|com)$/i.test(filePath);
  }

  /** Returns `true` when `filePath` is a native executable file (rejecting `.cmd`/`.bat` shims on Windows). */
  function isExecFile(filePath: string): boolean {
    const stat = !lacksWinExt(filePath) && checkStat(filePath);
    // oxlint-disable-next-line no-bitwise -- POSIX execute-permission bitmask check
    return Boolean(stat && stat.isFile() && (!hasPosixBits || stat.mode & 0o111));
  }

  /** Searches `PATH` (`env.PATH ?? env.Path`) for an executable matching `commandName`. */
  function searchPath(commandName: string): string | null {
    const suffixes = lacksWinExt(commandName)
      ? splitCsv(
          /com.*;\s*\.?exe/i.test(env.PATHEXT ?? env.Pathext ?? '') ? '.com,.exe,' : '.exe,.com,'
        )
      : [''];
    for (const rawDir of (env.PATH ?? env.Path ?? '').split(isWindows ? ';' : ':')) {
      const cleanDir = stripOuterQuotes(rawDir);
      for (const suffix of cleanDir ? suffixes : []) {
        const fullPath = resolvePath(cleanDir, commandName + suffix);
        if (isExecFile(fullPath)) {
          return fullPath;
        }
      }
    }
    return null;
  }

  /** Resolves an explicit `corex.executablePath` override (`~`, `${workspaceFolder}`, bare command, or file path). */
  function resolveConfigured(rawConfigured: string): BinaryResolutionResult {
    const workspaceRoot = workspaceDirs[0] ? resolvePath(workspaceDirs[0]) : '';
    const hasTilde = /^~(?:[\\/]|$)/.test(rawConfigured);
    if (
      (hasTilde && !homeDir) ||
      (rawConfigured.includes(WORKSPACE_FOLDER_TOKEN) && !workspaceRoot)
    ) {
      return finishProbe(null, SRC_CFG, rawConfigured);
    }
    const expanded = (
      hasTilde ? pathJoin(homeDir, rawConfigured.slice(2)) : rawConfigured
    ).replaceAll(WORKSPACE_FOLDER_TOKEN, workspaceRoot);
    if (!/[\\/:]/.test(expanded)) {
      return finishProbe(searchPath(expanded), SRC_CFG, expanded);
    }
    const candidate =
      workspaceRoot || /^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(expanded)
        ? resolvePath(workspaceRoot, expanded)
        : '';
    const fullPath = candidate && lacksWinExt(candidate) ? `${candidate}.exe` : candidate;
    return finishProbe(isExecFile(fullPath) && fullPath, SRC_CFG, candidate || expanded);
  }

  const unquoted = stripOuterQuotes(configuredPath);
  if (unquoted) {
    return resolveConfigured(unquoted);
  }

  const binaryName = `${COREX_ID}${isWindows ? '.exe' : ''}`;
  for (const [roots, prefix, source, subDirs = ['']] of [
    [collectAncestorDirs(workspaceDirs, isWindows), 'build', `${WS_LOWER}-build`, BUILD_SUBDIRS],
    [workspaceDirs, `../${COREX_ID}/build`, `sibling-${COREX_ID}`, BUILD_SUBDIRS],
    [[stripOuterQuotes(env.COREX_HOME ?? '')], 'bin', `${COREX_ID}-home`],
    [[homeDir], `.${COREX_ID}/bin`, 'user-home'],
  ] as const) {
    for (const rootDir of roots) {
      for (const subDir of rootDir ? subDirs : []) {
        const candidate = resolvePath(rootDir, prefix, subDir, binaryName);
        if (isExecFile(candidate)) {
          return finishProbe(candidate, source);
        }
      }
    }
  }

  return finishProbe(searchPath(COREX_ID), 'path');
}
