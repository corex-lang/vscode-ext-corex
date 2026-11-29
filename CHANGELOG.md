# Changelog

All notable changes to the **CoreX** extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<br>

## [Unreleased]

### Added

-   Initial release of the official **CoreX** (`corex-lang.corex`) language extension for VS Code and OpenVSX-compatible editors.
-   Complete CoreX v1.0 TextMate grammar (`syntaxes/corex.tmLanguage.json`, `source.corex`) covering all 121 `TokenKind`s, 50 language keywords, 20 built-in primitive types (including `opaque`), 11 contextual modifiers, 13 Constrained Type Groups, prelude traits/types, all 13 canonical C FFI scalar aliases, `#!` shebangs, TOML `---` script frontmatter, `#soa` directives, `@attribute` / `@intrinsic` annotations (`@repr`, `@link`), `:label` / `label:` loop and `match` FSM labels, `/#` module and `/|` item docstrings (flagging retired `/* … */`, `//!`, and `///` comments), and `//` line comments.
-   Full literal and string-interpolation highlighting across single-line `"…"` (with operator-red `{placeholder}` template spans), indent-stripped multiline `"<newline> … "`, interpolated `f"…"` / `f#"…"#`, raw `r#"…"#`, byte `b'x'` / `b"…"` / `br#"…"#` literals, `{{` / `}}` brace escapes in `f`-strings, `_`-separated numeric suffixes (`_u32`, `_f32`, …), and recursive `{expr:spec}` / `{expr=:#06x}` format specifiers (flagging retired `"""` delimiters).
-   Markdown fenced code-block injection grammar (`syntaxes/corex.markdown.tmLanguage.json`) highlighting ```` ```cx ```` and ```` ```corex ```` blocks in Markdown previews, documentation, and LSP hover cards.
-   Rich `language-configuration.json` with `/#` and `/|` docstring continuation, smart block, `match` arm, and multiline `"<newline> … "` string indentation, auto-closing pairs, bracket pair colorization, and `#region` / `#endregion` folding markers.
-   Zero-runtime-dependency `corex lsp` JSON-RPC 2.0 `stdio` client (`< 25 KB` minified bundle) providing sub-10 ms diagnostics, SAST memory/bounds/contract verification feedback, hover documentation, go-to-definition, find-references, workspace symbols, signature help, inlay hints, code actions, `1px` multiline string strip-margin guides, and `0.58` opacity dimming on pure `_ = ident;` discards and `_`-prefixed unused bindings.
-   Seamless `corex fmt` document and range formatting via `corex lsp` with automatic isolated temp-file `corex fmt` CLI fallback when `corex lsp` is disabled or unavailable.
-   Five custom semantic token modifiers (`mutable`, `consumedMove`, `unsafe`, `attribute`, `linearResource`) and flicker-free `semanticTokenScopes` fallbacks tuned for both **Isolux Theme** and GitHub PrettyLights.
-   Automatic `corex` binary discovery across `corex.executablePath`, workspace compiler builds (`build/stage0/corex`, `zig-out/bin/corex`, `build/corex`, and sibling `../corex/build/…`), `$COREX_HOME/bin/corex`, `~/.corex/bin/corex`, and `PATH`, with `--internal-core` auto-detection and strict Workspace Trust gating.
-   Interactive Oxc-style dual-service status bar (`CoreX: Show Status Bar Menu`, `CoreX: Stop Language Server`, and `CoreX: Toggle Inlay Hints`) displaying live `corex lsp` and `corex fmt` status, trusted Markdown action links on hover, and a one-click QuickPick management menu.
-   Non-backtracking Markdown syntax scopes inside `/#` and `/|` documentation comments (inline `` `code` ``, fenced blocks, headings, bold/italic emphasis, `[title](url)` links, and backslash escapes).
-   Dedicated non-backtracking TextMate highlighting for `@expect(…)` and `@allow(…)` lint suppression attributes (`W0xxx` warning codes, `kebab-case` rule slugs, and `reason:` strings) alongside `// corex check:` (`file-expect`, `file-allow`, `expect`, `allow`) and `// corex fmt:` (`file-off`, `off`, `on`) comment directives and `-- <reason>` rationales.
-   `CoreX: Fix All Safe Issues` (`corex.fixAll`), `CoreX: Toggle Formatter` (`corex.toggleFormat`), and one-click `Open Project Config` (`corex.toml` discovery) actions in the Command Palette and `CoreX` status-bar QuickPick menu.
-   Backtick (`` `…` ``) selection surrounding across code, strings, and comments, plus layout-independent Markdown emphasis/strikethrough (`*…*`, `**…**`, `_…_`, `~…~`) selection surrounding strictly inside `//`, `/|`, and `/#` comments and docstrings.

