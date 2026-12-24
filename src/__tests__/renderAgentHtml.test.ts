/**
 * @description Plan §2026-05-30 tg-html-output / S1. Agent output must reach
 * Telegram as real HTML: fenced code → `<pre><code>`, inline → `<code>`,
 * `*bold*` / `**bold**` → `<b>`, `# headings` → `<b>`, links → `<a>`, and
 * `& < >` escaped. The load-bearing promise is that a ```` ```diff ```` chunk
 * renders as a monospaced block (NOT literal backticks in the message), that a
 * lone `*` / unpaired backtick no longer forces the whole message to plain
 * text, and that OpenCode's `**bold**` / `## heading` no longer leak raw
 * markdown (`*<b>bold</b>*`, literal `##`) into Telegram.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { renderAgentHtml, renderAgentFrame, escapeHtmlText } from '../connectors/telegram/renderAgentHtml';

test('fenced block with a language tag → <pre><code class="language-...">, no literal backticks', () => {
  const input = '```diff\n- old line\n+ new line\n```';
  const out = renderAgentHtml(input);
  assert.equal(
    out,
    '<pre><code class="language-diff">- old line\n+ new line</code></pre>',
  );
  // The actual bug: backticks must NOT survive into the message.
  assert.ok(!out.includes('```'));
});

test('fenced block without a language tag → bare <pre><code>', () => {
  const out = renderAgentHtml('```\nplain\n```');
  assert.equal(out, '<pre><code>plain</code></pre>');
});

test('inline code → <code>', () => {
  assert.equal(renderAgentHtml('run `yarn test` now'), 'run <code>yarn test</code> now');
});

test('*bold* → <b>', () => {
  assert.equal(renderAgentHtml('this is *important* ok'), 'this is <b>important</b> ok');
});

test('**bold** → <b> with NO stray leading/trailing asterisk', () => {
  // Live OpenCode bug: the single-star matcher started at the 2nd `*` and left
  // `*<b>bold</b>*`. The double-star pass must consume BOTH asterisks.
  const out = renderAgentHtml('this is **important** ok');
  assert.equal(out, 'this is <b>important</b> ok');
  assert.ok(!out.includes('*'));
});

test('**a** and **b** → two separate <b> spans (non-greedy)', () => {
  // Greedy matching would swallow the gap and produce one span across both.
  assert.equal(renderAgentHtml('**a** and **b**'), '<b>a</b> and <b>b</b>');
});

test('## heading → <b>, no literal #', () => {
  const out = renderAgentHtml('## Section Title');
  assert.equal(out, '<b>Section Title</b>');
  assert.ok(!out.includes('#'));
});

test('# H1 and ###### H6 both → <b>', () => {
  assert.equal(renderAgentHtml('# H1'), '<b>H1</b>');
  assert.equal(renderAgentHtml('###### H6'), '<b>H6</b>');
});

test('non-ASCII heading → <b> (Cyrillic)', () => {
  assert.equal(renderAgentHtml('## Заголовок'), '<b>Заголовок</b>');
});

test('a # mid-line is NOT converted to a heading', () => {
  assert.equal(renderAgentHtml('issue #42 is open'), 'issue #42 is open');
});

test('heading inside a fenced code block stays literal (not converted)', () => {
  const out = renderAgentHtml('```\n## not a heading\n```');
  assert.equal(out, '<pre><code>## not a heading</code></pre>');
  assert.ok(out.includes('## not a heading'));
});

test('** inside inline code is NOT turned into <b>', () => {
  const out = renderAgentHtml('use `a ** b` here');
  assert.equal(out, 'use <code>a ** b</code> here');
  assert.ok(!out.includes('<b>'));
});

test('[text](url) → <a href>', () => {
  assert.equal(
    renderAgentHtml('see [docs](https://example.com/a)'),
    'see <a href="https://example.com/a">docs</a>',
  );
});

test('& < > escaped in prose', () => {
  assert.equal(renderAgentHtml('a < b && c > d'), 'a &lt; b &amp;&amp; c &gt; d');
});

test('& < > escaped INSIDE a code span (only those three)', () => {
  const out = renderAgentHtml('`if (a < b && c > d)`');
  assert.equal(out, '<code>if (a &lt; b &amp;&amp; c &gt; d)</code>');
});

test('lone * stays literal (escaped prose, no <b>) — does not break the message', () => {
  // A single unpaired asterisk used to drop the whole message to plain text
  // under legacy Markdown. Under HTML it is simply inert.
  assert.equal(renderAgentHtml('2 * 3 = 6'), '2 * 3 = 6');
});

test('unpaired backtick stays literal', () => {
  assert.equal(renderAgentHtml('a single ` backtick'), 'a single ` backtick');
});

test('mixed prose + inline code + bold in one chunk', () => {
  const out = renderAgentHtml('Fix *now*: call `getThing()` before <render>');
  assert.equal(out, 'Fix <b>now</b>: call <code>getThing()</code> before &lt;render&gt;');
});

test('code-span content is shielded from bold/link substitution', () => {
  // Asterisks and bracket syntax inside code must NOT be turned into tags.
  const out = renderAgentHtml('`a * b` and `[x](y)`');
  assert.equal(out, '<code>a * b</code> and <code>[x](y)</code>');
});

test('href attribute guards a double-quote without double-escaping &', () => {
  const out = renderAgentHtml('[q](https://e.com/?a=1&b="2")');
  assert.equal(out, '<a href="https://e.com/?a=1&amp;b=&quot;2&quot;">q</a>');
});

test('a stray placeholder sentinel in agent output cannot forge a stashed span', () => {
  // `\x00N\x00` is the internal stash marker; a stray one (from a PTY encoding
  // glitch) must be stripped, never restored to a wrong span or to "undefined".
  const out = renderAgentHtml('```\nfirst\n```\nthen \x000\x00 tail');
  assert.equal(out, '<pre><code>first</code></pre>\nthen 0 tail');
  assert.ok(!out.includes('undefined'));
  assert.ok(!out.includes('\x00'));
});

test('fence info-string keeps only the first token as the language', () => {
  // Trailing metadata after the language token must not leak into the class.
  assert.equal(
    renderAgentHtml('```ts extra meta\ncode\n```'),
    '<pre><code class="language-ts">code</code></pre>',
  );
});

test('a double-quote in the language tag cannot break the class attribute', () => {
  const out = renderAgentHtml('```js"x\ncode\n```');
  assert.equal(out, '<pre><code class="language-js&quot;x">code</code></pre>');
});

test('escapeHtmlText handles the three specials and leaves the rest', () => {
  assert.equal(escapeHtmlText('a&b<c>d*e`f'), 'a&amp;b&lt;c&gt;d*e`f');
});

test('renderAgentFrame: the HTML of a text and the text itself as its plain twin — the two forms an edit or send can go out in', () => {
  const text = '**Read** <a & b> `code`';
  const frame = renderAgentFrame(text);
  assert.equal(frame.html, renderAgentHtml(text), 'the HTML is the one every other path renders');
  assert.equal(frame.html, '<b>Read</b> &lt;a &amp; b&gt; <code>code</code>');
  assert.equal(frame.plain, text, 'the twin is the source text: nothing rendered, nothing escaped');
  assert.doesNotMatch(frame.plain, /&(lt|gt|amp);|<b>/);
});

// ── an asterisk that is not emphasis stays an asterisk ──────────────────────
// Each text used to lose its asterisks, with what stood between them bold: a person read «1921 = 399» for «19*21 = 399».

for (const text of [
  '19*21 = 399 is larger than 17*23 = 391.',
  '2 * 3 and 4 * 5',
  '2*3*4',
  'a*b*c = d',
  'width*2 + height*3',
  '2**10 = 1024 and 3**4 = 81',
  '2 ** 3 and 4 ** 5',
  'a**2 + b**2 = c**2',
  '2*-3 = -6 and 4*-5 = -20',
  '(a+b)*c = d*(e+f)',
  'f*(a+b) and g*(c+d)',
  '(a+b)*c and (d+e)*f',
  '*.ts and *.js',
  '*.ts, *.js',
  '{*.ts,*.js}',
  '["*.ts", "*.js"]',
  'src/*/a/*.ts',
  'src/**/*.ts and test/**/*.ts',
  'char *a, *b;',
  'f(*a,*b)',
  'def f(*args, **kwargs)',
  '**kwargs and **options',
  'f***ing and s***t',
  'a_b and c_d, __init__ and _x_',
  'Russia\\*, Belarus\\*',
  '50%*x, 30%*y',
  '\\*one* and',
  '*one\\* and',
  'a * b* c',
  '*.ts and n*2',
  '*one\ntwo*',
  'a **draft* note',
]) {
  test(`stays as written: ${JSON.stringify(text)}`, () => {
    assert.equal(renderAgentHtml(text), text);
  });
}

