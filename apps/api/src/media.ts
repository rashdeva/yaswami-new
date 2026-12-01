// Вложения переписки: голосовые, аудио, видео, фото и файлы, которые люди присылают боту или на наши аккаунты.
// Файл кладём в бакет (`inbox/…`, ключ — inboxMediaKey в core), речь расшифровываем: роли Hermes читают переписку
// текстом, и без расшифровки голосовое для них пустое место. Админка показывает плеер и расшифровку.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import type { Conversation, MediaUploadInput, MessageMedia, MessageMediaInput, MessageMediaType, OutgoingMedia } from '@yaswami/core';
import { hasSpeech, inboxMediaKey, mediaExt, MEDIA_MAX_BYTES } from '@yaswami/core';
import { bucket } from './bucket.ts';
import { AppError } from './services.ts';
import { settings } from './settings.ts';
import { bot } from './telegram.ts';

/** Bot API отдаёт боту файлы до 20 МБ; больше — только ссылка «не сохранили». */
const BOT_FILE_MAX_BYTES = 20_000_000;
/** Расшифровка длиннее получаса — уже не реплика в переписке, а запись эфира: не тратим на неё запрос. */
const TRANSCRIBE_MAX_SECONDS = 30 * 60;

/** Длинная сторона фото, которое мы отправляем: больше Telegram всё равно не показывает. */
const PHOTO_SIDE = 2560;
/** Telegram не принимает фото, у которого одна сторона больше другой в 20 раз и сильнее (PHOTO_INVALID_DIMENSIONS). */
const PHOTO_RATIO_MAX = 20;

/**
 * Картинка для отправки фото — JPEG не больше PHOTO_SIDE: PNG-скриншот уходит фото, а не файлом, и в 10 МБ Telegram
 * укладывается. Длинный скриншот страницы дополняем белыми полями до PHOTO_RATIO_MAX — иначе Telegram откажет.
 * HEIC сборка sharp не читает (в ней нет HEVC): его админка перекладывает в JPEG сама. null — картинку не открыть.
 */
async function photoJpeg(data: Buffer): Promise<{ data: Buffer; width: number; height: number } | null> {
  try {
    const { data: flat, info } = await sharp(data).rotate().resize({ width: PHOTO_SIDE, height: PHOTO_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }).png().toBuffer({ resolveWithObject: true });
    const short = Math.ceil(Math.max(info.width, info.height) / PHOTO_RATIO_MAX);
    const padW = Math.max(0, short - info.width);
    const padH = Math.max(0, short - info.height);
    const out = await sharp(flat)
      .extend({ left: Math.floor(padW / 2), right: Math.ceil(padW / 2), top: Math.floor(padH / 2), bottom: Math.ceil(padH / 2), background: '#ffffff' })
      .jpeg({ quality: 85, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    return { data: out.data, width: out.info.width, height: out.info.height };
  } catch {
    return null;
  }
}

/** Бесплатный тариф Groq принимает файл до 25 МБ. */
const TRANSCRIBE_MAX_BYTES = 25_000_000;

/**
 * Расшифровка речи — Whisper на Groq (OpenAI-совместимый `/audio/transcriptions`): бесплатный тариф, Gemini не трогаем —
 * его лимит общий со сборщиком анонсов. Groq принимает ogg голосовых и mp4 кружков и видео как есть.
 * Тесты подменяют `transcribe`. null — ключа нет (GROQ_API_KEY) или Groq ошибся. Не бросает.
 */
export const transcriber = {
  async transcribe(data: Buffer, mimeType: string, fileName: string): Promise<string | null> {
    if (!settings.groqKey) return null;
    try {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(data)], { type: mimeType }), fileName);
      form.append('model', settings.transcribeModel);
      form.append('response_format', 'json');
      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST', headers: { authorization: `Bearer ${settings.groqKey}` }, body: form, signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`Groq ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return ((await res.json()) as { text?: string }).text?.trim() ?? null;
    } catch (e) {
      console.error('расшифровка:', e);
      return null;
    }
  },
};

