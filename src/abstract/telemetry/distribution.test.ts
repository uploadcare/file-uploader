import { afterEach, describe, expect, it, vi } from 'vitest';

describe('DISTRIBUTION', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('is `source` when the source runs unbuilt', async () => {
    const { DISTRIBUTION } = await import('./distribution');

    expect(DISTRIBUTION).toBe('source');
  });

  it('is what the build defined: `npm` or `web/<file>`', async () => {
    // A build replaces the identifier at compile time; a global stands in for that here.
    vi.stubGlobal('__UC_DISTRIBUTION__', 'web/file-uploader.min');
    vi.resetModules();

    const { DISTRIBUTION } = await import('./distribution');

    expect(DISTRIBUTION).toBe('web/file-uploader.min');
  });
});
