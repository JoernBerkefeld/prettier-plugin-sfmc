/**
 * Browser `<script>` tags written by AMPscript.
 *
 * Content Builder removes a literal `<script>` element from a content block,
 * so pages write the tags at render time instead:
 * `%%=Concat("<", "script>")=%%` … JavaScript … `%%=Concat("<", "/script>")=%%`.
 * The helpers here compute the constant value of such an inline expression and
 * tell whether it is an opening or closing browser script tag, so the text in
 * between can be formatted as the body of a script element.
 */

/**
 * Computes the value of an AMPscript expression that is fully constant: a
 * string literal, or `Concat(...)` (any case) of constant parts, nested
 * `Concat` included.
 *
 * @param {object|null|undefined} node Expression node.
 * @returns {string|undefined} The value, or `undefined` when it is not constant.
 */
export function evaluateConstant(node) {
    if (!node) {
        return;
    }
    if (node.type === 'StringLiteral') {
        return node.value;
    }
    if (node.type === 'FunctionCall' && node.name.toLowerCase() === 'concat') {
        let value = '';
        for (const argument of node.arguments) {
            const part = evaluateConstant(argument);
            if (part === undefined) {
                return;
            }
            value += part;
        }
        return value;
    }
}

const OPEN_TAG_RE =
    /^<script((?:\s+[^\s"'=<>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*>$/i;
const ATTRIBUTE_RE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const CLOSE_TAG_RE = /^<\/script\s*>$/i;
const TAG_START_RE = /^\s*<\s*\/?\s*script/i;
const JS_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);

/**
 * Tells what a constant value means as a browser script tag.
 *
 * - `open`: an opening tag whose body is JavaScript (no `type`, or a JavaScript type).
 * - `openOther`: an opening tag of another type (`type="text/x-template"`); its
 *   body is kept as written.
 * - `close`: a closing tag.
 * - `unclear`: starts like a script tag but is not a clean one; the text after
 *   it is kept as written.
 * - `undefined`: anything else, including a server-side tag (`runat=server`).
 *
 * @param {string} value Constant value of an inline expression.
 * @returns {'open'|'openOther'|'close'|'unclear'|undefined} Its meaning.
 */
export function classifyScriptTag(value) {
    if (CLOSE_TAG_RE.test(value)) {
        return 'close';
    }
    const open = OPEN_TAG_RE.exec(value);
    if (!open) {
        return TAG_START_RE.test(value) ? 'unclear' : undefined;
    }
    let type = '';
    const attributes = open[1].matchAll(ATTRIBUTE_RE);
    for (const attribute of attributes) {
        const name = attribute[1].toLowerCase();
        const attributeValue = (attribute[2] ?? attribute[3] ?? attribute[4] ?? '').trim();
        if (name === 'runat' && attributeValue.toLowerCase() === 'server') {
            return;
        }
        if (name === 'type') {
            type = attributeValue.toLowerCase();
        }
    }
    return JS_TYPES.has(type) ? 'open' : 'openOther';
}
