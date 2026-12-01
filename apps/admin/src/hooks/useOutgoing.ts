// Файл в ответ человеку: запись голосового с микрофона, видео и фото с диска или из буфера. Файл начинает загружаться сразу, как только
// его приложили (useAttachment), — к нажатию «Отправить» он обычно уже на сервере.
import type { OutgoingMedia } from '@yaswami/core';
import { MEDIA_MAX_BYTES } from '@yaswami/core';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../api.ts';
import type { Outgoing } from '../api.ts';
import { megabytes, voiceMime } from '../lib/inbox.ts';

/**
 * Запись голосового: `start` спрашивает микрофон и пишет, `stop` отдаёт запись, `cancel` выбрасывает.
 * `seconds` — сколько уже записано, для таймера. Микрофон отпускаем сразу после записи: иначе браузер держит значок записи.
 */
export function useVoiceRecorder(onDone: (file: Outgoing) => void) {
  const [seconds, setSeconds] = useState<number | null>(null); // null — не пишем
  const recorder = useRef<MediaRecorder | null>(null);
  const keep = useRef(true);

  useEffect(() => {
    if (seconds === null) return;
    const started = Date.now() - seconds * 1000;
    const timer = setInterval(() => setSeconds((Date.now() - started) / 1000), 250);
    return () => clearInterval(timer);
    // Таймер ставим один раз на запись, а не на каждую секунду.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seconds === null]);

  // Ушли с экрана посреди записи — запись выбрасываем и отпускаем микрофон.
  useEffect(() => () => { keep.current = false; recorder.current?.stop(); }, []);

  async function start() {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      return void toast.error('Нет доступа к микрофону: разрешите его браузеру');
    }
    const mimeType = voiceMime((t) => MediaRecorder.isTypeSupported(t));
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    const chunks: Blob[] = [];
    const startedAt = Date.now();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      recorder.current = null;
      setSeconds(null);
      if (keep.current && chunks.length) onDone({ type: 'voice', blob: new Blob(chunks, { type: rec.mimeType }), duration: (Date.now() - startedAt) / 1000 });
    };
    keep.current = true;
    recorder.current = rec;
    rec.start();
    setSeconds(0);
  }

  const finish = (save: boolean) => {
    keep.current = save;
    recorder.current?.stop();
  };
  return { recording: seconds !== null, seconds: seconds ?? 0, start, stop: () => finish(true), cancel: () => finish(false) };
}

/** Видео с диска: длительность и размер кадра читаем в браузере — Telegram нужны они, чтобы показать видео, а не файл. */
export function readVideo(blob: File): Promise<Outgoing> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    const done = (meta: Partial<Outgoing>) => {
      URL.revokeObjectURL(url);
      resolve({ type: 'video', blob, file_name: blob.name, ...meta });
    };
    video.preload = 'metadata';
    video.onloadedmetadata = () => done({
      duration: Number.isFinite(video.duration) ? video.duration : undefined, width: video.videoWidth || undefined, height: video.videoHeight || undefined,
    });
    video.onerror = () => done({}); // формат браузеру не знаком (бывает с mov) — без размеров, сервер переложит в mp4
    video.src = url;
  });
}

// Файлы из Finder иногда приходят без типа (mov, heic) — тогда узнаём их по расширению.
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif|tiff?|bmp|hei[cf])$/i;
const VIDEO_EXT = /\.(mov|mp4|m4v|webm)$/i;
// Картинки, которые сервер (sharp) открывает сам; остальное (HEIC с iPhone) перекладываем в JPEG здесь.
const SERVER_IMAGE = /^image\/(jpeg|png|webp|gif|avif|tiff)$/;
const PHOTO_SIDE = 2560; // как у сервера: больше Telegram не показывает

export const isImage = (file: File) => file.type.startsWith('image/') || (!file.type && IMAGE_EXT.test(file.name));

/** Картинка из буфера обмена (скриншот); null — в буфере её нет, вставится текст. */
export const pastedImage = (data: DataTransfer): File | null => [...data.files].find(isImage) ?? null;

/**
 * Картинка, которую сервер не откроет (HEIC), — в JPEG силами браузера: Safari HEIC читает, Chrome — нет, тогда
 * ошибка с подсказкой. Размер сразу уменьшаем до PHOTO_SIDE — меньше грузить.
 */
