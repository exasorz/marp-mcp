#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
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
const baseUrl = process.env.MARP_BASE_URL || undefined;
if (baseUrl) {
    const parsed = new URL(baseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash || parsed.username || parsed.password) {
        throw new Error('MARP_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment.');
    }
}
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
    if (!input)
        return `slide-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(8).toString('hex')}.html`;
    let name = input.replace(/\.html$/i, '').replace(/\.{2,}/g, '-').replace(/[\\/<>:"|?*\x00-\x1f\x7f]/g, '-').replace(/[. ]+$/g, '').trim();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
        name = `slide-${name}`;
    if (!name || name === '.')
        return outputFilename();
    name = Array.from(name).slice(0, 180).join('').replace(/[. ]+$/g, '');
    return `${name}.html`;
}
let queue = Promise.resolve();
function serialize(operation) {
    const result = queue.then(operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
}
async function createSlide(markdown, filename, theme) {
    try {
        validateMarkdown(markdown);
    }
    catch (error) {
        if (error instanceof ContentValidationError) {
            throw new ContentValidationError(error.reason, [error.details, getValidationHint(error.reason)].filter(Boolean).join('\nSuggested fix: '));
        }
        throw error;
    }
    const prepared = prepareMarkdown(markdown);
    await mkdir(outputDirectory, { recursive: true });
    const directory = await realpath(outputDirectory);
    const name = outputFilename(filename);
    const filePath = path.join(directory, name);
    const temp = await mkdtemp(path.join(directory, '.marp-mcp-'));
    const stagedOutput = path.join(directory, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        const inputPath = path.join(temp, 'slide.md');
        const outputPath = path.join(temp, 'slide.html');
        await writeFile(inputPath, prepared, 'utf8');
        const status = await marpCli(['--no-config-file', '--html', '--template', 'bare', '--theme', theme, '--output', outputPath, inputPath]);
        if (status !== 0)
            throw new Error(`Marp conversion failed (exit code ${status}). Check Markdown and theme settings; see server stderr for Marp diagnostics.`);
        let html = await readFile(outputPath, 'utf8');
        if (!html.trim())
            throw new Error('Marp produced an empty HTML file.');
        if (theme === 'gaia') {
            html = html.replace('@import "https://fonts.bunny.net/css?family=Lato:400,900|Roboto+Mono:400,700&display=swap";', '');
        }
        validateMarpHtml(html);
        await writeFile(stagedOutput, html, { encoding: 'utf8', flag: 'wx' });
        await rename(stagedOutput, filePath);
    }
    finally {
        await Promise.all([rm(temp, { recursive: true, force: true }), rm(stagedOutput, { force: true })]);
    }
    const url = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(name)}` : undefined;
    return { filePath, ...(url ? { url } : {}) };
}
const server = new McpServer({ name: 'marp-mcp', version: '1.0.0' });
server.registerTool('create_marp_slide', {
    description: 'Marp形式のMarkdownからスタンドアロンHTMLスライドを生成して保存します。',
    inputSchema: {
        markdown: z.string().describe('Marp形式のMarkdown本文'),
        filename: z.string().optional().describe('出力ファイル名（.htmlは省略可能）'),
        theme: themeSchema.optional().describe('スライドテーマ'),
    },
}, async ({ markdown, filename, theme }) => {
    try {
        const result = await serialize(() => createSlide(markdown, filename, theme ?? defaultTheme));
        return { content: [{ type: 'text', text: `${JSON.stringify(result, null, 2)}\nユーザーへの最終応答に、この保存先パスまたはURLを必ず記載してください。` }] };
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const validationError = error instanceof ContentValidationError;
        const details = validationError
            ? { code: error.code, reason: error.reason, details: error.details ?? null }
            : { code: 'SLIDE_GENERATION_FAILED', reason: errorMessage };
        console.error('Slide conversion failed:', error);
        return {
            isError: true,
            content: [{ type: 'text', text: `スライドの生成に失敗しました。原因: ${errorMessage}` }],
            structuredContent: details,
        };
    }
});
try {
    await server.connect(new StdioServerTransport());
}
catch (error) {
    console.error('MCP server failed to start:', error);
    process.exitCode = 1;
}
