/**
 * prettier-plugin-sfmc
 *
 * A unified Prettier plugin for Salesforce Marketing Cloud.
 * Handles AMPscript formatting (.ampscript, .amp, .html), SSJS file
 * registration (.ssjs), and SQL (.sql) via a direct sql-formatter integration
 * fixed to the Transact-SQL dialect (SFMC Query Activities are T-SQL only).
 * Re-exports Prettier’s `estree` printer so `defaultOptions` apply to JS/SSJS.
 *
 * Exports: languages, parsers, printers, options, defaultOptions
 * Following the Prettier v3 plugin API (ESM).
 */

import { parse } from 'ampscript-parser';
import { getHelper } from 'handlebars-data';
import { printers as prettierEstreePrinters } from 'prettier/plugins/estree';
import { formatDialect, transactsql } from 'sql-formatter';
import { printAmpscriptNode, collectVariableMap } from './printer.js';
import { isLosslessParse } from './ampscript-lossless.js';
import { classifyScriptTag, evaluateConstant } from './script-region.js';
import * as prettier from 'prettier';

// ── SQL options ──────────────────────────────────────────────────────────────

const CASE_CHOICES = [
    { value: 'upper', description: 'Convert to UPPERCASE' },
    { value: 'lower', description: 'Convert to lowercase' },
    { value: 'preserve', description: 'Keep the casing found in the source' },
];

/**
 * Single source of truth for the SQL option surface. Each row yields two
 * Prettier option descriptors: the canonical `sql*` option (with default) and
 * the legacy, un-prefixed alias (no default, flagged deprecated). Both are
 * generated from the same row so they can never drift apart.
 *
 * `legacy` is also the key name sql-formatter expects.
 */
const SQL_OPTION_TABLE = [
    {
        name: 'sqlKeywordCase',
        legacy: 'keywordCase',
        type: 'choice',
        default: 'upper',
        choices: CASE_CHOICES,
        description: 'Casing applied to reserved SQL keywords (SELECT, FROM, WHERE, JOIN, …).',
    },
    {
        name: 'sqlFunctionCase',
        legacy: 'functionCase',
        type: 'choice',
        default: 'upper',
        choices: CASE_CHOICES,
        description: 'Casing applied to SQL function names (COUNT, ISNULL, CONVERT, CAST, …).',
    },
    {
        name: 'sqlIdentifierCase',
        legacy: 'identifierCase',
        type: 'choice',
        default: 'preserve',
        choices: CASE_CHOICES,
        description:
            'Casing applied to unquoted identifiers (column names, aliases). ' +
            'Bracketed names such as `[First Name]` are never changed.',
    },
    {
        name: 'sqlDataTypeCase',
        legacy: 'dataTypeCase',
        type: 'choice',
        default: 'preserve',
        choices: CASE_CHOICES,
        description:
            'Casing applied to data types inside CAST/CONVERT (int, varchar, datetime, …).',
    },
    {
        name: 'sqlIndentStyle',
        legacy: 'indentStyle',
        type: 'choice',
        default: 'standard',
        choices: [
            {
                value: 'standard',
                description: 'Indent clause bodies by `tabWidth` (or a tab when `useTabs` is set)',
            },
            {
                value: 'tabularLeft',
                description:
                    'Align clause bodies in a 10-character column with keywords flush left; ignores `tabWidth`',
            },
            {
                value: 'tabularRight',
                description:
                    'Align clause bodies in a 10-character column with keywords right-aligned; ignores `tabWidth`',
            },
        ],
        description: 'Layout used to indent clause bodies below SELECT / FROM / WHERE.',
    },
    {
        name: 'sqlLogicalOperatorNewline',
        legacy: 'logicalOperatorNewline',
        type: 'choice',
        default: 'before',
        choices: [
            { value: 'before', description: 'Start each new line with AND / OR' },
            { value: 'after', description: 'End each line with AND / OR' },
        ],
        description: 'Whether a line break is placed before or after AND / OR in conditions.',
    },
    {
        name: 'sqlExpressionWidth',
        legacy: 'expressionWidth',
        type: 'int',
        default: 50,
        description:
            'Longest parenthesised expression (e.g. an IN (...) list) kept on a single line ' +
            'before it is broken onto multiple lines.',
    },
    {
        name: 'sqlDenseOperators',
        legacy: 'denseOperators',
        type: 'boolean',
        default: false,
        description:
            'Remove the spaces around comparison and arithmetic operators (`a=b` instead of `a = b`). ' +
            'AND / OR are unaffected.',
    },
];

/**
 * Build the Prettier option descriptors (canonical + deprecated alias) from
 * {@link SQL_OPTION_TABLE}.
 *
 * @returns {Record<string, object>} Option descriptor map.
 */
function buildSqlOptions() {
    /**
     * @type {Record<string, object>}
     */
    const built = {};
    for (const row of SQL_OPTION_TABLE) {
        const shared = { type: row.type, category: 'SQL' };
        if (row.choices) {
            shared.choices = row.choices;
        }
        built[row.name] = { ...shared, default: row.default, description: row.description };
        built[row.legacy] = {
            ...shared,
            deprecated: true,
            description: `Deprecated alias of \`${row.name}\`; will be removed in the next major release.`,
        };
    }
    return built;
}

/**
 * Pick the sql-formatter options out of Prettier's resolved option bag.
 *
 * A legacy alias has no default, so it is only present when the user set it
 * explicitly — in that case it wins over the canonical `sql*` option (which
 * always carries a value because it has a default).
 *
 * @param {Record<string, unknown>} options Prettier's resolved options.
 * @returns {Record<string, unknown>} Options to forward to sql-formatter.
 */
function pickSqlFormatterOptions(options) {
    /**
     * @type {Record<string, unknown>}
     */
    const picked = {
        tabWidth: options.tabWidth,
        useTabs: options.useTabs,
    };
    for (const row of SQL_OPTION_TABLE) {
        picked[row.legacy] = options[row.legacy] ?? options[row.name];
    }
    return picked;
}

// ── Handlebars (MCN) inner normalization ─────────────────────────────────────

