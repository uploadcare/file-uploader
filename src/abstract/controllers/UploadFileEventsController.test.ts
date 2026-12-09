import { describe, expect, it, vi } from 'vitest';
import { ControllerContainer } from '../di/ControllerContainer';
import { UploaderEventType } from '../EventBus';
import { EventEmitter } from '../EventEmitter';
import { ErrorReports } from '../telemetry/error-reports';
import type { Uid } from '../Uid';
import { UploadCollectionController } from './UploadCollectionController';
import { UploadFileEventsController } from './UploadFileEventsController';

const setup = () => {
  const container = new ControllerContainer();
  const emit = vi.fn();
  container.bind(EventEmitter, () => ({ emit }) as unknown as EventEmitter);
  const collection = container.get(UploadCollectionController);
  const events = container.get(UploadFileEventsController);
  const urlEmits = () => emit.mock.calls.filter(([type]) => type === UploaderEventType.FILE_URL_CHANGED);
  return { container, collection, events, urlEmits };
};

describe('UploadFileEventsController.urlChanged', () => {
  it('reports a URL once, though a later flush names the file again (cropPreset sets it mid-flush)', () => {
    const t = setup();
    const uid = t.collection.add({ fileName: 'a.jpg' });
    t.collection.read(uid)!.set('cdnUrl', 'https://ucarecdn.com/x/-/crop/1x1/0,0/');

    t.events.urlChanged([uid]);
    t.events.urlChanged([uid]);

    expect(t.urlEmits()).toHaveLength(1);
  });

  it('reports each new URL of a file', () => {
    const t = setup();
    const uid = t.collection.add({ fileName: 'a.jpg' });
    const entry = t.collection.read(uid)!;

    entry.set('cdnUrl', 'https://ucarecdn.com/x/');
    t.events.urlChanged([uid]);
    entry.set('cdnUrl', 'https://ucarecdn.com/x/-/rotate/90/');
    t.events.urlChanged([uid]);

    expect(t.urlEmits()).toHaveLength(2);
  });
});

describe('UploadFileEventsController.failed', () => {
  it('reports nothing for an entry it does not know', () => {
    const t = setup();

    expect(t.events.failed('never-added' as Uid)).toBe(false);
  });

  it("reports each error of a new verdict as a rejection, with the file's details", () => {
    const t = setup();
    const rejected = vi.spyOn(t.container.get(ErrorReports), 'rejected').mockImplementation(() => {});
    const uid = t.collection.add({ fileName: 'a.jpg', mimeType: 'image/jpeg', fileSize: 5, source: 'local' });
    t.collection
      .read(uid)!
      .set('errors', [
        { type: 'FILE_SIZE_EXCEEDED', message: 'too big' },
        { message: 'from a validator of the integrator own' },
      ] as never);

    t.events.failed(uid);
    t.events.failed(uid);

    const details = { mimeType: 'image/jpeg', bytes: 5, source: 'local' };
    expect(rejected.mock.calls).toEqual([
      ['FILE_SIZE_EXCEEDED', 'file', details],
      ['CUSTOM_ERROR', 'file', details],
    ]);
  });

  it('reports a verdict once: the same errors again are not news, different ones are', () => {
    const t = setup();
    const uid = t.collection.add({ fileName: 'a.jpg' });
    const entry = t.collection.read(uid)!;
    entry.set('errors', [{ type: 'FILE_SIZE_EXCEEDED', message: 'too big' }] as never);

    expect(t.events.failed(uid)).toBe(true);
    entry.set('errors', [{ type: 'FILE_SIZE_EXCEEDED', message: 'too big' }] as never);
    expect(t.events.failed(uid)).toBe(false);
    entry.set('errors', [{ type: 'FORBIDDEN_FILE_TYPE', message: 'wrong type' }] as never);
    expect(t.events.failed(uid)).toBe(true);
  });
});
