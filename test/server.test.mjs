import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverPath = path.resolve('dist/index.js');

test('MCP stdio converts slides and enforces output and resource rules', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marp-mcp-test-'));
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, MARP_DEFAULT_THEME: 'gaia', MARP_BASE_URL: 'https://example.test/slides/' }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools[0].name, 'create_marp_slide');
  const call = (arguments_) => client.callTool({ name: 'create_marp_slide', arguments: arguments_ });
  const created = await call({ markdown: '---\ntitle: hello\nmarp: false\n---\n# Hello\n\n<b>World</b>', filename: '../hello name' });
  assert.notEqual(created.isError, true, created.content[0].text);
  const text = created.content[0].text;
  assert.match(text, /https:\/\/example\.test\/slides\//);
  assert.match(text, /%20/);
  assert.match(text, /最終応答/);
  const data = JSON.parse(text.slice(0, text.indexOf('\nユーザー')));
  assert.equal(path.dirname(data.filePath), dir);
  let html = await readFile(data.filePath, 'utf8');
  assert.match(html, /Hello/);
  assert.match(html, /<b>World<\/b>/);
  assert.match(html, /gaia/i);
  const replaced = await call({ markdown: '# Second', filename: '../hello name', theme: 'uncover' });
  assert.notEqual(replaced.isError, true, replaced.content[0].text);
  html = await readFile(data.filePath, 'utf8');
  assert.match(html, /Second/);
  assert.match(html, /uncover/i);
  const invalid = await call({ markdown: '# X', theme: 'unknown' });
  assert.equal(invalid.isError, true);
  for (const markdown of ['![image](https://example.test/a.png)', '<script>alert(1)</script>', '<img src="https://example.test/a.png">', '<style>@import "https://example.test/a.css";</style>']) {
    const result = await call({ markdown });
    assert.equal(result.isError, true, markdown);
    assert.match(result.content[0].text, /原因:/);
    assert.equal(result.structuredContent.code, 'UNSAFE_STANDALONE_CONTENT');
    assert.ok(result.structuredContent.reason);
    assert.ok(result.structuredContent.details);
  }
  const unsafeCss = await call({ markdown: '<div style="color:red} x{background:url(https://example.test/x)">x</div>' });
  assert.equal(unsafeCss.isError, true);
  assert.match(unsafeCss.structuredContent.details, /https:\/\/example\.test\/x/);
  assert.match(unsafeCss.structuredContent.details, /Suggested fix:/);
  const results = await Promise.all([call({ markdown: '# One' }), call({ markdown: '# Two' })]);
  assert.ok(results.every((r) => !r.isError));
  const files = await readdir(dir);
  assert.equal(files.some((name) => name.startsWith('.marp-mcp-')), false);
});

test('optional URL is omitted and symlink destination is not followed', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marp-mcp-test-'));
  const targetDir = await mkdtemp(path.join(os.tmpdir(), 'marp-mcp-target-'));
  const target = path.join(targetDir, 'target.html');
  await writeFile(target, 'original');
  const client = new Client({ name: 'test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); await rm(targetDir, { recursive: true, force: true }); });
  await client.connect(transport);
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { markdown: '# Safe' } });
  assert.notEqual(result.isError, true);
  assert.doesNotMatch(result.content[0].text, /"url"/);
  try { await symlink(target, path.join(dir, 'link.html')); } catch (error) { if (error.code === 'EPERM') return; throw error; }
  await client.callTool({ name: 'create_marp_slide', arguments: { markdown: '# Safe', filename: 'link' } });
  assert.equal(await readFile(target, 'utf8'), 'original');
});

