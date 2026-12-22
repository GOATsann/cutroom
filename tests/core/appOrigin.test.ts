import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ protocol: {} }));

const { APP_ORIGIN, APP_INDEX_URL, bundlePathFor } = await import('../../src/main/appProtocol');
const { allowedCorsOrigin } = await import('../../src/main/mediaProtocol');

describe('app:// origin', () => {
  const bundle = '/opt/cutroom/out/renderer';

  it('serves the page from a real origin, not file://', () => {
    expect(APP_ORIGIN).toBe('app://cutroom');
    expect(APP_INDEX_URL).toBe('app://cutroom/index.html');
  });

  it('maps app://cutroom paths into the bundle only', () => {
    expect(bundlePathFor('app://cutroom/index.html', bundle)).toBe(`${bundle}/index.html`);
    expect(bundlePathFor('app://cutroom/', bundle)).toBe(`${bundle}/index.html`);
    expect(bundlePathFor('app://cutroom/assets/index-abc.js', bundle)).toBe(`${bundle}/assets/index-abc.js`);
    expect(bundlePathFor('app://cutroom/assets/a%20b.woff2', bundle)).toBe(`${bundle}/assets/a b.woff2`);
  });

  it('refuses other hosts, other schemes, escapes and bad encodings', () => {
    expect(bundlePathFor('app://other/index.html', bundle)).toBeNull();
    expect(bundlePathFor('file:///etc/passwd', bundle)).toBeNull();
    // The URL parser resolves encoded dot segments itself: the result stays inside the bundle.
    const dots = bundlePathFor('app://cutroom/%2e%2e/%2e%2e/main/index.js', bundle);
    expect(dots === null || dots.startsWith(`${bundle}/`)).toBe(true);
    expect(bundlePathFor('app://cutroom/assets/%2e%2e%2f%2e%2e%2fsecret', bundle)).toBeNull();
    expect(bundlePathFor('app://cutroom/%00.html', bundle)).toBeNull();
    expect(bundlePathFor('app://cutroom/%E0%A4%A', bundle)).toBeNull();
    expect(bundlePathFor('not a url', bundle)).toBeNull();
  });

  it('answers media CORS for exactly our page origin, never "null"', () => {
    expect(allowedCorsOrigin('app://cutroom', [APP_ORIGIN])).toBe('app://cutroom');
    expect(allowedCorsOrigin('null', [APP_ORIGIN])).toBeNull();
    // Even a caller that lists "null" by mistake never answers the opaque origin.
    expect(allowedCorsOrigin('null', ['null', APP_ORIGIN])).toBeNull();
    expect(allowedCorsOrigin('app://cutroom.evil', [APP_ORIGIN])).toBeNull();
    expect(allowedCorsOrigin('https://example.com', [APP_ORIGIN])).toBeNull();
    expect(allowedCorsOrigin(null, [APP_ORIGIN])).toBeNull();
    expect(allowedCorsOrigin('', [APP_ORIGIN])).toBeNull();
  });
});
