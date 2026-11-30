import { adminClient } from "../_shared/db.ts";
import {
  answerCallbackQuery,
  deleteTelegramMessage,
  downloadTelegramFile,
  editTelegramMessage,
  getTelegramFile,
  inlineKeyboard,
  sendTelegramMessage,
} from "../_shared/telegram.ts";
import {
  MAX_PACK_NAME,
  packListText,
  packNameFromFileName,
  paginate,
} from "../_shared/packs.js";
import { repliedWordMessageIds } from "../_shared/replies.js";
import {
  escapeHtml,
  parseDocument,
  pickWord,
  wordMessage,
} from "../_shared/words.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const NO_KEYBOARD = inlineKeyboard([]);
const PLAIN_COMMANDS = new Set([
  "Следующее слово",
  "Статистика",
  "Напоминания",
  "Помощь",
  "Паки",
]);

const mainKeyboard = () =>
  inlineKeyboard([
    [{ text: "Следующее слово", callback_data: "next" }],
    [
      { text: "Статистика", callback_data: "stats" },
      { text: "Паки", callback_data: "packs" },
    ],
    [
      { text: "Напоминания", callback_data: "reminders" },
      { text: "Помощь", callback_data: "help" },
    ],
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
      { text: "Новый пак", callback_data: "import:new" },
      { text: "В текущий", callback_data: "import:add" },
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

const packsKeyboard = (
  packs: any[],
  activeId: number | null,
  paged: ReturnType<typeof paginate>
) => {
  const rows: { text: string; callback_data: string }[][] = [];
  for (const pack of packs) {
    const prefix = pack.id === activeId ? "• " : "";
    rows.push([
      {
        text: `${prefix}${pack.name} — ${Number(pack.words) || 0}`.slice(0, 60),
        callback_data: `pack:select:${pack.id}`,
      },
    ]);
  }

  const nav: { text: string; callback_data: string }[] = [];
  if (paged.hasPrev) {
    nav.push({ text: "◀ Назад", callback_data: `packs:page:${paged.page - 1}` });
  }
  if (paged.hasNext) {
    nav.push({ text: "Вперёд ▶", callback_data: `packs:page:${paged.page + 1}` });
  }
  if (nav.length) rows.push(nav);
  rows.push([{ text: "➕ Новый пак", callback_data: "pack:new" }]);
  rows.push([
    { text: "✏️ Переименовать", callback_data: `pack:rename:${activeId ?? 0}` },
  ]);
  return inlineKeyboard(rows);
};

const WELCOME = [
  "Привет! Буду помогать тебе учить английские слова.",
  "",
  "1. Пришли файл со словами (.txt или .csv), где на каждой строке <code>слово - перевод</code>. Можно просто прикрепить файл как документ — выберешь, в новый пак или в текущий.",
  "2. Нажми «Следующее слово» — пришлю слово со скрытым переводом.",
  "3. Нажми «Знаю» или «Не помню»: правильные ответы реже возвращают слово, ошибки — чаще. После 5 правильных ответов слово выходит из пула.",
  "4. В «Паках» можно создавать новые паки, переименовывать их и переключаться между ними.",
].join("\n");

const HELP = [
  "<b>Как пользоваться</b>",
  "",
  "• Пришли .txt или .csv-файл со строками вида <code>apple - яблоко</code>. Разделитель: дефис, tabs, двоеточие, точка с запятой или запятая. В CSV можно с заголовком <code>word,translation</code>.",
  "• /next — следующее слово (перевод скрыт в спойлере).",
  "• /stats — прогресс и самые проблемные слова текущего пака.",
  "• /packs — список паков: переключение, создание и переименование.",
  "• /newpack [имя] — создать отдельный пустой пак и перейти в него.",
  "• /rename <имя> — переименовать текущий пак.",
  "• /pack <имя> — переключиться на пак по имени.",
  "• /reminders — включить/выключить напоминания в 10:00 и 19:00 МСК.",
  "• /reset — начать прогресс текущего пака заново (сами слова не удаляются).",
  "• Если ответить на слово бота через «Ответить», сообщение со словом и сам ответ удалятся.",
  "",
  "Команды доступны и через кнопки под полем ввода.",
].join("\n");

type Admin = ReturnType<typeof adminClient>;

async function ensureUser(admin: Admin, userId: number) {
  await admin.rpc("engbot_ensure_user", { p_telegram_id: userId });
}

async function currentPack(admin: Admin, userId: number) {
  const { data: user } = await admin
    .from("engbot_users")
    .select("active_pack_id")
    .eq("telegram_id", userId)
    .maybeSingle();
  if (!user?.active_pack_id) return null;

  const { data: pack } = await admin
    .from("engbot_packs")
    .select("id, name")
    .eq("id", user.active_pack_id)
    .maybeSingle();
  return pack ?? null;
}

async function sendPackList(
  admin: Admin,
  chatId: number,
  userId: number,
  page = 0,
  messageId?: number
) {
  await ensureUser(admin, userId);
  const { data: packs, error } = await admin.rpc("engbot_list_packs", {
    p_telegram_id: userId,
  });
  if (error) {
    await sendTelegramMessage(chatId, `Ошибка базы: ${escapeHtml(error.message)}`);
    return;
  }

  const all = Array.isArray(packs) ? packs : [];
  const activeId: number | null = all.find((p: any) => p.active)?.id ?? null;
  const paged = paginate(all, page);
  const suffix =
    paged.pages > 1 ? `\n\nСтраница ${paged.page + 1}/${paged.pages}` : "";
  const text = packListText(paged.items, activeId) + suffix;
  const markup = packsKeyboard(paged.items, activeId, paged);

  if (messageId) {
    await editTelegramMessage(chatId, messageId, text, { reply_markup: markup });
  } else {
    await sendTelegramMessage(chatId, text, { reply_markup: markup });
  }
}

async function askPackName(
  admin: Admin,
  chatId: number,
  userId: number,
  action: "rename" | "newpack",
  packId?: number | string | null,
  messageId?: number
) {
  await admin.rpc("engbot_set_pending_action", {
    p_telegram_id: userId,
    p_action: action,
    p_payload: packId ? { pack_id: Number(packId) } : {},
  });

  const question =
    action === "rename"
      ? "Пришли новое имя для пака."
      : "Пришли имя для нового пака.";
  const text = `${question}\nДля отмены нажми /packs.`;
  if (messageId) {
    await editTelegramMessage(chatId, messageId, text, {
      reply_markup: NO_KEYBOARD,
    });
  } else {
    await sendTelegramMessage(chatId, text);
  }
}

async function handlePendingInput(
  admin: Admin,
  chatId: number,
  userId: number,
  raw: string
) {
  const { data: pending } = await admin.rpc("engbot_take_pending_action", {
    p_telegram_id: userId,
  });
  if (!pending) return false;

  const action = pending.action;
  const payload = pending.payload ?? {};
  const name = raw.trim().slice(0, MAX_PACK_NAME);
  if (!name) return true;

  if (action === "rename") {
    const { data: result, error } = await admin.rpc("engbot_rename_pack", {
      p_telegram_id: userId,
      p_pack_id: Number(payload.pack_id),
      p_name: name,
    });
    if (error || !result || result.error) {
      await sendTelegramMessage(chatId, "Не удалось переименовать: имя занято или пак не найден.");
    } else {
      await sendTelegramMessage(chatId, `Пак переименован в «${escapeHtml(result.name)}».`);
    }
  } else if (action === "newpack") {
    const { data: result, error } = await admin.rpc("engbot_create_pack", {
      p_telegram_id: userId,
      p_name: name,
      p_switch: true,
    });
    if (error || !result) {
      await sendTelegramMessage(chatId, "Не удалось создать пак.");
    } else {
      await sendTelegramMessage(chatId, `Создан пак «${escapeHtml(result.name)}». Он текущий.`);
    }
  } else {
    return false;
  }

  await sendPackList(admin, chatId, userId);
  return true;
}

async function sendNextWord(admin: Admin, chatId: number, userId: number) {
  await ensureUser(admin, userId);

  const { data: user } = await admin
    .from("engbot_users")
    .select("last_word_id, active_pack_id")
    .eq("telegram_id", userId)
    .maybeSingle();

  const base = admin
    .from("engbot_words")
    .select("id, english, russian, score")
    .eq("user_id", userId)
    .eq("active", true);
  const { data: words, error } = user?.active_pack_id
    ? await base.eq("pack_id", user.active_pack_id)
    : await base;

  if (error) {
    await sendTelegramMessage(chatId, `Ошибка базы: ${escapeHtml(error.message)}`);
    return;
  }

  const word = pickWord(words ?? [], user?.last_word_id ?? null);
  if (!word) {
    await sendTelegramMessage(
      chatId,
      "В текущем паке слов нет. Пришли файл со словами или переключись на другой пак.",
      { reply_markup: mainKeyboard() }
    );
    return;
  }

  await admin
    .from("engbot_users")
    .update({ last_word_id: word.id })
    .eq("telegram_id", userId);

  const sent = await sendTelegramMessage(
    chatId,
    wordMessage(word.english, word.russian),
    { reply_markup: wordKeyboard(word.id) }
  );
  const sentMessageId = sent?.data?.result?.message_id;
  if (typeof sentMessageId === "number") {
    await admin.rpc("engbot_track_word_message", {
      p_telegram_id: userId,
      p_chat_id: chatId,
      p_message_id: sentMessageId,
    });
  }
}

async function sendStats(admin: Admin, chatId: number, userId: number) {
  await ensureUser(admin, userId);

  const { data: user } = await admin
    .from("engbot_users")
    .select("active_pack_id")
    .eq("telegram_id", userId)
    .maybeSingle();

  const base = admin
    .from("engbot_words")
    .select("english, russian, score, seen_count, active")
    .eq("user_id", userId);
  const { data: words, error } = user?.active_pack_id
    ? await base.eq("pack_id", user.active_pack_id)
    : await base;

  if (error) {
    await sendTelegramMessage(chatId, `Ошибка базы: ${escapeHtml(error.message)}`);
    return;
  }

  const rows = words ?? [];
  const pack = await currentPack(admin, userId);

  if (!rows.length) {
    await sendTelegramMessage(
      chatId,
      `В паке «${escapeHtml(pack?.name ?? "Основной")}» пока нет слов. Пришли файл или переключись на другой пак.`
    );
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
    `Пак: ${escapeHtml(pack?.name ?? "Основной")}`,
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
      file_name: fileName,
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

  const pack = await currentPack(admin, userId);
  const report = [
    `Нашёл ${parsed.words.length} слов.`,
    `Пропущено строк: ${parsed.skipped}.`,
    `Дублей: ${parsed.duplicates}.`,
    "",
    `Создать новый пак или добавить в текущий «${escapeHtml(pack?.name ?? "Основной")}»?`,
    "Старые паки при этом сохраняются.",
  ].join("\n");
  await sendTelegramMessage(chatId, report, { reply_markup: importKeyboard() });
}

async function handleMessage(message: any, admin: Admin) {
  const chatId = message?.chat?.id;
  const userId = message?.from?.id ?? chatId;
  if (!chatId || !userId) return;

  // Ответ на слово бота: удаляем и сообщение бота, и сам ответ пользователя.
  // Сначала ищем message_id в БД, затем пробуем распознать по кнопкам/спойлеру —
  // Telegram не всегда присылает reply_markup в reply_to_message.
  const replyMessage = message?.reply_to_message;
  const replyMessageId = replyMessage?.message_id;
  if (typeof replyMessageId === "number") {
    const { data: tracked } = await admin.rpc("engbot_take_word_message", {
      p_telegram_id: userId,
      p_chat_id: chatId,
      p_message_id: replyMessageId,
    });
    const byContent = repliedWordMessageIds(message);
    if (tracked || byContent) {
      const botDelete = await deleteTelegramMessage(chatId, replyMessageId);
      if (!botDelete.ok) console.log("delete bot message:", botDelete.error);
      if (typeof message.message_id === "number") {
        const userDelete = await deleteTelegramMessage(chatId, message.message_id);
        if (!userDelete.ok) console.log("delete reply message:", userDelete.error);
      }
    }
  }

  if (message.document) {
    await handleDocument(message.document, admin, chatId, userId);
    return;
  }

  const raw: string = message.text?.trim() ?? "";
  if (!raw) return;

  await ensureUser(admin, userId);

  if (raw.startsWith("/")) {
    await admin.rpc("engbot_take_pending_action", { p_telegram_id: userId });
    const parts = raw.split(/\s+/);
    const command = parts[0].toLowerCase();
    const argument = parts.slice(1).join(" ").trim();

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
      case "/packs":
      case "/паки":
        await sendPackList(admin, chatId, userId);
        return;
      case "/newpack":
      case "/новыйпак": {
        if (!argument) {
          await askPackName(admin, chatId, userId, "newpack");
          return;
        }
        const { data: result, error } = await admin.rpc("engbot_create_pack", {
          p_telegram_id: userId,
          p_name: argument.slice(0, MAX_PACK_NAME),
          p_switch: true,
        });
        if (error || !result) {
          await sendTelegramMessage(chatId, "Не удалось создать пак.");
        } else {
          await sendTelegramMessage(chatId, `Создан пак «${escapeHtml(result.name)}». Он текущий.`);
          await sendPackList(admin, chatId, userId);
        }
        return;
      }
      case "/rename": {
        if (!argument) {
          await sendTelegramMessage(chatId, "Использование: /rename <новое имя>");
          return;
        }
        const { data: packs } = await admin.rpc("engbot_list_packs", {
          p_telegram_id: userId,
        });
        const active = (packs ?? []).find((p: any) => p.active);
        if (!active) {
          await sendTelegramMessage(chatId, "Сначала создай пак командой /newpack.");
          return;
        }
        const { data: result, error } = await admin.rpc("engbot_rename_pack", {
          p_telegram_id: userId,
          p_pack_id: active.id,
          p_name: argument.slice(0, MAX_PACK_NAME),
        });
        if (error || !result || result.error) {
          await sendTelegramMessage(chatId, "Не удалось переименовать: имя занято.");
        } else {
          await sendTelegramMessage(chatId, `Пак переименован в «${escapeHtml(result.name)}».`);
        }
        await sendPackList(admin, chatId, userId);
        return;
      }
      case "/pack": {
        if (!argument) {
          await sendPackList(admin, chatId, userId);
          return;
        }
        const { data: packs } = await admin.rpc("engbot_list_packs", {
          p_telegram_id: userId,
        });
        const found = (packs ?? []).find(
          (p: any) => String(p.name).toLowerCase() === argument.toLowerCase()
        );
        if (!found) {
          await sendTelegramMessage(chatId, `Пак «${escapeHtml(argument)}» не найден.`);
          return;
        }
        const { data: result, error } = await admin.rpc("engbot_set_active_pack", {
          p_telegram_id: userId,
          p_pack_id: found.id,
        });
        if (error || !result) {
          await sendTelegramMessage(chatId, "Не удалось переключиться на пак.");
          return;
        }
        await sendTelegramMessage(chatId, `Текущий пак: «${escapeHtml(result.name)}».`);
        await sendPackList(admin, chatId, userId);
        return;
      }
      case "/reset": {
        const pack = await currentPack(admin, userId);
        await sendTelegramMessage(
          chatId,
          `Сбросить прогресс пака «${escapeHtml(pack?.name ?? "Основной")}»? Все слова вернутся в пул.`,
          {
            reply_markup: inlineKeyboard([
              [
                { text: "Да", callback_data: "reset:yes" },
                { text: "Нет", callback_data: "reset:no" },
              ],
            ]),
          }
        );
        return;
      }
      default:
        return;
    }
  }

  if (!PLAIN_COMMANDS.has(raw)) {
    const handled = await handlePendingInput(admin, chatId, userId, raw);
    if (handled) return;
  }

  switch (raw) {
    case "Следующее слово":
      await sendNextWord(admin, chatId, userId);
      break;
    case "Статистика":
      await sendStats(admin, chatId, userId);
      break;
    case "Паки":
      await sendPackList(admin, chatId, userId);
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

  if (data === "packs") {
    await answerCallbackQuery(callbackId);
    await sendPackList(admin, chatId, userId);
    return;
  }

  if (data.startsWith("packs:page:")) {
    const page = Number(data.slice("packs:page:".length)) || 0;
    await answerCallbackQuery(callbackId);
    await sendPackList(admin, chatId, userId, page, messageId);
    return;
  }

  if (data === "pack:new") {
    await answerCallbackQuery(callbackId, "Пришли имя");
    await askPackName(admin, chatId, userId, "newpack", null, messageId);
    return;
  }

  const renamePack = /^pack:rename:(\d+)$/.exec(data);
  if (renamePack) {
    await answerCallbackQuery(callbackId, "Пришли новое имя");
    await askPackName(admin, chatId, userId, "rename", renamePack[1], messageId);
    return;
  }

  const selectPack = /^pack:select:(\d+)$/.exec(data);
  if (selectPack) {
    const { data: result, error } = await admin.rpc("engbot_set_active_pack", {
      p_telegram_id: userId,
      p_pack_id: Number(selectPack[1]),
    });
    if (error || !result) {
      await answerCallbackQuery(callbackId, "Пак не найден");
      return;
    }
    await answerCallbackQuery(callbackId, `Пак «${result.name}»`);
    await sendPackList(admin, chatId, userId, 0, messageId);
    return;
  }

  if (data === "pack:menu") {
    await answerCallbackQuery(callbackId);
    if (messageId) {
      await editTelegramMessage(chatId, messageId, WELCOME, {
        reply_markup: mainKeyboard(),
      });
    } else {
      await sendTelegramMessage(chatId, WELCOME, { reply_markup: mainKeyboard() });
    }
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
    // Вместо редактирования в сообщение с пояснением удаляем его целиком,
    // чтобы в чате не оставались отработанные карточки слов.
    if (messageId) {
      await admin.rpc("engbot_take_word_message", {
        p_telegram_id: userId,
        p_chat_id: chatId,
        p_message_id: messageId,
      });
      const deleted = await deleteTelegramMessage(chatId, messageId);
      if (!deleted.ok) console.log("delete answered word message:", deleted.error);
    }
    await sendNextWord(admin, chatId, userId);
    return;
  }

  if (data.startsWith("import:")) {
    const { data: pending } = await admin
      .from("engbot_imports")
      .select("words, file_name, skipped, duplicates")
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

    if (data === "import:new") {
      const { data: pack, error: packError } = await admin.rpc("engbot_create_pack", {
        p_telegram_id: userId,
        p_name: packNameFromFileName(pending.file_name) || null,
        p_switch: true,
      });
      if (packError || !pack) {
        await answerCallbackQuery(callbackId, "Ошибка создания пака");
        return;
      }

      const { data: count, error } = await admin.rpc("engbot_add_words", {
        p_telegram_id: userId,
        p_words: pending.words,
        p_pack_id: pack.id,
      });
      if (error || count === -1) {
        await answerCallbackQuery(callbackId, "Ошибка сохранения");
        return;
      }

      await admin.from("engbot_imports").delete().eq("telegram_id", userId);
      await answerCallbackQuery(callbackId, "Готово");
      if (messageId) {
        await editTelegramMessage(
          chatId,
          messageId,
          `Новый пак «${escapeHtml(pack.name)}»: ${count ?? 0} слов. Старые паки сохранены.`,
          { reply_markup: NO_KEYBOARD }
        );
      }
      await sendNextWord(admin, chatId, userId);
      return;
    }

    if (data === "import:add") {
      const { data: count, error } = await admin.rpc("engbot_add_words", {
        p_telegram_id: userId,
        p_words: pending.words,
      });
      if (error || count === -1) {
        await answerCallbackQuery(callbackId, "Ошибка сохранения");
        return;
      }
      const pack = await currentPack(admin, userId);
      await admin.from("engbot_imports").delete().eq("telegram_id", userId);
      await answerCallbackQuery(callbackId, "Готово");
      if (messageId) {
        await editTelegramMessage(
          chatId,
          messageId,
          `Добавлено: ${count ?? 0} слов в пак «${escapeHtml(pack?.name ?? "Основной")}».`,
          { reply_markup: NO_KEYBOARD }
        );
      }
      await sendNextWord(admin, chatId, userId);
      return;
    }

    await answerCallbackQuery(callbackId, "Кнопка больше не актуальна");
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
    await admin.rpc("engbot_reset_progress", {
      p_telegram_id: userId,
      p_pack_id: null,
    });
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
