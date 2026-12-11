// «Каталог»: события, собранные из анонсов. Новое ждёт решения; одобренное проходит обработку (обложка и ролик)
// и выходит в ленту; опубликованное можно снять или удалить. «По одному» — очередь ждущих решения с правкой полей.
// «Все» — вместе с прошедшими; вкладки статусов — только предстоящие. Поиск и вкладка — в адресе.
import type { AdminCollectedEvent, CollectedStatus } from '@yaswami/core';
import { useState } from 'react';
import { COLLECTED_STATUSES, collectedWhen } from '@yaswami/core';
import { Check } from '@/components/Check';
import { Confirm } from '@/components/Confirm';
import { Cover } from '@/components/Cover';
import { CityBadge } from '@/components/City';
import { EntityLink, SourceLink } from '@/components/EntityLink';
import { Failed, Hint, Loading, Nothing, Page } from '@/components/Page';
import { ActionsCell, ActionsHead } from '@/components/RowActions';
import { Search } from '@/components/Search';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useCatalogActions, useCollectedEvents, useCovers, useUpdateStatus } from '@/hooks/useCollectedEvents';
import { CatalogQueueScreen } from '@/screens/CatalogQueueScreen';
import type { CatalogKind } from '@/screens/CatalogServicesScreen';
import { KindToggle } from '@/screens/CatalogServicesScreen';
import { COLLECTED_LABELS, matchCollected } from '@/lib/catalog';

export type CatalogFilter = 'all' | CollectedStatus | 'covers' | 'queue' | 'past';

const HINTS: Record<CatalogFilter, string> = {
  all: 'Все собранные события: предстоящие, за ними прошедшие.',
  past: 'Прошедшие события. Они не удаляются, свежие сверху.',
  pending: 'Сборщик разобрал анонс. В ленте события нет, пока вы его не одобрите.',
  approved: 'Одобрены: иллюстратор делает обложку и ролик, после этого событие само выйдет в ленту.',
  published: 'Видны всем. Событие можно снять с публикации или удалить.',
  rejected: 'Не выводятся нигде. Остаются в базе, чтобы повторный анонс не создал событие заново.',
  covers: 'Предстоящие события, обложку которых иллюстратор ещё не посмотрел.',
  queue: 'Ждущие решения по одному: сверьте поля с текстом анонса, поправьте, если нужно, и решите. В ленте события нет, пока вы его не одобрите.',
};

const statusBadge = (e: AdminCollectedEvent) => (
  <Badge variant={e.status === 'pending' ? 'default' : e.status === 'rejected' ? 'outline' : 'secondary'}>{COLLECTED_LABELS[e.status]}</Badge>
);

/** Решение по строке — одно и то же в таблице и в карточках телефона. */
function Decide({ e, update }: { e: AdminCollectedEvent; update: ReturnType<typeof useCatalogActions>['update'] }) {
  return (
    <ButtonGroup>
      {(e.status === 'pending' || e.status === 'rejected') && <Button size="xs" onClick={() => update({ id: e.id, input: { status: 'approved' } })}>Одобрить</Button>}
      {e.status !== 'rejected' && (
        <Button size="xs" variant="outline" onClick={() => update({ id: e.id, input: { status: 'rejected' } })}>{e.status === 'pending' ? 'Отклонить' : 'Снять'}</Button>
      )}
    </ButtonGroup>
  );
}

interface Props {
  status: CatalogFilter;
  query: string;
  onFilter: (filter: { status: CatalogFilter; query: string }) => void;
  /** Переключить каталог на услуги мастеров. */
  onKind: (kind: CatalogKind) => void;
}

