import fs from "node:fs";
import path from "node:path";
import { allSearches, loadConfig, loadProfile, type Config, type Profile, type Search } from "./config.js";
import { jobDetail, RateLimited, searchJobs, type Card, type Detail } from "./linkedin.js";
import { scoreJob, type MatchResult } from "./matcher.js";
import { Store } from "./store.js";
import { recentChats, sendAlert, sendMessage, sendSummary, type Alert } from "./telegram.js";
import { log, norm, pause, sleep } from "./util.js";

try { process.loadEnvFile(".env"); } catch { /* no .env: rely on the real environment */ }

const args = process.argv.slice(3);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

// ------------------------------------------------------------------ one scan

interface Candidate { card: Card; search: Search; detail?: Detail; match?: MatchResult }

async function scan(cfg: Config, profile: Profile, opts: { dryRun: boolean; limit?: number }) {
  const started = Date.now();
  const store = new Store(opts.dryRun);
  const fresh = new Map<string, Candidate>();
  let rateLimited = false;

  // 1. Search: collect ids we have never handled.
  for (const s of allSearches(cfg)) {
    try {
      const cards = await searchJobs(s, cfg, (id) => store.isDone(id));
      const newOnes = cards.filter((c) => !store.isDone(c.id) && !fresh.has(c.id));
      newOnes.forEach((card) => fresh.set(card.id, { card, search: s }));
      log.info(`"${s.keywords}" (${s.location ?? "any"}): ${cards.length} results, ${newOnes.length} new`);
    } catch (e) {
      if (e instanceof RateLimited) { rateLimited = true; log.warn(e.message); break; }
      log.error(`Search "${s.keywords}" failed: ${(e as Error).message}`);
    }
  }

  // 2. Cheap filters before spending a request and an LLM call on a job.
  const excludeCo = cfg.filters.exclude_companies.map(norm);
  const excludeKw = cfg.filters.exclude_title_keywords.map(norm);
  const includeKw = (cfg.filters.include_title_keywords ?? []).map(norm).filter(Boolean);
  let todo: Candidate[] = [];
  for (const c of fresh.values()) {
    const { card } = c;
    const fingerprint = `${norm(card.company)}|${norm(card.title)}`;
    const base = { title: card.title, company: card.company, location: card.location, url: card.url, fingerprint, listed: card.listed, resume: c.search.resume };
    const title = ` ${norm(card.title)} `;
    let skipped: string | undefined;
    if (excludeCo.some((x) => norm(card.company).includes(x))) skipped = "excluded company";
    else if (excludeKw.find((k) => title.includes(` ${k} `))) skipped = `title has "${excludeKw.find((k) => title.includes(` ${k} `))}"`;
    else if (includeKw.length && !includeKw.some((k) => title.includes(` ${k} `))) skipped = "title matches no include word";
    else if (store.isRepost(card.id, fingerprint)) skipped = "repost of a job already scored";
    store.upsert(card.id, base, skipped ? { skipped } : {});
    if (!skipped) todo.push(c);
  }
  // Jobs found earlier but not processed yet (cap reached or LinkedIn rate limit) get another chance.
  const pending = store.pending().filter(([id]) => !fresh.has(id));
  for (const [id, j] of pending) {
    todo.push({ card: { id, title: j.title, company: j.company, location: j.location, url: j.url, listed: j.listed }, search: { keywords: "", resume: j.resume } });
  }
  // Newest first, then cap the work per scan: LinkedIn rate-limits fast, and the rest waits for the next scan.
  todo.sort((a, b) => (b.card.listed ?? "").localeCompare(a.card.listed ?? ""));
  const cap = opts.limit ?? cfg.scan.max_jobs_per_scan ?? 40;
  const waiting = Math.max(0, todo.length - cap);
  todo = todo.slice(0, cap);
  log.info(`${fresh.size} new jobs; reading ${todo.length} after filters${waiting ? ` (${waiting} wait for the next scan)` : ""}`);

  store.save(); // what was found and filtered is kept even if the scan is stopped now

  // 3. Read each job page (one at a time, politely) and score it as soon as it is read.
  //    A match goes to Telegram straight away, so the first alert doesn't wait for the whole scan.
  const hot = cfg.match.hot_score;
  const maxSingle = cfg.telegram.max_single_alerts_per_scan;
  const leftover: (Alert & { id: string })[] = [];
  let singles = 0, sent = 0, matches = 0, scoredCount = 0;
  let sending: Promise<void> = Promise.resolve(); // one Telegram send at a time

  const deliver = (a: Alert & { id: string }) => {
    sending = sending.then(async () => {
      if (opts.dryRun) {
        log.info(`[dry run] would send ${a.score} ${a.title} @ ${a.company} (${a.best_resume}) ${a.url}\n      ${a.why}`);
      } else if (singles < maxSingle || a.score >= hot) {
        try {
          await sendAlert(a, a.score >= hot);
        } catch (e) {
          log.error(`Telegram send failed, will retry in the summary: ${(e as Error).message}`);
          leftover.push(a);
          return;
        }
        singles++;
        sent++;
        store.patch(a.id, { alerted_at: new Date().toISOString() });
        store.save();
        log.info(`  → sent to Telegram: ${a.score} ${a.title} @ ${a.company}`);
      } else {
        leftover.push(a); // over the per-scan limit: goes in the summary at the end
      }
    }).catch((e) => log.error(`Alert step failed: ${(e as Error).message}`));
  };

  const score = async (c: Candidate) => {
    try {
      const m = (c.match = await scoreJob(cfg, profile, { ...c.card, ...c.detail! }, c.search.resume));
      scoredCount++;
      store.patch(c.card.id, { score: m.score, decision: m.decision, why: m.why, best_resume: m.best_resume });
      log.info(`  ${String(m.score).padStart(3)} ${m.decision === "apply" ? "✓" : "·"} ${c.card.title} @ ${c.card.company}`);
      if (m.decision === "apply" && m.score >= cfg.match.min_score) {
        matches++;
        deliver({
          id: c.card.id, url: c.card.url, title: c.card.title, company: c.card.company, location: c.card.location,
          score: m.score, why: m.why, reasons: m.reasons, gaps: m.gaps, best_resume: m.best_resume,
          posted_ago: c.detail!.posted_ago, applicants: c.detail!.applicants,
        });
      }
    } catch (e) {
      store.fail(c.card.id);
      log.warn(`Scoring failed for ${c.card.title} @ ${c.card.company}: ${(e as Error).message}`);
    }
    store.save();
  };

  const scoring = new Set<Promise<void>>();
  if (!rateLimited) {
    for (const c of todo) {
      try {
        const d = await jobDetail(c.card.id);
        if (d) c.detail = d;
        else store.patch(c.card.id, { skipped: "job no longer available" });
      } catch (e) {
        if (e instanceof RateLimited) { rateLimited = true; log.warn(e.message); break; }
        store.fail(c.card.id);
        log.warn(`Could not read job ${c.card.id}: ${(e as Error).message}`);
      }
      store.save();
      if (c.detail) {
        while (scoring.size >= cfg.match.parallel) await Promise.race(scoring);
        const p: Promise<void> = score(c).finally(() => scoring.delete(p));
        scoring.add(p);
      }
      await pause(cfg.scan.request_delay_ms);
    }
  }
  await Promise.all(scoring);
  await sending;

  // 4. Matches over the per-scan limit arrive together in one summary, best first.
  //    Matches from earlier scans whose alert never got through (e.g. network down) are added here too.
  if (!opts.dryRun) {
    const queued = new Set(leftover.map((a) => a.id));
    const since = Date.now() - 2 * 86400_000;
    for (const [id, j] of Object.entries(store.jobs)) {
      if (queued.has(id) || j.alerted_at || j.decision !== "apply" || (j.score ?? 0) < cfg.match.min_score) continue;
      if (Date.parse(j.first_seen) < since) continue;
      leftover.push({ id, url: j.url, title: j.title, company: j.company, location: j.location, score: j.score!, why: j.why ?? "", reasons: [], gaps: [], best_resume: j.best_resume ?? "" });
    }
  }
  if (leftover.length && !opts.dryRun) {
    leftover.sort((x, y) => y.score - x.score);
    try {
      await sendSummary(leftover);
      for (const a of leftover) store.patch(a.id, { alerted_at: new Date().toISOString() });
      sent += leftover.length;
      log.info(`  → sent summary of ${leftover.length} more matches to Telegram`);
    } catch (e) {
      log.error(`Telegram summary failed: ${(e as Error).message}`);
    }
  }
  store.save();

  const secs = Math.round((Date.now() - started) / 1000);
  log.info(`Scan done in ${secs}s: ${fresh.size} new, ${scoredCount} scored, ${matches} matches${opts.dryRun ? " (dry run, nothing sent)" : `, ${sent} sent to Telegram`}`);
  return { rateLimited };
}

