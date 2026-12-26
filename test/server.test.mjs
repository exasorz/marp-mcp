import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverPath = path.resolve('dist/index.js');

test('custom themes can be registered from an environment-selected directory', async (t) => {
  const root = await mkdtemp(path.join(path.resolve('.'), 'marp-theme-test-'));
  const output = path.join(root, 'output');
  const themes = path.join(root, 'themes');
  await mkdir(themes);
  await writeFile(path.join(themes, 'corporate.css'), '/* @theme corporate */\n@import "default";\nsection { background: #f5f7fa; color: #123456; }\nh1 { color: #0067b8; }');
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: output, MARP_THEME_DIR: themes, MARP_DEFAULT_THEME: 'corporate' }, stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'custom', markdown: '# Corporate' } });
  assert.notEqual(result.isError, true, result.content[0].text);
  const data = JSON.parse(result.content[0].text.slice(0, result.content[0].text.indexOf('\nユーザー')));
  const html = await readFile(path.join(output, path.basename(data.workDir), 'custom.html'), 'utf8');
  assert.match(html, /Corporate/);
  assert.match(html, /#123456/i);
  assert.match(html, /corporate/i);
  assert.match(html, /font-family/);
  const revised = await client.callTool({ name: 'revise_marp_slide', arguments: { workDir: data.workDir, filename: 'custom', markdown: '# Revised' } });
  assert.notEqual(revised.isError, true, revised.content[0].text);
  assert.match(await readFile(path.join(output, path.basename(data.workDir), 'custom.html'), 'utf8'), /#123456/i);
  const builtin = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'builtin', markdown: '# Builtin', theme: 'gaia' } });
  assert.notEqual(builtin.isError, true, builtin.content[0].text);
});

