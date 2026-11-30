// Карточка Новости: текст, кнопка, аудитория, возможность и картинка; рядом — как это выглядит в Telegram.
// «Отправить себе» — посмотреть в настоящем Telegram; «Отправить всем» — рассылка, без отмены.
import { zodResolver } from '@hookform/resolvers/zod';
import type { AdminNews, NewsUpdateInput as UpdateInput, Wire } from '@yaswami/core';
import { NEWS_AUDIENCE_LABELS, NEWS_AUDIENCES, NewsUpdateInput } from '@yaswami/core';
import { useMemo, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { Confirm } from '@/components/Confirm';
import type { Form } from '@/components/Fields';
import { AreaField, SaveBar, saveDirty, SelectField, TextField } from '@/components/Fields';
import { History } from '@/components/History';
import { Failed, Hint, Loading, Page, Section } from '@/components/Page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldGroup } from '@/components/ui/field';
import { useNews } from '@/hooks/useNews';
import { FEATURE_LABELS } from '@/lib/catalog';
import { deliverySummary, featureOptions, NEWS_STATUS, SCREEN_OPTIONS } from '@/lib/news';

const AUDIENCES = NEWS_AUDIENCES.map((a) => [a, NEWS_AUDIENCE_LABELS[a]] as const);

export function NewsScreen({ id }: { id: string }) {
  const { item, update, test, send } = useNews(id);
  if (item.error) return <Failed error={item.error} />;
  if (!item.data) return <Loading />;
  const n = item.data;
  return (
    <Page title={n.title} description={<><Badge variant="outline">{NEWS_STATUS[n.status]}</Badge> {n.status !== 'draft' && deliverySummary(n)}</>}
      actions={(
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => test(undefined)}>Отправить себе</Button>
          {n.status === 'draft' && (
            <Confirm title={`Отправить ${n.audience_count} получателям?`} action="Отправить" destructive={false} onConfirm={() => send(undefined)}
              description={`Новость уйдёт ботом: ${NEWS_AUDIENCE_LABELS[n.audience].toLowerCase()}.${n.feature ? ` Каждому получателю включится «${FEATURE_LABELS[n.feature]}».` : ''} Отменить отправку нельзя.`}>
              <Button disabled={!n.audience_count}>Отправить всем · {n.audience_count}</Button>
            </Confirm>
          )}
        </div>
      )}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Section title="Новость" description={n.status === 'draft' ? 'Пишите просто: что теперь можно сделать и зачем это человеку.' : 'Отправленную новость не правят: она уже у людей.'}>
          <Editor n={n} disabled={n.status !== 'draft'} save={update} />
        </Section>
        <Section title="Как увидят в Telegram">
          <Preview n={n} />
        </Section>
      </div>
      <History entity="news" id={n.id} />
    </Page>
  );
}

type Values = Required<Omit<UpdateInput, 'image_url'>>;

function Editor({ n, disabled, save }: { n: Wire<AdminNews>; disabled: boolean; save: ReturnType<typeof useNews>['update'] }) {
  const defaults = useMemo<Values>(() => ({ title: n.title, text: n.text, button_label: n.button_label, screen: n.screen, audience: n.audience, feature: n.feature }), [n]);
  const form = useForm<Values>({ resolver: zodResolver(NewsUpdateInput.required().omit({ image_url: true })), values: defaults });
  const f = form as unknown as Form;
  return (
    <form onSubmit={saveDirty<UpdateInput>(f, save)}>
      <fieldset disabled={disabled} className="contents">
        <FieldGroup>
          <TextField form={f} name="title" label="Заголовок" />
          <AreaField form={f} name="text" label="Текст" rows={4} />
          <TextField form={f} name="button_label" label="Кнопка" />
          <SelectField form={f} name="screen" label="Куда ведёт кнопка" options={SCREEN_OPTIONS} />
          <SelectField form={f} name="audience" label="Кому" options={AUDIENCES} hint={`Сейчас это ${n.audience_count} чел.`} />
          <SelectField form={f} name="feature" label="Включить получателям" nullable options={featureOptions(FEATURE_LABELS)} hint="Анонс и выкатка — одно действие: нажавший кнопку попадёт в уже открытую возможность" />
          <ImageField n={n} disabled={disabled} save={save} />
          {!disabled && <SaveBar form={f} />}
        </FieldGroup>
      </fieldset>
    </form>
  );
}

/** Картинка: загрузить файл (уйдёт data URL, сервер ужмёт до 1280px) или убрать. */
function ImageField({ n, disabled, save }: { n: Wire<AdminNews>; disabled: boolean; save: ReturnType<typeof useNews>['update'] }) {
  const file = useRef<HTMLInputElement>(null);
  const pick = (picked: File | undefined) => {
    if (!picked) return;
    const reader = new FileReader();
    reader.onload = () => save({ image_url: String(reader.result) });
    reader.readAsDataURL(picked);
  };
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium">Картинка</span>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => file.current?.click()}>{n.image_url ? 'Заменить' : 'Загрузить'}</Button>
        {n.image_url && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => save({ image_url: null })}>Убрать</Button>}
        <input ref={file} type="file" accept="image/png,image/jpeg" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      <Hint>PNG или JPEG. Иллюстрации рисуем в фирменном стиле — глянцевые объёмные предметы на светлом фоне.</Hint>
    </div>
  );
}

/** Сообщение, как его покажет Telegram: картинка, заголовок, текст, кнопка. Сохранённое, не набранное. */
function Preview({ n }: { n: Wire<AdminNews> }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="overflow-hidden rounded-xl border bg-card">
        {n.image_url && <img src={n.image_url} alt="" className="block aspect-video w-full object-cover" />}
        <div className="flex flex-col gap-2 p-3 text-sm">
          <p className="font-semibold">{n.title}</p>
          <p className="whitespace-pre-line">{n.text}</p>
        </div>
      </div>
      <Button variant="secondary" className="w-full" tabIndex={-1}>{n.button_label}</Button>
    </div>
  );
}