test('a multiplication next to inline code keeps its asterisk', () => {
  assert.equal(renderAgentHtml('`a`*2 + `b`*3'), '<code>a</code>*2 + <code>b</code>*3');
  assert.equal(renderAgentHtml('`a`*`b` = `c`*`d`'), '<code>a</code>*<code>b</code> = <code>c</code>*<code>d</code>');
});

test('a formula in a heading keeps its asterisks', () => {
  assert.equal(renderAgentHtml('## 2*3 and 4*5'), '<b>2*3 and 4*5</b>');
});

test('a formula in a wide table keeps its asterisks', () => {
  const table = `| Formula | Note |\n|---|---|\n| 19*21 and 17*23 | ${'x'.repeat(60)} |`;
  assert.equal(renderAgentHtml(table), `▸ 19*21 and 17*23\n  Note: ${'x'.repeat(60)}`);
});

for (const [text, html] of [
  ['*area is 2*3 cm*', '<b>area is 2*3 cm</b>'],
  ['*area = a*b*', '<b>area = a*b</b>'],
  ['**2*3 = 6** and 4*5', '<b>2*3 = 6</b> and 4*5'],
  ['**2**10 = 1024**', '<b>2**10 = 1024</b>'],
  ['19*21 is *more* than 17*23', '19*21 is <b>more</b> than 17*23'],
  ['*note: (a+b)*c = d*e, done*', '<b>note: (a+b)*c = d*e, done</b>'],
  ['* a list item with a *bold* word', '* a list item with a <b>bold</b> word'],
  ['**all *.ts files**', '<b>all *.ts files</b>'],
  ['first 2 *\n* second', 'first 2 *\n* second'],
]) {
  test(`emphasis beside a literal asterisk: ${JSON.stringify(text)}`, () => {
    assert.equal(renderAgentHtml(text), html);
  });
}

