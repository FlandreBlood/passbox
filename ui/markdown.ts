import { esc } from './format.js';

// Only fixed markup is generated. Links, images and inline HTML stay visible as text.
function inline(escaped: string): string {
  const markers = Array.from(escaped.matchAll(/`+|\*+|_+/g));
  const nextTick = new Map<number, number>();
  const tickByLength = new Map<number, number>();
  for (let i = markers.length - 1; i >= 0; i--) {
    const mark = markers[i][0];
    if (mark[0] !== '`') continue;
    const next = tickByLength.get(mark.length);
    if (next !== undefined) nextTick.set(i, next);
    tickByLength.set(mark.length, i);
  }

  const parts: string[] = [];
  const emphasis: { mark: string; part: number }[] = [];
  let cursor = 0;
  for (let i = 0; i < markers.length; i++) {
    const { 0: mark, index: start } = markers[i];
    parts.push(escaped.slice(cursor, start));
    cursor = start + mark.length;
    if (mark[0] === '`') {
      const close = nextTick.get(i);
      if (close === undefined) {
        parts.push(mark);
      } else {
        const end = markers[close].index;
        parts.push('<code>', escaped.slice(cursor, end), '</code>');
        cursor = end + mark.length;
        i = close;
      }
      continue;
    }

    const before = escaped[start - 1] ?? ' ';
    const after = escaped[cursor] ?? ' ';
    const insideWord = mark[0] === '_' && /[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(after);
    if (insideWord || mark.length > 3) {
      parts.push(mark);
      continue;
    }
    let remaining = mark;
    while (remaining && /\S/.test(before)) {
      const previous = emphasis.at(-1);
      if (!previous || !remaining.startsWith(previous.mark)) break;
      const bold = previous.mark.length === 2;
      parts[previous.part] = bold ? '<strong>' : '<em>';
      parts.push(bold ? '</strong>' : '</em>');
      emphasis.pop();
      remaining = remaining.slice(previous.mark.length);
    }
    while (remaining) {
      const opener = remaining.slice(0, 2);
      if (/\S/.test(after)) emphasis.push({ mark: opener, part: parts.length });
      parts.push(opener);
      remaining = remaining.slice(opener.length);
    }
  }
  parts.push(escaped.slice(cursor));
  return parts.join('');
}

const fence = /^ {0,3}(`{3,})[^`]*$/;
const fenceEnd = /^ {0,3}(`{3,})[ \t]*$/;
const quote = /^ {0,3}&gt;[ \t]?/;
const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const listItem = /^ {0,3}([-*+]|(\d{1,9})[.)])[ \t]+(.*)$/;

function tableCells(line: string) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|'));
}

export function renderMarkdown(text: string): string {
  const lines = esc(text).split(/\r\n?|\n/);
  const blocks: string[] = [];
  const paragraph: string[] = [];
  function flushParagraph() {
    if (paragraph.length) blocks.push('<p>' + inline(paragraph.join('\n')) + '</p>');
    paragraph.length = 0;
  }

  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    const opening = line.match(fence);
    const heading = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/);
    const item = line.match(listItem);
    if (!line.trim()) {
      flushParagraph();
    } else if (opening) {
      flushParagraph();
      const start = i;
      while (i < lines.length && (lines[i].match(fenceEnd)?.[1].length ?? 0) < opening[1].length) i++;
      blocks.push('<pre><code>' + lines.slice(start, i).join('\n') + '</code></pre>');
      if (i < lines.length) i++;
    } else if (heading) {
      flushParagraph();
      const tag = 'h' + heading[1].length;
      let title = (heading[2] ?? '').trimEnd();
      let suffix = title.length;
      while (suffix > 0 && title[suffix - 1] === '#') suffix--;
      if (suffix < title.length && (suffix === 0 || /[ \t]/.test(title[suffix - 1]))) {
        title = title.slice(0, suffix).trimEnd();
      }
      blocks.push('<' + tag + '>' + inline(title) + '</' + tag + '>');
    } else if (rule.test(line)) {
      flushParagraph();
      blocks.push('<hr>');
    } else if (item) {
      flushParagraph();
      const ordered = item[2] !== undefined;
      const tag = ordered ? 'ol' : 'ul';
      const start = ordered && Number(item[2]) !== 1 ? ' start="' + Number(item[2]) + '"' : '';
      const items = ['<li>' + inline(item[3]) + '</li>'];
      while (i < lines.length) {
        const next = lines[i].match(listItem);
        if (!next || (next[2] !== undefined) !== ordered || rule.test(lines[i])) break;
        items.push('<li>' + inline(next[3]) + '</li>');
        i++;
      }
      blocks.push('<' + tag + start + '>' + items.join('') + '</' + tag + '>');
    } else if (quote.test(line)) {
      flushParagraph();
      const quoted = [line.replace(quote, '')];
      while (i < lines.length && quote.test(lines[i])) quoted.push(lines[i++].replace(quote, ''));
      blocks.push('<blockquote><p>' + inline(quoted.join('\n')) + '</p></blockquote>');
    } else if (line.includes('|') && lines[i]?.includes('|')) {
      const header = tableCells(line);
      const separator = tableCells(lines[i]);
      if (separator.length !== header.length || !separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
        paragraph.push(line);
        continue;
      }
      flushParagraph();
      i++;
      const rows: string[] = [];
      while (i < lines.length && lines[i].includes('|')) {
        const cells = tableCells(lines[i++]).map(cell => '<td>' + inline(cell) + '</td>');
        rows.push('<tr>' + cells.join('') + '</tr>');
      }
      const labels = header.map(cell => '<th scope="col">' + inline(cell) + '</th>');
      blocks.push('<div class="markdown-table" tabindex="0" role="region" aria-label="' + header.join(' · ') +
        '"><table><thead><tr>' + labels.join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>');
    } else {
      paragraph.push(line);
    }
  }
  flushParagraph();
  return '<div class="prompt-markdown">' + blocks.join('\n') + '</div>';
}