### Changed

-   Scoped `let` and `(x := expr)` local bindings as `variable.other.readwrite.corex` so immutable local variables render with standard variable foreground colors while `const` items retain constant styling.
-   Mapped `parameter.defaultLibrary` (`self` receiver parameters and `self` expressions) to `["variable.language.self.corex", "variable.language"]` so `self` renders with language-receiver / module-gray styling across semantic and TextMate highlighting.
-   Styled `corex lsp` hover `<sub>` footers (including function contracts/stacks, `@cfg` active values, lint rule metadata, and `\u{…}`/`\x…` Unicode escape encodings), `⚠` tooltip warnings (`@deprecated`, `⚠ allocates`/`may panic`/`may block`, confusable/bidi alerts), `✗` tooltip errors (retired attributes and malformed escapes), status-bar version subtitles, and faulted service rows exclusively with native VS Code CSS theme variables (`var(--vscode-list-deemphasizedForeground)`, `var(--vscode-editorWarning-foreground)`, and `var(--vscode-editorError-foreground)`, omitting color overrides in High Contrast themes and preserving inline `style` via `isTrusted: { enabledCommands: [] }` with zero command execution).
-   Streamlined the `CoreX` status-bar indicator (`$(check-all)` / `$(check)` / `$(circle-slash)` active-service icons with fault-only `warning`/`error` backgrounds), hover popover (inline `Restart · Stop` / `Start` and `Disable` / `Enable` service controls separated by ` • `), and usage-ordered QuickPick menu (dynamically promoting `Troubleshooting` actions on faults), while reading `SemanticTokensLegend` dynamically from `corex lsp` capabilities (`< 25 KB` production bundle).
-   Switched multiline string strip-margin guides to a brighter `1px solid` border (`editorIndentGuide.activeBackground1`) rendered strictly on lines that preserve leading spaces past closing-quote column `C` so the strip boundary stands out clearly over VS Code's built-in indentation guides.
-   Unified `f`, `b`, `r`, and `br` string/byte/char literal prefixes, `f"… {expr}"` interpolation braces (`punctuation.definition.interpolation.{begin,end}.corex`), and `catch |err|` / closure `|params|` / `||` pipe delimiters (`keyword.operator.parameters.{begin,end,empty}.corex` & `operator` semantic scope) onto operator-red (`token.operator`), kept entire `SE-13` typed numeric literals (`0_u8`, `20_000_usize`, `0x0000_…_u64`, `1.5_f64`) in the literal-number color (`constant.numeric.*.corex` / `number`) while dimming their `_u64` / `u8` type suffixes at `0.58` opacity, flattened inline `` `code` `` inside `//`, `/|`, and `/#` comments (`comment.raw.markdown.corex`) to uniform comment gray, and unified `'…'` character quote scopes onto `punctuation.definition.string.{begin,end}.corex`.

### Fixed

-   Enabled built-in `'log'` syntax highlighting on the `CoreX` VS Code Output channel (`window.createOutputChannel('CoreX', 'log')`).
-   Mapped plain `namespace` (`["support.module.corex", "entity.name.namespace.corex"]`), `method` (`["entity.name.function.member.corex", "entity.name.function.corex"]`), `property` / `property.defaultLibrary` (`["variable.other.property.corex", "variable.other.property"]`), and `enumMember.attribute` (`["support.constant.lint-rule.corex", "variable.other.enummember.corex"]`) in `semanticTokenScopes` so all module names, chained methods, `@cfg`/`@attr` properties, and `@expect`/`@allow` lint rule slugs retain consistent highlighting once `corex lsp` semantic tokens arrive.
-   Removed inert string-literal escape highlighting (`\n`, `\t`, `\r`, `\0`, `\x..`, `\u{..}`) inside comments and backtick spans while highlighting CommonMark trailing `\` hard line breaks (`constant.character.escape.markdown.corex`) at the end of `/|` and `/#` docstring lines.
-   Wired `onDidChangeSemanticTokens` and inlay-hint invalidation into `refreshSiblingDocs()` so external `.cx`, `corex.toml`, and `corex.lock` updates immediately refresh semantic tokens, inlay hints, and diagnostics across open tabs without reloading VS Code.
-   Eliminated syntax/semantic highlighting flashes on format-on-save (`Ctrl+S`) by pairing `corex lsp`'s surgical line-hunk formatting edits with lean `didSave` notifications (omitting redundant full-document `text` payloads on live-tracked buffers and avoiding unnecessary single-tab inlay-hint resets).
