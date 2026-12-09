import { uploadFileGroup } from '@uploadcare/upload-client';
import { afterEach, expect, it, vi } from 'vitest';
import { delay } from '../../utils/delay';
import { ControllerContainer } from '../di/ControllerContainer';
import { __resetLoggerForTests } from '../logger';
import { TelemetryManager } from '../managers/TelemetryManager';
import { CollectionStateController } from './CollectionStateController';
import { UploadCollectionController } from './UploadCollectionController';
import { UploadCollectionEventsController } from './UploadCollectionEventsController';
import { UploadController } from './UploadController';
import { UploadGroupController } from './UploadGroupController';

vi.mock('@uploadcare/upload-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@uploadcare/upload-client')>();
  return { ...actual, uploadFileGroup: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetLoggerForTests();
});

it('publishes the grouped collection state so a block reading it in a later task gets no late-read warning', async () => {
  const container = new ControllerContainer();
  container.get(UploadCollectionController).add({ fileInfo: { uuid: 'srv' } as never, uuid: 'srv' });
  vi.spyOn(container.get(UploadController), 'buildUploadOptions').mockResolvedValue({ publicKey: 'pk' });
  vi.mocked(uploadFileGroup).mockResolvedValue({ uuid: 'group~1', cdnUrl: 'https://cdn/group~1/' } as never);
  const collectionState = container.get(CollectionStateController);

  const state = container.get(UploadCollectionEventsController).flushOutput();
  await container.get(UploadGroupController).create(state, () => true);
  await delay(0);

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const published = collectionState.get('collectionState');
  expect(published?.group?.cdnUrl).toBe('https://cdn/group~1/');
  expect(published?.status).toBe('success');
  expect(warn).not.toHaveBeenCalled();
  container.dispose();
});

it('sends no request for a collection that already has its group', async () => {
  vi.mocked(uploadFileGroup).mockClear();
  const container = new ControllerContainer();
  container.get(CollectionStateController).set('groupInfo', { uuid: 'group~1' } as never);
  const state = container.get(UploadCollectionEventsController).flushOutput();

  await container.get(UploadGroupController).create(state, () => true);

  expect(uploadFileGroup).not.toHaveBeenCalled();
  container.dispose();
});

it.each([
  ['an Error as it is', new Error('group failed'), (error: Error) => expect(error.message).toBe('group failed')],
  [
    'anything else wrapped in an Error',
    'a plain string',
    (error: Error) => {
      expect(error.message).toBe('Failed to create a group');
      expect(error.cause).toBe('a plain string');
    },
  ],
])('records a failed group request as the group error: %s', async (_, thrown, check) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const container = new ControllerContainer();
  container.get(UploadCollectionController).add({ fileInfo: { uuid: 'srv' } as never, uuid: 'srv' });
  vi.spyOn(container.get(UploadController), 'buildUploadOptions').mockResolvedValue({ publicKey: 'pk' });
  vi.mocked(uploadFileGroup).mockRejectedValueOnce(thrown);
  const state = container.get(UploadCollectionEventsController).flushOutput();

  await container.get(UploadGroupController).create(state, () => true);

  const groupError = container.get(CollectionStateController).get('groupError');
  expect(groupError).toBeInstanceOf(Error);
  check(groupError as Error);
  container.dispose();
});

it('records nothing for a failed group request that is no longer current', async () => {
  const container = new ControllerContainer();
  container.get(UploadCollectionController).add({ fileInfo: { uuid: 'srv' } as never, uuid: 'srv' });
  vi.spyOn(container.get(UploadController), 'buildUploadOptions').mockResolvedValue({ publicKey: 'pk' });
  vi.mocked(uploadFileGroup).mockRejectedValueOnce(new Error('group failed'));
  const state = container.get(UploadCollectionEventsController).flushOutput();

  await container.get(UploadGroupController).create(state, () => false);

  expect(container.get(CollectionStateController).get('groupError')).toBeNull();
  container.dispose();
});

it('reports a failed group request to telemetry', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const container = new ControllerContainer();
  const report = vi.spyOn(container.get(TelemetryManager), 'sendEventError').mockImplementation(() => {});
  container.get(UploadCollectionController).add({ fileInfo: { uuid: 'srv' } as never, uuid: 'srv' });
  vi.spyOn(container.get(UploadController), 'buildUploadOptions').mockResolvedValue({ publicKey: 'pk' });
  const failure = new Error('group failed');
  vi.mocked(uploadFileGroup).mockRejectedValueOnce(failure);
  const state = container.get(UploadCollectionEventsController).flushOutput();

  await container.get(UploadGroupController).create(state, () => true);

  expect(report).toHaveBeenCalledWith(failure, expect.stringContaining('file group'), 'upload', { operation: 'group' });
  container.dispose();
});
