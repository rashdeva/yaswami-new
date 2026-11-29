// Первое наполнение регулярных событий (ADR-0015): npm run rewind-hosts. Разовый запуск руками.
// Сбрасывает отметки каналов организаторов — следующий проход сборщика перечитает их последние публикации, и
// расписания постарше MAX_AGE_DAYS (до RECURRENCE_LOOKBACK_DAYS, 45 дней) попадут в разбор. Уже известные события
// склеятся сами (pairEvents), новых дублей не будет. Нужен только DATABASE_URL.
import { createStore } from './store.mjs';

if (!process.env.DATABASE_URL) throw new Error('Нужен DATABASE_URL');
const store = createStore(process.env.DATABASE_URL);
const channels = await store.rewindHostSources();
console.log(`сброшены отметки ${channels.length} каналов организаторов: ${channels.map((c) => `@${c}`).join(', ') || 'нет'}`);
await store.end();
process.exit(0);