// What read right before must read the same: these shapes are bold although a strict CommonMark reader leaves some of them as typed.
for (const [text, html] of [
  ['(*a*), "*b*" and *c*.', '(<b>a</b>), "<b>b</b>" and <b>c</b>.'],
  ['***both***', '<b><b>both</b></b>'],
  ['**a *b* c** and *d **e** f*', '<b>a <b>b</b> c</b> and <b>d <b>e</b> f</b>'],
  ['**Файл**ы и *токен*ы', '<b>Файл</b>ы и <b>токен</b>ы'],
  ['**Важно:**текст', '<b>Важно:</b>текст'],
  ['这是**重点**内容和*重点*内容', '这是<b>重点</b>内容和<b>重点</b>内容'],
  ['重点**“引用”**的，**注意：**请', '重点<b>“引用”</b>的，<b>注意：</b>请'],
  ['キー*重要*です', 'キー<b>重要</b>です'],
  ['API**重要**です', 'API<b>重要</b>です'],
  ['1)**Title** and ①**Title**', '1)<b>Title</b> and ①<b>Title</b>'],
  ['⚠️**Careful** 1️⃣**First**', '⚠️<b>Careful</b> 1️⃣<b>First</b>'],
  ['**src/** and **/limits**.', '<b>src/</b> and <b>/limits</b>.'],
  ['**`src/a.ts`** is *<new>*', '<b><code>src/a.ts</code></b> is <b>&lt;new&gt;</b>'],
  ['**[docs](https://example.com/a)**', '<b><a href="https://example.com/a">docs</a></b>'],
]) {
  test(`still bold: ${text}`, () => {
    assert.equal(renderAgentHtml(text), html);
  });
}

test('a long text of nothing but asterisk runs renders in linear time', () => {
  const text = '*a '.repeat(50_000) + 'b*b '.repeat(50_000);
  const startedAt = performance.now();
  renderAgentHtml(text);
  assert.ok(performance.now() - startedAt < 5_000);
});
