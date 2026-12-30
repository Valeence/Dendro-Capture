// Ne donner au moteur OCR que des pixels décodés par WebView2 et réencodés
// localement. Un échec de décodage ou de rendu doit arrêter la reconnaissance.
export async function prepareOcrImage(source: string): Promise<Blob> {
  if (!source.startsWith('data:image/png;base64,iVBORw0KGgo') &&
      !source.startsWith('data:image/jpeg;base64,/9j/')) {
    throw new Error('Unsupported capture format for OCR.');
  }
  const image = new Image();
  image.src = source;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  if (!width || !height) throw new Error('Empty image for OCR.');

  // Conserver les proportions, y compris pour les captures verticales.
  const scale = Math.min(1, 2800 / width, 5600 / height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Image rendering unavailable for OCR.');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.size && blob.type === 'image/png') resolve(blob);
      else reject(new Error('PNG encoding failed for OCR.'));
    }, 'image/png');
  });
}
