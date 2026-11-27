// Чистая логика бота без Deno/Telegram/Supabase — её же тестируем в Node.

export const SUPPORTED_SUFFIXES = new Set([".txt", ".text", ".md", ".csv"]);
export const MAX_LINES = 5000;
export const RETIRE_SCORE = 5;
export const FORGOT_STEP = 2;
export const REMINDER_TEXT = "Wake the F* Up, Samurai! We have a English to learn";

const HEADER_WORDS = new Set([
  "word", "english", "english word", "слово", "английское", "английский",
  "translation", "russian", "перевод", "русский", "значение",
]);

const NUMBERED = /^\s*\d+[.)]\s*/;
const SEPARATORS = [
  /\s*\t+\s*/,
  /\s+[-–—]\s+/,
  /\s*::\s*/,
  /\s*;\s*/,
  /\s*\|\s*/,
  /\s*:\s*/,
  /\s*,\s*/,
];

function decodeWith(label, bytes) {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeFile(content) {
  const bytes = content instanceof Uint8Array ? content : new Uint8Array(content);
  return (
    decodeWith("utf-8", bytes) ??
    decodeWith("windows-1251", bytes) ??
    decodeWith("iso-8859-1", bytes) ??
    new TextDecoder("utf-8").decode(bytes)
  );
}

function detectDelimiter(text) {
  const sample = text.slice(0, 2048);
  let best = ",";
  let bestCount = 0;
  for (const delimiter of [",", ";", "\t", "|"]) {
    const count = sample.split(delimiter).length - 1;
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
}

function splitCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function isHeader(cells) {
  const first = (cells[0] ?? "").trim().toLowerCase();
  const second = (cells[1] ?? "").trim().toLowerCase();
  return HEADER_WORDS.has(first) && (second === "" || HEADER_WORDS.has(second));
}

export function splitPair(line) {
  const cleaned = line.replace(NUMBERED, "").trim();
  if (!cleaned || cleaned.startsWith("#")) return null;
  for (const separator of SEPARATORS) {
    const match = separator.exec(cleaned);
    if (match) {
      const english = cleaned.slice(0, match.index).trim();
      const russian = cleaned.slice(match.index + match[0].length).trim();
      if (english && russian) return { english, russian };
    }
  }
  return null;
}

export function parseDocument(filename, content) {
  const dot = String(filename ?? "").lastIndexOf(".");
  const suffix = dot >= 0 ? String(filename).slice(dot).toLowerCase() : "";
  if (!SUPPORTED_SUFFIXES.has(suffix)) {
    throw new Error("Поддерживаются файлы .txt и .csv (также .text и .md).");
  }

  const text = decodeFile(content);
  let lines;
  if (suffix === ".csv") {
    const rows = splitCsv(text, detectDelimiter(text));
    lines = rows
      .map((cells) => cells.slice(0, 2).map((cell) => cell.trim()))
      .filter((cells) => cells.some(Boolean))
      .map((cells) => cells.join("\t"));
    if (lines.length && isHeader(lines[0].split("\t"))) lines = lines.slice(1);
  } else {
    lines = text.split(/\r?\n/);
  }

  const words = [];
  const seen = new Set();
  let skipped = 0;
  let duplicates = 0;

  for (const line of lines.slice(0, MAX_LINES)) {
    const pair = splitPair(line);
    if (!pair) {
      const stripped = line.trim();
      if (stripped && !stripped.startsWith("#")) skipped++;
      continue;
    }
    const key = pair.english.toLowerCase();
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    words.push(pair);
  }

  if (!words.length) {
    throw new Error("Не нашёл ни одной пары. Пример строки: apple - яблоко");
  }
  return { words, skipped, duplicates };
}

/** Взвешенный случай без повтора предыдущего слова. */
export function pickWord(rows, lastWordId = null, random = Math.random) {
  const active = (rows ?? []).filter((row) => row && row.id != null);
  if (!active.length) return null;

  let candidates = active;
  if (active.length > 1 && lastWordId != null) {
    const withoutRepeat = active.filter(
      (row) => String(row.id) !== String(lastWordId)
    );
    if (withoutRepeat.length) candidates = withoutRepeat;
  }

  const weights = candidates.map(
    (row) => 1 / 2 ** Math.min(Number(row.score) || 0, 12)
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let point = random() * total;
  for (let i = 0; i < candidates.length; i++) {
    point -= weights[i];
    if (point < 0) return candidates[i];
  }
  return candidates[candidates.length - 1];
}

export function applyAnswer(word, known) {
  let score = Number(word.score) || 0;
  let active = true;
  if (known) {
    score += 1;
    active = score < RETIRE_SCORE;
  } else {
    score = Math.max(0, score - FORGOT_STEP);
  }
  return { ...word, score, active };
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function wordMessage(english, russian) {
  return (
    `<b>${escapeHtml(english)}</b> — <tg-spoiler>${escapeHtml(russian)}</tg-spoiler>\n\n` +
    "<i>Нажми кнопку, когда решишь</i>"
  );
}

export function answerMessage(english, russian, known, retired) {
  const icon = known ? "✅" : "❌";
  const note = retired
    ? "Выучено! Больше не будет попадаться."
    : known
      ? "Запомнил — буду показывать реже."
      : "Повторим — буду показывать чаще.";
  return `${icon} <b>${escapeHtml(english)}</b> — ${escapeHtml(russian)}\n<i>${note}</i>`;
}
