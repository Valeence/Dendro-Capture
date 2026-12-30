// Local text recognition with Tesseract.js (English and French). A single worker is created on first use
// and reused for the lifetime of the app. Jobs are queued so only one runs at a time.
import Tesseract from 'tesseract.js';
import { dataUrl } from './util';
import { prepareOcrImage } from './ocrImage';

let workerPromise: ReturnType<typeof Tesseract.createWorker> | null = null;

const getWorker = () => {
  if (!workerPromise) {
    workerPromise = Tesseract.createWorker('eng+fra', undefined, {
      workerPath: '/ocr/worker.min.js',
      corePath: '/ocr/core',
      langPath: '/ocr/tessdata/',
      workerBlobURL: false,
      gzip: true,
    }).catch((error) => {
      // Reset so the next job tries to create the worker again.
      workerPromise = null;
      throw error;
    }) as ReturnType<typeof Tesseract.createWorker>;
  }
  return workerPromise;
};

let queue: Promise<unknown> = Promise.resolve();

/** Returns the text found in a PNG or JPEG capture, or an empty string when there is none. */
export const recognizeText = (pngBase64: string): Promise<string> => {
  const job = queue.then(async () => {
    const image = await prepareOcrImage(dataUrl(pngBase64));
    const worker = await getWorker();
    const result = await worker.recognize(image);
    return result.data.text.replace(/\0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  });
  queue = job.catch(() => undefined);
  return job;
};
