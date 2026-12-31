/**
 * TextMate Grammar & Language Configuration Verification – Scope & ReDoS suite for CoreX.
 *
 * Loads live `vscode-oniguruma` (`onig.wasm`) and `vscode-textmate` grammars for `source.corex`
 * and `markdown.corex.codeblock`, verifying all 3 scope invariants across `../corex/core/` modules,
 * `../corex/docs/COMPARISONS.md` showcases, and the complete `DR-22`–`DR-33` / `STD-01`–`STD-09` (`Phase 11.4f`) taxonomy.
 *
 * Enforces non-backtracking `O(n)` execution across `4,000`- and `50,000`-character adversarial inputs.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOnigScanner, createOnigString, loadWASM } from 'vscode-oniguruma';
import { INITIAL, parseRawGrammar, Registry } from 'vscode-textmate';
import type { IGrammar, IOnigLib, IRawGrammar, StateStack } from 'vscode-textmate';

// ---------------------------------------- TYPES ----------------------------------------

/** Single non-whitespace token slice paired with its full TextMate scope stack. */
interface ScopedLexeme {
  /** Zero-based end column on `line`. */
  readonly endIndex: number;
  /** Innermost scope (`scopes[scopes.length - 1]`). */
  readonly leafScope: string;
  /** Exact source substring `[startIndex, endIndex)`. */
  readonly lexeme: string;
  /** Zero-based line index in the tokenized snippet. */
  readonly line: number;
  /** Complete TextMate scope stack from outermost to innermost. */
  readonly scopes: readonly string[];
  /** Zero-based start column on `line`. */
  readonly startIndex: number;
}

/** Shape of `language-configuration.json` fields containing regular expressions. */
interface LanguageConfigurationSchema {
  /** Folding marker patterns. */
  readonly folding?: {
    /** Start and end region regex strings. */
    readonly markers?: {
      /** End region regex string. */
      readonly end?: string;
      /** Start region regex string. */
      readonly start?: string;
    };
  };
  /** Automatic indentation rules. */
  readonly indentationRules?: {
    /** Decrease indent regex string. */
    readonly decreaseIndentPattern?: string;
    /** Increase indent regex string. */
    readonly increaseIndentPattern?: string;
  };
  /** Enter-key continuation rules. */
  readonly onEnterRules?: readonly {
    /** Optional regex matching text after cursor. */
    readonly afterText?: string;
    /** Regex matching text before cursor. */
    readonly beforeText: string;
  }[];
  /** Identifier word selection pattern. */
  readonly wordPattern?: string;
}

// --------------------------------------- CONSTS ----------------------------------------

/** Extension repository root (`D:\GitHub\vscode-ext-corex`). */
const EXT_ROOT = path.resolve(import.meta.dirname, '..');

/** Sibling CoreX compiler repository root (`D:\GitHub\corex`). */
const COREX_ROOT = path.resolve(EXT_ROOT, '..', 'corex');

/** Path to `syntaxes/corex.tmLanguage.json`. */
const COREX_GRAMMAR_PATH = path.resolve(EXT_ROOT, 'syntaxes', 'corex.tmLanguage.json');

/** Path to `syntaxes/corex.markdown.tmLanguage.json`. */
const MARKDOWN_INJECTION_PATH = path.resolve(
  EXT_ROOT,
  'syntaxes',
  'corex.markdown.tmLanguage.json'
);

/** Path to `language-configuration.json`. */
const LANGUAGE_CONFIG_PATH = path.resolve(EXT_ROOT, 'language-configuration.json');

/** Path to `package.json`. */
const PACKAGE_JSON_PATH = path.resolve(EXT_ROOT, 'package.json');

/** Path to `vscode-oniguruma`'s WebAssembly binary. */
const ONIG_WASM_PATH = path.resolve(
  EXT_ROOT,
  'node_modules',
  'vscode-oniguruma',
  'release',
  'onig.wasm'
);

/** Minimal Markdown host grammar into which `markdown.corex.codeblock` is injected. */
const STUB_MARKDOWN_GRAMMAR = JSON.stringify({
  name: 'MarkdownStub',
  patterns: [{ match: '.+', name: 'markup.raw.prose.markdown' }],
  repository: {},
  scopeName: 'text.html.markdown',
});

/** Allowed top-level prefixes for innermost leaf scopes inside `source.corex` (SKILL.md §3). */
const ALLOWED_LEAF_PREFIXES: ReadonlySet<string> = new Set<string>([
  'comment',
  'constant',
  'entity',
  'keyword',
  'markup',
  'punctuation',
  'storage',
  'string',
  'support',
  'variable',
]);

/** Canonical 49 reserved CoreX keywords (`TokenKind` `123` variants; `mod` is contextual per `Phase 11.4g`). */
const RESERVED_KEYWORDS = [
  'Self',
  'and',
  'as',
  'async',
  'await',
  'bit_field',
  'break',
  'catch',
  'comptime',
  'const',
  'context',
  'continue',
  'defer',
  'else',
  'enum',
  'errdefer',
  'extern',
  'false',
  'fn',
  'for',
  'if',
  'impl',
  'in',
  'is',
  'let',
  'loop',
  'match',
  'mut',
  'not',
  'or',
  'orelse',
  'own',
  'pub',
  'return',
  'self',
  'struct',
  'subscript',
  'trait',
  'true',
  'type',
  'union',
  'unreachable',
  'unsafe',
  'use',
  'var',
  'where',
  'while',
  'with',
  'yield',
] as const;

/** Canonical 20 built-in CoreX primitive types (`TokenKind.prim_type = 50`). */
const PRIMITIVE_TYPES = [
  'bool',
  'char',
  'f32',
  'f64',
  'i128',
  'i16',
  'i32',
  'i64',
  'i8',
  'isize',
  'never',
  'opaque',
  'str',
  'u128',
  'u16',
  'u32',
  'u64',
  'u8',
  'unit',
  'usize',
] as const;

/** Canonical 13 built-in Constrained Type Groups (`support.type.group.corex`). */
const CONSTRAINED_TYPE_GROUPS = [
  'Bytes',
  'Comparable',
  'Copy',
  'Equatable',
  'Float',
  'FromBytes',
  'Integer',
  'IntoBytes',
  'Number',
  'Scalar',
  'Signed',
  'TrivialDrop',
  'Unsigned',
] as const;

/** Canonical 10 active contextual keywords and modifiers in CoreX (`Phase 11.4g`). */
const CONTEXTUAL_KEYWORDS = [
  'bench',
  'dyn',
  'mod',
  'null',
  'out',
  'pkg',
  'raw',
  'soa',
  'super',
  'test',
] as const;

// ----------------------------------- REGEX PATTERNS ------------------------------------

/** Matches `LF` or `CRLF` line breaks without backtracking. */
const LINE_SPLIT_RX = /\r?\n/;

/** Matches fenced ```` ```cx ```` code blocks inside Markdown documents without backtracking. */
const CX_FENCED_BLOCK_RX = /^```cx[ \t]*\r?\n(?<body>[\s\S]*?)^```[ \t]*$/gm;

// -------------------------------------- INTERNALS --------------------------------------

/** Loaded `source.corex` TextMate grammar instance. */
let corexGrammar: IGrammar | undefined = undefined;

/** Loaded `text.html.markdown` grammar with `markdown.corex.codeblock` injected. */
let markdownGrammar: IGrammar | undefined = undefined;

/** Shared `vscode-textmate` registry disposed after suite completion. */
let grammarRegistry: Registry | undefined = undefined;

/**
 * Recursively collects all `.cx` file paths beneath `dirPath` in deterministic sorted order.
 *
 * @param dirPath   Root directory to scan.
 */
async function collectCxFiles(dirPath: string): Promise<string[]> {
  const results: string[] = [];
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    const fullPath = path.resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      for (const nested of await collectCxFiles(fullPath)) {
        results.push(nested);
      }
    } else if (entry.isFile() && entry.name.endsWith('.cx')) {
      results.push(fullPath);
    }
  }
  results.sort();
  return results;
}

/**
 * Extracts all ```` ```cx ```` fenced code blocks from `markdownSource`.
 *
 * @param markdownSource   Raw Markdown text (`COMPARISONS.md`).
 */
function extractCxShowcases(markdownSource: string): string[] {
  const blocks: string[] = [];
  CX_FENCED_BLOCK_RX.lastIndex = 0;
  let match = CX_FENCED_BLOCK_RX.exec(markdownSource);
  while (match !== null) {
    const codeBody = match.groups?.body;
    if (codeBody !== undefined) {
      blocks.push(codeBody);
    }
    match = CX_FENCED_BLOCK_RX.exec(markdownSource);
  }
  return blocks;
}

/**
 * Tokenizes `sourceText` with `grammar` and returns all non-whitespace `ScopedLexeme` entries.
 *
 * @param grammar      Target `IGrammar` (`source.corex` or `text.html.markdown`).
 * @param sourceText   Source buffer to tokenize line by line.
 */
function tokenizeNonWhitespace(grammar: IGrammar, sourceText: string): ScopedLexeme[] {
  const lines = sourceText.split(LINE_SPLIT_RX);
  const out: ScopedLexeme[] = [];
  let ruleStack: StateStack = INITIAL;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? '';
    const {
      ruleStack: nextStack,
      stoppedEarly,
      tokens,
    } = grammar.tokenizeLine(lineText, ruleStack);
    expect(stoppedEarly).toBe(false);
    ruleStack = nextStack;

    for (const token of tokens) {
      const lexeme = lineText.slice(token.startIndex, token.endIndex);
      if (lexeme.trim().length > 0) {
        out.push({
          endIndex: token.endIndex,
          leafScope: token.scopes.at(-1) ?? '',
          lexeme,
          line: i,
          scopes: token.scopes,
          startIndex: token.startIndex,
        });
      }
    }
  }
  return out;
}

/**
 * Verifies all 3 strict TextMate scope invariants from `.agents/skills/test/SKILL.md` §3.
 *
 * @param tokensLabel   Diagnostic label identifying the file or showcase under test.
 * @param tokens        Non-whitespace tokens returned by `tokenizeNonWhitespace`.
 */
function assertStrictCorexScopeInvariants(
  tokensLabel: string,
  tokens: readonly ScopedLexeme[]
): void {
  expect(tokens.length).toBeGreaterThan(0);
  for (const token of tokens) {
    const locTag = `${tokensLabel}:${token.line + 1}:${token.startIndex + 1} (${JSON.stringify(token.lexeme)})`;
    expect(token.scopes.length, `Invariant 1 (depth > 1) failed at ${locTag}`).toBeGreaterThan(1);

    expect(
      token.leafScope.startsWith('source.') || token.leafScope.startsWith('meta.'),
      `Invariant 2 (non-container leaf) failed at ${locTag}: ${token.scopes.join(' > ')}`
    ).toBe(false);
    expect(
      ALLOWED_LEAF_PREFIXES.has(token.leafScope.split('.')[0] ?? ''),
      `Unexpected leaf scope category '${token.leafScope}' at ${locTag}`
    ).toBe(true);

    for (const scope of token.scopes) {
      expect(
        scope.startsWith('invalid.'),
        `Invariant 3 (zero invalid.*) failed at ${locTag}: ${token.scopes.join(' > ')}`
      ).toBe(false);
    }
  }
}

/**
 * Finds the `occurrence`-th token whose exact `lexeme` equals `targetLexeme`.
 *
 * @param tokens         Tokenized lexeme array.
 * @param targetLexeme   Exact token substring to locate.
 * @param occurrence     Zero-based match index (`0` by default).
 */
function findToken(
  tokens: readonly ScopedLexeme[],
  targetLexeme: string,
  occurrence = 0
): ScopedLexeme {
  let seen = 0;
  for (const token of tokens) {
    if (token.lexeme === targetLexeme) {
      if (seen === occurrence) {
        return token;
      }
      seen += 1;
    }
  }
  const lexemes: string[] = [];
  for (const token of tokens) {
    lexemes.push(token.lexeme);
  }
  throw new Error(
    `Token ${JSON.stringify(targetLexeme)} (#${occurrence}) not found in: ${lexemes.join(' ')}`
  );
}

/**
 * Returns `true` when `token.scopes` contains at least one scope matching `expectedPrefix`.
 *
 * @param token            Scoped token under inspection.
 * @param expectedPrefix   Exact scope or prefix (e.g., `'storage.type.primitive.corex'`).
 */
function hasScopeMatching(token: ScopedLexeme, expectedPrefix: string): boolean {
  for (const scope of token.scopes) {
    if (scope === expectedPrefix || scope.startsWith(`${expectedPrefix}.`)) {
      return true;
    }
  }
  return false;
}

/**
 * Asserts that `symbolPath` (as `[symbolPath]` or `` [`symbolPath`] ``) is split into identifier, `.`,
 * and `/` / `./` / `../` tokens inside `meta.link.symbol.intra-doc.corex`.
 *
 * @param tokens         Non-whitespace tokens from `tokenizeNonWhitespace`.
 * @param symbolPath     Intra-doc target path inside `[…]` or `` [`…`] ``.
 * @param isBackticked   `true` when asserting a backtick-wrapped `` [`…`] `` link.
 */
function assertIntraDocSymbolLink(
  tokens: readonly ScopedLexeme[],
  symbolPath: string,
  isBackticked: boolean
): void {
  const expectedParts: [string, string][] = [
    ['[', 'punctuation.definition.link.symbol.begin.corex'],
  ];
  if (isBackticked) {
    expectedParts.push(['`', 'punctuation.definition.raw.markdown.corex']);
  }

  let cursor = 0;
  while (cursor < symbolPath.length) {
    if (symbolPath.startsWith('../', cursor)) {
      expectedParts.push(['../', 'punctuation.separator.path.slash.corex']);
      cursor += 3;
    } else if (symbolPath.startsWith('./', cursor)) {
      expectedParts.push(['./', 'punctuation.separator.path.slash.corex']);
      cursor += 2;
    } else if (symbolPath[cursor] === '/') {
      expectedParts.push(['/', 'punctuation.separator.path.slash.corex']);
      cursor += 1;
    } else if (symbolPath[cursor] === '.') {
      expectedParts.push(['.', 'punctuation.accessor.dot.corex']);
      cursor += 1;
    } else {
      let identEnd = cursor + 1;
      while (
        identEnd < symbolPath.length &&
        symbolPath[identEnd] !== '/' &&
        symbolPath[identEnd] !== '.'
      ) {
        identEnd += 1;
      }
      expectedParts.push([
        symbolPath.slice(cursor, identEnd),
        'entity.name.reference.symbol.documentation.corex',
      ]);
      cursor = identEnd;
    }
  }

  if (isBackticked) {
    expectedParts.push(['`', 'punctuation.definition.raw.markdown.corex']);
  }
  expectedParts.push([']', 'punctuation.definition.link.symbol.end.corex']);

  let hasMatchedSequence = false;
  for (let i = 0; i + expectedParts.length <= tokens.length; i += 1) {
    let isCandidateMatch = true;
    for (let j = 0; j < expectedParts.length; j += 1) {
      const candidateTok = tokens[i + j];
      const expectedPair = expectedParts[j];
      if (
        candidateTok === undefined ||
        expectedPair === undefined ||
        candidateTok.lexeme !== expectedPair[0] ||
        candidateTok.leafScope !== expectedPair[1] ||
        !hasScopeMatching(candidateTok, 'meta.link.symbol.intra-doc.corex')
      ) {
        isCandidateMatch = false;
        break;
      }
    }
    if (isCandidateMatch) {
      hasMatchedSequence = true;
      break;
    }
  }
  expect(
    hasMatchedSequence,
    `Expected split intra-doc symbol link ${isBackticked ? `[\`${symbolPath}\`]` : `[${symbolPath}]`}`
  ).toBe(true);
}

/** Returns the initialized `source.corex` grammar or throws if `beforeAll` failed. */
function getCorexGrammar(): IGrammar {
  if (corexGrammar === undefined) {
    throw new Error('CoreX grammar was not initialized.');
  }
  return corexGrammar;
}

/** Returns the initialized `text.html.markdown` grammar or throws if `beforeAll` failed. */
function getMarkdownGrammar(): IGrammar {
  if (markdownGrammar === undefined) {
    throw new Error('Markdown injection grammar was not initialized.');
  }
  return markdownGrammar;
}

// ---------------------------------------- MAIN -----------------------------------------

beforeAll(async () => {
  const [wasmBytes, corexJson, markdownInjectionJson] = await Promise.all([
    readFile(ONIG_WASM_PATH),
    readFile(COREX_GRAMMAR_PATH, 'utf8'),
    readFile(MARKDOWN_INJECTION_PATH, 'utf8'),
  ]);
  await loadWASM(wasmBytes);

  grammarRegistry = new Registry({
    getInjections(scopeName: string): string[] | undefined {
      return scopeName === 'text.html.markdown' ? ['markdown.corex.codeblock'] : undefined;
    },
    loadGrammar(scopeName: string): Promise<IRawGrammar | null> {
      if (scopeName === 'source.corex') {
        return Promise.resolve(parseRawGrammar(corexJson, COREX_GRAMMAR_PATH));
      }
      if (scopeName === 'markdown.corex.codeblock') {
        return Promise.resolve(parseRawGrammar(markdownInjectionJson, MARKDOWN_INJECTION_PATH));
      }
      if (scopeName === 'text.html.markdown') {
        return Promise.resolve(
          parseRawGrammar(STUB_MARKDOWN_GRAMMAR, 'stub.markdown.tmLanguage.json')
        );
      }
      return Promise.resolve(null);
    },
    onigLib: Promise.resolve({ createOnigScanner, createOnigString } as unknown as IOnigLib),
  });

  corexGrammar = (await grammarRegistry.loadGrammar('source.corex')) ?? undefined;
  markdownGrammar = (await grammarRegistry.loadGrammar('text.html.markdown')) ?? undefined;
});

afterAll(() => {
  grammarRegistry?.dispose();
  grammarRegistry = undefined;
});

// ----------- Real Core Stdlib & Comparisons Corpus ------------

describe('Corpus scope invariants – ../corex/{core,stdlib/cx}/**/*.cx and ../corex/docs/COMPARISONS.md', () => {
  it('enforces all 3 strict scope invariants across all >= 14 real ../corex/core/**/*.cx modules', async () => {
    const cxFilePaths = await collectCxFiles(path.resolve(COREX_ROOT, 'core'));
    expect(cxFilePaths.length).toBeGreaterThanOrEqual(14);

    const grammar = getCorexGrammar();
    for (const filePath of cxFilePaths) {
      assertStrictCorexScopeInvariants(
        path.relative(COREX_ROOT, filePath),
        tokenizeNonWhitespace(grammar, await readFile(filePath, 'utf8'))
      );
    }
  }, 30_000);

  it('enforces all 3 strict scope invariants across all >= 44 real ../corex/stdlib/cx/**/*.cx modules (including STD-03, STD-04, STD-08, and STD-09)', async () => {
    const cxFilePaths = await collectCxFiles(path.resolve(COREX_ROOT, 'stdlib', 'cx'));
    expect(cxFilePaths.length).toBeGreaterThanOrEqual(44);

    const fileBasenames = new Set<string>();
    const grammar = getCorexGrammar();
    for (const filePath of cxFilePaths) {
      fileBasenames.add(path.basename(filePath));
      assertStrictCorexScopeInvariants(
        path.relative(COREX_ROOT, filePath),
        tokenizeNonWhitespace(grammar, await readFile(filePath, 'utf8'))
      );
    }
    for (const requiredModule of [
      'ansi.cx',
      'async.cx',
      'bench.cx',
      'cli.cx',
      'color.cx',
      'crypto.cx',
      'diff.cx',
      'encoding.cx',
      'fs.cx',
      'http.cx',
      'net.cx',
      'path.cx',
      'serde.cx',
      'sync.cx',
      'test.cx',
      'uri.cx',
    ]) {
      expect(fileBasenames.has(requiredModule)).toBe(true);
    }
  }, 90_000);

  it('enforces all 3 strict scope invariants across all >= 17 fenced cx showcases in COMPARISONS.md', async () => {
    const showcases = extractCxShowcases(
      await readFile(path.resolve(COREX_ROOT, 'docs', 'COMPARISONS.md'), 'utf8')
    );
    expect(showcases.length).toBeGreaterThanOrEqual(17);

    const grammar = getCorexGrammar();
    for (let i = 0; i < showcases.length; i += 1) {
      assertStrictCorexScopeInvariants(
        `COMPARISONS.md#showcase-${i + 1}`,
        tokenizeNonWhitespace(grammar, showcases[i] ?? '')
      );
    }
  });

  it('injects source.corex scopes inside Markdown ```cx, ```corex, and ~~~{.corex} fenced blocks', () => {
    const markdownSample = [
      '# CoreX Documentation',
      '',
      '```cx',
      '@no_alloc',
      'pub fn square(val: i32): i32 {',
      '    return val * val;',
      '}',
      '```',
      '',
      '```corex',
      'pub struct Pair[T: Copy] {',
      '    pub left: T,',
      '    pub right: T,',
      '}',
      '```',
      '',
      '~~~{.corex}',
      'const LIMIT: usize = 64_usize;',
      '~~~',
    ].join('\n');

    const embeddedTokens: ScopedLexeme[] = [];
    for (const token of tokenizeNonWhitespace(getMarkdownGrammar(), markdownSample)) {
      if (hasScopeMatching(token, 'meta.embedded.block.corex')) {
        embeddedTokens.push(token);
      }
    }

    expect(embeddedTokens.length).toBeGreaterThan(20);
    assertStrictCorexScopeInvariants('markdown-injection', embeddedTokens);
    expect(findToken(embeddedTokens, 'pub', 0).leafScope).toBe('storage.modifier.corex');
    expect(findToken(embeddedTokens, 'square').leafScope).toBe('entity.name.function.corex');
    expect(findToken(embeddedTokens, 'i32', 0).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(embeddedTokens, 'Pair').leafScope).toBe('entity.name.type.struct.corex');
    expect(hasScopeMatching(findToken(embeddedTokens, 'Pair'), 'entity.name.type.corex')).toBe(
      true
    );
    expect(findToken(embeddedTokens, 'Copy').leafScope).toBe('support.type.group.corex');
    expect(findToken(embeddedTokens, 'LIMIT').leafScope).toBe('entity.name.constant.corex');
  });
});

