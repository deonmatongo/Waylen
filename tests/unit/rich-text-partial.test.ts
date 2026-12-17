/**
 * partials/rich-text.ejs emits HTML unescaped only through safeHtml; without
 * it the content must be escaped, never passed through raw.
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import ejs from 'ejs';
import { sanitizeRichText } from '../../src/utils/sanitize.js';

const PARTIAL = path.resolve(__dirname, '../../src/views/partials/rich-text.ejs');
const html = '<p>ok</p><script>alert(1)</script><img src=x onerror=alert(2)>';

describe('rich-text partial', () => {
  it('sanitises through safeHtml when present', async () => {
    const out = await ejs.renderFile(PARTIAL, { html, safeHtml: sanitizeRichText });
    expect(out).toContain('<p>ok</p>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('onerror');
  });

  it('escapes instead of emitting raw HTML when safeHtml is missing', async () => {
    const out = await ejs.renderFile(PARTIAL, { html });
    expect(out).not.toContain('<script');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;script&gt;');
  });
});
