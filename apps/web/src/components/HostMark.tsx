import { useState } from 'react';

/**
 * Знак в углу обложки: аватар организатора, а если его нет или Telegram его не отдал (скрыто — 404 или пустая картинка) — наш знак «Я с вами».
 */
export function HostMark({ photo_url }: { photo_url?: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!photo_url || failed) return <img className="mark" src="/mark.svg" alt="" />;
  // Telegram на скрытое фото или частые запросы может ответить не 404, а пустой картинкой 1×1 — это тоже «нет аватара».
  return <img className="mark host" src={photo_url} alt="" onError={() => setFailed(true)} onLoad={(e) => { if (e.currentTarget.naturalWidth < 2) setFailed(true); }} />;
}
