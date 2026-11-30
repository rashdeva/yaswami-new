import { api } from '../api.ts';

/**
 * Кнопка Новости сервиса открыла приложение: отметить нажатие и вернуть путь экрана Новости. Не хук — его зовёт
 * корневой маршрут до отрисовки (router.tsx), а запросы к API по правилам живут здесь, в hooks/. Не вышло — витрина.
 */
export const openNews = (id: string): Promise<string> => api.openNews(id).then((r) => r.path, () => '/');
