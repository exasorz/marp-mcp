/** Validate untrusted Markdown before rendering, then validate the final HTML
 * before publishing it. Use only trusted Marp themes, plugins and options.
 * This is a conservative filter, not a browser sandbox or a sanitizer. */
import { createHash } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { parse, parseFragment } from 'parse5';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { isMap, parseDocument } from 'yaml';
const markdownParser = new MarkdownIt({ html: true });
export class ContentValidationError extends Error {
    reason;
    details;
    code = 'UNSAFE_STANDALONE_CONTENT';
    constructor(reason, details) {
        super(`Unsafe standalone content: ${reason}${details ? `\nDetails: ${details}` : ''}`);
        this.reason = reason;
        this.details = details;
        this.name = 'ContentValidationError';
    }
}
function reject(reason, details) {
    throw new ContentValidationError(reason, details);
}
function addErrorDetails(error, details) {
    if (error instanceof ContentValidationError) {
        throw new ContentValidationError(error.reason, [error.details, details].filter(Boolean).join(' | '));
    }
    throw error;
}
export function getValidationHint(reason) {
    if (reason === 'external HTML resource: src')
        return 'Only HTTP(S) image URLs in Markdown images and HTML img src can be processed through imgproxy; remove other external resources.';
    if (/resource|image/i.test(reason))
        return 'Use a supported data URI or remove the external resource; ordinary hyperlinks are allowed.';
    if (/script|event|active|HTML element|attribute/i.test(reason))
        return 'Remove scripts, event-handler attributes, or unsupported active HTML elements.';
    if (/CSS|style|directive|ambiguous/i.test(reason))
        return 'Simplify the CSS/directive to static declarations without nested rules, at-rules, or external URLs.';
    if (/front matter|YAML/i.test(reason))
        return 'Check that the front matter is valid YAML and contains supported Marp directives.';
    return 'Review the reported content and remove or correct the construct that triggered validation.';
}
// Only inert raster formats are accepted; SVG and HTML data can contain active content.
function safeResource(value) {
    return /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}$/i.test(value.trim());
}
function safeLink(value) {
    const normalized = value.replace(/[\u0000-\u0020\u007f-\u009f]/g, '');
    if (normalized.startsWith('//') || normalized.startsWith('\\\\'))
        return true;
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(normalized);
    return !scheme || /^(?:https?|mailto|tel)$/i.test(scheme[1]);
}
function unescapeCss(text) {
    return text.replace(/\\(?:([0-9a-f]{1,6})\s?|([^\r\n\f0-9a-f]))/gi, (_match, hex, char) => {
        if (hex) {
            const point = parseInt(hex, 16);
            return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '\ufffd';
        }
        return char ?? '';
    });
}
const marpIconHashes = new Set([
    '6318d5c6bf3a0a0345211e0976949c9760050588c10c692acf386385a9846233',
    'c4da79b66dd5b3691512516fdc21e52843fa4969cb487ee5f7d540309fcd2c85',
    'e53a0d3700697db582b313a7905b4a1813e90b8fa2535c7218d8eae8bf304494',
]);
const marpScriptHash = 'fbb43923ad5ef1bb63fc9ec939d244c3afc717f4fba3016170e5aeca02b65b88';
function sha256(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
function checkCssValue(value, marp = false, property = '', allowDataImages = true) {
    // Normalize CSS escapes before parsing so escaped function names and protocols
    // are inspected. Reject comments and malformed escapes rather than guess how
    // the browser tokenizes them.
    if (/\/\*|\\(?:\r|\n|\f|$)/.test(value))
        reject('ambiguous CSS value');
    const decoded = unescapeCss(value);
    const parsed = valueParser(decoded);
    parsed.walk(node => {
        if (node.type === 'comment' || (node.type === 'string' && node.unclosed) || (node.type === 'function' && node.unclosed))
            reject('malformed CSS value');
        if (node.type !== 'function')
            return;
        const name = node.value.toLowerCase();
        if (name === 'url') {
            const body = valueParser.stringify(node.nodes).trim();
            const url = /^(?:"([^"]*)"|'([^']*)')$/.exec(body);
            const resource = url ? url[1] ?? url[2] : body;
            if (!(allowDataImages && safeResource(resource)) && !(marp && marpIconHashes.has(sha256(resource))))
                reject('external CSS resource');
            return false;
        }
        // attr() may resolve a URL dynamically, so allow only Marp's fixed text use.
        if (name === 'attr' && marp && property.toLowerCase() === 'content' && valueParser.stringify(node.nodes).trim() === 'data-marpit-pagination')
            return false;
        // image-set and related functions can fetch via bare strings, not only url().
        if (['image-set', '-webkit-image-set', 'image', 'cross-fade', '-webkit-cross-fade', 'element', 'expression', 'src', 'attr', 'paint'].includes(name))
            reject('unsupported CSS function');
    });
}
function validateCss(css, inline = false, marp = false, allowDataImages = true, allowDefaultImport = false) {
    try {
        const root = postcss.parse(inline ? `x{${css}}` : css);
        if (inline && (root.nodes.length !== 1 || root.first?.type !== 'rule' || root.first.selector !== 'x' || root.first.nodes?.some(node => node.type === 'rule' || node.type === 'atrule'))) {
            reject('ambiguous inline CSS', `Inline style contains unsupported nested rules or at-rules: "${css.slice(0, 200)}".`);
        }
        root.walk(node => {
            if (node.type === 'atrule') {
                const name = node.name.toLowerCase();
                const importsBuiltinDefault = allowDefaultImport && !inline && name === 'import' && node.parent?.type === 'root' && !node.nodes && /^(?:"default"|'default')$/.test(node.params.trim());
                if (!importsBuiltinDefault && (!marp || inline || !['charset', 'media', 'supports', 'page', 'keyframes', '-webkit-keyframes'].includes(name) || (name !== 'charset' && !node.nodes) || (name === 'charset' && node.nodes) || /\\|\/\*/.test(node.params)))
                    reject('unsupported CSS at-rule', `Rejected @${name} ${node.params.slice(0, 160)}.`);
                if (name === 'charset' && node.params !== '"UTF-8"')
                    reject('unsupported CSS encoding');
                if (name !== 'charset')
                    checkCssValue(node.params, true);
            }
            if (node.type === 'rule') {
                const selector = marp ? node.selector.replace(/\[\\20 root\]/g, '') : node.selector;
                if (/\\|\/\*/.test(selector))
                    reject('ambiguous CSS selector');
            }
        });
        root.walkDecls(decl => {
            try {
                if (/\\|\/\*/.test(decl.prop) || /^(?:behavior|-moz-binding)$/i.test(decl.prop))
                    reject('unsupported CSS property');
                checkCssValue(decl.value, marp, decl.prop, allowDataImages);
            }
            catch (error) {
                addErrorDetails(error, `CSS property "${decl.prop}" has rejected value "${decl.value.slice(0, 160)}".`);
            }
        });
    }
    catch (error) {
        if (error instanceof ContentValidationError)
            throw error;
        reject('invalid CSS', error instanceof Error ? error.message : String(error));
    }
}
export function validateThemeCss(css) {
    validateCss(css, false, true, true, true);
    const names = [];
    postcss.parse(css).walkComments(comment => {
        comment.text.replace(/^[*!\s]*@theme\s+(.+)$/gim, (_match, name) => {
            names.push(name.trim());
            return _match;
        });
    });
    if (names.length !== 1 || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(names[0])) {
        throw new Error('Theme CSS must contain exactly one @theme name using letters, digits, underscores or hyphens.');
    }
    return names[0];
}
const forbiddenTags = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'link', 'meta', 'form', 'input', 'button', 'textarea', 'select', 'option', 'portal', 'video', 'audio', 'source', 'track', 'picture', 'svg', 'math', 'template', 'noscript']);
const allowedTags = new Set(['html', 'head', 'body', 'title', 'style', 'main', 'article', 'section', 'nav', 'aside', 'header', 'footer', 'address', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'code', 'em', 'strong', 'b', 'i', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup', 'br', 'hr', 'a', 'img', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col', 'details', 'summary', 'kbd', 'samp', 'var', 'abbr', 'time', 'q', 'dfn', 'bdi', 'bdo', 'ruby', 'rt', 'rp', 'wbr', 's']);
const resourceAttributes = new Set(['src', 'srcset', 'imagesrcset', 'poster', 'background', 'data', 'codebase', 'archive', 'manifest', 'action', 'formaction', 'ping', 'cite', 'longdesc', 'usemap', 'profile', 'icon', 'lowsrc', 'dynsrc', 'attributionsrc']);
function validateHtml(html, fragment, options = {}, marp = false, allowDataImages = true) {
    const errors = [];
    const config = { sourceCodeLocationInfo: true, onParseError: (error) => errors.push(error.code) };
    const tree = fragment ? parseFragment(html, config) : parse(html, config);
    if (errors.some(code => code !== 'missing-doctype'))
        reject('malformed HTML');
    const trusted = options.trustedElements ?? [];
    if (!Array.isArray(trusted) || trusted.some(item => typeof item !== 'string' || !/^<(?:script|style)(?:\s[^>]*)?>[\s\S]*<\/(?:script|style)>$/i.test(item)))
        reject('invalid trusted element');
    let scriptCount = 0;
    function visit(node) {
        if ('tagName' in node) {
            const element = node;
            const tag = element.tagName.toLowerCase();
            const location = element.sourceCodeLocation;
            const original = location && html.slice(location.startOffset, location.endOffset);
            if (marp && element.namespaceURI === 'http://www.w3.org/1999/xhtml' && tag !== 'html' && tag !== 'head' && tag !== 'body' && tag !== 'script' && tag !== 'meta' && tag !== 'style' && tag !== 'title') {
                let ancestor = element.parentNode;
                while (ancestor && (!('tagName' in ancestor) || ancestor.tagName !== 'foreignObject' || ancestor.namespaceURI !== 'http://www.w3.org/2000/svg'))
                    ancestor = 'parentNode' in ancestor ? ancestor.parentNode : null;
                if (!ancestor)
                    reject('HTML content outside slide');
            }
            if (marp && tag === 'style') {
                const parent = element.parentNode;
                if (!parent || !('tagName' in parent) || parent.tagName !== 'head' || parent.namespaceURI !== 'http://www.w3.org/1999/xhtml')
                    reject('style outside document head');
                if (element.attrs.length > 1 || element.attrs.some(attr => !['data-marpit-css', 'data-marpit-theme', 'media'].includes(attr.name.toLowerCase())))
                    reject('unsupported style attribute');
            }
            if (marp && tag === 'script') {
                const parent = element.parentNode;
                if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !parent || !('tagName' in parent) || parent.tagName !== 'foreignObject' || parent.namespaceURI !== 'http://www.w3.org/2000/svg' || element.attrs.length !== 0 || !original || sha256(original) !== marpScriptHash || ++scriptCount > 1)
                    reject('unrecognized Marp script');
                return;
            }
            if (!marp && (tag === 'script' || tag === 'style') && original && trusted.includes(original))
                return;
            if (marp && tag === 'meta' && element.namespaceURI === 'http://www.w3.org/1999/xhtml') {
                const attrs = Object.fromEntries(element.attrs.map(attr => [attr.name.toLowerCase(), attr.value]));
                const names = Object.keys(attrs);
                if (names.length === 1 && names[0] === 'charset' && attrs.charset.toLowerCase() === 'utf-8')
                    return;
                if (names.length === 2 && 'content' in attrs && ((attrs['http-equiv']?.toLowerCase() === 'x-ua-compatible' && attrs.content.toLowerCase() === 'ie=edge') || (attrs.name && ['viewport', 'apple-mobile-web-app-capable', 'twitter:card'].includes(attrs.name.toLowerCase())) || (attrs.property && ['og:title', 'og:type'].includes(attrs.property.toLowerCase()))))
                    return;
                reject('unsupported meta element');
            }
            if (marp && element.namespaceURI === 'http://www.w3.org/2000/svg') {
                const svgAttrs = tag === 'svg' ? new Set(['data-marpit-svg', 'viewbox']) : tag === 'foreignobject' ? new Set(['width', 'height', 'data-marpit-advanced-background']) : undefined;
                const parent = element.parentNode;
                if (!svgAttrs || !parent || !('tagName' in parent) || (tag === 'svg' ? parent.tagName !== 'body' : parent.tagName !== 'svg' || parent.namespaceURI !== 'http://www.w3.org/2000/svg') || element.attrs.some(attr => attr.namespace || !svgAttrs.has(attr.name.toLowerCase())))
                    reject('unsupported SVG element or attribute');
                if (tag === 'svg' && !element.attrs.some(attr => attr.name === 'data-marpit-svg'))
                    reject('unrecognized SVG');
            }
            else if (forbiddenTags.has(tag) || !allowedTags.has(tag) || element.namespaceURI !== 'http://www.w3.org/1999/xhtml')
                reject(`unsupported HTML element: ${tag}`);
            for (const attr of element.attrs) {
                const name = attr.name.toLowerCase();
                if (attr.namespace || name.startsWith('on') || name === 'srcdoc' || name === 'is' || name === 'http-equiv')
                    reject(`active HTML attribute: ${name}`);
                if (name === 'style')
                    validateCss(attr.value, true, marp, allowDataImages);
                else if (name === 'href') {
                    if (tag !== 'a' || !safeLink(attr.value))
                        reject('unsafe hyperlink');
                }
                else if (resourceAttributes.has(name)) {
                    if (!(tag === 'img' && name === 'src' && allowDataImages && safeResource(attr.value)))
                        reject(`external HTML resource: ${name}`);
                }
            }
            if (tag === 'style') {
                validateCss(element.childNodes.map(child => 'value' in child ? child.value : '').join(''), false, marp, allowDataImages);
            }
        }
        if ('childNodes' in node)
            for (const child of node.childNodes)
                visit(child);
    }
    visit(tree);
}
/** Generic validator. Trusted elements bypass checking: use only audited constants,
 * never values extracted from an untrusted document. Prefer validateMarpHtml for Marp. */
