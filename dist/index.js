#!/usr/bin/env node
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { parseFragment, serializeOuter } from 'parse5';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { marpCli } from '@marp-team/marp-cli';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isMap, parseDocument } from 'yaml';
import { z } from 'zod';
import { ContentValidationError, getValidationHint, validateMarpHtml, validateMarkdown, validateThemeCss } from './validate.js';
const builtinThemes = ['default', 'gaia', 'uncover'];
const themeNames = new Set(builtinThemes);
const customThemes = new Map();
const themeDirectory = process.env.MARP_THEME_DIR ? path.resolve(process.env.MARP_THEME_DIR) : undefined;
async function loadCustomThemes() {
    if (!themeDirectory)
        return;
    const directoryInfo = await lstat(themeDirectory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())
        throw new Error('MARP_THEME_DIR must identify a real directory.');
    for (const entry of await readdir(themeDirectory, { withFileTypes: true })) {
        if (!entry.name.toLowerCase().endsWith('.css'))
            continue;
        const filename = path.join(themeDirectory, entry.name);
        const info = await lstat(filename);
        if (!info.isFile() || info.isSymbolicLink())
            throw new Error(`Theme CSS must be a regular file: ${entry.name}`);
        if (info.size > 1024 * 1024)
            throw new Error(`Theme CSS exceeds the 1 MiB limit: ${entry.name}`);
        const css = await readFile(filename, 'utf8');
        if (Buffer.byteLength(css, 'utf8') > 1024 * 1024)
            throw new Error(`Theme CSS exceeds the 1 MiB limit: ${entry.name}`);
        const name = validateThemeCss(css);
        if (themeNames.has(name))
            throw new Error(`Theme name is already registered: ${name}`);
        themeNames.add(name);
        customThemes.set(name, css);
    }
}
await loadCustomThemes();
const themeSchema = z.enum([...themeNames]);
const defaultTheme = themeSchema.parse(process.env.MARP_DEFAULT_THEME || 'default');
const outputDirectory = path.resolve(process.env.MARP_OUTPUT_DIR || './output');
const baseUri = process.env.MARP_BASE_URI || undefined;
const metadataName = '.marp-mcp.json';
const metadataVersion = 1;
function parseBaseUri(value) {
    if (!value)
        return undefined;
    if (value.includes('\0'))
        throw new Error('MARP_BASE_URI must not contain a NUL character.');
    if (/^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/.test(value) || (path.posix.isAbsolute(value) && !value.startsWith('//')))
        return value;
    let parsed;
    try {
        parsed = new URL(value);
    }
    catch {
        throw new Error('MARP_BASE_URI must be an HTTP(S) URL or an absolute local/UNC path.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash || parsed.username || parsed.password) {
        throw new Error('MARP_BASE_URI must be an HTTP(S) URL without credentials, query, or fragment, or an absolute local/UNC path.');
    }
    return parsed;
}
const parsedBaseUri = parseBaseUri(baseUri);
function prepareMarkdown(markdown) {
    const match = /^\uFEFF?---[\t ]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[\t ]*(?:\r?\n|$)/.exec(markdown);
    if (!match)
        return `---\nmarp: true\n---\n${markdown}`;
    const document = parseDocument(match[1], { uniqueKeys: true });
    if (document.errors.length || (document.contents && !isMap(document.contents))) {
        throw new Error('Invalid YAML front matter.');
    }
    document.set('marp', true);
    return `---\n${document.toString()}---\n${markdown.slice(match[0].length)}`;
}
function outputFilename(input) {
    let name = input.trim().replace(/\.html$/i, '').replace(/\.{2,}/g, '-').replace(/[\\/<>:"|?*\x00-\x1f\x7f]/g, '-').replace(/[. ]+$/g, '').trim();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
        name = `slide-${name}`;
    if (!name || name === '.')
        name = `slide-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(8).toString('hex')}`;
    name = Array.from(name).slice(0, 180).join('').replace(/[. ]+$/g, '');
    return `${name}.html`;
}
let queue = Promise.resolve();
function serialize(operation) {
    const result = queue.then(operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
}
function validateInputMarkdown(markdown, allowDataImages = true) {
    try {
        validateMarkdown(markdown, allowDataImages);
    }
    catch (error) {
        if (error instanceof ContentValidationError) {
            throw new ContentValidationError(error.reason, [error.details, getValidationHint(error.reason)].filter(Boolean).join('\nSuggested fix: '));
        }
        throw error;
    }
}
function markdownFilename(htmlFilename) {
    return htmlFilename.replace(/\.html$/i, '.md');
}
function isSafeHtmlFilename(filename) {
    return filename.endsWith('.html') && filename.length > 5 && !/[\\/<>:"|?*\x00-\x1f\x7f]/.test(filename) && !/\.{2,}/.test(filename) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename) && !/[. ]\.html$/i.test(filename) && Array.from(filename.slice(0, -5)).length <= 180;
}
const imageLimit = 10 * 1024 * 1024;
const totalImageLimit = 20 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
function imagesEnabled() {
    const value = process.env.MARP_ENABLE_IMAGES;
    if (value === undefined || value === 'false')
        return false;
    if (value === 'true')
        return true;
    throw new Error('MARP_ENABLE_IMAGES must be exactly true or false.');
}
const enableImages = imagesEnabled();
let imageProxy;
function checkedImageUrl(source) {
    let url;
    try {
        url = new URL(source);
    }
    catch {
        throw new Error('Invalid image URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('Image URLs must use HTTP(S) without credentials.');
    return url;
}
function preflightImages(markdown) {
    const images = collectImages(markdown);
    if (enableImages)
        for (const image of images) {
            try {
                checkedImageUrl(image.source);
            }
            catch {
                throw new Error('Image sources must be absolute HTTP(S) URLs without credentials; relative and local image paths are not supported.');
            }
        }
    return images;
}
function safeImageUrl(value) {
    try {
        const url = new URL(value);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.toString();
    }
    catch {
        return '[invalid URL]';
    }
}
function imageProxyConfig() {
    const uri = process.env.MARP_IMAGE_PROXY_URI;
    const key = process.env.MARP_IMAGE_PROXY_KEY;
    const salt = process.env.MARP_IMAGE_PROXY_SALT;
    if (!uri || !key || !salt || !/^(?:[0-9a-f]{2})+$/i.test(key) || !/^(?:[0-9a-f]{2})+$/i.test(salt))
        throw new Error('Image proxy URI and hex-encoded key/salt must be configured.');
    let url;
    try {
        url = new URL(uri);
    }
    catch {
        throw new Error('Invalid image proxy URI.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname))
        throw new Error('Image proxy URI must be an HTTP(S) URL without credentials, query, fragment, or encoded path separators.');
    return { origin: url.origin, prefix: url.pathname.replace(/\/+$/, ''), key: Buffer.from(key, 'hex'), salt: Buffer.from(salt, 'hex') };
}
function collectImages(markdown) {
    const parser = new MarkdownIt({ html: true });
    const imageRule = parser.inline.ruler.getRules('').find(rule => rule.name === 'image');
    if (!imageRule)
        throw new Error('Markdown image parser unavailable.');
    let hasMultilineCodeSpan = false;
    const backtickRule = parser.inline.ruler.getRules('').find(rule => rule.name === 'backtick');
    if (!backtickRule)
        throw new Error('Markdown code parser unavailable.');
    parser.inline.ruler.at('backticks', (state, silent) => {
        const start = state.pos;
        const length = state.tokens.length;
        const matched = backtickRule(state, silent);
        if (matched && !silent && state.src.slice(start, state.pos).includes('\n') && state.tokens.slice(length).some(token => token.type === 'code_inline'))
            hasMultilineCodeSpan = true;
        return matched;
    });
    parser.inline.ruler.at('image', (state, silent) => {
        const start = state.pos;
        const previousLength = state.tokens.length;
        const matched = imageRule(state, silent);
        if (matched && !silent) {
            const token = state.tokens.slice(previousLength).find(item => item.type === 'image');
            if (token) {
                const labelEnd = state.md.helpers.parseLinkLabel(state, start + 1, false);
                token.meta = { ...token.meta, imageSourceRange: { start, end: state.pos, raw: state.src.slice(start, state.pos), altRaw: state.src.slice(start + 2, labelEnd) } };
            }
        }
        return matched;
    });
    const front = /^\uFEFF?---[\t ]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[\t ]*(?:\r?\n|$)/.exec(markdown);
    const body = markdown.slice(front?.[0].length ?? 0);
    // markdown-it normalizes line endings before producing line maps.
    const normalized = body.replace(/\r\n?/g, '\n').replace(/\0/g, '\ufffd');
    const lines = normalized.split('\n');
    const lineOffsets = [];
    let offset = 0;
    for (const line of lines) {
        lineOffsets.push(offset);
        offset += line.length + 1;
    }
    const parseEnv = {};
    const tokens = parser.parse(normalized, parseEnv);
    const occurrences = [];
    const syntaxParser = new MarkdownIt({ html: true });
    syntaxParser.inline.ruler.before('image', 'image_locations', (state, silent) => {
        const start = state.pos;
        const matched = imageRule(state, silent);
        if (matched && !silent && state.env.imageRanges)
            state.env.imageRanges.push({ start, end: state.pos });
        return matched;
    });
    let range = [0, lines.length];
    let cursor = 0;
    for (const block of tokens) {
        if (block.map && block.type !== 'inline') {
            range = [block.map[0], block.map[1]];
            cursor = lineOffsets[range[0]];
        }
        if (block.type !== 'inline' || !block.children)
            continue;
        if (block.map) {
            range = [block.map[0], block.map[1]];
            cursor = lineOffsets[range[0]];
        }
        const endOfRange = range[1] < lineOffsets.length ? lineOffsets[range[1]] : normalized.length;
        const visit = (items) => {
            for (const token of items) {
                if (token.type === 'image') {
                    const source = token.attrGet('src') ?? '';
                    const position = token.meta?.imageSourceRange;
                    if (!position)
                        throw new Error('Unable to locate Markdown image.');
                    let start = -1;
                    const blockStart = lineOffsets[range[0]];
                    const originalBlock = normalized.slice(blockStart, endOfRange);
                    if (originalBlock.startsWith(block.content)) {
                        start = blockStart + position.start;
                    }
                    else if (!block.content.includes('\n') && block.content.length > 0 && !hasMultilineCodeSpan) {
                        const contentStart = normalized.indexOf(block.content, Math.max(blockStart, cursor));
                        if (contentStart >= 0 && contentStart + block.content.length <= endOfRange)
                            start = contentStart + position.start;
                    }
                    if (start < 0 && !position.raw.includes('\n')) {
                        if (hasMultilineCodeSpan)
                            throw new Error('Unable to safely locate Markdown image near a multi-line code span.');
                        const localLineStart = block.content.lastIndexOf('\n', position.start - 1) + 1;
                        const localLineEnd = block.content.indexOf('\n', position.start);
                        const env = { imageRanges: [], references: parseEnv.references };
                        syntaxParser.parseInline(block.content.slice(localLineStart, localLineEnd < 0 ? block.content.length : localLineEnd), env);
                        const ordinal = env.imageRanges.findIndex(item => item.start === position.start - localLineStart);
                        if (ordinal < 0)
                            throw new Error('Unable to safely locate Markdown image in its source block.');
                        start = normalized.indexOf(position.raw, cursor);
                        for (; start >= 0 && start + position.raw.length <= endOfRange; start = normalized.indexOf(position.raw, start + 1)) {
                            const lineStart = normalized.lastIndexOf('\n', start - 1) + 1;
                            const lineEnd = normalized.indexOf('\n', start);
                            const candidateEnv = { imageRanges: [], references: parseEnv.references };
                            syntaxParser.parseInline(normalized.slice(lineStart, lineEnd < 0 ? normalized.length : lineEnd), candidateEnv);
                            if (candidateEnv.imageRanges[ordinal]?.start === start - lineStart)
                                break;
                        }
                    }
                    if (start < 0 || start + position.raw.length > endOfRange)
                        throw new Error('Unable to safely locate Markdown image in its source block.');
                    cursor = start + position.raw.length;
                    occurrences.push({ source, alt: token.content, altRaw: position.altRaw, title: token.attrGet('title'), background: token.content.split(/\s+/).includes('bg'), start, end: cursor });
                }
                else if (token.children)
                    visit(token.children);
            }
        };
        visit(block.children);
    }
    const htmlLocations = new MarkdownIt({ html: true });
    htmlLocations.inline.ruler.before('html_inline', 'record_html_inline', (state, silent) => {
        const rule = state.md.inline.ruler.getRules('').find(item => item.name === 'html_inline');
        if (!rule)
            throw new Error('HTML parser unavailable.');
        const start = state.pos;
        const matched = rule(state, silent);
        if (matched && !silent && state.env.htmlRanges)
            state.env.htmlRanges.push({ start, end: state.pos });
        return matched;
    });
    const addHtml = (source, offset) => {
        if (!/<img(?:\s|\/?>)/i.test(source))
            return;
        const errors = [];
        const fragment = parseFragment(source, { sourceCodeLocationInfo: true, onParseError: error => errors.push(error.code) });
        if (errors.length)
            throw new Error('Malformed HTML image.');
        const visitNode = (node) => {
            if ('tagName' in node && node.tagName === 'img') {
                const location = node.sourceCodeLocation;
                if (!location)
                    throw new Error('Unable to locate HTML image.');
                const src = node.attrs.find(attr => attr.name === 'src')?.value ?? '';
                const html = source.slice(location.startOffset, location.endOffset);
                const safeFragment = parseFragment(html);
                const safeElement = safeFragment.childNodes[0];
                if (!safeElement || !('attrs' in safeElement))
                    throw new Error('Malformed HTML image.');
                const safeSrc = safeElement.attrs.find(attr => attr.name === 'src');
                if (safeSrc)
                    safeSrc.value = 'data:image/png;base64,AA==';
                validateInputMarkdown(`# Image validation\n\n${serializeOuter(safeElement)}`);
                occurrences.push({ source: src, alt: node.attrs.find(attr => attr.name === 'alt')?.value ?? '', altRaw: '', title: null, background: false, start: offset + location.startOffset, end: offset + location.endOffset, html });
            }
            if ('childNodes' in node)
                for (const child of node.childNodes)
                    visitNode(child);
        };
        visitNode(fragment);
    };
    for (const block of tokens) {
        if (block.type === 'html_block' && block.map) {
            const start = lineOffsets[block.map[0]];
            if (normalized.slice(start, start + block.content.length) !== block.content) {
                if (/<img(?:\s|\/?>)/i.test(block.content))
                    throw new Error('Unable to safely locate HTML image.');
                continue;
            }
            addHtml(block.content, start);
        }
        else if (block.type === 'inline' && block.children && block.map) {
            const blockStart = lineOffsets[block.map[0]];
            const end = block.map[1] < lineOffsets.length ? lineOffsets[block.map[1]] : normalized.length;
            let cursor = blockStart;
            for (const token of block.children) {
                if (token.type !== 'html_inline')
                    continue;
                let start = normalized.indexOf(token.content, cursor);
                while (start >= 0 && start + token.content.length <= end) {
                    const lineStart = normalized.lastIndexOf('\n', start - 1) + 1;
                    const lineEnd = normalized.indexOf('\n', start);
                    const env = { htmlRanges: [] };
                    htmlLocations.parseInline(normalized.slice(lineStart, lineEnd < 0 ? normalized.length : lineEnd), env);
                    if (env.htmlRanges.some(item => item.start === start - lineStart && item.end === start - lineStart + token.content.length))
                        break;
                    start = normalized.indexOf(token.content, start + 1);
                }
                if (start < 0 || start + token.content.length > end)
                    throw new Error('Unable to safely locate HTML image.');
                addHtml(token.content, start);
                cursor = start + token.content.length;
            }
        }
    }
    occurrences.sort((a, b) => a.start - b.start);
    if (occurrences.some((item, index) => index > 0 && item.start < occurrences[index - 1].end))
        throw new Error('Overlapping image locations.');
    return occurrences;
}
async function boundedImageBody(response, budget) {
    const length = response.headers.get('content-length');
    if (length && /^\d+$/.test(length) && (Number(length) > imageLimit || budget.used + Number(length) > totalImageLimit)) {
        await response.body?.cancel();
        throw new Error('Image size limit exceeded.');
    }
    if (!response.body)
        throw new Error('Image response is empty.');
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            budget.used += value.byteLength;
            if (size > imageLimit || budget.used > totalImageLimit)
                throw new Error('Image size limit exceeded.');
            parts.push(Buffer.from(value));
        }
    }
    catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
    }
    return Buffer.concat(parts, size);
}
async function proxyImage(source, proxy, budget, width = 0, height = 0, resizeType = 'fit') {
    const encoded = Buffer.from(source).toString('base64url');
    const chunks = encoded.match(/.{1,16}/g)?.join('/') ?? '';
    const signingPath = width === 0 && height === 0 ? `/rs:fit:0:0/${chunks}.png` : `/rs:${resizeType}:${width}:${height}:1/${chunks}.png`;
    // imgproxy signs only the path after the signature; a configured URL prefix precedes it.
    const signature = createHmac('sha256', proxy.key).update(proxy.salt).update(signingPath).digest('base64url');
    const url = `${proxy.origin}${proxy.prefix}/${signature}${signingPath}`;
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000), headers: { accept: 'image/png', 'accept-encoding': 'identity' } });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Proxy returned HTTP ${response.status}.`);
    }
    if (!/^image\/png(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        throw new Error('Proxy returned a non-PNG content type.');
    }
    const bytes = await boundedImageBody(response, budget);
    if (!validPng(bytes))
        throw new Error('Proxy returned invalid PNG data.');
    return { bytes, mime: 'image/png' };
}
function validPng(bytes) {
    if (bytes.length < 57 || !bytes.subarray(0, pngSignature.length).equals(pngSignature))
        return false;
    let offset = pngSignature.length;
    let chunks = 0;
    let hasData = false;
    let dataEnded = false;
    let colorType = -1;
    let hasPalette = false;
    while (offset + 12 <= bytes.length) {
        const size = bytes.readUInt32BE(offset);
        if (size > bytes.length - offset - 12)
            return false;
        const type = bytes.toString('ascii', offset + 4, offset + 8);
        if (!/^[A-Za-z]{4}$/.test(type) || type[2] !== type[2].toUpperCase())
            return false;
        if (chunks === 0) {
            if (type !== 'IHDR' || size !== 13 || bytes.readUInt32BE(offset + 8) === 0 || bytes.readUInt32BE(offset + 12) === 0)
                return false;
            const depth = bytes[offset + 16];
            colorType = bytes[offset + 17];
            const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
            if (!depths[colorType]?.includes(depth) || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || bytes[offset + 20] > 1)
                return false;
        }
        else if (type === 'IHDR')
            return false;
        if (type === 'PLTE') {
            if (hasPalette || hasData || size === 0 || size > 768 || size % 3 !== 0 || colorType === 0 || colorType === 4)
                return false;
            hasPalette = true;
        }
        else if (type === 'IDAT') {
            if (dataEnded || (colorType === 3 && !hasPalette))
                return false;
            hasData = true;
        }
        else if (hasData)
            dataEnded = true;
        offset += size + 12;
        chunks++;
        if (type === 'IEND')
            return size === 0 && hasData && offset === bytes.length;
        if (type[0] === type[0].toUpperCase() && !['IHDR', 'PLTE', 'IDAT'].includes(type))
            return false;
    }
    return false;
}
async function processImages(markdown, images) {
    const front = /^\uFEFF?---[\t ]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[\t ]*(?:\r?\n|$)/.exec(markdown);
    const prefix = front?.[0] ?? '';
    const body = markdown.slice(prefix.length).replace(/\r\n?/g, '\n').replace(/\0/g, '\ufffd');
    const warnings = [];
    const replacements = [];
    const budget = { used: 0 };
    for (const image of images) {
        const omit = () => image.background ? '' : image.alt.replace(/[\\`*_{}\[\]()#+.!|<>~-]/g, '\\$&');
        if (!enableImages) {
            warnings.push(`Image omitted (${safeImageUrl(image.source)}): images are disabled`);
            replacements.push({ start: image.start, end: image.end, text: omit() });
            continue;
        }
        try {
            if (budget.used >= totalImageLimit)
                throw new Error('Total image size limit exceeded.');
            const { bytes, mime } = await proxyImage(image.source, imageProxy, budget);
            const data = `data:${mime};base64,${bytes.toString('base64')}`;
            let text;
            if (image.html) {
                const fragment = parseFragment(image.html);
                const element = fragment.childNodes[0];
                if (!element || !('attrs' in element))
                    throw new Error('Malformed HTML image.');
                const src = element.attrs.find(attr => attr.name === 'src');
                if (!src)
                    throw new Error('HTML image has no source.');
                src.value = data;
                text = serializeOuter(element);
            }
            else {
                const title = image.title === null ? '' : ` "${image.title.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;')}"`;
                text = `![${image.altRaw}](${data}${title})`;
            }
            replacements.push({ start: image.start, end: image.end, text });
        }
        catch (error) {
            // Network exceptions can contain URLs or credentials; never expose their messages.
            const reason = error instanceof Error && /^(?:Proxy returned|Image size limit|Total image size limit|Image response is empty)/.test(error.message) ? error.message : 'image request failed';
            warnings.push(`Image omitted (${safeImageUrl(image.source)}): ${reason}`);
            replacements.push({ start: image.start, end: image.end, text: omit() });
        }
    }
    let rendered = body;
    for (const replacement of replacements.reverse())
        rendered = rendered.slice(0, replacement.start) + replacement.text + rendered.slice(replacement.end);
    return { markdown: prefix + rendered, warnings };
}
async function renderMarkdown(markdown, theme, directory, images) {
    let validationMarkdown = markdown;
    if (images.length) {
        const front = /^\uFEFF?---[\t ]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[\t ]*(?:\r?\n|$)/.exec(markdown);
        const prefix = front?.[0] ?? '';
        let body = markdown.slice(prefix.length).replace(/\r\n?/g, '\n').replace(/\0/g, '\ufffd');
        for (const image of [...images].reverse())
            body = body.slice(0, image.start) + body.slice(image.end);
        validationMarkdown = prefix + body;
    }
    validateInputMarkdown(validationMarkdown, false);
    const processed = await processImages(markdown, images);
    validateInputMarkdown(processed.markdown);
    const prepared = prepareMarkdown(processed.markdown);
    const renderDirectory = path.join(directory, 'render');
    await mkdir(renderDirectory);
    const inputPath = path.join(renderDirectory, 'input.md');
    const outputPath = path.join(renderDirectory, 'output.html');
    await writeFile(inputPath, prepared, { encoding: 'utf8', flag: 'wx' });
    const themeArgs = [];
    let themeIndex = 0;
    for (const css of customThemes.values()) {
        const themePath = path.join(renderDirectory, `theme-${themeIndex++}.css`);
        await writeFile(themePath, css, { encoding: 'utf8', flag: 'wx' });
        themeArgs.push('--theme-set', themePath);
    }
    const status = await marpCli(['--no-config-file', ...themeArgs, '--html', '--template', 'bare', '--theme', theme, '--output', outputPath, inputPath]);
    if (status !== 0)
        throw new Error(`Marp conversion failed (exit code ${status}). Check Markdown and theme settings; see server stderr for Marp diagnostics.`);
    let html = await readFile(outputPath, 'utf8');
    if (!html.trim())
        throw new Error('Marp produced an empty HTML file.');
    if (theme === 'gaia')
        html = html.replace('@import "https://fonts.bunny.net/css?family=Lato:400,900|Roboto+Mono:400,700&display=swap";', '');
    validateMarpHtml(html);
    return { html, warnings: processed.warnings };
}
function publicWorkDir(workDir) {
    return `/${workDir}`;
}
function internalWorkDir(workDir) {
    return workDir.startsWith('/') ? workDir.slice(1) : workDir;
}
function publicPath(workDir, filename) {
    if (parsedBaseUri instanceof URL) {
        const base = parsedBaseUri.href.replace(/\/+$/, '');
        return `${base}/${encodeURIComponent(workDir)}/${encodeURIComponent(filename)}`;
    }
    if (parsedBaseUri === undefined)
        return `/${workDir}/${filename}`;
    const base = parsedBaseUri;
    const join = /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(base) ? path.win32.join : path.posix.join;
    return join(base, workDir, filename);
}
function pathsResult(workDir, filename) {
    return { workDir: publicWorkDir(workDir), htmlPath: publicPath(workDir, filename), markdownPath: publicPath(workDir, markdownFilename(filename)) };
}
class RecoveryError extends Error {
    original;
    recovery;
    saveError;
    constructor(original, recovery, saveError) {
        super(original instanceof Error ? original.message : String(original));
        this.original = original;
        this.recovery = recovery;
        this.saveError = saveError;
    }
}
async function checkFolder(folder, identity) {
    const info = await lstat(folder);
    const actual = await realpath(folder);
    const samePath = process.platform === 'win32' ? actual.toLowerCase() === folder.toLowerCase() : actual === folder;
    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino || !samePath) {
        throw new Error('Work directory changed or is unsafe.');
    }
}
async function createSlide(markdown, filename, theme) {
    const name = outputFilename(filename);
    await mkdir(outputDirectory, { recursive: true });
    const directory = await realpath(outputDirectory);
    let workDir;
    let finalDirectory;
    for (;;) {
        workDir = randomUUID();
        finalDirectory = path.join(directory, workDir);
        try {
            await mkdir(finalDirectory);
            break;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
    }
    const identity = await lstat(finalDirectory);
    if (!identity.isDirectory() || identity.isSymbolicLink())
        throw new Error('Created work directory is unsafe.');
    const temp = path.join(finalDirectory, `.create-${randomBytes(12).toString('hex')}.tmp`);
    let tempCreated = false;
    let markdownSaved = false;
    let metadataSaved = false;
    let warnings = [];
    try {
        await checkFolder(finalDirectory, identity);
        await mkdir(temp);
        tempCreated = true;
        const images = preflightImages(markdown);
        const rendered = await renderMarkdown(markdown, theme, temp, images);
        warnings = rendered.warnings;
        await checkFolder(finalDirectory, identity);
        await writeFile(path.join(finalDirectory, markdownFilename(name)), markdown, { encoding: 'utf8', flag: 'wx' });
        markdownSaved = true;
        const metadata = { version: metadataVersion, filename: name, theme };
        await writeFile(path.join(finalDirectory, metadataName), JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
        metadataSaved = true;
        await writeFile(path.join(temp, name), rendered.html, { encoding: 'utf8', flag: 'wx' });
        await link(path.join(temp, name), path.join(finalDirectory, name));
    }
    catch (error) {
        let folderChecked = false;
        try {
            await checkFolder(finalDirectory, identity);
            folderChecked = true;
            if (!markdownSaved) {
                await writeFile(path.join(finalDirectory, markdownFilename(name)), markdown, { encoding: 'utf8', flag: 'wx' });
                markdownSaved = true;
            }
            if (!metadataSaved) {
                const metadata = { version: metadataVersion, filename: name, theme };
                await writeFile(path.join(finalDirectory, metadataName), JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
                metadataSaved = true;
            }
            throw new RecoveryError(error, { workDir: publicWorkDir(workDir), markdownPath: publicPath(workDir, markdownFilename(name)) });
        }
        catch (saveError) {
            if (saveError instanceof RecoveryError)
                throw saveError;
            throw new RecoveryError(error, folderChecked && markdownSaved ? { workDir: publicWorkDir(workDir), markdownPath: publicPath(workDir, markdownFilename(name)) } : undefined, saveError);
        }
    }
    finally {
        if (tempCreated)
            await checkFolder(finalDirectory, identity).then(() => rm(temp, { recursive: true, force: true })).catch(() => undefined);
    }
    return { ...pathsResult(workDir, name), warnings };
}
async function regularFile(folder, filename) {
    try {
        const info = await lstat(path.join(folder, filename));
        return info.isFile() && !info.isSymbolicLink();
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
async function removePublishedFile(filename, identity) {
    const current = await lstat(filename);
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino)
        throw new Error(`Refusing to remove a file that changed after publication: ${filename}`);
    await unlink(filename);
}
async function existingTarget(folder, filename) {
    try {
        await lstat(path.join(folder, filename));
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
async function locateExisting(workDir) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workDir))
        throw new Error('workDir must be a GUID.');
    const root = await realpath(outputDirectory);
    const folder = path.join(root, workDir);
    const folderInfo = await lstat(folder);
    const actualFolder = await realpath(folder);
    if (!folderInfo.isDirectory() || folderInfo.isSymbolicLink() || path.relative(root, actualFolder).toLowerCase() !== workDir.toLowerCase())
        throw new Error('workDir must identify a real directory directly under MARP_OUTPUT_DIR.');
    const metadataPath = path.join(folder, metadataName);
    if (await existingTarget(folder, metadataName)) {
        if (!await regularFile(folder, metadataName))
            throw new Error('Slide metadata must be a regular file.');
        let metadata;
        try {
            metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
        }
        catch {
            throw new Error('Slide metadata is invalid JSON.');
        }
        if (!metadata || typeof metadata !== 'object')
            throw new Error('Slide metadata is invalid.');
        const candidate = metadata;
        if (candidate.version !== metadataVersion || typeof candidate.filename !== 'string' || !isSafeHtmlFilename(candidate.filename) || outputFilename(candidate.filename) !== candidate.filename || typeof candidate.theme !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(candidate.theme))
            throw new Error('Slide metadata has an unsupported version or invalid filename/theme.');
        const md = markdownFilename(candidate.filename);
        if (!await regularFile(folder, md))
            throw new Error('The Markdown recorded in slide metadata is missing or unsafe.');
        const hasHtml = await existingTarget(folder, candidate.filename);
        if (hasHtml && !await regularFile(folder, candidate.filename))
            throw new Error('The HTML recorded in slide metadata is unsafe.');
        return { folder, filename: candidate.filename, theme: candidate.theme, hasHtml, identity: folderInfo };
    }
    const entries = await readdir(folder, { withFileTypes: true });
    if (entries.some(entry => entry.isSymbolicLink() && /\.(?:html|md)$/i.test(entry.name)))
        throw new Error('Legacy slide folder contains symbolic links that could make its target ambiguous.');
    const htmlFiles = entries.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.html')).map(entry => entry.name);
    const markdownFiles = entries.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.md') && (!/^failed-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.md$/i.test(entry.name) || htmlFiles.some(name => markdownFilename(name) === entry.name))).map(entry => entry.name);
    const pairs = htmlFiles.filter(name => markdownFiles.includes(markdownFilename(name)));
    if (pairs.length !== 1 || htmlFiles.length !== 1 || markdownFiles.length !== 1 || !isSafeHtmlFilename(pairs[0]) || !await regularFile(folder, pairs[0]) || !await regularFile(folder, markdownFilename(pairs[0])))
        throw new Error('Legacy slide folder must contain exactly one safe HTML/Markdown pair.');
    return { folder, filename: pairs[0], theme: undefined, hasHtml: true, identity: folderInfo };
}
async function reviseSlide(workDir, suppliedMarkdown, requestedFilename, requestedTheme, markdownPath) {
    const name = outputFilename(requestedFilename);
    const existing = await locateExisting(workDir);
    let markdown = suppliedMarkdown;
    if (markdown === undefined) {
        if (!markdownPath)
            throw new Error('Provide markdown or a failed-attempt markdownPath.');
        const attemptName = markdownPath === publicPath(workDir, markdownFilename(existing.filename))
            ? markdownFilename(existing.filename)
            : /^(failed-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.md)$/i.exec(markdownPath)?.[1]
                ?? /(?:^|[\\/])(failed-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.md)$/i.exec(markdownPath)?.[1];
        if (!attemptName || (markdownPath !== attemptName && markdownPath !== publicPath(workDir, attemptName)))
            throw new Error('markdownPath must identify Markdown in this workDir.');
        await checkFolder(existing.folder, existing.identity);
        const attemptPath = path.join(existing.folder, attemptName);
        const before = await lstat(attemptPath);
        if (!before.isFile() || before.isSymbolicLink())
            throw new Error('Failed attempt must be a regular file.');
        const handle = await open(attemptPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino)
                throw new Error('Failed attempt changed while opening.');
            markdown = await handle.readFile('utf8');
        }
        finally {
            await handle.close();
        }
    }
    const theme = requestedTheme ?? existing.theme ?? defaultTheme;
    if (!themeNames.has(theme))
        throw new Error(`Saved theme "${theme}" is not registered; specify an available replacement theme.`);
    const oldMarkdown = markdownFilename(existing.filename);
    const newMarkdown = markdownFilename(name);
    const temp = path.join(existing.folder, `.revise-${randomBytes(12).toString('hex')}.tmp`);
    let tempCreated = false;
    let preserveTemp = false;
    let warnings = [];
    try {
        await checkFolder(existing.folder, existing.identity);
        await mkdir(temp, { recursive: false });
        tempCreated = true;
        const images = preflightImages(markdown);
        const rendered = await renderMarkdown(markdown, theme, temp, images);
        warnings = rendered.warnings;
        await writeFile(path.join(temp, name), rendered.html, { encoding: 'utf8', flag: 'wx' });
        await writeFile(path.join(temp, newMarkdown), markdown, { encoding: 'utf8', flag: 'wx' });
        const metadata = { version: metadataVersion, filename: name, theme };
        await writeFile(path.join(temp, metadataName), JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
        await checkFolder(existing.folder, existing.identity);
        const oldNames = existing.hasHtml ? [existing.filename, oldMarkdown] : [oldMarkdown];
        if (!existing.hasHtml && await existingTarget(existing.folder, existing.filename))
            throw new Error('The missing HTML target appeared during revision.');
        const metadataExists = await existingTarget(existing.folder, metadataName);
        if (metadataExists !== (existing.theme !== undefined))
            throw new Error('Slide metadata changed during revision.');
        if (metadataExists) {
            if (!await regularFile(existing.folder, metadataName))
                throw new Error('Slide metadata is no longer a regular file.');
            oldNames.push(metadataName);
        }
        for (const file of [name, newMarkdown]) {
            if (!oldNames.includes(file) && await existingTarget(existing.folder, file))
                throw new Error('Requested filename collides with an existing file in the work directory.');
        }
        for (const file of existing.hasHtml ? [existing.filename, oldMarkdown] : [oldMarkdown]) {
            if (!await regularFile(existing.folder, file))
                throw new Error(`Existing slide file is missing or unsafe: ${file}`);
        }
        const backupFolder = path.join(temp, 'backups');
        await mkdir(backupFolder);
        const backups = [];
        const published = [];
        try {
            for (const file of oldNames) {
                await rename(path.join(existing.folder, file), path.join(backupFolder, String(backups.length)));
                backups.push(file);
            }
            for (const file of [name, newMarkdown, metadataName]) {
                const source = path.join(temp, file);
                const info = await lstat(source);
                const destination = path.join(existing.folder, file);
                await link(source, destination);
                published.push({ name: file, identity: { dev: info.dev, ino: info.ino } });
            }
        }
        catch (error) {
            const rollbackErrors = [];
            for (const file of published.reverse()) {
                try {
                    await removePublishedFile(path.join(existing.folder, file.name), file.identity);
                }
                catch (rollbackError) {
                    rollbackErrors.push(String(rollbackError));
                }
            }
            for (let index = backups.length - 1; index >= 0; index--) {
                try {
                    await link(path.join(backupFolder, String(index)), path.join(existing.folder, backups[index]));
                }
                catch (rollbackError) {
                    rollbackErrors.push(String(rollbackError));
                }
            }
            if (rollbackErrors.length) {
                preserveTemp = true;
                throw new Error(`Revision failed (${String(error)}); rollback incomplete. Backups retained in ${temp}. Rollback errors: ${rollbackErrors.join('; ')}`);
            }
            throw error;
        }
    }
    catch (error) {
        try {
            await checkFolder(existing.folder, existing.identity);
            let attempt;
            for (;;) {
                attempt = `failed-${randomUUID()}.md`;
                try {
                    await writeFile(path.join(existing.folder, attempt), markdown, { encoding: 'utf8', flag: 'wx' });
                    break;
                }
                catch (saveError) {
                    if (saveError.code !== 'EEXIST')
                        throw saveError;
                }
            }
            throw new RecoveryError(error, { workDir: publicWorkDir(workDir), markdownPath: publicPath(workDir, attempt) });
        }
        catch (saveError) {
            if (saveError instanceof RecoveryError)
                throw saveError;
            throw new RecoveryError(error, undefined, saveError);
        }
    }
    finally {
        if (tempCreated && !preserveTemp)
            await checkFolder(existing.folder, existing.identity).then(() => rm(temp, { recursive: true, force: true })).catch(() => undefined);
    }
    return { ...pathsResult(workDir, name), warnings };
}
function toolError(error) {
    const recovery = error instanceof RecoveryError ? error : undefined;
    const original = recovery ? recovery.original : error;
    const errorMessage = original instanceof Error ? original.message : String(original);
    const validationError = original instanceof ContentValidationError;
    const details = validationError
        ? { code: original.code, reason: original.reason, details: original.details ?? getValidationHint(original.reason) }
        : { code: 'SLIDE_GENERATION_FAILED', reason: errorMessage };
    const saveCode = recovery?.saveError && typeof recovery.saveError === 'object' && 'code' in recovery.saveError && typeof recovery.saveError.code === 'string' && /^[A-Z0-9_]+$/.test(recovery.saveError.code) ? recovery.saveError.code : undefined;
    const saveFailure = recovery?.saveError === undefined ? undefined : `Markdown/metadata recovery save failed${saveCode ? ` (${saveCode})` : ''}.`;
    console.error('Slide conversion failed:', original, recovery?.saveError);
    return { isError: true, content: [{ type: 'text', text: `スライドの生成・修正に失敗しました。原因: ${errorMessage}${saveFailure ? ` ${saveFailure}` : ''}${recovery?.recovery ? ' markdownPath の内容を読み、修正した Markdown 全文を revise_marp_slide に渡してください。' : ''}` }], structuredContent: { ...details, ...recovery?.recovery, ...(saveFailure ? { saveError: saveFailure } : {}) } };
}
const server = new McpServer({ name: 'marp-mcp', version: '1.0.0' });
const sharedSchema = {
    filename: z.string().trim().min(1).describe('出力ファイル名（.htmlは省略可能）'),
    markdown: z.string().describe('Marp形式のMarkdown本文全体'),
    theme: themeSchema.optional().describe('スライドテーマ'),
};
server.registerTool('create_marp_slide', {
    description: 'Marp Markdownから単独HTMLを生成します。Markdown画像や <img src="https://..." width="300" height="200"> はHTTP(S) URLのみ対応し、MARP_ENABLE_IMAGES=true の場合はすべてimgproxy経由で取得します。無効時は画像を省略します。CSS外部URLは使用できません。失敗時は返却されたmarkdownPathを修正して再試行できます。',
    inputSchema: sharedSchema,
}, async ({ markdown, filename, theme }) => {
    try {
        const result = await serialize(() => createSlide(markdown, filename, theme ?? defaultTheme));
        return { structuredContent: result, content: [{ type: 'text', text: `${JSON.stringify(result, null, 2)}\nユーザーへの最終応答に workDir、htmlPath、markdownPath を必ず記載し、warnings があれば画像の省略と理由を説明してください。markdownPath の内容を読み、必要な修正後は revise_marp_slide に Markdown 全文を渡してください。` }] };
    }
    catch (error) {
        return toolError(error);
    }
});
server.registerTool('revise_marp_slide', {
    description: '既存スライドを修正します。workDirと修正版Markdown全文、または保存されたmarkdownPathを指定してください。Markdown画像とHTMLのimgはHTTP(S) URLのみ対応し、画像有効時はimgproxy経由で取得します。CSS外部URLは使用できません。',
    inputSchema: {
        workDir: z.string().describe('create_marp_slideが返した作業ディレクトリ（/GUID、従来のGUIDも使用可能）'),
        ...sharedSchema,
        markdown: sharedSchema.markdown.optional(),
        markdownPath: z.string().optional().describe('保存されたMarkdownのパス、または失敗した修正のファイル名（markdown省略時）'),
    },
}, async ({ workDir, markdown, filename, theme, markdownPath }) => {
    try {
        const result = await serialize(() => reviseSlide(internalWorkDir(workDir), markdown, filename, theme, markdownPath));
        return { structuredContent: result, content: [{ type: 'text', text: `${JSON.stringify(result, null, 2)}\nユーザーへの最終応答に workDir、htmlPath、markdownPath を必ず記載し、warnings があれば画像の省略と理由を説明してください。markdownPath の内容を読み、必要な修正後は revise_marp_slide に Markdown 全文を渡してください。` }] };
    }
    catch (error) {
        return toolError(error);
    }
});
server.registerTool('convert_image', {
    description: 'HTTP(S)画像URLをimgproxyでPNGに変換・リサイズし、Base64文字列のみを返します。MARP_ENABLE_IMAGES=true が必要です。',
    inputSchema: {
        source: z.string().url().describe('変換するHTTP(S)画像URL。Base64文字列やローカルパスは不可'),
        width: z.number().int().min(1).max(16384).describe('出力幅（ピクセル）'),
        height: z.number().int().min(1).max(16384).describe('出力高さ（ピクセル）'),
        resizeType: z.enum(['fit', 'force']).default('fit').describe('fitは縦横比維持、forceは指定寸法に強制変形'),
    },
}, async ({ source, width, height, resizeType }) => {
    try {
        if (!enableImages || !imageProxy)
            throw new Error('画像変換には MARP_ENABLE_IMAGES=true と有効な imgproxy 設定が必要です。');
        if (width * height > 64 * 1024 * 1024)
            throw new Error('変換後の画像サイズは合計64メガピクセル以下にしてください。');
        checkedImageUrl(source);
        const result = await proxyImage(source, imageProxy, { used: 0 }, width, height, resizeType);
        return { content: [{ type: 'text', text: result.bytes.toString('base64') }] };
    }
    catch (error) {
        const message = error instanceof Error && /^(?:画像変換には|変換後の画像サイズ|Invalid image URL|Image URLs must|Proxy returned|Image size limit|Total image size limit|Image response is empty)/.test(error.message) ? error.message : '画像の変換に失敗しました。';
        return { isError: true, content: [{ type: 'text', text: message }] };
    }
});
try {
    if (enableImages) {
        imageProxy = imageProxyConfig();
        let response;
        try {
            response = await fetch(`${imageProxy.origin}${imageProxy.prefix}/health`, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
        }
        catch {
            throw new Error('Image proxy health check failed.');
        }
        await response.body?.cancel();
        if (!response.ok)
            throw new Error(`Image proxy health check returned HTTP ${response.status}.`);
    }
    await server.connect(new StdioServerTransport());
}
catch (error) {
    console.error('MCP server failed to start:', error);
    process.exitCode = 1;
}
