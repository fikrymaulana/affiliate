import { describe, expect, it } from 'vitest';
import { safePath } from '../src/app.js';
import { external, money, percent } from '../src/format.js';
import { html, trusted } from '../src/html.js';
import {
  csrfMatches,
  parseCookies,
  serializeCookie,
  SessionCodec,
  type Session,
} from '../src/session.js';

const session: Session = {
  token: 'aak_0123456789ab_secret',
  username: 'owner',
  role: 'owner',
  expiresAt: Date.now() + 60_000,
  csrf: 'csrf-token',
};

describe('html', () => {
  it('escapes every interpolated value, including nested arrays', () => {
    const title = `<img src=x onerror="alert(1)">`;
    expect(html`<p>${title}</p>`.value).toBe(
      '<p>&#60;img src=x onerror=&#34;alert(1)&#34;&#62;</p>',
    );
    // The dashboard's templates are excluded from Prettier's HTML formatting (.prettierrc.json),
    // so markup and whitespace stay exactly as written.
    const list = html`<ul>${['<a>', 'b'].map((x) => html`<li>${x}</li>`)}</ul>`;
    expect(list.value).toBe('<ul><li>&#60;a&#62;</li><li>b</li></ul>');
    expect(html`<p title="${`" onmouseover="x`}">`.value).toBe(
      '<p title="&#34; onmouseover=&#34;x">',
    );
  });

  it('inserts trusted markup and nested html as-is, and drops null and false', () => {
    expect(html`${trusted('<b>x</b>')}${null}${false}${undefined}${0}`.value).toBe('<b>x</b>0');
  });
});

describe('session cookie', () => {
  const codec = new SessionCodec('a-secret-that-is-long-enough-to-use-here');

  it('round-trips and hides the API key', () => {
    const sealed = codec.seal(session);
    expect(sealed).not.toContain('aak_');
    expect(Buffer.from(sealed, 'base64url').toString('latin1')).not.toContain('owner');
    expect(codec.open(sealed)).toEqual(session);
  });

  it('refuses altered, truncated, foreign and expired cookies', () => {
    const sealed = codec.seal(session);
    const bytes = Buffer.from(sealed, 'base64url');
    bytes[20] = (bytes[20] ?? 0) ^ 1;
    expect(codec.open(bytes.toString('base64url'))).toBeNull();
    expect(codec.open(sealed.slice(0, 20))).toBeNull();
    expect(new SessionCodec('another-secret-that-is-long-enough-too').open(sealed)).toBeNull();
    expect(codec.open(sealed, session.expiresAt)).toBeNull();
    expect(codec.open('not base64 at all !!')).toBeNull();
    expect(codec.open(undefined)).toBeNull();
  });

  it('compares CSRF tokens exactly', () => {
    expect(csrfMatches('abc', 'abc')).toBe(true);
    expect(csrfMatches('abc', 'abd')).toBe(false);
    expect(csrfMatches('abc', 'ab')).toBe(false);
    expect(csrfMatches('abc', undefined)).toBe(false);
  });

  it('parses and writes cookies', () => {
    expect(parseCookies('a=1; b=x=y; a=2')).toEqual({ a: '1', b: 'x=y' });
    expect(serializeCookie('n', 'v', { secure: true, maxAgeSeconds: 10.7 })).toBe(
      'n=v; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=10',
    );
  });
});

describe('safePath', () => {
  it('allows only same-site relative paths', () => {
    expect(safePath('/products?market=ID')).toBe('/products?market=ID');
    expect(safePath('//evil.example/x')).toBe('/');
    expect(safePath('https://evil.example')).toBe('/');
    expect(safePath('/\\evil.example')).toBe('/');
    expect(safePath(undefined, '/content')).toBe('/content');
  });
});

describe('format', () => {
  it('links only http(s) URLs', () => {
    expect(external('javascript:alert(1)').value).not.toContain('href');
    expect(external('https://shop.example/p').value).toContain('href="https://shop.example/p"');
    expect(external('https://shop.example/p').value).toContain('rel="noopener noreferrer"');
    expect(external(null).value).toContain('none');
  });

  it('formats money per market and keeps unknowns honest', () => {
    expect(money('249000', 'IDR', 'ID').replace(/\s/g, ' ')).toBe('Rp 249.000');
    expect(money('19.9', 'USD', 'US')).toBe('$19.90');
    expect(money(null, 'USD', 'US')).toBe('unknown');
    expect(percent(0.12)).toBe('12%');
    expect(percent(0.055)).toBe('5.5%');
    expect(percent(null)).toBe('unknown');
  });
});