export function validateRenderedHtml(html, options = {}) {
    if (typeof html !== 'string')
        reject('HTML must be a string');
    validateHtml(html, false, options);
}
/**
 * Validate the exact final output from Marp CLI 4.5.1 with --template bare,
 * --no-config-file, --html and a trusted, offline theme. Its known auto-scaling
 * script and one embedded icon are pinned by SHA-256. All CSS is inspected;
 * no stylesheets are trusted wholesale. Built-in default, Gaia, and uncover themes
 * are supported with their pinned embedded icons; custom offline themes are also checked.
 * Bespoke's viewer can dynamically load frames and is deliberately unsupported.
 * Script or embedded-icon changes fail closed; pin and review renderer versions.
 *
 * First validate the original Markdown with validateMarkdown. Then render it
 * without plugins, using built-in themes or validated offline custom themes, read the output, call this function, and
 * publish those same bytes only if it returns. Revalidate after any changes.
 * This is defense in depth, not a sanitizer or a browser/network sandbox.
 */
export function validateMarpHtml(html) {
    if (typeof html !== 'string')
        reject('HTML must be a string');
    validateHtml(html, false, {}, true);
}
function checkDirectiveValue(key, value, allowDataImages) {
    const name = key.replace(/^_/, '').toLowerCase();
    const directiveNames = ['headingdivider', 'style', 'theme', 'lang', 'backgroundcolor', 'backgroundimage', 'backgroundposition', 'backgroundrepeat', 'backgroundsize', 'class', 'color', 'footer', 'header', 'paginate'];
    if (!directiveNames.includes(name))
        return;
    if (typeof value === 'string' && name !== 'style') {
        // Marpit also inserts directive values into CSS custom properties.
        if (/[;{}]/.test(value))
            reject('ambiguous directive value', `Front matter directive "${key}" contains CSS delimiters: "${value.slice(0, 160)}".`);
        try {
            validateCss(`--directive:${value}`, true, false, allowDataImages);
        }
        catch (error) {
            addErrorDetails(error, `Front matter directive "${key}" has rejected value "${value.slice(0, 160)}".`);
        }
    }
    else if (value !== null && value !== undefined && typeof value === 'object' && name !== 'headingdivider') {
        reject('complex directive value');
    }
    if (name === 'style') {
        if (typeof value !== 'string')
            reject('invalid style directive', `Front matter directive "${key}" must be a CSS string.`);
        try {
            validateCss(value, false, false, allowDataImages);
        }
        catch (error) {
            addErrorDetails(error, `Front matter directive "${key}" contains rejected CSS: "${value.slice(0, 200)}".`);
        }
    }
    else if (['backgroundimage', 'backgroundcolor', 'backgroundposition', 'backgroundrepeat', 'backgroundsize', 'color'].includes(name)) {
        if (typeof value !== 'string')
            reject('invalid CSS directive', `Front matter directive "${key}" must be a string.`);
        if (/[;{}]/.test(value))
            reject('invalid CSS directive', `Front matter directive "${key}" contains CSS delimiters: "${value.slice(0, 160)}".`);
        try {
            checkCssValue(value, false, '', allowDataImages);
        }
        catch (error) {
            addErrorDetails(error, `Front matter directive "${key}" has rejected value "${value.slice(0, 160)}".`);
        }
    }
    else if (name === 'header' || name === 'footer') {
        if (typeof value !== 'string')
            reject('invalid Markdown directive');
        validateHtml(markdownParser.renderInline(value), true, {}, false, allowDataImages);
    }
}
function checkDirectives(text, allowDataImages) {
    const doc = parseDocument(text, { uniqueKeys: true });
    if (doc.errors.length || (doc.contents && !isMap(doc.contents)))
        reject('invalid YAML directives');
    if (!doc.contents)
        return;
    const value = doc.toJS({ maxAliasCount: 100 });
    if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value))
            checkDirectiveValue(key, item, allowDataImages);
    }
}
/** Validate untrusted Marp Markdown, including front matter and directives. */
export function validateMarkdown(markdown, allowDataImages = true) {
    if (typeof markdown !== 'string')
        reject('Markdown must be a string');
    const front = /^\uFEFF?---[\t ]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[\t ]*(?:\r?\n|$)/.exec(markdown);
    if (front) {
        checkDirectives(front[1], allowDataImages);
        markdown = markdown.slice(front[0].length);
    }
    else if (/^\uFEFF?---[\t ]*(?:\r|\n)/.test(markdown)) {
        reject('unclosed or unsupported front matter');
    }
    const tokens = markdownParser.parse(markdown, {});
    function inspectTokens(items) {
        for (const token of items) {
            if (token.type === 'html_block' || token.type === 'html_inline') {
                const comments = token.content.matchAll(/<!--[\s\S]*?-->/g);
                for (const comment of comments) {
                    const text = comment[0].slice(4, -3).trim();
                    // Non-directive comments are presenter notes, not YAML.
                    const doc = parseDocument(text, { uniqueKeys: true });
                    if (!doc.errors.length && isMap(doc.contents))
                        checkDirectives(text, allowDataImages);
                    else if (/(?:style|backgroundImage|backgroundColor|backgroundPosition|backgroundRepeat|backgroundSize|color|header|footer)/i.test(text))
                        reject('ambiguous directive comment');
                }
            }
            if (token.children)
                inspectTokens(token.children);
        }
    }
    inspectTokens(tokens);
    validateHtml(markdownParser.renderer.render(tokens, markdownParser.options, {}), true, {}, false, allowDataImages);
}
