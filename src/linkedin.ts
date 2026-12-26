import * as cheerio from "cheerio";
import type { Config, Search } from "./config.js";
import { log, pause, sleep } from "./util.js";

/**
 * LinkedIn's public "guest" job pages: the same data logged-out visitors see on
 * linkedin.com/jobs. No login and no cookies, so your LinkedIn account is never involved.
 */
const BASE = "https://www.linkedin.com/jobs-guest/jobs/api";
const HEADERS = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  "accept-language": "en-US,en;q=0.9",
};

const LEVEL: Record<string, string> = { internship: "1", entry: "2", associate: "3", mid_senior: "4", director: "5" };
const MODE: Record<string, string> = { onsite: "1", remote: "2", hybrid: "3" };
const GEO: [RegExp, string][] = [
  [/pune/i, "114806696"],
  [/bengaluru|bangalore/i, "105214831"],
  [/hyderabad/i, "105556991"],
  [/mumbai/i, "106164952"],
  [/india/i, "102713980"],
];

export class RateLimited extends Error {}

export interface Card {
  id: string;
  title: string;
  company: string;
  location: string;
  /** YYYY-MM-DD from the card, when given. */
  listed?: string;
  url: string;
}

export interface Detail {
  description: string;
  seniority?: string;
  employment_type?: string;
  applicants?: string;
  posted_ago?: string;
}

async function get(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30_000) }).catch((e) => {
      log.warn(`Request failed (${e.message}), retrying`);
      return null;
    });
    if (res?.ok) return res.text();
    if (res?.status === 404 || res?.status === 410) return null;  // job closed or removed
    // 429 = too many requests; LinkedIn also uses 999 for "slow down".
    const wait = 20_000 * (attempt + 1);
    if (res) log.warn(`LinkedIn answered ${res.status}; waiting ${wait / 1000}s`);
    await sleep(wait);
  }
  throw new RateLimited("LinkedIn kept refusing requests (rate limited)");
}

export function searchUrl(s: Search, cfg: Config, start: number): string {
  const q = new URLSearchParams({ keywords: s.keywords, sortBy: "DD", start: String(start) });
  if (s.location) q.set("location", s.location);
  const geo = s.geo_id ?? GEO.find(([re]) => re.test(s.location ?? ""))?.[1];
  if (geo) q.set("geoId", geo);
  q.set("f_TPR", `r${Math.round(cfg.scan.posted_within_hours * 3600)}`);
  const levels = (s.experience_levels ?? []).map((l) => LEVEL[l]).filter(Boolean);
  if (levels.length) q.set("f_E", levels.join(","));
  const modes = (s.work_modes ?? []).map((m) => MODE[m]).filter(Boolean);
  if (modes.length) q.set("f_WT", modes.join(","));
  return `${BASE}/seeMoreJobPostings/search?${q}`;
}

const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

function parseCards(html: string): Card[] {
  const $ = cheerio.load(html);
  const cards: Card[] = [];
  $("[data-entity-urn^='urn:li:jobPosting:']").each((_, el) => {
    const c = $(el);
    const id = c.attr("data-entity-urn")!.split(":").pop()!;
    cards.push({
      id,
      title: clean(c.find(".base-search-card__title").text()),
      company: clean(c.find(".base-search-card__subtitle").text()),
      location: clean(c.find(".job-search-card__location").text()),
      listed: c.find("time").attr("datetime"),
      url: `https://www.linkedin.com/jobs/view/${id}/`,
    });
  });
  return cards;
}

/**
 * Newest-first results for one search, up to max_results_per_search.
 * Stops early once a whole page is already known: older pages will be too.
 */
export async function searchJobs(s: Search, cfg: Config, isKnown: (id: string) => boolean = () => false): Promise<Card[]> {
  const found = new Map<string, Card>();
  for (let start = 0; found.size < cfg.scan.max_results_per_search && start < 200; ) {
    const html = await get(searchUrl(s, cfg, start));
    const cards = html ? parseCards(html) : [];
    if (!cards.length) break;
    for (const c of cards) if (found.size < cfg.scan.max_results_per_search) found.set(c.id, c);
    start += cards.length;
    await pause(cfg.scan.request_delay_ms);
    if (cards.every((c) => isKnown(c.id))) break;
  }
  return [...found.values()];
}

/** Full description and criteria of one job, or null if it was taken down. */
export async function jobDetail(id: string): Promise<Detail | null> {
  const html = await get(`${BASE}/jobPosting/${id}`);
  if (!html) return null;
  const $ = cheerio.load(html);
  const desc = $(".description__text .show-more-less-html__markup").first();
  const descEl = desc.length ? desc : $(".description__text").first();
  // Keep line breaks: turn block elements into newlines before reading text.
  descEl.find("br").replaceWith("\n");
  descEl.find("li").each((_, li) => { $(li).prepend("• ").append("\n"); });
  descEl.find("p, div, ul, ol, h1, h2, h3, h4").each((_, b) => { $(b).append("\n"); });
  const description = descEl.text().replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();

  const criteria: Record<string, string> = {};
  $(".description__job-criteria-item").each((_, el) => {
    criteria[clean($(el).find(".description__job-criteria-subheader").text()).toLowerCase()] =
      clean($(el).find(".description__job-criteria-text").text());
  });
  return {
    description: description.slice(0, 12_000),
    seniority: criteria["seniority level"],
    employment_type: criteria["employment type"],
    applicants: clean($(".num-applicants__caption").text()) || undefined,
    posted_ago: clean($(".posted-time-ago__text").text()) || undefined,
  };
}
