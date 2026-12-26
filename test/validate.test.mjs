import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { validateMarkdown, validateRenderedHtml, validateThemeCss } from '../dist/validate.js';

const data = 'data:image/png;base64,iVBORw0KGgo=';

describe('custom theme validation', () => {
  it('accepts named offline CSS themes', () => assert.equal(validateThemeCss('/* @theme corporate */\nsection { color: red; }'), 'corporate'));
  it('accepts the built-in default theme import', () => assert.equal(validateThemeCss("/* @theme corporate */\n@import 'default';\nsection { color: red; }"), 'corporate'));
  for (const css of [
    'section { color: red; }',
    '/* @theme one */\n/* @theme two */\nsection { color: red; }',
    '/* @theme bad */\nsection { background: url(https://example.test/a.png); }',
    '/* @theme bad */\n@import "https://example.test/theme.css";',
    '/* @theme bad */\n@import "default" screen;',
    '/* @theme bad */\n@media print { @import "default"; }',
    '/* @theme bad */\n@import "other";',
  ]) it(`rejects unsafe or unnamed theme CSS: ${css.slice(0, 35)}`, () => assert.throws(() => validateThemeCss(css)));
});
describe('Markdown validation', () => {
  for (const input of [
    '---\ntitle: Hello\nmarp: true\n---\n# Hello!\n\n<b>World</b>',
    '[link](https://example.test/?a=1&b=2) [ref][id]\n\n[id]: https://example.test',
    `![image](${data})`, `<img src="${data}">`,
    '<style>section { color: red; background: linear-gradient(red, blue) }</style>',
    '<div style="--theme-color: {blue}; color: red">Styled</div>',
    '<!-- paginate: true -->\n# Slide',
    '```html\n<script src="https://example.test/x"></script>\n```',
    '`![x](https://example.test/x)`',
  ]) it(`accepts ${input.slice(0, 45)}`, () => assert.doesNotThrow(() => validateMarkdown(input)));
  for (const input of [
    '![x](https://example.test/x)', '![bg](https://example.test/x)',
    '![x][image]\n\n[image]: https://example.test/x',
    '<img src="x.png">', '<img srcset="x.png 1x">', '<script>alert(1)</script>',
    '<b ONCLICK="alert(1)">x</b>', '<iframe src="https://example.test"></iframe>',
    '<style>@import "https://example.test/x";</style>',
    '<style>p {background: u\\72l(https://example.test/x)}</style>',
    '<div style="background: url(&#x68;ttps://example.test/x)">x</div>',
    '<div style="color:red} x{background:url(https://example.test/x)">x</div>',
    '<div style="color:red; @import \'https://example.test/x\'">x</div>',
    '<style>p {background: image-set("https://example.test/x" 1x)}</style>',
    '---\nbackgroundImage: url(https://example.test/x)\n---\n# x',
    '---\nstyle: |\n  section { background: url(https://example.test/x) }\n---\n# x',
    '<!-- _backgroundImage: url(https://example.test/x) -->',
    '<!--\npaginate: true\nbackgroundImage: url(https://example.test/x)\n-->',
    '<!-- "backgroundImage": "url(https://example.test/x)" -->',
    '<!-- header: "![x](https://example.test/x)" -->',
    '<!-- class: "x; background: url(https://example.test/x)" -->',
    '<!-- class: "x; color: red" -->',
    '<a href="javascript:alert(1)">x</a>', '<img src="data:image/svg+xml;base64,PHN2Zz4=">',
  ]) it(`rejects ${input.slice(0, 55)}`, () => assert.throws(() => validateMarkdown(input)));
});

