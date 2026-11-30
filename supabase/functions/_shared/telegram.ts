type ApiResult = {
  ok: boolean;
  error: string | null;
  data?: any;
};

async function apiCall(method: string, body: Record<string, unknown>): Promise<ApiResult> {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  if (!token) return { ok: false, error: "TELEGRAM_BOT_TOKEN не задан" };

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    return {
      ok: Boolean(data.ok),
      error: data.ok ? null : data.description ?? "ошибка Telegram",
      data,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "сеть",
    };
  }
}

export async function sendTelegramMessage(
  chatId: number | string,
  text: string,
  options: Record<string, unknown> = {}
): Promise<ApiResult> {
  return apiCall("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...options,
  });
}

export async function editTelegramMessage(
  chatId: number | string,
  messageId: number,
  text: string,
  options: Record<string, unknown> = {}
): Promise<ApiResult> {
  return apiCall("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...options,
  });
}

export async function deleteTelegramMessage(
  chatId: number | string,
  messageId: number
): Promise<ApiResult> {
  return apiCall("deleteMessage", { chat_id: chatId, message_id: messageId });
}

export async function answerCallbackQuery(
  callbackId: string,
  text?: string
): Promise<ApiResult> {
  return apiCall("answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text, show_alert: false } : {}),
  });
}

export async function getTelegramFile(
  fileId: string
): Promise<{ ok: boolean; filePath?: string; error?: string | null }> {
  const result = await apiCall("getFile", { file_id: fileId });
  const path = result.data?.result?.file_path;
  if (!result.ok || !path) {
    return { ok: false, error: result.error ?? "файл не найден" };
  }
  return { ok: true, filePath: path };
}

export async function downloadTelegramFile(
  filePath: string
): Promise<Uint8Array> {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
  const path = filePath.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Не удалось скачать файл: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export function isBlockedError(error: string | null): boolean {
  if (!error) return false;
  const text = error.toLowerCase();
  return (
    text.includes("blocked by the user") ||
    text.includes("chat not found") ||
    text.includes("user is deactivated") ||
    text.includes("bot was kicked")
  );
}

export function inlineKeyboard(rows: { text: string; callback_data: string }[][]) {
  return { inline_keyboard: rows };
}

export { escapeHtml } from "./words.js";
