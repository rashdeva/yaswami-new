// Настройка своей страницы Host (ADR-0016): короткий адрес, оформление и блоки по порядку.
// Оформление видно сразу — экран красится так же, как будет выглядеть страница; сохраняется всё одной кнопкой.
import { useEffect, useState } from 'react';
import type { HostPage, HostPageBlock, HostSelf } from '@yaswami/core';
import { HOST_PAGE_FONTS, HOST_PAGE_HEADERS, HOST_PAGE_SHAPES, HOST_PAGE_THEMES, HostPage as HostPageSchema, HostPageSlug } from '@yaswami/core';
import { useHostSelf } from '../hooks/useHostFeedback.ts';
import { useHost } from '../hooks/useHosts.ts';
import { usePageLook } from '../hooks/usePageLook.ts';
import { HostProfile } from './HostProfile.tsx';
import { addable, addBlock, addSuggested, suggested, BLOCK_HINTS, BLOCK_LABELS, FONT_LABELS, HEADER_LABELS, moveBlock, removeBlock, setBlock, SHAPE_LABELS, SLUG_ERRORS, THEME_LABELS, TINTS } from '../pageEdit.ts';

interface Props {
  city: string;
  onBack: (() => void) | null;
  /** Сохранили: показать страницу. */
  onSaved: (self: HostSelf) => void;
}

export function PageEditScreen({ city, onBack, onSaved }: Props) {
  const { self, save, saving, failed } = useHostSelf(true);
  useEffect(() => { document.title = 'Моя страница — Я с вами'; }, []);
  if (!self) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;
  return <Editor key={self.host_id} self={self} city={city} saving={saving} failed={failed} onBack={onBack} onSave={(input) => save(input, { onSuccess: onSaved })} />;
}

interface EditorProps {
  self: HostSelf;
  city: string;
  saving: boolean;
  failed: Error | null;
  onBack: (() => void) | null;
  onSave: (input: { slug: string | null; page: HostPage }) => void;
}

