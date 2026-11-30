// Сообщение бота со словом распознаём двумя способами:
// 1) по inline-кнопкам «Знаю / Не помню» у свежего сообщения,
// 2) по спойлеру в тексте — для старых сообщений, у которых кнопки уже убраны
//    после ответа или которые Telegram прислал без reply_markup.
const WORD_BUTTON = /^(?:know|forgot):\d+$/;

export function repliedWordMessageIds(message) {
  const reply = message?.reply_to_message;
  if (!reply || reply.from?.is_bot !== true) return null;

  const rows = reply.reply_markup?.inline_keyboard;
  const byKeyboard =
    Array.isArray(rows) &&
    rows.some(
      (row) =>
        Array.isArray(row) &&
        row.some((button) =>
          WORD_BUTTON.test(String(button?.callback_data ?? ""))
        )
    );
  const byText =
    typeof reply.text === "string" && reply.text.includes("<tg-spoiler>");

  if (!byKeyboard && !byText) return null;

  const botMessageId = reply.message_id;
  if (typeof botMessageId !== "number") return null;

  const userMessageId = message?.message_id;
  return {
    botMessageId,
    userMessageId: typeof userMessageId === "number" ? userMessageId : null,
  };
}
