// «Рассылки»: одно сообщение бота сразу группе пользователей (Blast, CONTEXT.md) — например, ролик мастерам и организаторам
// о том, что сервис делает за них. Уходит только подтверждённое число получателей; отправку не отменить.
import type { BlastRecipientGroup } from '@yaswami/core';
import { CAPTION_MAX, MEDIA_MAX_BYTES } from '@yaswami/core';
import { PaperclipIcon, SendIcon, UserRoundCheckIcon } from 'lucide-react';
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

const GROUPS: Record<BlastRecipientGroup, string> = { hosts: 'Мастера и организаторы', all: 'Все пользователи', me: 'Себе (проверка)' };
/** Группы, которые выбирают в «Кому»; «себе» — отдельной кнопкой. */
const PICKABLE = ['hosts', 'all'] as const satisfies BlastRecipientGroup[];
const GROUP_HINT: Record<BlastRecipientGroup, string> = { hosts: 'У человека есть профиль мастера или свои события', all: 'Все, кому бот может написать', me: 'Только вы' };
const DESCRIPTION = 'Сообщение бота сразу группе пользователей: текст и видео, под ним кнопка «Открыть «Я с вами»». Получат только те, кому бот может написать: заблокировавших бота и забаненных в группе нет. Отправку не отменить. Каждое сообщение ложится в переписку человека — ответы придут в «Людей».';

/** «3 человека», «5 человек». */
const people = (n: number) => `${n} ${n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'человека' : 'человек'}`;
/** Кому: «1 человеку», «5 людям». */
const toPeople = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'человеку' : 'людям'}`;

function NewBlast() {
  const [group, setGroup] = useState<(typeof PICKABLE)[number]>('hosts');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const recipients = useBlastRecipients(group);
  // «Себе»: 1 — вам бот может написать; 0 — вы вошли не через Telegram или заблокировали бота.
  const mine = useBlastRecipients('me').data?.recipient_count ?? 0;
  const { attachment, attach, remove, retry, media } = useBlastAttachment();
  const { create } = useBlasts();
  const count = recipients.data?.recipient_count ?? 0;
  const tooLong = !!attachment && text.length > CAPTION_MAX;
  const filled = (!!text.trim() || !!attachment) && attachment?.status !== 'failed' && !tooLong && !sending;
  const ready = filled && count > 0;

  /** Отправить группе (`to`) или себе: себе — без подтверждения, текст и видео остаются, чтобы потом отправить группе. */
  const send = async (to: BlastRecipientGroup, recipient_count: number) => {
    setSending(true);
    // Видео могло ещё грузиться: ждём загрузку, потом отправляем — число получателей то, что видела команда.
    const file = await media()?.catch(() => null);
    if (attachment && !file) {
      setSending(false);
      return void toast.error('Видео не загрузилось: повторите загрузку');
    }
    create({ recipient_group: to, text: text.trim(), media: file ? [file] : undefined, recipient_count }, {
      onSuccess: () => {
        if (to === 'me') return void toast.success('Ушло вам в Telegram: посмотрите, как выглядит');
        setText('');
        remove();
        toast.success(`Рассылка уходит: ${toPeople(recipient_count)}`);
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
            <Select value={group} onValueChange={(v) => setGroup(v as (typeof PICKABLE)[number])}>
              <SelectTrigger className="w-64" aria-label="Кому"><SelectValue /></SelectTrigger>
              <SelectContent>{PICKABLE.map((k) => <SelectItem key={k} value={k}>{GROUPS[k]}</SelectItem>)}</SelectContent>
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
        <div className="flex items-center gap-2">
          <Confirm
            title="Отправить рассылку?"
            description={`Бот отправит это сообщение ${toPeople(count)} — группе «${GROUPS[group]}». Отменить нельзя.`}
            action={`Отправить ${toPeople(count)}`}
            destructive={false}
            onConfirm={() => void send(group, count)}
          >
            <Button disabled={!ready}><SendIcon />{sending ? 'Отправляю…' : `Отправить ${toPeople(count)}`}</Button>
          </Confirm>
          <Button variant="outline" disabled={!filled || mine !== 1} onClick={() => void send('me', 1)} title={mine === 1 ? 'Только вам в Telegram — проверить перед рассылкой' : 'Боту некуда вам написать: войдите через Telegram и не блокируйте бота'}>
            <UserRoundCheckIcon />Отправить себе
          </Button>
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
