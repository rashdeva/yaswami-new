// Сцена «Поиска людей»: лента сообщений из чата города, в которой находятся те, кто спрашивал о вашем. Без поиска —
// показывает, что будет: лента идёт, нужные сообщения подсвечиваются. Во время поиска лента бежит быстрее и по ней ходит
// луч. Только CSS (transform и opacity), при prefers-reduced-motion — неподвижная картинка. Сообщения выдуманы для вида.
const ROWS = [
  { w: 62, hit: false, c: 0 },
  { w: 78, hit: true, c: 1 },
  { w: 48, hit: false, c: 2 },
  { w: 70, hit: false, c: 3 },
  { w: 56, hit: true, c: 4 },
  { w: 82, hit: false, c: 5 },
];

export function PeopleScene({ searching }: { searching: boolean }) {
  // Ленту рисуем дважды подряд: сдвиг на половину высоты замыкает цикл без шва.
  const rows = [...ROWS, ...ROWS];
  return (
    <div className={`group people-scene${searching ? ' searching' : ''}`} aria-hidden="true">
      <div className="people-feed">
        {rows.map((r, i) => (
          <div key={i} className={`people-msg${r.hit ? ' hit' : ''}`}>
            <span className="dot" data-c={r.c} />
            <span className="line" style={{ width: `${r.w}%` }} />
            {r.hit && <span className="found">✓</span>}
          </div>
        ))}
      </div>
      {searching && <div className="people-beam" />}
    </div>
  );
}
