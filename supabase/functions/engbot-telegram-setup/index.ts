const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// Меню команд слева от поля ввода в Telegram («≡»).
// setMyCommands принимает команды без ведущего "/" и описания до 256 символов.
const BOT_COMMANDS = [
  { command: "start", description: "Начать и посмотреть приветствие" },
  { command: "next", description: "Следующее слово" },
  { command: "packs", description: "Паки: список, переключение, переименование" },
  { command: "newpack", description: "Создать отдельный пак (можно с именем)" },
  { command: "rename", description: "Переименовать текущий пак" },
  { command: "pack", description: "Переключиться на пак по имени" },
  { command: "stats", description: "Статистика текущего пака" },
  { command: "reminders", description: "Напоминания в 10:00 и 19:00 МСК" },
  { command: "reset", description: "Сбросить прогресс текущего пака" },
  { command: "help", description: "Помощь" },
];

function authorized(req: Request) {
  const secret = Deno.env.get("CRON_SECRET");
  return Boolean(secret) && req.headers.get("x-cron-secret") === secret;
}

function webhookUrl() {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/engbot-telegram-webhook`;
}

async function setCommands(token: string) {
  // Языковое меню для русскоязычных пользователей + меню по умолчанию
  // для всех остальных.
  const variants: { key: string; languageCode?: string }[] = [
    { key: "ru", languageCode: "ru" },
    { key: "default" },
  ];

  for (const variant of variants) {
    const res = await fetch(
      `https://api.telegram.org/bot${token}/setMyCommands`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commands: BOT_COMMANDS,
          ...(variant.languageCode
            ? { language_code: variant.languageCode }
            : {}),
        }),
        signal: AbortSignal.timeout(10000),
      }
    );
    const result = await res.json();
    if (!res.ok || !result.ok) {
      return { ok: false, scope: variant.key, error: result };
    }
  }

  return { ok: true, count: BOT_COMMANDS.length };
}

/**
 * Ставит вебхук Telegram на Edge Function этого проекта и регистрирует меню
 * команд. Вызывать с заголовком x-cron-secret: <CRON_SECRET>.
 * GET ?commands=1 — только обновить меню команд.
 */
Deno.serve(async (req) => {
  if (!authorized(req)) return json({ ok: false }, 401);

  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const secret = Deno.env.get("TELEGRAM_WEBHOOK_SECRET");

  if (!token || !secret) {
    return json(
      {
        ok: false,
        error: "Нужны TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET",
      },
      400
    );
  }

  if (req.method === "GET") {
    if (new URL(req.url).searchParams.get("commands") === "1") {
      return json(await setCommands(token));
    }
    const res = await fetch(
      `https://api.telegram.org/bot${token}/getWebhookInfo`,
      { signal: AbortSignal.timeout(10000) }
    );
    return json(await res.json(), res.ok ? 200 : 502);
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: webhookUrl(),
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
    }),
    signal: AbortSignal.timeout(10000),
  });
  const webhook = await res.json();
  if (!res.ok || !webhook.ok) return json(webhook, 502);

  const commands = await setCommands(token);
  if (!commands.ok) {
    return json({ ...webhook, commands }, 502);
  }

  return json({ ...webhook, commands });
});
