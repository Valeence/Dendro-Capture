import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareOcrImage } from '../src/lib/ocrImage.ts';

const png = 'data:image/png;base64,iVBORw0KGgo=';
const jpeg = 'data:image/jpeg;base64,/9j/';

function browser(t) {
  const output = new Blob(['pixels'], { type: 'image/png' });
  const state = { width: 800, height: 600, output, draws: [], reads: [] };
  const ctx = { drawImage(img, ...bounds) { state.draws.push(bounds); } };
  const canvas = {
    getContext: () => state.noCanvas ? null : ctx,
    toBlob(callback, type) {
      assert.equal(type, 'image/png');
      callback(state.output);
    },
  };
  globalThis.Image = class {
    async decode() {
      state.reads.push(this.src);
      if (state.corrupt) throw new Error('Unreadable image.');
      this.naturalWidth = state.width;
      this.naturalHeight = state.height;
    }
  };
  globalThis.document = { createElement: tag => { assert.equal(tag, 'canvas'); return canvas; } };
  t.after(() => { delete globalThis.Image; delete globalThis.document; });
  return state;
}

test('OCR · réencoder même les petites captures et conserver les proportions des panoramas', async t => {
  const b = browser(t);
  for (const [source, width, height, w, h] of [
    [png, 800, 600, 800, 600], [jpeg, 800, 600, 800, 600],
    [png, 5600, 1800, 2800, 900], [jpeg, 1200, 11200, 600, 5600],
    [png, 1, 16000, 1, 5600],
  ]) {
    Object.assign(b, { width, height });
    assert.equal(await prepareOcrImage(source), b.output);
    assert.deepEqual(b.draws.at(-1), [0, 0, w, h]);
  }
});

test('OCR · refuser les autres formats et URL avant de créer une image', async t => {
  const b = browser(t);
  for (const source of ['', 'https://example.invalid/image.png', 'data:image/png;base64,AAAA',
    'data:image/jpeg;base64,iVBORw0KGgo=', 'data:image/svg+xml,<svg/>']) {
    await assert.rejects(prepareOcrImage(source), /format/);
  }
  assert.deepEqual(b.reads, []);
});

test('OCR · ne jamais transmettre le fichier brut quand une étape échoue', async t => {
  const b = browser(t);
  b.corrupt = true;
  await assert.rejects(prepareOcrImage(png), /Unreadable/);
  b.corrupt = false;
  b.width = 0;
  await assert.rejects(prepareOcrImage(png), /Empty/);
  b.width = 900;
  b.noCanvas = true;
  await assert.rejects(prepareOcrImage(jpeg), /rendering/);
  b.noCanvas = false;
  for (const result of [null, new Blob([]), new Blob(['bad'], { type: 'image/jpeg' })]) {
    b.output = result;
    await assert.rejects(prepareOcrImage(png), /encoding/);
  }
});
