import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const validPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
const key = '736563726574';
const salt = '68656c6c6f';

async function setup(t, proxyEnv = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marp-proxy-test-'));
  const client = new Client({ name: 'proxy-test', version: '1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js')], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, ...proxyEnv }, stderr: 'pipe' });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  return { dir, client };
}

async function proxy(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const sourceFromRequest = req => {
  const parts = req.url.split('/');
  const signature = parts[1];
  const signed = `/${parts.slice(2).join('/')}`;
  assert.equal(signature, createHmac('sha256', Buffer.from(key, 'hex')).update(Buffer.from(salt, 'hex')).update(signed).digest('base64url'));
  assert.match(signed, /^\/rs:fit:0:0\//);
  assert.ok(signed.endsWith('.png'));
  return Buffer.from(parts.slice(3).join('').slice(0, -4), 'base64url').toString('utf8');
};

test('signed proxy embeds Markdown and background images; preserves original Markdown', async t => {
  const sources = [];
  const endpoint = await proxy(t, (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    try { sources.push(sourceFromRequest(req)); res.writeHead(200, { 'content-type': 'image/png' }); res.end(validPng); }
    catch { res.writeHead(400); res.end(); }
  });
  const { dir, client } = await setup(t, { MARP_ENABLE_EXTERNAL_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt });
  const markdown = '# Title\n\n![image](https://test.com/path/to/file.png)\n\n---\n\n![bg](http://192.168.1.2/diagram.svg)\n\n[link](https://not-fetched.test)';
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slides', markdown } });
  assert.notEqual(result.isError, true, result.content[0].text);
  const output = result.structuredContent;
  assert.deepEqual(output.warnings, []);
  assert.deepEqual(sources, ['https://test.com/path/to/file.png', 'http://192.168.1.2/diagram.svg']);
  assert.equal(await readFile(path.join(dir, output.workDir, 'slides.md'), 'utf8'), markdown);
  const html = await readFile(path.join(dir, output.workDir, 'slides.html'), 'utf8');
  assert.match(html, /data:image\/png;base64,/);
  assert.doesNotMatch(html, /https:\/\/test\.com\/path\/to\/file\.png/);
  const revisedMarkdown = '![Updated](https://test.com/new.svg)';
  const revised = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slides', workDir: output.workDir, markdown: revisedMarkdown } });
  assert.notEqual(revised.isError, true, revised.content[0].text);
  assert.equal(await readFile(path.join(dir, output.workDir, 'slides.md'), 'utf8'), revisedMarkdown);
  assert.match(await readFile(path.join(dir, output.workDir, 'slides.html'), 'utf8'), /data:image\/png;base64,/);
});

test('disabled external images reject untrusted URLs without checking proxy configuration', async t => {
  const { client, dir } = await setup(t, { MARP_ENABLE_EXTERNAL_IMAGES: 'false', MARP_IMAGE_PROXY_URI: 'not-a-url', MARP_IMAGE_PROXY_KEY: 'invalid' });
  const created = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slide', markdown: '# A' } });
  assert.notEqual(created.isError, true, created.content[0].text);
  const markdownPath = path.join(dir, created.structuredContent.workDir, 'slide.md');
  const htmlPath = path.join(dir, created.structuredContent.workDir, 'slide.html');
  const oldHtml = await readFile(htmlPath, 'utf8');
  const markdown = '# A\n\n![diagram](https://test.com/image.svg)';
  const rejected = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'invalid', markdown } });
  assert.equal(rejected.isError, true);
  assert.equal(await readFile(rejected.structuredContent.markdownPath, 'utf8'), markdown);
  const revised = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slide', workDir: created.structuredContent.workDir, markdown } });
  assert.equal(revised.isError, true);
  assert.equal(await readFile(revised.structuredContent.markdownPath, 'utf8'), markdown);
  assert.equal(await readFile(markdownPath, 'utf8'), '# A');
  assert.equal(await readFile(htmlPath, 'utf8'), oldHtml);
  const codeMarkdown = '`![not an image](https://test.com/code.png)`\n\n[link](https://test.com/link)';
  const codeResult = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slide', workDir: created.structuredContent.workDir, markdown: codeMarkdown } });
  assert.notEqual(codeResult.isError, true, codeResult.content[0].text);
  assert.deepEqual(codeResult.structuredContent.warnings, []);
});

