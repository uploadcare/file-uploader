import { shrinkFile } from '@uploadcare/image-shrink';
import { describe, expect, it, vi } from 'vitest';
import type { PluginApi } from '../abstract/managers/plugin/PluginTypes';
import { bindPluginUsage } from '../abstract/telemetry/feature-usage';
import { imageShrinkPlugin } from './imageShrinkPlugin';

vi.mock('@uploadcare/image-shrink', () => ({
  shrinkFile: vi.fn(() => Promise.reject(new Error('canvas too large'))),
}));

type Hook = (args: { file: File; signal: AbortSignal }) => Promise<{ file: File }>;

const runHook = async () => {
  let handler: Hook | undefined;
  const warn = vi.fn();
  // Only what the plugin touches; the boundary cast is the one place the partial api meets the full type.
  const pluginApi = {
    config: { get: () => '800x600' },
    logger: { warn },
    registry: { registerFileHook: (hook: { handler: Hook }) => (handler = hook.handler) },
  } as unknown as PluginApi;
  await imageShrinkPlugin.setup({ pluginApi } as Parameters<typeof imageShrinkPlugin.setup>[0]);
  const file = new File(['x'], 'a.jpg', { type: 'image/jpeg' });

  const result = await handler?.({ file, signal: new AbortController().signal });
  return { file, result, warn };
};

describe('imageShrinkPlugin', () => {
  it('warns and uploads the original when shrinking fails', async () => {
    const { file, result, warn } = await runHook();

    expect(result?.file).toBe(file);
    expect(warn).toHaveBeenCalledWith('Image shrink failed, uploading the original', expect.any(Error));
  });

  it('uploads the original without a warning when the image is already under the limit', async () => {
    // image-shrink's way of saying there is nothing to do.
    vi.mocked(shrinkFile).mockRejectedValueOnce(new Error('Not required'));

    const { file, result, warn } = await runHook();

    expect(result?.file).toBe(file);
    expect(warn).not.toHaveBeenCalled();
  });

  it('uploads the original without a warning when image-shrink wraps its "Not required" error', async () => {
    // shrinkFile rethrows every inner failure in this shape (index.browser.mjs, the catch at the end of shrinkFile).
    vi.mocked(shrinkFile).mockRejectedValueOnce(
      new Error('Failed to shrink image. Message: "Not required".', { cause: new Error('Not required') }),
    );

    const { file, result, warn } = await runHook();

    expect(result?.file).toBe(file);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns when image-shrink wraps a real failure', async () => {
    vi.mocked(shrinkFile).mockRejectedValueOnce(
      new Error('Failed to shrink image. Message: "Not supported".', { cause: 'Not supported' }),
    );

    const { warn } = await runHook();

    expect(warn).toHaveBeenCalledWith('Image shrink failed, uploading the original', expect.any(Error));
  });
});

describe('imageShrinkPlugin quiet skips', () => {
  const runHookOn = async (file: File) => {
    let handler: Hook | undefined;
    const warn = vi.fn();
    const pluginApi = {
      config: { get: () => '800x600' },
      logger: { warn },
      registry: { registerFileHook: (hook: { handler: Hook }) => (handler = hook.handler) },
    } as unknown as PluginApi;
    await imageShrinkPlugin.setup({ pluginApi } as Parameters<typeof imageShrinkPlugin.setup>[0]);
    const result = await handler?.({ file, signal: new AbortController().signal });
    return { result, warn };
  };

  it('uploads a non-image as is, without trying to shrink it or warning', async () => {
    vi.mocked(shrinkFile).mockClear();
    const file = new File(['%PDF'], 'a.pdf', { type: 'application/pdf' });

    const { result, warn } = await runHookOn(file);

    expect(result?.file).toBe(file);
    expect(shrinkFile).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('uploads the original without a warning when image-shrink skips the image (a CMYK JPEG)', async () => {
    // image-shrink's skip for an image it won't re-encode, rethrown wrapped like every inner failure.
    vi.mocked(shrinkFile).mockRejectedValueOnce(
      new Error('Failed to shrink image. Message: "Should skipped".', { cause: new Error('Should skipped') }),
    );
    const file = new File(['x'], 'cmyk.jpg', { type: 'image/jpeg' });

    const { result, warn } = await runHookOn(file);

    expect(result?.file).toBe(file);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('imageShrinkPlugin usage', () => {
  /** Runs the hook on a plugin api whose usage is bound to a counter, and returns what it counted. */
  const runCounted = async (
    file = new File(['x'.repeat(100)], 'a.jpg', { type: 'image/jpeg' }),
    signal = new AbortController().signal,
  ) => {
    let handler: Hook | undefined;
    const pluginApi = {
      config: { get: () => '800x600' },
      logger: { warn: vi.fn() },
      registry: { registerFileHook: (hook: { handler: Hook }) => (handler = hook.handler) },
    } as unknown as PluginApi;
    const counted: Record<string, number> = {};
    bindPluginUsage(pluginApi, (key, by) => {
      counted[key] = (counted[key] ?? 0) + by;
    });
    await imageShrinkPlugin.setup({ pluginApi } as Parameters<typeof imageShrinkPlugin.setup>[0]);
    await handler?.({ file, signal });
    return counted;
  };

  it('counts an image shrunk and the bytes it saved', async () => {
    vi.mocked(shrinkFile).mockResolvedValueOnce(new File(['x'.repeat(40)], 'a.jpg', { type: 'image/jpeg' }));

    expect(await runCounted()).toEqual({ shrunk: 1, bytesSaved: 60 });
  });

  it('counts an image left as is on purpose as skipped', async () => {
    vi.mocked(shrinkFile).mockRejectedValueOnce(new Error('Not required'));

    expect(await runCounted()).toEqual({ skipped: 1 });
  });

  it('counts a real failure as failed', async () => {
    vi.mocked(shrinkFile).mockRejectedValueOnce(new Error('canvas too large'));

    expect(await runCounted()).toEqual({ failed: 1 });
  });

  it('counts nothing once the hook was given up on (timeout, removed file, torn-down ctx)', async () => {
    const controller = new AbortController();
    vi.mocked(shrinkFile).mockImplementationOnce(async () => {
      controller.abort();
      return new File(['x'.repeat(40)], 'a.jpg', { type: 'image/jpeg' });
    });

    expect(await runCounted(undefined, controller.signal)).toEqual({});
  });

  it('counts no negative saving when the shrunk file came out larger', async () => {
    vi.mocked(shrinkFile).mockResolvedValueOnce(new File(['x'.repeat(400)], 'a.jpg', { type: 'image/jpeg' }));

    expect(await runCounted()).toEqual({ shrunk: 1, bytesSaved: 0 });
  });

  it('counts nothing for a file that is not an image', async () => {
    expect(await runCounted(new File(['x'], 'a.txt', { type: 'text/plain' }))).toEqual({});
  });
});