function Editor({ self, city, saving, failed, onBack, onSave }: EditorProps) {
  const [slug, setSlug] = useState(self.slug ?? '');
  const [page, setPage] = useState(self.page);
  const [error, setError] = useState<string | null>(null);
  // «Как видят гости» — та же страница с несохранённым документом: порядок и оформление видно до сохранения.
  const [preview, setPreview] = useState(false);
  const { host, loaded } = useHost(self.host_id);
  usePageLook(page);

  const submit = () => {
    const address = slug.trim() ? HostPageSlug.safeParse(slug) : null;
    if (address && !address.success) return setError(SLUG_ERRORS[address.error.issues[0]!.message] ?? 'Такой адрес не подойдёт');
    const doc = HostPageSchema.safeParse(page);
    if (!doc.success) return setError(`Проверьте блок «${BLOCK_LABELS[page.blocks[Number(doc.error.issues[0]!.path[1])]?.type ?? 'text']}»: в нём пустое поле или ссылка не начинается с https://`);
    setError(null);
    onSave({ slug: address?.data ?? null, page: doc.data });
  };

  return (
    <>
      <div className="hero nb">
        {onBack && <button className="back" onClick={onBack}>← Назад</button>}
        <small>Видят все, у кого есть ссылка</small>
        <h1>Моя страница</h1>
      </div>

      <div className="chips" role="group" aria-label="Что показать" style={{ marginTop: 12 }}>
        <button type="button" className="chip" aria-pressed={!preview} onClick={() => setPreview(false)}>Настройка</button>
        <button type="button" className="chip" aria-pressed={preview} disabled={!host} onClick={() => setPreview(true)}>Как видят гости</button>
      </div>

      {preview && host ? (
        <HostProfile host={{ ...host, page }} loaded={loaded} city={city} own={false} events onOpenEvent={() => {}} onOpenProduct={() => {}} />
      ) : (
      <>
      <h2>Адрес</h2>
      <div className="group">
        <label className="row">
          <span className="hint">yaswami.com/</span>
          <input aria-label="Короткий адрес" value={slug} placeholder="ваше-имя" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            onChange={(e) => setSlug(e.target.value.toLowerCase())} />
        </label>
      </div>
      <p className="note">Одна ссылка для Instagram, канала и ответов. Пусто — страница открывается по обычной ссылке.</p>

      <h2>Оформление</h2>
      <p className="caption">Тема</p>
      <Choice label="Тема" options={HOST_PAGE_THEMES} labels={THEME_LABELS} value={page.theme} onPick={(theme) => setPage({ ...page, theme })} />
      <p className="caption">Шапка</p>
      <Choice label="Шапка" options={HOST_PAGE_HEADERS} labels={HEADER_LABELS} value={page.header} onPick={(header) => setPage({ ...page, header })} />
      <p className="caption">Шрифт заголовков</p>
      <Choice label="Шрифт заголовков" options={HOST_PAGE_FONTS} labels={FONT_LABELS} value={page.font} onPick={(font) => setPage({ ...page, font })} />
      <p className="caption">Форма кнопок и карточек</p>
      <Choice label="Форма" options={HOST_PAGE_SHAPES} labels={SHAPE_LABELS} value={page.shape} onPick={(shape) => setPage({ ...page, shape })} />
      <p className="caption">Главный цвет</p>
      <div className="swatches" role="group" aria-label="Главный цвет">
        {TINTS.map((tint) => (
          <button key={tint ?? 'theme'} type="button" aria-pressed={page.tint_color === tint} aria-label={tint ? `Цвет ${tint}` : 'Цвет темы'}
            style={tint ? { background: tint } : undefined} onClick={() => setPage({ ...page, tint_color: tint })}>{tint ? '' : 'А'}</button>
        ))}
      </div>

      <h2>Что на странице</h2>
      {page.blocks.map((block, i) => (
        <div key={`${block.type}-${i}`} className="group blk">
          <div className="row">
            <span className="grow">
              {BLOCK_LABELS[block.type]}
              {BLOCK_HINTS[block.type] && <small>{BLOCK_HINTS[block.type]}</small>}
            </span>
            <button type="button" aria-label={`Поднять «${BLOCK_LABELS[block.type]}»`} disabled={i === 0} onClick={() => setPage(moveBlock(page, i, -1))}>↑</button>
            <button type="button" aria-label={`Опустить «${BLOCK_LABELS[block.type]}»`} disabled={i === page.blocks.length - 1} onClick={() => setPage(moveBlock(page, i, 1))}>↓</button>
            <button type="button" aria-label={`Убрать «${BLOCK_LABELS[block.type]}»`} onClick={() => setPage(removeBlock(page, i))}>✕</button>
          </div>
          <BlockFields block={block} onChange={(next) => setPage(setBlock(page, i, next))} />
        </div>
      ))}
      {addable(page).length > 0 && (
        <div className="chips" style={{ marginTop: 12, flexWrap: 'wrap' }}>
          {addable(page).map((type) => <button key={type} type="button" className="chip" onClick={() => setPage(addBlock(page, type))}>+ {BLOCK_LABELS[type]}</button>)}
        </div>
      )}

      {suggested(page, self.page_suggestions).length > 0 && (
        <>
          <h2>Нашли в вашем канале</h2>
          <p className="note" style={{ marginTop: 0 }}>У каждого пункта есть ссылка на публикацию. На странице появится только то, что вы добавите.</p>
          <div className="chips" style={{ marginTop: 12, flexWrap: 'wrap' }}>
            {suggested(page, self.page_suggestions).map((block) => (
              <button key={block.type} type="button" className="chip" onClick={() => setPage(addSuggested(page, block))}>
                + {BLOCK_LABELS[block.type]} · {block.type === 'facts' ? block.facts.length : block.type === 'mentions' ? block.mentions.length : ''}
              </button>
            ))}
          </div>
        </>
      )}

      </>
      )}

      {(error ?? failed?.message) && <p className="note" role="alert">{error ?? failed?.message}</p>}
      <div className="main"><div>
        <button className="cta" disabled={saving} onClick={submit}>{saving ? 'Сохраняем…' : 'Сохранить'}</button>
      </div></div>
    </>
  );
}

