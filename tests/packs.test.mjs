import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PACK_NAME,
  packListText,
  packNameFromFileName,
  paginate,
} from "../supabase/functions/_shared/packs.js";
import { repliedWordMessageIds } from "../supabase/functions/_shared/replies.js";

const wordReply = (extra = {}) => ({
  message_id: 77,
  from: { id: 1, is_bot: true },
  reply_markup: {
    inline_keyboard: [[{ text: "✅ Знаю", callback_data: "know:12" }]],
  },
  ...extra,
});

test("находит ответ на сообщение бота со словом", () => {
  const message = { message_id: 78, reply_to_message: wordReply() };
  assert.deepEqual(repliedWordMessageIds(message), {
    botMessageId: 77,
    userMessageId: 78,
  });
});

test("учитывает кнопку «Не помню»", () => {
  const reply = wordReply({
    reply_markup: {
      inline_keyboard: [
        [
          { text: "❌ Не помню", callback_data: "forgot:3" },
          { text: "Следующее слово", callback_data: "next" },
        ],
      ],
    },
  });
  assert.equal(repliedWordMessageIds({ message_id: 5, reply_to_message: reply }).botMessageId, 77);
});

test("находит слово по тексту со спойлером, когда кнопок уже нет", () => {
  const reply = {
    message_id: 44,
    from: { id: 1, is_bot: true },
    text: "<b>apple</b> — <tg-spoiler>яблоко</tg-spoiler>",
  };
  assert.equal(repliedWordMessageIds({ message_id: 45, reply_to_message: reply }).botMessageId, 44);
});

test("игнорирует ответы не на слова и не на бота", () => {
  assert.equal(repliedWordMessageIds({ message_id: 2 }), null);
  assert.equal(
    repliedWordMessageIds({
      message_id: 2,
      reply_to_message: wordReply({ from: { id: 2, is_bot: false } }),
    }),
    null
  );
  assert.equal(
    repliedWordMessageIds({
      message_id: 2,
      reply_to_message: {
        message_id: 9,
        from: { is_bot: true },
        reply_markup: { inline_keyboard: [[{ callback_data: "stats" }]] },
      },
    }),
    null
  );
});

test("имя файла превращается в имя пака", () => {
  assert.equal(packNameFromFileName("my-words.v2.txt"), "my-words.v2");
  assert.equal(packNameFromFileName("Слова 2026.CSV"), "Слова 2026");
  assert.equal(packNameFromFileName(".txt"), "");
  assert.equal(packNameFromFileName(undefined), "");
  assert.equal(packNameFromFileName("x".repeat(100)).length, MAX_PACK_NAME);
});

test("пагинация паков", () => {
  const packs = Array.from({ length: 19 }, (_, i) => ({ id: i + 1 }));
  const first = paginate(packs, 0, 8);
  assert.deepEqual(first.items.map((p) => p.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(first.page, 0);
  assert.equal(first.pages, 3);
  assert.equal(first.hasPrev, false);
  assert.equal(first.hasNext, true);

  const last = paginate(packs, 99, 8);
  assert.equal(last.page, 2);
  assert.deepEqual(last.items.map((p) => p.id), [17, 18, 19]);
  assert.equal(last.hasNext, false);
});

test("текст списка паков экранируется и помечает текущий", () => {
  const text = packListText(
    [
      { id: 1, name: "Основной <b>", words: 12 },
      { id: 2, name: "Ещё", words: 0 },
    ],
    2
  );
  assert.match(text, /Основной &lt;b&gt;/);
  assert.match(text, /• <b>Ещё<\/b> — 0 слов \(текущий\)/);
  assert.doesNotMatch(text, /• <b>Основной/);
});