describe('rendered HTML validation', () => {
  it('accepts safe HTML and data images', () => {
    validateRenderedHtml(`<!DOCTYPE html><html><head><style>p{color:red}</style></head><body><b>ok!</b><a href="https://example.test/?a=1&amp;b=2">link</a><img src="${data}"></body></html>`);
  });
  for (const input of [
    '<img src="https://example.test/x">', '<img srcset="x 1x, y 2x">',
    '<script>alert(1)</script>', '<p onclick="alert(1)">x</p>',
    '<style>@import "https://example.test/x";</style>',
    '<style>p{background: u\\72l(https://example.test/x)}</style>',
    '<div style="background: url(https://example.test/x)"></div>',
    '<link rel="stylesheet" href="https://example.test/x">', '<svg><image href="x"></image></svg>',
    '<iframe src="https://example.test"></iframe>', '<base href="https://example.test">',
    '<a href="jav&#x61;script:alert(1)">x</a>', '<meta http-equiv="refresh" content="0;url=https://example.test">',
    '<img src="data:image/svg+xml;base64,PHN2Zz4=">',
  ]) it(`rejects ${input.slice(0, 55)}`, () => assert.throws(() => validateRenderedHtml(input)));
  it('permits only exact, audited trusted elements', () => {
    const fixed = '<script>/* audited */</script>';
    validateRenderedHtml(`<html><body>${fixed}</body></html>`, { trustedElements: [fixed] });
    assert.throws(() => validateRenderedHtml('<script>evil</script>', { trustedElements: [fixed] }));
  });
});
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateMarpHtml } from '../dist/validate.js';

function renderMarp(markdown, theme = 'default', template = 'bare', themeFiles = []) {
  const themeArgs = themeFiles.flatMap(file => ['--theme-set', file]);
  const result = spawnSync(process.execPath, ['node_modules/@marp-team/marp-cli/marp-cli.js', '--no-config-file', ...themeArgs, '--html', '--template', template, '--theme', theme, '--stdin'], {
    input: `---\nmarp: true\n---\n${markdown}`,
    encoding: 'utf8', maxBuffer: 20_000_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

describe('real standalone Marp output', () => {
  const html = renderMarp('# Hello\n\n<b>World</b> [link](https://example.test)\n\n---\n\n![bg](data:image/png;base64,iVBORw0KGgo=)');
  it('accepts bare default output, including SVG wrappers, inline styles, and the pinned script', () => {
    assert.doesNotThrow(() => validateMarpHtml(html));
  });
  it('rejects modified scripts and user-added scripts', () => {
    const modified = html.replace('<script>!function()', '<script> !function()');
    assert.notEqual(modified, html);
    assert.throws(() => validateMarpHtml(modified));
    assert.throws(() => validateMarpHtml(html.replace('</body>', '<script>alert(1)</script></body>')));
    const script = html.match(/<script>!function\(\)[\s\S]*?<\/script>/)[0];
    assert.throws(() => validateMarpHtml(html.replace(script, script + script)));
  });
  it('accepts Marp CSS generated from custom themes', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'marp-custom-theme-'));
    const themeFile = path.join(directory, 'modern-red.css');
    try {
      writeFileSync(themeFile, '/* @theme modern-red */\n@import "default";\nsection { color: #d7230f; }');
      validateMarpHtml(renderMarp('# Custom', 'modern-red', 'bare', [themeFile]));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('checks styles instead of trusting generated style elements', () => {
    for (const css of ['@import "https://example.test/x.css";', 'p {background:u\\72l(https://example.test/x)}', 'p {background:image-set("https://example.test/x" 1x)}', 'p {background:attr(data-url url)}']) {
      assert.throws(() => validateMarpHtml(html.replace('</style>', `${css}</style>`)), css);
    }
    assert.throws(() => validateMarpHtml(html.replace('<section ', '<section style="background:url(https://example.test/x)" ')));
  });
  it('rejects resource, event, SVG and metadata injection', () => {
    for (const added of ['<img src="https://example.test/x">', '<b onclick="alert(1)">x</b>', '<svg data-marpit-svg=""><image href="https://example.test/x"></image></svg>', '<meta http-equiv="refresh" content="0;url=https://example.test">', '<iframe src="https://example.test"></iframe>']) {
      assert.throws(() => validateMarpHtml(html.replace('</section>', `${added}</section>`)), added);
    }
  });
  it('accepts all offline built-in themes and rejects the active bespoke viewer', () => {
    for (const theme of ['default', 'gaia', 'uncover']) {
      const html = renderMarp('# Hello', theme).replace('@import "https://fonts.bunny.net/css?family=Lato:400,900|Roboto+Mono:400,700&display=swap";', '');
      assert.doesNotThrow(() => validateMarpHtml(html));
    }
    assert.throws(() => validateMarpHtml(renderMarp('# Hello', 'default', 'bespoke')));
  });
});
