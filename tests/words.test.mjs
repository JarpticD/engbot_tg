import test from "node:test";
import assert from "node:assert/strict";
import {
  applyAnswer,
  decodeFile,
  parseDocument,
  pickWord,
  REMINDER_TEXT,
  wordMessage,
  answerMessage,
  escapeHtml,
} from "../supabase/functions/_shared/words.js";

const bytes = (text) => new TextEncoder().encode(text);

test("парсит txt с разными разделителями и нумерацией", () => {
  const result = parseDocument(
    "words.txt",
    bytes([
      "1) apple - яблоко",
      "book : книга",
      "cat; кошка",
      "dog | собака",
      "sun, солнце",
      "moon – луна",
    ].join("\n"))
  );
  assert.deepEqual(
    result.words.map((w) => w.english),
    ["apple", "book", "cat", "dog", "sun", "moon"]
  );
  assert.equal(result.words[0].russian, "яблоко");
  assert.equal(result.skipped, 0);
  assert.equal(result.duplicates, 0);
});

test("пропускает комментарии, пустые и битые строки, считает дубли", () => {
  const result = parseDocument(
    "words.txt",
    bytes(["# комментарий", "", "bad line", "apple - яблоко", "Apple - яблоко яблоко"].join("\n"))
  );
  assert.equal(result.words.length, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.duplicates, 1);
});

test("парсит csv с заголовком и кавычками", () => {
  const result = parseDocument(
    "words.csv",
    bytes(['word,translation', 'apple,"red, fruit"', "book;книга"].join("\n"))
  );
  assert.deepEqual(result.words, [
    { english: "apple", russian: "red, fruit" },
    { english: "book", russian: "книга" },
  ]);
});

test("понимает cp1251", () => {
  const cp1251 = Uint8Array.from([
    0x61, 0x70, 0x70, 0x6c, 0x65, 0x20, 0x2d, 0x20,
    0xff, 0xe1, 0xeb, 0xee, 0xea, 0xee,
  ]);
  assert.equal(decodeFile(cp1251), "apple - яблоко");
  assert.deepEqual(parseDocument("words.txt", cp1251).words, [
    { english: "apple", russian: "яблоко" },
  ]);
});

test("отвергает неподдерживаемый формат и пустой файл", () => {
  assert.throws(() => parseDocument("words.pdf", bytes("apple - яблоко")), /Поддерживаются/);
  assert.throws(() => parseDocument("words.txt", bytes("just text")), /Не нашёл ни одной пары/);
});

test("взвешенный выбор учитывает score", () => {
  const rows = [
    { id: 1, english: "a", score: 0 },
    { id: 2, english: "b", score: 1 },
    { id: 3, english: "c", score: 2 },
  ];
  assert.equal(pickWord(rows, null, () => 0.1).id, 1);
  assert.equal(pickWord(rows, null, () => 0.65).id, 2);
  assert.equal(pickWord(rows, null, () => 0.9).id, 3);
});

test("не повторяет предыдущее слово, если есть выбор", () => {
  const rows = [
    { id: 1, english: "a", score: 0 },
    { id: 2, english: "b", score: 0 },
  ];
  assert.equal(pickWord(rows, 1, () => 0.99).id, 2);
  assert.equal(pickWord([{ id: 1, english: "a", score: 0 }], 1, () => 0.5).id, 1);
  assert.equal(pickWord([], null, () => 0.5), null);
});

test("ответы меняют частоту показа и выводят слово из пула", () => {
  assert.deepEqual(applyAnswer({ score: 0, active: true }, true), {
    score: 1,
    active: true,
  });
  assert.deepEqual(applyAnswer({ score: 4, active: true }, true), {
    score: 5,
    active: false,
  });
  assert.deepEqual(applyAnswer({ score: 4, active: false }, false), {
    score: 2,
    active: true,
  });
  assert.deepEqual(applyAnswer({ score: 0, active: true }, false), {
    score: 0,
    active: true,
  });
});

test("перевод спрятан в spoiler и экранируется", () => {
  assert.equal(
    wordMessage("<app> & co", "яблоко <b>"),
    "<b>&lt;app&gt; &amp; co</b> — <tg-spoiler>яблоко &lt;b&gt;</tg-spoiler>\n\n<i>Нажми кнопку, когда решишь</i>"
  );
  assert.equal(escapeHtml("a & b"), "a &amp; b");
});

test("текст ответа и напоминания соответствуют ТЗ", () => {
  assert.match(answerMessage("apple", "яблоко", true, true), /Выучено/);
  assert.match(answerMessage("apple", "яблоко", false, false), /Повторим/);
  assert.equal(REMINDER_TEXT, "Wake the F* Up, Samurai! We have a English to learn");
});
