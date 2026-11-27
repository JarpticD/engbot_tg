import { adminClient } from "../_shared/db.ts";
import {
  answerCallbackQuery,
  downloadTelegramFile,
  editTelegramMessage,
  getTelegramFile,
  inlineKeyboard,
  sendTelegramMessage,
} from "../_shared/telegram.ts";
import {
  answerMessage,
  escapeHtml,
  parseDocument,
  pickWord,
  REMINDER_TEXT,
  wordMessage,
} from "../_shared/words.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const NO_KEYBOARD = inlineKeyboard([]);

const mainKeyboard = () =>
  inlineKeyboard([
    [{ text: "Следующее слово", callback_data: "next" }],
    [
      { text: "Статистика", callback_data: "stats" },
      { text: "Напоминания", callback_data: "reminders" },
    ],
    [{ text: "Помощь", callback_data: "help" }],
  ]);

const wordKeyboard = (id: number | string) =>
  inlineKeyboard([
    [
      { text: "✅ Знаю", callback_data: `know:${id}` },
      { text: "❌ Не помню", callback_data: `forgot:${id}` },
    ],
    [{ text: "Следующее слово", callback_data: "next" }],
  ]);

const importKeyboard = () =>
  inlineKeyboard([
    [
      { text: "Заменить", callback_data: "import:replace" },
      { text: "Добавить", callback_data: "import:add" },
    ],
    [{ text: "Отмена", callback_data: "import:cancel" }],
  ]);

const remindersKeyboard = (enabled: boolean) =>
  inlineKeyboard([
    [
      {
        text: enabled ? "Выключить напоминания" : "Включить напоминания",
        callback_data: enabled ? "rem:off" : "rem:on",
      },
    ],
  ]);

const WELCOME = [
  "Привет! Буду помогать тебе учить английские слова.",
  "",
  "1. Пришли файл со словами (.txt или .csv), где на каждой строке <code>слово - перевод</code>. Можно просто прикрепить файл как документ.",
  "2. Нажми «Следующее слово» — пришлю слово со скрытым переводом.",
  "3. Нажми «Знаю» или «Не помню»: правильные ответы реже возвращают слово, ошибки — чаще. После 5 правильных ответов слово выходит из пула.",
  "",
  "Напоминания приходят в 10:00 и 19:00 по Москве:",
  `<i>${escapeHtml(REMINDER_TEXT)}</i>`,
].join("\n");

const HELP = [
  "<b>Как пользоваться</b>",
  "",
  "• Пришли .txt или .csv-файл со строками вида <code>apple - яблоко</code>. Разделитель: дефис, tabs, двоеточие, точка с запятой или запятая. В CSV можно с заголовком <code>word,translation</code>.",
  "• /next — следующее слово (перевод скрыт в спойлере).",
  "• /stats — прогресс и самые проблемные слова.",
  "• /reminders — включить/выключить напоминания в 10:00 и 19:00 МСК.",
  "• /reset — начать прогресс заново (сами слова не удаляются).",
  "",
  "Команды доступны и через кнопки под полем ввода.",
].join("\n");

type Admin = ReturnType<typeof adminClient>;

async function ensureUser(admin: Admin, userId: number) {
  await admin.rpc("engbot_ensure_user", { p_telegram_id: userId });
}

async function sendNextWord(admin: Admin, chatId: number, userId: number) {
  await ensureUser(admin, userId);

  const { data: user } = await admin
    .from("engbot_users")
    .select("last_word_id")
    .eq("telegram_id", userId)
    .maybeSingle();

  const { data: words, error } = await admin
    .from("engbot_words")
    .select("id, english, russian, score")
    .eq("user_id", userId)
    .eq("active", true);

  if (error) {
    await sendTelegramMessage(chatId, `Ошибка базы: ${escapeHtml(error.message)}`);
    return;
  }

  const word = pickWord(words ?? [], user?.last_word_id ?? null);
  if (!word) {
    await sendTelegramMessage(
      chatId,
      "Пул слов пуст. Пришли файл со словами (.txt или .csv), чтобы начать.",
      { reply_markup: mainKeyboard() }
    );
    return;
  }

  await admin
    .from("engbot_users")
    .update({ last_word_id: word.id })
    .eq("telegram_id", userId);

  await sendTelegramMessage(chatId, wordMessage(word.english, word.russian), {
    reply_markup: wordKeyboard(word.id),
  });
}