/** Файл во входящем сообщении боту, как его описывает Bot API. */
export interface BotFile {
  type: MessageMediaType;
  file_id: string;
  file_size: number | null;
  mime_type: string | null;
  duration: number | null;
  file_name: string | null;
}

async function speech(media: MessageMediaInput, data: Buffer | null): Promise<string | null> {
  if (!data || !hasSpeech(media.type) || data.length > TRANSCRIBE_MAX_BYTES || (media.duration ?? 0) > TRANSCRIBE_MAX_SECONDS) return null;
  // Кружок и видео Telegram — mp4, голосовое — ogg/opus. Формат Groq определяет по расширению имени файла.
  const mime = media.mime_type ?? (media.type === 'voice' ? 'audio/ogg' : media.type === 'audio' ? 'audio/mpeg' : 'video/mp4');
  return (await transcriber.transcribe(data, mime, `${media.type}.${mediaExt(mime, media.type, media.file_name)}`)) || null;
}

/** Скачать файл у Bot API. null — больше лимита или Telegram не отдал. */
async function botDownload(file: BotFile): Promise<Buffer | null> {
  if ((file.file_size ?? 0) > BOT_FILE_MAX_BYTES) return null;
  const res = await bot.call('getFile', { file_id: file.file_id });
  const path = (res.result as { file_path?: string } | undefined)?.file_path;
  if (!path) return null;
  try {
    const got = await fetch(`https://api.telegram.org/file/bot${bot.token}/${path}`, { signal: AbortSignal.timeout(60_000) });
    return got.ok ? Buffer.from(await got.arrayBuffer()) : null;
  } catch (e) {
    console.error('файл из Telegram:', e);
    return null;
  }
}

/** Вложение сообщения боту: скачать, положить в бакет, расшифровать речь. Не бросает: что не вышло, остаётся null. */
export async function saveBotMedia(file: BotFile, chatId: number): Promise<MessageMedia> {
  const base = { type: file.type, mime_type: file.mime_type, duration: file.duration, file_name: file.file_name };
  const data = await botDownload(file);
  let url: string | null = null;
  const b = bucket();
  if (data && b) {
    url = await b.put(inboxMediaKey('bot', chatId, randomUUID(), mediaExt(file.mime_type, file.type, file.file_name)), data, file.mime_type ?? 'application/octet-stream')
      .catch((e) => (console.error('вложение в бакет:', e), null));
  }
  return { ...base, url, transcript: await speech({ ...base, url }, data) };
}

export const fromOurBucket = (url: string) => {
  const base = process.env.MEDIA_PUBLIC_URL?.replace(/\/$/, '');
  return !!base && url.startsWith(`${base}/`);
};

/** Вложения с нашего аккаунта: сборщик уже положил файлы в бакет, расшифровываем по открытому адресу. Не бросает. */
export async function transcribeMedia(media: MessageMediaInput[]): Promise<MessageMedia[]> {
  return Promise.all(media.map(async (m) => {
    let data: Buffer | null = null;
    // Качаем только из своего бакета: адрес приходит от сборщика, и чужой адрес сделал бы API прокси во внутреннюю сеть.
    if (m.url && hasSpeech(m.type) && fromOurBucket(m.url)) {
      data = await fetch(m.url, { signal: AbortSignal.timeout(60_000) })
        .then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null))
        .catch((e) => (console.error('вложение из бакета:', e), null));
    }
    return { ...m, transcript: await speech(m, data) };
  }));
}

const run = promisify(execFile);

/**
 * Прогоняет файл через ffmpeg (он стоит в образе, Dockerfile). ffmpeg читает файл, а не поток: mp4 и mov из браузера
 * держат оглавление в конце, из трубы их не прочесть. null — ffmpeg нет или он не справился.
 */
