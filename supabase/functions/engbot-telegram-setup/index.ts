const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function authorized(req: Request) {
  const secret = Deno.env.get("CRON_SECRET");
  return Boolean(secret) && req.headers.get("x-cron-secret") === secret;
}

function webhookUrl() {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/engbot-telegram-webhook`;
}

/**
 * Ставит вебхук Telegram на Edge Function этого проекта.
 * Вызывать с заголовком x-cron-secret: <CRON_SECRET>.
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

  return json(await res.json(), res.ok ? 200 : 502);
});