function Choice<T extends string>({ label, options, labels, value, onPick }: { label: string; options: readonly T[]; labels: Record<T, string>; value: T; onPick: (value: T) => void }) {
  return (
    <div className="chips" role="group" aria-label={label}>
      {options.map((o) => <button key={o} type="button" className="chip" aria-pressed={value === o} onClick={() => onPick(o)}>{labels[o]}</button>)}
    </div>
  );
}

/** Поля блока, у которого есть своё содержимое или настройка. У остальных править нечего. */
function BlockFields({ block, onChange }: { block: HostPageBlock; onChange: (block: HostPageBlock) => void }) {
  if (block.type === 'contact') {
    return (
      <label className="row">
        <input aria-label="Текст кнопки" placeholder="Написать" maxLength={30} value={block.label ?? ''} onChange={(e) => onChange({ ...block, label: e.target.value || null })} />
      </label>
    );
  }
  if (block.type === 'text') {
    return (
      <>
        <label className="row"><input aria-label="Заголовок" placeholder="Заголовок, если нужен" maxLength={60} value={block.title ?? ''} onChange={(e) => onChange({ ...block, title: e.target.value || null })} /></label>
        <label className="row tall"><textarea aria-label="Текст" placeholder="Как записаться, что взять с собой, условия" maxLength={600} value={block.text} onChange={(e) => onChange({ ...block, text: e.target.value })} /></label>
      </>
    );
  }
  if (block.type === 'links') {
    const set = (i: number, patch: Partial<(typeof block.links)[number]>) => onChange({ ...block, links: block.links.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
    return (
      <>
        {block.links.map((l, i) => (
          <div key={i} className="row">
            <input aria-label={`Название ссылки ${i + 1}`} placeholder="Название" maxLength={40} value={l.label} onChange={(e) => set(i, { label: e.target.value })} />
            <input aria-label={`Адрес ссылки ${i + 1}`} placeholder="https://" inputMode="url" autoCapitalize="none" value={l.url} onChange={(e) => set(i, { url: e.target.value.trim() })} />
            {block.links.length > 1 && <button type="button" aria-label={`Убрать ссылку ${i + 1}`} onClick={() => onChange({ ...block, links: block.links.filter((_, j) => j !== i) })}>✕</button>}
          </div>
        ))}
        {block.links.length < 12 && <button type="button" className="row add" onClick={() => onChange({ ...block, links: [...block.links, { label: '', url: 'https://' }] })}>Добавить ссылку</button>}
      </>
    );
  }
  // Факты и упоминания собраны из канала: править их текст нельзя (у каждого источник), убрать лишнее — можно.
  if (block.type === 'facts') {
    return <Found items={block.facts.map((f) => ({ key: f.label, text: `${f.value} — ${f.label}`, url: f.source_url }))}
      onRemove={(i) => onChange({ ...block, facts: block.facts.filter((_, j) => j !== i) })} />;
  }
  if (block.type === 'mentions') {
    return <Found items={block.mentions.map((m) => ({ key: m.source_url, text: m.quote ? `«${m.quote}» — ${m.source_name}` : `${m.title} — ${m.source_name}`, url: m.source_url }))}
      onRemove={(i) => onChange({ ...block, mentions: block.mentions.filter((_, j) => j !== i) })} />;
  }
  return null;
}

/** Найденное в канале: текст, ссылка на источник и «убрать». Последний пункт убирается вместе с блоком — крестиком блока. */
function Found({ items, onRemove }: { items: { key: string; text: string; url: string }[]; onRemove: (index: number) => void }) {
  return (
    <>
      {items.map((item, i) => (
        <div key={item.key} className="row found">
          <span className="grow">{item.text} <a href={item.url} target="_blank" rel="noreferrer">источник</a></span>
          {items.length > 1 && <button type="button" aria-label={`Убрать: ${item.text}`} onClick={() => onRemove(i)}>✕</button>}
        </div>
      ))}
    </>
  );
}