/**
 * Recase a Handlebars helper name using the `handlebars-data` catalog.
 *
 * Only names that exist in the catalog (via `getHelper`) are recased; unknown
 * paths (`firstName`, `item.title`) are returned unchanged in every mode. MCN
 * Handlebars is case-insensitive at runtime, so recasing a known helper is safe.
 * Catalog names are lower-camel canonical (e.g. `formatDate`), so `upper-camel`
 * simply capitalizes the first character of the canonical form.
 *
 * @param {string} name Head token as written in the source.
 * @param {'upper-camel'|'lower-camel'|'upper'|'lower'|'preserve'} mode Casing mode.
 * @returns {string} Recased name, or the original `name` when not a known helper.
 */
function applyHelperCase(name, mode) {
    if (mode === 'preserve') {
        return name;
    }
    const helper = getHelper(name);
    if (!helper) {
        return name;
    }
    const canonical = helper.name;
    if (mode === 'upper') {
        return canonical.toUpperCase();
    }
    if (mode === 'lower') {
        return canonical.toLowerCase();
    }
    if (mode === 'lower-camel') {
        return canonical[0].toLowerCase() + canonical.slice(1);
    }
    // upper-camel
    return canonical[0].toUpperCase() + canonical.slice(1);
}

/**
 * Leading sigils that may precede the head token of a mustache.
 */
const MUSTACHE_SIGILS = new Set(['#', '/', '^', '>', '&']);

/**
 * A head token is eligible for recasing only when it is a bare helper name:
 * a single identifier segment matching `^[A-Za-z_]\w*$`. That pattern admits
 * only letters, digits and underscores, so any token carrying a path separator
 * (`.` / `/`), an `@` data-variable prefix, or an `=` (hash key) fails the test.
 * This keeps `item.title`, `@index`, and `key=value` untouched while still
 * recasing `formatDate`.
 *
 * @param {string} token Candidate head token.
 * @returns {boolean} True when the token is a bare, recasable name.
 */
function isBareName(token) {
    return /^[A-Za-z_]\w*$/.test(token);
}

/**
 * Normalize the inner text of a single Handlebars expression.
 *
 * Whitespace outside quoted string literals is collapsed to a single space and
 * trimmed. When `helperCase` is not `preserve`, the head token (the first token
 * after an optional leading sigil) and the head token of every subexpression
 * (first token after each `(`) are recased via {@link applyHelperCase} — but
 * only when they are known catalog helpers. String literals, paths, hash keys,
 * block params (`as |x y|`), and unknown names are preserved byte-for-byte.
 *
 * Padding of the outer expression (per `handlebarsSpacing`) is applied by the
 * caller, not here.
 *
 * @param {string} inner Raw inner text of a mustache expression.
 * @param {{ helperCase?: 'upper-camel'|'lower-camel'|'upper'|'lower'|'preserve' }} [options] Options.
 * @returns {string} Normalized inner text (collapsed whitespace, recased heads).
 */
