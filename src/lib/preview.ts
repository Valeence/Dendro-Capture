// Browser preview (`npm run dev:web`) for working on the interface without the desktop backend. A few
// read-only commands return sample data, and query parameters select the initial state:
//   ?setup=done        skip the first-run setup
//   ?view=library      open on a view (capture, library, queue, settings)
//   ?intro=0           skip the entry animation
//   ?lang=fr           interface language (en or fr)
//   ?empty=1           start with an empty library
import type { AppView, LibraryRecord, Settings } from './types';

const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);

export const previewParam = (name: string): string | null => params.get(name);

export const previewSettings = (settings: Settings): Settings => ({
  ...settings,
  setupDone: params.get('setup') === 'done' ? true : settings.setupDone,
  language: params.get('lang') === 'fr' ? 'fr' : params.get('lang') === 'en' ? 'en' : settings.language,
});

export const previewView = (): AppView | null => {
  const view = params.get('view');
  return view === 'capture' || view === 'library' || view === 'queue' || view === 'settings' ? view : null;
};

const SAMPLES: Array<[string, string, string]> = [
  ['Brave', 'Dendro Studios - Dev Portal', 'Dendro Captures 1738 captures sorted by recent\nCapture App Pairing Select Import Refresh'],
  ['Code', 'controller.ts - DendroCapture', 'export const useController = () => {\n  const [settings, setSettings] = useState(loadSettings);'],
  ['Blender', 'Kebab+Props - Blender 4.2', 'Object Mode View Select Add Object\nScene Collection'],
  ['Discord', '#general - Dendro Studios', 'Tu peux me renvoyer la capture du menu ?\nOui, deux secondes'],
  ['Explorer', 'Pictures', 'Home Gallery Desktop Downloads Documents Pictures'],
  ['League of Legends', 'League of Legends (TM) Client', 'VICTORY 12 / 3 / 9 Summoner Rift'],
  ['Brave', 'Menu kebab Ivry - Brave', 'Kebab classic 8,50 EUR\nKebab cheddar 9,50 EUR'],
  ['Figma', 'Landing page - Figma', 'Design Prototype Inspect Auto layout'],
];

const sampleRecords = (): LibraryRecord[] => {
  if (params.get('empty') === '1') return [];
  const now = Date.now();
  return Array.from({ length: 46 }, (_, index) => {
    const [appName, windowTitle, ocrText] = SAMPLES[index % SAMPLES.length];
    const video = index % 9 === 4;
    const capturedAt = new Date(now - index * index * 2_400_000 - index * 600_000).toISOString();
    return {
      id: `sample-${index}`,
      filePath: null,
      thumbPath: `/brand/${index % 3 === 0 ? 'icon-256.png' : index % 3 === 1 ? 'mark-512.png' : 'logo.png'}`,
      fileExists: false,
      fileSize: 240_000 + index * 31_000,
      metadataJson: JSON.stringify({
        id: `sample-${index}`,
        mode: index % 4 === 0 ? 'fullscreen' : 'area',
        mediaKind: video ? 'video' : 'image',
        mimeType: video ? 'video/mp4' : 'image/png',
        capturedAt,
        width: 2560 - (index % 5) * 320,
        height: 1440 - (index % 5) * 180,
        displayWidth: 2560,
        displayHeight: 1440,
        scaleFactor: 1,
        durationMs: video ? 12_000 : undefined,
        appName,
        windowTitle,
        ocrText: video ? undefined : ocrText,
        ocrState: video ? undefined : 'done',
      }),
    };
  });
};

export const previewInvoke = <T,>(command: string): Promise<T> => {
  switch (command) {
    case 'library_config':
      return Promise.resolve({
        libraryDir: 'C:\\Users\\you\\Pictures\\DendroCapture',
        defaultLibraryDir: 'C:\\Users\\you\\Pictures\\DendroCapture',
        isCustom: false,
      } as T);
    case 'library_list':
      return Promise.resolve(sampleRecords() as T);
    case 'library_import_legacy':
      return Promise.resolve(0 as T);
    case 'launched_hidden':
      return Promise.resolve(false as T);
    default:
      return Promise.reject(new Error('The desktop backend is not available in the browser preview'));
  }
};
