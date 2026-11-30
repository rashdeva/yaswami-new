// Файл в ответ человеку: запись голосового с микрофона и видео с диска. Сам файл уходит при отправке (useInbox: send).
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { Outgoing } from '../api.ts';
import { voiceMime } from '../lib/inbox.ts';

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
