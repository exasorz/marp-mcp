#!/usr/bin/env node
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import MarkdownIt from 'markdown-it';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { marpCli } from '@marp-team/marp-cli';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isMap, parseDocument } from 'yaml';
import { z } from 'zod';
import { ContentValidationError, getValidationHint, validateMarpHtml, validateMarkdown } from './validate.js';
const themeSchema = z.enum(['default', 'gaia', 'uncover']);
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
function validateInputMarkdown(markdown) {
    try {
        validateMarkdown(markdown);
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
// MARP_ENABLE_EXTERNAL_IMAGES is exactly "true" or "false" (unset defaults to false).
// MARP_TRUSTED_IMAGE_HOSTS is a comma-separated list of hosts or bracketed IPv6
// addresses, optionally with ports; *.example.com matches subdomains only.
function externalImagesEnabled() {
    const value = process.env.MARP_ENABLE_EXTERNAL_IMAGES;
    if (value === undefined || value === 'false')
        return false;
    if (value === 'true')
        return true;
    throw new Error('MARP_ENABLE_EXTERNAL_IMAGES must be exactly true or false.');
}
function trustedImageHosts() {
    const value = process.env.MARP_TRUSTED_IMAGE_HOSTS;
    if (value === undefined || value.trim() === '')
        return [];
    return value.split(',').map(entry => {
        const host = entry.trim();
        const match = /^(\*\.)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(host);
        if (!match)
            throw new Error('Invalid MARP_TRUSTED_IMAGE_HOSTS entry.');
        const wildcard = !!match[1];
        const rawHost = match[2].toLowerCase();
        const port = match[3];
        if (port !== undefined && (Number(port) < 1 || Number(port) > 65535 || !Number.isSafeInteger(Number(port))))
            throw new Error('Invalid MARP_TRUSTED_IMAGE_HOSTS port.');
        let hostname;
        if (rawHost.startsWith('[')) {
            if (wildcard || isIP(rawHost.slice(1, -1)) !== 6)
                throw new Error('Invalid MARP_TRUSTED_IMAGE_HOSTS entry.');
            hostname = new URL(`http://${rawHost}`).hostname;
        }
        else {
            const ip = isIP(rawHost);
            if (ip === 4) {
                if (wildcard)
                    throw new Error('Invalid MARP_TRUSTED_IMAGE_HOSTS entry.');
                hostname = rawHost;
            }
            else {
                if (rawHost.length > 253 || /^\d+(?:\.\d+)*$/.test(rawHost) || !rawHost.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label)))
                    throw new Error('Invalid MARP_TRUSTED_IMAGE_HOSTS entry.');
                try {
                    if (new URL(`http://${rawHost}`).hostname !== rawHost)
                        throw new Error();
                }
                catch {
                    throw new Error('Invalid MARP_TRUSTED_IMAGE_HOSTS entry.');
                }
                hostname = rawHost;
            }
        }
        return { hostname, port: port === undefined ? undefined : String(Number(port)), wildcard };
    });
}
const enableExternalImages = externalImagesEnabled();
const trustedHosts = trustedImageHosts();
let imageProxy;
function isTrustedImageHost(url) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return trustedHosts.some(host => (host.port === undefined || host.port === port) && (host.wildcard
        ? url.hostname.endsWith(`.${host.hostname}`) && url.hostname.length > host.hostname.length + 1
        : url.hostname === host.hostname));
}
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
    for (const image of images) {
        const url = checkedImageUrl(image.source);
        if (!enableExternalImages && !isTrustedImageHost(url))
            throw new Error(`Untrusted external image host: ${url.hostname}.`);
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
                    if (!/^https?:\/\//i.test(source))
                        continue;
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
    return occurrences;
}
class ImagePolicyError extends Error {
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
async function proxyImage(source, proxy, budget) {
    const encoded = Buffer.from(source).toString('base64url');
    const chunks = encoded.match(/.{1,16}/g)?.join('/') ?? '';
    const signingPath = `/rs:fit:0:0/${chunks}.png`;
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
function validJpeg(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
        return false;
    let offset = 2;
    let frame = false;
    let scan = false;
    while (offset < bytes.length) {
        if (bytes[offset++] !== 0xff)
            return false;
        while (offset < bytes.length && bytes[offset] === 0xff)
            offset++;
        const marker = bytes[offset++];
        if (marker === 0xd9)
            return frame && scan && offset === bytes.length;
        if (marker === undefined || marker === 0 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || offset + 2 > bytes.length)
            return false;
        const size = bytes.readUInt16BE(offset);
        if (size < 2 || offset + size > bytes.length)
            return false;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
            if (size < 8 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5))
                return false;
            frame = true;
        }
        offset += size;
        if (marker === 0xda) {
            scan = true;
            while (offset < bytes.length) {
                if (bytes[offset++] !== 0xff)
                    continue;
                while (offset < bytes.length && bytes[offset] === 0xff)
                    offset++;
                if (bytes[offset] === 0 || (bytes[offset] >= 0xd0 && bytes[offset] <= 0xd7)) {
                    offset++;
                    continue;
                }
                offset--;
                break;
            }
        }
    }
    return false;
}
function validGif(bytes) {
    if (bytes.length < 14 || !/^(?:GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6)) || !bytes.readUInt16LE(6) || !bytes.readUInt16LE(8))
        return false;
    let offset = 13 + (bytes[10] & 0x80 ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0);
    let image = false;
    while (offset < bytes.length) {
        const block = bytes[offset++];
        if (block === 0x3b)
            return image && offset === bytes.length;
        if (block === 0x2c) {
            if (offset + 9 > bytes.length || !bytes.readUInt16LE(offset + 4) || !bytes.readUInt16LE(offset + 6))
                return false;
            const packed = bytes[offset + 8];
            offset += 9 + (packed & 0x80 ? 3 * (2 ** ((packed & 7) + 1)) : 0);
            if (offset >= bytes.length || bytes[offset] < 2 || bytes[offset] > 8)
                return false;
            offset++;
            image = true;
        }
        else if (block === 0x21) {
            if (offset >= bytes.length)
                return false;
            offset++;
        }
        else
            return false;
        let terminated = false;
        while (offset < bytes.length) {
            const size = bytes[offset++];
            if (!size) {
                terminated = true;
                break;
            }
            offset += size;
            if (offset > bytes.length)
                return false;
        }
        if (!terminated)
            return false;
    }
    return false;
}
function validRaster(bytes, mime) {
    if (mime === 'image/png')
        return validPng(bytes);
    if (mime === 'image/jpeg')
        return validJpeg(bytes);
    if (mime === 'image/gif')
        return validGif(bytes);
    if (mime === 'image/webp') {
        if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) + 8 !== bytes.length || bytes.toString('ascii', 8, 12) !== 'WEBP')
            return false;
        let offset = 12;
        let image = false;
        while (offset + 8 <= bytes.length) {
            const type = bytes.toString('ascii', offset, offset + 4);
            const size = bytes.readUInt32LE(offset + 4);
            if (['VP8 ', 'VP8L', 'ANMF'].includes(type) && size > 0)
                image = true;
            offset += 8 + size + (size % 2);
            if (offset > bytes.length)
                return false;
        }
        return image && offset === bytes.length;
    }
    if (mime === 'image/avif') {
        if (bytes.length < 24 || bytes.toString('ascii', 4, 8) !== 'ftyp')
            return false;
        const size = bytes.readUInt32BE(0);
        if (size < 16 || size > bytes.length || size % 4 !== 0)
            return false;
        let brand = false;
        for (let offset = 8; offset + 4 <= size; offset += 4) {
            if (offset !== 12 && ['avif', 'avis'].includes(bytes.toString('ascii', offset, offset + 4)))
                brand = true;
        }
        let offset = size;
        let meta = false;
        let data = false;
        while (offset + 8 <= bytes.length) {
            const boxSize = bytes.readUInt32BE(offset);
            const type = bytes.toString('ascii', offset + 4, offset + 8);
            if (boxSize < 8 || offset + boxSize > bytes.length)
                return false;
            if (type === 'meta' && boxSize > 12)
                meta = true;
            if (type === 'mdat' && boxSize > 8)
                data = true;
            offset += boxSize;
        }
        return brand && meta && data && offset === bytes.length;
    }
    return false;
}
async function directImage(source, budget) {
    let url = source;
    const signal = AbortSignal.timeout(30_000);
    for (let redirects = 0;; redirects++) {
        if (/\.svg$/i.test(url.pathname))
            throw new ImagePolicyError('Direct SVG images are not supported.');
        const response = await fetch(url, { redirect: 'manual', signal, headers: { accept: 'image/png, image/jpeg, image/gif, image/webp, image/avif', 'accept-encoding': 'identity' } });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (!location || redirects >= 5)
                throw new Error('Image redirect limit exceeded or location missing.');
            try {
                url = checkedImageUrl(new URL(location, url).href);
            }
            catch {
                throw new ImagePolicyError('Invalid or credentialed image redirect.');
            }
            if (!isTrustedImageHost(url))
                throw new ImagePolicyError('Image redirect host is not trusted.');
            continue;
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`Image server returned HTTP ${response.status}.`);
        }
        const mime = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
        if (mime === 'image/svg+xml' || /\.svg$/i.test(url.pathname)) {
            await response.body?.cancel();
            throw new ImagePolicyError('Direct SVG images are not supported.');
        }
        if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'].includes(mime)) {
            await response.body?.cancel();
            throw new Error('Unsupported image content type.');
        }
        const bytes = await boundedImageBody(response, budget);
        if (!validRaster(bytes, mime))
            throw new Error('Invalid image data or content type mismatch.');
        return { bytes, mime };
    }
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
        const sourceUrl = checkedImageUrl(image.source);
        const trusted = isTrustedImageHost(sourceUrl);
        try {
            if (budget.used >= totalImageLimit)
                throw new Error('Total image size limit exceeded.');
            const { bytes, mime } = trusted ? await directImage(sourceUrl, budget) : await proxyImage(image.source, imageProxy, budget);
            const title = image.title === null ? '' : ` "${image.title.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;')}"`;
            replacements.push({ start: image.start, end: image.end, text: `![${image.altRaw}](data:${mime};base64,${bytes.toString('base64')}${title})` });
        }
        catch (error) {
            if (error instanceof ImagePolicyError)
                throw error;
            // Network exceptions can contain URLs or credentials; never expose their messages.
            const reason = error instanceof Error && /^(?:Proxy returned|Image server returned|Image size limit|Total image size limit|Image response is empty|Unsupported image content type|Invalid image data|Image redirect limit)/.test(error.message) ? error.message : 'image request failed';
            warnings.push(`Image omitted (${safeImageUrl(image.source)}): ${reason}`);
            replacements.push({ start: image.start, end: image.end, text: image.background ? '' : image.alt.replace(/[\\`*_{}\[\]()#+.!|<>~-]/g, '\\$&') });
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
    validateInputMarkdown(validationMarkdown);
    const processed = await processImages(markdown, images);
    validateInputMarkdown(processed.markdown);
    const prepared = prepareMarkdown(processed.markdown);
    const renderDirectory = path.join(directory, 'render');
    await mkdir(renderDirectory);
    const inputPath = path.join(renderDirectory, 'input.md');
    const outputPath = path.join(renderDirectory, 'output.html');
    await writeFile(inputPath, prepared, { encoding: 'utf8', flag: 'wx' });
    const status = await marpCli(['--no-config-file', '--html', '--template', 'bare', '--theme', theme, '--output', outputPath, inputPath]);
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
function publicPath(workDir, filename) {
    if (parsedBaseUri instanceof URL) {
        const base = parsedBaseUri.href.replace(/\/+$/, '');
        return `${base}/${encodeURIComponent(workDir)}/${encodeURIComponent(filename)}`;
    }
    const base = typeof parsedBaseUri === 'string' ? parsedBaseUri : outputDirectory;
    const join = /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(base) ? path.win32.join : path.posix.join;
    return join(base, workDir, filename);
}
function pathsResult(workDir, filename) {
    return { workDir, htmlPath: publicPath(workDir, filename), markdownPath: publicPath(workDir, markdownFilename(filename)) };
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
            throw new RecoveryError(error, { workDir, markdownPath: publicPath(workDir, markdownFilename(name)) });
        }
        catch (saveError) {
            if (saveError instanceof RecoveryError)
                throw saveError;
            throw new RecoveryError(error, folderChecked && markdownSaved ? { workDir, markdownPath: publicPath(workDir, markdownFilename(name)) } : undefined, saveError);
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
        if (candidate.version !== metadataVersion || typeof candidate.filename !== 'string' || !isSafeHtmlFilename(candidate.filename) || outputFilename(candidate.filename) !== candidate.filename || !themeSchema.safeParse(candidate.theme).success)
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
            throw new RecoveryError(error, { workDir, markdownPath: publicPath(workDir, attempt) });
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
    description: 'Marp Markdownから単独HTMLを生成します。Markdown画像 ![alt](https://...) は信頼済みホストから直接取得するか、MARP_ENABLE_EXTERNAL_IMAGES=true の場合のみimgproxy経由で取得できます。生HTMLの <img src="https://..."> やCSS外部URLは使用できずエラーになります。失敗時は返却されたmarkdownPathを修正して再試行できます。',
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
    description: '既存スライドを修正します。workDirと修正版Markdown全文、または保存されたmarkdownPathを指定してください。Markdown画像 ![alt](https://...) がサポート対象です。生HTMLの <img src="https://..."> やCSS外部URLは使用できず、エラー応答に理由と修正ヒントが含まれます。',
    inputSchema: {
        workDir: z.string().describe('create_marp_slideが返したGUID'),
        ...sharedSchema,
        markdown: sharedSchema.markdown.optional(),
        markdownPath: z.string().optional().describe('保存されたMarkdownのパス、または失敗した修正のファイル名（markdown省略時）'),
    },
}, async ({ workDir, markdown, filename, theme, markdownPath }) => {
    try {
        const result = await serialize(() => reviseSlide(workDir, markdown, filename, theme, markdownPath));
        return { structuredContent: result, content: [{ type: 'text', text: `${JSON.stringify(result, null, 2)}\nユーザーへの最終応答に workDir、htmlPath、markdownPath を必ず記載し、warnings があれば画像の省略と理由を説明してください。markdownPath の内容を読み、必要な修正後は revise_marp_slide に Markdown 全文を渡してください。` }] };
    }
    catch (error) {
        return toolError(error);
    }
});
try {
    if (enableExternalImages) {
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
