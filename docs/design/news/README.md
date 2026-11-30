# Иллюстрации к Новостям сервиса

Картинка к Новости (ADR-0016) — одна сцена в фирменном стиле: глянцевые объёмные «желейные» предметы, тёплые оранжево-коралловые и малиновые цвета с голубым Telegram, светлый фон, без текста и людей. Её загружают в админке («Новости» → новость → «Картинка»); сервер ужимает до 1280px JPEG.

Готовые картинки лежат здесь же: `people-search.jpg` — поиск людей в чатах города.

## Как нарисовать новую через Codex

Нужен Codex CLI, вошедший под своим аккаунтом. В пустой папке:

1. Положите два образца стиля: иконку темы (`apps/web/public/topics/yoga.png`) и любую прошлую картинку отсюда. Без образцов стиль уплывает.
2. Запустите с промптом ниже, заменив сцену:

```bash
echo "<промпт>" | codex exec -s workspace-write --skip-git-repo-check -C <папка> -i ref1.png,ref2.png -
```

`-i` — через запятую, промпт — через stdin (`-`): с пробелом между файлами Codex съедает промпт.

```text
Generate ONE wide image (1600x900 PNG, 16:9) with your image generation tool and save it in the current directory as <name>.png.
It illustrates a new feature of a Telegram app: <что делает возможность, одной фразой>.
Style: match the rendering of the two attached reference images exactly — glossy 3D jelly / glass objects, soft inner glow,
rounded shapes, saturated candy colours, warm orange-coral-magenta with Telegram blue accents — but do NOT copy their objects.
Composition: on a soft light warm background (very pale peach to white gradient, no texture), <2–4 предмета, которые
показывают действие: что происходит и что получается>. Small sparkles around. Generous empty space, nothing touching the edges.
No text, no letters, no digits, no faces, no people, no logos, no phone frame. Do not create any other files.
```

3. Посмотрите результат. Лишний предмет из образца или текст — перегенерируйте, назвав в промпте, чего не должно быть.
4. Сохраните JPEG сюда (`sips -s format jpeg -s formatOptions 86 in.png --out <name>.jpg`) и загрузите в админке.

Сцена должна показывать действие, а не предмет: «лупа над сообщением, которое светится и получило галочку» понятнее, чем просто «лупа».
