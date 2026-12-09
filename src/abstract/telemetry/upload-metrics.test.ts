import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControllerContainer } from '../di/ControllerContainer';
import { EventBus, UploaderEventType } from '../EventBus';
import { EventEmitter } from '../EventEmitter';
import { TelemetryManager } from '../managers/TelemetryManager';
import { UploadMetrics } from './upload-metrics';

const setup = () => {
  const container = new ControllerContainer();
  const reportOnUploadEnd = vi.spyOn(container.get(TelemetryManager), 'reportOnUploadEnd');
  const metrics = container.get(UploadMetrics);
  const addFile = () => container.get(EventEmitter).emit(UploaderEventType.FILE_ADDED, {} as never);
  return { container, metrics, reportOnUploadEnd, addFile };
};

/** Advance the clock `performance.now()` reads. */
const wait = (ms: number) => vi.advanceTimersByTime(ms);
const now = () => performance.now();

describe('UploadMetrics', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers its report with the telemetry manager', () => {
    const { metrics, reportOnUploadEnd } = setup();
    const drain = vi.spyOn(metrics, 'drain');

    reportOnUploadEnd.mock.calls[0]?.[0](true);

    expect(drain).toHaveBeenCalledWith(true);
  });

  it('reports nothing when nothing settled and no file was added', () => {
    const { metrics } = setup();

    expect(metrics.drain(true)).toEqual({});
  });

  describe('batch', () => {
    it('summarizes the files that settled: counts, bytes, times and sources', () => {
      const { metrics } = setup();
      const startedAt = now();
      wait(300);
      metrics.succeeded(startedAt, 'local', 1000);
      const secondAt = now();
      wait(500);
      metrics.succeeded(secondAt, 'url', 2000);
      const thirdAt = now();
      wait(50);
      metrics.failed(thirdAt, 'local');

      expect(metrics.drain(false)).toEqual({
        batch: {
          files: 2,
          failed: 1,
          bytes: 3000,
          durationMs: 850,
          p50Ms: 300,
          maxMs: 500,
          bySource: { local: 2, url: 1 },
        },
      });
    });

    it('times the batch from its first file started to its last result, whatever order they settle in', () => {
      const { metrics } = setup();
      const firstAt = now();
      wait(100);
      const secondAt = now();
      wait(100);
      metrics.succeeded(secondAt, 'local', 1);
      wait(100);
      metrics.succeeded(firstAt, 'local', 1);

      expect(metrics.drain(false).batch).toMatchObject({ durationMs: 300, p50Ms: 100, maxMs: 300 });
    });

    it('takes the lower middle as the median of an even count', () => {
      const { metrics } = setup();
      for (const ms of [40, 10, 30, 20]) {
        const startedAt = now();
        wait(ms);
        metrics.succeeded(startedAt, 'local', 1);
      }

      expect(metrics.drain(false).batch).toMatchObject({ p50Ms: 20, maxMs: 40 });
    });

    it('reports a batch of failures only with zero times', () => {
      const { metrics } = setup();
      const startedAt = now();
      wait(20);
      metrics.failed(startedAt, 'camera');

      expect(metrics.drain(false).batch).toEqual({
        files: 0,
        failed: 1,
        bytes: 0,
        durationMs: 20,
        p50Ms: 0,
        maxMs: 0,
        bySource: { camera: 1 },
      });
    });

    it('rounds times to whole milliseconds', () => {
      const { metrics } = setup();
      const startedAt = now();
      wait(10.6);
      metrics.succeeded(startedAt, 'local', 1);

      expect(metrics.drain(false).batch).toMatchObject({ durationMs: 11, p50Ms: 11 });
    });

    it('reports a source of the integrator own, or none, as other', () => {
      const { metrics } = setup();
      for (const source of ['my-company-source', null, 'dropbox', 'js-api']) {
        metrics.succeeded(now(), source, 1);
      }

      expect(metrics.drain(false).batch?.bySource).toEqual({ other: 2, dropbox: 1, 'js-api': 1 });
    });

    it('reports each file once: a drain starts over', () => {
      const { metrics } = setup();
      metrics.succeeded(now(), 'local', 1);
      metrics.drain(false);

      const startedAt = now();
      wait(5);
      metrics.succeeded(startedAt, 'url', 2);

      expect(metrics.drain(false).batch).toEqual({
        files: 1,
        failed: 0,
        bytes: 2,
        durationMs: 5,
        p50Ms: 5,
        maxMs: 5,
        bySource: { url: 1 },
      });
    });
  });

  describe('timings', () => {
    it('reports, on the first success, the time to the first file and from it to that success', () => {
      wait(1000);
      const { metrics, addFile } = setup();
      wait(2500);
      addFile();
      wait(400);
      addFile();
      wait(800);

      expect(metrics.drain(true)).toEqual({ timings: { firstFileMs: 2500, firstUploadMs: 1200 } });
    });

    it('reports them once', () => {
      const { metrics, addFile } = setup();
      addFile();

      expect(metrics.drain(true).timings).toBeDefined();
      expect(metrics.drain(true).timings).toBeUndefined();
    });

    it('waits for a success: a failed upload end does not report them', () => {
      const { metrics, addFile } = setup();
      addFile();
      wait(100);

      expect(metrics.drain(false).timings).toBeUndefined();
      wait(100);
      expect(metrics.drain(true).timings).toEqual({ firstFileMs: 0, firstUploadMs: 200 });
    });

    it('reports none when no file was added where the user sees it (a silent add emits no file-added)', () => {
      const { metrics } = setup();

      expect(metrics.drain(true).timings).toBeUndefined();
    });

    it('stops hearing of files once the ctx is disposed, without unsubscribing itself', () => {
      const { container, metrics } = setup();
      const bus = container.get(EventBus);
      container.dispose();

      // The ctx's bus dropped its listeners when the ctx went.
      bus.emit(UploaderEventType.FILE_ADDED, {} as never);
      expect(metrics.drain(true).timings).toBeUndefined();
    });
  });
});
