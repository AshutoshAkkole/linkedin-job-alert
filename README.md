# LinkedIn Job Alert

Scans LinkedIn on a schedule (every 2 hours in the daytime with the included timer, or every 30 minutes with `npm start`), scores each new job against your resumes with Claude, and sends the
good matches to you on Telegram with a link to the job.

It is the "alert" sibling of [`job_automation`](../job_automation): that project applies, this one only finds
jobs and tells you about them.

```
every 30 min ─► LinkedIn search (broad titles × locations, newest first, last 24h)
             ─► drop jobs already seen, excluded companies and titles (lead, staff, ...), reposts
             ─► read each new job's description
             ─► Claude Haiku scores it 0-100 against your 5 resume variants and picks the best one
             ─► score ≥ 70 and no real blocker ─► Telegram
```

A Telegram alert looks like this:

```
🔥 87 · Backend Engineer (Go)
🏢 Acme Corp
📍 Pune, Maharashtra, India · 2 hours ago · 31 applicants

💡 Strong Go + Kafka match; 4 years asked, you have 3.7
  • Go microservices and Kafka pipelines match the core work
  • ...
📄 Resume: golang
https://www.linkedin.com/jobs/view/1234567890/
[ Open on LinkedIn ]
```

The best 8 matches of a scan get their own message (🔥 85+ always do). Any others arrive together in one summary message.

## How it reads LinkedIn

It uses LinkedIn's public job pages, the same data a logged-out visitor sees on linkedin.com/jobs.
**No login and no cookies**, so your LinkedIn account is never involved. LinkedIn rate-limits these pages
(HTTP 429). The scanner pauses 3–6 s between requests, backs off when limited, and handles at most 40 new
jobs per scan. Anything left over waits for the next scan.

## Resumes (from Google Drive)

`resumes/*.md` hold the text of your five resumes from the Drive folder **"Claude Created Resumes"**:
`java`, `golang`, `fullstack`, `node` and `forward_deployed`. `profile.yaml` lists them with their Drive file ids,
plus the facts the matcher uses (location, years, notice period, salary). Both are kept out of git.

After you edit a resume in Drive, ask Claude Code *"sync my Drive resumes into linkedin-job-alert"*. You can
also paste the new text into the matching `resumes/*.md` file. The scanner reads the files again on each start.

## Setup

```bash
npm install
cp .env.example .env
```

1. **Create the bot.** In Telegram, open **@BotFather**, send `/newbot`, pick a name, and put the token in
   `.env` as `TELEGRAM_BOT_TOKEN`.
2. **Find your chat id.** Send any message to your new bot, then run `npm run chat-id`. Put the number in `.env`
   as `TELEGRAM_CHAT_ID`.
3. **Check the connection.** Run `npm run test-telegram`. A 👋 message should arrive.
4. **Check the matching.** Run `npm run scan -- --dry-run --limit 5`. It scores 5 jobs and prints them without sending anything.
5. **Start it:** `npm start`. It scans now and then every 30 minutes until you stop it.

Scoring uses your Claude Code login (`claude -p`, as `job_automation` does), so no API key is needed.
Set `llm.backend: api` and `ANTHROPIC_API_KEY` to use the API instead.

### Run it on a schedule in the background

A systemd timer runs one scan every 2 hours from 07:00 to 23:00 (07, 09, … 23), and none between
midnight and 7 am. Change `OnCalendar` in `deploy/linkedin-job-alert.timer` to pick other times.

```bash
mkdir -p ~/.config/systemd/user
cp deploy/linkedin-job-alert.service deploy/linkedin-job-alert.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now linkedin-job-alert.timer
systemctl --user list-timers linkedin-job-alert.timer   # next run
systemctl --user start linkedin-job-alert               # run a scan now
journalctl --user -u linkedin-job-alert -f              # logs
systemctl --user disable --now linkedin-job-alert.timer # stop
```

Runs happen while your laptop is on and you are logged in (`sudo loginctl enable-linger $USER` keeps
them going after you log out). A run missed while the laptop sleeps is skipped, not caught up.

## Commands

| | |
|---|---|
| `npm start` | scan now, then every 30 min, and send matches to Telegram |
| `npm run scan` | one scan, then exit |
| `npm run scan -- --dry-run` | one scan that prints matches instead of sending them (uses its own seen-list) |
| `npm run scan -- --limit 5` | score at most 5 new jobs |
| `npm run chat-id` | find your Telegram chat id |
| `npm run test-telegram` | send a test message |
| `npm run status` | counts for the last 24h and the latest matches sent |

## Tuning (`config.yaml`)

- `search`: broad role titles (`keywords`) × `locations` (`India`, `Pune, Maharashtra, India`, …), plus
  `experience_levels` and `work_modes`. Every keyword is searched in every location, and Claude picks the best
  resume for each job, so searches don't need to name a stack.
- `searches`: optional extra one-off searches for niche titles the broad ones miss.
- `match.min_score` (70): raise it for fewer, better alerts. `match.hot_score` (85) sets the 🔥 marker.
- `filters.include_title_keywords`: a title must contain at least one of these words, or the job is dropped.
- `filters.exclude_title_keywords` / `exclude_companies`: dropped before any LLM call.
- LinkedIn itself applies only date posted (`scan.posted_within_hours`), location and experience level. Its
  public job search ignores title filters, so titles are filtered here, before any LLM call.
- `scan.interval_minutes` (30), `scan.posted_within_hours` (24), `scan.max_jobs_per_scan` (40).

Seen jobs are kept in `data/seen.json` for 45 days, so a job is never sent twice.
