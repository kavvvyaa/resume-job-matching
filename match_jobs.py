#!/usr/bin/env python3
"""Compare scraped fake jobs with a resume PDF using Gemini and save the top 3 matches."""

import csv
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

from pypdf import PdfReader

BASE_DIR = Path(__file__).resolve().parent
ENV_FILE = BASE_DIR / ".env"
DEFAULT_JOBS = BASE_DIR / "data" / "realpython-github-io-fake-jobs.md"
DEFAULT_RESUME = BASE_DIR / "Kavya-Chawande-Resume.pdf"
DEFAULT_OUTPUT = BASE_DIR / "matched_result.csv"

GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-3.8-flash",
]
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

CONTACT_EMAILS = [
    "arpitamall587@gmail.com",
    "kavyachawande10@gmail.com",
    "kavyachawande@sspubhilai.com",
]

RESPONSE_SCHEMA = {
    "type": "ARRAY",
    "items": {
        "type": "OBJECT",
        "properties": {
            "index": {"type": "INTEGER"},
            "match_score": {"type": "INTEGER"},
            "matched_skills": {"type": "ARRAY", "items": {"type": "STRING"}},
            "reason": {"type": "STRING"},
            "draft_subject": {"type": "STRING"},
            "draft_body": {"type": "STRING"},
        },
        "required": [
            "index",
            "match_score",
            "matched_skills",
            "reason",
            "draft_subject",
            "draft_body",
        ],
    },
}

CSV_COLUMNS = [
    "Rank",
    "Job Title",
    "Company",
    "Location",
    "Date Posted",
    "Match Score (%)",
    "Matched Skills",
    "Reason",
    "Contact Details",
    "Draft Mail",
]


def load_env(path: Path) -> dict:
    """Parse a simple KEY=VALUE .env file without external dependencies."""
    values = {}
    if not path.is_file():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key.strip()] = value
    return values


def extract_resume_text(pdf_path: Path) -> str:
    reader = PdfReader(str(pdf_path))
    text = "\n".join((page.extract_text() or "") for page in reader.pages).strip()
    if not text:
        raise RuntimeError(f"Could not extract any text from {pdf_path}")
    return text


def parse_jobs(markdown: str) -> list:
    """Parse jobs from Firecrawl markdown: ## title, ### company, then location/date lines."""
    jobs = []
    current = None
    for raw_line in markdown.splitlines():
        line = raw_line.strip()
        if line.startswith("## "):
            if current:
                jobs.append(current)
            current = {"title": line[3:].strip(), "company": "", "extras": []}
        elif line.startswith("### "):
            if current:
                current["company"] = line[4:].strip()
        elif line and current and not line.startswith("!["):
            current["extras"].append(line)
    if current:
        jobs.append(current)

    for job in jobs:
        extras = job.pop("extras")
        job["location"] = extras[0] if len(extras) > 0 else ""
        job["date"] = extras[1] if len(extras) > 1 else ""
    return jobs


def build_prompt(resume_text: str, jobs: list) -> str:
    job_lines = []
    for idx, job in enumerate(jobs):
        job_lines.append(
            f"[{idx}] {job['title']} @ {job['company']} ({job['location']})"
        )

    return (
        "You are a career matching assistant. Compare the candidate's resume with the "
        "job postings below and pick the TOP 3 best matches.\n\n"
        "Candidate resume:\n"
        f"{resume_text}\n\n"
        "Job postings:\n"
        + "\n".join(job_lines)
        + "\n\nReturn ONLY a JSON array of exactly 3 objects, best match first. "
        "Each object must have: index (integer, the job number in brackets), "
        "match_score (integer 0-100), matched_skills (array of short strings), "
        "reason (one clear, specific sentence of about 20-30 words explaining why the job "
        "fits: name the key matching skills and the relevant project or experience from the "
        "resume; avoid generic filler), "
        "draft_subject (a concise professional email subject line for applying to that job), "
        "draft_body (a complete, professional plain-text application email of about 170-220 "
        "words from Kavya Chawande to the hiring manager, tailored to that job. Use real "
        "line breaks and blank lines between paragraphs: start with 'Dear Hiring Manager,', "
        "then an opening paragraph naming the role and company, then 1-2 body paragraphs "
        "connecting her specific skills and resume projects to the role, then a closing "
        "paragraph thanking the hiring manager and expressing interest in an interview, "
        "and end with the sign-off 'Sincerely,' followed by 'Kavya Chawande' and "
        "'kavyachawande@gmail.com' on separate lines. No markdown and no placeholders). "
        "Scores must be realistic and differentiated between the three jobs."
    )


