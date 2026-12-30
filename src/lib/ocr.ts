// Local text recognition with Tesseract.js (English and French). A single worker is created on first use
// and reused for the lifetime of the app. Jobs are queued so only one runs at a time.
import Tesseract from 'tesseract.js';
import { dataUrl } from './util';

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

/** Wider images are downscaled before recognition, which is much faster on large captures. */
const MAX_OCR_WIDTH = 2800;

/** Returns a data URL for the image to recognize, downscaled when it is wider than `MAX_OCR_WIDTH`. */
const prepareImage = (pngBase64: string): Promise<string> =>
  new Promise((resolve) => {
    const source = dataUrl(pngBase64);
    const image = new Image();
    image.onload = () => {
      if (image.naturalWidth <= MAX_OCR_WIDTH) {
        resolve(source);
        return;
      }
      const scale = MAX_OCR_WIDTH / image.naturalWidth;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      const context = canvas.getContext('2d');
      if (!context) {
        resolve(source);
        return;
      }
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/png'));
    };
    image.onerror = () => resolve(source);
    image.src = source;
  });

let queue: Promise<unknown> = Promise.resolve();

/** Returns the text found in a PNG, or an empty string when there is none. */
export const recognizeText = (pngBase64: string): Promise<string> => {
  const job = queue.then(async () => {
    const worker = await getWorker();
    const result = await worker.recognize(await prepareImage(pngBase64));
    return result.data.text.replace(/\0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  });
  queue = job.catch(() => undefined);
  return job;
};