export function CatalogScreen({ status, query, onFilter, onKind }: Props) {
  const upcoming = useCollectedEvents();
  const past = useCollectedEvents(true);
  const items = upcoming.data && past.data && [...upcoming.data, ...past.data];
  const error = upcoming.error ?? past.error;
  const { data: covers } = useCovers();
  const { update } = useCatalogActions();
  const many = useUpdateStatus();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const waitingCover = new Set(covers?.map((c) => c.id));
  const isPast = new Set(past.data?.map((e) => e.id));
  // Статусы, очередь и обложки — работа над предстоящими; прошедшие видны в «Все» и «Прошедшие».
  const inTab = (e: AdminCollectedEvent, tab: CatalogFilter) =>
    tab === 'all' ? true : tab === 'past' ? isPast.has(e.id) : !isPast.has(e.id) && (tab === 'covers' ? waitingCover.has(e.id) : e.status === (tab === 'queue' ? 'pending' : tab));
  const list = items?.filter((e) => inTab(e, status) && matchCollected(e, query));
  const tabs: [CatalogFilter, string][] = [['queue', 'По одному'], ['all', 'Все'], ...COLLECTED_STATUSES.map((s) => [s, COLLECTED_LABELS[s]] as [CatalogFilter, string]), ['covers', 'Ждут обложки'], ['past', 'Прошедшие']];

  const count = (tab: CatalogFilter) => items?.filter((e) => inTab(e, tab)).length ?? 0;
  // Выбирать можно ждущие решения; выбор считается по видимому списку — решённое и отфильтрованное выпадает само.
  const pending = list?.filter((e) => e.status === 'pending') ?? [];
  const chosen = pending.filter((e) => selected.has(e.id)).map((e) => e.id);
  const toggle = (ids: string[], on: boolean) => setSelected((s) => { const n = new Set(s); for (const id of ids) if (on) n.add(id); else n.delete(id); return n; });
  const decideChosen = async (to: 'approved' | 'rejected') => setSelected(await many.run(chosen, to));
  const check = (e: AdminCollectedEvent) => e.status === 'pending' && <Check label={`Выбрать: ${e.title}`} checked={selected.has(e.id)} disabled={many.busy} onChange={(on) => toggle([e.id], on)} className="size-5" />;

  return (
    <Page title="Каталог" description={HINTS[status]}>
      <KindToggle kind="events" onKind={onKind} />
      {/* На телефоне восемь вкладок не помещаются в строку — там выбор списком. */}
      <Select value={status} onValueChange={(v) => onFilter({ status: v as CatalogFilter, query })}>
        <SelectTrigger className="w-full md:hidden"><SelectValue /></SelectTrigger>
        <SelectContent>
          {tabs.map(([key, label]) => <SelectItem key={key} value={key}>{label}{items && ` · ${count(key)}`}</SelectItem>)}
        </SelectContent>
      </Select>
      <Tabs value={status} onValueChange={(v) => onFilter({ status: v as CatalogFilter, query })} className="hidden md:flex">
        <TabsList className="h-auto flex-wrap">
          {tabs.map(([key, label]) => (
            <TabsTrigger key={key} value={key}>{label} {items && <Badge variant="secondary">{count(key)}</Badge>}</TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {status !== 'queue' && <Search value={query} onChange={(e) => onFilter({ status, query: e.target.value })} placeholder="Название, место или источник" />}
      {status === 'queue' && <CatalogQueueScreen />}
      {status !== 'queue' && (
        <>
          {!items && !error && <Loading />}
          {error && <Failed error={error} />}
          {list?.length === 0 && <Nothing title={status === 'pending' && !query ? 'Новых событий нет' : 'Ничего не нашлось'} />}
          {!!list?.length && (
            <ItemGroup className="gap-2 md:hidden">
              {list.map((e) => (
                <Item key={e.id} variant="outline" size="sm" className="flex-nowrap items-start">
                  <ItemMedia className="flex items-center gap-3">{check(e)}<Cover url={e.cover_url} className="w-14" /></ItemMedia>
                  <ItemContent className="min-w-0 gap-1.5">
                    <ItemTitle className="line-clamp-2"><EntityLink entity="collected_event" id={e.id}>{e.title}</EntityLink></ItemTitle>
                    <ItemDescription>{[collectedWhen(e.starts_at), e.place, e.price].filter(Boolean).join(' · ')}</ItemDescription>
                    <div className="flex flex-wrap items-center gap-2"><SourceLink channel={e.channel} href={e.source_url} />{statusBadge(e)}</div>
                    <ItemActions><Decide e={e} update={update} /></ItemActions>
                  </ItemContent>
                </Item>
              ))}
            </ItemGroup>
          )}
          {!!list?.length && (
            <Table className="hidden md:table">
              <TableHeader>
                <TableRow><TableHead className="w-8" /><TableHead className="w-12" /><TableHead>Событие</TableHead><TableHead>Когда</TableHead><TableHead>Источник</TableHead><TableHead>Город</TableHead><TableHead>Статус</TableHead><ActionsHead /></TableRow>
              </TableHeader>
              <TableBody>
                {list.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell>{check(e)}</TableCell>
                    <TableCell><Cover url={e.cover_url} className="w-9" /></TableCell>
                    <TableCell className="max-w-sm whitespace-normal">
                      <Item size="xs" className="p-0">
                        <ItemContent>
                          <ItemTitle><EntityLink entity="collected_event" id={e.id}>{e.title}</EntityLink></ItemTitle>
                          <ItemDescription>{[e.place, e.price, e.topic].filter(Boolean).join(' · ')}</ItemDescription>
                        </ItemContent>
                      </Item>
                    </TableCell>
                    <TableCell>{collectedWhen(e.starts_at)}</TableCell>
                    <TableCell><SourceLink channel={e.channel} href={e.source_url} /></TableCell>
                    <TableCell><CityBadge id={e.city_id} /></TableCell>
                    <TableCell>{statusBadge(e)}</TableCell>
                    <ActionsCell><Decide e={e} update={update} /></ActionsCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {pending.length > 0 && (
            // Внизу и прилипает: на телефоне до кнопок не надо листать назад к началу списка. `-bottom-16` — к самому краю
            // экрана, мимо нижнего отступа `pb-16` у прокрутки страницы (`Page`).
            <div className="sticky -bottom-16 flex flex-wrap items-center gap-2 border-t bg-background py-3">
              <label className="flex items-center gap-2">
                <Check label="Выбрать все ждущие решения" checked={chosen.length === pending.length} disabled={many.busy} className="size-5" onChange={(on) => toggle(pending.map((e) => e.id), on)} />
                <Hint>Все ждущие: {pending.length}</Hint>
              </label>
              <div className="ml-auto flex gap-2">
                <Confirm
                  title={`Отклонить выбранные: ${chosen.length}?`} action="Отклонить" onConfirm={() => void decideChosen('rejected')}
                  description="Отклонённые нигде не показываются. Каждое решение — отдельная запись в «Журнале», отменить можно там."
                >
                  <Button variant="outline" disabled={!chosen.length || many.busy}>Отклонить ({chosen.length})</Button>
                </Confirm>
                <Confirm
                  title={`Одобрить выбранные: ${chosen.length}?`} action="Одобрить" destructive={false} onConfirm={() => void decideChosen('approved')}
                  description="Иллюстратор сделает каждому обложку и ролик (это платно), потом события выйдут в ленту. Каждое решение — отдельная запись в «Журнале»."
                >
                  <Button disabled={!chosen.length || many.busy}>Одобрить ({chosen.length})</Button>
                </Confirm>
              </div>
            </div>
          )}
        </>
      )}
    </Page>
  );
}
