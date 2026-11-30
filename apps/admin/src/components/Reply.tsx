import { ArrowUpIcon, MicIcon, PaperclipIcon, SquareIcon, XIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { CAPTION_MAX, MEDIA_MAX_BYTES, mediaLabel } from '@yaswami/core';
import type { Outgoing } from '@/api';
import type { From } from '@/components/AccountSelect';
import { AccountSelect, fromText } from '@/components/AccountSelect';
import { Confirm } from '@/components/Confirm';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupTextarea } from '@/components/ui/input-group';
import { Kbd } from '@/components/ui/kbd';
import { Hint } from '@/components/Page';
import { readVideo, useVoiceRecorder } from '@/hooks/useOutgoing';
import { recordingTime, switchNote } from '@/lib/inbox';

/** Что сказать об отправке: поле ответа чистится на `onSuccess`, кнопка снова доступна на `onSettled`. */
export interface Sent { onSuccess: () => void; onSettled: () => void }

const label = (file: Outgoing) => mediaLabel({ type: file.type, duration: file.duration ?? null, file_name: file.file_name ?? null });

/** Записанное голосовое или выбранное видео перед отправкой: послушать или посмотреть и убрать. */
function Attached({ file, onRemove }: { file: Outgoing; onRemove: () => void }) {
  const url = useMemo(() => URL.createObjectURL(file.blob), [file.blob]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="flex w-full items-center gap-2 px-3 pt-2">
      {file.type === 'voice'
        ? <audio controls src={url} className="h-9 w-64 max-w-full" />
        : <video controls src={url} className="max-h-40 max-w-full rounded-md" />}
      <Button type="button" size="icon-sm" variant="ghost" onClick={onRemove} aria-label="Убрать вложение" title="Убрать вложение"><XIcon /></Button>
    </div>
  );
}

/**
 * Поле ответа человеку: Enter спрашивает подтверждение (фокус на «Отправить» — второй Enter отправит), Shift+Enter — перенос строки.
 * Микрофон записывает голосовое, скрепка прикладывает видео: в Telegram они уйдут голосовым и видео, текст — подписью.
 * `onSend` получает текст, файл и `sent`: на `onSuccess` поле очищается, при отказе текст и файл остаются.
 * `data-reply` — по нему поле находят горячие клавиши. `from` — выбор аккаунта, с которого уйдёт сообщение.
 */
export function Reply({ onSend, from, className }: { onSend: (text: string, file: Outgoing | null, sent: Sent) => void; from?: From; className?: string }) {
  const [text, setText] = useState('');
  const [file, setFile] = useState<Outgoing | null>(null);
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const voice = useVoiceRecorder(setFile);
  const tooLong = !!file && text.trim().length > CAPTION_MAX;
  const ready = (!!text.trim() || !!file) && !tooLong && !voice.recording && !sending;
  const ask = () => ready && setAsking(true);
  const note = from && switchNote(from.conversation, from.accounts, from.account);
  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        ask();
      }}
    >
      <InputGroup className="flex-wrap">
        {file && <Attached file={file} onRemove={() => setFile(null)} />}
        <InputGroupTextarea
          data-reply rows={1} value={text} onChange={(e) => setText(e.target.value)} className="max-h-40 min-h-0"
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
              <InputGroupButton size="icon-xs" onClick={() => void voice.start()} disabled={!!file} aria-label="Записать голосовое" title="Записать голосовое"><MicIcon /></InputGroupButton>
              <InputGroupButton size="icon-xs" onClick={() => picker.current?.click()} disabled={!!file} aria-label="Приложить видео" title="Приложить видео"><PaperclipIcon /></InputGroupButton>
              <InputGroupText className="min-w-0 truncate">
                <Kbd>Enter</Kbd> отправить <Kbd className="ml-1">Shift+Enter</Kbd> перенос
              </InputGroupText>
            </>
          )}
          <input
            ref={picker} type="file" accept="video/*" hidden
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = ''; // тот же файл можно выбрать снова, после «убрать»
              // Слишком большой — говорим сразу, а не после минуты загрузки.
              if (picked && picked.size > MEDIA_MAX_BYTES) toast.error(`Видео больше ${MEDIA_MAX_BYTES / 1_000_000} МБ: Telegram столько не примет от бота. Сожмите или обрежьте его`);
              else if (picked) void readVideo(picked).then(setFile);
            }}
          />
          <InputGroupButton type="submit" variant="default" size="icon-xs" className="ml-auto rounded-full" disabled={!ready}>
            <ArrowUpIcon />
            <span className="sr-only">Отправить</span>
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {tooLong && <Hint>Подпись к файлу — до {CAPTION_MAX} знаков: Telegram обрежет длиннее.</Hint>}
      {sending && file && <Hint>Загружаю {label(file)}…</Hint>}
      {note && <Hint>{note}</Hint>}
      <Confirm
        open={asking} onOpenChange={setAsking} title={file ? `Отправить ${label(file)}?` : 'Отправить сообщение?'} action="Отправить" destructive={false}
        description={<>Уйдёт человеку в Telegram — вернуть его нельзя. Бот в этом диалоге замолчит.{fromText(from)}<span className="mt-2 block whitespace-pre-wrap text-foreground">{text.trim()}</span></>}
        onConfirm={() => {
          // Поле чистим, только когда сервер принял сообщение: при отказе (лимит, аккаунт не на связи) текст и файл остаются.
          setSending(true);
          onSend(text.trim(), file, {
            onSuccess: () => {
              setText('');
              setFile(null);
            },
            onSettled: () => setSending(false),
          });
        }}
      />
    </form>
  );
}
