# English Samurai Telegram Bot

Бот для заучивания английских слов по схеме проекта **todo-tg**: код лежит в GitHub, а сам бот работает в облаке — Supabase Edge Functions + pg_cron. Домашний компьютер и VPN не нужны.

**Репозиторий:** https://github.com/JarpticD/engbot_tg
**Supabase:** `pcgamlxmiaqsalaleyrx` → https://pcgamlxmiaqsalaleyrx.supabase.co
**Функции:** `https://pcgamlxmiaqsalaleyrx.supabase.co/functions/v1/engbot-telegram-webhook`

## Как это работает

| Часть | Где выполняется |
| --- | --- |
| Приём сообщений, файлов и кнопок Telegram | Supabase Edge Function `engbot-telegram-webhook` |
| Напоминания в 10:00 и 19:00 МСК | Supabase pg_cron → pg_net → `engbot-cron-reminders` |
| Постановка вебхука Telegram | `engbot-telegram-setup` |
| Слова, прогресс и статистика | Таблицы Supabase Postgres `engbot_*` |

Все имена функций и таблиц имеют префикс `engbot_`, поэтому бот может использовать тот же Supabase-проект, что и `todo-tg`, и не задевает его данные и функции.

Статический сайт боту не нужен: интерфейс — это чат Telegram и inline-кнопки.

## Возможности

- Присылает слово со скрытым русским переводом в `<tg-spoiler>`.
- Принимает файл `.txt`/`.csv` со строками `apple - яблоко`; предлагает создать **новый пак** или **добавить** слова в текущий (старые паки сохраняются). Поддерживаются cp1251, UTF-8, разделители `-`, `:`, `;`, `|`, `,`, tab, CSV-заголовок.
- **Паки слов:** `/packs` — список и переключение, `/newpack [имя]` (или кнопка «Новый пак») — отдельный пустой пак, `/rename <имя>` и `/pack <имя>` — переименование и переход по имени. Прогресс считается отдельно для каждого пака.
- Если ответить через «Ответить» на сообщение бота со словом, бот удаляет и это сообщение, и сам ответ.
- Кнопки **✅ Знаю** и **❌ Не помню**: правильный ответ увеличивает score и делает слово реже; «не помню» снижает score на 2 и делает слово чаще. После 5 правильных ответов слово выходит из пула.
- Избегает повтора предыдущего слова.
- `/stats` — прогресс и проблемные слова текущего пака, `/reset` — сброс прогресса текущего пака, `/reminders` — включение/выключение напоминаний.
- Напоминания ровно в `Wake the F* Up, Samurai! We have a English to learn` в 10:00 и 19:00 по Москве.
- В меню команд слева от поля ввода (кнопка «≡») доступны все команды с подсказками: setup-функция регистрирует их через `setMyCommands` на русском и по умолчанию.

## Локальные проверки

```bash
npm test
```

Тесты покрывают парсер файлов, кодировку cp1251, взвешенный выбор слов, логику ответов, текст сообщений, пагинацию паков и распознавание ответа на слово бота.

## Секреты

В Supabase как Edge Function secrets:

| Имя | Что это |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Токен бота от @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Случайная строка, защищает входящий вебхук |
| `CRON_SECRET` | Случайная строка, защищает cron и setup |

`SUPABASE_URL` и `SUPABASE_SERVICE_ROLE_KEY` Supabase подставляет в функции сам.

Для деплоя локально нужны также `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF` и `GITHUB_TOKEN` с правом `repo`. Они не сохраняются в `.git/config`: GitHub-токен передаётся только как временный `http.extraheader` текущего процесса.

## Деплой

Автоматический деплой запускается через приватную карточку с секретами:

```bash
node scripts/deploy.mjs
```

Скрипт по порядку:

1. Применяет `supabase/schema.sql`.
2. Записывает секреты в Supabase.
3. Деплоит три Edge Functions с `--no-verify-jwt` (их вызывают Telegram и pg_cron, а не браузер; доступ защищён заголовками).
4. Применяет `supabase/setup.local.sql`: создаёт `engbot_invoke_reminders()`, ставит cron `0 7,16 * * *` (10:00 и 19:00 МСК) и через pg_net вызывает setup-функцию, которая ставит вебхук и меню команд.
5. Проверяет, что вебхук Telegram поставлен.
6. Коммитит изменения и пушит в `main`.

Если менялся только код/схема, а секреты и вебхук трогать не нужно, запускайте `CODE_ONLY=1 node scripts/deploy.mjs`: шаги 2, 4 и 5 пропускаются и токен бота не запрашивается.

Вручную те же шаги:

```bash
npx --yes supabase@latest db query --remote=<REF> --file supabase/schema.sql --yes
npx --yes supabase@latest secrets set --remote=<REF> --env-file .env
npx --yes supabase@latest functions deploy \
  engbot-telegram-webhook engbot-cron-reminders engbot-telegram-setup \
  --remote=<REF> --use-api --no-verify-jwt --yes
# после подстановки REF и CRON_SECRET в setup.sql.example:
npx --yes supabase@latest db query --remote=<REF> --file supabase/setup.local.sql --yes
```

Проверить вебхук:

```bash
curl "https://<REF>.supabase.co/functions/v1/engbot-telegram-setup" \
  -H "x-cron-secret: <CRON_SECRET>"
```

## Структура

```
supabase/
  schema.sql              # таблицы, RPC-функции, RLS
  setup.sql.example       # шаблон pg_cron + webhook
  config.toml             # verify_jwt = false для трёх функций
  functions/
    _shared/words.js      # парсер, веса, тексты (тестируется в Node)
    _shared/packs.js      # имена паков, пагинация, текст списка
    _shared/replies.js    # распознавание ответа на слово бота
    _shared/db.ts         # Supabase service-role клиент
    _shared/telegram.ts   # вызовы Bot API
    engbot-telegram-webhook/
    engbot-cron-reminders/
    engbot-telegram-setup/
tests/words.test.mjs
tests/packs.test.mjs
scripts/deploy.mjs
```

## Важно

- Токен бота и SSH/GitHub-токены никуда не отправляйте в чат.
- Файл `supabase/setup.local.sql` содержит `CRON_SECRET` и не попадает в git.
- Если токен бота утечёт — отзовите его у @BotFather.
