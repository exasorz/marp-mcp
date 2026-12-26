#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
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
async function renderMarkdown(markdown, theme, directory) {
    validateInputMarkdown(markdown);
    const prepared = prepareMarkdown(markdown);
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
    return html;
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
async function createSlide(markdown, filename, theme) {
    const name = outputFilename(filename);
    await mkdir(outputDirectory, { recursive: true });
    const directory = await realpath(outputDirectory);
    const workDir = randomUUID();
    const finalDirectory = path.join(directory, workDir);
    const temp = path.join(directory, `.${workDir}.${randomBytes(8).toString('hex')}.tmp`);
    await mkdir(temp, { recursive: false });
    let created = false;
    const published = [];
    try {
        const html = await renderMarkdown(markdown, theme, temp);
        await writeFile(path.join(temp, name), html, { encoding: 'utf8', flag: 'wx' });
        await writeFile(path.join(temp, markdownFilename(name)), markdown, { encoding: 'utf8', flag: 'wx' });
        const metadata = { version: metadataVersion, filename: name, theme };
        await writeFile(path.join(temp, metadataName), JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
        await mkdir(finalDirectory, { recursive: false });
        created = true;
        for (const file of [name, markdownFilename(name), metadataName]) {
            const destination = path.join(finalDirectory, file);
            await copyFile(path.join(temp, file), destination, constants.COPYFILE_EXCL);
            const info = await lstat(destination);
            published.push({ name: file, identity: { dev: info.dev, ino: info.ino } });
        }
    }
    catch (error) {
        if (created) {
            const failures = [];
            for (const file of published) {
                try {
                    await removePublishedFile(path.join(finalDirectory, file.name), file.identity);
                }
                catch (cleanupError) {
                    failures.push(String(cleanupError));
                }
            }
            try {
                await rmdir(finalDirectory);
            }
            catch (cleanupError) {
                failures.push(String(cleanupError));
            }
            if (failures.length)
                throw new Error(`Creation failed (${String(error)}); cleanup incomplete in ${finalDirectory}: ${failures.join('; ')}`);
        }
        throw error;
    }
    finally {
        await rm(temp, { recursive: true, force: true });
    }
    return pathsResult(workDir, name);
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
        if (!await regularFile(folder, candidate.filename) || !await regularFile(folder, md))
            throw new Error('The HTML/Markdown pair recorded in slide metadata is missing or unsafe.');
        return { folder, filename: candidate.filename, theme: candidate.theme };
    }
    const entries = await readdir(folder, { withFileTypes: true });
    if (entries.some(entry => entry.isSymbolicLink() && /\.(?:html|md)$/i.test(entry.name)))
        throw new Error('Legacy slide folder contains symbolic links that could make its target ambiguous.');
    const htmlFiles = entries.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.html')).map(entry => entry.name);
    const markdownFiles = entries.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.md')).map(entry => entry.name);
    const pairs = htmlFiles.filter(name => markdownFiles.includes(markdownFilename(name)));
    if (pairs.length !== 1 || htmlFiles.length !== 1 || markdownFiles.length !== 1 || !isSafeHtmlFilename(pairs[0]) || !await regularFile(folder, pairs[0]) || !await regularFile(folder, markdownFilename(pairs[0])))
        throw new Error('Legacy slide folder must contain exactly one safe HTML/Markdown pair.');
    return { folder, filename: pairs[0], theme: undefined };
}
async function reviseSlide(workDir, markdown, requestedFilename, requestedTheme) {
    const name = outputFilename(requestedFilename);
    const existing = await locateExisting(workDir);
    const theme = requestedTheme ?? existing.theme ?? defaultTheme;
    const oldMarkdown = markdownFilename(existing.filename);
    const newMarkdown = markdownFilename(name);
    const temp = path.join(existing.folder, `.revise-${randomBytes(12).toString('hex')}.tmp`);
    await mkdir(temp, { recursive: false });
    let preserveTemp = false;
    try {
        const html = await renderMarkdown(markdown, theme, temp);
        await writeFile(path.join(temp, name), html, { encoding: 'utf8', flag: 'wx' });
        await writeFile(path.join(temp, newMarkdown), markdown, { encoding: 'utf8', flag: 'wx' });
        const metadata = { version: metadataVersion, filename: name, theme };
        await writeFile(path.join(temp, metadataName), JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
        const oldNames = [existing.filename, oldMarkdown];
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
        for (const file of [existing.filename, oldMarkdown]) {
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
                const destination = path.join(existing.folder, file);
                await copyFile(path.join(temp, file), destination, constants.COPYFILE_EXCL);
                const info = await lstat(destination);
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
                    await copyFile(path.join(backupFolder, String(index)), path.join(existing.folder, backups[index]), constants.COPYFILE_EXCL);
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
    finally {
        if (!preserveTemp)
            await rm(temp, { recursive: true, force: true });
    }
    return pathsResult(workDir, name);
}
function toolError(error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const validationError = error instanceof ContentValidationError;
    const details = validationError
        ? { code: error.code, reason: error.reason, details: error.details ?? getValidationHint(error.reason) }
        : { code: 'SLIDE_GENERATION_FAILED', reason: errorMessage };
    console.error('Slide conversion failed:', error);
    return { isError: true, content: [{ type: 'text', text: `スライドの生成・修正に失敗しました。原因: ${errorMessage}` }], structuredContent: details };
}
const server = new McpServer({ name: 'marp-mcp', version: '1.0.0' });
const sharedSchema = {
    filename: z.string().trim().min(1).describe('出力ファイル名（.htmlは省略可能）'),
    markdown: z.string().describe('Marp形式のMarkdown本文全体'),
    theme: themeSchema.optional().describe('スライドテーマ'),
};
server.registerTool('create_marp_slide', {
    description: 'Marp形式のMarkdownからHTMLスライドを生成します。返されたmarkdownPathを読み、最終応答にworkDir・htmlPath・markdownPathを含めてください。',
    inputSchema: sharedSchema,
}, async ({ markdown, filename, theme }) => {
    try {
        const result = await serialize(() => createSlide(markdown, filename, theme ?? defaultTheme));
        return { content: [{ type: 'text', text: `${JSON.stringify(result, null, 2)}\nユーザーへの最終応答に workDir、htmlPath、markdownPath を必ず記載してください。markdownPath の内容を読み、必要な修正後は revise_marp_slide に Markdown 全文を渡してください。` }] };
    }
    catch (error) {
        return toolError(error);
    }
});
server.registerTool('revise_marp_slide', {
    description: '既存スライドを修正します。workDirで対象を指定し、修正版Markdown全文を渡してください。',
    inputSchema: {
        workDir: z.string().describe('create_marp_slideが返したGUID'),
        ...sharedSchema,
    },
}, async ({ workDir, markdown, filename, theme }) => {
    try {
        const result = await serialize(() => reviseSlide(workDir, markdown, filename, theme));
        return { content: [{ type: 'text', text: `${JSON.stringify(result, null, 2)}\nユーザーへの最終応答に workDir、htmlPath、markdownPath を必ず記載してください。markdownPath の内容を読み、必要な修正後は revise_marp_slide に Markdown 全文を渡してください。` }] };
    }
    catch (error) {
        return toolError(error);
    }
});
try {
    await server.connect(new StdioServerTransport());
}
catch (error) {
    console.error('MCP server failed to start:', error);
    process.exitCode = 1;
}
