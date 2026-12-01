// «Рассылки»: одно сообщение бота сразу группе пользователей (Blast, CONTEXT.md) — например, ролик мастерам и организаторам
// о том, что сервис делает за них. Уходит только подтверждённое число получателей; отправку не отменить.
import type { BlastRecipientGroup } from '@yaswami/core';
import { CAPTION_MAX, MEDIA_MAX_BYTES } from '@yaswami/core';
import { PaperclipIcon, SendIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Confirm } from '@/components/Confirm';
import { Failed, Hint, Loading, Nothing, Page, Section } from '@/components/Page';
import { Attached, megabytes } from '@/components/Reply';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { useBlastAttachment, useBlastRecipients, useBlasts } from '@/hooks/useBlasts';
import { readVideo } from '@/hooks/useOutgoing';

const GROUPS: Record<BlastRecipientGroup, string> = { hosts: 'Мастера и организаторы' };
const GROUP_HINT: Record<BlastRecipientGroup, string> = { hosts: 'У человека есть профиль мастера или свои события' };
const DESCRIPTION = 'Сообщение бота сразу группе пользователей: текст и видео, под ним кнопка «Открыть «Я с вами»». Получат только те, кому бот может написать: заблокировавших бота и забаненных в группе нет. Отправку не отменить. Каждое сообщение ложится в переписку человека — ответы придут в «Людей».';

/** «3 человека», «5 человек». */
const people = (n: number) => `${n} ${n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'человека' : 'человек'}`;
/** Кому: «1 человеку», «5 людям». */
const toPeople = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'человеку' : 'людям'}`;

function NewBlast() {
  const [group, setGroup] = useState<BlastRecipientGroup>('hosts');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const recipients = useBlastRecipients(group);
  const { attachment, attach, remove, retry, media } = useBlastAttachment();
  const { create } = useBlasts();
  const count = recipients.data?.recipient_count ?? 0;
  const tooLong = !!attachment && text.length > CAPTION_MAX;
  const ready = (!!text.trim() || !!attachment) && attachment?.status !== 'failed' && !tooLong && count > 0 && !sending;

  const send = async () => {
    setSending(true);
    // Видео могло ещё грузиться: ждём загрузку, потом отправляем — число получателей то, что видела команда.
    const file = await media()?.catch(() => null);
    if (attachment && !file) {
      setSending(false);
      return void toast.error('Видео не загрузилось: повторите загрузку');
    }
    create({ recipient_group: group, text: text.trim(), media: file ? [file] : undefined, recipient_count: count }, {
      onSuccess: () => {
        setText('');
        remove();
        toast.success(`Рассылка уходит: ${toPeople(count)}`);
      },
      onSettled: () => setSending(false),
    });
  };

  return (
    <Section title="Новая рассылка">
      <FieldGroup>
        <Field>
          <FieldLabel>Кому</FieldLabel>
          <div className="flex items-center gap-3">
            <Select value={group} onValueChange={(v) => setGroup(v as BlastRecipientGroup)}>
              <SelectTrigger className="w-64" aria-label="Кому"><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(GROUPS).map(([k, name]) => <SelectItem key={k} value={k}>{name}</SelectItem>)}</SelectContent>
            </Select>
            <Hint>{recipients.isPending ? 'Считаю…' : `${GROUP_HINT[group]}. Получат: ${people(count)}`}</Hint>
          </div>
        </Field>
        <Field>
          <FieldLabel htmlFor="blast-text">Текст</FieldLabel>
          <Textarea id="blast-text" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Привет! Это «Я с вами» 👋 …" />
          <Hint>{attachment ? `Подпись к видео: ${text.length} из ${CAPTION_MAX} знаков${tooLong ? ' — Telegram обрежет длиннее, сократите' : ''}` : `${text.length} знаков`}</Hint>
        </Field>
        <Field>
          <FieldLabel>Видео</FieldLabel>
          {attachment
            ? <Attached attachment={attachment} onRemove={remove} onRetry={retry} />
            : <div><Button type="button" variant="outline" size="sm" onClick={() => picker.current?.click()}><PaperclipIcon />Приложить видео</Button></div>}
          <input
            ref={picker} type="file" accept="video/*" hidden
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = '';
              if (picked && picked.size > MEDIA_MAX_BYTES) toast.error(`Видео ${megabytes(picked.size)} — больше ${megabytes(MEDIA_MAX_BYTES)}: Telegram столько не примет`);
              else if (picked) void readVideo(picked).then(attach);
            }}
          />
        </Field>
        <div>
          <Confirm
            title="Отправить рассылку?"
            description={`Бот отправит это сообщение ${toPeople(count)} — группе «${GROUPS[group]}». Отменить нельзя.`}
            action={`Отправить ${toPeople(count)}`}
            destructive={false}
            onConfirm={() => void send()}
          >
            <Button disabled={!ready}><SendIcon />{sending ? 'Отправляю…' : `Отправить ${toPeople(count)}`}</Button>
          </Confirm>
        </div>
      </FieldGroup>
    </Section>
  );
}

function Sent() {
  const { blasts } = useBlasts();
  if (blasts.error) return <Failed error={blasts.error} />;
  if (!blasts.data) return <Loading />;
  if (!blasts.data.entries.length) return <Nothing title="Рассылок ещё не было" />;
  return (
    <Table>
      <TableHeader>
        <TableRow><TableHead>Когда</TableHead><TableHead>Кому</TableHead><TableHead>Сообщение</TableHead><TableHead>Доставлено</TableHead></TableRow>
      </TableHeader>
      <TableBody>
        {blasts.data.entries.map((b) => (
          <TableRow key={b.id}>
            <TableCell>{new Date(b.created_at).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })}</TableCell>
            <TableCell>{GROUPS[b.recipient_group]}</TableCell>
            <TableCell className="max-w-64 truncate">{b.media ? '🎬 ' : ''}{b.text}</TableCell>
            <TableCell>
              <div className="flex items-center gap-2 tabular-nums">
                {b.sent_count} из {b.recipient_count}
                {b.status === 'scheduled' && <Badge variant="secondary">уходит</Badge>}
                {b.failed_count > 0 && <Badge variant="outline">не дошло {b.failed_count}</Badge>}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function BlastsScreen() {
  return (
    <Page title="Рассылки" description={DESCRIPTION}>
      <NewBlast />
      <Section title="Отправленные"><Sent /></Section>
    </Page>
  );
}
