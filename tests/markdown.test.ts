import assert from 'node:assert/strict';
import { it } from 'node:test';
import { renderMarkdown } from '../ui/markdown.js';

it('renders prompt headings, lists, quotes, dividers and inline formatting', () => {
  for (let level = 1; level <= 6; level++) {
    assert.ok(renderMarkdown('#'.repeat(level) + ' 任务').includes(`<h${level}>任务</h${level}>`));
  }
  const html = renderMarkdown([
    '- **目标**', '- *引导*', '1. __first__', '2. _second_', '',
    '> `file_path`', '> **new**', '', '---', '', 'retain snake_case_names',
  ].join('\r\n'));
  assert.ok(html.includes('<ul><li><strong>目标</strong></li><li><em>引导</em></li></ul>'));
  assert.ok(html.includes('<ol><li><strong>first</strong></li><li><em>second</em></li></ol>'));
  assert.ok(html.includes('<blockquote><p><code>file_path</code>\n<strong>new</strong></p></blockquote>'));
  assert.ok(html.includes('<hr>'));
  assert.ok(html.includes('<p>retain snake_case_names</p>'));
  assert.ok(renderMarkdown('**bold *and italic***').includes('<strong>bold <em>and italic</em></strong>'));
});

it('preserves code verbatim after HTML escaping, including a truncated fence', () => {
  const code = '  # heading\n`literal` **raw** &lt;tag&gt;\n```';
  const html = renderMarkdown('````ts\n  # heading\n`literal` **raw** <tag>\n```\n````\n\n``a`b``');
  assert.ok(html.includes('<pre><code>' + code + '</code></pre>'));
  assert.ok(html.includes('<p><code>a`b</code></p>'));
  assert.ok(renderMarkdown('```\nfirst\n  last').includes('<pre><code>first\n  last</code></pre>'));
});

it('preserves a long heading, removing only a closing sequence of hashes', () => {
  const title = 'C#' + ' '.repeat(30_000) + 'notes#';
  assert.ok(renderMarkdown('# ' + title).includes('<h1>' + title + '</h1>'));
  assert.ok(renderMarkdown('# ' + title + ' ###  ').includes('<h1>' + title + '</h1>'));
});

it('renders semantic table headers and escapes every prompt context', () => {
  const html = renderMarkdown([
    '# <script>example</script>',
    '[unsafe](javascript:void) [encoded](java&#115;cript:void)',
    '',
    '| "Header" | Column |',
    '| --- | :---: |',
    '| <div onclick="example"> | **safe** \\| cell |',
    '',
    '> <b>quoted</b>',
    '',
    '- `</code>` &amp;',
  ].join('\n'));
  assert.ok(html.includes('<h1>&lt;script&gt;example&lt;/script&gt;</h1>'));
  assert.ok(html.includes('[unsafe](javascript:void) [encoded](java&amp;#115;cript:void)'));
  assert.ok(html.includes('<thead><tr><th scope="col">&quot;Header&quot;</th><th scope="col">Column</th>'));
  assert.ok(html.includes('<td>&lt;div onclick=&quot;example&quot;&gt;</td><td><strong>safe</strong> | cell</td>'));
  assert.ok(html.includes('<blockquote><p>&lt;b&gt;quoted&lt;/b&gt;</p></blockquote>'));
  assert.ok(html.includes('<code>&lt;/code&gt;</code> &amp;amp;'));
  assert.doesNotMatch(html, /<script\b|<a\b|<[^>]+\s(?:on\w+|href)\s*=/i);
});
