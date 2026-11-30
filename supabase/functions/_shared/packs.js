import { escapeHtml } from "./words.js";

export const PACKS_PER_PAGE = 8;
export const MAX_PACK_NAME = 60;

// Имя нового пака по имени файла: "my-words.v2.txt" -> "my-words.v2".
export function packNameFromFileName(fileName) {
  const clean = String(fileName ?? "")
    .replace(/\.[^./\\]+$/, "")
    .trim();
  return clean ? clean.slice(0, MAX_PACK_NAME) : "";
}

export function paginate(items, page, pageSize = PACKS_PER_PAGE) {
  const all = Array.isArray(items) ? items : [];
  const pages = Math.max(1, Math.ceil(all.length / pageSize));
  const safePage = Math.min(Math.max(Math.trunc(Number(page) || 0), 0), pages - 1);
  return {
    items: all.slice(safePage * pageSize, (safePage + 1) * pageSize),
    page: safePage,
    pages,
    hasPrev: safePage > 0,
    hasNext: safePage < pages - 1,
  };
}

export function packListText(packs, activeId) {
  const lines = ["<b>Паки слов</b>", ""];
  if (!packs.length) {
    lines.push("Паков пока нет. Пришли файл или нажми «Новый пак».");
    return lines.join("\n");
  }
  for (const pack of packs) {
    const current = pack.id === activeId;
    const words = Number(pack.words) || 0;
    lines.push(
      `${current ? "• " : "  "}<b>${escapeHtml(pack.name)}</b> — ${words} слов${current ? " (текущий)" : ""}`
    );
  }
  return lines.join("\n");
}
