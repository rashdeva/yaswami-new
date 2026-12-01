import { ArrowUpIcon, CheckIcon, MicIcon, PaperclipIcon, RotateCwIcon, SquareIcon, XIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { OutgoingMedia } from '@yaswami/core';
import { CAPTION_MAX, MEDIA_MAX_BYTES, mediaLabel } from '@yaswami/core';
import type { Outgoing } from '@/api';
import type { From } from '@/components/AccountSelect';
import { AccountSelect, fromText } from '@/components/AccountSelect';
import { Confirm } from '@/components/Confirm';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupTextarea } from '@/components/ui/input-group';
import { Kbd } from '@/components/ui/kbd';
import { Hint } from '@/components/Page';
import type { Attachment } from '@/hooks/useOutgoing';
import { readPicked, useAttachment, useVoiceRecorder } from '@/hooks/useOutgoing';
import { recordingTime, switchNote } from '@/lib/inbox';
import { cn } from '@/lib/utils';

/** Что сказать об отправке: поле ответа чистится на `onSuccess`, кнопка снова доступна на `onSettled`. */
export interface Sent { onSuccess: () => void; onSettled: () => void }

/**
 * Приложить файл с диска или из буфера: слишком большой — говорим сразу, а не после минуты загрузки; не фото и не
 * видео — тоже. `what` — что можно приложить, для текста ошибки. Ей же пользуется рассылка.
 */
export function attachPicked(picked: File, attach: (file: Outgoing) => void, what = 'фото или видео') {
  if (picked.size > MEDIA_MAX_BYTES) return void toast.error(`Файл ${megabytes(picked.size)} — больше ${megabytes(MEDIA_MAX_BYTES)}: Telegram столько не примет. Сожмите или обрежьте его`);
  const read = readPicked(picked);
  if (!read) return void toast.error(`Можно приложить только ${what}`);
  void read.then(attach);
}

