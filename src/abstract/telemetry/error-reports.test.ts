import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControllerContainer } from '../di/ControllerContainer';
import { UploaderEventType } from '../EventBus';
import { EventEmitter } from '../EventEmitter';
import { TelemetryManager } from '../managers/TelemetryManager';
import { ErrorReports, fileDetails } from './error-reports';

const setup = () => {
  const container = new ControllerContainer();
  const telemetry = container.get(TelemetryManager);
  const sent = vi.spyOn(telemetry, 'sendErrorEvent').mockImplementation(() => {});
  const reports = container.get(ErrorReports);
  const emit = (type: (typeof UploaderEventType)[keyof typeof UploaderEventType]) =>
    container.get(EventEmitter).emit(type, {} as never);
  const fail = (message = 'boom', details?: Record<string, string | number | boolean | null>) =>
    telemetry.sendEventError(new Error(message), 'file upload. Failed to upload file', 'upload', {
      operation: 'base',
      details,
    });
  return { container, telemetry, reports, sent, emit, fail };
};

const wait = (ms: number) => vi.advanceTimersByTime(ms);

describe('ErrorReports', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('grouping', () => {
    it('sends identical errors once, with how often they happened', () => {
      const { sent, fail } = setup();
      for (let i = 0; i < 10; i++) fail();

      wait(1000);

      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        event: 'error',
        stage: 'upload',
        operation: 'base',
        error: 'boom',
        count: 10,
      });
    });

    it('sends each distinct error once', () => {
      const { sent, fail } = setup();
      fail('boom');
      fail('bang');
      fail('boom');

      wait(1000);

      expect(sent.mock.calls.map(([metadata]) => [metadata.error, metadata.count])).toEqual([
        ['boom', 2],
        ['bang', 1],
      ]);
    });

    it('keeps the first error description: when and where it happened do not split a group', () => {
      const { sent, fail } = setup();
      fail();
      wait(500);
      fail();

      wait(1000);

      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[0]).toMatchObject({ uptimeMs: 0, count: 2 });
    });

    it('sums the files details: a count per value, the range of a number', () => {
      const { sent, fail } = setup();
      fail('boom', { mimeType: 'image/jpeg', bytes: 100, retry: false, source: 'local' });
      fail('boom', { mimeType: 'image/png', bytes: 5000, retry: true, source: 'local' });
      fail('boom', { mimeType: 'image/jpeg', bytes: 2000, retry: false, source: null });

      wait(1000);

      expect(sent.mock.calls[0]?.[0].details).toEqual({
        mimeType: { 'image/jpeg': 2, 'image/png': 1 },
        bytes: { min: 100, max: 5000 },
        retry: { false: 2, true: 1 },
        source: { local: 2 },
      });
    });

    it('sends no details for errors that carry none', () => {
      const { sent, fail } = setup();
      fail();

      wait(1000);

      expect(sent.mock.calls[0]?.[0]).not.toHaveProperty('details');
    });

    it('starts over once sent', () => {
      const { sent, fail } = setup();
      fail();
      wait(1000);
      fail();
      wait(1000);

      expect(sent.mock.calls.map(([metadata]) => metadata.count)).toEqual([1, 1]);
    });
  });

  describe('when they go', () => {
    it('waits for a second with no new error', () => {
      const { sent, fail } = setup();
      fail();
      wait(900);
      fail();
      wait(900);

      expect(sent).not.toHaveBeenCalled();
      wait(100);
      expect(sent).toHaveBeenCalledOnce();
    });

    it('goes at most 10 seconds after the first, however many follow', () => {
      const { sent, fail } = setup();
      fail();
      for (let i = 0; i < 12; i++) {
        wait(900);
        fail();
      }

      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[0].count).toBe(12);
    });

    it('waits for the end of a running upload, however the files fail in waves', () => {
      const { sent, fail, emit } = setup();
      emit(UploaderEventType.COMMON_UPLOAD_START);
      fail();
      wait(5000);
      fail();
      wait(5000);

      expect(sent).not.toHaveBeenCalled();
      emit(UploaderEventType.COMMON_UPLOAD_FAILED);
      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[0].count).toBe(2);
    });

    it('holds what was pending when an upload starts until it ends', () => {
      const { sent, fail, emit } = setup();
      fail();
      emit(UploaderEventType.COMMON_UPLOAD_START);
      wait(5000);

      expect(sent).not.toHaveBeenCalled();
      emit(UploaderEventType.COMMON_UPLOAD_SUCCESS);
      expect(sent).toHaveBeenCalledOnce();
    });

    it('does not wait for an upload end longer than a minute after the first error', () => {
      const { sent, fail, emit } = setup();
      emit(UploaderEventType.COMMON_UPLOAD_START);
      fail();
      wait(59_999);

      expect(sent).not.toHaveBeenCalled();
      wait(1);
      expect(sent).toHaveBeenCalledOnce();
    });

    it('sends nothing at an upload end with nothing pending', () => {
      const { sent, emit } = setup();
      emit(UploaderEventType.COMMON_UPLOAD_START);
      emit(UploaderEventType.COMMON_UPLOAD_SUCCESS);

      wait(60_000);

      expect(sent).not.toHaveBeenCalled();
    });

    it('drops what is pending with the ctx', () => {
      const { sent, fail, container } = setup();
      fail();
      container.dispose();

      wait(60_000);

      expect(sent).not.toHaveBeenCalled();
    });
  });

  describe('rejected', () => {
    it('reports a file rejected by validation by its rule, grouped, never by its message', () => {
      const { sent, reports } = setup();
      reports.rejected('FILE_SIZE_EXCEEDED', 'file', { mimeType: 'image/png', bytes: 10 });
      reports.rejected('FILE_SIZE_EXCEEDED', 'file', { mimeType: 'image/png', bytes: 20 });

      wait(1000);

      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        text: 'Error in file validation. Rejected',
        stage: 'validation',
        operation: 'file-rejected',
        errorClass: 'ValidationError',
        code: 'FILE_SIZE_EXCEEDED',
        error: '',
        retryable: false,
        count: 2,
        details: { mimeType: { 'image/png': 2 }, bytes: { min: 10, max: 20 } },
      });
    });

    it('reports a collection rejected by validation', () => {
      const { sent, reports } = setup();
      reports.rejected('TOO_MANY_FILES', 'collection');

      wait(1000);

      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        text: 'Error in collection validation. Rejected',
        operation: 'collection-rejected',
        code: 'TOO_MANY_FILES',
      });
    });

    it.each([
      'AUTH_TOKEN_ERROR',
      'UPLOAD_ERROR',
      'NETWORK_ERROR',
      'UNKNOWN_ERROR',
    ])('skips %s: the upload error it comes from is reported', (type) => {
      const { sent, reports } = setup();
      reports.rejected(type, 'file');

      wait(1000);

      expect(sent).not.toHaveBeenCalled();
    });

    it.each(['SOME_FILES_HAS_ERRORS', 'GROUP_ERROR'])('skips the collection error %s, reported elsewhere', (type) => {
      const { sent, reports } = setup();
      reports.rejected(type, 'collection');

      wait(1000);

      expect(sent).not.toHaveBeenCalled();
    });
  });
});

describe('fileDetails', () => {
  it('reports a file by its type, size and source, an integrator source as other', () => {
    expect(fileDetails({ mimeType: 'image/png', fileSize: 42, source: 'acme-dam' })).toEqual({
      mimeType: 'image/png',
      bytes: 42,
      source: 'other',
    });
    expect(fileDetails({ mimeType: null, fileSize: null, source: 'url' })).toEqual({
      mimeType: null,
      bytes: null,
      source: 'url',
    });
  });
});
