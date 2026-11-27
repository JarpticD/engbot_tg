import { adminClient } from "../_shared/db.ts";
import {
  inlineKeyboard,
  isBlockedError,
  sendTelegramMessage,
} from "../_shared/telegram.ts";
import { REMINDER_TEXT } from "../_shared/words.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const reminderKeyboard = () =>
  inlineKeyboard([[{ text: "Следующее слово", callback_data: "next" }]]);

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: true });

  const cronSecret = Deno.env.get("CRON_SECRET");
  if (!cronSecret || req.headers.get("x-cron-secret") !== cronSecret) {
    return json({ ok: false }, 401);
  }

  const admin = adminClient();
  const { data: users, error } = await admin
    .from("engbot_users")
    .select("telegram_id")
    .eq("reminders_enabled", true);

  if (error) {
    return json({ ok: false, error: error.message }, 500);
  }

  let sent = 0;
  let failed = 0;

  for (const user of users ?? []) {
    const result = await sendTelegramMessage(
      user.telegram_id,
      REMINDER_TEXT,
      { reply_markup: reminderKeyboard() }
    );

    await admin.from("engbot_reminder_log").insert({
      telegram_id: user.telegram_id,
      telegram_ok: result.ok,
      error: result.error,
    });

    if (result.ok) {
      sent++;
    } else {
      failed++;
      if (isBlockedError(result.error)) {
        // Пользователь заблокировал бота — больше не тревожим его.
        await admin.rpc("engbot_set_reminders", {
          p_telegram_id: user.telegram_id,
          p_enabled: false,
        });
      }
    }
  }

  return json({
    ok: true,
    sent,
    failed,
    total: (users ?? []).length,
    text: REMINDER_TEXT,
  });
});
