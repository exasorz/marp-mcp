import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const validPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
const key = '736563726574';
const salt = '68656c6c6f';

async function setup(t, proxyEnv = {}) {
  const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-proxy-test-'));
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

test('signed proxy embeds Markdown, background, and HTML images while preserving attributes and source Markdown', async t => {
  const sources = [];
  let healthHits = 0;
  const endpoint = await proxy(t, (req, res) => {
    if (req.url === '/health') { healthHits++; res.writeHead(200); res.end('ok'); return; }
    try { sources.push(sourceFromRequest(req)); res.writeHead(200, { 'content-type': 'image/png' }); res.end(validPng); }
    catch { res.writeHead(400); res.end(); }
  });
  const { dir, client } = await setup(t, { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt, MARP_TRUSTED_IMAGE_HOSTS: 'test.com' });
  assert.ok(healthHits > 0);
  const markdown = '# Title\n\n![image](https://test.com/path/to/file.png)\n\n---\n\n![bg](http://192.168.1.2/diagram.svg)\n\n<img src="https://test.com/photo.png" width="320" height="180" alt="Photo">\n\n[link](https://not-fetched.test)';
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slides', markdown } });
  assert.notEqual(result.isError, true, result.content[0].text);
  const output = result.structuredContent;
  assert.deepEqual(output.warnings, []);
  assert.deepEqual(sources, ['https://test.com/path/to/file.png', 'http://192.168.1.2/diagram.svg', 'https://test.com/photo.png']);
  assert.equal(await readFile(path.join(dir, path.basename(output.workDir), 'slides.md'), 'utf8'), markdown);
  const html = await readFile(path.join(dir, path.basename(output.workDir), 'slides.html'), 'utf8');
  assert.ok((html.match(/data:image\/png;base64,/g) ?? []).length >= 3);
  for (const source of sources) assert.ok(!html.includes(source), source);
  const imageTag = html.match(/<img\b(?=[^>]*\balt="Photo")[^>]*>/i)?.[0];
  assert.ok(imageTag, 'HTML image with preserved alt exists');
  assert.match(imageTag, /\bsrc="data:image\/png;base64,/i);
  assert.match(imageTag, /\bwidth="320"/i);
  assert.match(imageTag, /\bheight="180"/i);
  const revisedMarkdown = '# Revised\n\n![Updated](https://test.com/new.svg)\n\n<img src="http://test.com/new.png" width="42" height="24" alt="Revised photo">';
  const revised = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slides', workDir: output.workDir, markdown: revisedMarkdown } });
  assert.notEqual(revised.isError, true, revised.content[0].text);
  assert.equal(revised.structuredContent.workDir, output.workDir);
  assert.equal(await readFile(path.join(dir, path.basename(output.workDir), 'slides.md'), 'utf8'), revisedMarkdown);
  assert.deepEqual(sources.slice(3), ['https://test.com/new.svg', 'http://test.com/new.png']);
  const revisedHtml = await readFile(path.join(dir, path.basename(output.workDir), 'slides.html'), 'utf8');
  const revisedImage = revisedHtml.match(/<img\b(?=[^>]*\balt="Revised photo")[^>]*>/i)?.[0];
  assert.ok(revisedImage);
  assert.match(revisedImage, /\bsrc="data:image\/png;base64,/i);
  assert.match(revisedImage, /\bwidth="42"/i);
  assert.match(revisedImage, /\bheight="24"/i);
});

test('disabled or unset images are omitted without proxy or direct requests, including on revision', async t => {
  let hits = 0;
  const source = await proxy(t, (req, res) => { hits++; res.writeHead(200, { 'content-type': 'image/png' }); res.end(validPng); });
  for (const flag of [undefined, 'false']) {
    const env = { MARP_IMAGE_PROXY_URI: 'not-a-url', MARP_IMAGE_PROXY_KEY: 'invalid', MARP_TRUSTED_IMAGE_HOSTS: `127.0.0.1:${new URL(source).port}` };
    if (flag !== undefined) env.MARP_ENABLE_IMAGES = flag;
    const { client, dir } = await setup(t, env);
    const markdown = `# A\n\n![diagram](${source}/diagram.png)\n\n---\n\n![bg](${source}/bg.png)\n\n<img src="${source}/photo.png" width="50" height="25" alt="Photo">\n\n[link](${source}/link)`;
    const created = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slide', markdown } });
    assert.notEqual(created.isError, true, created.content[0].text);
    const workdir = path.join(dir, path.basename(created.structuredContent.workDir));
    assert.equal(await readFile(path.join(workdir, 'slide.md'), 'utf8'), markdown);
    const html = await readFile(path.join(workdir, 'slide.html'), 'utf8');
    assert.match(html, /#?A/);
    assert.doesNotMatch(html, /<img\b/i);
    for (const suffix of ['/diagram.png', '/bg.png', '/photo.png']) assert.ok(!html.includes(source + suffix));
    assert.ok(html.includes(source + '/link'));
    const revisedMarkdown = `# Revised\n\n![new](${source}/new.png)\n\n<img src="${source}/revised.png" alt="Revised">`;
    const revised = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slide', workDir: created.structuredContent.workDir, markdown: revisedMarkdown } });
    assert.notEqual(revised.isError, true, revised.content[0].text);
    assert.equal(revised.structuredContent.workDir, created.structuredContent.workDir);
    assert.equal(await readFile(path.join(workdir, 'slide.md'), 'utf8'), revisedMarkdown);
    const revisedHtml = await readFile(path.join(workdir, 'slide.html'), 'utf8');
    assert.match(revisedHtml, /Revised/);
    assert.doesNotMatch(revisedHtml, /<img\b/i);
    assert.ok(!revisedHtml.includes(source + '/new.png'));
    assert.ok(!revisedHtml.includes(source + '/revised.png'));
    const codeMarkdown = '`![not an image](https://test.com/code.png)`\n\n[link](https://test.com/link)';
    const codeResult = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slide', workDir: created.structuredContent.workDir, markdown: codeMarkdown } });
    assert.notEqual(codeResult.isError, true, codeResult.content[0].text);
    assert.deepEqual(codeResult.structuredContent.warnings, []);
    assert.equal(hits, 0);
  }
});

test('enabled images require valid proxy configuration and a healthy proxy', async t => {
  let healthHits = 0;
  const endpoint = await proxy(t, (req, res) => { if (req.url === '/health') healthHits++; res.writeHead(503); res.end(); });
  const configs = [
    { MARP_ENABLE_IMAGES: 'yes' },
    { MARP_ENABLE_IMAGES: 'true' },
    { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: 'not-a-url', MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt },
    { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: 'not-hex', MARP_IMAGE_PROXY_SALT: salt },
    { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: 'abc' },
    { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt },
  ];
  for (const env of configs) {
    const dir = await mkdtemp(path.join(path.resolve('.'), 'marp-health-test-'));
    const client = new Client({ name: 'health-test', version: '1' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js')], env: { ...getDefaultEnvironment(), MARP_OUTPUT_DIR: dir, ...env }, stderr: 'pipe' });
    try { await assert.rejects(client.connect(transport), JSON.stringify(env)); }
    finally { await transport.close().catch(() => undefined); await rm(dir, { recursive: true, force: true }); }
  }
  assert.ok(healthHits > 0);
});

test('enabled images cannot load relative or local image sources', async t => {
  const requests = [];
  const endpoint = await proxy(t, (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    requests.push(req.url); res.writeHead(200, { 'content-type': 'image/png' }); res.end(validPng);
  });
  const { client, dir } = await setup(t, { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt });
  for (const markdown of ['![relative](image.png)', '![relative](../image.png)', '![local](file:///C:/image.png)', '![bg](./bg.png)', '<img src="./image.png">', '<img src="file:///C:/image.png">']) {
    const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'invalid', markdown } });
    if (!result.isError) {
      const html = await readFile(path.join(dir, path.basename(result.structuredContent.workDir), 'invalid.html'), 'utf8');
      assert.doesNotMatch(html, /<img\b|data:image\/png;base64,|url\([^)]*(?:file:|image\.png|bg\.png)/i, markdown);
    }
  }
  assert.deepEqual(requests, []);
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
  const { client, dir } = await setup(t, { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt, MARP_TRUSTED_IMAGE_HOSTS: '*.trusted.test' });
  const markdown = '# A\n\n![redirect](https://example.test/redirect)\n\n![bad](https://example.test/bad)';
  const result = await client.callTool({ name: 'create_marp_slide', arguments: { filename: 'slide', markdown } });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.equal(result.structuredContent.warnings.length, 2);
  assert.equal(targetHits, 0);
  const html = await readFile(path.join(dir, path.basename(result.structuredContent.workDir), 'slide.html'), 'utf8');
  assert.match(html, /redirect/);
  assert.match(html, /bad/);
  assert.doesNotMatch(html, /<img\b/i);
  assert.ok(!html.includes('https://example.test/redirect'));
  assert.ok(!html.includes('https://example.test/bad'));
  assert.equal(await readFile(path.join(dir, path.basename(result.structuredContent.workDir), 'slide.md'), 'utf8'), markdown);
  const revisedMarkdown = '# Revised\n\n<img src="https://example.test/bad" width="10" height="20" alt="Failed photo">';
  const revised = await client.callTool({ name: 'revise_marp_slide', arguments: { filename: 'slide', workDir: result.structuredContent.workDir, markdown: revisedMarkdown } });
  assert.notEqual(revised.isError, true, revised.content[0].text);
  assert.equal(revised.structuredContent.warnings.length, 1);
  assert.equal(await readFile(path.join(dir, path.basename(result.structuredContent.workDir), 'slide.md'), 'utf8'), revisedMarkdown);
  const revisedHtml = await readFile(path.join(dir, path.basename(result.structuredContent.workDir), 'slide.html'), 'utf8');
  assert.match(revisedHtml, /Revised/);
  assert.doesNotMatch(revisedHtml, /<img\b/i);
  assert.ok(!revisedHtml.includes('https://example.test/bad'));
  assert.equal(targetHits, 0);
});

test('convert_image returns only Base64 PNG and signs fit/force dimensions through the proxy', async t => {
  const requests = [];
  const endpoint = await proxy(t, (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(validPng);
  });
  const { client } = await setup(t, { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt });
  for (const args of [
    { source: 'https://images.example.test/photo.jpg', width: 300, height: 200, resizeType: 'fit' },
    { source: 'http://images.example.test/diagram.svg', width: 300, height: 200, resizeType: 'force' },
  ]) {
    const result = await client.callTool({ name: 'convert_image', arguments: args });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /^[A-Za-z0-9+/]+={0,2}$/);
    assert.deepEqual(Buffer.from(result.content[0].text, 'base64'), validPng);
    assert.equal(result.content[0].text, validPng.toString('base64'));
  }
  const expected = [
    { resizeType: 'fit', source: 'https://images.example.test/photo.jpg' },
    { resizeType: 'force', source: 'http://images.example.test/diagram.svg' },
  ];
  assert.equal(requests.length, expected.length);
  for (const [index, request] of requests.entries()) {
    const parts = request.split('/');
    const signed = `/${parts.slice(2).join('/')}`;
    assert.equal(parts[1], createHmac('sha256', Buffer.from(key, 'hex')).update(Buffer.from(salt, 'hex')).update(signed).digest('base64url'));
    assert.equal(parts[2], `rs:${expected[index].resizeType}:300:200:1`);
    assert.ok(signed.endsWith('.png'));
    assert.equal(Buffer.from(parts.slice(3).join('').slice(0, -4), 'base64url').toString('utf8'), expected[index].source);
  }
});

test('convert_image rejects disabled use, non-HTTP URLs, Base64 inputs, and invalid dimensions', async t => {
  let requests = 0;
  const endpoint = await proxy(t, (req, res) => {
    if (req.url !== '/health') requests++;
    res.writeHead(200, { 'content-type': 'image/png' }); res.end(validPng);
  });
  for (const flag of [undefined, 'false']) {
    const env = { MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt };
    if (flag !== undefined) env.MARP_ENABLE_IMAGES = flag;
    const { client } = await setup(t, env);
    const result = await client.callTool({ name: 'convert_image', arguments: { source: 'https://images.example.test/photo.png', width: 100, height: 100, resizeType: 'fit' } });
    assert.equal(result.isError, true);
  }

  const { client } = await setup(t, { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt });
  const invalidArguments = [
    { source: '/photo.png', width: 100, height: 100, resizeType: 'fit' },
    { source: 'file:///photo.png', width: 100, height: 100, resizeType: 'fit' },
    { source: 'data:image/png;base64,aGVsbG8=', width: 100, height: 100, resizeType: 'fit' },
    { source: 'aGVsbG8=', width: 100, height: 100, resizeType: 'fit' },
    { source: 'https://images.example.test/photo.png', width: 0, height: 100, resizeType: 'fit' },
    { source: 'https://images.example.test/photo.png', width: 100, height: -1, resizeType: 'fit' },
    { source: 'https://images.example.test/photo.png', width: 1.5, height: 100, resizeType: 'fit' },
    { source: 'https://images.example.test/photo.png', width: 100, height: 100, resizeType: 'crop' },
  ];
  for (const args of invalidArguments) {
    const result = await client.callTool({ name: 'convert_image', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(requests, 0);
});

test('convert_image reports imgproxy failures as tool errors', async t => {
  const endpoint = await proxy(t, (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    res.writeHead(502); res.end('proxy failure');
  });
  const { client } = await setup(t, { MARP_ENABLE_IMAGES: 'true', MARP_IMAGE_PROXY_URI: endpoint, MARP_IMAGE_PROXY_KEY: key, MARP_IMAGE_PROXY_SALT: salt });
  const result = await client.callTool({ name: 'convert_image', arguments: { source: 'https://images.example.test/photo.png', width: 100, height: 100, resizeType: 'fit' } });
  assert.equal(result.isError, true);
});
