import type { LazyPluginEntry } from '../../abstract/managers/plugin/LazyPluginLoader';
import { cameraPlugin } from '../../plugins/cameraPlugin';
import { cloudImageEditorPlugin } from '../../plugins/cloudImageEditorPlugin';
import { externalSourcesPlugin } from '../../plugins/externalSourcesPlugin';
import { imageShrinkPlugin } from '../../plugins/imageShrinkPlugin';
import { instagramPlugin } from '../../plugins/instagramPlugin';
import { localSourcePlugin } from '../../plugins/localSourcePlugin';
import { urlSourcePlugin } from '../../plugins/urlSourcePlugin';
import { deserializeCsv } from '../../utils/comma-separated';
import { ExternalUploadSource, INSTAGRAM_SOURCE, UploadSource } from '../../utils/UploadSource';

export const fileUploaderLazyPlugins: LazyPluginEntry[] = [
  {
    id: 'cloud-image-editor',
    configDeps: ['useCloudImageEditor'],
    isEnabled: (get) => !!get('useCloudImageEditor'),
    load: () => cloudImageEditorPlugin,
  },
  {
    id: 'image-shrink',
    configDeps: ['imageShrink'],
    isEnabled: (get) => !!get('imageShrink'),
    load: () => imageShrinkPlugin,
  },
  {
    id: 'local',
    configDeps: ['sourceList'],
    isEnabled: (get) => deserializeCsv(get('sourceList')).includes(UploadSource.LOCAL),
    load: () => localSourcePlugin,
  },
  {
    id: 'camera',
    configDeps: ['sourceList'],
    isEnabled: (get) => deserializeCsv(get('sourceList')).includes(UploadSource.CAMERA),
    load: () => cameraPlugin,
  },
  {
    id: 'instagram',
    configDeps: ['sourceList'],
    isEnabled: (get) => deserializeCsv(get('sourceList')).includes(INSTAGRAM_SOURCE),
    load: () => instagramPlugin,
  },
  {
    id: 'external-sources',
    configDeps: ['sourceList'],
    isEnabled: (get) => {
      const sources = deserializeCsv(get('sourceList'));
      return Object.values(ExternalUploadSource).some((src) => sources.includes(src));
    },
    load: () => externalSourcesPlugin,
  },
  {
    id: 'url-source',
    configDeps: ['sourceList'],
    isEnabled: (get) => deserializeCsv(get('sourceList')).includes(UploadSource.URL),
    load: () => urlSourcePlugin,
  },
];