// --------- Keywords, Primitives, Contextual & Groups ----------

describe('DR-22 keywords, primitives, contextual keywords, and Constrained Type Groups', () => {
  it('tokenizes all 49 reserved keywords with exact lexical scopes, flags retired mod, and rejects identifier prefixes', () => {
    expect(RESERVED_KEYWORDS).toHaveLength(49);

    const allKeywordsSnippet = [
      'use core/mem as mem_alias;',
      'pub struct Boxed { pub val: u32 }',
      'pub enum Choice { Alpha, Beta }',
      'pub union Words { pub raw_u32: u32 }',
      'pub bit_field Flags: u8 { pub is_set: bool, _: 3 = 0, pub code: u8[4] }',
      'pub trait Runnable { fn step(&self): Self; }',
      'pub type Alias = u32;',
      'pub const MAX_CAP: usize = 8;',
      'impl Runnable for Boxed {',
      '    pub subscript(idx: usize): u32 { & { _ = idx; yield self.val; } }',
      '    fn step(&self): Self { return Boxed { val: self.val }; }',
      '}',
      'extern "C" { fn c_hook(ptr: *mut u8); }',
      'pub async fn exercise(own item: Boxed, slice_ref: &mut [u32]): u32!u8 {',
      '    let flag = true and not false or (1 is i32);',
      '    var acc: u32 = comptime { 0 };',
      '    defer { _ = flag; }',
      '    errdefer { acc = 0; }',
      '    with context.allocator = context.allocator {',
      '        for elem in slice_ref {',
      '            if elem == 0 { continue; } else { acc += elem; }',
      '        }',
      '        while acc < 10 { break; }',
      '        loop { break; }',
      '    }',
      '    let opt_v: u32? = .Some(acc);',
      '    let unwrapped = opt_v orelse 0;',
      '    let res_v: u32!u8 = .Ok(unwrapped);',
      '    let handled = res_v catch 0;',
      '    unsafe { _ = handled; }',
      '    await async { 1 };',
      '    match Choice.Alpha {',
      '        .Alpha where handled > 0 => return .Ok(handled),',
      '        .Beta => unreachable,',
      '    }',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), allKeywordsSnippet);
    assertStrictCorexScopeInvariants('all-49-keywords', tokens);

    const matchedSet = new Set<string>();
    for (const token of tokens) {
      matchedSet.add(token.lexeme);
    }
    for (const kw of RESERVED_KEYWORDS) {
      expect(matchedSet.has(kw), `Missing reserved keyword '${kw}' in fixture`).toBe(true);
      const kwToken = findToken(tokens, kw);
      expect(
        kwToken.leafScope === 'variable.other.readwrite.corex',
        `Keyword '${kw}' fell through to plain identifier scope: ${kwToken.scopes.join(' > ')}`
      ).toBe(false);
    }

    const retiredModTokens = tokenizeNonWhitespace(getCorexGrammar(), 'pub mod legacy_decl;');
    expect(findToken(retiredModTokens, 'mod').leafScope).toBe('invalid.illegal.retired-mod.corex');

    const negTokens = tokenizeNonWhitespace(
      getCorexGrammar(),
      'let null = 0; let mod_name = 4; let fn_name = 1; let own_value = 2; let u8_slice = 3; let true_flag = null + fn_name + mod_name;'
    );
    assertStrictCorexScopeInvariants('negative-identifier-prefixes', negTokens);
    expect(findToken(negTokens, 'null', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'null', 1).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'mod_name', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'mod_name', 1).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'fn_name', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'own_value', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'u8_slice', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(negTokens, 'true_flag', 0).leafScope).toBe('variable.other.readwrite.corex');
  });

  it('tokenizes all 20 primitive types (including opaque) and all 13 Constrained Type Groups', () => {
    expect(PRIMITIVE_TYPES).toHaveLength(20);
    expect(CONSTRAINED_TYPE_GROUPS).toHaveLength(13);

    const primLines: string[] = [];
    for (let i = 0; i < PRIMITIVE_TYPES.length; i += 1) {
      primLines.push(`type P${i} = *${PRIMITIVE_TYPES[i]};`);
    }
    for (let i = 0; i < CONSTRAINED_TYPE_GROUPS.length; i += 1) {
      primLines.push(`fn g${i}[T: ${CONSTRAINED_TYPE_GROUPS[i]}](val: T): T { return val; }`);
    }

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), primLines.join('\n'));
    assertStrictCorexScopeInvariants('primitives-and-groups', tokens);

    for (const prim of PRIMITIVE_TYPES) {
      expect(findToken(tokens, prim).leafScope).toBe('storage.type.primitive.corex');
    }
    for (const group of CONSTRAINED_TYPE_GROUPS) {
      expect(findToken(tokens, group).leafScope).toBe('support.type.group.corex');
    }
  });

  it('distinguishes all 10 active contextual keywords in syntactic vs ordinary identifier positions and flags retired distinct/inout/static/any', () => {
    expect(CONTEXTUAL_KEYWORDS).toHaveLength(10);

    const positiveContextual = [
      'pub mod SubNs { pub const TAG: u32 = 1_u32; }',
      'pub(pkg) fn internal_pkg() {}',
      'pub(super) fn internal_super() {}',
      '@soa pub struct LaneRow { pub lane: f32 }',
      'pub fn probe(view: &dyn Display, slot: &out u32): *mut u8 {',
      '    let raw_ptr = &raw slot;',
      '    let raw_mut_ptr = &raw mut slot;',
      '    let null_ptr: *mut u8 = .null;',
      '    _ = (view, raw_ptr, raw_mut_ptr);',
      '    return null_ptr;',
      '}',
      'test "contextual test block" { }',
      'bench "contextual bench block" (bencher: &mut Bencher) { }',
    ].join('\n');

    const grammar = getCorexGrammar();
    const posTokens = tokenizeNonWhitespace(grammar, positiveContextual);
    assertStrictCorexScopeInvariants('contextual-positive', posTokens);

    expect(findToken(posTokens, 'mod').leafScope).toBe('keyword.other.mod.corex');
    expect(findToken(posTokens, 'pkg').leafScope).toBe('storage.modifier.visibility.scope.corex');
    expect(findToken(posTokens, 'super').leafScope).toBe('storage.modifier.visibility.scope.corex');
    expect(findToken(posTokens, 'soa').leafScope).toBe('storage.modifier.soa.corex');
    expect(findToken(posTokens, 'dyn').leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(posTokens, 'out').leafScope).toBe('storage.modifier.out.corex');
    expect(findToken(posTokens, 'raw', 0).leafScope).toBe('storage.modifier.raw.corex');
    expect(findToken(posTokens, 'raw', 1).leafScope).toBe('storage.modifier.raw.corex');
    expect(findToken(posTokens, 'null').leafScope).toBe('constant.language.null.corex');
    expect(findToken(posTokens, 'test').leafScope).toBe('keyword.declaration.test.corex');
    expect(findToken(posTokens, 'bench').leafScope).toBe('keyword.declaration.test.corex');

    const negativeIdentifiers = [
      'fn pkg(out: u32): u32 {',
      '    let test = 1;',
      '    let bench = 2;',
      '    let raw = 3;',
      '    let soa = 4;',
      '    let null = 5;',
      '    let distinct = 6;',
      '    let static = 7;',
      '    let any = 8;',
      '    let dyn = 9;',
      '    let super = 10;',
      '    return out + test + bench + raw + soa + null + distinct + static + any + dyn + super;',
      '}',
    ].join('\n');

    const negTokens = tokenizeNonWhitespace(grammar, negativeIdentifiers);
    assertStrictCorexScopeInvariants('contextual-negative', negTokens);

    expect(findToken(negTokens, 'pkg').leafScope).toBe('entity.name.function.corex');
    expect(findToken(negTokens, 'out', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(negTokens, 'out', 1).leafScope).toBe('variable.other.readwrite.corex');

    const localContextualNames = [
      'test',
      'bench',
      'raw',
      'soa',
      'null',
      'distinct',
      'static',
      'any',
      'dyn',
      'super',
    ];
    for (const identName of localContextualNames) {
      expect(findToken(negTokens, identName, 0).leafScope).toBe('variable.other.readwrite.corex');
      expect(findToken(negTokens, identName, 1).leafScope).toBe('variable.other.readwrite.corex');
    }

    const retiredContextualCases: readonly (readonly [string, string, string])[] = [
      ['type HandleId = distinct u64;', 'distinct', 'invalid.illegal.retired-distinct.corex'],
      [
        'extern "C" { static mut errno_val: i32; }',
        'static',
        'invalid.illegal.retired-static.corex',
      ],
      ['pub fn bad_any(num: any Number) {}', 'any', 'invalid.illegal.retired-any.corex'],
      [
        'impl Ring { pub subscript(idx: usize): u32 { inout { yield &mut self.buf[idx]; } } }',
        'inout',
        'invalid.illegal.retired-inout.corex',
      ],
    ];
    for (const [snippet, lexeme, expectedScope] of retiredContextualCases) {
      const retiredTokens = tokenizeNonWhitespace(grammar, snippet);
      expect(findToken(retiredTokens, lexeme).leafScope).toBe(expectedScope);
    }
  });
});

// --- Nominal Types, Annotations, Headers & Nested Comments ----

