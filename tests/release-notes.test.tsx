// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { ReleaseNotes, safeHttpsUrl } from '../apps/web/src/components/release-notes';

afterEach(() => {
  cleanup();
});

describe('ReleaseNotes safe markdown renderer', () => {
  test('renders headings, paragraphs, bullet and numbered lists, formatting, code blocks and https links', () => {
    const markdown = [
      '# What changed',
      '',
      'This release adds **faster startup**, _clearer errors_, `SOLDECK_UPDATE_CHECK` and [upgrade docs](https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md).',
      '',
      '## Highlights',
      '- Bullet one with **bold** and *italic* text',
      '- Bullet two keeping SOLDECK_UPDATE_CHANNEL untouched',
      '',
      '1. Run `pnpm backup`',
      '2. Run `pnpm start`',
      '',
      '```sh',
      'git checkout v0.1.0-alpha.2',
      'pnpm install --frozen-lockfile',
      '```',
    ].join('\n');

    const { container } = render(<ReleaseNotes notes={markdown} />);
    expect(container.querySelector('h3')?.textContent).toBe('What changed');
    expect(container.querySelector('h4, h3:nth-of-type(2)')?.textContent).toBe('Highlights');
    expect(container.querySelector('strong')?.textContent).toBe('faster startup');
    expect(container.querySelector('em')?.textContent).toBe('clearer errors');

    // Underscores inside uppercase env variable names must not become italics.
    const italicTexts = [...container.querySelectorAll('em')].map(el => el.textContent);
    expect(italicTexts).toEqual(['clearer errors', 'italic']);
    expect(container.textContent).toContain('SOLDECK_UPDATE_CHANNEL');

    const link = screen.getByRole('link', { name: 'upgrade docs' });
    expect(link.getAttribute('href')).toBe('https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');

    expect([...container.querySelectorAll('ul li')].map(el => el.textContent)).toHaveLength(2);
    expect([...container.querySelectorAll('ol li')].map(el => el.textContent)).toEqual([
      'Run pnpm backup',
      'Run pnpm start',
    ]);
    expect(container.querySelector('pre code')?.textContent).toContain('git checkout v0.1.0-alpha.2');
  });

  test('strips script tags, raw HTML, images, and javascript:/data:/http: links', () => {
    const hostile = [
      'Safe intro.',
      '',
      '<script>alert("xss")</script>',
      '<script>\nwindow.pwned = true;\n</script>',
      '<img src="https://evil.example/x.png" onerror="alert(1)">',
      '<iframe src="https://evil.example"></iframe>',
      '<a href="javascript:alert(1)">raw link</a>',
      '<!-- secret comment -->',
      '',
      'Bad links: [click js](javascript:alert(1)), [click data](data:text/html,<script>alert(1)</script>), [plain http](http://example.com/a).',
      '',
      'Bad images: ![logo](https://example.com/logo.png) and ![svg](data:image/svg+xml,<svg onload=alert(1)>).',
      '',
      '<script>unclosed_payload()',
    ].join('\n');

    const { container } = render(<ReleaseNotes notes={hostile} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();

    const html = container.innerHTML;
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(');
    expect(html).not.toContain('window.pwned');
    expect(html).not.toContain('unclosed_payload');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('secret comment');
    expect(container.textContent).toContain('Safe intro.');
    expect(container.textContent).toContain('click js');
    expect(container.textContent).toContain('click data');
    expect(container.textContent).toContain('plain http');
  });

  test('turns <https://...> into a link, and keeps other angle brackets and spaced stars as text', () => {
    const { container } = render(<ReleaseNotes notes={[
      'See <https://github.com/psilly-billy/soldeck/releases> and <http://example.com/plain>.',
      '',
      'Returns Map<String> now; <T> stays, <b>bold tag</b> goes, and <x onclick="alert(1)">.',
      '',
      'Costs 2 * 3 * 4 units, *really* cheap.',
      '',
      'Bad autolink: <javascript:alert(1)>',
    ].join('\n')} />);
    const links = [...container.querySelectorAll('a')];
    expect(links.map(link => link.getAttribute('href'))).toEqual(['https://github.com/psilly-billy/soldeck/releases']);
    expect(links[0]!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain('http://example.com/plain');
    expect(container.textContent).toContain('Returns Map<String> now; <T> stays, bold tag goes');
    expect(container.textContent).toContain('<x onclick="alert(1)">');
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('x')).toBeNull();
    expect(container.textContent).toContain('Costs 2 * 3 * 4 units');
    expect([...container.querySelectorAll('em')].map(element => element.textContent)).toEqual(['really']);
    // Text only: the escaped address of a refused scheme is never a link.
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  });

  test('caps very long notes and shows a GitHub link for the full notes', () => {
    const longNotes = Array.from({ length: 40 }, (_, i) => `- Change number ${i + 1} with details about the release.`).join('\n');
    const url = 'https://github.com/psilly-billy/soldeck/releases/tag/v0.2.0';
    const { container } = render(<ReleaseNotes notes={longNotes} releaseUrl={url} maxLength={250} />);

    expect(container.textContent?.length ?? 0).toBeLessThan(longNotes.length);
    const fullLink = screen.getByRole('link', { name: /Read the full notes on GitHub/i });
    expect(fullLink.getAttribute('href')).toBe(url);
    expect(fullLink.getAttribute('target')).toBe('_blank');
    expect(fullLink.getAttribute('rel')).toBe('noopener noreferrer');
  });

  test('refuses non-https releaseUrl on truncated notes', () => {
    const longNotes = 'A'.repeat(300);
    render(<ReleaseNotes notes={longNotes} releaseUrl="javascript:alert(1)" maxLength={100} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(safeHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpsUrl('data:text/html,hi')).toBeNull();
    expect(safeHttpsUrl('http://example.com')).toBeNull();
    expect(safeHttpsUrl('https://github.com/psilly-billy/soldeck')).toBe('https://github.com/psilly-billy/soldeck');
  });
});
