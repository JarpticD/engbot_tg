// Ответ пользователя на сообщение бота со словом узнаём по inline-кнопкам
// «Знаю / Не помню» — отдельного хранилища message_id для этого не нужно.
const WORD_BUTTON = /^(?:know|forgot):\d+$/;

export function repliedWordMessageIds(message) {
  const reply = message?.reply_to_message;
  if (!reply || reply.from?.is_bot !== true) return null;

  const rows = reply.reply_markup?.inline_keyboard;
  const isWordMessage =
    Array.isArray(rows) &&
    rows.some(
      (row) =>
        Array.isArray(row) &&
        row.some((button) =>
          WORD_BUTTON.test(String(button?.callback_data ?? ""))
        )
    );
  if (!isWordMessage) return null;

  const botMessageId = reply.message_id;
  if (typeof botMessageId !== "number") return null;

  const userMessageId = message?.message_id;
  return {
    botMessageId,
    userMessageId: typeof userMessageId === "number" ? userMessageId : null,
  };
}