async function browserJpeg(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('Браузер не открыл эту картинку: откройте фото в Safari или сохраните его как JPEG');
  }
  const k = Math.min(1, PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * k);
  canvas.height = Math.round(bitmap.height * k);
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  if (!jpeg) throw new Error('Не получилось подготовить фото');
  return jpeg;
}

/** Файл с диска или из буфера: фото (сервер переложит его в JPEG) или видео; null — такой файл не отправляем. */
export function readPicked(file: File): Promise<Outgoing> | null {
  if (isImage(file)) {
    const name = file.name || 'photo';
    return SERVER_IMAGE.test(file.type)
      ? Promise.resolve({ type: 'photo', blob: file, file_name: name })
      : browserJpeg(file).then((blob) => ({ type: 'photo', blob, file_name: name.replace(/\.[a-z0-9]+$/i, '') + '.jpg' }));
  }
  if (file.type.startsWith('video/') || VIDEO_EXT.test(file.name)) return readVideo(file);
  return null;
}

/**
 * Приложить файл с диска или из буфера: слишком большой — говорим сразу, а не после минуты загрузки; не фото и не
 * видео — тоже. `what` — что можно приложить, для текста ошибки. Ей пользуются ответ в переписке и рассылка.
 */
export function attachPicked(picked: File, attach: (file: Outgoing) => void, what = 'фото или видео') {
  if (picked.size > MEDIA_MAX_BYTES) return void toast.error(`Файл ${megabytes(picked.size)} — больше ${megabytes(MEDIA_MAX_BYTES)}: Telegram столько не примет. Сожмите или обрежьте его`);
  const read = readPicked(picked);
  if (!read) return void toast.error(`Можно приложить только ${what}`);
  read.then(attach, (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)));
}

/** Приложенный файл: `progress` — доля загруженного (0…1), `error` — текст ошибки загрузки. */
export interface Attachment {
  file: Outgoing;
  status: 'uploading' | 'done' | 'failed';
  progress: number;
  error?: string;
}

/**
 * Вложение к ответу: `attach` сразу начинает загрузку в бакет и показывает прогресс, `remove` прерывает её,
 * `retry` загружает заново после ошибки. `media` — обещание загрузки: его ждёт отправка, поэтому «Отправить» можно
 * нажать, не дожидаясь конца. Сменился диалог — вложение выбрасываем: файл загружен в папку прежнего собеседника.
 */
export const useAttachment = (conversation: string) =>
  useUpload((file, onProgress, signal) => api.inboxMediaUpload(conversation, file, onProgress, signal), conversation);

/** Загрузка файла в бакет: куда — решает `upload`; сменился `reset` — вложение выбрасываем. Ей же пользуется рассылка. */
export function useUpload(upload: (file: Outgoing, onProgress: (share: number) => void, signal: AbortSignal) => Promise<OutgoingMedia>, reset: string) {
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const job = useRef<{ media: Promise<OutgoingMedia>; abort: AbortController } | null>(null);

  const start = (file: Outgoing) => {
    job.current?.abort.abort();
    const abort = new AbortController();
    setAttachment({ file, status: 'uploading', progress: 0 });
    const mine = (update: (a: Attachment) => Attachment) => setAttachment((a) => (a && a.file === file && !abort.signal.aborted ? update(a) : a));
    const media = upload(file, (progress) => mine((a) => ({ ...a, progress })), abort.signal);
    media.then(
      () => mine((a) => ({ ...a, status: 'done', progress: 1 })),
      (e: unknown) => mine((a) => ({ ...a, status: 'failed', error: e instanceof Error ? e.message : String(e) })),
    );
    job.current = { media, abort };
  };

  const remove = () => {
    job.current?.abort.abort();
    job.current = null;
    setAttachment(null);
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => remove, [reset]);

  return {
    attachment,
    attach: start,
    remove,
    retry: () => attachment && start(attachment.file),
    /** Обещание загрузки для отправки; после ошибки — null: отправлять нечего, пока не повторили. */
    media: () => (attachment && attachment.status !== 'failed' ? job.current?.media ?? null : null),
  };
}