test('invalid custom theme configuration fails at startup', async (t) => {
  const root = await mkdtemp(path.join(path.resolve('.'), 'marp-theme-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const themeFile = path.join(root, 'theme.css');
  for (const [css, error] of [
    ['/* @theme gaia */\nsection { color: red; }', /already registered/],
    ['/* @theme unsafe */\nsection { background: url(https://example.test/a); }', /external CSS resource/],
    ['/* @theme unsafe */\n@import "https://example.test/theme.css";', /unsupported CSS at-rule/],
    ['section { color: red; }', /@theme/],
  ]) {
    await writeFile(themeFile, css);
    const result = spawnSync(process.execPath, [serverPath], { env: { ...getDefaultEnvironment(), MARP_THEME_DIR: root }, encoding: 'utf8', timeout: 10000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  }
});

test('MCP stdio converts slides and enforces output and resource rules', async (t) => {
  const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-mcp-test-'));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, MARP_DEFAULT_THEME: 'gaia', MARP_BASE_URI: 'https://example.test/slides/' }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ['convert_image', 'create_marp_slide', 'revise_marp_slide']);
  const call = (arguments_) => client.callTool({ name: 'create_marp_slide', arguments: arguments_ });
  const original = '---\ntitle: hello\nmarp: false\n---\n# Hello\n\n<b>World</b>';
  const created = await call({ markdown: original, filename: '../hello name' });
  assert.notEqual(created.isError, true, created.content[0].text);
  const text = created.content[0].text;
  assert.match(text, /https:\/\/example\.test\/slides\//);
  assert.match(text, /%20/);
  assert.match(text, /最終応答/);
  const data = JSON.parse(text.slice(0, text.indexOf('\nユーザー')));
  assert.match(data.workDir, /^\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const guid = data.workDir.slice(1);
  assert.equal(data.htmlPath, `https://example.test/slides/${guid}/--hello%20name.html`);
  assert.equal(data.markdownPath, `https://example.test/slides/${guid}/--hello%20name.md`);
  const outputFolder = path.join(dir, guid);
  const htmlFile = path.join(outputFolder, '--hello name.html');
  const markdownFile = path.join(outputFolder, '--hello name.md');
  assert.equal(await readFile(markdownFile, 'utf8'), original);
  let html = await readFile(htmlFile, 'utf8');
  assert.match(html, /Hello/);
  assert.match(html, /<b>World<\/b>/);
  assert.match(html, /gaia/i);
  const replaced = await call({ markdown: '# Second', filename: '../hello name', theme: 'uncover' });
  assert.notEqual(replaced.isError, true, replaced.content[0].text);
  const second = JSON.parse(replaced.content[0].text.slice(0, replaced.content[0].text.indexOf('\nユーザー')));
  assert.notEqual(second.workDir, data.workDir);
  assert.equal(await readFile(path.join(dir, path.basename(second.workDir), '--hello name.md'), 'utf8'), '# Second');
  html = await readFile(path.join(dir, path.basename(second.workDir), '--hello name.html'), 'utf8');
  assert.match(html, /Second/);
  assert.match(html, /uncover/i);
  assert.match(await readFile(htmlFile, 'utf8'), /Hello/);
  const invalid = await call({ markdown: '# X', filename: 'invalid', theme: 'unknown' });
  assert.equal(invalid.isError, true);
  for (const markdown of ['<script>alert(1)</script>', '<img src="https://example.test/a.png" onerror="alert(1)">', '<img src="https://example.test/a.png" srcset="https://example.test/b.png 2x">', '<style>@import "https://example.test/a.css";</style>']) {
    const result = await call({ markdown, filename: 'unsafe' });
    assert.equal(result.isError, true, markdown);
    assert.match(result.content[0].text, /原因:/);
    assert.equal(result.structuredContent.code, 'UNSAFE_STANDALONE_CONTENT');
    assert.ok(result.structuredContent.reason);
    assert.ok(result.structuredContent.details);
  }
  const unsafeCss = await call({ filename: 'unsafe', markdown: '<div style="color:red} x{background:url(https://example.test/x)">x</div>' });
  assert.equal(unsafeCss.isError, true);
  assert.match(unsafeCss.structuredContent.details, /https:\/\/example\.test\/x/);
  assert.match(unsafeCss.structuredContent.details, /Suggested fix:/);
  const results = await Promise.all([call({ markdown: '# One', filename: 'one' }), call({ markdown: '# Two', filename: 'two' })]);
  assert.ok(results.every((r) => !r.isError));
  const files = await readdir(dir);
  assert.equal(files.some((name) => name.endsWith('.tmp')), false);
});

test('revision preserves identity, theme, and contents on failure; supports renames', async (t) => {
  const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-revise-test-'));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, MARP_DEFAULT_THEME: 'default', MARP_BASE_URI: 'https://example.test/slides' }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  const call = (name, arguments_) => client.callTool({ name, arguments: arguments_ });
  const unpack = result => JSON.parse(result.content[0].text.slice(0, result.content[0].text.indexOf('\nユーザー')));
  const result = await call('create_marp_slide', { filename: 'first', markdown: '# Original', theme: 'uncover' });
  assert.notEqual(result.isError, true, result.content[0].text);
  const created = unpack(result);
  const workdir = path.join(dir, path.basename(created.workDir));
  const updatedResult = await call('revise_marp_slide', { workDir: created.workDir, filename: 'first', markdown: '# Revised' });
  assert.notEqual(updatedResult.isError, true, updatedResult.content[0].text);
  const updated = unpack(updatedResult);
  assert.equal(updated.workDir, created.workDir);
  assert.equal(updated.htmlPath, created.htmlPath);
  assert.equal(updated.markdownPath, created.markdownPath);
  assert.equal(await readFile(path.join(workdir, 'first.md'), 'utf8'), '# Revised');
  assert.match(await readFile(path.join(workdir, 'first.html'), 'utf8'), /uncover/i);
  const html = await readFile(path.join(workdir, 'first.html'), 'utf8');
  const invalid = await call('revise_marp_slide', { workDir: created.workDir, filename: 'first', markdown: '<script>alert(1)</script>' });
  assert.equal(invalid.isError, true);
  assert.equal(await readFile(path.join(workdir, 'first.md'), 'utf8'), '# Revised');
  assert.equal(await readFile(path.join(workdir, 'first.html'), 'utf8'), html);
  const renamed = await call('revise_marp_slide', { workDir: created.workDir, filename: 'new name.html', markdown: '# Renamed', theme: 'gaia' });
  assert.notEqual(renamed.isError, true, renamed.content[0].text);
  const changed = unpack(renamed);
  assert.equal(changed.workDir, created.workDir);
  assert.equal(changed.markdownPath, `https://example.test/slides${created.workDir}/new%20name.md`);
  assert.equal(changed.htmlPath, `https://example.test/slides${created.workDir}/new%20name.html`);
  assert.equal(await readFile(path.join(workdir, 'new name.md'), 'utf8'), '# Renamed');
  assert.match(await readFile(path.join(workdir, 'new name.html'), 'utf8'), /gaia/i);
  assert.equal((await readdir(workdir)).includes('first.md'), false);
  assert.equal((await readdir(workdir)).includes('first.html'), false);
  const inherited = await call('revise_marp_slide', { workDir: created.workDir, filename: 'new name', markdown: '# Again' });
  assert.notEqual(inherited.isError, true, inherited.content[0].text);
  assert.match(await readFile(path.join(workdir, 'new name.html'), 'utf8'), /gaia/i);
  const escaped = await call('revise_marp_slide', { workDir: '../outside', filename: 'bad', markdown: '# Bad' });
  assert.equal(escaped.isError, true);
  await writeFile(path.join(workdir, 'collision.md'), 'keep');
  const collision = await call('revise_marp_slide', { workDir: created.workDir, filename: 'collision', markdown: '# Not saved' });
  assert.equal(collision.isError, true);
  assert.equal(await readFile(path.join(workdir, 'collision.md'), 'utf8'), 'keep');
  assert.equal(await readFile(path.join(workdir, 'new name.md'), 'utf8'), '# Again');
  const before = await readdir(workdir);
  const renderFailure = await call('revise_marp_slide', { workDir: created.workDir, filename: 'new name', markdown: '---\ndescription: text\n---\n# unsupported metadata' });
  assert.equal(renderFailure.isError, true);
  assert.equal(await readFile(path.join(workdir, 'new name.md'), 'utf8'), '# Again');
  assert.equal(renderFailure.structuredContent.workDir, created.workDir);
  assert.ok(renderFailure.structuredContent.markdownPath);
  const savedAttempt = path.basename(new URL(renderFailure.structuredContent.markdownPath).pathname);
  assert.equal(await readFile(path.join(workdir, decodeURIComponent(savedAttempt)), 'utf8'), '---\ndescription: text\n---\n# unsupported metadata');
  assert.ok((await readdir(workdir)).length > before.length);
  const parallel = await Promise.all(['# First parallel', '# Second parallel'].map(markdown => call('revise_marp_slide', { workDir: created.workDir, filename: 'new name', markdown })));
  assert.ok(parallel.every(item => !item.isError));
  const finalMarkdown = await readFile(path.join(workdir, 'new name.md'), 'utf8');
  assert.ok(['# First parallel', '# Second parallel'].includes(finalMarkdown));
  assert.ok((await readFile(path.join(workdir, 'new name.html'), 'utf8')).includes(finalMarkdown.slice(2)));
});

test('failed slide generation persists source Markdown and supports recovery', async (t) => {
  const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-failure-test-'));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  const markdown = '# Problem\n\n<script>alert(1)</script>';
  const failed = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'draft', markdown, theme: 'gaia' } });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.code, 'UNSAFE_STANDALONE_CONTENT');
  const details = failed.structuredContent;
  assert.match(details.workDir, /^\/[0-9a-f-]{36}$/);
  assert.equal(details.workDir, `/${path.basename(details.workDir)}`);
  assert.equal(details.markdownPath, `/${path.basename(details.workDir)}/draft.md`);
  assert.equal(await readFile(path.join(dir, path.basename(details.workDir), 'draft.md'), 'utf8'), markdown);
  assert.ok(!(await readdir(path.join(dir, path.basename(details.workDir)))).includes('draft.html'));
  assert.match(failed.content[0].text, /revise_marp_slide/);
  const recovered = await client.callTool({ name: 'revise_marp_slide', arguments: { workDir: details.workDir, filename: 'draft', markdown: '# Fixed' } });
  assert.notEqual(recovered.isError, true, recovered.content[0].text);
  assert.equal(await readFile(path.join(dir, path.basename(details.workDir), 'draft.md'), 'utf8'), '# Fixed');
  assert.match(await readFile(path.join(dir, path.basename(details.workDir), 'draft.html'), 'utf8'), /gaia/i);
});

test('legacy directories and symbolic link targets are handled safely', async (t) => {
  const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-legacy-test-'));
  const outside = await mkdtemp(path.join(path.resolve('.'), 'marp-outside-test-'));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, MARP_DEFAULT_THEME: 'uncover' }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  await client.connect(transport);
  const workDir = randomUUID();
  await mkdir(path.join(dir, workDir));
  await writeFile(path.join(dir, workDir, 'old.md'), '# Old');
  await writeFile(path.join(dir, workDir, 'old.html'), 'old');
  const update = (args) => client.callTool({ name: 'revise_marp_slide', arguments: args });
  const result = await update({ workDir, filename: 'old', markdown: '# Updated' });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.match(await readFile(path.join(dir, workDir, 'old.html'), 'utf8'), /uncover/i);
  assert.equal(await readFile(path.join(dir, workDir, 'old.md'), 'utf8'), '# Updated');
  await writeFile(path.join(dir, workDir, '.marp-mcp.json'), '{bad-json');
  const invalidMetadata = await update({ workDir, filename: 'old', markdown: '# Unexpected' });
  assert.equal(invalidMetadata.isError, true);
  assert.equal(await readFile(path.join(dir, workDir, 'old.md'), 'utf8'), '# Updated');
  const ambiguous = randomUUID();
  await mkdir(path.join(dir, ambiguous));
  for (const name of ['a.html', 'a.md', 'b.html', 'b.md']) await writeFile(path.join(dir, ambiguous, name), 'original');
  const rejectedAmbiguous = await update({ workDir: ambiguous, filename: 'a', markdown: '# Unexpected' });
  assert.equal(rejectedAmbiguous.isError, true);
  assert.equal(await readFile(path.join(dir, ambiguous, 'a.md'), 'utf8'), 'original');
  const id = randomUUID();
  try { await symlink(outside, path.join(dir, id), 'junction'); } catch (error) { if (error.code === 'EPERM') return; throw error; }
  await writeFile(path.join(outside, 'old.md'), 'untouched');
  await writeFile(path.join(outside, 'old.html'), 'untouched');
  const rejected = await update({ workDir: id, filename: 'old', markdown: '# Attack' });
  assert.equal(rejected.isError, true);
  assert.equal(await readFile(path.join(outside, 'old.md'), 'utf8'), 'untouched');
});

test('absolute filesystem and UNC base URI map public paths without copying', async (t) => {
  for (const base of [path.join(path.resolve('.'), 'public-slides'), '\\\\server\\share\\slides']) {
    const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-public-test-'));
    const client = new Client({ name: 'test', version: '1.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, MARP_BASE_URI: base }, stderr: 'pipe' });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slide', markdown: '# Hi' } });
      assert.notEqual(result.isError, true, result.content[0].text);
      const data = JSON.parse(result.content[0].text.slice(0, result.content[0].text.indexOf('\nユーザー')));
      const pathFlavor = base.startsWith('\\\\') ? path.win32 : path;
      assert.equal(data.htmlPath, pathFlavor.join(base, path.basename(data.workDir), 'slide.html'));
      assert.equal(data.markdownPath, pathFlavor.join(base, path.basename(data.workDir), 'slide.md'));
      assert.equal(await readFile(path.join(dir, path.basename(data.workDir), 'slide.md'), 'utf8'), '# Hi');
    } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
  }
});

