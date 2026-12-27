import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export interface Search {
  keywords: string;
  /** Resume key (in profile.yaml) this search is meant for. */
  resume?: string;
  location?: string;
  /** LinkedIn location id, for places not built into linkedin.ts. */
  geo_id?: string;
  experience_levels?: string[];
  work_modes?: string[];
}

export interface Config {
  scan: {
    interval_minutes: number;
    /** [from, to] hours (0-23) with no scans, e.g. [0, 7] = midnight to 7 am. */
    quiet_hours?: [number, number];
    posted_within_hours: number;
    max_results_per_search: number;
    /** Job pages read and scored per scan; the rest wait for the next scan. Default 40. */
    max_jobs_per_scan?: number;
    request_delay_ms: [number, number];
  };
  match: {
    min_score: number;
    hot_score: number;
    experience_tolerance_years: number;
    default_resume?: string;
    parallel: number;
  };
  filters: {
    exclude_companies: string[];
    exclude_title_keywords: string[];
    /** If set, a title must contain at least one of these words or phrases. */
    include_title_keywords?: string[];
  };
  telegram: { max_single_alerts_per_scan: number };
  llm: { backend: "cli" | "api"; model: string; effort: string };
  /** Generic search: every keyword is searched in every location. */
  search?: {
    keywords: string[];
    locations: string[];
    experience_levels?: string[];
    work_modes?: string[];
  };
  /** Extra one-off searches (optional). */
  searches?: Search[];
}

/** All searches to run: the generic keywords × locations grid, then any extra ones. */
export function allSearches(cfg: Config): Search[] {
  const g = cfg.search;
  const grid = g
    ? g.keywords.flatMap((keywords) => (g.locations?.length ? g.locations : [undefined]).map((location) => ({
        keywords, location, experience_levels: g.experience_levels, work_modes: g.work_modes,
      })))
    : [];
  return [...grid, ...(cfg.searches ?? [])];
}

export interface Profile {
  candidate: Record<string, unknown>;
  /** key -> resume text (loaded from the file named in profile.yaml) */
  resumes: Record<string, string>;
}

function loadYaml<T>(file: string): T {
  const p = path.resolve(file);
  if (!fs.existsSync(p)) {
    throw new Error(`${file} not found. Copy ${file.replace(".yaml", ".example.yaml")} to ${file} and fill it in.`);
  }
  return YAML.parse(fs.readFileSync(p, "utf8")) as T;
}

export function loadConfig(): Config {
  const cfg = loadYaml<Config>("config.yaml");
  if (!allSearches(cfg).length) throw new Error("config.yaml has no `search.keywords` (or `searches`).");
  return cfg;
}

export function loadProfile(): Profile {
  const raw = loadYaml<{ candidate: Record<string, unknown>; resumes: Record<string, { file: string }> }>("profile.yaml");
  const resumes: Record<string, string> = {};
  for (const [key, r] of Object.entries(raw.resumes ?? {})) {
    const p = path.resolve(r.file);
    if (!fs.existsSync(p)) throw new Error(`Resume "${key}" not found at ${p}`);
    resumes[key] = fs.readFileSync(p, "utf8").trim();
  }
  if (!Object.keys(resumes).length) throw new Error("profile.yaml needs at least one entry under `resumes:`.");
  return { candidate: raw.candidate ?? {}, resumes };
}