async function ffmpeg(data: Buffer, inExt: string, outExt: string, args: string[]): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), 'ysw-media-'));
  try {
    const input = join(dir, `in.${inExt}`);
    const output = join(dir, `out.${outExt}`);
    await writeFile(input, data);
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, ...args, output], { timeout: 120_000 });
    return await readFile(output);
  } catch (e) {
    console.error('ffmpeg:', e);
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Тип содержимого → расширение для ffmpeg: по нему он угадывает формат входа. */
const inExt = (mime: string) => (/webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : /quicktime/.test(mime) ? 'mov' : /mp4|m4a|aac/.test(mime) ? 'mp4' : /mpeg/.test(mime) ? 'mp3' : 'bin');

/**
 * Файл, который команда отправит человеку: голосовое, записанное в браузере, или видео. Кладём в бакет и отдаём
 * описание вложения — его админка передаёт в `admin_messages_send`. Голосовым в Telegram становится только ogg/opus,
 * а браузеры пишут webm (Chrome) или mp4 (Safari) — перекодируем. Видео не из mp4 (mov с айфона) перекладываем в mp4
 * без перекодирования: видео Telegram показывает только из mp4. Сообщение не создаётся: файл без отправки так и
 * останется в бакете (ponytail: хвосты дёшевы, чистить по ключам `inbox/`, которых нет в messages, если станут заметны).
 */
export const uploadOutgoingMedia = (conversation: Conversation, input: MediaUploadInput, data: Buffer, mime: string): Promise<OutgoingMedia> =>
  uploadMedia((ext) => inboxMediaKey(conversation.channel, conversation.peer_id, randomUUID(), ext), input, data, mime);

/** То же для файла, который ещё не принадлежит диалогу (видео рассылки): `key` — ключ в бакете по расширению файла. */
export async function uploadMedia(key: (ext: string) => string, input: MediaUploadInput, data: Buffer, mime: string): Promise<OutgoingMedia> {
  const b = bucket();
  if (!b) throw new AppError('media_unavailable', 503);
  if (!data.length) throw new AppError('empty_file', 400);
  if (data.length > MEDIA_MAX_BYTES) throw new AppError('too_large', 413);
  let file = data;
  let type = mime.split(';')[0]!.trim().toLowerCase();
  if (input.type === 'photo') {
    if (!type.startsWith('image/')) throw new AppError('bad_media_type', 400);
    const jpeg = await photoJpeg(data);
    if (!jpeg) throw new AppError('convert_failed', 422);
    file = jpeg.data;
    type = 'image/jpeg';
    input = { ...input, width: jpeg.width, height: jpeg.height };
  } else if (input.type === 'voice') {
    if (!type.startsWith('audio/') && type !== 'video/webm') throw new AppError('bad_media_type', 400);
    if (type !== 'audio/ogg') {
      file = (await ffmpeg(data, inExt(type), 'ogg', ['-vn', '-ac', '1', '-c:a', 'libopus', '-b:a', '48k'])) ?? (() => { throw new AppError('convert_failed', 422); })();
      type = 'audio/ogg';
    }
  } else {
    if (!type.startsWith('video/')) throw new AppError('bad_media_type', 400);
    if (type !== 'video/mp4') {
      const mp4 = await ffmpeg(data, inExt(type), 'mp4', ['-c', 'copy', '-movflags', '+faststart']);
      if (!mp4) throw new AppError('convert_failed', 422);
      file = mp4;
      type = 'video/mp4';
    }
  }
  const ext = mediaExt(type, input.type);
  const url = await b.put(key(ext), file, type);
  return {
    type: input.type, url, mime_type: type, duration: input.duration ? Math.round(input.duration) : null,
    file_name: input.file_name?.replace(/\.[a-z0-9]+$/i, `.${ext}`) ?? null, width: input.width ?? null, height: input.height ?? null,
  };
}

/** Тип содержимого нашего файла, если загрузка его не записала: голосовое — ogg, фото — jpeg, видео — mp4. */
export const mediaMime = (type: OutgoingMedia['type']) => ({ voice: 'audio/ogg', photo: 'image/jpeg', video: 'video/mp4' })[type];

/**
 * Наш файл из бакета — для загрузки боту. По ссылке Telegram забирает боту файлы только до 20 МБ, а загрузкой — до 50:
 * поэтому качаем сами и отдаём файлом. Адрес уже проверен (fromOurBucket).
 */
export async function bucketFile(url: string, type: string): Promise<Blob> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new AppError('media_unavailable', 503);
  return new Blob([await res.arrayBuffer()], { type });
}