def call_gemini(prompt: str, api_key: str) -> list:
    payload = json.dumps(
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 0.2,
                "responseMimeType": "application/json",
                "responseSchema": RESPONSE_SCHEMA,
            },
        }
    ).encode("utf-8")

    last_error = None
    for model in GEMINI_MODELS:
        request = urllib.request.Request(
            GEMINI_URL.format(model=model),
            data=payload,
            headers={
                "x-goog-api-key": api_key,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                body = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:500]
            last_error = RuntimeError(f"Gemini API error for {model} (HTTP {exc.code}): {detail}")
            if exc.code in (404, 429, 500, 502, 503, 504):
                continue
            raise last_error from exc
        except urllib.error.URLError as exc:
            last_error = RuntimeError(f"Could not reach Gemini API ({model}): {exc.reason}")
            continue
        except TimeoutError:
            last_error = RuntimeError(f"Gemini API request timed out for {model}.")
            continue

        try:
            result = json.loads(body)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Invalid JSON from Gemini API: {body[:300]}") from exc

        candidates = result.get("candidates") or []
        if not candidates:
            raise RuntimeError(f"Gemini API returned no candidates: {result}")
        parts = (candidates[0].get("content") or {}).get("parts") or []
        text = "".join(part.get("text", "") for part in parts).strip()
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.IGNORECASE)

        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Gemini did not return valid JSON: {text[:300]}") from exc
        if not isinstance(parsed, list):
            raise RuntimeError(f"Expected a JSON array from Gemini, got: {type(parsed).__name__}")
        return parsed

    raise last_error or RuntimeError("All Gemini models failed.")


def write_csv(rows: list, output_path: Path) -> None:
    """Write rows as a standard CSV (UTF-8 BOM so Excel reads it cleanly)."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(
            handle,
            fieldnames=CSV_COLUMNS,
            quoting=csv.QUOTE_MINIMAL,
            extrasaction="ignore",
        )
        writer.writeheader()
        writer.writerows(rows)


def normalize_reason(raw) -> str:
    return " ".join(str(raw or "").split())


def normalize_draft_body(raw) -> str:
    """Keep the email's paragraph structure while cleaning whitespace."""
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n").replace("\\n", "\n")
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in text.split("\n")]
    cleaned = []
    for line in lines:
        if line == "" and (not cleaned or cleaned[-1] == ""):
            continue
        cleaned.append(line)
    while cleaned and cleaned[0] == "":
        cleaned.pop(0)
    while cleaned and cleaned[-1] == "":
        cleaned.pop()
    return "\n".join(cleaned)


def run_matching(
    jobs_path: Path,
    resume_path: Path,
    output_path: Path,
    api_key: str | None = None,
) -> list:
    """Match jobs in a scraped markdown page against the resume and write the CSV."""
    jobs_path = Path(jobs_path)
    resume_path = Path(resume_path)
    output_path = Path(output_path)

    for path, label in ((jobs_path, "jobs file"), (resume_path, "resume PDF")):
        if not path.is_file():
            raise RuntimeError(f"{label} not found: {path}")

    if not api_key:
        env = load_env(ENV_FILE)
        api_key = env.get("GEMINI_API_KEY") or os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise RuntimeError(f"GEMINI_API_KEY not found in {ENV_FILE} or environment.")

    resume_text = extract_resume_text(resume_path)
    jobs = parse_jobs(jobs_path.read_text(encoding="utf-8", errors="replace"))
    if not jobs:
        raise RuntimeError(f"no job listings found in {jobs_path}")

    matches = call_gemini(build_prompt(resume_text, jobs), api_key)

    rows = []
    for match in matches[:3]:
        try:
            idx = int(match.get("index", -1))
        except (TypeError, ValueError):
            idx = -1
        if not 0 <= idx < len(jobs):
            continue
        job = jobs[idx]
        skills = match.get("matched_skills") or []
        if isinstance(skills, list):
            skills = " | ".join(str(skill).strip() for skill in skills if str(skill).strip())
        rank = len(rows) + 1
        email = CONTACT_EMAILS[rank - 1] if rank <= len(CONTACT_EMAILS) else ""
        subject = " ".join(str(match.get("draft_subject", "")).split())
        body = normalize_draft_body(match.get("draft_body", ""))
        draft_mail = f"Subject: {subject} | Body: {body}"
        rows.append(
            {
                "Rank": rank,
                "Job Title": job["title"],
                "Company": job["company"],
                "Location": job["location"],
                "Date Posted": job["date"],
                "Match Score (%)": match.get("match_score", ""),
                "Matched Skills": skills,
                "Reason": normalize_reason(match.get("reason", "")),
                "Contact Details": email,
                "Draft Mail": draft_mail,
            }
        )

    if not rows:
        raise RuntimeError("Gemini returned no valid job matches.")

    write_csv(rows, output_path)
    return rows


def main() -> int:
    args = sys.argv[1:]
    if len(args) > 3:
        print("Usage: python match_jobs.py [jobs_md] [resume_pdf] [output_csv]", file=sys.stderr)
        return 1

    jobs_path = Path(args[0]) if len(args) >= 1 else DEFAULT_JOBS
    resume_path = Path(args[1]) if len(args) >= 2 else DEFAULT_RESUME
    output_path = Path(args[2]) if len(args) >= 3 else DEFAULT_OUTPUT

    try:
        rows = run_matching(jobs_path, resume_path, output_path)
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(f"Saved top {len(rows)} matches to {output_path}")
    for row in rows:
        print(f"  {row['Rank']}. {row['Job Title']} at {row['Company']} ({row['Match Score (%)']}%)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