function normalizeMustacheInner(inner, options = {}) {
    const helperCase = options.helperCase || 'lower-camel';

    // First pass: collapse whitespace outside string literals, preserving quotes.
    let collapsed = '';
    /**
     * @type {string|undefined}
     */
    let quote;
    for (const ch of inner) {
        if (quote) {
            collapsed += ch;
            if (ch === quote) {
                quote = undefined;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            collapsed += ch;
            continue;
        }
        if ([' ', '\t', '\n', '\r', '\f', '\v'].includes(ch)) {
            if (collapsed.length > 0 && collapsed.at(-1) !== ' ') {
                collapsed += ' ';
            }
            continue;
        }
        collapsed += ch;
    }
    collapsed = collapsed.trim();

    if (helperCase === 'preserve' || collapsed.length === 0) {
        return collapsed;
    }

    // Second pass: recase the head token and each subexpression head token.
    // A head is expected at the very start (after an optional sigil) and
    // immediately after each `(`. We walk the collapsed string, tracking string
    // literals so `(` / heads inside quotes are ignored.
    let result = '';
    quote = undefined;
    let isExpectHead = true;
    let isLeadingSigilConsumed = false;
    let index = 0;
    const n = collapsed.length;
    while (index < n) {
        const ch = collapsed[index];
        if (quote) {
            result += ch;
            if (ch === quote) {
                quote = undefined;
            }
            index++;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            result += ch;
            isExpectHead = false;
            index++;
            continue;
        }
        // At the outermost head position, skip a single leading sigil.
        if (
            isExpectHead &&
            !isLeadingSigilConsumed &&
            result.length === 0 &&
            MUSTACHE_SIGILS.has(ch)
        ) {
            result += ch;
            isLeadingSigilConsumed = true;
            index++;
            continue;
        }
        if (ch === '(') {
            result += ch;
            isExpectHead = true;
            index++;
            continue;
        }
        if (ch === ' ') {
            result += ch;
            index++;
            continue;
        }
        if (isExpectHead) {
            // Read the head token up to the next whitespace, `(`, `)`, or quote.
            let index_ = index;
            while (index_ < n && !/[\s()'"]/.test(collapsed[index_])) {
                index_++;
            }
            const token = collapsed.slice(index, index_);
            result += isBareName(token) ? applyHelperCase(token, helperCase) : token;
            isExpectHead = false;
            index = index_;
            continue;
        }
        result += ch;
        index++;
    }
    return result;
}

/**
 * Token placeholder prefix used to shield MCN Handlebars `{{…}}` regions from
 * Prettier's HTML parser (which would otherwise collapse whitespace inside string
 * literals and reflow mustaches). Mirrors the `AMPSCRIPTPH…END` scheme.
 */
const HANDLEBARS_PH = 'HANDLEBARSPH';

/**
 * Scan forward from `start` for a Handlebars closing delimiter, ignoring any
 * occurrence that sits inside a single- or double-quoted string literal.
 *
 * @param {string} text Text being scanned.
 * @param {number} start Index to begin scanning at (just past the opener).
 * @param {string} closeDelim Closing delimiter to look for (`}}` or `}}}`).
 * @param {number} end Exclusive upper bound for scanning (usually `text.length`).
 * @returns {number} Index of the closing delimiter, or `-1` when not found.
 */
function findClosingDelimiter(text, start, closeDelim, end) {
    /**
     * @type {string|undefined}
     */
    let quote;
    let index = start;
    while (index < end) {
        const ch = text[index];
        if (quote) {
            if (ch === quote) {
                quote = undefined;
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (text.startsWith(closeDelim, index)) {
            return index;
        }
        index++;
    }
    return -1;
}

/**
 * Extract every well-formed MCN Handlebars `{{…}}` region from a string, replacing
 * each with a `HANDLEBARSPH<n>END` placeholder and recording the normalized
 * replacement text. The HTML parser then never sees mustache internals, so it
 * cannot corrupt string literals or reflow them; normalization happens here.
 *
 * Guarantees:
 * - `{!$…}` merge-field bindings are never matched (they use single braces).
 * - AMPscript delimiters and `AMPSCRIPTPH…END` placeholders are never matched
 *   (they contain no `{{`).
 * - Handlebars comments (`{{! … }}`, `{{!-- … --}}`) are recorded verbatim.
 * - Triple-stache (`{{{ … }}}`) and the `&` sigil are preserved (not rewritten).
 * - String literals inside an expression keep their exact bytes and quote style.
 * - Unbalanced/never-closed mustaches are left verbatim in the returned string
 *   (no throw, no change), so the HTML parser passes them through untouched.
 *
 * @param {string} text Joined HTML/text (AMPscript already placeholdered).
 * @param {{ spacing?: boolean, helperCase?: 'upper-camel'|'lower-camel'|'upper'|'lower'|'preserve' }} [options]
 * Formatting options: `spacing` pads simple/triple mustaches (sigil mustaches stay
 * tight); `helperCase` recases known catalog helpers at head positions.
 * @returns {{ html: string, tokens: string[] }} Text with Handlebars placeholders
 * and the ordered list of normalized mustache replacements.
 */
function extractHandlebarsRegions(text, options = {}) {
    const isSpacing = options.spacing === true;
    const helperCase = options.helperCase || 'lower-camel';
    /**
     * @type {string[]}
     */
    const tokens = [];
    if (typeof text !== 'string' || !text.includes('{{')) {
        return { html: text, tokens };
    }

    let out = '';
    let index = 0;
    const n = text.length;
    while (index < n) {
        const open = text.indexOf('{{', index);
        if (open === -1) {
            out += text.slice(index);
            break;
        }
        out += text.slice(index, open);

        const isTriple = text[open + 2] === '{';
        const openLength = isTriple ? 3 : 2;
        const afterOpen = text.slice(open + openLength);

        // Comments: record verbatim, never normalize their contents.
        if (!isTriple && afterOpen.startsWith('!')) {
            const isBlock = afterOpen.startsWith('!--');
            const closeString = isBlock ? '--}}' : '}}';
            const close = text.indexOf(closeString, open + openLength);
            if (close === -1) {
                out += text.slice(open);
                break;
            }
            const end = close + closeString.length;
            tokens.push(text.slice(open, end));
            out += `${HANDLEBARS_PH}${tokens.length - 1}END`;
            index = end;
            continue;
        }

        // Scan for the closing delimiter, ignoring `}}` inside string literals.
        const closeDelim = isTriple ? '}}}' : '}}';
        const foundClose = findClosingDelimiter(text, open + openLength, closeDelim, n);

        if (foundClose === -1) {
            // Unbalanced — leave the remainder exactly as-is for the HTML parser.
            out += text.slice(open);
            break;
        }

        const inner = text.slice(open + openLength, foundClose);
        const opener = text.slice(open, open + openLength);
        const normalized = normalizeMustacheInner(inner, { helperCase });
        // Pad simple mustaches (`{{ … }}`) and triple-stache (`{{{ … }}}`) when
        // `spacing` is enabled; sigil mustaches (`{{#…}}`, `{{/…}}`, `{{^…}}`,
        // `{{>…}}`, `{{&…}}`) always stay tight.
        const hasSigil = MUSTACHE_SIGILS.has(normalized[0]);
        const pad = isSpacing && !hasSigil && normalized.length > 0 ? ' ' : '';
        tokens.push(`${opener}${pad}${normalized}${pad}${closeDelim}`);
        out += `${HANDLEBARS_PH}${tokens.length - 1}END`;
        index = foundClose + closeDelim.length;
    }

    return { html: out, tokens };
}

const AMPSCRIPT_PH = 'AMPSCRIPTPH';
const AMPSCRIPT_PH_RE = new RegExp(String.raw`${AMPSCRIPT_PH}(\d+)END`, 'g');

/**
 * Finds where a string or template literal ends.
 *
 * @param {string} body JavaScript / CSS source.
 * @param {number} start Index of the opening delimiter.
 * @param {string} quote The delimiter character.
 * @returns {number} Index of the closing delimiter; for an unterminated literal
 * the index of the line break that cuts it off (or the end of the source).
 */
function findStringEnd(body, start, quote) {
    let end = start + 1;
    while (end < body.length && body[end] !== quote) {
        if (quote !== '`' && body[end] === '\n') {
            return end;
        }
        end += body[end] === '\\' ? 2 : 1;
    }
    return end;
}

/**
 * Finds where the body of a `<script>` / `<style>` element ends: at the last
 * closing tag before the next opening tag of the same name, so a closing tag
 * written inside a JavaScript string (`'</script>'`) does not end it early.
 *
 * @param {string} html Document text.
 * @param {number} bodyStart Index right after the opening tag.
 * @param {string} name `script` or `style`.
 * @returns {number} Index of the closing tag, or -1 when the element is unclosed.
 */
function findRawTextEnd(html, bodyStart, name) {
    const edgeRe = name === 'script' ? /<(\/?)script(?=[\s/>])/gi : /<(\/?)style(?=[\s/>])/gi;
    edgeRe.lastIndex = bodyStart;
    let bodyEnd = -1;
    let edge;
    while ((edge = edgeRe.exec(html)) !== null) {
        if (edge[1]) {
            bodyEnd = edge.index;
        } else if (bodyEnd !== -1) {
            return bodyEnd;
        }
    }
    return bodyEnd;
}

/**
 * Works out which quote characters to append to the placeholders inside the
 * string literals of one `<script>` / `<style>` body.
 *
 * A placeholder hides the quotes of the AMPscript it stands for, so Prettier
 * would choose the delimiter of the surrounding JavaScript / CSS string
 * without them — and `"%%=Lookup('DE')=%%"` would come back single-quoted and
 * broken. Adding just enough copies of the *other* quote character to the
 * placeholder makes Prettier keep the delimiter the source used. The extra
 * characters are dropped again when the placeholder is replaced.
 *
 * The scan is a light tokenizer, not a parser: it knows string literals,
 * template literals and comments. A quote inside a regular-expression literal
 * can mislead it for the rest of that line only, because an unterminated
 * string ends at the line break.
 *
 * @param {string} body Element body with AMPscript nodes replaced by plain placeholders.
 * @param {boolean} isScript `true` for `<script>` (line comments and template literals exist).
 * @param {string} preferredQuote Quote character Prettier prefers (`'` or `"`).
 * @param {Map.<number, string>} quoteHints Receives child index → characters to append.
 * @returns {void}
 */
function collectQuoteHints(body, isScript, preferredQuote, quoteHints) {
    let index = 0;
    while (index < body.length) {
        const char = body[index];
        if (isScript && body.startsWith('//', index)) {
            const lineEnd = body.indexOf('\n', index);
            index = lineEnd === -1 ? body.length : lineEnd;
        } else if (body.startsWith('/*', index)) {
            const commentEnd = body.indexOf('*/', index + 2);
            index = commentEnd === -1 ? body.length : commentEnd + 2;
        } else if (char === "'" || char === '"' || (isScript && char === '`')) {
            const end = findStringEnd(body, index, char);
            if (char !== '`' && body[end] === char) {
                const content = body.slice(index + 1, end);
                const first = AMPSCRIPT_PH_RE.exec(content);
                AMPSCRIPT_PH_RE.lastIndex = 0;
                if (first) {
                    const other = char === "'" ? '"' : "'";
                    // Prettier keeps its preferred quote unless the content has
                    // more of it than of the alternative.
                    const surplus = content.split(char).length - content.split(other).length;
                    const needed = char === preferredQuote ? surplus : surplus + 1;
                    if (needed > 0) {
                        quoteHints.set(Number(first[1]), other.repeat(needed));
                    }
                }
            }
            index = body[end] === char ? end + 1 : end;
        } else {
            index++;
        }
    }
}

/**
 * A browser script element whose tags are written by AMPscript: the indexes
 * of the two inline expressions in `Document.children` (`close` is `undefined`
 * when no closing expression follows), and whether its body is formatted as
 * JavaScript or kept exactly as written.
 *
 * @typedef {object} ScriptRegion
 * @property {number} open Index of the opening-tag expression.
 * @property {number|undefined} close Index of the closing-tag expression.
 * @property {'format'|'verbatim'} mode How the body is printed.
 */

/**
 * Works out, for each inline expression of the document, whether its constant
 * value is a browser script tag (see `classifyScriptTag`). A recovered parse
 * of broken AMPscript is never evaluated.
 *
 * @param {object} documentNode Parsed Document node.
 * @param {string} text Source text.
 * @returns {Map.<number, string>} Child index → tag kind.
 */
function getScriptTagKinds(documentNode, text) {
    const kinds = new Map();
    for (const [index, child] of documentNode.children.entries()) {
        if (child.type !== 'InlineExpression') {
            continue;
        }
        const value = evaluateConstant(child.expression);
        const kind = value === undefined ? undefined : classifyScriptTag(value);
        if (kind !== undefined && isLosslessParse(child, text)) {
            kinds.set(index, kind);
        }
    }
    return kinds;
}

/**
 * Finds the next placeholder whose expression writes a closing script tag.
 *
 * @param {string} html Document text with placeholders.
 * @param {number} from Index to search from.
 * @param {Map.<number, string>} tagKinds See `getScriptTagKinds`.
 * @returns {{index: number, length: number, child: number}|undefined} Where the
 * placeholder is and which child it stands for.
 */
function findClosingTagExpression(html, from, tagKinds) {
    const placeholderRe = new RegExp(AMPSCRIPT_PH_RE.source, 'g');
    placeholderRe.lastIndex = from;
    let match;
    while ((match = placeholderRe.exec(html)) !== null) {
        const child = Number(match[1]);
        if (tagKinds.get(child) === 'close') {
            return { index: match.index, length: match[0].length, child };
        }
    }
    return;
}

/**
 * Finds the AMPscript nodes that sit inside the body of a `<script>` or
 * `<style>` element. Those bodies are JavaScript / CSS source, so the AMPscript
 * in them must be emitted exactly as written instead of being reformatted.
 * AMPscript script tags never show up here: the parser turns them into Block
 * nodes, so they are placeholders themselves rather than markup.
 *
 * The result is cached on `options`, like the variable map, because both the
 * `embed` path and the plain printer need it.
 *
 * @param {object} documentNode Parsed Document node.
 * @param {object} options Prettier's resolved options.
 * @returns {{verbatim: Set.<number>, quoteHints: Map.<number, string>, regions: ScriptRegion[]}}
 * Child indexes to print verbatim, the quote characters to append to the
 * placeholder of a child inside a string literal (see `collectQuoteHints`),
 * and the browser script elements whose tags are written by AMPscript.
 */
function getRawTextInfo(documentNode, options) {
    if (options.__ampscriptRawTextInfo) {
        return options.__ampscriptRawTextInfo;
    }
    const verbatim = new Set();
    const quoteHints = new Map();
    /**
     * @type {ScriptRegion[]}
     */
    const regions = [];
    options.__ampscriptRawTextInfo = { verbatim, quoteHints, regions };

    const html = documentNode.children
        .map((child, index) =>
            child.type === 'Content' ? child.value : `${AMPSCRIPT_PH}${index}END`,
        )
        .join('');
    const preferredQuote = options.singleQuote ? "'" : '"';
    // A source that already uses the marker attribute could be mistaken for
    // a stand-in element: leave such a document to the existing path.
    const tagKinds = options.originalText.includes(REGION_MARKER)
        ? new Map()
        : getScriptTagKinds(documentNode, options.originalText);

    // Every tag is consumed quote-aware, so tag-like text inside an attribute
    // value belongs to its host tag. Comments are skipped so a commented-out
    // opening tag is not mistaken for a real one. A placeholder matched on its
    // own sits in HTML text: only there can AMPscript write a script tag.
    const tagRe = new RegExp(
        String.raw`<!--|<(\/?)([a-zA-Z][^\s/>]*)(?:[^>"']|"[^"]*"|'[^']*')*>|${AMPSCRIPT_PH}(\d+)END`,
        'g',
    );
    let tag;
    while ((tag = tagRe.exec(html)) !== null) {
        if (tag[3] !== undefined) {
            const open = Number(tag[3]);
            const kind = tagKinds.get(open);
            // `<!-- prettier-ignore -->` keeps the text after it as written anyway.
            if (
                kind === undefined ||
                kind === 'close' ||
                /<!--\s*prettier-ignore\s*-->\s*$/.test(html.slice(0, tag.index))
            ) {
                continue;
            }
            const bodyStart = tagRe.lastIndex;
            const close = findClosingTagExpression(html, bodyStart, tagKinds);
            const body = html.slice(bodyStart, close ? close.index : html.length);
            for (const match of body.matchAll(AMPSCRIPT_PH_RE)) {
                verbatim.add(Number(match[1]));
            }
            // `</script` or `<!--` in the body would end or change the element
            // for the HTML parser (and the browser) before the closing expression.
            const isFormatted =
                kind === 'open' &&
                close !== undefined &&
                options.embeddedLanguageFormatting !== 'off' &&
                !/<\/script|<!--/i.test(body);
            if (isFormatted) {
                collectQuoteHints(body, true, preferredQuote, quoteHints);
            }
            regions.push({
                open,
                close: close?.child,
                mode: isFormatted ? 'format' : 'verbatim',
            });
            if (!close) {
                break;
            }
            tagRe.lastIndex = close.index + close.length;
            continue;
        }
        if (tag[0] === '<!--') {
            const commentEnd = html.indexOf('-->', tagRe.lastIndex);
            if (commentEnd === -1) {
                break;
            }
            tagRe.lastIndex = commentEnd + 3;
            continue;
        }
        const name = tag[2].toLowerCase();
        // Text in a textarea or title element is plain text, never a script.
        if (!tag[1] && (name === 'textarea' || name === 'title')) {
            const endRe = new RegExp(String.raw`</${name}(?=[\s/>])`, 'gi');
            endRe.lastIndex = tagRe.lastIndex;
            const end = endRe.exec(html);
            if (!end) {
                break;
            }
            tagRe.lastIndex = end.index;
            continue;
        }
        if (tag[1] || (name !== 'script' && name !== 'style')) {
            continue;
        }
        const bodyStart = tagRe.lastIndex;
        // Like the HTML parser, treat an unclosed element as running to the end.
        const bodyEnd = findRawTextEnd(html, bodyStart, name);
        const isClose = bodyEnd !== -1;
        const body = html.slice(bodyStart, isClose ? bodyEnd : html.length);
        const placeholders = body.matchAll(AMPSCRIPT_PH_RE);
        for (const match of placeholders) {
            verbatim.add(Number(match[1]));
        }
        collectQuoteHints(body, name === 'script', preferredQuote, quoteHints);
        if (!isClose) {
            break;
        }
        tagRe.lastIndex = bodyEnd;
    }
    return options.__ampscriptRawTextInfo;
}

/**
 * Attribute that marks the `<script>` element standing in for a script region
 * in the HTML handed to Prettier; the region's number follows it.
 */
const REGION_MARKER = 'ampscriptregion';

/**
 * Downgrades a formatted script region to `verbatim` when its body is not
 * valid JavaScript: Prettier would re-indent such a body instead of leaving it
 * as written.
 *
 * @param {ScriptRegion[]} regions Regions of the document (changed in place).
 * @param {string[]} htmlParts Text of each child, placeholders for AMPscript.
 * @param {function(string, object): Promise.<import('prettier').Doc>} textToDocument
 * Prettier's embed callback.
 * @returns {Promise.<void>} Resolves once every region is checked.
 */
async function markUnparseableRegions(regions, htmlParts, textToDocument) {
    for (const region of regions) {
        if (region.mode !== 'format') {
            continue;
        }
        // Prettier parses the body again when it formats the element; this
        // first parse only finds out whether it can.
        try {
            await textToDocument(htmlParts.slice(region.open + 1, region.close).join(''), {
                parser: 'babel',
            });
        } catch {
            region.mode = 'verbatim';
        }
    }
}

/**
 * Puts a marked `<script>` element in place of each script region in the HTML
 * handed to Prettier, so Prettier lays it out like a real one. A formatted
 * region keeps its body, which Prettier formats as JavaScript; a verbatim one
 * gets an empty element, its body is put back as written later.
 *
 * @param {ScriptRegion[]} regions Regions of the document.
 * @param {string[]} htmlParts Text of each child (changed in place).
 * @returns {void}
 */
function writeRegionTags(regions, htmlParts) {
    for (const [number, region] of regions.entries()) {
        const openTag = `<script ${REGION_MARKER}${number}>`;
        if (region.mode === 'format') {
            htmlParts[region.open] = openTag;
            htmlParts[region.close] = '</script>';
            continue;
        }
        htmlParts[region.open] = `${openTag}</script>`;
        const last = region.close ?? htmlParts.length - 1;
        for (let index = region.open + 1; index <= last; index++) {
            htmlParts[index] = '';
        }
    }
}

/**
 * Flattens nested concatenations (plain arrays) and drops empty strings, so
 * the parts of a printed element can be compared one by one. Groups, indents
 * and other commands are kept as they are; the printed result is the same.
 *
 * @param {import('prettier').Doc[]} parts Parts of a concatenation.
 * @returns {import('prettier').Doc[]} The flat parts.
 */
function flattenParts(parts) {
    return parts.flatMap((part) => {
        if (Array.isArray(part)) {
            return flattenParts(part);
        }
        return part === '' ? [] : [part];
    });
}

/**
 * Finds the region number in the opening tag Prettier printed for a marked
 * `<script>` element.
 *
 * @param {import('prettier').Doc} candidate A printed doc.
 * @returns {number|undefined} The region number, when `candidate` is such a tag.
 */
function getRegionNumber(candidate) {
    if (
        candidate?.type !== 'group' ||
        !Array.isArray(candidate.contents) ||
        flattenParts(candidate.contents)[0] !== '<script'
    ) {
        return;
    }
    const markerRe = new RegExp(String.raw`^${REGION_MARKER}(\d+)$`);
    let number;
    prettier.doc.utils.traverseDoc(candidate.contents, (part) => {
        const match = typeof part === 'string' && markerRe.exec(part);
        if (match) {
            number = Number(match[1]);
        }
    });
    return number;
}

/**
 * Swaps the tags of the marked `<script>` elements in Prettier's printed HTML
 * for the AMPscript expressions that write them, and puts the body of a
 * verbatim region back as written.
 *
 * @param {ScriptRegion[]} regions Regions of the document.
 * @param {object[]} children Children of the Document node.
 * @param {string} text Source text.
 * @param {function(number): import('prettier').Doc} printChild Prints one child.
 * @returns {{swapTags: function(import('prettier').Doc): import('prettier').Doc, assertComplete: function(): void}}
 * `swapTags` for `mapDoc`; `assertComplete` throws when an element was not found in
 * the expected shape (for example under `prettier-ignore`).
 */
function createRegionTagMapper(regions, children, text, printChild) {
    const done = new Set();
    return {
        swapTags(printed) {
            if (!Array.isArray(printed)) {
                return printed;
            }
            const document = flattenParts(printed);
            const at = document.findIndex((part) => getRegionNumber(part) !== undefined);
            if (at === -1) {
                return printed;
            }
            const number = getRegionNumber(document[at]);
            // The closing tag comes as `"</script", ">"`, or as one string
            // once Prettier has merged neighbouring strings.
            const closeAt = document.findIndex(
                (part, index) =>
                    index > at &&
                    (part === '</script>' || (part === '</script' && document[index + 1] === '>')),
            );
            if (closeAt === -1) {
                return printed;
            }
            const closeLength = document[closeAt] === '</script>' ? 1 : 2;
            const region = regions[number];
            const opening = { ...document[at], contents: printChild(region.open) };
            const closing = region.close === undefined ? '' : printChild(region.close);
            let body = document.slice(at + 1, closeAt);
            if (region.mode === 'verbatim') {
                // Without a closing expression the body runs to the end; the
                // document's final line break is added by the caller.
                const bodyEnd =
                    region.close === undefined
                        ? text.replace(/\r?\n$/, '').length
                        : children[region.close].start;
                body = [
                    prettier.doc.utils.replaceEndOfLine(
                        text.slice(children[region.open].end, bodyEnd),
                    ),
                ];
            }
            done.add(number);
            return [
                ...document.slice(0, at),
                opening,
                ...body,
                closing,
                ...document.slice(closeAt + closeLength),
            ];
        },
        assertComplete() {
            if (done.size !== regions.length) {
                throw new Error('script region not found in the printed HTML');
            }
        },
    };
}

// ── Languages ────────────────────────────────────────────────────────────────

export const languages = [
    {
        name: 'AMPscript',
        parsers: ['ampscript-parse'],
        extensions: ['.ampscript', '.amp'],
        vscodeLanguageIds: ['ampscript'],
    },
    {
        name: 'SFMC (AMPscript / SSJS)',
        parsers: ['ampscript-parse'],
        extensions: ['.html'],
        vscodeLanguageIds: ['sfmc'],
    },
    {
        name: 'Handlebars (MCN)',
        parsers: ['ampscript-parse'],
        extensions: ['.hbs'],
        vscodeLanguageIds: ['handlebars'],
    },
    {
        name: 'SSJS',
        parsers: ['babel'],
        extensions: ['.ssjs'],
        vscodeLanguageIds: ['ssjs'],
    },
    {
        name: 'SQL',
        parsers: ['sql'],
        extensions: ['.sql'],
        vscodeLanguageIds: ['sql'],
        linguistLanguageId: 333,
    },
];

// ── Parsers ──────────────────────────────────────────────────────────────────

const PRAGMA_RE = /^\s*\/\*\*?\s*@(?:format|prettier)\s*\*\//;

export const parsers = {
    // sql-formatter works on raw text, so the "AST" is the source string itself.
    // Pragma insertion/detection, range formatting and cursor tracking are
    // intentionally unsupported for SQL.
    sql: {
        parse: (text) => text,
        astFormat: 'sql',
        locStart: () => -1,
        locEnd: () => -1,
    },
    'ampscript-parse': {
        parse(text) {
            return parse(text);
        },
        astFormat: 'ampscript-ast',
        locStart(node) {
            return node.start;
        },
        locEnd(node) {
            return node.end;
        },
        hasPragma(text) {
            const blockOpen = text.indexOf('%%[');
            if (blockOpen !== -1) {
                const blockClose = text.indexOf(']%%', blockOpen);
                if (blockClose !== -1) {
                    const blockContent = text.slice(blockOpen + 3, blockClose);
                    if (PRAGMA_RE.test(blockContent)) {
                        return true;
                    }
                }
            }
            return PRAGMA_RE.test(text);
        },
    },
};

// ── Printers ─────────────────────────────────────────────────────────────────

export const printers = {
    sql: {
        /**
         * Format raw SQL text via sql-formatter, fixed to the Transact-SQL
         * dialect. The "AST" is the source string itself (see `parsers.sql`),
         * so `path.node` is the text. A trailing newline is appended to match
         * the previous prettier-plugin-sql behavior.
         *
         * @param {import('prettier').AstPath} path Prettier path; `path.node` is the raw SQL text.
         * @param {Record<string, unknown>} options Prettier's resolved options.
         * @returns {string} Formatted SQL with a trailing newline.
         */
        print(path, options) {
            const text = path.node;
            return (
                formatDialect(text, {
                    dialect: transactsql,
                    ...pickSqlFormatterOptions(options),
                }) + '\n'
            );
        },
    },
    estree: prettierEstreePrinters.estree,
    'ampscript-ast': {
        print(path, options, print) {
            const node = path.node;

            if (node.type === 'Document' && !options.__ampscriptVariableMap) {
                options.__ampscriptVariableMap = collectVariableMap(node);
            }

            // AMPscript inside a `<script>` / `<style>` body is part of JavaScript
            // or CSS source (often a string literal): emit the original text
            // untouched. Decided here rather than in `embed` so it also holds
            // when the HTML cannot be parsed and `embed` falls back to `print`.
            const parent = path.parent;
            if (
                parent?.type === 'Document' &&
                getRawTextInfo(parent, options).verbatim.has(path.index)
            ) {
                return prettier.doc.utils.replaceEndOfLine(
                    options.originalText.slice(node.start, node.end),
                );
            }

            // The parser recovers from syntax errors silently; printing such a
            // tree would rewrite the code (invented `)`, `then`, closing quote,
            // dropped tokens). Broken AMPscript is emitted exactly as written.
            if (
                parent?.type === 'Document' &&
                (node.type === 'Block' || node.type === 'InlineExpression') &&
                !isLosslessParse(node, options.originalText)
            ) {
                return prettier.doc.utils.replaceEndOfLine(
                    options.originalText.slice(node.start, node.end),
                );
            }

            return printAmpscriptNode(path, options, print);
        },

        embed(path, options) {
            const node = path.node;
            if (node.type !== 'Document') {
                return;
            }

            const hasHtml = node.children.some(
                (c) => c.type === 'Content' && /<[a-zA-Z!/]/.test(c.value),
            );
            // Pure `.hbs` documents may contain no HTML tags at all — still run
            // the embed path so `{{…}}` mustaches are normalized.
            const hasHandlebars = node.children.some(
                (c) => c.type === 'Content' && c.value.includes('{{'),
            );
            const hasScriptRegion = getRawTextInfo(node, options).regions.length > 0;
            if (!hasHtml && !hasHandlebars && !hasScriptRegion) {
                return;
            }

            return async (textToDocument, print) => {
                if (!options.__ampscriptVariableMap) {
                    options.__ampscriptVariableMap = collectVariableMap(node);
                }

                // Placeholders of AMPscript inside a JavaScript / CSS string
                // literal carry extra quote characters (see `getRawTextInfo`).
                const PH = AMPSCRIPT_PH;
                const { quoteHints, regions } = getRawTextInfo(node, options);
                const htmlParts = node.children.map((child, index) =>
                    child.type === 'Content'
                        ? child.value
                        : `${PH}${index}${quoteHints.get(index) ?? ''}END`,
                );
                await markUnparseableRegions(regions, htmlParts, textToDocument);
                writeRegionTags(regions, htmlParts);

                // Shield MCN Handlebars {{…}} from the HTML parser (which would
                // otherwise collapse whitespace inside string literals). The
                // mustache text is normalized (whitespace, helper casing, and
                // optional padding) during extraction.
                const { html, tokens: handlebarsTokens } = extractHandlebarsRegions(
                    htmlParts.join(''),
                    {
                        spacing: options.handlebarsSpacing === true,
                        helperCase: options.handlebarsHelperCase || 'lower-camel',
                    },
                );

                let htmlDocument;
                try {
                    htmlDocument = await textToDocument(html, { parser: 'html' });
                } catch {
                    return;
                }

                const re = new RegExp(
                    String.raw`(?:${PH}(\d+)(?:\\?['"])*END|${HANDLEBARS_PH}(\d+)END)`,
                    'g',
                );
                const regionTags = createRegionTagMapper(
                    regions,
                    node.children,
                    options.originalText,
                    (index) => print(['children', index]),
                );
                let mapped;
                try {
                    mapped = prettier.doc.utils.mapDoc(htmlDocument, (d) => {
                        if (typeof d !== 'string') {
                            return regionTags.swapTags(dropAddedSemicolon(d));
                        }
                        if (!d.includes(PH) && !d.includes(HANDLEBARS_PH)) {
                            return d;
                        }
                        return dropAddedSemicolon(replacePlaceholders(d));
                    });
                    regionTags.assertComplete();
                } catch {
                    // The printed HTML did not have the expected shape: fall
                    // back to the plain printer, which keeps the body as written.
                    return;
                }
                // Prettier's HTML printer ends a document with a line break; the
                // embed loses it. Keep it when the source has one: without it
                // Prettier reads the last line of text differently on the next run.
                return options.originalText.endsWith('\n')
                    ? [mapped, prettier.doc.builders.hardline]
                    : mapped;

                /**
                 * A placeholder that stands alone as a JavaScript statement gets
                 * a `;` from Prettier. Drop it when the source has none after
                 * the AMPscript, so `%%[ set @x = 1 ]%%` does not become
                 * `%%[ set @x = 1 ]%%;`.
                 *
                 * @param {import('prettier').Doc} d A printed doc.
                 * @returns {import('prettier').Doc} The doc, without an added `;`.
                 */
                function dropAddedSemicolon(d) {
                    if (!Array.isArray(d)) {
                        return d;
                    }
                    const parts = flattenParts(d);
                    const child = parts[0]?.label?.ampscriptChild;
                    if (child === undefined || parts.length !== 2 || parts[1] !== ';') {
                        return d;
                    }
                    const after = options.originalText.slice(node.children[child].end);
                    // Also a `;` at the start of a later line: the guard before a
                    // line that begins with `[`, `(` or a backtick.
                    return /^\s*;/.test(after) ? d : parts[0];
                }

                /**
                 * Replaces the placeholders in one printed string.
                 *
                 * @param {string} d Printed string containing placeholders.
                 * @returns {import('prettier').Doc} The string with AMPscript and Handlebars.
                 */
                function replacePlaceholders(d) {
                    const parts = [];
                    let last = 0;
                    let m;
                    re.lastIndex = 0;
                    while ((m = re.exec(d)) !== null) {
                        if (m.index > last) {
                            parts.push(d.slice(last, m.index));
                        }
                        if (m[1] === undefined) {
                            parts.push(handlebarsTokens[Number(m[2])]);
                        } else {
                            const child = Number(m[1]);
                            parts.push(
                                prettier.doc.builders.label(
                                    { ampscriptChild: child },
                                    print(['children', child]),
                                ),
                            );
                        }
                        last = m.index + m[0].length;
                    }
                    if (last < d.length) {
                        parts.push(d.slice(last));
                    }
                    return parts.length === 1 ? parts[0] : parts;
                }
            };
        },

        insertPragma(text) {
            return '%%[ /** @format */ ]%%\n' + text;
        },

        canAttachComment(node) {
            return node.type && node.type !== 'Comment' && node.type !== 'Content';
        },

        isBlockComment(comment) {
            return comment.type === 'Comment';
        },

        printComment(path) {
            const comment = path.node;
            if (comment.type === 'Comment') {
                return comment.value;
            }
            return '';
        },

        hasPrettierIgnore(path) {
            return path.node && path.node.prettierIgnore === true;
        },

        getVisitorKeys(node) {
            switch (node.type) {
                case 'Document': {
                    return ['children'];
                }
                case 'Block': {
                    return ['statements'];
                }
                case 'InlineExpression': {
                    return ['expression'];
                }
                case 'IfStatement': {
                    return ['condition', 'consequent', 'alternates'];
                }
                case 'ElseIfClause': {
                    return ['condition', 'body'];
                }
                case 'ElseClause': {
                    return ['body'];
                }
                case 'ForStatement': {
                    return ['counter', 'startExpr', 'endExpr', 'body'];
                }
                case 'SetStatement': {
                    return ['target', 'value'];
                }
                case 'VarDeclaration': {
                    return ['variables'];
                }
                case 'ExpressionStatement': {
                    return ['expression'];
                }
                case 'FunctionCall': {
                    return ['arguments'];
                }
                case 'BinaryExpression': {
                    return ['left', 'right'];
                }
                case 'UnaryExpression': {
                    return ['argument'];
                }
                case 'ParenExpression': {
                    return ['expression'];
                }
                default: {
                    return [];
                }
            }
        },
    },
};

// ── Options ──────────────────────────────────────────────────────────────────

const sfmcOptions = {
    ampscriptSpacing: {
        type: 'boolean',
        category: 'AMPscript',
        default: true,
        description:
            'Enforce consistent spacing around operators and inside inline expressions. ' +
            'When true, prints `%%= v(@name) =%%` instead of `%%=v(@name)=%%`.',
    },
    ampscriptEnforceVariableCasing: {
        type: 'boolean',
        category: 'AMPscript',
        default: true,
        description:
            'Enforce consistent casing for AMPscript variables. ' +
            'When true, all occurrences of a variable will use the casing from ' +
            'its first appearance in the file.',
    },
    ampscriptRemoveUnnecessaryBrackets: {
        type: 'boolean',
        category: 'AMPscript',
        default: true,
        description:
            'Automatically remove parentheses where they are not needed. ' +
            'For example, `(@name)` becomes `@name` when the parens add no grouping value. ' +
            'When false, unnecessary brackets are preserved as-is.',
    },
    ampscriptQuoteStyle: {
        type: 'choice',
        category: 'AMPscript',
        default: 'single',
        choices: [
            {
                value: 'double',
                description: 'Use double quotes for strings: "value"',
            },
            {
                value: 'single',
                description: "Use single quotes for strings: 'value'",
            },
        ],
        description: 'Select whether strings should be wrapped in single or double quotes.',
    },
    ampscriptKeywordCase: {
        type: 'choice',
        category: 'AMPscript',
        default: 'lower',
        choices: [
            { value: 'lower', description: 'Lowercase keywords: if, set, var, for' },
            { value: 'upper', description: 'Uppercase keywords: IF, SET, VAR, FOR' },
            { value: 'preserve', description: 'Keep original keyword casing' },
        ],
        description: 'Control the casing of AMPscript keywords (if, else, set, var, for, etc.).',
    },
    ampscriptFunctionCase: {
        type: 'choice',
        category: 'AMPscript',
        default: 'upper-camel',
        choices: [
            {
                value: 'upper-camel',
                description: 'Canonical PascalCase: Lookup, ContentBlockByKey',
            },
            {
                value: 'lower-camel',
                description: 'camelCase: lookup, contentBlockByKey',
            },
            { value: 'upper', description: 'UPPERCASE: LOOKUP, CONTENTBLOCKBYKEY' },
            { value: 'lower', description: 'lowercase: lookup, contentblockbykey' },
            { value: 'preserve', description: 'Keep original function casing' },
        ],
        description:
            'Control the casing of AMPscript function names. ' +
            '"upper-camel" uses the canonical PascalCase form of each function name.',
    },
    ampscriptBlockLineBreaks: {
        type: 'boolean',
        category: 'AMPscript',
        default: false,
        description:
            'When true, insert line breaks before and after %%[ ... ]%% blocks only when the ' +
            'opening/closing delimiters are not already at a line boundary in the source. ' +
            'Inline expressions (%%= ... =%%) are never affected. ' +
            'Default is false to avoid surprising line breaks in SMS and similar contexts.',
    },
    ampscriptVarDeclarationStyle: {
        type: 'choice',
        category: 'AMPscript',
        default: 'multi-line',
        choices: [
            {
                value: 'auto',
                description:
                    'Let Prettier decide based on printWidth: single line when it fits, otherwise break after each comma.',
            },
            {
                value: 'single-line',
                description: 'Always place all variables on one line: var @a, @b, @c',
            },
            {
                value: 'multi-line',
                description:
                    'Always break after each comma: one `var` keyword, variables listed on separate lines.',
            },
        ],
        description: 'Control how var declarations with multiple variables are formatted.',
    },
    handlebarsSpacing: {
        type: 'boolean',
        category: 'Handlebars',
        default: false,
        description:
            'Pad the inside of Marketing Cloud Next `{{…}}` expressions. ' +
            'When true, simple mustaches and triple-stache get one space of padding ' +
            '(`{{ foo bar }}`, `{{{ raw }}}`); sigil mustaches (`{{#each}}`, `{{/each}}`, ' +
            '`{{^x}}`, `{{>p}}`, `{{&x}}`) always stay tight. When false (default), all ' +
            'mustaches are tight. Internal runs of whitespace collapse to a single space ' +
            'either way, and string literals are preserved.',
    },
    handlebarsHelperCase: {
        type: 'choice',
        category: 'Handlebars',
        default: 'lower-camel',
        choices: [
            {
                value: 'upper-camel',
                description: 'Canonical PascalCase: FormatDate, TruncateWords',
            },
            {
                value: 'lower-camel',
                description: 'camelCase: formatDate, truncateWords',
            },
            { value: 'upper', description: 'UPPERCASE: FORMATDATE, TRUNCATEWORDS' },
            { value: 'lower', description: 'lowercase: formatdate, truncatewords' },
            { value: 'preserve', description: 'Keep original helper casing' },
        ],
        description:
            'Control the casing of Marketing Cloud Next Handlebars helper names. ' +
            'Only names found in the handlebars-data catalog are recased, at the ' +
            'mustache head, block open/close, and subexpression heads. Unknown paths ' +
            '(e.g. `firstName`, `item.title`) are always preserved.',
    },
};

export const options = {
    ...buildSqlOptions(),
    ...sfmcOptions,
};

// ── Default Options ──────────────────────────────────────────────────────────

export const defaultOptions = {
    useTabs: false,
    tabWidth: 4,
    printWidth: 100,
    singleQuote: true,
    trailingComma: 'none',
};