test('trusted hosts are fetched directly when proxy mode is off', async t => {
  let hits = 0;
  const source = await proxy(t, (req, res) => {
    hits++;
    if (req.url === '/safe-redirect') { res.writeHead(302, { location: '/image.png' }); res.end(); return; }
    if (req.url === '/unsafe-redirect') { res.writeHead(302, { location: 'http://localhost:1/secret' }); res.end(); return; }
    if (req.url === '/image.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end('<svg/>'); return; }
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(validPng);
  });
  const { dir, client } = await setup(t, { MARP_ENABLE_EXTERNAL_IMAGES: 'false', MARP_TRUSTED_IMAGE_HOSTS: `*.trusted.test,127.0.0.1:${new URL(source).port}` });
  const markdown = `![image](${source}/image.png)`;
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'trusted', markdown } });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.equal(hits, 1);
  assert.equal(result.structuredContent.warnings.length, 0);
  assert.equal(await readFile(path.join(dir, result.structuredContent.workDir, 'trusted.md'), 'utf8'), markdown);
  assert.match(await readFile(path.join(dir, result.structuredContent.workDir, 'trusted.html'), 'utf8'), /data:image\/png;base64,/);
  const unknown = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'untrusted', markdown: '![bad](https://untrusted.test/image.png)' } });
  assert.equal(unknown.isError, true);
  assert.equal(hits, 1);
  const redirected = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'redirect', markdown: `![image](${source}/safe-redirect)` } });
  assert.notEqual(redirected.isError, true, redirected.content[0].text);
  assert.equal(hits, 3);
  const invalidRedirect = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'redirect', markdown: `![image](${source}/unsafe-redirect)` } });
  assert.equal(invalidRedirect.isError, true);
  const svg = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'svg', markdown: `![image](${source}/image.svg)` } });
  assert.equal(svg.isError, true);
  assert.equal(hits, 4);
  const wildcard = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'wildcard', markdown: '![image](https://cdn.trusted.test/image.png)' } });
  assert.notEqual(wildcard.isError, true, wildcard.content[0].text);
  assert.equal(wildcard.structuredContent.warnings.length, 1);
  assert.match(wildcard.structuredContent.warnings[0], /image request failed/);
  assert.equal(hits, 4);
  const apex = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'apex', markdown: '![image](https://trusted.test/image.png)' } });
  assert.equal(apex.isError, true);
  assert.equal(hits, 4);
  const evil = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'evil', markdown: '![image](https://nottrusted.test/image.png)' } });
  assert.equal(evil.isError, true);
  assert.equal(hits, 4);
});

test('external image mode validates proxy settings and health before startup', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marp-health-test-'));
  const client = new Client({ name: 'health-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js')], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, MARP_ENABLE_EXTERNAL_IMAGES: 'true', MARP_IMAGE_PROXY_URI: 'http://127.0.0.1:1', MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt }, stderr: 'pipe' });
  try { await assert.rejects(client.connect(transport)); }
  finally { await transport.close().catch(() => undefined); await rm(dir, { recursive: true, force: true }); }
  const invalidDir = await mkdtemp(path.join(os.tmpdir(), 'marp-flag-test-'));
  const invalidClient = new Client({ name: 'flag-test', version: '1' });
  const invalidTransport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js')], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: invalidDir, MARP_ENABLE_EXTERNAL_IMAGES: 'yes' }, stderr: 'pipe' });
  try { await assert.rejects(invalidClient.connect(invalidTransport)); }
  finally { await invalidTransport.close().catch(() => undefined); await rm(invalidDir, { recursive: true, force: true }); }
});

test('proxy redirects and invalid PNG responses are not followed or embedded', async t => {
  let targetHits = 0;
  const endpoint = await proxy(t, (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    if (req.url.startsWith('/target')) { targetHits++; res.end(); return; }
    const source = sourceFromRequest(req);
    if (source.endsWith('/redirect')) { res.writeHead(302, { location: '/target' }); res.end(); }
    else { res.writeHead(200, { 'content-type': 'image/png' }); res.end('not a PNG'); }
  });
  const { client, dir } = await setup(t, { MARP_ENABLE_EXTERNAL_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt, MARP_TRUSTED_IMAGE_HOSTS: '*.trusted.test' });
  const markdown = '# A\n\n![redirect](https://example.test/redirect)\n\n![bad](https://example.test/bad)';
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slide', markdown } });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.equal(result.structuredContent.warnings.length, 2);
  assert.equal(targetHits, 0);
  const html = await readFile(path.join(dir, result.structuredContent.workDir, 'slide.html'), 'utf8');
  assert.match(html, /redirect/);
  assert.match(html, /bad/);
});