// ------------------------------------------------------------------ lock

const LOCK = path.resolve("data/scan.lock");
function takeLock(): boolean {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  if (fs.existsSync(LOCK)) {
    const pid = Number(fs.readFileSync(LOCK, "utf8"));
    try { process.kill(pid, 0); return false; } catch { /* stale lock */ }
  }
  fs.writeFileSync(LOCK, String(process.pid));
  return true;
}
const releaseLock = () => { try { fs.unlinkSync(LOCK); } catch { /* already gone */ } };

async function scanOnce(cfg: Config, profile: Profile, opts: { dryRun: boolean; limit?: number }) {
  if (!takeLock()) { log.warn("Another scan is running; skipping this one."); return { rateLimited: false }; }
  try { return await scan(cfg, profile, opts); } finally { releaseLock(); }
}

// ------------------------------------------------------------------ commands

/** After boot or wake the network can take a moment; wait up to 5 min for Telegram to answer. */
async function waitForNetwork() {
  for (let i = 0; i < 30; i++) {
    try {
      await fetch("https://api.telegram.org", { method: "HEAD", signal: AbortSignal.timeout(5000) });
      return;
    } catch {
      if (i === 0) log.info("Waiting for the network…");
      await sleep(10_000);
    }
  }
}

async function main() {
  const cmd = process.argv[2];
  switch (cmd) {
    case "scan": {
      const limit = option("limit") ? Number(option("limit")) : undefined;
      await scanOnce(loadConfig(), loadProfile(), { dryRun: flag("dry-run"), limit });
      break;
    }
    case "start": {
      const cfg = loadConfig();
      const profile = loadProfile();
      if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
        throw new Error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env first (see README).");
      }
      const [quietFrom, quietTo] = cfg.scan.quiet_hours ?? [0, 7];
      const quiet = (d: Date) => {
        const h = d.getHours();
        return quietFrom <= quietTo ? h >= quietFrom && h < quietTo : h >= quietFrom || h < quietTo;
      };
      const hhmm = (d: Date) => d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false });
      log.info(`Watching LinkedIn: a scan now, then every ${cfg.scan.interval_minutes} min, none from ${quietFrom}:00 to ${quietTo}:00. Ctrl+C to stop.`);
      let lastRateWarning = 0;
      let failures = 0;
      let nextAt = Date.now(); // scan as soon as it starts (boot / login)
      let waitingLogged = false;
      for (;;) {
        // Check the wall clock once a minute instead of one long sleep: after the laptop wakes from
        // sleep, a scan that came due while it slept starts within a minute.
        if (Date.now() < nextAt || quiet(new Date())) {
          if (!waitingLogged && quiet(new Date())) log.info(`Quiet hours; next scan at ${quietTo}:00`);
          waitingLogged = true;
          await sleep(60_000);
          continue;
        }
        waitingLogged = false;
        await waitForNetwork();
        const started = Date.now();
        try {
          const { rateLimited } = await scanOnce(loadConfig(), profile, { dryRun: false });
          failures = 0;
          if (rateLimited && Date.now() - lastRateWarning > 6 * 3600_000) {
            lastRateWarning = Date.now();
            await sendMessage("⚠️ LinkedIn is rate-limiting the job scanner. It will keep retrying every scan.").catch(() => {});
          }
        } catch (e) {
          log.error(`Scan failed: ${(e as Error).message}`);
          if (++failures === 3) {
            await sendMessage(`⚠️ Job scanner failed 3 times in a row: ${(e as Error).message.slice(0, 300)}`).catch(() => {});
          }
        }
        // Next scan counts from when this one started, with a few minutes of jitter.
        nextAt = started + cfg.scan.interval_minutes * 60_000 + Math.round((Math.random() - 0.5) * 6 * 60_000);
        const next = new Date(nextAt);
        log.info(quiet(next) ? `Next scan at ${quietTo}:00 (after quiet hours)` : `Next scan at ${hhmm(next)}`);
      }
    }
    case "chat-id": {
      const chats = await recentChats();
      for (const [id, name] of chats) console.log(`${id}\t${name}`);
      if (chats.size) console.log("\nPut the id in .env as TELEGRAM_CHAT_ID.");
      break;
    }
    case "test-telegram":
      await sendMessage("👋 LinkedIn job alerts are connected. Good matches will show up here.");
      log.info("Sent a test message.");
      break;
    case "status": {
      const store = new Store();
      const jobs = Object.values(store.jobs);
      const day = Date.now() - 86400_000;
      const recent = jobs.filter((j) => Date.parse(j.first_seen) > day);
      console.log(`Jobs remembered: ${jobs.length} (last 45 days)`);
      console.log(`Last 24h: ${recent.length} seen, ${recent.filter((j) => j.score !== undefined).length} scored, ${recent.filter((j) => j.alerted_at).length} sent`);
      console.log("\nLatest matches sent:");
      jobs.filter((j) => j.alerted_at).sort((a, b) => b.alerted_at!.localeCompare(a.alerted_at!)).slice(0, 15)
        .forEach((j) => console.log(`  ${j.score} ${j.title} @ ${j.company}  ${j.url}`));
      break;
    }
    default:
      console.log(`Usage:
  npm start                      scan now, then every scan.interval_minutes outside quiet_hours, and send matches
  npm run scan                   one scan, then exit
  npm run scan -- --dry-run      one scan, print matches instead of sending them
  npm run scan -- --limit 5      score at most 5 new jobs (for testing)
  npm run chat-id                find your Telegram chat id
  npm run test-telegram          send a test message
  npm run status                 what has been seen and sent`);
  }
}

main().catch((e) => { log.error(e.message); process.exit(1); });
