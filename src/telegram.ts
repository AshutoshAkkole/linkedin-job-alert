import { escapeHtml as esc, log, sleep } from "./util.js";

const token = () => {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  if (!t) throw new Error("TELEGRAM_BOT_TOKEN is not set. See .env.example.");
  return t;
};

async function call<T = unknown>(method: string, body?: unknown): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response;
    try {
      res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      // Network blip (DNS, reset, timeout): wait a little and try again.
      if (attempt === 3) throw new Error(`Telegram ${method}: network error (${(e as Error).message})`);
      await sleep(5000 * (attempt + 1));
      continue;
    }
    const data = (await res.json()) as { ok: boolean; result: T; description?: string; parameters?: { retry_after?: number } };
    if (data.ok) return data.result;
    if (res.status === 429) {
      await sleep(((data.parameters?.retry_after ?? 5) + 1) * 1000);
      continue;
    }
    throw new Error(`Telegram ${method} failed: ${data.description ?? res.status}`);
  }
  throw new Error(`Telegram ${method}: gave up after retries`);
}

export async function sendMessage(text: string, button?: { text: string; url: string }) {
  const chat_id = process.env.TELEGRAM_CHAT_ID;
  if (!chat_id) throw new Error("TELEGRAM_CHAT_ID is not set. Run `npm run chat-id`.");
  await call("sendMessage", {
    chat_id,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(button ? { reply_markup: { inline_keyboard: [[button]] } } : {}),
  });
}

export interface Alert {
  url: string;
  title: string;
  company: string;
  location: string;
  score: number;
  why: string;
  reasons: string[];
  gaps: string[];
  best_resume: string;
  posted_ago?: string;
  applicants?: string;
}

export async function sendAlert(a: Alert, hot: boolean) {
  const meta = [a.location, a.posted_ago, a.applicants].filter(Boolean).map((s) => esc(s!)).join(" · ");
  const lines = [
    `${hot ? "🔥" : "✅"} <b>${a.score}</b> · <b>${esc(a.title)}</b>`,
    `🏢 ${esc(a.company)}`,
    ...(meta ? [`📍 ${meta}`] : []),
    "",
    `💡 ${esc(a.why)}`,
    ...a.reasons.slice(0, 3).map((r) => `  • ${esc(r)}`),
    ...(a.gaps.length ? [`⚠️ ${esc(a.gaps.join("; "))}`] : []),
    `📄 Resume: <code>${esc(a.best_resume)}</code>`,
    "",
    a.url,
  ];
  await sendMessage(lines.join("\n"),{ text: "Open on LinkedIn", url: a.url });
}

/** One message listing the extra matches compactly (Telegram caps a message at 4096 chars). */
export async function sendSummary(alerts: Alert[]) {
  let chunk = `📬 <b>${alerts.length} more good matches</b>\n`;
  for (const a of alerts) {
    const line = `\n<b>${a.score}</b> · <a href="${a.url}">${esc(a.title)}</a> · ${esc(a.company)} · ${esc(a.location)}\n   ${esc(a.why)}\n`;
    if (chunk.length + line.length > 3900) {
      await sendMessage(chunk);
      chunk = "";
    }
    chunk += line;
  }
  if (chunk.trim()) await sendMessage(chunk);
}

/** Chats that have messaged the bot recently, to find your chat id. */
export async function recentChats() {
  const updates = await call<{ message?: { chat: { id: number; type: string; username?: string; first_name?: string; title?: string } } }[]>("getUpdates");
  const chats = new Map<number, string>();
  for (const u of updates) {
    const c = u.message?.chat;
    if (c) chats.set(c.id, `${c.type}: ${c.title ?? c.username ?? c.first_name ?? ""}`);
  }
  if (!chats.size) log.warn("No messages found. Send any message to your bot in Telegram, then run this again.");
  return chats;
}
