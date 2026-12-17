'use client';

import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { cn } from 'cn';

/** Default cap on rendered release-notes text before showing the GitHub link. */
export const MAX_RELEASE_NOTES_LENGTH = 4000;

/** Accepts only `https:` URLs and rejects every other scheme (`javascript:`, `data:`, `http:`, relative paths). */
export function safeHttpsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

type Segment = { kind: 'prose'; text: string } | { kind: 'code'; text: string };

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'code'; text: string };

/** Cuts long markdown near a line or word boundary and closes any open code fence. */
function truncateNotes(input: string, maxLength: number): { text: string; truncated: boolean } {
  if (input.length <= maxLength) return { text: input, truncated: false };
  let slice = input.slice(0, maxLength);
  const lastBreak = slice.lastIndexOf('\n');
  if (lastBreak > maxLength * 0.6) {
    slice = slice.slice(0, lastBreak);
  } else {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > maxLength * 0.8) slice = slice.slice(0, lastSpace);
  }
  slice = slice.trimEnd();

  // Close an unclosed fenced code block so it still renders as code.
  let openFence: string | null = null;
  for (const line of slice.split('\n')) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence) continue;
    const marker = fence[1];
    if (!openFence) {
      openFence = marker;
    } else if (marker[0] === openFence[0] && marker.length >= openFence.length && line.trim() === marker) {
      openFence = null;
    }
  }
  if (openFence) slice = `${slice}\n${openFence}`;
  return { text: slice, truncated: true };
}

/** Splits normalized markdown into fenced code blocks and prose regions. */
function splitCodeFences(input: string): Segment[] {
  const segments: Segment[] = [];
  const proseLines: string[] = [];
  let fenceMarker: string | null = null;
  let codeLines: string[] = [];

  const flushProse = () => {
    if (proseLines.length > 0) {
      segments.push({ kind: 'prose', text: proseLines.join('\n') });
      proseLines.length = 0;
    }
  };

  for (const line of input.split('\n')) {
    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMarker) {
      if (fence && fence[1][0] === fenceMarker[0] && fence[1].length >= fenceMarker.length && fence[2].trim() === '') {
        segments.push({ kind: 'code', text: codeLines.join('\n') });
        fenceMarker = null;
        codeLines = [];
      } else {
        codeLines.push(line);
      }
      continue;
    }
    if (fence) {
      flushProse();
      fenceMarker = fence[1];
      codeLines = [];
      continue;
    }
    proseLines.push(line);
  }

  if (fenceMarker) {
    segments.push({ kind: 'code', text: codeLines.join('\n') });
  } else {
    flushProse();
  }
  return segments;
}

const BLOCK_HTML_WITH_CONTENT = /<(script|style|iframe|object|embed|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const UNCLOSED_SCRIPT_OR_STYLE = /<(script|style)\b[\s\S]*$/gi;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
/** An opening or closing tag: a name followed by a space, `/` or `>` (so `<https://…>` is not one). */
const RAW_HTML_TAG = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])[^>]*>/g;
/**
 * The HTML elements whose tags are removed. Anything else in angle brackets (`Map<String>`, `<T>`) is
 * kept as text: React renders it escaped, so it can never become markup.
 */
const HTML_ELEMENTS = new Set([
  'a', 'abbr', 'address', 'applet', 'area', 'article', 'aside', 'audio', 'b', 'base', 'basefont', 'bdi', 'bdo', 'big',
  'blink', 'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'data',
  'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'dir', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset', 'figcaption',
  'figure', 'font', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup',
  'hr', 'html', 'i', 'iframe', 'image', 'img', 'input', 'ins', 'kbd', 'keygen', 'label', 'legend', 'li', 'link', 'main',
  'map', 'mark', 'marquee', 'math', 'menu', 'meta', 'meter', 'nav', 'nobr', 'noembed', 'noframes', 'noscript', 'object',
  'ol', 'optgroup', 'option', 'output', 'p', 'param', 'picture', 'plaintext', 'portal', 'pre', 'progress', 'q', 'rp', 'rt',
  'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'slot', 'small', 'source', 'span', 'strike', 'strong',
  'style', 'sub', 'summary', 'sup', 'svg', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'time',
  'title', 'tr', 'track', 'tt', 'u', 'ul', 'var', 'video', 'wbr', 'xmp',
]);