const label = (file: Outgoing) => mediaLabel({ type: file.type, duration: file.duration ?? null, file_name: file.file_name ?? null });
export const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} МБ`;

/**
 * Приложенное голосовое или видео: плеер, загрузка в процентах полосой под ним, ошибка с «Повторить», крестик — убрать
 * (и прервать загрузку).
 */
export function Attached({ attachment, onRemove, onRetry }: { attachment: Attachment; onRemove: () => void; onRetry: () => void }) {
  const { file, status, progress, error } = attachment;
  const url = useMemo(() => URL.createObjectURL(file.blob), [file.blob]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="flex w-full items-start gap-3 px-3 pt-3">
      <div className="flex min-w-0 flex-col gap-1.5">
        {file.type === 'voice'
          ? <audio controls src={url} className="h-9 w-64 max-w-full" />
          : file.type === 'photo'
            ? <img src={url} alt="Фото к сообщению" className="max-h-40 max-w-full rounded-md object-contain" />
            : <video controls src={url} className="max-h-40 max-w-full rounded-md bg-black" />}
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {status === 'failed' ? (
            <>
              <span className="text-destructive">{error}</span>
              <Button type="button" size="xs" variant="outline" onClick={onRetry}><RotateCwIcon />Повторить</Button>
            </>
          ) : (
            <>
              <div className="h-1 w-40 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} aria-label="Загрузка файла">
                <div className={cn('h-full rounded-full transition-[width] duration-200', status === 'done' ? 'bg-emerald-500' : 'bg-primary')} style={{ width: `${Math.max(progress, 0.02) * 100}%` }} />
              </div>
              {status === 'done'
                ? <span className="inline-flex items-center gap-1"><CheckIcon className="size-3.5 text-emerald-500" />Загружено · {megabytes(file.blob.size)}</span>
                // Всё передано, а ответа нет: сервер перекодирует файл и кладёт его в бакет.
                : progress >= 1 ? <span>Обрабатываю…</span>
                : <span className="tabular-nums">{Math.round(progress * 100)}% из {megabytes(file.blob.size)}</span>}
            </>
          )}
        </div>
      </div>
      <Button type="button" size="icon-sm" variant="ghost" className="ml-auto" onClick={onRemove} aria-label="Убрать вложение" title="Убрать вложение"><XIcon /></Button>
    </div>
  );
}

/**
 * Поле ответа человеку: Enter спрашивает подтверждение (фокус на «Отправить» — второй Enter отправит), Shift+Enter — перенос строки.
 * Микрофон записывает голосовое, скрепка прикладывает фото или видео, картинку можно вставить из буфера (Cmd+V): файл
 * сразу начинает загружаться, «Отправить» можно нажать не дожидаясь — сообщение уйдёт, как только файл догрузится.
 * В Telegram файл придёт голосовым, видео или фото, текст — подписью.
 * `onSend` получает текст, обещание загрузки файла и `sent`: на `onSuccess` поле очищается, при отказе текст и файл остаются.
 * `data-reply` — по нему поле находят горячие клавиши. `from` — выбор аккаунта, с которого уйдёт сообщение.
 */
export function Reply({ conversation, onSend, from, className }: {
  conversation: string; onSend: (text: string, media: Promise<OutgoingMedia> | null, sent: Sent) => void; from?: From; className?: string;
}) {
  const [text, setText] = useState('');
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const { attachment, attach, remove, retry, media } = useAttachment(conversation);
  const voice = useVoiceRecorder(attach);
  const file = attachment?.file;
  const tooLong = !!file && text.trim().length > CAPTION_MAX;
  const ready = (!!text.trim() || !!file) && attachment?.status !== 'failed' && !tooLong && !voice.recording && !sending;
  const ask = () => ready && setAsking(true);
  const note = from && switchNote(from.conversation, from.accounts, from.account);
  const waiting = sending && attachment?.status === 'uploading';
  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        ask();
      }}
    >
      <InputGroup className="flex-wrap">
        {attachment && <Attached attachment={attachment} onRemove={remove} onRetry={retry} />}
        <InputGroupTextarea
          data-reply rows={1} value={text} onChange={(e) => setText(e.target.value)} className="max-h-40 min-h-0"
          onPaste={(e) => {
            // Картинка в буфере (скриншот) — прикладываем её; текст вставляется как обычно.
            const image = [...e.clipboardData.files].find((f) => f.type.startsWith('image/'));
            if (!image || file || sending || voice.recording) return;
            e.preventDefault();
            attachPicked(image, attach);
          }}
          placeholder={file ? 'Подпись — можно без неё' : 'Ответить самому — бот в этом диалоге замолчит'}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            ask();
          }}
        />
        <InputGroupAddon align="block-end">
          {from && <AccountSelect {...from} />}
          {voice.recording ? (
            <>
              <InputGroupText className="text-destructive"><span className="size-2 animate-pulse rounded-full bg-destructive" />{recordingTime(voice.seconds)}</InputGroupText>
              <InputGroupButton size="icon-xs" onClick={voice.cancel} aria-label="Выбросить запись" title="Выбросить запись"><XIcon /></InputGroupButton>
              <InputGroupButton size="icon-xs" onClick={voice.stop} aria-label="Закончить запись" title="Закончить запись"><SquareIcon className="fill-current" /></InputGroupButton>
            </>
          ) : (
            <>
              <InputGroupButton size="icon-xs" onClick={() => void voice.start()} disabled={!!file || sending} aria-label="Записать голосовое" title="Записать голосовое"><MicIcon /></InputGroupButton>
              <InputGroupButton size="icon-xs" onClick={() => picker.current?.click()} disabled={!!file || sending} aria-label="Приложить фото или видео" title="Приложить фото или видео"><PaperclipIcon /></InputGroupButton>
              <InputGroupText className="min-w-0 truncate">
                {waiting ? 'Отправится, как только файл загрузится' : <><Kbd>Enter</Kbd> отправить <Kbd className="ml-1">Shift+Enter</Kbd> перенос</>}
              </InputGroupText>
            </>
          )}
          <input
            ref={picker} type="file" accept="image/*,video/*" hidden
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = ''; // тот же файл можно выбрать снова, после «убрать»
              if (picked) attachPicked(picked, attach);
            }}
          />
          <InputGroupButton type="submit" variant="default" size="icon-xs" className="ml-auto rounded-full" disabled={!ready}>
            <ArrowUpIcon />
            <span className="sr-only">Отправить</span>
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {tooLong && <Hint>Подпись к файлу — до {CAPTION_MAX} знаков: Telegram обрежет длиннее.</Hint>}
      {note && <Hint>{note}</Hint>}
      <Confirm
        open={asking} onOpenChange={setAsking} title={file ? `Отправить ${label(file)}?` : 'Отправить сообщение?'} action="Отправить" destructive={false}
        description={<>Уйдёт человеку в Telegram — вернуть его нельзя. Бот в этом диалоге замолчит.{fromText(from)}<span className="mt-2 block whitespace-pre-wrap text-foreground">{text.trim()}</span></>}
        onConfirm={() => {
          // Поле чистим, только когда сервер принял сообщение: при отказе (лимит, аккаунт не на связи) текст и файл остаются.
          setSending(true);
          onSend(text.trim(), media(), {
            onSuccess: () => {
              setText('');
              remove();
            },
            onSettled: () => setSending(false),
          });
        }}
      />
    </form>
  );
}
