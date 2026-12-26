import fs from "node:fs";
import path from "node:path";

/** Everything known about a job id, so it is fetched, scored and sent at most once. */
export interface SeenJob {
  title: string;
  company: string;
  location: string;
  url: string;
  fingerprint: string;
  first_seen: string;
  /** Listing date from LinkedIn (YYYY-MM-DD). */
  listed?: string;
  /** Resume key of the search that found it. */
  resume?: string;
  /** Why it was dropped before scoring (excluded company, repost, ...). */
  skipped?: string;
  score?: number;
  decision?: "apply" | "skip";
  why?: string;
  best_resume?: string;
  alerted_at?: string;
  /** Failed detail fetches or scoring calls; given up after 3. */
  failures?: number;
}

const KEEP_DAYS = 45;
const REPOST_DAYS = 14;

export class Store {
  jobs: Record<string, SeenJob> = {};

  private file: string;

  /** Dry runs use their own file so they never stop real alerts from going out. */
  constructor(dryRun = false) {
    this.file = path.resolve(dryRun ? "data/seen.dry-run.json" : "data/seen.json");
    if (fs.existsSync(this.file)) this.jobs = JSON.parse(fs.readFileSync(this.file, "utf8")).jobs ?? {};
    this.prune();
  }

  /** Done with this id: scored, skipped, or failed too often. */
  isDone(id: string): boolean {
    const j = this.jobs[id];
    return !!j && (j.score !== undefined || !!j.skipped || (j.failures ?? 0) >= 3);
  }

  /** Found within the last 2 days but not scored or skipped yet. */
  pending(): [string, SeenJob][] {
    const since = Date.now() - 2 * 86400_000;
    return Object.entries(this.jobs).filter(([id, j]) => !this.isDone(id) && Date.parse(j.first_seen) > since);
  }

  /** Same company + title already handled recently under another id (LinkedIn reposts, one role in many cities). */
  isRepost(id: string, fingerprint: string): boolean {
    const since = Date.now() - REPOST_DAYS * 86400_000;
    return Object.entries(this.jobs).some(([other, j]) =>
      other !== id && j.fingerprint === fingerprint && j.score !== undefined && Date.parse(j.first_seen) > since);
  }

  /** Add a job (keeping what is already known about it) and apply `patch`. */
  upsert(id: string, base: Omit<SeenJob, "first_seen">, patch: Partial<SeenJob> = {}) {
    const prev = this.jobs[id] ?? { ...base, first_seen: new Date().toISOString() };
    this.jobs[id] = { ...prev, ...patch };
  }

  /** Update a job already in the store. */
  patch(id: string, patch: Partial<SeenJob>) {
    if (this.jobs[id]) Object.assign(this.jobs[id], patch);
  }

  fail(id: string) {
    const j = this.jobs[id];
    if (j) j.failures = (j.failures ?? 0) + 1;
  }

  prune() {
    const cutoff = Date.now() - KEEP_DAYS * 86400_000;
    for (const [id, j] of Object.entries(this.jobs)) if (Date.parse(j.first_seen) < cutoff) delete this.jobs[id];
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ jobs: this.jobs }, null, 1));
    fs.renameSync(tmp, this.file);
  }
}