test('public paths default to output-root-relative paths', async (t) => {
  const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-mcp-test-'));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  const missingName = await client.callTool({ name: 'create_marp_slide', arguments: { markdown: '# Safe' } });
  assert.equal(missingName.isError, true);
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { markdown: '# Safe', filename: 'slide' } });
  assert.notEqual(result.isError, true);
  const data = JSON.parse(result.content[0].text.slice(0, result.content[0].text.indexOf('\nユーザー')));
  assert.equal(data.htmlPath, `/${path.basename(data.workDir)}/slide.html`);
  assert.equal(data.markdownPath, `/${path.basename(data.workDir)}/slide.md`);
  assert.equal(await readFile(path.join(dir, path.basename(data.workDir), 'slide.md'), 'utf8'), '# Safe');
  assert.match(await readFile(path.join(dir, path.basename(data.workDir), 'slide.html'), 'utf8'), /Safe/);
  const reused = await client.callTool({ name: 'revise_marp_slide', arguments: { workDir: data.workDir, filename: 'slide', markdownPath: data.markdownPath } });
  assert.notEqual(reused.isError, true, reused.content[0].text);
  const legacy = await client.callTool({ name: 'revise_marp_slide', arguments: { workDir: path.basename(data.workDir), filename: 'slide', markdown: '# Legacy' } });
  assert.notEqual(legacy.isError, true, legacy.content[0].text);
  assert.equal(legacy.structuredContent.workDir, data.workDir);
  const invalidPath = path.join(path.resolve('.'), 'marp-base-test-' + randomUUID());
  const invalidTransport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: invalidPath, MARP_BASE_URI: 'relative/path' }, stderr: 'pipe' });
  const invalidClient = new Client({ name: 'test', version: '1.0' });
  await assert.rejects(invalidClient.connect(invalidTransport));
  await invalidTransport.close();
});

