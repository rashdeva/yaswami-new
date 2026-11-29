// Картинка с устройства → data URL для сервера. Уменьшаем в браузере: фото с телефона весит мегабайты, а серверу
// нужен портрет в несколько сотен пикселей.

/** JPEG не больше `side` по длинной стороне. Бросает, если файл — не картинка, которую браузер умеет открыть. */
export async function toJpegDataUrl(file: Blob, side = 1024): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.9);
}
