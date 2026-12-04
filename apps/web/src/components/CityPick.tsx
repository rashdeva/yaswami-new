import { useState } from 'react';
import { useCity } from '../hooks/useSession.ts';

const LOCATE = 'locate';

/**
 * Город в заголовке экрана: «📍 Дананг», нажатие открывает список городов, первым в нём — «Определить по геолокации»
 * (спросит разрешение у Telegram или браузера). Кто город не выбирал, видит город по умолчанию.
 */
export function CityPick() {
  const city = useCity();
  const [locating, setLocating] = useState(false);
  if (city.chosen === undefined || !city.cities.length) return null;
  const pick = async (id: string) => {
    if (id !== LOCATE) return city.set(id);
    setLocating(true);
    // ponytail: рядом наших городов нет или доступа не дали — молча остаёмся в текущем; подсказку добавить, если будут жаловаться.
    const near = await city.locate();
    setLocating(false);
    if (near) city.set(near);
  };
  return (
    <label className="city-pick">
      📍{' '}
      <select aria-label="Город" value={city.city_id} disabled={locating} onChange={(e) => void pick(e.target.value)}>
        <option value={LOCATE}>Определить по геолокации</option>
        {city.cities.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>
  );
}