async function sendStats(admin: Admin, chatId: number, userId: number) {
  await ensureUser(admin, userId);
  const { data: words, error } = await admin
    .from("engbot_words")
    .select("english, russian, score, seen_count, active")
    .eq("user_id", userId);

  if (error) {
    await sendTelegramMessage(chatId, `Ошибка базы: ${escapeHtml(error.message)}`);
    return;
  }

  const rows = words ?? [];
  if (!rows.length) {
    await sendTelegramMessage(chatId, "Пока нет слов. Пришли файл, чтобы начать обучение.");
    return;
  }

  const active = rows.filter((row: any) => row.active);
  const learned = rows.length - active.length;
  const answers = rows.reduce(
    (sum: number, row: any) => sum + (Number(row.seen_count) || 0),
    0
  );

  const lines = [
    "<b>Статистика</b>",
    `Всего слов: ${rows.length}`,
    `Активных: ${active.length}`,
    `Выучено: ${learned}`,
    `Ответов дано: ${answers}`,
  ];

  const difficult = [...active]
    .sort(
      (a: any, b: any) =>
        Number(b.seen_count) - Number(a.seen_count) ||
        Number(a.score) - Number(b.score)
    )
    .slice(0, 5);
  if (difficult.length) {
    lines.push("\nЧаще всего повторяются:");
    for (const item of difficult as any[]) {
      lines.push(
        `• ${escapeHtml(item.english)} — ${escapeHtml(item.russian)} (${item.seen_count})`
      );
    }
  }
  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function sendReminderStatus(admin: Admin, chatId: number, userId: number) {
  await ensureUser(admin, userId);
  const { data: user } = await admin
    .from("engbot_users")
    .select("reminders_enabled")
    .eq("telegram_id", userId)
    .maybeSingle();
  const enabled = user?.reminders_enabled ?? true;
  await sendTelegramMessage(
    chatId,
    `Напоминания в 10:00 и 19:00 МСК сейчас <b>${enabled ? "включены" : "выключены"}</b>.`,
    { reply_markup: remindersKeyboard(enabled) }
  );
}

async function handleDocument(document: any, admin: Admin, chatId: number, userId: number) {
  await ensureUser(admin, userId);
  const fileName: string = document.file_name ?? "words.txt";

  const file = await getTelegramFile(document.file_id);
  if (!file.ok || !file.filePath) {
    await sendTelegramMessage(chatId, `Не удалось получить файл: ${escapeHtml(file.error)}`);
    return;
  }

  let parsed;
  try {
    const bytes = await downloadTelegramFile(file.filePath);
    parsed = parseDocument(fileName, bytes);
  } catch (error) {
    await sendTelegramMessage(chatId, escapeHtml((error as Error).message));
    return;
  }

  const { error } = await admin.from("engbot_imports").upsert(
    {
      telegram_id: userId,
      words: parsed.words,
      skipped: parsed.skipped,
      duplicates: parsed.duplicates,
      created_at: new Date().toISOString(),
    },
    { onConflict: "telegram_id" }
  );

  if (error) {
    await sendTelegramMessage(chatId, `Не удалось сохранить файл: ${escapeHtml(error.message)}`);
    return;
  }

  const report = [
    `Нашёл ${parsed.words.length} слов.`,
    `Пропущено строк: ${parsed.skipped}.`,
    `Дублей: ${parsed.duplicates}.`,
    "",
    "Заменить текущий пул или добавить к нему?",
  ].join("\n");
  await sendTelegramMessage(chatId, report, { reply_markup: importKeyboard() });
}

async function handleMessage(message: any, admin: Admin) {
  const chatId = message?.chat?.id;
  const userId = message?.from?.id ?? chatId;
  if (!chatId || !userId) return;

  if (message.document) {
    await handleDocument(message.document, admin, chatId, userId);
    return;
  }

  const raw: string = message.text?.trim() ?? "";
  if (!raw) return;

  await ensureUser(admin, userId);

  if (raw.startsWith("/")) {
    const command = raw.split(/\s+/)[0].toLowerCase();
    switch (command) {
      case "/start":
        await sendTelegramMessage(chatId, WELCOME, { reply_markup: mainKeyboard() });
        return;
      case "/help":
        await sendTelegramMessage(chatId, HELP);
        return;
      case "/next":
      case "/word":
      case "/слово":
        await sendNextWord(admin, chatId, userId);
        return;
      case "/stats":
        await sendStats(admin, chatId, userId);
        return;
      case "/reminders":
        await sendReminderStatus(admin, chatId, userId);
        return;
      case "/reset":
        await sendTelegramMessage(chatId, "Сбросить прогресс? Все слова вернутся в пул.", {
          reply_markup: inlineKeyboard([
            [
              { text: "Да", callback_data: "reset:yes" },
              { text: "Нет", callback_data: "reset:no" },
            ],
          ]),
        });
        return;
      default:
        return;
    }
  }

  switch (raw) {
    case "Следующее слово":
      await sendNextWord(admin, chatId, userId);
      break;
    case "Статистика":
      await sendStats(admin, chatId, userId);
      break;
    case "Напоминания":
      await sendReminderStatus(admin, chatId, userId);
      break;
    case "Помощь":
      await sendTelegramMessage(chatId, HELP);
      break;
    default:
      break;
  }
}

async function handleCallback(callback: any, admin: Admin) {
  const callbackId = callback.id as string;
  const data: string = callback.data ?? "";
  const chatId = callback.message?.chat?.id ?? callback.from?.id;
  const userId = callback.from?.id;
  const messageId = callback.message?.message_id;
  if (!chatId || !userId) {
    await answerCallbackQuery(callbackId);
    return;
  }

  if (data === "next") {
    await answerCallbackQuery(callbackId);
    await sendNextWord(admin, chatId, userId);
    return;
  }

  if (data === "stats") {
    await answerCallbackQuery(callbackId);
    await sendStats(admin, chatId, userId);
    return;
  }

  if (data === "reminders") {
    await answerCallbackQuery(callbackId);
    await sendReminderStatus(admin, chatId, userId);
    return;
  }

  if (data === "help") {
    await answerCallbackQuery(callbackId);
    await sendTelegramMessage(chatId, HELP);
    return;
  }

  const answer = /^(know|forgot):(\d+)$/.exec(data);
  if (answer) {
    const known = answer[1] === "know";
    const wordId = Number(answer[2]);
    const { data: result, error } = await admin.rpc("engbot_record_answer", {
      p_telegram_id: userId,
      p_word_id: wordId,
      p_known: known,
    });
    if (error || !result) {
      await answerCallbackQuery(callbackId, "Это слово уже не в пуле");
      return;
    }
    await answerCallbackQuery(callbackId, known ? "Записал ✅" : "Повторим 🔁");
    if (messageId) {
      await editTelegramMessage(
        chatId,
        messageId,
        answerMessage(result.english, result.russian, known, !result.active),
        { reply_markup: NO_KEYBOARD }
      );
    }
    await sendNextWord(admin, chatId, userId);
    return;
  }

  if (data.startsWith("import:")) {
    const { data: pending } = await admin
      .from("engbot_imports")
      .select("words, skipped, duplicates")
      .eq("telegram_id", userId)
      .maybeSingle();

    if (!pending) {
      await answerCallbackQuery(callbackId, "Файл больше не в очереди");
      return;
    }

    if (data === "import:cancel") {
      await admin.from("engbot_imports").delete().eq("telegram_id", userId);
      await answerCallbackQuery(callbackId, "Отмена");
      if (messageId) {
        await editTelegramMessage(chatId, messageId, "Импорт отменён.", {
          reply_markup: NO_KEYBOARD,
        });
      }
      return;
    }

    const replacing = data === "import:replace";
    const { data: count, error } = await admin.rpc(
      replacing ? "engbot_replace_pool" : "engbot_add_words",
      { p_telegram_id: userId, p_words: pending.words }
    );
    if (error) {
      await answerCallbackQuery(callbackId, "Ошибка сохранения");
      return;
    }
    await admin.from("engbot_imports").delete().eq("telegram_id", userId);
    await answerCallbackQuery(callbackId, "Готово");
    if (messageId) {
      await editTelegramMessage(
        chatId,
        messageId,
        `${replacing ? "Пул заменён" : "Добавлено"}: ${count ?? 0} слов.`,
        { reply_markup: NO_KEYBOARD }
      );
    }
    await sendNextWord(admin, chatId, userId);
    return;
  }

  if (data === "reset:no" || data === "reset:yes") {
    if (data === "reset:no") {
      await answerCallbackQuery(callbackId, "Отмена");
      if (messageId) {
        await editTelegramMessage(chatId, messageId, "Прогресс не изменён.", {
          reply_markup: NO_KEYBOARD,
        });
      }
      return;
    }
    await admin.rpc("engbot_reset_progress", { p_telegram_id: userId });
    await answerCallbackQuery(callbackId, "Прогресс сброшен");
    if (messageId) {
      await editTelegramMessage(
        chatId,
        messageId,
        "Прогресс сброшен. Все слова снова в пуле.",
        { reply_markup: NO_KEYBOARD }
      );
    }
    await sendNextWord(admin, chatId, userId);
    return;
  }

  if (data === "rem:on" || data === "rem:off") {
    const enabled = data === "rem:on";
    await admin.rpc("engbot_set_reminders", {
      p_telegram_id: userId,
      p_enabled: enabled,
    });
    await answerCallbackQuery(callbackId, "Настроено");
    if (messageId) {
      await editTelegramMessage(
        chatId,
        messageId,
        "Напоминания в 10:00 и 19:00 МСК сейчас " +
          (enabled ? "включены." : "выключены."),
        { reply_markup: remindersKeyboard(enabled) }
      );
    }
    return;
  }

  await answerCallbackQuery(callbackId);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: true });

  const secret = Deno.env.get("TELEGRAM_WEBHOOK_SECRET");
  if (secret && req.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return json({ ok: false }, 401);
  }

  let update: any;
  try {
    update = await req.json();
  } catch {
    return json({ ok: true });
  }

  const admin = adminClient();
  try {
    if (update.callback_query) {
      await handleCallback(update.callback_query, admin);
    } else if (update.message) {
      await handleMessage(update.message, admin);
    }
  } catch (error) {
    console.error("webhook error", error);
  }

  return json({ ok: true });
});