/**
 * Strips raw HTML from prose while leaving inline backtick code spans untouched (React escapes
 * inline code text when rendering) and leaving markdown link/image targets intact for the inline
 * parser (which discards images and every non-`https:` URL).
 */
function stripRawHtmlOutsideCodeSpans(prose: string): string {
  const parts: string[] = [];
  let i = 0;
  let plainStart = 0;

  const pushSanitized = (text: string) => {
    if (!text) return;
    parts.push(
      text
        .replace(HTML_COMMENT, '')
        .replace(BLOCK_HTML_WITH_CONTENT, '')
        .replace(UNCLOSED_SCRIPT_OR_STYLE, '')
        .replace(RAW_HTML_TAG, (tag, name: string) => (HTML_ELEMENTS.has(name.toLowerCase()) ? '' : tag)),
    );
  };

  while (i < prose.length) {
    if (prose[i] === '`') {
      const close = prose.indexOf('`', i + 1);
      if (close !== -1 && !prose.slice(i + 1, close).includes('\n')) {
        pushSanitized(prose.slice(plainStart, i));
        parts.push(prose.slice(i, close + 1));
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    if (prose[i] === ']' && prose[i + 1] === '(') {
      const closeParen = findClosingParen(prose, i + 2);
      if (closeParen !== -1 && !prose.slice(i + 2, closeParen).includes('\n')) {
        pushSanitized(prose.slice(plainStart, i + 2));
        parts.push(prose.slice(i + 2, closeParen + 1));
        i = closeParen + 1;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  pushSanitized(prose.slice(plainStart));
  return parts.join('');
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BULLET_RE = /^\s*[-*+]\s+(.+)$/;
const NUMBERED_RE = /^\s*\d+[.)]\s+(.+)$/;

function parseProseBlocks(prose: string): Block[] {
  const cleaned = stripRawHtmlOutsideCodeSpans(prose);
  const lines = cleaned.split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2].trim() });
      i += 1;
      continue;
    }

    if (BULLET_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = BULLET_RE.exec(lines[i]);
        if (match) {
          items.push(match[1].trim());
          i += 1;
        } else if (lines[i].startsWith('  ') && lines[i].trim() && !NUMBERED_RE.test(lines[i])) {
          items[items.length - 1] = `${items[items.length - 1]} ${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    if (NUMBERED_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = NUMBERED_RE.exec(lines[i]);
        if (match) {
          items.push(match[1].trim());
          i += 1;
        } else if (lines[i].startsWith('  ') && lines[i].trim() && !BULLET_RE.test(lines[i])) {
          items[items.length - 1] = `${items[items.length - 1]} ${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !HEADING_RE.test(lines[i])
      && !BULLET_RE.test(lines[i])
      && !NUMBERED_RE.test(lines[i])
    ) {
      paragraphLines.push(lines[i].trim());
      i += 1;
    }
    const text = paragraphLines.join(' ').trim();
    if (text) blocks.push({ kind: 'paragraph', text });
  }

  return blocks;
}

function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  for (const segment of splitCodeFences(markdown)) {
    if (segment.kind === 'code') {
      blocks.push({ kind: 'code', text: segment.text });
    } else {
      blocks.push(...parseProseBlocks(segment.text));
    }
  }
  return blocks;
}

/** Finds the matching `)` for a markdown link/image target starting right after `(`, handling nested parens. */
function findClosingParen(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Parses `[label](target)` starting at `[` (or `![alt](target)` starting at `!`). */
function readBracketLink(text: string, bracketStart: number): { label: string; target: string; end: number } | null {
  let depth = 0;
  let closeBracket = -1;
  for (let i = bracketStart; i < text.length; i += 1) {
    if (text[i] === '[') depth += 1;
    else if (text[i] === ']') {
      depth -= 1;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return null;
  const closeParen = findClosingParen(text, closeBracket + 2);
  if (closeParen === -1) return null;
  const rawTarget = text.slice(closeBracket + 2, closeParen).trim();
  // Strip an optional quoted title after whitespace: `[label](https://... "title")`.
  const target = rawTarget.replace(/\s+(?:"[^"]*"|'[^']*')$/, '').replace(/^<|>$/g, '');
  return {
    label: text.slice(bracketStart + 1, closeBracket),
    target,
    end: closeParen + 1,
  };
}

const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);

/** `<https://…>`: the address, when `text` starts with one. */
const AUTOLINK_RE = /^<([a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+)>/;

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

/**
 * Renders inline markdown (inline code, bold, italic, and `https:` links) to React nodes.
 * Images and non-`https:` link URLs are stripped.
 */
function renderInline(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (depth > 6) return [text];
  const nodes: ReactNode[] = [];
  let plain = '';
  let i = 0;
  let keyIndex = 0;

  const flushPlain = () => {
    if (plain) {
      nodes.push(plain);
      plain = '';
    }
  };

  while (i < text.length) {
    // Inline code: `code`
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1) {
        flushPlain();
        nodes.push(
          <code key={`${keyPrefix}-c-${keyIndex++}`} className="rounded bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
            {text.slice(i + 1, close)}
          </code>,
        );
        i = close + 1;
        continue;
      }
    }

    // Autolink: <https://...> -> a link when https:, otherwise the address as text.
    if (text[i] === '<') {
      const auto = AUTOLINK_RE.exec(text.slice(i));
      if (auto) {
        flushPlain();
        const safe = safeHttpsUrl(auto[1]!);
        nodes.push(safe
          ? (
            <a
              key={`${keyPrefix}-u-${keyIndex++}`}
              href={safe}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
            >
              {auto[1]}
            </a>
          )
          : <span key={`${keyPrefix}-u-${keyIndex++}`}>{auto[1]}</span>);
        i += auto[0].length;
        continue;
      }
    }

    // Markdown image: ![alt](url) -> strip completely.
    if (text[i] === '!' && text[i + 1] === '[') {
      const img = readBracketLink(text, i + 1);
      if (img) {
        i = img.end;
        continue;
      }
    }

    // Markdown link: [label](url) -> only https: becomes <a>; otherwise keep label text without URL.
    if (text[i] === '[') {
      const link = readBracketLink(text, i);
      if (link) {
        flushPlain();
        const safe = safeHttpsUrl(link.target);
        const children = renderInline(link.label, `${keyPrefix}-l-${keyIndex}`, depth + 1);
        if (safe) {
          nodes.push(
            <a
              key={`${keyPrefix}-a-${keyIndex++}`}
              href={safe}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
            >
              {children}
            </a>,
          );
        } else {
          nodes.push(<span key={`${keyPrefix}-t-${keyIndex++}`}>{children}</span>);
        }
        i = link.end;
        continue;
      }
    }

    // Bold: **text** or __text__ (word-bounded for underscores)
    if (
      (text[i] === '*' && text[i + 1] === '*')
      || (text[i] === '_' && text[i + 1] === '_' && !isWordChar(text[i - 1]))
    ) {
      const marker = text.slice(i, i + 2);
      const close = text.indexOf(marker, i + 2);
      const validClose = close > i + 2 && (marker === '**' || !isWordChar(text[close + 2]));
      if (validClose) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-b-${keyIndex++}`} className="font-semibold text-foreground">
            {renderInline(text.slice(i + 2, close), `${keyPrefix}-b-${keyIndex}`, depth + 1)}
          </strong>,
        );
        i = close + 2;
        continue;
      }
    }

    // Italic: *text* or _text_ (word-bounded for underscores so SOLDECK_UPDATE_CHECK stays plain). A `*` with a
    // space after it (`2 * 3 * 4`) opens nothing, and one with a space before it closes nothing.
    if (
      (text[i] === '*' && text[i + 1] !== '*' && !isSpace(text[i + 1]))
      || (text[i] === '_' && text[i + 1] !== '_' && !isWordChar(text[i - 1]))
    ) {
      const marker = text[i]!;
      let close = text.indexOf(marker, i + 1);
      while (marker === '*' && close !== -1 && isSpace(text[close - 1])) close = text.indexOf(marker, close + 1);
      const validClose = close > i + 1 && (marker === '*' || !isWordChar(text[close + 1]));
      if (validClose) {
        flushPlain();
        nodes.push(
          <em key={`${keyPrefix}-i-${keyIndex++}`}>
            {renderInline(text.slice(i + 1, close), `${keyPrefix}-i-${keyIndex}`, depth + 1)}
          </em>,
        );
        i = close + 1;
        continue;
      }
    }

    plain += text[i];
    i += 1;
  }

  flushPlain();
  return nodes;
}

/**
 * Renders GitHub release-notes markdown as plain React nodes (never `dangerouslySetInnerHTML`).
 * Only a small safe subset is supported; raw HTML, images, and non-`https:` links are stripped.
 */
export function ReleaseNotes({
  notes,
  releaseUrl,
  maxLength = MAX_RELEASE_NOTES_LENGTH,
  className,
}: {
  notes: string;
  /** GitHub release URL for the "Read the full notes on GitHub" link when notes are truncated. */
  releaseUrl?: string;
  /** Maximum characters rendered before truncating. Defaults to 4,000. */
  maxLength?: number;
  className?: string;
}) {
  const normalized = notes.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return null;

  const { text, truncated } = truncateNotes(normalized, maxLength);
  const blocks = parseBlocks(text);
  const safeReleaseUrl = releaseUrl ? safeHttpsUrl(releaseUrl) : null;

  if (blocks.length === 0 && !truncated) return null;

  return (
    <div className={cn('grid gap-2.5 text-xs leading-relaxed text-foreground/90', className)} data-testid="release-notes">
      {blocks.map((block, index) => {
        const key = `block-${index}`;
        if (block.kind === 'heading') {
          const content = renderInline(block.text, key);
          if (block.level <= 2) {
            return <h3 key={key} className="mt-1 text-[13px] font-semibold text-foreground first:mt-0">{content}</h3>;
          }
          if (block.level === 3) {
            return <h4 key={key} className="mt-1 text-xs font-semibold text-foreground first:mt-0">{content}</h4>;
          }
          return <h5 key={key} className="mt-1 text-xs font-medium text-foreground first:mt-0">{content}</h5>;
        }
        if (block.kind === 'paragraph') {
          return <p key={key} className="break-words">{renderInline(block.text, key)}</p>;
        }
        if (block.kind === 'ul') {
          return (
            <ul key={key} className="grid list-disc gap-1 pl-4">
              {block.items.map((item, itemIndex) => (
                <li key={`${key}-li-${itemIndex}`} className="break-words">{renderInline(item, `${key}-li-${itemIndex}`)}</li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'ol') {
          return (
            <ol key={key} className="grid list-decimal gap-1 pl-4">
              {block.items.map((item, itemIndex) => (
                <li key={`${key}-li-${itemIndex}`} className="break-words">{renderInline(item, `${key}-li-${itemIndex}`)}</li>
              ))}
            </ol>
          );
        }
        return (
          <pre
            key={key}
            className="m-0 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed text-foreground"
          >
            <code>{block.text}</code>
          </pre>
        );
      })}
      {truncated && (
        <p className="text-xs text-muted-foreground">
          Notes shortened.{' '}
          {safeReleaseUrl ? (
            <a
              href={safeReleaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2 hover:text-primary/80"
            >
              Read the full notes on GitHub
              <ExternalLink size={11} aria-hidden="true" />
            </a>
          ) : (
            'Read the full notes on GitHub.'
          )}
        </p>
      )}
    </div>
  );
}
