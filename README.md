# Job Application Pipeline

This project scrapes job pages, matches them to a resume using Gemini, sends application emails through Gmail, writes one log per company, and displays the work as React Ink stage screens.

## Features

- Scrape a web page with the Firecrawl API and save it as Markdown.
- Compare scraped jobs to a resume and save the top matches as CSV.
- Run the full pipeline with optional scrape/AI reuse, dry-run, and forced-refresh modes.
- Reuse an existing result CSV when it is valid.
- Detect already-sent applications from `log/<company>.txt`.
- Send only unsent emails when the user confirms.
- Never create duplicate company logs.
- Show interactive stage UIs:
  - `[2/4]` match stage
  - `[3/4]` email and log status stage
  - `[4/4]` dashboard stage
- Fall back to plain text when standard input/output are not TTYs.

## Requirements

- Python 3.9+
- Node 20+ for the Ink UIs
- `pypdf` for resume text extraction
- npm for the UI dependencies

## Setup

1. Create a `.env` file in the project root with the required keys:

```env
FIRECRAWL_API_KEY=...
GEMINI_API_KEY=...
GMAIL_USER=...
GMAIL_PASSWORD=...
```

Only the Gmail keys are needed for live sending.

2. Install UI dependencies:

```bash
cd ui
npm install
```

3. Install Python PDF support if needed:

```bash
pip install pypdf
```

## Commands

### Scrape a page

```bash
python scrape.py <link>
```

The scraped Markdown is saved as:

```text
data/<url-slug>.md
```

### Match scraped jobs

```bash
python match_jobs.py
```

This uses:

- `data/realpython-github-io-fake-jobs.md` by default
- `Kavya-Chawande-Resume.pdf` by default
- output: `matched_result.csv` in the project root

Arguments are optional:

```bash
python match_jobs.py [jobs_md] [resume_pdf] [output_csv]
```

### Run the full pipeline

```bash
python pipeline.py <link> [--dry-run] [--refresh]
```

Options:

- `--dry-run`: do not send emails or write logs.
- `--refresh`: force a fresh scrape and Gemini match, ignoring a valid cached result CSV.

The default link is handled by passing a URL, for example:

```bash
python pipeline.py https://realpython.github.io/fake-jobs/
```

When no link is supplied, usage is:

```text
Usage: python pipeline.py <link> [--dry-run] [--refresh]
```

### View result CSVs

```bash
python view_results.py [csv] [--plain]
```

Defaults to `matched_result.csv`.

## Pipeline behavior

### Cache reuse

If `<page-stem>_result.csv` already exists and is valid, the pipeline reuses it.

It then:

- skips scraping and AI matching,
- detects which applications already have logs,
- reuses the existing CSV data,
- shows the 2/4 cached stage and the final 4/4 dashboard.

Use `--refresh` to force a new scrape and Gemini run.

### Email and log status

For each matched job, the pipeline checks:

- whether a log file exists at `log/<company>.txt`
- whether the log’s recipient matches the CSV’s contact email
- the stored `Sent At` timestamp

An application is marked:

- `Sent`
- `Not Sent`
- `Dry Run`
- `Failed`

If any emails are still unsent, the 3/4 stage shows a `y/n` prompt:

- `y`: send only the unsent emails, write/update their logs, then show the updated 3/4 stage.
- `n` or `Esc`: end the pipeline without sending anything.

Logs are keyed by company. Existing logs are not duplicated or overwritten unless a pending send actually writes the log.

### Email content

Every application email is built with:

- `From: Kavya Chawande` (the display name, not the full email id).
- A contact block appended to the email body:

```text
Email: kavyachawande@gmail.com
LinkedIn: linkedin.com/in/kavya-chawande-8b6ba1342
GitHub: github.com/kavvvyaa
```

- The resume `Kavya-Chawande-Resume.pdf` attached as an `application/pdf` attachment.

Sent emails and the per-company logs record the same From name and the attachment.

### Dry run

With `--dry-run`:

- no emails are sent,
- no logs are written,
- jobs are marked as `Dry Run`,
- the dashboard reports the dry-run state.

## Output files

Typical pipeline outputs:

```text
data/<page-slug>.md
<page-stem>_result.csv
log/<company>.txt
```

Result CSV column order:

```text
Rank, Job Title, Company, Location, Date Posted, Match Score (%), Matched Skills, Reason, Contact Details, Draft Mail
```

## Interactive UI timing

In interactive TTY mode:

- The 2/4 and 3/4 screens stay visible for **10 seconds**.
- Press `Enter` to skip the remaining wait on those screens.
- The 3/4 `y/n` prompt stays open until answered.
- A **2-second transition gap** separates the stages.

Environment overrides:

```bash
export PIPELINE_STAGE_PAUSE_MS=10000  # stage screen wait
export PIPELINE_STAGE_GAP_MS=2000     # transition gap
```

When standard input/output are not TTYs, the Python scripts use plain-text fallbacks.

## Project files

```text
scrape.py           scrape a job page with Firecrawl
match_jobs.py       match jobs to the resume with Gemini
pipeline.py         full scrape → match → email → log → dashboard flow
view_results.py     view result CSVs
ui/                 React Ink UI components
data/               scraped Markdown files
log/                per-company email logs
.env                API keys and Gmail credentials
```