describe('Types vs variants vs constants, @attributes, @soa, frontmatter, ^labels, and comments', () => {
  it('distinguishes Self, PascalCase types, enum variants, and SCREAMING_SNAKE_CASE constants', () => {
    const casingSnippet = [
      'const GLOBAL_MASK: u32 = 0xFF00_u32;',
      'pub enum PacketKind {',
      '    Ping,',
      '    Data(PayloadHeader),',
      '    Control { flags: u8 },',
      '    Reset = 255,',
      '}',
      'impl PacketKind {',
      '    pub fn default_kind(): Self {',
      '        let mask = GLOBAL_MASK;',
      '        _ = mask;',
      '        let explicit = PacketKind.Ping;',
      '        _ = explicit;',
      '        return .Reset;',
      '    }',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), casingSnippet);
    assertStrictCorexScopeInvariants('casing-disjointness', tokens);

    expect(hasScopeMatching(findToken(tokens, 'GLOBAL_MASK', 0), 'constant.other.caps.corex')).toBe(
      true
    );
    expect(hasScopeMatching(findToken(tokens, 'GLOBAL_MASK', 1), 'constant.other.caps.corex')).toBe(
      true
    );
    expect(findToken(tokens, 'PacketKind', 0).leafScope).toBe('entity.name.type.enum.corex');
    expect(findToken(tokens, 'Ping', 0).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'Data').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'PayloadHeader').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'Control').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'Reset', 0).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'Self').leafScope).toBe('entity.name.type.self.corex');
    expect(findToken(tokens, 'PacketKind', 2).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'Ping', 1).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'Reset', 1).leafScope).toBe('variable.other.enummember.corex');
  });

  it('scopes @repr/@link, @size_of, @soa, shebang + TOML frontmatter, ^labels, and DR-24/DR-29 /# & /| docstrings', () => {
    const scriptWithHeader = [
      '#!/usr/bin/env corex',
      '---',
      '# Script manifest comment',
      '[dependencies]',
      'json-wire = { version = "1.4.0", allow_caps = [] }',
      String.raw`[target."cfg(target = \"windows\")".dependencies]`,
      'win-sys = "0.2.0"',
      'updated_at = 2026-11-20T12:00:00Z',
      'limit = +inf',
      '---',
      '/| Computes stride across aligned SoA particle buffers.',
      '/| = Total byte stride across the particle slice.',
      '@repr(C, align=.CacheLine, zero_pad=true)',
      '@link(name="cx_particle", section=".rodata")',
      '@soa pub struct Particle { pub mass: f32 }',
      '@deprecated(since="0.2.0", reason="legacy")',
      'pub fn compute(slice_soa: &@soa [Particle], raw_c: *c_void): usize {',
      '    let c_float = 1.0_f32;',
      '    let c_size_t = 0_usize;',
      '    _ = (raw_c, c_float, c_size_t);',
      '    errdefer |err| { _ = err; }',
      '    let stride = @size_of[usize]() + @align_of[Particle]();',
      '    ^fsm match State.Idle {',
      '        .Idle => continue ^fsm .Done,',
      '        .Done => break ^fsm stride,',
      '    }',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), scriptWithHeader);
    assertStrictCorexScopeInvariants('headers-attrs-labels-comments', tokens);

    expect(findToken(tokens, '#!').leafScope).toBe('punctuation.definition.comment.shebang.corex');
    expect(findToken(tokens, '---', 0).leafScope).toBe(
      'punctuation.definition.separator.frontmatter.corex'
    );
    expect(findToken(tokens, 'dependencies', 0).leafScope).toBe(
      'entity.name.section.table.toml.corex'
    );
    expect(findToken(tokens, 'dependencies', 1).leafScope).toBe('variable.other.key.toml.corex');
    expect(findToken(tokens, 'json-wire').leafScope).toBe('variable.other.key.toml.corex');
    expect(findToken(tokens, '2026-11-20T12:00:00Z').leafScope).toBe(
      'constant.other.datetime.toml.corex'
    );
    expect(findToken(tokens, '+inf').leafScope).toBe('constant.numeric.toml.corex');
    const docReturnEq = tokens.find((tok) => tok.line === 11 && tok.lexeme === '=');
    expect(docReturnEq?.leafScope).toBe('keyword.operator.documentation.return.corex');
    expect(findToken(tokens, 'c_void').leafScope).toBe('support.type.builtin.ffi.corex');
    expect(findToken(tokens, 'c_float', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'c_size_t', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, '|', 0).leafScope).toBe('keyword.operator.parameters.begin.corex');
    expect(findToken(tokens, 'err', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, '|', 1).leafScope).toBe('keyword.operator.parameters.end.corex');

    expect(findToken(tokens, '@', 0).leafScope).toBe('punctuation.definition.annotation.corex');
    expect(findToken(tokens, 'repr').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(tokens, 'C').leafScope).toBe('support.constant.attribute.corex');
    expect(findToken(tokens, 'align').leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(tokens, 'CacheLine').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'zero_pad').leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(tokens, 'link').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(tokens, 'deprecated').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(tokens, 'since').leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(tokens, '@', 5).leafScope).toBe('support.function.builtin.intrinsic.corex');
    expect(findToken(tokens, 'size_of').leafScope).toBe('support.function.builtin.intrinsic.corex');
    expect(findToken(tokens, '@', 6).leafScope).toBe('support.function.builtin.intrinsic.corex');
    expect(findToken(tokens, 'align_of').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );

    expect(findToken(tokens, 'soa', 0).leafScope).toBe('storage.modifier.soa.corex');
    expect(hasScopeMatching(findToken(tokens, 'soa', 0), 'storage.type.annotation.corex')).toBe(
      true
    );
    expect(findToken(tokens, 'soa', 1).leafScope).toBe('storage.modifier.soa.corex');

    expect(findToken(tokens, '^', 0).leafScope).toBe('punctuation.definition.label.corex');
    expect(findToken(tokens, 'fsm', 0).leafScope).toBe('entity.name.label.corex');
    expect(findToken(tokens, '^', 1).leafScope).toBe('punctuation.definition.label.corex');
    expect(findToken(tokens, 'fsm', 1).leafScope).toBe('entity.name.label.corex');
    expect(findToken(tokens, '^', 2).leafScope).toBe('punctuation.definition.label.corex');
    expect(findToken(tokens, 'fsm', 2).leafScope).toBe('entity.name.label.corex');

    expect(findToken(tokens, 'pub', 0).leafScope).toBe('storage.modifier.corex');
    expect(findToken(tokens, 'compute').leafScope).toBe('entity.name.function.corex');

    const nonReenteringShebang = [
      '#!/usr/bin/env corex',
      '---',
      '[package]',
      'name = "once-only"',
      '---',
      '---',
      'pub fn main(): i32 { return 0; }',
    ].join('\n');
    const onceTokens = tokenizeNonWhitespace(getCorexGrammar(), nonReenteringShebang);
    expect(findToken(onceTokens, 'main').leafScope).toBe('entity.name.function.corex');
    expect(
      hasScopeMatching(findToken(onceTokens, 'main'), 'meta.embedded.block.frontmatter.toml.corex')
    ).toBe(false);

    const bareFrontmatter = [
      '---',
      '[package]',
      'name = "script-only"',
      '---',
      'pub fn main(): i32 { return 0; }',
    ].join('\n');
    const bareTokens = tokenizeNonWhitespace(getCorexGrammar(), bareFrontmatter);
    assertStrictCorexScopeInvariants('bare-frontmatter', bareTokens);
    expect(findToken(bareTokens, '---', 0).leafScope).toBe(
      'punctuation.definition.separator.frontmatter.corex'
    );
    expect(findToken(bareTokens, 'package').leafScope).toBe('entity.name.section.table.toml.corex');

    const lineDocAndOrdinarySlashSnippet = [
      '/# Module doc header',
      '//// Banner divider comment (4 slashes)',
      '///| Ordinary triple-slash pipe comment',
      '///# Ordinary triple-slash hash comment',
      '/| Outer item doc',
      'pub fn documented() {}',
    ].join('\n');
    const validDocTokens = tokenizeNonWhitespace(getCorexGrammar(), lineDocAndOrdinarySlashSnippet);
    assertStrictCorexScopeInvariants('adr24a-valid-comments', validDocTokens);
    expect(findToken(validDocTokens, '/#').leafScope).toBe(
      'punctuation.definition.comment.documentation.module.corex'
    );
    expect(
      hasScopeMatching(
        findToken(validDocTokens, ' Module doc header'),
        'comment.line.documentation.module.corex'
      )
    ).toBe(true);
    expect(
      hasScopeMatching(
        findToken(validDocTokens, '// Banner divider comment (4 slashes)'),
        'comment.line.double-slash.corex'
      )
    ).toBe(true);
    expect(
      hasScopeMatching(
        findToken(validDocTokens, '/| Ordinary triple-slash pipe comment'),
        'comment.line.double-slash.corex'
      )
    ).toBe(true);
    expect(
      hasScopeMatching(
        findToken(validDocTokens, '/# Ordinary triple-slash hash comment'),
        'comment.line.double-slash.corex'
      )
    ).toBe(true);
    expect(findToken(validDocTokens, '/|').leafScope).toBe(
      'punctuation.definition.comment.documentation.corex'
    );
    expect(
      hasScopeMatching(
        findToken(validDocTokens, ' Outer item doc'),
        'comment.line.documentation.corex'
      )
    ).toBe(true);

    const markdownDocSnippet = [
      '/# # Module Heading',
      '/# Inline `Vec[u8]` and ``a `b` c`` with ***both***, ___uboth___, **bold**, __ubold__, ' +
        '*italic*, _emph_, ~~legacy~~, ~Copy (~10 ms), and [Spec](https://corex.dev).',
      '/# Escapes: Hello\\nworld! and \\* in docs\\',
      '/| Wrapped item line\\\\ then\\',
      '// Strip trailing \\r\\nbytes\\',
      '// Inline `buf` with **care**',
      '/| ```cx',
      '/| let sample = 1;',
      '/| ```',
      'pub fn doc_rich() {}',
    ].join('\n');
    const mdDocTokens = tokenizeNonWhitespace(getCorexGrammar(), markdownDocSnippet);
    assertStrictCorexScopeInvariants('docstring-markdown-scopes', mdDocTokens);
    expect(findToken(mdDocTokens, '#').leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(mdDocTokens, ' Module Heading').leafScope).toBe(
      'markup.heading.markdown.corex'
    );
    expect(findToken(mdDocTokens, '`', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(mdDocTokens, 'Vec[u8]').leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(mdDocTokens, 'a `b` c').leafScope).toBe('comment.raw.markdown.corex');
    for (const tok of mdDocTokens) {
      expect(tok.leafScope).not.toBe('constant.character.escape.comment.corex');
      if (tok.line === 4) {
        expect(tok.leafScope).not.toBe('constant.character.escape.markdown.corex');
      }
    }
    expect(findToken(mdDocTokens, '\\', 0).leafScope).toBe(
      'constant.character.escape.markdown.corex'
    );
    expect(findToken(mdDocTokens, String.raw`\\`).leafScope).toBe(
      'constant.character.escape.markdown.corex'
    );
    expect(findToken(mdDocTokens, '\\', 1).leafScope).toBe(
      'constant.character.escape.markdown.corex'
    );
    expect(findToken(mdDocTokens, '***', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(hasScopeMatching(findToken(mdDocTokens, 'both'), 'markup.bold.markdown.corex')).toBe(
      true
    );
    expect(findToken(mdDocTokens, 'both').leafScope).toBe('markup.italic.markdown.corex');
    expect(findToken(mdDocTokens, '___', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(hasScopeMatching(findToken(mdDocTokens, 'uboth'), 'markup.bold.markdown.corex')).toBe(
      true
    );
    expect(findToken(mdDocTokens, 'uboth').leafScope).toBe('markup.italic.markdown.corex');
    expect(findToken(mdDocTokens, '**', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(mdDocTokens, 'bold').leafScope).toBe('markup.bold.markdown.corex');
    expect(findToken(mdDocTokens, '__', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(mdDocTokens, 'ubold').leafScope).toBe('markup.bold.markdown.corex');
    expect(findToken(mdDocTokens, 'italic').leafScope).toBe('markup.italic.markdown.corex');
    expect(findToken(mdDocTokens, 'emph').leafScope).toBe('markup.italic.markdown.corex');
    expect(findToken(mdDocTokens, '~~', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(mdDocTokens, 'legacy').leafScope).toBe('markup.strikethrough.markdown.corex');
    expect(findToken(mdDocTokens, 'Spec').leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(mdDocTokens, 'https://corex.dev').leafScope).toBe(
      'markup.underline.link.markdown.corex'
    );
    expect(findToken(mdDocTokens, String.raw`\*`).leafScope).toBe(
      'constant.character.escape.markdown.corex'
    );
    expect(findToken(mdDocTokens, '```', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(mdDocTokens, 'cx').leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(mdDocTokens, 'let').leafScope).toBe('keyword.declaration.variable.corex');
    expect(findToken(mdDocTokens, 'sample').leafScope).toBe('variable.other.readwrite.corex');

    const retiredCommentsAndAttrs = tokenizeNonWhitespace(
      getCorexGrammar(),
      [
        '/* inline retired */ let after_inline = 1;',
        '/** retired outer /* nested */ block */',
        '/*! retired inner block */',
        '//! retired module doc',
        '/// retired item doc',
        '@align(16) @zero_pad @link_name("sym") @[legacy]',
        'pub fn after_doc() {}',
      ].join('\n')
    );
    expect(findToken(retiredCommentsAndAttrs, '/*', 0).leafScope).toBe(
      'invalid.illegal.retired-comment.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, 'after_inline').leafScope).toBe(
      'variable.other.readwrite.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '/*', 1).leafScope).toBe(
      'invalid.illegal.retired-comment.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '/*', 3).leafScope).toBe(
      'invalid.illegal.retired-comment.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '//! retired module doc').leafScope).toBe(
      'invalid.illegal.retired-comment.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '/// retired item doc').leafScope).toBe(
      'invalid.illegal.retired-comment.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '@align').leafScope).toBe(
      'invalid.illegal.retired-attribute.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '@zero_pad').leafScope).toBe(
      'invalid.illegal.retired-attribute.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '@link_name').leafScope).toBe(
      'invalid.illegal.retired-attribute.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, '@[').leafScope).toBe(
      'invalid.illegal.retired-attribute.corex'
    );
    expect(findToken(retiredCommentsAndAttrs, 'after_doc').leafScope).toBe(
      'entity.name.function.corex'
    );
  });

  it('prevents mid-line and unclosed /| or /# fenced code blocks from leaking state onto subsequent code lines', () => {
    const docFenceLeakSnippet = [
      'let mid_item = 1; /| ```cx',
      'pub fn after_mid_item() {}',
      'let mid_mod = 2; /# ```cx',
      'pub fn after_mid_mod() {}',
      '/| ```cx',
      '/| let inside_unclosed_item = 3;',
      'pub fn after_unclosed_item() {}',
      '/# ~~~cx',
      '/# let inside_unclosed_mod = 4;',
      'pub fn after_unclosed_mod() {}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), docFenceLeakSnippet);
    assertStrictCorexScopeInvariants('doc-fence-no-leak', tokens);

    expect(findToken(tokens, 'inside_unclosed_item').leafScope).toBe(
      'variable.other.readwrite.corex'
    );
    expect(
      hasScopeMatching(findToken(tokens, 'inside_unclosed_item'), 'markup.raw.block.markdown.corex')
    ).toBe(true);
    expect(findToken(tokens, 'inside_unclosed_mod').leafScope).toBe(
      'variable.other.readwrite.corex'
    );
    expect(
      hasScopeMatching(findToken(tokens, 'inside_unclosed_mod'), 'markup.raw.block.markdown.corex')
    ).toBe(true);

    for (const fnName of [
      'after_mid_item',
      'after_mid_mod',
      'after_unclosed_item',
      'after_unclosed_mod',
    ]) {
      const fnToken = findToken(tokens, fnName);
      expect(fnToken.leafScope).toBe('entity.name.function.corex');
      expect(hasScopeMatching(fnToken, 'comment')).toBe(false);
      expect(hasScopeMatching(fnToken, 'markup')).toBe(false);
    }
  });
});

// --------- Strings, Interpolation, Numbers & Closures ---------

describe('Strings, recursive {expr=:#06x} interpolation, numbers, and closure vs bitwise |', () => {
  it('tokenizes ADR-24B multiline "<newline> … ", plain placeholders vs literal {{world}}, and f"…" / f#"…"# interpolation', () => {
    const literalsSnippet = [
      String.raw`let s_double = "hello {{world}} \n \x2A \u{03BB}";`,
      'let s_multi = "',
      '    plain line {tmpl_key}',
      '    ";',
      'let f_multi = f"',
      '    line one {1 + 2=:#06x}',
      '    ";',
      'let f_guarded_multi = f#"',
      String.raw`    guarded "quotes" \n {{brace_ok}} {val=:#04x}`,
      '    "#;',
      String.raw`let s_raw = r#"raw "quoted" \n no-escape"#;`,
      'let s_raw_multi = r#"',
      '    raw multiline "body"',
      '    "#;',
      String.raw`let b_double = b"ascii \x7F \r\n";`,
      'let b_multi = b"',
      String.raw`    cooked byte block \x00`,
      '    ";',
      String.raw`let br_single = br#"raw \xFF bytes"#;`,
      'let br_multi = br#"',
      '    raw byte multiline',
      '    "#;',
      String.raw`let ch_utf8 = '\u{10348}';`,
      String.raw`let ch_byte = b'\x41';`,
      String.raw`let plain_tmpl = "[{loc.file}:{loc.line}] = {value:?} {p}% /users/{id} {0}\n";`,
      'let non_tmpl = "{} and if (len == 0) { return -1; }";',
      'let nested_interp = f"outer {{lit}} {format_tag(f#"inner "q" {val=:#04x}"#)=} {if ok => "UP" else "DOWN"}";',
      'let var_specs = f"{x:?} {addr:#010x} {mask:08b} {ratio:.2f} {name:>12} {val:─^10} {self:#x} {true:?}";',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), literalsSnippet);
    assertStrictCorexScopeInvariants('all-string-and-char-forms', tokens);

    expect(findToken(tokens, 'hello ').leafScope).toBe('string.quoted.double.corex');
    expect(findToken(tokens, '{{', 0).leafScope).toBe('string.quoted.double.corex');
    expect(findToken(tokens, 'world}} ').leafScope).toBe('string.quoted.double.corex');
    for (const tok of tokens) {
      if (tok.line === 0) {
        expect(tok.leafScope).not.toBe('constant.character.escape.brace.corex');
        expect(tok.leafScope).not.toBe('keyword.operator.placeholder.corex');
      }
      if (tok.line === 27) {
        expect(tok.leafScope).not.toBe('keyword.operator.placeholder.corex');
      }
    }

    expect(findToken(tokens, '{tmpl_key}').leafScope).toBe('keyword.operator.placeholder.corex');
    expect(findToken(tokens, '{loc.file}').leafScope).toBe('keyword.operator.placeholder.corex');
    expect(findToken(tokens, '{loc.line}').leafScope).toBe('keyword.operator.placeholder.corex');
    expect(findToken(tokens, '{value:?}').leafScope).toBe('keyword.operator.placeholder.corex');
    expect(findToken(tokens, '{p}').leafScope).toBe('keyword.operator.placeholder.corex');
    expect(findToken(tokens, '{id}').leafScope).toBe('keyword.operator.placeholder.corex');
    expect(findToken(tokens, '{0}').leafScope).toBe('keyword.operator.placeholder.corex');

    expect(findToken(tokens, '{{', 1).leafScope).toBe('constant.character.escape.brace.corex');
    expect(findToken(tokens, '}}', 0).leafScope).toBe('constant.character.escape.brace.corex');
    expect(findToken(tokens, '{{', 2).leafScope).toBe('constant.character.escape.brace.corex');
    expect(findToken(tokens, '}}', 1).leafScope).toBe('constant.character.escape.brace.corex');
    expect(findToken(tokens, '{', 0).leafScope).toBe(
      'punctuation.definition.interpolation.begin.corex'
    );
    expect(findToken(tokens, '}', 0).leafScope).toBe(
      'punctuation.definition.interpolation.end.corex'
    );
    expect(findToken(tokens, ':#06x').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':#04x', 0).leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':#04x', 1).leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, '=', 3).leafScope).toBe('keyword.operator.debug-eq.corex');
    expect(findToken(tokens, 'addr').leafScope).toBe('variable.other.readwrite.corex');
    expect(hasScopeMatching(findToken(tokens, 'addr'), 'meta.embedded.line.corex')).toBe(true);
    expect(hasScopeMatching(findToken(tokens, 'format_tag'), 'source.corex')).toBe(true);
    expect(findToken(tokens, ':?').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':#010x').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':08b').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':.2f').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':>12').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, ':─^10').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, 'self').leafScope).toBe('variable.language.self.corex');
    expect(findToken(tokens, 'true').leafScope).toBe('constant.language.boolean.corex');
    for (const [prefixLex, occ] of [
      ['f', 0],
      ['f', 1],
      ['r', 0],
      ['r', 1],
      ['b', 0],
      ['b', 1],
      ['b', 2],
      ['br', 0],
      ['br', 1],
    ] as const) {
      const prefixTok = findToken(tokens, prefixLex, occ);
      expect(prefixTok.leafScope).toBe('constant.character.escape.prefix.corex');
      expect(hasScopeMatching(prefixTok, 'storage.type.string.corex')).toBe(true);
    }
    expect(findToken(tokens, "'", 0).leafScope).toBe('punctuation.definition.string.begin.corex');
    expect(findToken(tokens, "'", 1).leafScope).toBe('punctuation.definition.string.end.corex');
    expect(findToken(tokens, "'", 2).leafScope).toBe('punctuation.definition.string.begin.corex');
    expect(findToken(tokens, "'", 3).leafScope).toBe('punctuation.definition.string.end.corex');
    for (const tok of tokens) {
      expect(tok.leafScope.startsWith('punctuation.definition.char.')).toBe(false);
    }

    const retiredTripleQuotes = tokenizeNonWhitespace(
      getCorexGrammar(),
      'let t1 = """old"""; let t2 = f"""old"""; let t3 = r#"""old"""#; let t4 = b"""old"""; let t5 = br#"""old"""#;'
    );
    expect(findToken(retiredTripleQuotes, '"""', 0).leafScope).toBe(
      'invalid.illegal.retired-triple-quote.corex'
    );
    expect(findToken(retiredTripleQuotes, 'f"""').leafScope).toBe(
      'invalid.illegal.retired-triple-quote.corex'
    );
    expect(findToken(retiredTripleQuotes, 'r#"""').leafScope).toBe(
      'invalid.illegal.retired-triple-quote.corex'
    );
    expect(findToken(retiredTripleQuotes, 'b"""').leafScope).toBe(
      'invalid.illegal.retired-triple-quote.corex'
    );
    expect(findToken(retiredTripleQuotes, 'br#"""').leafScope).toBe(
      'invalid.illegal.retired-triple-quote.corex'
    );
  });

  it(
    String.raw`recovers at EOL on unclosed strings, continues across trailing \, and flags invalid escapes`,
    () => {
      const recoveryAndContinuation = [
        'let broken = "unterminated string literal',
        'let recovered_after_eol = 42;',
        `let continued = "first line ${String.fromCharCode(92)}`,
        'second line";',
        'let after_continued = 99;',
      ].join('\n');

      const tokens = tokenizeNonWhitespace(getCorexGrammar(), recoveryAndContinuation);
      assertStrictCorexScopeInvariants('eol-recovery-and-continuation', tokens);

      expect(findToken(tokens, 'let', 1).leafScope).toBe('keyword.declaration.variable.corex');
      expect(findToken(tokens, 'recovered_after_eol').leafScope).toBe(
        'variable.other.readwrite.corex'
      );
      expect(findToken(tokens, '\\').leafScope).toBe(
        'constant.character.escape.line-continuation.corex'
      );
      expect(hasScopeMatching(findToken(tokens, 'second line'), 'string.quoted.double.corex')).toBe(
        true
      );
      expect(findToken(tokens, 'after_continued').leafScope).toBe('variable.other.readwrite.corex');

      const badTokens = tokenizeNonWhitespace(
        getCorexGrammar(),
        String.raw`let bad_str = "illegal \{ \q"; let bad_fmt = f"illegal \}"; let bad_byte = b"\u{0041}";`
      );
      expect(findToken(badTokens, String.raw`\{`).leafScope).toBe(
        'invalid.illegal.escape.brace.corex'
      );
      expect(findToken(badTokens, String.raw`\}`).leafScope).toBe(
        'invalid.illegal.escape.brace.corex'
      );
      expect(findToken(badTokens, String.raw`\q`).leafScope).toBe('invalid.illegal.escape.corex');
      expect(findToken(badTokens, String.raw`\u{0041}`).leafScope).toBe(
        'invalid.illegal.escape.unicode-in-byte.corex'
      );
    }
  );

  it('terminates opening quotes followed by trailing spaces at EOL without entering multiline string mode', async () => {
    const trailingSpacesSnippet = [
      'let s_spaces = "   ',
      'let after_plain = 1;',
      'let f_spaces = f"   ',
      'let after_fmt = 2;',
      'let fg_spaces = f#"   ',
      'let after_fmt_guarded = 3;',
      'let b_spaces = b"   ',
      'let after_byte = 4;',
      'let r_spaces = r#"   ',
      'let after_raw = 5;',
      'let br_spaces = br#"   ',
      'let after_byte_raw = 6;',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), trailingSpacesSnippet);
    assertStrictCorexScopeInvariants('trailing-spaces-after-opening-quote', tokens);

    for (const recoveredVar of [
      'after_plain',
      'after_fmt',
      'after_fmt_guarded',
      'after_byte',
      'after_raw',
      'after_byte_raw',
    ]) {
      const varToken = findToken(tokens, recoveredVar);
      expect(varToken.leafScope).toBe('variable.other.readwrite.corex');
      expect(hasScopeMatching(varToken, 'string')).toBe(false);
    }

    const multilineEnterRule = (
      JSON.parse(await readFile(LANGUAGE_CONFIG_PATH, 'utf8')) as LanguageConfigurationSchema
    ).onEnterRules?.at(-1);
    expect(multilineEnterRule).toBeDefined();
    const enterBeforeRx = new RegExp(multilineEnterRule?.beforeText ?? '');
    expect(enterBeforeRx.test('    let ok_plain = "')).toBe(true);
    expect(enterBeforeRx.test('    let ok_fmt = f#"')).toBe(true);
    expect(enterBeforeRx.test('    let bad_plain = "   ')).toBe(false);
    expect(enterBeforeRx.test('    let bad_fmt = f#"   ')).toBe(false);
  });

  it('tokenizes _-separated SE-13 numeric suffixes and disambiguates |x| closures from a | b | c bitwise OR', () => {
    const numbersAndClosures = [
      'let hex_byte = 0xFF_u8;',
      'let bin_word = 0b1010_0101_u16;',
      'let oct_perm = 0o755_u32;',
      'let dec_size = 1_000_usize;',
      'let flt_val = 3.1415_f32 + 1.5e-4_f64;',
      'let mapper = |x: i32, own payload| x + 1;',
      'let branched = if fast => |lhs| lhs * 2 else |rhs| rhs + 1;',
      'let thunk = || 0_i32;',
      'let bit_mask = flag_a | flag_b | flag_c;',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), numbersAndClosures);
    assertStrictCorexScopeInvariants('numbers-and-closures', tokens);

    expect(findToken(tokens, '0xFF_u8').leafScope).toBe('constant.numeric.hex.corex');
    expect(findToken(tokens, '0b1010_0101_u16').leafScope).toBe('constant.numeric.binary.corex');
    expect(findToken(tokens, '0o755_u32').leafScope).toBe('constant.numeric.octal.corex');
    expect(findToken(tokens, '1_000_usize').leafScope).toBe('constant.numeric.decimal.corex');
    expect(findToken(tokens, '3.1415_f32').leafScope).toBe('constant.numeric.float.corex');
    expect(findToken(tokens, '1.5e-4_f64').leafScope).toBe('constant.numeric.float.corex');
    expect(findToken(tokens, '0_i32').leafScope).toBe('constant.numeric.decimal.corex');
    for (const tok of tokens) {
      expect(tok.leafScope).not.toBe('keyword.other.unit.corex');
    }

    expect(findToken(tokens, '|', 0).leafScope).toBe('keyword.operator.parameters.begin.corex');
    expect(findToken(tokens, 'x', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, 'payload').leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, '|', 1).leafScope).toBe('keyword.operator.parameters.end.corex');
    expect(findToken(tokens, 'lhs', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, 'rhs', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, '||').leafScope).toBe('keyword.operator.parameters.empty.corex');

    expect(findToken(tokens, '|', 6).leafScope).toBe('keyword.operator.bitwise.corex');
    expect(findToken(tokens, 'flag_b').leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, '|', 7).leafScope).toBe('keyword.operator.bitwise.corex');

    let hasInvalidDigit = false;
    for (const tok of tokenizeNonWhitespace(getCorexGrammar(), 'let bad_unit = 100_ms;')) {
      if (tok.leafScope === 'invalid.illegal.character.corex') {
        hasInvalidDigit = true;
        break;
      }
    }
    expect(hasInvalidDigit).toBe(true);
  });
});

// --------- DR-25 Lint Suppressions & Tool Directives ----------

describe('DR-25 @expect/@allow lint suppression attributes and // corex check:/fmt: directives', () => {
  it('tokenizes single-line and multi-line @expect and @allow attributes without splitting keyword slugs', () => {
    const attrSnippet = [
      '@expect(collapsible-if, manual-orelse-or-try, W0203, reason="matrix loop")',
      'pub fn single_line_expect(val: i32): i32 {',
      '    return val;',
      '}',
      '@expect(',
      '    single-char-ident,',
      '    needless-bool-branch, // inline comment inside multiline @expect',
      '    unused-mut-binding,',
      '    clone-on-copy,',
      '    W0002,',
      '    reason="multiline matrix loop",',
      ')',
      'pub fn multi_line_expect(val: i32): i32 {',
      '    return val;',
      '}',
      '@allow(non-canonical-case, reason="C FFI binding")',
      'pub fn ffi_binding_stub() {}',
      '@expect(style, reason="single-word selector fallback")',
      'pub fn single_word_selector_probe() {}',
      '@expected_custom_attr(flag=true)',
      'pub fn non_lint_attr_prefix() {}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), attrSnippet);
    assertStrictCorexScopeInvariants('dr25-lint-attributes', tokens);

    expect(findToken(tokens, '@', 0).leafScope).toBe('punctuation.definition.annotation.corex');
    const expectSingleTok = findToken(tokens, 'expect', 0);
    expect(expectSingleTok.leafScope).toBe('storage.type.annotation.lint.corex');
    expect(hasScopeMatching(expectSingleTok, 'storage.type.annotation.corex')).toBe(true);
    expect(hasScopeMatching(expectSingleTok, 'meta.annotation.lint.corex')).toBe(true);
    expect(findToken(tokens, '(', 0).leafScope).toBe('punctuation.section.parens.begin.corex');

    for (const slug of [
      'collapsible-if',
      'manual-orelse-or-try',
      'single-char-ident',
      'needless-bool-branch',
      'unused-mut-binding',
      'clone-on-copy',
      'non-canonical-case',
      'style',
    ]) {
      const slugTok = findToken(tokens, slug);
      expect(slugTok.leafScope).toBe('support.constant.lint-rule.corex');
      expect(hasScopeMatching(slugTok, 'meta.annotation.lint.corex')).toBe(true);
    }

    expect(findToken(tokens, 'W0203').leafScope).toBe('constant.other.lint-code.corex');
    expect(findToken(tokens, 'W0002').leafScope).toBe('constant.other.lint-code.corex');
    expect(findToken(tokens, ',', 0).leafScope).toBe('punctuation.separator.comma.corex');

    expect(findToken(tokens, 'reason', 0).leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(tokens, '=', 0).leafScope).toBe('punctuation.separator.key-value.eq.corex');
    expect(findToken(tokens, 'matrix loop').leafScope).toBe('string.quoted.double.corex');
    expect(findToken(tokens, ')', 0).leafScope).toBe('punctuation.section.parens.end.corex');

    expect(findToken(tokens, 'expect', 1).leafScope).toBe('storage.type.annotation.lint.corex');
    expect(findToken(tokens, 'reason', 1).leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(tokens, 'multiline matrix loop').leafScope).toBe('string.quoted.double.corex');

    const allowTok = findToken(tokens, 'allow');
    expect(allowTok.leafScope).toBe('storage.type.annotation.lint.corex');
    expect(hasScopeMatching(allowTok, 'storage.type.annotation.corex')).toBe(true);
    expect(findToken(tokens, 'reason', 2).leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(tokens, 'C FFI binding').leafScope).toBe('string.quoted.double.corex');

    const nonLintAttr = findToken(tokens, 'expected_custom_attr');
    expect(nonLintAttr.leafScope).toBe('storage.type.annotation.corex');
    expect(hasScopeMatching(nonLintAttr, 'meta.annotation.lint.corex')).toBe(false);

    for (const fnName of [
      'single_line_expect',
      'multi_line_expect',
      'ffi_binding_stub',
      'single_word_selector_probe',
      'non_lint_attr_prefix',
    ]) {
      const fnTok = findToken(tokens, fnName);
      expect(fnTok.leafScope).toBe('entity.name.function.corex');
      expect(hasScopeMatching(fnTok, 'meta.annotation.lint.corex')).toBe(false);
    }
  });

  it('tokenizes all 64 canonical Phase 11.4c lint slugs and W0xxx warning codes cleanly', () => {
    const all64Rules = [
      ['W0002', 'unused-suppression'],
      ['W0003', 'missing-suppression-reason'],
      ['W0004', 'prefer-expect-over-allow'],
      ['W0101', 'redundant-escape-sequence'],
      ['W0102', 'unicode-trojan-control'],
      ['W0103', 'confusable-ident'],
      ['W0104', 'ambiguous-unicode-text'],
      ['W0119', 'useless-format-string'],
      ['W0120', 'uninterpolated-fmt-braces'],
      ['W0121', 'needless-raw-string-hashes'],
      ['W0122', 'ungrouped-numeric-literal'],
      ['W0123', 'non-upper-hex-literal'],
      ['W0124', 'line-too-long'],
      ['W0201', 'non-canonical-case'],
      ['W0202', 'non-idiomatic-syntax'],
      ['W0203', 'single-char-ident'],
      ['W0204', 'shadowed-binding'],
      ['W0205', 'bool-predicate-naming'],
      ['W0206', 'getter-prefix-noise'],
      ['W0207', 'conversion-prefix-mismatch'],
      ['W0208', 'redundant-literal-type'],
      ['W0209', 'needless-trailing-return'],
      ['W0210', 'manual-assign-or-swap'],
      ['W0211', 'unit-expression-body'],
      ['W0212', 'redundant-attr-some'],
      ['W0213', 'duplicate-doc-entry'],
      ['W0214', 'redundant-doc-type'],
      ['W0215', 'non-canonical-doc-order'],
      ['W0216', 'noncanonical-import-locality'],
      ['W0217', 'intra-package-barrel-import'],
      ['W0218', 'redundant-modal-cast'],
      ['W0220', 'exclusive-char-range-pattern'],
      ['W0221', 'multiline-or-pattern-guard'],
      ['W0308', 'unused-region-alloc'],
      ['W0329', 'vacated-projection-abort'],
      ['W0330', 'ambient-dead-capability'],
      ['W0332', 'nondeterministic-sim-source'],
      ['W0333', 'redundant-private-contract'],
      ['W0334', 'redundant-move-clone'],
      ['W0335', 'string-concat-in-loop'],
      ['W0336', 'unreachable-errdefer'],
      ['W0401', 'unreachable-pattern'],
      ['W0402', 'unused-binding'],
      ['W0403', 'deprecated-use'],
      ['W0404', 'unused-import'],
      ['W0405', 'unused-mut-binding'],
      ['W0406', 'unused-pkg-visibility'],
      ['W0407', 'needless-bool-branch'],
      ['W0408', 'collapsible-if'],
      ['W0409', 'simplifiable-match'],
      ['W0410', 'manual-orelse-or-try'],
      ['W0411', 'single-use-temp'],
      ['W0412', 'clone-on-copy'],
      ['W0413', 'trivially-copy-pass-by-ref'],
      ['W0414', 'identical-operands'],
      ['W0415', 'unknown-doc-param'],
      ['W0416', 'partial-doc-params'],
      ['W0417', 'invalid-doc-marker'],
      ['W0418', 'unknown-doc-error-variant'],
      ['W0419', 'unsorted-doc-error-variants'],
      ['W0420', 'missing-unsafe-doc'],
      ['W0421', 'broken-doc-link'],
      ['W0422', 'redundant-bit-field-subwidth'],
      ['W0501', 'inlining-budget-exceeded'],
    ] as const;

    expect(all64Rules).toHaveLength(64);
    const catalogLines: string[] = [];
    for (const [code, slug] of all64Rules) {
      catalogLines.push(`@expect(${code}, ${slug}, reason="catalog parity")`);
    }
    catalogLines.push('pub fn catalog_anchor() {}');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), catalogLines.join('\n'));
    assertStrictCorexScopeInvariants('phase114c-all-64-rules', tokens);

    for (const [code, slug] of all64Rules) {
      expect(findToken(tokens, code).leafScope).toBe('constant.other.lint-code.corex');
      expect(findToken(tokens, slug).leafScope).toBe('support.constant.lint-rule.corex');
    }
  });

  it('tokenizes // corex check: and // corex fmt: preamble and trailing directives with -- rationales', () => {
    const directiveSnippet = [
      '// corex check: file-expect(unused-pkg-visibility, single-char-ident) -- Phase 11.2 reserve',
      '// corex check: file-allow(non-canonical-case, W0202) -- generated bindings',
      '// corex fmt: file-off -- hand-aligned lookup matrix',
      'pub fn directive_demo() {',
      '    let x = 1; // corex check: expect(unused-binding) -- intentional `x` fixture',
      '    let y = 2; // corex check: allow(W0402) -- target-gated binding',
      '    // corex fmt: off -- SIMD table',
      '    let lane = 0;',
      '    // corex fmt: on',
      '    // corex fmt: off --',
      '    let recovered = lane + x + y;',
      '    _ = recovered;',
      '}',
      '// corex checking prose comment (not a directive)',
      '//// corex check: banner comment (4 slashes)',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), directiveSnippet);
    assertStrictCorexScopeInvariants('dr25-comment-directives', tokens);

    expect(findToken(tokens, '//', 0).leafScope).toBe('punctuation.definition.comment.corex');
    expect(findToken(tokens, 'corex', 0).leafScope).toBe('keyword.control.directive.corex');
    expect(findToken(tokens, 'check', 0).leafScope).toBe('keyword.control.directive.corex');
    expect(findToken(tokens, ':', 0).leafScope).toBe('punctuation.separator.key-value.corex');
    expect(findToken(tokens, 'file-expect').leafScope).toBe('keyword.other.directive.corex');
    expect(findToken(tokens, 'unused-pkg-visibility').leafScope).toBe(
      'support.constant.lint-rule.corex'
    );
    expect(findToken(tokens, 'single-char-ident').leafScope).toBe(
      'support.constant.lint-rule.corex'
    );
    expect(findToken(tokens, '--', 0).leafScope).toBe('punctuation.separator.comment.corex');
    expect(findToken(tokens, ' Phase 11.2 reserve').leafScope).toBe(
      'comment.line.double-slash.rationale.corex'
    );

    expect(findToken(tokens, 'file-allow').leafScope).toBe('keyword.other.directive.corex');
    expect(findToken(tokens, 'non-canonical-case').leafScope).toBe(
      'support.constant.lint-rule.corex'
    );
    expect(findToken(tokens, 'W0202').leafScope).toBe('constant.other.lint-code.corex');
    expect(findToken(tokens, ' generated bindings').leafScope).toBe(
      'comment.line.double-slash.rationale.corex'
    );

    expect(findToken(tokens, 'fmt', 0).leafScope).toBe('keyword.control.directive.corex');
    expect(findToken(tokens, 'file-off').leafScope).toBe('keyword.other.directive.corex');
    expect(findToken(tokens, ' hand-aligned lookup matrix').leafScope).toBe(
      'comment.line.double-slash.rationale.corex'
    );

    expect(findToken(tokens, 'expect').leafScope).toBe('keyword.other.directive.corex');
    expect(findToken(tokens, 'unused-binding').leafScope).toBe('support.constant.lint-rule.corex');
    expect(findToken(tokens, ' intentional ').leafScope).toBe(
      'comment.line.double-slash.rationale.corex'
    );
    expect(findToken(tokens, 'x', 1).leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(tokens, ' fixture').leafScope).toBe(
      'comment.line.double-slash.rationale.corex'
    );

    expect(findToken(tokens, 'allow').leafScope).toBe('keyword.other.directive.corex');
    expect(findToken(tokens, 'W0402').leafScope).toBe('constant.other.lint-code.corex');

    expect(findToken(tokens, 'off', 0).leafScope).toBe('keyword.other.directive.corex');
    expect(findToken(tokens, ' SIMD table').leafScope).toBe(
      'comment.line.double-slash.rationale.corex'
    );
    expect(findToken(tokens, 'on').leafScope).toBe('keyword.other.directive.corex');

    const recoveredTok = findToken(tokens, 'recovered', 0);
    expect(recoveredTok.leafScope).toBe('variable.other.readwrite.corex');
    expect(hasScopeMatching(recoveredTok, 'meta.directive.comment.corex')).toBe(false);
    expect(hasScopeMatching(recoveredTok, 'comment')).toBe(false);

    expect(findToken(tokens, ' corex checking prose comment (not a directive)').leafScope).toBe(
      'comment.line.double-slash.corex'
    );
    expect(findToken(tokens, '// corex check: banner comment (4 slashes)').leafScope).toBe(
      'comment.line.double-slash.corex'
    );
  });
});

// --------------- ReDoS Non-Backtracking Latency ---------------

describe('Non-backtracking ReDoS latency (< 50 ms on 4000-char adversarial lines)', () => {
  it('tokenizes 4000-character adversarial lines in < 50 ms without catastrophic backtracking', () => {
    const grammar = getCorexGrammar();
    const adversarialLines = [
      `let chain = ${'pkg_mod_long_segment_name.'.repeat(165)}unmatched_tail;`,
      `let bitwise = alpha | ${'beta_identifier_name + '.repeat(180)}omega | gamma;`,
      `let generics = invoke_fn[${'LongTypeIdentifierName, '.repeat(170)}unclosed`,
      `if (walrus_candidate: ${'LongTypeSegment '.repeat(255)}unclosed`,
      `let interp = f"prefix {${'long_variable_identifier + '.repeat(150)}tail=:#06x}";`,
      `let plain_unclosed = "prefix {${'a'.repeat(4005)}";`,
      `let s = f${'#'.repeat(4000)}not_quote`,
      `let q_double = f"{${'"'.repeat(4000)}`,
      `let q_single = f"{${"'".repeat(4000)}`,
      `/| ${'documentation_token_segment '.repeat(150)}`,
      `/# **unclosed_bold ${'*word '.repeat(700)}`,
      `/| \`unclosed_code ${'segment_'.repeat(520)}`,
      `/* ${'*'.repeat(4005)}`,
      `x.foo[A${'a'.repeat(4005)}`,
      `let cls = |A${'a'.repeat(4005)}_| x;`,
      `let qual = A${'a'.repeat(2005)}.B${'b'.repeat(2005)}_;`,
      `foo[A${'a'.repeat(4005)}`,
      `let pascal = A${'a'.repeat(4005)};`,
      `@expect(${'a-b-'.repeat(1005)}`,
      `@expect(${'a-b-'.repeat(1005)}c`,
      `// corex check: expect(${'a-b-'.repeat(1005)}`,
      `// corex check: expect(${'a-b-'.repeat(1005)}c`,
    ];

    for (const longLine of adversarialLines) {
      expect(longLine.length).toBeGreaterThanOrEqual(4000);
      grammar.tokenizeLine(longLine.slice(0, 64), INITIAL);
      let bestElapsed = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const startTime = performance.now();
        expect(grammar.tokenizeLine(longLine, INITIAL).stoppedEarly).toBe(false);
        bestElapsed = Math.min(bestElapsed, performance.now() - startTime);
      }
      expect(bestElapsed).toBeLessThan(50);
    }

    for (const dr25Unclosed of adversarialLines.slice(-4)) {
      assertStrictCorexScopeInvariants(
        `dr25-adversarial-${dr25Unclosed.slice(0, 16)}`,
        tokenizeNonWhitespace(grammar, dr25Unclosed)
      );
    }
  });

  it('evaluates all language-configuration.json regex rules in < 50 ms on 4000-character lines', async () => {
    const rawConfig = JSON.parse(
      await readFile(LANGUAGE_CONFIG_PATH, 'utf8')
    ) as LanguageConfigurationSchema;

    const patternSources: string[] = [];
    if (rawConfig.wordPattern) {
      patternSources.push(rawConfig.wordPattern);
    }
    if (rawConfig.indentationRules?.increaseIndentPattern) {
      patternSources.push(rawConfig.indentationRules.increaseIndentPattern);
    }
    if (rawConfig.indentationRules?.decreaseIndentPattern) {
      patternSources.push(rawConfig.indentationRules.decreaseIndentPattern);
    }
    if (rawConfig.folding?.markers?.start) {
      patternSources.push(rawConfig.folding.markers.start);
    }
    if (rawConfig.folding?.markers?.end) {
      patternSources.push(rawConfig.folding.markers.end);
    }
    for (const enterRule of rawConfig.onEnterRules ?? []) {
      patternSources.push(enterRule.beforeText);
      if (enterRule.afterText) {
        patternSources.push(enterRule.afterText);
      }
    }

    expect(patternSources.length).toBeGreaterThanOrEqual(12);

    const compiledRegexes: RegExp[] = [];
    for (const source of patternSources) {
      compiledRegexes.push(new RegExp(source));
    }

    const adversarialInputs = [
      `${' '.repeat(2000)}{${'a / b '.repeat(350)}`,
      `/* ${'*'.repeat(4000)}`,
      `/# ${'x'.repeat(4000)}`,
      `/| ${'x'.repeat(4000)}`,
      `${'fn_call('.repeat(500)}`,
    ];

    for (const regex of compiledRegexes) {
      for (const candidate of adversarialInputs) {
        expect(candidate.length).toBeGreaterThanOrEqual(4000);
        const startTime = performance.now();
        regex.test(candidate);
        expect(performance.now() - startTime).toBeLessThan(50);
      }
    }
  });

  it('wires semanticTokenScopes, self receiver scopes, and code surroundingPairs cleanly', async () => {
    const [rawCodeCfg, rawPkg] = await Promise.all([
      readFile(LANGUAGE_CONFIG_PATH, 'utf8'),
      readFile(PACKAGE_JSON_PATH, 'utf8'),
    ]);
    const codeCfg = JSON.parse(rawCodeCfg) as {
      readonly autoClosingPairs: readonly { readonly open: string; readonly notIn?: string[] }[];
      readonly surroundingPairs: readonly [string, string][];
    };
    const pkgJson = JSON.parse(rawPkg) as {
      readonly contributes: {
        readonly grammars: readonly {
          readonly embeddedLanguages?: Readonly<Record<string, string>>;
          readonly scopeName: string;
        }[];
        readonly languages: readonly {
          readonly aliases?: readonly string[];
          readonly id: string;
        }[];
        readonly semanticTokenScopes: readonly {
          readonly scopes: Readonly<Record<string, readonly string[]>>;
        }[];
      };
    };

    expect(codeCfg.surroundingPairs).toContainEqual(['`', '`']);
    expect(codeCfg.surroundingPairs).not.toContainEqual(['*', '*']);
    expect(codeCfg.surroundingPairs).not.toContainEqual(['_', '_']);
    expect(codeCfg.surroundingPairs).not.toContainEqual(['~', '~']);
    expect(codeCfg.autoClosingPairs).toContainEqual({ close: '`', notIn: ['string'], open: '`' });

    expect(pkgJson.contributes.languages.map((item) => item.id)).toEqual(['corex']);

    const corexGrammarEntry = pkgJson.contributes.grammars.find(
      (item) => item.scopeName === 'source.corex'
    );
    expect(corexGrammarEntry?.embeddedLanguages).toEqual({
      'markup.raw.block.markdown.corex': 'corex',
    });

    const semScopes = pkgJson.contributes.semanticTokenScopes[0]?.scopes;
    expect(semScopes?.namespace).toEqual(['support.module.corex', 'entity.name.namespace.corex']);
    expect(semScopes?.['parameter.defaultLibrary']).toEqual([
      'variable.language.self.corex',
      'variable.language',
    ]);
    expect(semScopes?.['enumMember.attribute']).toEqual([
      'support.constant.lint-rule.corex',
      'constant.other.lint-code.corex',
    ]);
    expect(semScopes?.['enumMember.documentation']).toEqual([
      'entity.name.type.enum-member.documentation.corex',
      'variable.other.enummember.corex',
    ]);
    expect(semScopes?.['function.defaultLibrary']).toEqual([
      'support.function.builtin.intrinsic.corex',
      'support.function.corex',
      'support.function',
    ]);
    expect(semScopes?.['parameter.documentation']).toEqual([
      'variable.parameter.documentation.corex',
      'variable.parameter.corex',
    ]);
    expect(semScopes?.['typeParameter.documentation']).toEqual([
      'entity.name.type.parameter.documentation.corex',
      'entity.name.type.corex',
    ]);

    const selfTokens = tokenizeNonWhitespace(
      getCorexGrammar(),
      'impl File {\n    pub fn take(own self): i32 { return self.fd; }\n    fn by_ref(&mut self, self_like: i32) {}\n}\n'
    );
    assertStrictCorexScopeInvariants('self-language-scopes', selfTokens);
    expect(findToken(selfTokens, 'self', 0).leafScope).toBe('variable.language.self.corex');
    expect(findToken(selfTokens, 'self', 1).leafScope).toBe('variable.language.self.corex');
    expect(findToken(selfTokens, 'self', 2).leafScope).toBe('variable.language.self.corex');
    expect(findToken(selfTokens, 'self_like').leafScope).toBe('variable.parameter.corex');

    const useModTokens = tokenizeNonWhitespace(
      getCorexGrammar(),
      [
        'use cx/str.String;',
        'use cx/async as async_rt & .{TaskGroup, TaskHandle};',
        'use cx/crypto;',
        'use cx/http;',
        'use cx/net;',
        'use cx/sync;',
        '@std_cap_boundary(emits=[entropy, blocking_sync, net, fs], clears=[ffi, unsafe_op, may_panic])',
        '@no_block @not_send @not_sync @secret @linear',
        'pub async fn probe_std03(a_lock: &async.Mutex, s_lock: &sync.Mutex, vec_in: Simd[u32, 4]): Simd[u32, 4] {',
        '    let seed = @ctx_next_rng_seed();',
        '    _ = seed;',
        '    let rotated = @simd_rotl(@simd_rotr(@simd_shuffle(vec_in, [1, 2, 3, 0]), 7_u32), 3_u32);',
        String.raw`    let wire = b"HTTP/1.1 200 OK\r\n\r\n";`,
        '    _ = (a_lock, s_lock, wire);',
        '    yield_now().await;',
        '    return rotated;',
        '}',
      ].join('\n')
    );
    assertStrictCorexScopeInvariants('iss007-and-std03-modules-intrinsics', useModTokens);
    expect(findToken(useModTokens, 'str').leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(useModTokens, 'async', 0).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(useModTokens, 'async_rt').leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(useModTokens, 'TaskGroup').leafScope).toBe('support.type.prelude.corex');
    expect(findToken(useModTokens, 'TaskHandle').leafScope).toBe('support.type.prelude.corex');
    expect(findToken(useModTokens, 'std_cap_boundary').leafScope).toBe(
      'storage.type.annotation.corex'
    );
    expect(findToken(useModTokens, 'emits').leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(useModTokens, 'clears').leafScope).toBe('variable.parameter.attribute.corex');
    expect(findToken(useModTokens, 'no_block').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(useModTokens, 'not_send').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(useModTokens, 'not_sync').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(useModTokens, 'secret').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(useModTokens, 'linear').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(useModTokens, 'async', 1).leafScope).toBe('keyword.control.async.corex');
    expect(findToken(useModTokens, 'async', 2).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(useModTokens, 'sync', 1).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(useModTokens, 'ctx_next_rng_seed').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(useModTokens, 'simd_rotl').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(useModTokens, 'simd_rotr').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(useModTokens, 'simd_shuffle').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(useModTokens, String.raw`\r`, 0).leafScope).toBe(
      'constant.character.escape.corex'
    );
    expect(findToken(useModTokens, 'await').leafScope).toBe('keyword.control.async.await.corex');
  });

  it('scopes Phase 11.3 STD-04 CLI/Serde/Test/Bench attributes, @derive traits, intrinsics, types, test/bench blocks, and TOML v1.1.0 frontmatter', () => {
    const std04Snippet = [
      '#!/usr/bin/env corex',
      '---',
      '[package]',
      String.raw`ansi_prefix = "\e[1m\x1B[0m"`,
      'released_at = 2026-11-20 11:52Z',
      'window_start = 07:32',
      '---',
      'use cx/bench;',
      'use cx/cli;',
      'use cx/serde;',
      'use cx/test;',
      'use cx/meta.{FieldInfo, MetaId, TypeInfo, VariantInfo};',
      '@cli_command(name="corex-demo", version="0.0.1", about="STD-04 fixture")',
      '@serde(rename_all=.KebabCase, deny_unknown_fields=true)',
      '@derive(Copy, Equatable, Clone, Debug, Default, Serialize, Deserialize, Arbitrary)',
      'pub struct DemoArgs {',
      '    @arg(short=\'o\', long="output", env="COREX_OUT")',
      '    @serde(rename="out-path", skip_if_none=true)',
      '    pub output_path: str? = .None,',
      '    @flag(short=\'v\', long="verbose", negatable=true)',
      '    pub is_verbose: bool = false,',
      '}',
      '@cli_command(name="sub")',
      'pub enum DemoSub {',
      '    @cli_subcommand(name="check", alias="c")',
      '    Check(DemoArgs),',
      '}',
      '@no_fuzz_instrument',
      'pub fn inspect_meta(meta_id: MetaId, info: TypeInfo, field: FieldInfo, variant: VariantInfo): *mut opaque {',
      '    let resolved = @type_info_id(meta_id);',
      '    let rng_seed = @ctx_next_rng_seed();',
      '    let kept = @black_box[u64](rng_seed);',
      '    _ = (info, field, variant, resolved, kept);',
      '    return @tls_alloc_state();',
      '}',
      'pub fn invoke_std04(arena: &mut Arena, raw_args: &[str], samples: &mut [f64]) {',
      '    _ = cx.cli.parse_from_slice[DemoArgs](raw_args);',
      '    _ = cx.serde.json.from_str[DemoArgs](arena, "{}");',
      String.raw`    let cst = cx.serde.toml.parse_cst(arena, "[pkg]\n");`,
      '    if cst is .Ok(parsed_cst) {',
      '        _ = cx.serde.toml.TomlEditor.new(arena, &parsed_cst);',
      '    }',
      '    _ = cx.bench.compute_mad_stats(samples);',
      '}',
      '@test(should_panic=false, timeout_ms=2_000)',
      'test "unit cli parser" {',
      '    let cli_command = 1_u32;',
      '    let black_box_local = cli_command;',
      '    _ = black_box_local;',
      '}',
      'test "fuzz property" (inp: DemoArgs) {',
      '    _ = @black_box(inp);',
      '}',
      'async test "deterministic sim probe" {',
      '    _ = cx.test.sim.run_with_seed(cx.test.sim.SimConfig { seed: 7_u64 }, || {});',
      '}',
      '@bench(warmup_ms=50, sample_count=20)',
      'bench "mad stats microbench" (bencher: &mut Bencher) {',
      '    bencher.iter(|| @black_box(42_u64));',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), std04Snippet);
    assertStrictCorexScopeInvariants('std04-surface-parity', tokens);

    // TOML v1.1.0 `\e`, `\xHH`, and optional-seconds DateTime / LocalTime in frontmatter:
    expect(findToken(tokens, String.raw`\e`).leafScope).toBe(
      'constant.character.escape.toml.corex'
    );
    expect(findToken(tokens, String.raw`\x1B`).leafScope).toBe(
      'constant.character.escape.toml.corex'
    );
    expect(findToken(tokens, '2026-11-20 11:52Z').leafScope).toBe(
      'constant.other.datetime.toml.corex'
    );
    expect(findToken(tokens, '07:32').leafScope).toBe('constant.other.datetime.toml.corex');

    // `use cx/{bench,cli,serde,test};` module segments:
    expect(findToken(tokens, 'bench', 0).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'test', 0).leafScope).toBe('entity.name.namespace.corex');

    // Attributes (`@cli_command`, `@cli_subcommand`, `@arg`, `@flag`, `@serde`, `@test`, `@bench`, `@no_fuzz_instrument`):
    const attrOccurrences: readonly (readonly [string, number])[] = [
      ['cli_command', 0],
      ['cli_subcommand', 0],
      ['arg', 0],
      ['flag', 0],
      ['serde', 1],
      ['serde', 2],
      ['derive', 0],
      ['no_fuzz_instrument', 0],
      ['test', 1],
      ['bench', 2],
    ];
    for (const [attrName, occ] of attrOccurrences) {
      expect(findToken(tokens, attrName, occ).leafScope).toBe('storage.type.annotation.corex');
    }

    // `@derive(Serialize, Deserialize, Arbitrary)` trait scopes:
    for (const deriveTrait of [
      'Clone',
      'Debug',
      'Default',
      'Serialize',
      'Deserialize',
      'Arbitrary',
    ]) {
      expect(findToken(tokens, deriveTrait).leafScope).toBe('entity.name.type.interface.corex');
    }

    // Reflection & benchmark types (`MetaId`, `TypeInfo`, `FieldInfo`, `VariantInfo`, `Bencher`):
    for (const metaType of ['FieldInfo', 'MetaId', 'TypeInfo', 'VariantInfo']) {
      expect(findToken(tokens, metaType, 0).leafScope).toBe('entity.name.type.corex');
      expect(findToken(tokens, metaType, 1).leafScope).toBe('entity.name.type.corex');
    }
    expect(findToken(tokens, 'Bencher').leafScope).toBe('support.type.prelude.corex');

    // Intrinsics (`@type_info_id`, `@ctx_next_rng_seed`, `@black_box`, `@tls_alloc_state`):
    expect(findToken(tokens, 'type_info_id').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(tokens, 'ctx_next_rng_seed').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(tokens, 'black_box', 0).leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(tokens, 'black_box', 1).leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(tokens, 'black_box', 2).leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(tokens, 'tls_alloc_state').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );

    // Root qualified `cx.{cli,serde,test,bench}` paths:
    expect(findToken(tokens, 'cli', 1).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'parse_from_slice').leafScope).toBe(
      'entity.name.function.member.corex'
    );
    expect(findToken(tokens, 'serde', 3).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'json').leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'from_str').leafScope).toBe('entity.name.function.member.corex');
    expect(findToken(tokens, 'toml', 0).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'toml', 1).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'TomlEditor').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'bench', 1).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'compute_mad_stats').leafScope).toBe(
      'entity.name.function.member.corex'
    );

    // `test "…"`, `test "…" (inp: DemoArgs)`, `async test "…"`, and `bench "…" (bencher: &mut Bencher)`:
    expect(findToken(tokens, 'test', 2).leafScope).toBe('keyword.declaration.test.corex');
    expect(findToken(tokens, 'test', 3).leafScope).toBe('keyword.declaration.test.corex');
    expect(findToken(tokens, 'inp', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, 'async').leafScope).toBe('keyword.control.async.corex');
    expect(findToken(tokens, 'test', 4).leafScope).toBe('keyword.declaration.test.corex');
    expect(findToken(tokens, 'test', 5).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'sim', 0).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'run_with_seed').leafScope).toBe('entity.name.function.member.corex');
    expect(findToken(tokens, 'bench', 3).leafScope).toBe('keyword.declaration.test.corex');
    expect(findToken(tokens, 'bencher', 0).leafScope).toBe('variable.parameter.corex');

    // Negative check: local bindings named `cli_command` / `black_box_local` stay variables:
    expect(findToken(tokens, 'cli_command', 2).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'black_box_local', 0).leafScope).toBe(
      'variable.other.readwrite.corex'
    );
  });
});

// ---- Phase 11.4a Surface Parity & 50,000-Char O(n) Stress ----

describe('Phase 11.4a surface grammar (DR-26, DR-29, DR-30, DR-31 @soa, DR-32) and 50K-char O(n) stress', () => {
  it('flags retired mod, ->, |>, #soa, pattern @, *, {self}, super., and /| -> as invalid.*', () => {
    const grammar = getCorexGrammar();

    const retiredCases: readonly (readonly [string, string, string])[] = [
      ['pub mod legacy_mod;', 'mod', 'invalid.illegal.retired-mod.corex'],
      ['fn old_ret() -> u32 { return 0; }', '->', 'invalid.illegal.retired-arrow.corex'],
      ['let piped = val |> transform;', '|>', 'invalid.illegal.retired-operator.corex'],
      ['#soa struct LegacySoa { pub x: f32 }', '#soa', 'invalid.illegal.retired-directive.corex'],
      [
        'match opt { bound @ .Some(x) => x, .None => 0 }',
        '@',
        'invalid.illegal.retired-at-pattern.corex',
      ],
      ['use cx/fs.*;', '.*', 'invalid.illegal.glob-import.corex'],
      ['use cx/fs.{*};', '{*}', 'invalid.illegal.glob-import.corex'],
      ['use cx/fs.{self, File};', 'self', 'invalid.illegal.retired-self-import.corex'],
      ['use super.helper;', 'super', 'invalid.illegal.retired-super-import.corex'],
      ['let val = super.helper;', 'super', 'invalid.illegal.retired-super-import.corex'],
      [
        '/| -> legacy return docstring\npub fn f(): u32 => 1;',
        '->',
        'invalid.illegal.documentation.retired-arrow.corex',
      ],
      [
        '/| => legacy fat-arrow return docstring\npub fn f(): u32 => 1;',
        '=>',
        'invalid.illegal.documentation.retired-arrow.corex',
      ],
    ];

    for (const [snippet, lexeme, expectedScope] of retiredCases) {
      const tokens = tokenizeNonWhitespace(grammar, snippet);
      expect(findToken(tokens, lexeme).leafScope).toBe(expectedScope);
    }

    // Verify `->` inside non-cx docstring diagram fences (` ```text `) does NOT trigger `invalid.*`:
    const diagramDocTokens = tokenizeNonWhitespace(
      grammar,
      ['/|\t```text', '/|\t-> state transition diagram', '/|\t```', 'pub fn diagram_ok() {}'].join(
        '\n'
      )
    );
    assertStrictCorexScopeInvariants('non-cx-doc-fence-arrow-immunity', diagramDocTokens);
  });

  it('scopes Phase 11.4a dual-axis use, : ReturnType, => fn, @soa, ^label, := sub-patterns, where, captures, and +%=..*|= cleanly', async () => {
    const rawConfig = JSON.parse(
      await readFile(LANGUAGE_CONFIG_PATH, 'utf8')
    ) as LanguageConfigurationSchema;
    expect(rawConfig.wordPattern).toBe('[@^]?[A-Za-z_][A-Za-z0-9_]*');
    const wordRx = new RegExp(`^(?:${rawConfig.wordPattern ?? ''})$`);
    expect(wordRx.test('@soa')).toBe(true);
    expect(wordRx.test('^find')).toBe(true);
    expect(wordRx.test('normal_ident_1')).toBe(true);

    const phase114aSnippet = [
      '@cfg(target.os == .Linux);',
      'use cx/fs & .{BufReader as Reader, File, MAX_PATH};',
      'use ../ir.MirBody;',
      'use ./helper;',
      'use pkg/http.{Request, StatusCode.{NotFound, Ok as HttpOk}};',
      'use core/ops.Drop as _;',
      'use "github.com/corex-lang/json@1.2.0/wire" as wire & .Value;',
      '',
      '@soa pub struct Particle { pub x: f32, pub y: f32 }',
      '',
      '/| Connects with retry default and returns an active handle.',
      '/| = Active connection value.',
      'pub fn increment(val: u32 = 3): u32 => val + 1;',
      '',
      'pub fn filter_soa[T, F: fn(&T): bool | |&T|: bool](',
      '    buf: &mut @soa [Particle],',
      '    vec_soa: @soa Vec[Particle],',
      '    pred: F,',
      '): *mut u8 {',
      '    let is_pos = |x: u32|: bool => x > 0;',
      '    let zero_thunk = ||: u32 => 0_u32;',
      '    _ = (vec_soa, pred, is_pos, zero_thunk);',
      '    var wrap_acc = 1_u32;',
      '    wrap_acc +%= 2_u32;',
      '    wrap_acc -%= 1_u32;',
      '    wrap_acc *%= 3_u32;',
      '    wrap_acc +|= 4_u32;',
      '    wrap_acc -|= 1_u32;',
      '    wrap_acc *|= 2_u32;',
      '    let xor_mask = wrap_acc ^ 0xFF_u32;',
      '    let recovered = try_op(xor_mask) catch |&err| 0_u32;',
      '    let mut_rec = try_op(recovered) catch |var mut_err| { mut_err +%= 1_u32; mut_err };',
      '    errdefer | fatal_err | { _ = fatal_err; }',
      '    ^find for item in buf {',
      '        match Packet.Data(mut_rec) {',
      '            &packet_ref := .Data(n) where n > 0_u32 => break ^find,',
      '            &mut mut_ref := .Data(n) => { _ = (packet_ref, mut_ref, n); continue ^find; },',
      '            var owned_copy := .Empty => { _ = (item, owned_copy); },',
      '        }',
      '    }',
      '    if slice_view is [head_el, ..&mid_slice, tail_el] {',
      '        _ = (head_el, mid_slice, tail_el);',
      '    }',
      '    if mut_slice is [first_el, ..&mut rest_mut] {',
      '        _ = (first_el, rest_mut);',
      '    }',
      '    let null_ptr: *mut u8 = .null;',
      '    return null_ptr;',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), phase114aSnippet);
    assertStrictCorexScopeInvariants('phase114a-comprehensive-positive', tokens);

    // Dual-axis `/` + `.` `use` scopes:
    expect(findToken(tokens, 'use', 0).leafScope).toBe('keyword.control.import.corex');
    expect(findToken(tokens, 'cx').leafScope).toBe('entity.name.namespace.corex');
    expect(hasScopeMatching(findToken(tokens, 'cx'), 'support.module.corex')).toBe(true);
    expect(findToken(tokens, '/', 0).leafScope).toBe('punctuation.separator.path.module.corex');
    expect(findToken(tokens, 'as', 0).leafScope).toBe('keyword.control.import.as.corex');
    expect(findToken(tokens, 'File').leafScope).toBe('entity.name.type.corex');
    expect(hasScopeMatching(findToken(tokens, 'MAX_PATH'), 'constant.other.caps.corex')).toBe(true);
    expect(findToken(tokens, '../').leafScope).toBe('punctuation.accessor.relative.import.corex');
    expect(findToken(tokens, 'MirBody').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, './').leafScope).toBe('punctuation.accessor.relative.import.corex');
    expect(findToken(tokens, 'StatusCode').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'NotFound').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'HttpOk').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'wire', 0).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'Value').leafScope).toBe('entity.name.type.corex');

    // `/| =`, `: ReturnType`, default parameter `= 3`, and `=>` expression body:
    expect(findToken(tokens, '=', 0).leafScope).toBe('keyword.operator.documentation.return.corex');
    expect(findToken(tokens, 'increment').leafScope).toBe('entity.name.function.corex');
    expect(findToken(tokens, 'val', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, ':', 2).leafScope).toBe('punctuation.separator.type.corex');
    expect(findToken(tokens, ':', 3).leafScope).toBe('punctuation.separator.type.return.corex');
    expect(findToken(tokens, '=>', 0).leafScope).toBe('keyword.operator.arrow.fat.corex');

    // Callable union bound `[F: fn(&T): bool | |&T|: bool]` & return-typed closures:
    expect(findToken(tokens, ':', 5).leafScope).toBe('punctuation.separator.type.return.corex');
    expect(findToken(tokens, '|', 0).leafScope).toBe('keyword.operator.bitwise.corex');
    expect(findToken(tokens, '|', 1).leafScope).toBe('keyword.operator.parameters.begin.corex');
    expect(findToken(tokens, '|', 2).leafScope).toBe('keyword.operator.parameters.end.corex');
    expect(findToken(tokens, ':', 6).leafScope).toBe('punctuation.separator.type.return.corex');
    expect(findToken(tokens, ':', 10).leafScope).toBe('punctuation.separator.type.return.corex');
    expect(findToken(tokens, ':', 12).leafScope).toBe('punctuation.separator.type.return.corex');
    expect(findToken(tokens, '||').leafScope).toBe('keyword.operator.parameters.empty.corex');
    expect(findToken(tokens, ':', 13).leafScope).toBe('punctuation.separator.type.return.corex');

    // `@soa` across struct declaration, `&mut @soa [T]`, and `@soa Vec[T]`:
    for (let occ = 0; occ < 3; occ += 1) {
      expect(findToken(tokens, 'soa', occ).leafScope).toBe('storage.modifier.soa.corex');
    }

    // Wrapping & saturating compound assignments (`+%=`..`*|=`) + binary bitwise XOR (`^`):
    for (const wrapOp of ['+%=', '-%=', '*%=']) {
      expect(findToken(tokens, wrapOp, 0).leafScope).toBe(
        'keyword.operator.assignment.compound.wrapping.corex'
      );
    }
    for (const satOp of ['+|=', '-|=', '*|=']) {
      expect(findToken(tokens, satOp).leafScope).toBe(
        'keyword.operator.assignment.compound.saturating.corex'
      );
    }
    expect(findToken(tokens, '^', 0).leafScope).toBe('keyword.operator.bitwise.corex');

    // Error captures (`catch |&err|`, `catch |var mut_err|`, `errdefer | fatal_err |`):
    expect(findToken(tokens, 'err').leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, 'mut_err', 0).leafScope).toBe('variable.parameter.corex');
    expect(findToken(tokens, 'fatal_err', 0).leafScope).toBe('variable.parameter.corex');

    // Symmetric `^find` label declaration and `break ^find` / `continue ^find` targets:
    for (let occ = 0; occ < 3; occ += 1) {
      expect(findToken(tokens, '^', occ + 1).leafScope).toBe('punctuation.definition.label.corex');
      expect(findToken(tokens, 'find', occ).leafScope).toBe('entity.name.label.corex');
    }

    // Pattern sub-bindings (`&packet_ref :=`, `&mut mut_ref :=`, `var owned_copy :=`), `where`, `[h, ..&mid, t]`, `.null`:
    expect(findToken(tokens, 'packet_ref', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, ':=', 0).leafScope).toBe('keyword.operator.assignment.walrus.corex');
    expect(findToken(tokens, 'where').leafScope).toBe('keyword.control.guard.where.corex');
    expect(findToken(tokens, 'mut_ref', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'owned_copy', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, '..', 0).leafScope).toBe('keyword.operator.range.corex');
    expect(findToken(tokens, 'null').leafScope).toBe('constant.language.null.corex');

    // Regression: `: (CallableType)`, `(CallableType)?` / `!E`, `|&u32|: bool`, `|c_int|: i32`,
    // `|_|`, multi-target `impl`, `for in own`, and braceless `defer`:
    const callableAndImplSnippet = [
      'pub struct ReactorHooks {',
      '    pub submit_io: (extern "C" fn(*mut opaque, *c_void): i32)?,',
      '    pub parse_cb: (|&u32, &mut str, c_int|: bool)!IoError,',
      '}',
      'impl Hash for u16 | u32 | i32 {',
      '    pub fn hash[H: Hasher](&self, state: &mut H, /) { state.write(&@to_le_bytes(self.*)); }',
      '}',
      'impl Debug for |&u32|: bool | fn(u32): bool {',
      '    pub fn fmt(&self, out: &mut FmtWriter, /): unit!FmtError { _ = out; return .Ok(()); }',
      '}',
      'pub fn make_adder(base: u32, /): (own |u32|: u32) => own |x| x +% base;',
      'pub fn cleanup_own(items: own Vec[u32], /) {',
      '    var active = true;',
      '    defer active = false;',
      '    let ignore = |_| 0_u32;',
      '    _ = (active, ignore);',
      '    for elem in own items { _ = elem; }',
      '}',
    ].join('\n');
    const regTokens = tokenizeNonWhitespace(getCorexGrammar(), callableAndImplSnippet);
    assertStrictCorexScopeInvariants('phase114a-callable-impl-regression', regTokens);

    // Return-position `(own |u32|: u32)` must NOT be wrapped in `meta.function.parameters.corex`:
    const retOwnTok = findToken(regTokens, 'own', 0);
    expect(retOwnTok.leafScope).toBe('storage.modifier.ownership.corex');
    expect(hasScopeMatching(retOwnTok, 'meta.return-type.corex')).toBe(true);
    expect(hasScopeMatching(retOwnTok, 'meta.function.parameters.corex')).toBe(false);

    // `|&u32, &mut str, c_int|: bool` keeps primitive and FFI scalar types (not `variable.parameter.corex`):
    expect(findToken(regTokens, 'u32', 0).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(regTokens, 'str', 0).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(regTokens, 'c_int', 0).leafScope).toBe('support.type.builtin.ffi.corex');

    // `impl Debug for |&u32|: bool | fn(u32): bool` scopes closure pipes after `for` as parameter delimiters:
    let implForPipeScope = '';
    for (let i = 1; i < regTokens.length; i += 1) {
      if (regTokens[i]?.lexeme === '|' && regTokens[i - 1]?.lexeme === 'for') {
        implForPipeScope = regTokens[i]?.leafScope ?? '';
        break;
      }
    }
    expect(implForPipeScope).toBe('keyword.operator.parameters.begin.corex');

    // Wildcard `|_|`, braceless `defer`, and `for elem in own items`:
    expect(findToken(regTokens, '_', 1).leafScope).toBe('variable.language.self.corex');
    expect(findToken(regTokens, 'defer').leafScope).toBe('keyword.control.corex');
    expect(findToken(regTokens, 'own', 3).leafScope).toBe('storage.modifier.ownership.corex');
  });

  it('maintains O(n) linear-time non-backtracking execution across 50,000-character adversarial lines', () => {
    const grammar = getCorexGrammar();
    const adversarial50kLines = [
      `use ${'pkg_sub/'.repeat(6500)}leaf_mod;`,
      `use cx/fs as fs.{${'ItemName, '.repeat(5200)}unclosed`,
      `pub fn stress_fn(${'arg: u32 = 1, '.repeat(3700)}tail: u32): u32 => 0;`,
      `let cls = |x: ${'LongTypeSegment'.repeat(3400)}`,
      `let xor_chain = ${'alpha ^ '.repeat(6500)}omega;`,
      `if (&sub_pat: ${'LongTypeSegment '.repeat(3200)}unclosed`,
      `match v { .Data(x) where ${'x > 0 and '.repeat(5200)}true => x }`,
      `@expect(${'a-b-'.repeat(12_600)}c`,
      `/| = ${'return_doc_segment '.repeat(2700)}`,
      `let f_unclosed = f"{${'"'.repeat(50_050)}`,
    ];

    for (const line50k of adversarial50kLines) {
      expect(line50k.length).toBeGreaterThanOrEqual(50_000);
      const startTime = performance.now();
      const result = grammar.tokenizeLine(line50k, INITIAL);
      const elapsed = performance.now() - startTime;
      expect(result.stoppedEarly).toBe(false);
      expect(elapsed).toBeLessThan(250);
    }
  });
});

// -------- Phase 11.4b Surface Grammar & 50K-Char ReDoS --------

describe('Phase 11.4b surface grammar (DR-31, ADR-26C–26F, SW-035) and < 250 ms 50K-char ReDoS benchmark', () => {
  it('flags retired distinct, any, inout, and static declarations/modifiers as invalid.illegal.*', () => {
    const grammar = getCorexGrammar();
    const retired114bCases: readonly (readonly [string, string, string])[] = [
      ['pub type WatchId = distinct u32;', 'distinct', 'invalid.illegal.retired-distinct.corex'],
      ['fn accept_any(val: any Number) {}', 'any', 'invalid.illegal.retired-any.corex'],
      ['fn accept_any_ref(val: &any Display) {}', 'any', 'invalid.illegal.retired-any.corex'],
      [
        'fn accept_any_paren(val: OwnPtr[any (Read & Write)]) {}',
        'any',
        'invalid.illegal.retired-any.corex',
      ],
      ['fn mutate_param(inout slot: u32) {}', 'inout', 'invalid.illegal.retired-inout.corex'],
      [
        'impl Vec4 { pub subscript(i: usize): f32 { inout { yield &mut self.lanes[i]; } } }',
        'inout',
        'invalid.illegal.retired-inout.corex',
      ],
      ['extern "C" { static mut errno: i32; }', 'static', 'invalid.illegal.retired-static.corex'],
      ['extern "C" { pub static sys_ver: u32; }', 'static', 'invalid.illegal.retired-static.corex'],
      ['static GLOBAL_COUNTER: u32 = 0;', 'static', 'invalid.illegal.retired-static.corex'],
    ];

    for (const [snippet, lexeme, expectedScope] of retired114bCases) {
      const retiredTokens = tokenizeNonWhitespace(grammar, snippet);
      expect(findToken(retiredTokens, lexeme).leafScope).toBe(expectedScope);
    }
  });

  it('scopes ADR-31A modal casts (as, as%, as|, as?) cleanly without affecting use … as aliases or as_ identifiers', () => {
    const modalCastSnippet = [
      'use cx/io as io_mod & .Read as IoRead;',
      'pub fn convert_values(x: u32, f: f64): u16? {',
      '    let wide = x as u64;',
      '    let low_byte = x as% u8;',
      '    let clamped = f as| u8;',
      '    let checked = (x as? u16)?;',
      '    let as_slice = wide % (low_byte as u64 + clamped as u64);',
      '    _ = as_slice;',
      '    return .Some(checked);',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), modalCastSnippet);
    assertStrictCorexScopeInvariants('adr31a-modal-casts', tokens);

    // `use … as …` import aliases stay `keyword.control.import.as.corex`:
    expect(findToken(tokens, 'as', 0).leafScope).toBe('keyword.control.import.as.corex');
    expect(findToken(tokens, 'as', 1).leafScope).toBe('keyword.control.import.as.corex');

    // `x as u64`, `x as% u8`, `f as| u8`, `(x as? u16)?`:
    for (let occ = 2; occ <= 7; occ += 1) {
      expect(findToken(tokens, 'as', occ).leafScope).toBe('keyword.operator.cast.corex');
    }
    expect(findToken(tokens, '%', 0).leafScope).toBe('keyword.operator.cast.mode.corex');
    expect(findToken(tokens, '|', 0).leafScope).toBe('keyword.operator.cast.mode.corex');
    expect(findToken(tokens, '?', 1).leafScope).toBe('keyword.operator.cast.mode.corex');
    expect(findToken(tokens, '?', 2).leafScope).toBe('keyword.operator.try-optional.corex');

    // Identifier prefix `as_slice` and binary `%` stay ordinary variable / arithmetic tokens:
    expect(findToken(tokens, 'as_slice', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, '%', 1).leafScope).toBe('keyword.operator.arithmetic.corex');
  });

  it('scopes ADR-31B–31D constraint lattice, dyn, bit_field Int[W], tuple structs, subscript &/&mut, and extern let/var', () => {
    const dr31Snippet = [
      '@repr(transparent) pub struct WatchId(pub(pkg) u32);',
      'pub struct Pair[A, B](pub A, pub B);',
      'pub enum WsOp: u8[4] { Continuation = 0, Text = 1, Binary = 2 }',
      'pub bit_field WsHdr: u16 {',
      '    pub fin: bool,',
      '    _: 3 = 0,',
      '    pub opcode: WsOp,',
      '    pub len: u8[7],',
      '    pub delta: i16[6],',
      '}',
      'pub bit_field PageEntry: u64 { pub pfn: u64[40], _: 24 = 0 }',
      'extern "C" {',
      '    @trusted pub let sys_ver: u32;',
      '    pub var errno: i32;',
      '}',
      'pub struct RingBuf[T] { pub buf: [T; 8] }',
      'impl[T: Copy] RingBuf[T] {',
      '    pub subscript(i: usize): T {',
      '        & => self.buf[i],',
      '        &mut => &mut self.buf[i],',
      '    }',
      '}',
      'impl RingBuf[u32] {',
      '    pub subscript(i: usize, tag: bool): u32 {',
      '        & { _ = tag; yield self.buf[i]; }',
      '        &mut { _ = tag; yield &mut self.buf[i]; }',
      '    }',
      '}',
      'pub fn stream_items[K: Equatable & Hash, D: str | &[u8], I: Iterator[Item = K]](',
      '    id: WatchId,',
      '    writer: &dyn Write,',
      '    mut_writer: &mut dyn Write,',
      '    raw_writer: *dyn Write,',
      '    duplex: OwnPtr[dyn (Read & Write)],',
      '    compact_duplex: OwnPtr[dyn(Read & Write)],',
      '    nested_ptr: *Pair[Pair[u32, u32], u32],',
      '    key: K,',
      '    data: D,',
      '    iter: I,',
      '): u32 {',
      '    let bit_slot = table[~MASK_CONST] + self.cells[~MASK_CONST];',
      '    let generic_dyn = accept_view[&dyn Write](writer);',
      '    _ = (mut_writer, raw_writer, duplex, compact_duplex, key, data, iter, bit_slot, generic_dyn);',
      '    return id.0 + unsafe { nested_ptr.*.0.1 };',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), dr31Snippet);
    assertStrictCorexScopeInvariants('dr31-layout-bounds-subscript-extern', tokens);

    // Tuple structs (`WatchId`, `Pair`), `pub(pkg)`, and `id.0`:
    expect(findToken(tokens, 'transparent').leafScope).toBe('support.constant.attribute.corex');
    expect(findToken(tokens, 'WatchId', 0).leafScope).toBe('entity.name.type.struct.corex');
    expect(findToken(tokens, 'pkg').leafScope).toBe('storage.modifier.visibility.scope.corex');
    expect(findToken(tokens, 'Pair').leafScope).toBe('entity.name.type.struct.corex');
    expect(findToken(tokens, '0', 3).leafScope).toBe('constant.numeric.decimal.corex');

    // Sub-width backed `enum WsOp: u8[4]` and `bit_field` `u8[7]`, `i16[6]`, `u64[40]` vs plain `u16`, `u64`, `&[u8]`:
    expect(findToken(tokens, 'WsOp', 0).leafScope).toBe('entity.name.type.enum.corex');
    expect(findToken(tokens, 'u8', 0).leafScope).toBe('storage.type.primitive.bitfield-host.corex');
    expect(findToken(tokens, 'u16').leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(tokens, 'bool', 0).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(tokens, '_', 0).leafScope).toBe('variable.language.self.corex');
    expect(findToken(tokens, 'u8', 1).leafScope).toBe('storage.type.primitive.bitfield-host.corex');
    expect(findToken(tokens, 'i16').leafScope).toBe('storage.type.primitive.bitfield-host.corex');
    expect(findToken(tokens, 'u64', 0).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(tokens, 'u64', 1).leafScope).toBe(
      'storage.type.primitive.bitfield-host.corex'
    );
    expect(findToken(tokens, 'u8', 2).leafScope).toBe('storage.type.primitive.corex');

    // `extern "C" { @trusted pub let sys_ver: u32; pub var errno: i32; }`:
    expect(findToken(tokens, 'trusted').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(tokens, 'let').leafScope).toBe('keyword.declaration.variable.corex');
    expect(findToken(tokens, 'sys_ver').leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'var').leafScope).toBe('storage.modifier.mutability.corex');
    expect(findToken(tokens, 'errno').leafScope).toBe('variable.other.readwrite.corex');

    // MVS `subscript` `& =>`, `&mut =>`, `& {`, and `&mut {` arms:
    expect(findToken(tokens, '&', 0).leafScope).toBe('keyword.operator.borrow.subscript.corex');
    expect(findToken(tokens, '&', 1).leafScope).toBe('keyword.operator.borrow.subscript.corex');
    expect(findToken(tokens, 'mut', 0).leafScope).toBe('storage.modifier.mut.corex');
    expect(findToken(tokens, '&', 3).leafScope).toBe('keyword.operator.borrow.subscript.corex');
    expect(findToken(tokens, '&', 4).leafScope).toBe('keyword.operator.borrow.subscript.corex');
    expect(findToken(tokens, 'mut', 2).leafScope).toBe('storage.modifier.mut.corex');

    // Constraint lattice `[K: Equatable & Hash, D: str | &[u8], I: Iterator[Item = K]]` and `dyn`:
    expect(findToken(tokens, 'Equatable').leafScope).toBe('support.type.group.corex');
    expect(findToken(tokens, 'Hash').leafScope).toBe('entity.name.type.interface.corex');
    expect(findToken(tokens, 'Iterator').leafScope).toBe('entity.name.type.interface.corex');
    expect(findToken(tokens, 'Item').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'dyn', 0).leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(tokens, 'dyn', 1).leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(tokens, 'dyn', 2).leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(tokens, 'dyn', 3).leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(tokens, 'dyn', 4).leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(tokens, 'dyn', 5).leafScope).toBe('storage.modifier.dyn.corex');
    expect(findToken(tokens, 'table').leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'cells').leafScope).toBe('variable.other.property.corex');
    expect(findToken(tokens, 'accept_view').leafScope).toBe('entity.name.function.corex');
    expect(findToken(tokens, '0', 4).leafScope).toBe('constant.numeric.decimal.corex');
    expect(findToken(tokens, '1', 1).leafScope).toBe('constant.numeric.decimal.corex');
  });

  it('scopes ADR-26C/26F @Type, @variant_*, @simd_store_unaligned, @ptr_eq, @bit_cast, .null, SW-035 f"…" :=, and 4 new lint slugs', () => {
    const adr26AndSw035Snippet = [
      '// corex check: expect(redundant-attr-some, unreachable-errdefer, redundant-modal-cast, redundant-bit-field-subwidth) -- Phase 11.4b rules',
      '@expect(W0212, W0336, W0218, W0422, redundant-attr-some, unreachable-errdefer, redundant-modal-cast, redundant-bit-field-subwidth, reason="parity")',
      'pub fn reflect_and_format[E](',
      '    comptime v_meta: VariantInfo,',
      '    val_ref: &E,',
      '    own val_own: E,',
      '    simd_dst: *mut u32,',
      '    vec_lanes: [u32; 4],',
      '): *mut u8 {',
      '    type Pay = @Type(v_meta.payload_ty_id);',
      '    let init_pay = (@Type(v_meta.payload_ty_id)).default();',
      '    let tag_idx = @variant_tag(val_ref);',
      '    let field_opt = @variant_field[0, 0](val_ref);',
      '    let built_val = @variant_init[E, 0](own init_pay);',
      '    let extracted = @variant_extract[0](own val_own);',
      '    unsafe { @simd_store_unaligned(simd_dst, vec_lanes); }',
      '    let same_addr = @ptr_eq(val_ref, &built_val);',
      '    let raw_bits = @bit_cast[u32](1.0_f32);',
      '    @atomic_fence(.SeqCst);',
      '    let legacy_variant = Action.Consume;',
      '    let banner = f"{var msg: str := "hello:world":>16} {msg}";',
      '    let guarded = f#"tag={prefix: str := "a}b":<8} ({prefix})"#;',
      '    let matched_w = match (scrut: u32 := tag_idx) { val => val };',
      '    let chained_w = (step_a := matched_w) > 0_u32 and (var step_b: u32 := step_a + 1_u32) > 1_u32;',
      '    let built_rec = SpanPair { lo: (seed_lo: u32 := tag_idx), hi: seed_lo + 1_u32 };',
      '    let deref_field = unsafe { holder_ptr.*.null };',
      '    let null_a: *mut u8 = .null;',
      '    let null_b = (*mut u8).null;',
      '    _ = (tag_idx, field_opt, extracted, same_addr, raw_bits, legacy_variant, banner, guarded, chained_w, built_rec, deref_field, null_b);',
      '    return null_a;',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), adr26AndSw035Snippet);
    assertStrictCorexScopeInvariants('adr26-sw035-intrinsics-lints', tokens);

    // 4 new `Phase 11.4b` lint slugs in both directive comments and `@expect(…)`:
    for (const newSlug of [
      'redundant-attr-some',
      'unreachable-errdefer',
      'redundant-modal-cast',
      'redundant-bit-field-subwidth',
    ]) {
      expect(findToken(tokens, newSlug, 0).leafScope).toBe('support.constant.lint-rule.corex');
      expect(findToken(tokens, newSlug, 1).leafScope).toBe('support.constant.lint-rule.corex');
    }

    // `@Type(v_meta.payload_ty_id)` in type alias and parenthesized receiver positions:
    expect(findToken(tokens, 'Type', 0).leafScope).toBe('support.type.builtin.corex');
    expect(hasScopeMatching(findToken(tokens, 'Type', 0), 'storage.type.annotation.corex')).toBe(
      false
    );
    expect(findToken(tokens, 'Type', 1).leafScope).toBe('support.type.builtin.corex');
    expect(hasScopeMatching(findToken(tokens, 'Type', 1), 'storage.type.annotation.corex')).toBe(
      false
    );
    expect(findToken(tokens, 'default').leafScope).toBe('entity.name.function.member.corex');

    // Built-in reflection, SIMD, pointer, and bit-cast intrinsics:
    for (const intrinsicName of [
      'variant_tag',
      'variant_field',
      'variant_init',
      'variant_extract',
      'simd_store_unaligned',
      'ptr_eq',
      'bit_cast',
      'atomic_fence',
    ]) {
      const intrinsicTok = findToken(tokens, intrinsicName);
      expect(intrinsicTok.leafScope).toBe('support.function.builtin.intrinsic.corex');
      expect(hasScopeMatching(intrinsicTok, 'storage.type.annotation.corex')).toBe(false);
    }

    // `.null` & `(*mut u8).null` vs `holder_ptr.*.null` field access, and `.Consume` NOT a built-in constant:
    expect(findToken(tokens, 'null', 0).leafScope).toBe('variable.other.property.corex');
    expect(findToken(tokens, 'null', 1).leafScope).toBe('constant.language.null.corex');
    expect(findToken(tokens, 'null', 2).leafScope).toBe('constant.language.null.corex');
    expect(findToken(tokens, 'scrut').leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'step_a', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'step_b', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'lo').leafScope).toBe('variable.other.property.corex');
    expect(findToken(tokens, 'seed_lo', 0).leafScope).toBe('variable.other.readwrite.corex');
    const consumeTok = findToken(tokens, 'Consume');
    expect(hasScopeMatching(consumeTok, 'constant.language')).toBe(false);
    expect(hasScopeMatching(consumeTok, 'support.constant')).toBe(false);

    // `SW-035` bare `f"{var msg: str := "hello:world":>16} {msg}"` and guarded `f#"…"#`:
    expect(findToken(tokens, 'var').leafScope).toBe('storage.modifier.mutability.corex');
    expect(findToken(tokens, 'msg', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'msg', 1).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'str', 0).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(tokens, ':=', 0).leafScope).toBe('keyword.operator.assignment.walrus.corex');
    expect(findToken(tokens, 'hello:world').leafScope).toBe('string.quoted.double.corex');
    expect(findToken(tokens, ':>16').leafScope).toBe('storage.type.format.corex');
    expect(findToken(tokens, 'prefix', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'prefix', 1).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'str', 1).leafScope).toBe('storage.type.primitive.corex');
    expect(findToken(tokens, ':=', 1).leafScope).toBe('keyword.operator.assignment.walrus.corex');
    expect(findToken(tokens, 'a}b').leafScope).toBe('string.quoted.double.corex');
    expect(findToken(tokens, ':<8').leafScope).toBe('storage.type.format.corex');
  });

  it('benchmarks 50,000-character Phase 11.4b adversarial ReDoS inputs in < 250 ms per line', () => {
    const grammar = getCorexGrammar();
    const adversarial114bLines = [
      `let casts = (${'val as% u32 as u64 + '.repeat(2400)}0_u64) as| u32;`,
      `pub fn bounds[${'T: Equatable & Hash | Copy, '.repeat(1800)}U: Iterator[Item = u8]]() {}`,
      `pub bit_field Wide: u64 { ${'pub lane: u8[1], '.repeat(3000)}_: 1 = 0 }`,
      `let sw035 = f"{var msg: ${'Map[str, u32] '.repeat(3600)}unclosed`,
      `impl Grid { pub subscript(i: usize): u32 { ${'& => 0_u32, &mut => &mut self.cell, '.repeat(1450)} } }`,
      `@expect(${'redundant-bit-field-subwidth, '.repeat(1700)}reason="stress")`,
    ];

    for (const line50k of adversarial114bLines) {
      expect(line50k.length).toBeGreaterThanOrEqual(50_000);
      const startTime = performance.now();
      const result = grammar.tokenizeLine(line50k, INITIAL);
      const elapsed = performance.now() - startTime;
      expect(result.stoppedEarly).toBe(false);
      expect(elapsed).toBeLessThan(250);
    }
  });
});

// --- Phase 11.4c DR-27 Structured Docs & DR-33 Dual Imports ---

describe('Phase 11.4c DR-27 structured docstrings, intra-doc links, and DR-33 & . dual imports', () => {
  it('scopes #doc-structured-entries (: T:, : param:, =, ! Variant:, ! Outer.Inner:, ?, unsafe:) and ignores +2/+4-space continuations', () => {
    const docSnippet = [
      '/| Parses an aligned integer or returns `.None` when absent.',
      '/|',
      '/| - POSIX: CommonMark bullet list item (never misparsed as a param sigil).',
      '/|',
      '/| : T: Target signed integer type.',
      '/| : ALIGN: Guaranteed byte alignment (`2..=64`).',
      '/| : input_slice: UTF-8 byte slice without whitespace,',
      '/|   = +2-space hanging continuation must NOT highlight as a return sigil,',
      '/|   => +2-space hanging continuation must NOT trigger retired-arrow invalid.*,',
      '/|   -> +2-space hanging continuation must NOT trigger retired-arrow invalid.*,',
      '/|   : not_a_param: +2-space continuation colon stays ordinary prose,',
      '/|   ! NotAnError: +2-space continuation bang stays ordinary prose,',
      '/|   ? +2-space continuation question mark stays ordinary prose,',
      '/|   unsafe: +2-space continuation unsafe stays ordinary prose.',
      '/|: radix: Spaceless `/|: radix:` delimiter still binds parameter `radix`.',
      '/| = Parsed signed integer value in `T`.',
      '/| ! Empty: `input_slice` was empty.',
      '/| ! Io.UnexpectedEof: Underlying stream closed mid-token.',
      '/| ? Input stream was not configured.',
      '/| unsafe: `raw_ptr` must be non-null and aligned to `ALIGN` bytes.',
      'pub unsafe fn parse_aligned[T: Signed, const ALIGN: usize](',
      '    input_slice: str,',
      '    radix: u32,',
      '    raw_ptr: *u8,',
      '): T?!CliError {',
      '    _ = (input_slice, radix, raw_ptr);',
      '    return .Ok(.None);',
      '}',
    ].join('\n');

    const grammar = getCorexGrammar();
    const tokens = tokenizeNonWhitespace(grammar, docSnippet);
    assertStrictCorexScopeInvariants('dr27-structured-doc-entries-and-continuations', tokens);

    // Type & const generic `: T:` and `: ALIGN:`:
    expect(findToken(tokens, ':', 0).leafScope).toBe(
      'keyword.operator.documentation.param.begin.corex'
    );
    expect(findToken(tokens, 'T', 0).leafScope).toBe(
      'entity.name.type.parameter.documentation.corex'
    );
    expect(findToken(tokens, ':', 1).leafScope).toBe(
      'punctuation.separator.documentation.param.end.corex'
    );
    expect(findToken(tokens, 'ALIGN', 0).leafScope).toBe(
      'entity.name.type.parameter.documentation.corex'
    );

    // Value parameters `: input_slice:` and spaceless `/|: radix:`:
    expect(findToken(tokens, 'input_slice', 0).leafScope).toBe(
      'variable.parameter.documentation.corex'
    );
    expect(findToken(tokens, 'radix', 0).leafScope).toBe('variable.parameter.documentation.corex');

    // Return `=`, error variants `! Empty:` and `! Io.UnexpectedEof:`, optional `?`, and `unsafe:`:
    const retEqTok = tokens.find((tok) => tok.line === 15 && tok.lexeme === '=');
    expect(retEqTok?.leafScope).toBe('keyword.operator.documentation.return.corex');
    expect(findToken(tokens, '!', 0).leafScope).toBe('keyword.operator.documentation.error.corex');
    expect(findToken(tokens, 'Empty').leafScope).toBe(
      'entity.name.type.enum-member.documentation.corex'
    );
    expect(findToken(tokens, ':', 8).leafScope).toBe(
      'punctuation.separator.documentation.error.end.corex'
    );
    expect(findToken(tokens, '!', 1).leafScope).toBe('keyword.operator.documentation.error.corex');
    expect(findToken(tokens, 'Io.UnexpectedEof').leafScope).toBe(
      'entity.name.type.enum-member.documentation.corex'
    );
    expect(findToken(tokens, ':', 9).leafScope).toBe(
      'punctuation.separator.documentation.error.end.corex'
    );
    expect(findToken(tokens, '?', 0).leafScope).toBe(
      'keyword.operator.documentation.optional.corex'
    );
    expect(findToken(tokens, 'unsafe', 0).leafScope).toBe(
      'storage.modifier.unsafe.documentation.corex'
    );
    expect(findToken(tokens, ':', 10).leafScope).toBe(
      'punctuation.separator.documentation.unsafe.end.corex'
    );

    // Verify zero structured-entry scopes leaked onto `+2`-space continuation lines (`7..13`):
    for (const tok of tokens) {
      if (tok.line >= 7 && tok.line <= 13 && tok.lexeme !== '/|') {
        expect(tok.leafScope).toBe('comment.line.documentation.corex');
      }
    }

    // Verify retired `/| ->`, `/|->`, `/| =>`, and `/|=>` (at most 1 space after `/|`) trigger `invalid.illegal.*`:
    for (const [retiredDoc, sigilLexeme] of [
      ['/| -> old return\npub fn f(): u32 => 1;', '->'],
      ['/|-> old return\npub fn f(): u32 => 1;', '->'],
      ['/| => old fat-arrow return\npub fn f(): u32 => 1;', '=>'],
      ['/|=> old fat-arrow return\npub fn f(): u32 => 1;', '=>'],
    ] as const) {
      const retiredTokens = tokenizeNonWhitespace(grammar, retiredDoc);
      expect(findToken(retiredTokens, sigilLexeme).leafScope).toBe(
        'invalid.illegal.documentation.retired-arrow.corex'
      );
    }
  });

  it('distinguishes [SymbolPath] and [`SymbolPath`] intra-doc links from [Label](https://…), `Vec[u8]`, [0], and // comments', () => {
    const linksSnippet = [
      '/# Module linking [cx.col.Vec], [`Arena.with_capacity`], [./fs.File], and [../ir/mir.MirBody].',
      '/# Keeps [Guide](https://corex.dev/docs), `Vec[u8]`, array `[0]`, and [ref][id] distinct.',
      '/# [id]: https://corex.dev/id',
      '/| Item doc linking [ParseIntError.Overflow] and [`parse_int_radix`] vs [RFC](https://ietf.org).',
      '/| - [x] Completed GFM task-list item (never scoped as an intra-doc `[x]` symbol link).',
      '/| : input: Slice resolved via [`cx.str.is_valid_utf8`], [PathBuf.into_bytes], [`PathBuf.into_bytes`], [cx/path.Path], and [./fs.File.open].',
      '// [1] Ordinary // comment [NotADocLink] keeps normal comment scope.',
      'pub fn doc_links(input: str) { _ = input; }',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), linksSnippet);
    assertStrictCorexScopeInvariants('dr27-intra-doc-links', tokens);

    // Intra-doc links in `/#` and `/|` split identifiers, `.`, and `/` / `./` / `../`:
    for (const [symTarget, isBackticked] of [
      ['cx.col.Vec', false],
      ['Arena.with_capacity', true],
      ['./fs.File', false],
      ['../ir/mir.MirBody', false],
      ['ParseIntError.Overflow', false],
      ['parse_int_radix', true],
      ['cx.str.is_valid_utf8', true],
      ['PathBuf.into_bytes', false],
      ['PathBuf.into_bytes', true],
      ['cx/path.Path', false],
      ['./fs.File.open', false],
    ] as const) {
      assertIntraDocSymbolLink(tokens, symTarget, isBackticked);
    }
    expect(findToken(tokens, '[', 0).leafScope).toBe(
      'punctuation.definition.link.symbol.begin.corex'
    );
    expect(findToken(tokens, ']', 0).leafScope).toBe(
      'punctuation.definition.link.symbol.end.corex'
    );
    expect(findToken(tokens, '`', 0).leafScope).toBe('punctuation.definition.raw.markdown.corex');
    expect(findToken(tokens, '`', 1).leafScope).toBe('punctuation.definition.raw.markdown.corex');

    // Standard Markdown `[Guide](https://…)` and `[RFC](https://…)` links stay Markdown URL links:
    expect(findToken(tokens, 'Guide').leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(tokens, 'https://corex.dev/docs').leafScope).toBe(
      'markup.underline.link.markdown.corex'
    );
    expect(findToken(tokens, 'RFC').leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(tokens, 'https://ietf.org').leafScope).toBe(
      'markup.underline.link.markdown.corex'
    );

    // Inline code `` `Vec[u8]` `` stays `comment.raw.markdown.corex`, GFM `- [x]` and `// [NotADocLink]` are untouched:
    expect(findToken(tokens, 'Vec[u8]').leafScope).toBe('comment.raw.markdown.corex');
    for (const tok of tokens) {
      if (tok.line === 4 || tok.line === 6) {
        expect(hasScopeMatching(tok, 'meta.link.symbol.intra-doc.corex')).toBe(false);
      }
    }
  });

  it('scopes DR-33 & . dual imports, unbraced StatusCode.Ok, quiet relative prefixes, and retired as mod.{…} / self', () => {
    const dr33ValidSnippet = [
      'pub use ./col & .{Deque, Map, Set, Vec};',
      'pub use ./str & .String;',
      'use ../fs & .FsError;',
      'use cx/fs as vfs & .{BufReader as Reader, Mode.{Read, Write}};',
      'use cx/http.StatusCode.Ok;',
      'use cx/http.{Request, StatusCode.NotFound};',
      'use "github.com/corex-lang/json@1.2.0/wire" as wire & .{Client as HttpClient, Status.Ready};',
      'pub fn check_imports() {}',
    ].join('\n');

    const grammar = getCorexGrammar();
    const tokens = tokenizeNonWhitespace(grammar, dr33ValidSnippet);
    assertStrictCorexScopeInvariants('dr33-valid-dual-and-unbraced-imports', tokens);

    expect(findToken(tokens, './', 0).leafScope).toBe('punctuation.accessor.relative.import.corex');
    expect(findToken(tokens, './', 1).leafScope).toBe('punctuation.accessor.relative.import.corex');
    expect(findToken(tokens, '../').leafScope).toBe('punctuation.accessor.relative.import.corex');
    for (let occ = 0; occ < 5; occ += 1) {
      expect(findToken(tokens, '&', occ).leafScope).toBe(
        'punctuation.separator.conjunction.import.corex'
      );
    }
    expect(findToken(tokens, '{', 0).leafScope).toBe('punctuation.section.braces.begin.corex');
    expect(findToken(tokens, '}', 0).leafScope).toBe('punctuation.section.braces.end.corex');
    expect(findToken(tokens, ',', 0).leafScope).toBe('punctuation.separator.comma.corex');
    expect(findToken(tokens, 'String').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'FsError').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'vfs').leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'StatusCode', 0).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'Ok').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'StatusCode', 1).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'NotFound').leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(tokens, 'Status').leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'Ready').leafScope).toBe('variable.other.enummember.corex');

    // Retired `as fs.{…}`, `as vfs.Sym`, and `{self, …}` emit `invalid.illegal.*`:
    for (const retiredUse of [
      'use ./fs as fs.{FsError};',
      'use cx/fs as vfs.BufReader;',
      'pub use ./col as col.{Map, Vec};',
    ]) {
      const badTokens = tokenizeNonWhitespace(grammar, retiredUse);
      expect(findToken(badTokens, 'as').leafScope).toBe(
        'invalid.illegal.retired-as-dot-import.corex'
      );
    }
    const selfUseTokens = tokenizeNonWhitespace(grammar, 'use ./fs.{self, File};');
    expect(findToken(selfUseTokens, 'self').leafScope).toBe(
      'invalid.illegal.retired-self-import.corex'
    );

    // 50,000-character non-backtracking O(n) stress across DR-27 and DR-33 rules (< 250 ms):
    const dr27And33StressLines = [
      `/| ! ${'OuterError.'.repeat(4600)}unclosed_without_colon`,
      `/| [${'pkg_segment.'.repeat(4200)}unclosed_intra_doc_link`,
      `/| ${'[foo.bar.'.repeat(5600)}unclosed`,
      `/| ${'[label](https://a.b/'.repeat(2550)}unclosed`,
      `// ${'[label](https://a.b/'.repeat(2550)}unclosed`,
      `use ./fs & .{${'SymbolName, '.repeat(4200)}TailSymbol};`,
    ];
    for (const stressLine of dr27And33StressLines) {
      expect(stressLine.length).toBeGreaterThanOrEqual(50_000);
      const startTime = performance.now();
      const res = grammar.tokenizeLine(stressLine, INITIAL);
      expect(res.stoppedEarly).toBe(false);
      expect(performance.now() - startTime).toBeLessThan(250);
    }
  });

  it('closes /| and /# fenced blocks without zombie raw-fence leaks, ignores 4-space indented fences, and aligns [SymbolPath] & indentation rules', async () => {
    const grammar = getCorexGrammar();

    // F-01: Closing ``` / ~~~ fences must NEVER open a zombie raw fence swallowing post-fence structured entries:
    const postFenceDocSnippet = [
      '/| Executes a fenced example and documents full structured contracts.',
      '/|',
      '/| ```cx',
      '/| let sample_val = 42_u32;',
      '/| ```',
      '/|',
      '/| ```md',
      '/| Nested 4-space CommonMark indented fence stays inside outer md block:',
      '/|     ```cx',
      '/|     -> arrow inside 4-space indented fence inside md block',
      '/|     ```',
      '/| -> still inside outer md block until 0..3-space closing fence below',
      '/| ```',
      '/|',
      '/| ~~~text',
      '/| -> arrow inside tilde raw diagram block',
      '/|     ~~~',
      '/| ~~~',
      '/|',
      '/| See [Span]: exact byte range across [../../ir/mir.MirBody], [`u8`], and [u32.MAX].',
      '/|',
      '/| : T: Decoded output element type.',
      '/| : src_ptr: Source byte pointer.',
      '/| = Decoded value when non-empty.',
      '/| ! Io.UnexpectedEof: Stream closed before header boundary.',
      '/| ? Input slice was empty.',
      '/| unsafe: `src_ptr` must reference readable aligned storage.',
      'pub unsafe fn post_fence_probe[T: Copy](src_ptr: *u8, /): T?!FsError {',
      '    _ = src_ptr;',
      '    return .Ok(.None);',
      '}',
    ].join('\n');

    const fenceTokens = tokenizeNonWhitespace(grammar, postFenceDocSnippet);
    assertStrictCorexScopeInvariants('f01-post-fence-structured-entries', fenceTokens);

    expect(findToken(fenceTokens, 'sample_val').leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(fenceTokens, 'T', 0).leafScope).toBe(
      'entity.name.type.parameter.documentation.corex'
    );
    expect(findToken(fenceTokens, 'src_ptr', 0).leafScope).toBe(
      'variable.parameter.documentation.corex'
    );
    const fenceRetEq = fenceTokens.find((tok) => tok.line === 23 && tok.lexeme === '=');
    expect(fenceRetEq?.leafScope).toBe('keyword.operator.documentation.return.corex');
    expect(findToken(fenceTokens, '!').leafScope).toBe(
      'keyword.operator.documentation.error.corex'
    );
    expect(findToken(fenceTokens, 'Io.UnexpectedEof').leafScope).toBe(
      'entity.name.type.enum-member.documentation.corex'
    );
    expect(findToken(fenceTokens, '?').leafScope).toBe(
      'keyword.operator.documentation.optional.corex'
    );
    expect(findToken(fenceTokens, 'unsafe', 0).leafScope).toBe(
      'storage.modifier.unsafe.documentation.corex'
    );
    for (const [expectedLink, isBackticked] of [
      ['Span', false],
      ['../../ir/mir.MirBody', false],
      ['u8', true],
      ['u32.MAX', false],
    ] as const) {
      assertIntraDocSymbolLink(fenceTokens, expectedLink, isBackticked);
    }

    // F-03: Negative `[SymbolPath]` parity with `doc_ast.zig` (`[ref][id]`, `&[Item]`, `Vec[T]`, `![alt]`, `[u8]`, `[Foo.bar/baz]`):
    const negativeLinkSnippet = [
      '/# [id]: https://corex.dev/reference',
      '/| Rejects [ref][id], &[Item], Vec[T], ![alt], [u8], [usize], and [Foo.bar/baz].',
      '/| Accepts mid-line [Span]: byte range, [`u8`], [u32.MAX], and [../../ir/mir.MirBody].',
      'use ./io.SeekMode.{.Start, .End};',
      'use ./io.SeekMode.{Start, End};',
      'use ./fs & .FsError;',
      'pub fn link_parity_anchor() {}',
    ].join('\n');

    const parityTokens = tokenizeNonWhitespace(grammar, negativeLinkSnippet);
    assertStrictCorexScopeInvariants('f03-doc-ast-link-and-use-parity', parityTokens);

    for (const tok of parityTokens) {
      if (tok.line === 0 || tok.line === 1) {
        expect(
          hasScopeMatching(tok, 'meta.link.symbol.intra-doc.corex'),
          `Unexpected intra-doc link on line ${tok.line + 1}: ${JSON.stringify(tok.lexeme)}`
        ).toBe(false);
      }
    }
    for (const [positiveSym, isBackticked] of [
      ['Span', false],
      ['u8', true],
      ['u32.MAX', false],
      ['../../ir/mir.MirBody', false],
    ] as const) {
      assertIntraDocSymbolLink(parityTokens, positiveSym, isBackticked);
    }
    expect(findToken(parityTokens, 'Start', 0).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(parityTokens, 'End', 0).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(parityTokens, 'Start', 1).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(parityTokens, 'End', 1).leafScope).toBe('variable.other.enummember.corex');
    expect(findToken(parityTokens, '&').leafScope).toBe(
      'punctuation.separator.conjunction.import.corex'
    );
    expect(findToken(parityTokens, 'FsError').leafScope).toBe('entity.name.type.corex');

    // F-05: `language-configuration.json` excludes `/|` and `/#` docstrings from `increaseIndentPattern` and bracket `onEnterRules`:
    const langCfg = JSON.parse(
      await readFile(LANGUAGE_CONFIG_PATH, 'utf8')
    ) as LanguageConfigurationSchema;
    const incRx = new RegExp(langCfg.indentationRules?.increaseIndentPattern ?? '^$');
    expect(incRx.test('pub fn open_block() {')).toBe(true);
    expect(incRx.test('pub fn open_with_doc() { /| trailing doc')).toBe(true);
    expect(incRx.test('    .Some(val) =>')).toBe(true);
    expect(incRx.test('/| pub fn doc_example() {')).toBe(false);
    expect(incRx.test('/| =>')).toBe(false);
    expect(incRx.test('/# Module section (')).toBe(false);
    expect(incRx.test('    // commented_out() {')).toBe(false);

    const enterRules = langCfg.onEnterRules ?? [];
    const braceEnterRx = new RegExp(enterRules[2]?.beforeText ?? '^$');
    const bracketEnterRx = new RegExp(enterRules[3]?.beforeText ?? '^$');
    const parenEnterRx = new RegExp(enterRules[4]?.beforeText ?? '^$');
    expect(braceEnterRx.test('pub struct Node {')).toBe(true);
    expect(braceEnterRx.test('let val = 1; /| {')).toBe(false);
    expect(braceEnterRx.test('/# {')).toBe(false);
    expect(bracketEnterRx.test('let items = [')).toBe(true);
    expect(bracketEnterRx.test('/| [')).toBe(false);
    expect(parenEnterRx.test('call_fn(')).toBe(true);
    expect(parenEnterRx.test('/| (')).toBe(false);

    // Multiline `corex fmt`-wrapped `/,` and `*,` parameter-zone separators scope strictly as `keyword.operator.parameter-zone.corex`:
    const multilineZoneSnippet = [
      'pub fn relative_to_in(',
      '    self,',
      '    base: Path,',
      '    /,',
      '    *,',
      '    walk_up: bool = false,',
      '): Path? {',
      '    _ = base;',
      '    _ = walk_up;',
      '    return .None;',
      '}',
    ].join('\n');
    const zoneTokens = tokenizeNonWhitespace(grammar, multilineZoneSnippet);
    assertStrictCorexScopeInvariants('multiline-parameter-zone-separators', zoneTokens);
    expect(findToken(zoneTokens, '/').leafScope).toBe('keyword.operator.parameter-zone.corex');
    expect(findToken(zoneTokens, '*').leafScope).toBe('keyword.operator.parameter-zone.corex');
  });
});

// ----- Phase 11.4f STD-09 Path, Slash Seam & PURE Imports -----

describe('Phase 11.4f STD-09 – @constructor Path, / & /= path-join seam, and cx/{diff,encoding,path,uri} imports', () => {
  it('scopes @constructor pub fn Path declarations, bare/qualified/interpolated Path(...) / & /= joins, and grouped use cx/{diff,encoding,path,uri}', () => {
    const std09Snippet = [
      'use cx/{diff,encoding,path,uri};',
      '',
      '@constructor @no_alloc @no_panic @must_use',
      'pub fn Path(raw: str, /): Path => Path { bytes: raw.as_bytes() };',
      '',
      'pub fn build_std09_paths(): PathBuf {',
      '    let chained: PathBuf = Path("src") / "mir" / "sast.cx";',
      '    let mod_view: Path = path.Path("stdlib");',
      '    let root_view: Path = cx.path.Path("core");',
      '    let interp = f"{Path("pkg") / "mod.cx"}";',
      '    var acc: PathBuf = mod_view / root_view;',
      '    acc /= "lib.cx";',
      '    _ = chained;',
      '    _ = interp;',
      '    return acc;',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(getCorexGrammar(), std09Snippet);
    assertStrictCorexScopeInvariants('phase114f-std09-path-slash-seam', tokens);

    // [1] `use cx/{diff,encoding,path,uri};`:
    expect(findToken(tokens, 'use', 0).leafScope).toBe('keyword.control.import.corex');
    expect(findToken(tokens, 'cx', 0).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, '/', 0).leafScope).toBe('punctuation.separator.path.module.corex');
    for (const modName of ['diff', 'encoding', 'uri']) {
      expect(findToken(tokens, modName, 0).leafScope).toBe('entity.name.namespace.corex');
    }
    expect(findToken(tokens, 'path', 0).leafScope).toBe('entity.name.namespace.corex');

    // [2] `@constructor pub fn Path(raw: str, /): Path`:
    expect(findToken(tokens, 'constructor', 0).leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(tokens, 'Path', 0).leafScope).toBe('entity.name.function.corex');
    expect(findToken(tokens, '/', 1).leafScope).toBe('keyword.operator.parameter-zone.corex');
    expect(findToken(tokens, 'Path', 1).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, 'Path', 2).leafScope).toBe('entity.name.type.corex');

    // [3] `Path("src") / "mir" / "sast.cx"`, `path.Path("stdlib")`, `cx.path.Path("core")`, and `f"{Path("pkg") / "mod.cx"}"`:
    expect(findToken(tokens, 'Path', 3).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, '/', 2).leafScope).toBe('keyword.operator.arithmetic.corex');
    expect(findToken(tokens, '/', 3).leafScope).toBe('keyword.operator.arithmetic.corex');

    expect(findToken(tokens, 'path', 1).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'Path', 5).leafScope).toBe('entity.name.type.corex');

    expect(findToken(tokens, 'cx', 1).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'path', 2).leafScope).toBe('entity.name.namespace.corex');
    expect(findToken(tokens, 'Path', 7).leafScope).toBe('entity.name.type.corex');

    expect(findToken(tokens, 'Path', 8).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, '/', 4).leafScope).toBe('keyword.operator.arithmetic.corex');
    expect(findToken(tokens, '/', 5).leafScope).toBe('keyword.operator.arithmetic.corex');

    // [4] `acc /= "lib.cx"`:
    expect(findToken(tokens, '/=', 0).leafScope).toBe('keyword.operator.assignment.compound.corex');
  });
});

// ------- Phase 11.4g Scoped with/for, Inline mod & @cfg -------

describe('Phase 11.4g surface grammar (scoped with/for, SW-047 inline mod, SW-029 @cfg, SW-031/037/039) & 50K-char ReDoS', () => {
  it('scopes with [mut] [name [: T] :=] expr, for x in own? iter, [pub] mod Name { … }, top-level @compile_assert, inline @cfg, and @atomic_rmw_*', () => {
    const grammar = getCorexGrammar();

    const phase114gSnippet = [
      'use cx/fs.{Dir, File};',
      'use cx/io.{StdoutLock, stdout_locked};',
      'use cx/mem.Arena;',
      '',
      '@compile_assert(@size_of[usize]() >= 4_usize, "32-bit+ pointer target required");',
      '',
      'pub type PlatformWord = if @cfg(target.ptr_width == 64) => u64',
      '    else if @cfg(target.os == "wasi") => u32',
      '    else usize;',
      'pub const WORD_LANES: usize = if @cfg(target.ptr_width == 64) => 8_usize else 4_usize;',
      '',
      '@repr(transparent) @interior_mutable',
      'pub struct CellWrap[T] {',
      '    value: T,',
      '}',
      '',
      'pub struct CustomGuard(u32);',
      'impl Scoped for CustomGuard {',
      '    fn close_scoped(own self) { _ = self.0; }',
      '}',
      '',
      'pub mod Hex {',
      '    pub fn encode_nibble(nibble: u8, /): u8 => nibble;',
      '}',
      '',
      'mod detail {',
      '    pub mod BG {',
      '        pub const RED_CODE: u8 = 31_u8;',
      '    }',
      '}',
      '',
      'pub fn run_scoped_pipeline(root: &Dir, slot: *mut u32): u32!FsError {',
      '    with CustomGuard(1_u32) {',
      '        with',
      '            mut arena := Arena.new(),',
      '            context.allocator = arena.as_handle(),',
      '            in_file := (root.path() / "input.cx").open()?,',
      '            mut out_lock: StdoutLock := stdout_locked(),',
      '        {',
      '            _ = (&in_file, &mut out_lock);',
      '        }',
      '    }',
      '    for entry in own? root.rglob("*.cx")? {',
      '        _ = entry;',
      '    }',
      '    let prev_and = unsafe { @atomic_rmw_and(slot, 0xFF_u32, .AcqRel) };',
      '    let prev_nand = unsafe { @atomic_rmw_nand(slot, 0x0F_u32, .SeqCst) };',
      '    let prev_or = unsafe { @atomic_rmw_or(slot, 0x01_u32, .Release) };',
      '    let prev_xor = unsafe { @atomic_rmw_xor(slot, 0x10_u32, .Relaxed) };',
      '    let prev_min = unsafe { @atomic_rmw_min(slot, 4_u32, .Acquire) };',
      '    let prev_max = unsafe { @atomic_rmw_max(slot, 8_u32, .SeqCst) };',
      '    _ = (prev_nand, prev_or, prev_xor, prev_min, prev_max);',
      '    return .Ok(prev_and + (Hex.encode_nibble(detail.BG.RED_CODE) as u32));',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(grammar, phase114gSnippet);
    assertStrictCorexScopeInvariants('phase114g-with-for-mod-cfg-atomics', tokens);

    // [1] Top-level `@compile_assert(…);`:
    expect(findToken(tokens, 'compile_assert').leafScope).toBe(
      'support.function.builtin.intrinsic.corex'
    );
    expect(findToken(tokens, 'size_of').leafScope).toBe('support.function.builtin.intrinsic.corex');

    // [2] `SW-029` `pub type PlatformWord = if @cfg(…) => u64 else if @cfg(…) => u32 else usize;`:
    // Verify `@cfg` preserves `storage.type.annotation.corex` (NOT hijacked by `meta.intrinsic.corex`):
    expect(findToken(tokens, 'PlatformWord').leafScope).toBe('entity.name.type.corex');
    for (let occ = 0; occ < 3; occ += 1) {
      const cfgTok = findToken(tokens, 'cfg', occ);
      expect(cfgTok.leafScope).toBe('storage.type.annotation.corex');
      expect(hasScopeMatching(cfgTok, 'support.function.builtin.intrinsic.corex')).toBe(false);
    }
    expect(findToken(tokens, 'if', 0).leafScope).toBe('keyword.control.corex');
    expect(findToken(tokens, 'else', 0).leafScope).toBe('keyword.control.corex');
    expect(findToken(tokens, 'WORD_LANES').leafScope).toBe('entity.name.constant.corex');

    // [3] `@interior_mutable` and prelude `Scoped` trait:
    expect(findToken(tokens, 'interior_mutable').leafScope).toBe('storage.type.annotation.corex');
    expect(findToken(tokens, 'Scoped').leafScope).toBe('entity.name.type.interface.corex');

    // [4] `SW-047` `[pub] mod Name { … }` (`PascalCase`, `snake_case`, and `UPPER_CASE` nested):
    for (let occ = 0; occ < 3; occ += 1) {
      const modKw = findToken(tokens, 'mod', occ);
      expect(modKw.leafScope).toBe('keyword.other.mod.corex');
      expect(hasScopeMatching(modKw, 'keyword.declaration.module.corex')).toBe(true);
    }
    for (const modName of ['Hex', 'detail', 'BG']) {
      const nameTok = findToken(tokens, modName, 0);
      expect(nameTok.leafScope).toBe('entity.name.namespace.corex');
      expect(hasScopeMatching(nameTok, 'support.module.corex')).toBe(true);
    }

    // Retired `pub mod legacy_mod;` and `use foo.mod;` MUST still flag `invalid.illegal.retired-mod.corex`:
    for (const retiredSnippet of ['pub mod legacy_mod;', 'mod out_of_line;', 'use cx/fs.mod;']) {
      const retiredTokens = tokenizeNonWhitespace(grammar, retiredSnippet);
      expect(findToken(retiredTokens, 'mod').leafScope).toBe('invalid.illegal.retired-mod.corex');
    }

    // Unclosed `use` recovers cleanly before `mod Name { … }`:
    const unclosedUseBeforeMod = tokenizeNonWhitespace(
      grammar,
      ['use cx/fs', 'mod RecoveredMod {', '    pub fn ok(): u32 => 1_u32;', '}'].join('\n')
    );
    assertStrictCorexScopeInvariants('unclosed-use-recovery-before-mod', unclosedUseBeforeMod);
    expect(findToken(unclosedUseBeforeMod, 'mod').leafScope).toBe('keyword.other.mod.corex');
    expect(findToken(unclosedUseBeforeMod, 'RecoveredMod').leafScope).toBe(
      'entity.name.namespace.corex'
    );

    // [5] Scoped `with [mut] [name [: T] :=] expr` and `context.allocator = …`:
    expect(findToken(tokens, 'with', 0).leafScope).toBe('keyword.control.corex');
    expect(findToken(tokens, 'with', 1).leafScope).toBe('keyword.control.corex');
    expect(findToken(tokens, 'mut', 0).leafScope).toBe('storage.modifier.mutability.corex');
    expect(findToken(tokens, 'arena', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, ':=', 0).leafScope).toBe('keyword.operator.assignment.walrus.corex');
    expect(findToken(tokens, 'context').leafScope).toBe('keyword.other.corex');
    expect(findToken(tokens, 'in_file', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, ':=', 1).leafScope).toBe('keyword.operator.assignment.walrus.corex');
    expect(findToken(tokens, 'mut', 1).leafScope).toBe('storage.modifier.mutability.corex');
    expect(findToken(tokens, 'out_lock', 0).leafScope).toBe('variable.other.readwrite.corex');
    expect(findToken(tokens, 'StdoutLock', 1).leafScope).toBe('entity.name.type.corex');
    expect(findToken(tokens, ':=', 2).leafScope).toBe('keyword.operator.assignment.walrus.corex');

    // [6] `SW-050` `for entry in own? root.rglob("*.cx")?`:
    expect(findToken(tokens, 'for').leafScope).toBe('keyword.control.corex');
    expect(findToken(tokens, 'in').leafScope).toBe('keyword.control.corex');
    expect(findToken(tokens, 'own', 1).leafScope).toBe('storage.modifier.ownership.corex');
    expect(findToken(tokens, '?', 1).leafScope).toBe('keyword.operator.try-optional.corex');
    expect(findToken(tokens, '?', 2).leafScope).toBe('keyword.operator.try-optional.corex');

    // [7] `SW-039` 6 new `@atomic_rmw_{and,nand,or,xor,min,max}` intrinsics:
    for (const rmwIntr of [
      'atomic_rmw_and',
      'atomic_rmw_nand',
      'atomic_rmw_or',
      'atomic_rmw_xor',
      'atomic_rmw_min',
      'atomic_rmw_max',
    ]) {
      const rmwTok = findToken(tokens, rmwIntr);
      expect(rmwTok.leafScope).toBe('support.function.builtin.intrinsic.corex');
      expect(hasScopeMatching(rmwTok, 'storage.type.annotation.corex')).toBe(false);
    }
  });

  it('benchmarks 50,000-character Phase 11.4g adversarial ReDoS lines in < 250 ms', () => {
    const grammar = getCorexGrammar();
    const adversarial114gLines = [
      `with ${'mut guard_item := acquire_resource(), '.repeat(1350)}tail := finish() {}`,
      `with mut typed_res: ${'Map[str, Vec[u32]] '.repeat(2700)}unclosed_without_walrus`,
      `pub mod ${'NestedModName_'.repeat(3700)}TailMod { pub fn f() {} }`,
      `pub type WideCfg = ${'if @cfg(target.os == "linux") => u64 else '.repeat(1200)}usize;`,
      `for item in own? ${'iter_step.chain() / '.repeat(2600)}leaf_iter? {}`,
      `let rmw = unsafe { ${'@atomic_rmw_and(slot, 1_u32, .SeqCst) + '.repeat(1300)}0_u32 };`,
    ];

    for (const line50k of adversarial114gLines) {
      expect(line50k.length).toBeGreaterThanOrEqual(50_000);
      const startTime = performance.now();
      const result = grammar.tokenizeLine(line50k, INITIAL);
      const elapsed = performance.now() - startTime;
      expect(result.stoppedEarly).toBe(false);
      expect(elapsed).toBeLessThan(250);
    }
  });
});

// ----- Phase 11.4h DR-34 Surface Grammar & 90 Intrinsics ------

describe('Phase 11.4h DR-34 (key=val, key= punning, [T; _], /| =) and func-cyan 90 @intrinsics', () => {
  it('scopes both @ and name of all 90 callable @intrinsics as support.function.builtin.intrinsic.corex without storage.type.annotation.corex', () => {
    const all90CallableIntrinsics = [
      'align_of',
      'as_bytes',
      'atomic_cmpxchg',
      'atomic_fence',
      'atomic_load',
      'atomic_rmw_add',
      'atomic_rmw_and',
      'atomic_rmw_max',
      'atomic_rmw_min',
      'atomic_rmw_nand',
      'atomic_rmw_or',
      'atomic_rmw_sub',
      'atomic_rmw_xchg',
      'atomic_rmw_xor',
      'atomic_store',
      'bit_cast',
      'black_box',
      'c_import',
      'caller_location',
      'compile_assert',
      'compile_error',
      'ctx_next_rng_seed',
      'default_init',
      'drop_in_place',
      'drop_trace',
      'embed_bytes',
      'field',
      'field_attr_lookup',
      'fmt_write',
      'forget',
      'from_be_bytes',
      'from_bytes',
      'from_le_bytes',
      'has_field',
      'implements',
      'memcpy',
      'memmove',
      'memset',
      'panic',
      'poll_reload',
      'ptr_copy',
      'ptr_copy_nonoverlapping',
      'ptr_eq',
      'ptr_read',
      'ptr_write',
      'simd_add',
      'simd_and',
      'simd_bitmask',
      'simd_eq',
      'simd_gt_s8',
      'simd_load_unaligned',
      'simd_lt_s8',
      'simd_mul',
      'simd_or',
      'simd_reduce_add',
      'simd_rotl',
      'simd_rotr',
      'simd_shl',
      'simd_shl_u8',
      'simd_shr',
      'simd_shr_u8',
      'simd_shuffle',
      'simd_splat',
      'simd_store_unaligned',
      'simd_sub',
      'simd_swizzle',
      'simd_xor',
      'size_of',
      'slice_from_raw_parts',
      'slice_from_raw_parts_mut',
      'sqrt',
      'str_from_utf8_unchecked',
      'sys_exit',
      'sys_mmap',
      'sys_munmap',
      'sys_write',
      'tls_alloc_state',
      'tls_scratch_ptr',
      'to_be_bytes',
      'to_le_bytes',
      'trap',
      'type_info',
      'type_info_id',
      'type_name',
      'variant_extract',
      'variant_field',
      'variant_init',
      'variant_tag',
      'view_bytes',
      'wasm_memory_grow',
    ] as const;

    expect(all90CallableIntrinsics).toHaveLength(90);
    const lines = all90CallableIntrinsics.map((name, idx) => `let v_${idx} = @${name}();`);
    const tokens = tokenizeNonWhitespace(getCorexGrammar(), lines.join('\n'));
    assertStrictCorexScopeInvariants('all-90-func-cyan-intrinsics', tokens);

    for (let i = 0; i < all90CallableIntrinsics.length; i += 1) {
      const intrName = all90CallableIntrinsics[i] ?? '';
      const atTok = findToken(tokens, '@', i);
      const nameTok = findToken(tokens, intrName);
      expect(atTok.leafScope).toBe('support.function.builtin.intrinsic.corex');
      expect(hasScopeMatching(atTok, 'punctuation.definition.annotation.corex')).toBe(false);
      expect(hasScopeMatching(atTok, 'storage.type.annotation.corex')).toBe(false);
      expect(nameTok.leafScope).toBe('support.function.builtin.intrinsic.corex');
      expect(hasScopeMatching(nameTok, 'storage.type.annotation.corex')).toBe(false);
    }
  });

  it('scopes DR-34 @attr(key=val), foo(key=val, loc=), [T; _] / [val; _], and rejects retired @attr(key: val) & @attr(key=)', () => {
    const grammar = getCorexGrammar();
    const dr34PositiveSnippet = [
      '/| Computes padded digest buffer length.',
      '/|',
      '/| : loc: Caller source location.',
      '/| : fatal: Terminates process immediately when `true`.',
      '/| = Total byte count written into the digest buffer.',
      '@repr(C, align=.CacheLine, zero_pad=true)',
      '@std_cap_boundary(clears=[may_panic, unsafe_op], emits=[io])',
      'pub struct DigestFrame {',
      '    pub iv: [u32; 8],',
      '}',
      '',
      'const TABLE_WORDS: [u32; _] = [0x6A09_E667_u32, 0xBB67_AE85_u32];',
      '',
      'pub fn report_frame(msg: str, /, *, fatal: bool = false, loc: SourceLoc = @caller_location()): usize {',
      '    let scratch: [_; 4] = [0_u8; _];',
      '    let forwarded = emit_sink(msg, fatal=fatal, loc=);',
      '    let interp = f"{emit_sink(msg, fatal=true, loc=)=} {TABLE_WORDS[0_usize]=}";',
      '    _ = (scratch, forwarded);',
      '    return interp.len();',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(grammar, dr34PositiveSnippet);
    assertStrictCorexScopeInvariants('dr34-positive-kwargs-attrs-arrays-docs', tokens);

    // `/| =`:
    expect(tokens.find((tok) => tok.line === 4 && tok.lexeme === '=')?.leafScope).toBe(
      'keyword.operator.documentation.return.corex'
    );

    // `@repr(C, align=.CacheLine, zero_pad=true)` and `@std_cap_boundary(clears=[…], emits=[…])`:
    for (const attrKey of ['align', 'zero_pad', 'clears', 'emits']) {
      expect(findToken(tokens, attrKey).leafScope).toBe('variable.parameter.attribute.corex');
    }
    expect(findToken(tokens, 'CacheLine').leafScope).toBe('variable.other.enummember.corex');

    // `[u32; _]` and `[0_u8; _]` vs `[_; 4]`:
    const tableInferHole = tokens.find((tok) => tok.line === 11 && tok.lexeme === '_');
    expect(tableInferHole?.leafScope).toBe('storage.type.infer.array-length.corex');
    const scratchHoles = tokens.filter((tok) => tok.line === 14 && tok.lexeme === '_');
    expect(scratchHoles[0]?.leafScope).toBe('variable.language.self.corex');
    expect(scratchHoles[1]?.leafScope).toBe('storage.type.infer.array-length.corex');

    // `emit_sink(msg, fatal=fatal, loc=)` and `f"{emit_sink(msg, fatal=true, loc=)=} {TABLE_WORDS[0_usize]=}"`:
    const line15Fatal = tokens.filter((tok) => tok.line === 15 && tok.lexeme === 'fatal');
    expect(line15Fatal[0]?.leafScope).toBe('variable.parameter.keyword.corex');
    expect(line15Fatal[1]?.leafScope).toBe('variable.other.readwrite.corex');
    const line15Loc = tokens.find((tok) => tok.line === 15 && tok.lexeme === 'loc');
    expect(line15Loc?.leafScope).toBe('variable.parameter.keyword.punned.corex');
    const line15Eqs = tokens.filter((tok) => tok.line === 15 && tok.lexeme === '=');
    expect(line15Eqs[0]?.leafScope).toBe('keyword.operator.assignment.corex');
    expect(line15Eqs[1]?.leafScope).toBe('punctuation.separator.key-value.eq.corex');
    expect(line15Eqs[2]?.leafScope).toBe('punctuation.separator.key-value.punned.corex');

    const line16Eqs = tokens.filter((tok) => tok.line === 16 && tok.lexeme === '=');
    expect(line16Eqs[0]?.leafScope).toBe('keyword.operator.assignment.corex');
    expect(line16Eqs[1]?.leafScope).toBe('punctuation.separator.key-value.eq.corex');
    expect(line16Eqs[2]?.leafScope).toBe('punctuation.separator.key-value.punned.corex');
    expect(line16Eqs[3]?.leafScope).toBe('keyword.operator.debug-eq.corex');
    expect(line16Eqs[4]?.leafScope).toBe('keyword.operator.debug-eq.corex');

    // Retired `@attr(key: val)` and invalid `@attr(key=)` punning trigger `invalid.illegal.*`:
    for (const [badAttr, badLexeme, expectedScope] of [
      [
        '@repr(C, align: 8)\npub struct S { pub x: u32 }',
        ':',
        'invalid.illegal.retired-attr-colon.corex',
      ],
      [
        '@expect(W0203, reason: "old")\npub fn f() {}',
        ':',
        'invalid.illegal.retired-attr-colon.corex',
      ],
      ['@opt(env=)\npub struct A { pub x: str }', '=', 'invalid.illegal.attr-punning.corex'],
      ['@expect(W0203, reason=)\npub fn f() {}', '=', 'invalid.illegal.attr-punning.corex'],
    ] as const) {
      const badTokens = tokenizeNonWhitespace(grammar, badAttr);
      expect(findToken(badTokens, badLexeme).leafScope).toBe(expectedScope);
    }

    // 50,000-character Phase 11.4h ReDoS verification (< 250 ms):
    const adversarial114hLines = [
      `@custom_attr(${'key_name=123_u32, '.repeat(2900)}tail_key=true)`,
      `let res = call_fn(${'arg_key=val_ident, pun_key=, '.repeat(1850)}tail=);`,
      `const BIG_LUT: [u32; _] = [${'0_u32, '.repeat(7200)}1_u32];`,
      `/| = ${'return_contract_word '.repeat(2500)}`,
    ];
    for (const line50k of adversarial114hLines) {
      expect(line50k.length).toBeGreaterThanOrEqual(50_000);
      const startTime = performance.now();
      const res = grammar.tokenizeLine(line50k, INITIAL);
      expect(res.stoppedEarly).toBe(false);
      expect(performance.now() - startTime).toBeLessThan(250);
    }
  });

  it('scopes KaTeX $…$ inline math and $$…$$ display math in /# and /| docstrings without false currency/env/code-span matches or ReDoS', () => {
    const grammar = getCorexGrammar();

    const mathDocSnippet = [
      String.raw`/# Amortized $O(1)$ slab lookup and $O(N \log N)$ merge with $$E = mc^2$$ inline display.`,
      '/#',
      '/# $$',
      String.raw`/# \sum_{i=0}^{n-1} \{x_i\} = 1.5`,
      '/# $$',
      '/| Evaluates $x_i + y_j = 0$, $2^{64}$-bit masks, and $0$ base case.',
      '/|',
      '/| $$',
      String.raw`/| \Delta_k = a_k - b_k`,
      '/| $$',
      String.raw`/| : cost: Escaped \$100 and \$200, plain $100 and $200, range $100-$200, and $ not math $.`,
      '/| : env: Uses (`$XDG_CACHE_HOME` else `$HOME/.cache`), $PATH:$HOME, and stat$INODE64.',
      '/| = Lookup costing $100 in $O(1)$ time.',
      '// $O(1)$ and $$E = mc^2$$ inside ordinary // comment stay plain comments.',
      'pub fn math_probe(cost: u32, env: str): u32 {',
      '    let res = call_fn(cost = cost, env = ); /| trailing $O(1)$ and [PathBuf.into_bytes]',
      '    return res;',
      '}',
    ].join('\n');

    const tokens = tokenizeNonWhitespace(grammar, mathDocSnippet);
    assertStrictCorexScopeInvariants('katex-docstring-math-positive-and-negative', tokens);

    // [1] Positive inline & display math tokens (`$O(1)$`, `$O(N \log N)$`, `$$E = mc^2$$`, multi-line `$$`):
    const line0MathLog = findToken(tokens, String.raw`\log`);
    expect(line0MathLog.leafScope).toBe('support.function.math.markdown.corex');
    expect(hasScopeMatching(line0MathLog, 'meta.math.inline.markdown.corex')).toBe(true);

    const line0DisplayDelim = findToken(tokens, '$$', 0);
    expect(line0DisplayDelim.leafScope).toBe('punctuation.definition.math.begin.markdown.corex');
    expect(hasScopeMatching(line0DisplayDelim, 'meta.math.display.markdown.corex')).toBe(true);
    const line0Mc = findToken(tokens, 'mc');
    expect(line0Mc.leafScope).toBe('markup.italic.math.markdown.corex');
    expect(hasScopeMatching(line0Mc, 'variable.other.math.markdown.corex')).toBe(true);
    expect(hasScopeMatching(line0Mc, 'meta.math.display.markdown.corex')).toBe(true);

    const sumCmd = findToken(tokens, String.raw`\sum`);
    expect(sumCmd.leafScope).toBe('support.function.math.markdown.corex');
    expect(hasScopeMatching(sumCmd, 'meta.math.display.markdown.corex')).toBe(true);
    expect(findToken(tokens, String.raw`\{`).leafScope).toBe(
      'constant.character.escape.math.markdown.corex'
    );
    expect(findToken(tokens, '1.5').leafScope).toBe('constant.numeric.math.markdown.corex');
    const deltaCmd = findToken(tokens, String.raw`\Delta`);
    expect(deltaCmd.leafScope).toBe('support.function.math.markdown.corex');
    expect(hasScopeMatching(deltaCmd, 'meta.math.display.markdown.corex')).toBe(true);

    // `$x_i + y_j = 0$`, `$2^{64}$-bit`, and `$0$` on line 5:
    const expSixtyFour = findToken(tokens, '64');
    expect(expSixtyFour.leafScope).toBe('constant.numeric.math.markdown.corex');
    expect(hasScopeMatching(expSixtyFour, 'meta.math.inline.markdown.corex')).toBe(true);
    expect(hasScopeMatching(findToken(tokens, '-bit masks, and '), 'meta.math')).toBe(false);
    const linearZero = findToken(tokens, '0', 1);
    const singleCharZero = findToken(tokens, '0', 2);
    expect(linearZero.leafScope).toBe('constant.numeric.math.markdown.corex');
    expect(hasScopeMatching(linearZero, 'meta.math.inline.markdown.corex')).toBe(true);
    expect(singleCharZero.leafScope).toBe('constant.numeric.math.markdown.corex');
    expect(hasScopeMatching(singleCharZero, 'meta.math.inline.markdown.corex')).toBe(true);

    // [2] Negative checks: lines 10, 11, and 13 (`//` comment) must emit ZERO `meta.math.*` tokens:
    const negativeLines: ReadonlySet<number> = new Set([10, 11, 13]);
    for (const token of tokens) {
      if (negativeLines.has(token.line)) {
        expect(
          hasScopeMatching(token, 'meta.math'),
          `Unexpected math scope on line ${token.line + 1} token ${JSON.stringify(token.lexeme)}`
        ).toBe(false);
      }
    }
    expect(findToken(tokens, String.raw`\$`, 0).leafScope).toBe(
      'constant.character.escape.markdown.corex'
    );
    expect(findToken(tokens, String.raw`\$`, 1).leafScope).toBe(
      'constant.character.escape.markdown.corex'
    );
    expect(findToken(tokens, '$XDG_CACHE_HOME').leafScope).toBe('comment.raw.markdown.corex');
    expect(findToken(tokens, '$HOME/.cache').leafScope).toBe('comment.raw.markdown.corex');

    // Line 12 (`/| = Lookup costing $100 in $O(1)$ time.`): `$100 in ` stays prose while `$O(1)$` scopes as math:
    expect(hasScopeMatching(findToken(tokens, ' Lookup costing $100 in '), 'meta.math')).toBe(
      false
    );
    expect(hasScopeMatching(findToken(tokens, 'O', 2), 'meta.math.inline.markdown.corex')).toBe(
      true
    );

    // Line 15 verifies spaced `cost = cost, env = ` kwargs + trailing `/|` math & split `[PathBuf.into_bytes]`:
    expect(findToken(tokens, '=', 7).leafScope).toBe('punctuation.separator.key-value.eq.corex');
    expect(findToken(tokens, '=', 8).leafScope).toBe(
      'punctuation.separator.key-value.punned.corex'
    );
    expect(hasScopeMatching(findToken(tokens, 'O', 3), 'meta.math.inline.markdown.corex')).toBe(
      true
    );
    assertIntraDocSymbolLink(tokens, 'PathBuf.into_bytes', false);

    // [3] 50,000-character non-backtracking O(n) ReDoS stress (< 250 ms):
    const mathStress50kLines = [
      `/| ${'$100 '.repeat(10_100)}`,
      `/| ${'$100_'.repeat(10_100)}`,
      `/| $$${'x_i + y_i = '.repeat(4200)}unclosed_display`,
      `/| $${String.raw`a_k + \log(n) + `.repeat(3200)}unclosed_inline`,
      `/| ${'`$XDG_CACHE_HOME` '.repeat(2800)}`,
      `/| ${'$O(1)$ '.repeat(7200)}`,
    ];
    for (const stressLine of mathStress50kLines) {
      expect(stressLine.length).toBeGreaterThanOrEqual(50_000);
      const startTime = performance.now();
      const res = grammar.tokenizeLine(stressLine, INITIAL);
      expect(res.stoppedEarly).toBe(false);
      expect(performance.now() - startTime).toBeLessThan(250);
    }
  });
});
