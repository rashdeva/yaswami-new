// «Новости»: что команда рассказала пользователям о новом в сервисе, и как это дошло.
import type { AdminNews, Wire } from '@yaswami/core';
import { NEWS_AUDIENCE_LABELS } from '@yaswami/core';
import { Failed, Loading, Nothing, Page } from '@/components/Page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useNewsCreate, useNewsList } from '@/hooks/useNews';
import { NEWS_STATUS } from '@/lib/news';

const DESCRIPTION = 'Сообщение ботом о том, что в сервисе появилось новое: с картинкой и кнопкой в нужный экран. Отправка включает получателям возможность, о которой новость.';

interface Props {
  onOpen: (id: string) => void;
}

export function NewsListScreen({ onOpen }: Props) {
  const { data, error } = useNewsList();
  const create = useNewsCreate(onOpen);
  const draft = () => create({ title: 'Новая возможность', text: 'Расскажите в двух-трёх предложениях, что теперь можно сделать.', button_label: 'Открыть', screen: 'home', audience: 'hosts_with_events', feature: null });
  return (
    <Page title="Новости" description={DESCRIPTION} actions={<Button onClick={draft}>Новая новость</Button>}>
      {error ? <Failed error={error} /> : !data ? <Loading /> : !data.length ? (
        <Nothing title="Новостей пока нет" hint="Когда выйдет новая возможность, расскажите о ней организаторам отсюда." />
      ) : (
        <Table>
          <TableHeader>
            <TableRow><TableHead>Новость</TableHead><TableHead>Кому</TableHead><TableHead>Статус</TableHead><TableHead className="text-right">Дошло</TableHead><TableHead className="text-right">Нажали</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {data.map((n) => <Row key={n.id} n={n} onOpen={onOpen} />)}
          </TableBody>
        </Table>
      )}
    </Page>
  );
}

function Row({ n, onOpen }: { n: Wire<AdminNews>; onOpen: (id: string) => void }) {
  return (
    <TableRow className="cursor-pointer" onClick={() => onOpen(n.id)}>
      <TableCell className="font-medium">{n.title}</TableCell>
      <TableCell>{NEWS_AUDIENCE_LABELS[n.audience]}</TableCell>
      <TableCell><Badge variant={n.status === 'draft' ? 'outline' : 'secondary'}>{NEWS_STATUS[n.status]}</Badge></TableCell>
      <TableCell className="text-right tabular-nums">{n.status === 'draft' ? '—' : `${n.delivered} из ${n.audience_count}`}</TableCell>
      <TableCell className="text-right tabular-nums">{n.status === 'draft' ? '—' : n.clicked}</TableCell>
    </TableRow>
  );
}
