import { describe, expect, it } from 'vitest';
import { describeError, redactErrorMessage } from './error-taxonomy';

/** An Upload API error as upload-client builds it: `name`, `code`, and the response it read. */
const uploadError = (code: string, statusCode: number) =>
  Object.assign(new Error('Upload API said no.'), { name: 'UploadError', code, response: { error: { statusCode } } });

describe('describeError', () => {
  it('describes an Upload API error by its class, code and status', () => {
    expect(describeError(uploadError('SignatureExpirationError', 400))).toEqual({
      errorClass: 'UploadError',
      code: 'SignatureExpirationError',
      status: 400,
      retryable: false,
      error: 'Upload API said no.',
    });
  });

  it.each([
    ['a network failure', Object.assign(new Error('offline'), { name: 'NetworkError' })],
    ['throttling', uploadError('RequestThrottledError', 429)],
    ['a server error', uploadError('UploadFailedError', 503)],
  ])('marks %s as retryable', (_, error) => {
    expect(describeError(error).retryable).toBe(true);
  });

  it('describes a DOMException by its name, ignoring its numeric legacy code', () => {
    expect(describeError(new DOMException('Permission denied', 'NotAllowedError'))).toEqual({
      errorClass: 'NotAllowedError',
      code: undefined,
      status: undefined,
      retryable: false,
      error: 'Permission denied',
    });
  });

  it.each([
    ['a string', 'plain string failure', 'string'],
    ['a number', 42, 'number'],
    ['null', null, 'object'],
  ])('describes a thrown %s by its type and its text', (_, thrown, errorClass) => {
    expect(describeError(thrown)).toEqual({
      errorClass,
      code: undefined,
      status: undefined,
      retryable: false,
      error: String(thrown),
    });
  });

  it('ignores fields of the wrong type', () => {
    const odd = { name: 7, code: 404, message: { text: 'no' }, response: { error: { statusCode: '500' } } };

    expect(describeError(odd)).toEqual({
      errorClass: 'object',
      code: undefined,
      status: undefined,
      retryable: false,
      error: '[object Object]',
    });
  });
});

describe('redactErrorMessage', () => {
  it('replaces URLs and uuids, which name files and CDN hosts', () => {
    expect(
      redactErrorMessage(
        'Failed https://ucarecdn.com/0e4b6a5e-6b2f-4c3c-9e1a-2c1f8b7a6d5e/photo.jpg and 0E4B6A5E-6B2F-4C3C-9E1A-2C1F8B7A6D5E',
      ),
    ).toBe('Failed <url> and <uuid>');
  });

  it('keeps at most 200 characters', () => {
    expect(redactErrorMessage('x'.repeat(500))).toHaveLength(200);
  });
});
