#!/usr/bin/env python3
"""One-command pipeline: scrape a job page, match it to the resume, email matches, and log."""

import csv
import json
import os
import re
import shutil
import smtplib
import ssl
import subprocess
import sys
import tempfile
import textwrap
import time
from datetime import datetime
from email.message import EmailMessage
from email.utils import formatdate
from pathlib import Path

from match_jobs import CSV_COLUMNS, load_env, run_matching
from scrape import normalize_url, url_to_filename

BASE_DIR = Path(__file__).resolve().parent
ENV_FILE = BASE_DIR / ".env"
DATA_DIR = BASE_DIR / "data"
LOG_DIR = BASE_DIR / "log"
RESUME_PDF = BASE_DIR / "Kavya-Chawande-Resume.pdf"
SENDER_NAME = "Kavya Chawande"
SENDER_EMAIL = "kavyachawande@gmail.com"
SENDER_LINKEDIN = "linkedin.com/in/kavya-chawande-8b6ba1342"
SENDER_GITHUB = "github.com/kavvvyaa"
SCRAPE_SCRIPT = BASE_DIR / "scrape.py"
UI_SCRIPT = BASE_DIR / "ui" / "pipeline_ui.js"
UI_MODULES = BASE_DIR / "ui" / "node_modules"

SMTP_HOST = "smtp.gmail.com"
SMTP_PORT = 587
STAGE_GAP_MS_DEFAULT = 2000


def sender_contact_block() -> str:
    """Contact lines for the sender, appended to every application email body."""
    return "\n".join(
        [
            f"Email: {SENDER_EMAIL}",
            f"LinkedIn: {SENDER_LINKEDIN}",
            f"GitHub: {SENDER_GITHUB}",
        ]
    )


def with_sender_contact(body: str) -> str:
    """Append the sender's contact details to the email body (idempotent)."""
    cleaned_lines = [ln for ln in body.split("\n") if ln.strip() != SENDER_EMAIL]
    cleaned = "\n".join(cleaned_lines).strip("\n")
    block = sender_contact_block()
    if block in cleaned:
        return cleaned
    if not cleaned.strip():
        return block
    return f"{cleaned}\n\n{block}"


def parse_draft(raw: str, fallback_title: str = "") -> tuple:
    """Split the CSV 'Subject: ... | Body: ...' value into subject and body."""
    text = str(raw or "").strip()
    match = re.match(r"^Subject:\s*(.*?)\s*\|\s*Body:\s*([\s\S]*)$", text, re.IGNORECASE)
    if match:
        subject, body = match.group(1).strip(), match.group(2).strip()
    else:
        subject = f"Application for {fallback_title} - Kavya Chawande" if fallback_title else "Job Application - Kavya Chawande"
        body = text
    return subject, with_sender_contact(body)


def company_filename(company: str) -> str:
    """Convert a company name to a stable log filename, e.g. moss_duncan_and_allen.txt."""
    slug = re.sub(r"[^a-z0-9]+", "_", str(company or "").lower()).strip("_")
    slug = slug[:80].strip("_") or "unknown_company"
    return f"{slug}.txt"


def attach_resume(message: EmailMessage) -> None:
    """Attach the resume PDF to the outgoing email."""
    if not RESUME_PDF.is_file():
        raise RuntimeError(f"resume PDF not found: {RESUME_PDF}")
    message.add_attachment(
        RESUME_PDF.read_bytes(),
        maintype="application",
        subtype="pdf",
        filename=RESUME_PDF.name,
    )


def build_email(row: dict, sender: str) -> EmailMessage:
    recipient = (row.get("Contact Details") or "").strip()
    subject, body = parse_draft(row.get("Draft Mail", ""), row.get("Job Title", ""))
    subject = " ".join(subject.split())
    if not body:
        raise RuntimeError("draft email body is empty")

    message = EmailMessage()
    message["From"] = SENDER_NAME
    message["To"] = recipient
    message["Subject"] = subject
    message["Date"] = formatdate(localtime=True)
    message.set_content(body)
    attach_resume(message)
    return message


def send_email(row: dict, sender: str, password: str) -> EmailMessage:
    recipient = (row.get("Contact Details") or "").strip()
    if not recipient:
        raise RuntimeError("no recipient email in Contact Details")
    message = build_email(row, sender)
    context = ssl.create_default_context()
    with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=60) as server:
        server.ehlo()
        server.starttls(context=context)
        server.ehlo()
        server.login(sender, password)
        server.send_message(message)
    return message


def render_log(row: dict, sender: str, sent_at: str) -> str:
    """Build the clean, human-readable log text for one sent email."""
    recipient = (row.get("Contact Details") or "").strip()
    subject, body = parse_draft(row.get("Draft Mail", ""), row.get("Job Title", ""))
    subject = " ".join(subject.split())

    width = 92
    reason_lines = textwrap.wrap(" ".join(str(row.get("Reason", "")).split()), width=width) or ["-"]
    body_lines = []
    for paragraph in body.splitlines():
        cleaned = " ".join(paragraph.split())
        if not cleaned:
            body_lines.append("")
        else:
            body_lines.extend(textwrap.wrap(cleaned, width=width))
    if not body_lines:
        body_lines = ["-"]

    lines = [
        "Mail Sent Log",
        "=============",
        f"Sent At:      {sent_at}",
        f"From:         {SENDER_NAME}",
        f"To:           {recipient}",
        f"Company:      {row.get('Company', '')}",
        f"Role:         {row.get('Job Title', '')}",
        f"Location:     {row.get('Location', '')}",
        f"Match Score:  {row.get('Match Score (%)', '')}%",
        f"Skills:       {row.get('Matched Skills', '')}",
        "",
        "Reason",
        "------",
        *[f"  {line}" for line in reason_lines],
        "",
        "Email",
        "-----",
        f"Subject: {subject}",
        f"Attachment: {RESUME_PDF.name} (application/pdf)",
        "",
        "Body:",
        *[f"  {line}" if line else "" for line in body_lines],
        "",
    ]
    return "\n".join(lines)


def write_log(row: dict, sender: str, sent_at: str, log_dir: Path = LOG_DIR) -> Path:
    """Write/overwrite the single log file for this company."""
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / company_filename(row.get("Company", ""))
    with log_path.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(render_log(row, sender, sent_at))
    return log_path


def print_applied(row: dict, log_path: Path, sent_at: str = "") -> None:
    print("\nApplied for the job!")
    print(f"  Company:        {row.get('Company', '')}")
    print(f"  Role:           {row.get('Job Title', '')}")
    print(f"  Location:       {row.get('Location', '')}")
    print(f"  Reason:         {row.get('Reason', '')}")
    print(f"  Match Score:    {row.get('Match Score (%)', '')}%")
    print(f"  Matched Skills: {row.get('Matched Skills', '')}")
    if sent_at:
        print(f"  Sent At:        {sent_at}")
    print(f"  Log File:       {log_path}")


def print_dry_run(row: dict, sender: str) -> None:
    subject, _ = parse_draft(row.get("Draft Mail", ""), row.get("Job Title", ""))
    print("\n[DRY RUN] Would apply for the job (no email sent):")
    print(f"  Company:        {row.get('Company', '')}")
    print(f"  Role:           {row.get('Job Title', '')}")
    print(f"  Location:       {row.get('Location', '')}")
    print(f"  Reason:         {row.get('Reason', '')}")
    print(f"  Match Score:    {row.get('Match Score (%)', '')}%")
    print(f"  Matched Skills: {row.get('Matched Skills', '')}")
    print(f"  To:             {row.get('Contact Details', '')}")
    print(f"  From:           {SENDER_NAME}")
    if RESUME_PDF.is_file():
        print(f"  Attachment:    {RESUME_PDF.name} (application/pdf)")
    print(f"  Subject:        {subject}")


def can_use_ink_ui() -> bool:
    if not (sys.stdout.isatty() and sys.stdin.isatty()):
        return False
    return bool(shutil.which("node") and UI_SCRIPT.is_file() and UI_MODULES.is_dir())


def stage_gap_seconds() -> float:
    """Pause between stages so the user can read each step's output."""
    raw = os.environ.get("PIPELINE_STAGE_GAP_MS", str(STAGE_GAP_MS_DEFAULT))
    try:
        milliseconds = float(raw)
    except (TypeError, ValueError):
        milliseconds = float(STAGE_GAP_MS_DEFAULT)
    return max(0.0, milliseconds / 1000.0)


def wait_stage_gap(enabled: bool) -> float:
    """Sleep for the stage transition gap; return seconds spent (for duration math)."""
    if not enabled:
        return 0.0
    seconds = stage_gap_seconds()
    if seconds <= 0:
        return 0.0
    time.sleep(seconds)
    return seconds


def relative_log_path(log_path: str) -> str:
    if not log_path:
        return ""
    try:
        return str(Path(log_path).relative_to(BASE_DIR))
    except ValueError:
        return log_path


def normalize_key(value) -> str:
    return " ".join(str(value or "").split()).casefold()


def load_cached_results(result_csv: Path):
    """Return rows from an existing valid result CSV, or None if a fresh run is needed."""
    if not result_csv.is_file():
        return None
    try:
        with result_csv.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            fieldnames = reader.fieldnames or []
            if any(column not in fieldnames for column in CSV_COLUMNS):
                return None
            rows = []
            for raw in reader:
                if not raw or not any(str(value or "").strip() for value in raw.values()):
                    continue
                if not (raw.get("Job Title") or "").strip() or not (raw.get("Company") or "").strip():
                    continue
                rows.append({key: (raw.get(key) or "") for key in CSV_COLUMNS})
    except (OSError, csv.Error, UnicodeDecodeError):
        return None
    return rows or None


def read_log_info(log_path: Path):
    """Read the header fields from a per-company mail log file."""
    try:
        text = log_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    info = {}
    for key, label in (("sent_at", "Sent At"), ("to", "To"), ("company", "Company"), ("role", "Role")):
        match = re.search(rf"^{label}:\s*(.+?)\s*$", text, flags=re.MULTILINE)
        if match:
            info[key] = match.group(1).strip()
    return info if info.get("sent_at") else None


def existing_sent_info(row: dict):
    """Return {sentAt, logPath} when this row's email was already sent and logged."""
    log_path = LOG_DIR / company_filename(row.get("Company", ""))
    info = read_log_info(log_path)
    if not info:
        return None
    if normalize_key(info.get("to")) != normalize_key(row.get("Contact Details")):
        return None
    if normalize_key(info.get("company")) != normalize_key(row.get("Company")):
        return None
    return {"sentAt": info["sent_at"], "logPath": str(log_path)}


def prepare_entries(rows: list) -> list:
    entries = []
    for row in rows:
        subject, body = parse_draft(row.get("Draft Mail", ""), row.get("Job Title", ""))
        sent = existing_sent_info(row)
        entries.append(
            {
                "row": row,
                "status": "Sent" if sent else "Not Sent",
                "sentAt": sent["sentAt"] if sent else "",
                "logPath": sent["logPath"] if sent else "",
                "error": "",
                "subject": subject,
                "body": body,
            }
        )
    return entries


def app_to_ui(entry: dict, index: int) -> dict:
    row = entry["row"]
    return {
        "rank": row.get("Rank") or index,
        "jobTitle": row.get("Job Title", ""),
        "company": row.get("Company", ""),
        "location": row.get("Location", ""),
        "datePosted": row.get("Date Posted", ""),
        "matchScore": row.get("Match Score (%)", ""),
        "matchedSkills": row.get("Matched Skills", ""),
        "reason": row.get("Reason", ""),
        "contact": row.get("Contact Details", ""),
        "subject": entry["subject"],
        "body": entry["body"],
        "status": entry["status"],
        "sentAt": entry.get("sentAt", ""),
        "logPath": relative_log_path(entry.get("logPath", "")),
        "error": entry.get("error", ""),
    }


def summarize_scores(rows: list) -> int:
    scores = []
    for row in rows:
        try:
            scores.append(float(row.get("Match Score (%)") or 0))
        except (TypeError, ValueError):
            continue
    return int(round(max(scores))) if scores else 0


def build_match_stage_payload(url: str, result_csv: Path, rows: list, cached: bool) -> dict:
    applications = []
    for index, row in enumerate(rows, start=1):
        applications.append(
            {
                "rank": row.get("Rank") or index,
                "jobTitle": row.get("Job Title", ""),
                "company": row.get("Company", ""),
                "location": row.get("Location", ""),
                "matchScore": row.get("Match Score (%)", ""),
                "reason": row.get("Reason", ""),
                "contact": row.get("Contact Details", ""),
            }
        )
    return {
        "view": "match",
        "url": url,
        "resultCsv": relative_log_path(str(result_csv)),
        "aiSource": "cached" if cached else "fresh",
        "applications": applications,
        "summary": {"matched": len(rows), "topScore": summarize_scores(rows)},
    }


def build_email_stage_payload(
    url: str,
    dry_run: bool,
    entries: list,
    *,
    prompt: bool = False,
) -> dict:
    sent_count = sum(1 for entry in entries if entry["status"] == "Sent")
    failed_count = sum(1 for entry in entries if entry["status"] == "Failed")
    pending_count = sum(1 for entry in entries if entry["status"] == "Not Sent")
    dry_count = sum(1 for entry in entries if entry["status"] == "Dry Run")
    return {
        "view": "email",
        "url": url,
        "mode": "dry-run" if dry_run else "live",
        "prompt": bool(prompt),
        "applications": [app_to_ui(entry, index) for index, entry in enumerate(entries, 1)],
        "summary": {
            "total": len(entries),
            "sent": sent_count,
            "pending": pending_count,
            "failed": failed_count,
            "prepared": dry_count,
        },
    }


def build_ui_meta(
    *,
    url: str,
    md_path: Path,
    chars: int,
    result_csv: Path,
    dry_run: bool,
    duration: float,
    entries: list,
    ai_source: str = "fresh",
) -> dict:
    applications = [
        app_to_ui(entry, index) for index, entry in enumerate(entries, start=1)
    ]

    sent_count = sum(1 for entry in entries if entry["status"] == "Sent")
    dry_count = sum(1 for entry in entries if entry["status"] == "Dry Run")
    failed_count = sum(1 for entry in entries if entry["status"] == "Failed")
    pending_count = sum(1 for entry in entries if entry["status"] == "Not Sent")
    logged_count = sum(1 for entry in entries if entry["logPath"])

    top_score = summarize_scores([entry["row"] for entry in entries])
    ai_label = "cached" if ai_source == "cached" else "fresh"
    cached = ai_source == "cached"

    if dry_run:
        email_step = {"label": "Email", "detail": f"{dry_count} prepared", "status": "warn"}
        log_step = {"label": "Log", "detail": "dry run · skipped", "status": "skip"}
    else:
        email_parts = [f"{sent_count} sent"]
        if pending_count:
            email_parts.append(f"{pending_count} pending")
        if failed_count:
            email_parts.append(f"{failed_count} failed")
        email_step = {
            "label": "Email",
            "detail": " · ".join(email_parts),
            "status": "warn" if (failed_count or pending_count) else "done",
        }
        log_step = {
            "label": "Log",
            "detail": f"{logged_count} saved" if logged_count else "none",
            "status": "done" if logged_count else "skip",
        }

    return {
        "view": "dashboard",
        "url": url,
        "markdownPath": str(md_path),
        "chars": chars,
        "resultCsv": str(result_csv),
        "mode": "dry-run" if dry_run else "live",
        "aiSource": ai_source,
        "durationSeconds": round(duration, 1),
        "steps": [
            {
                "label": "Scrape",
                "detail": "skipped · cached" if cached else f"{chars:,} chars",
                "status": "skip" if cached else "done",
            },
            {
                "label": "AI Match",
                "detail": f"{len(entries)} jobs · {ai_label}",
                "status": "done",
            },
            email_step,
            log_step,
        ],
        "applications": applications,
        "summary": {
            "matched": len(entries),
            "sent": sent_count,
            "prepared": dry_count,
            "failed": failed_count,
            "topScore": top_score,
        },
    }


def show_pipeline_ui(meta: dict):
    """Run one Ink view. Returns the process exit code, or None if Node could not start."""
    node = shutil.which("node")
    if not node or not UI_SCRIPT.is_file() or not UI_MODULES.is_dir():
        return None
    env = dict(os.environ)
    env["PIPELINE_RESULT"] = json.dumps(meta, ensure_ascii=True)
    try:
        completed = subprocess.run(
            [node, str(UI_SCRIPT)],
            cwd=str(UI_SCRIPT.parent),
            env=env,
        )
    except OSError:
        return None
    return completed.returncode


def run_stage_ui(payload: dict) -> tuple:
    """Render an auto-continuing Ink stage; return (ok, elapsed_seconds)."""
    started = time.monotonic()
    code = show_pipeline_ui(payload)
    elapsed = time.monotonic() - started
    return code == 0, elapsed


def prompt_send_emails(payload: dict):
    """Show the 3/4 y/n prompt. Returns (decision, elapsed); decision is None on UI failure."""
    fd, decision_path = tempfile.mkstemp(prefix="pipeline_decision_", suffix=".txt")
    os.close(fd)
    try:
        os.unlink(decision_path)
    except OSError:
        pass

    started = time.monotonic()
    try:
        code = show_pipeline_ui(dict(payload, decisionFile=decision_path))
        elapsed = time.monotonic() - started
        if code is None:
            return None, elapsed
        try:
            decision = Path(decision_path).read_text(encoding="utf-8").strip().lower()
        except OSError:
            decision = ""
        if decision in ("yes", "no"):
            return decision == "yes", elapsed
        if code != 0:
            return None, elapsed
        return False, elapsed
    finally:
        try:
            Path(decision_path).unlink(missing_ok=True)
        except OSError:
            pass


def ask_plain_send(pending_count: int) -> bool:
    try:
        answer = input(
            f"\n{pending_count} email(s) have not been sent yet. Send them now? [y/N]: "
        )
    except (EOFError, KeyboardInterrupt):
        print()
        return False
    return answer.strip().lower() in ("y", "yes")


def print_email_status(entries: list, heading: bool = True) -> None:
    if heading:
        print("\nEmail & log status:")
    for entry in entries:
        row = entry["row"]
        label = f"{row.get('Job Title', '')} at {row.get('Company', '')}"
        if entry["status"] == "Sent":
            print(f"  [SENT] {label}")
            print(f"         Sent At: {entry['sentAt']}")
            print(f"         To:      {row.get('Contact Details', '')}")
            print(f"         Log:     {relative_log_path(entry['logPath'])}")
        elif entry["status"] == "Failed":
            print(f"  [FAILED] {label}: {entry['error']}")
        else:
            print(f"  [NOT SENT] {label} — To: {row.get('Contact Details', '')}")


def send_pending_entries(entries: list, sender: str, password: str, announce: bool = True) -> None:
    pending = [entry for entry in entries if entry["status"] == "Not Sent"]
    total = len(pending)
    for number, entry in enumerate(pending, start=1):
        row = entry["row"]
        title = f"{row.get('Job Title', '')} at {row.get('Company', '')}"
        if announce:
            print(f"  Sending {number}/{total}: {title} ...")
        try:
            send_email(row, sender, password)
        except Exception as exc:  # noqa: BLE001 - report SMTP failures per job and continue
            entry["status"] = "Failed"
            entry["error"] = str(exc)
            print(f"    Failed: {exc}", file=sys.stderr)
            continue
        sent_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        log_path = write_log(row, sender, sent_at)
        entry["status"] = "Sent"
        entry["sentAt"] = sent_at
        entry["logPath"] = str(log_path)
        if announce:
            print(f"    Sent at {sent_at} · logged {relative_log_path(str(log_path))}")


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)

    args = sys.argv[1:]
    dry_run = "--dry-run" in args
    refresh = "--refresh" in args
    positional = [arg for arg in args if arg not in ("--dry-run", "--refresh")]
    if len(positional) != 1:
        print("Usage: python pipeline.py <link> [--dry-run] [--refresh]", file=sys.stderr)
        return 1

    try:
        url = normalize_url(positional[0])
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    env = load_env(ENV_FILE)
    sender = (env.get("GMAIL_USER") or os.environ.get("GMAIL_USER") or "").strip()
    password = env.get("GMAIL_PASSWORD") or os.environ.get("GMAIL_PASSWORD") or ""
    if not dry_run and (not sender or not password):
        print("Error: GMAIL_USER and GMAIL_PASSWORD are required in .env for live sending.", file=sys.stderr)
        return 1

    started_at = time.monotonic()
    ui_available = can_use_ink_ui()
    ui_pause_total = 0.0
    md_path = DATA_DIR / url_to_filename(url)
    result_csv = BASE_DIR / f"{md_path.stem}_result.csv"

    if ui_available:
        print(f"Starting job application pipeline for {url} ...")
        ui_pause_total += wait_stage_gap(True)

    rows = None if refresh else load_cached_results(result_csv)
    cached = rows is not None
    if cached:
        chars = (
            len(md_path.read_text(encoding="utf-8", errors="replace"))
            if md_path.is_file()
            else 0
        )
        print("[1/4] Scrape skipped — existing result found for this page.")
        ui_pause_total += wait_stage_gap(ui_available)
        print(f"[2/4] AI comparison already done — reusing {len(rows)} match(es) from {result_csv.name}")
    else:
        print(f"[1/4] Scraping {url} ...")
        completed = subprocess.run([sys.executable, str(SCRAPE_SCRIPT), url])
        if completed.returncode != 0:
            print("Error: scraping failed; pipeline stopped.", file=sys.stderr)
            return completed.returncode or 1
        if not md_path.is_file():
            print(f"Error: scraped markdown not found: {md_path}", file=sys.stderr)
            return 1
        chars = len(md_path.read_text(encoding="utf-8", errors="replace"))
        ui_pause_total += wait_stage_gap(ui_available)
        print("\n[2/4] Matching scraped jobs against resume with AI ...")
        try:
            rows = run_matching(md_path, RESUME_PDF, result_csv)
        except RuntimeError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1
        print(f"Saved {len(rows)} matches to {result_csv}")

    ui_pause_total += wait_stage_gap(ui_available)
    if ui_available:
        ok, pause = run_stage_ui(build_match_stage_payload(url, result_csv, rows, cached))
        ui_pause_total += pause
        if not ok:
            ui_available = False
    if not ui_available:
        print("\nMatched jobs:")
        for index, row in enumerate(rows, start=1):
            print(
                f"  {row.get('Rank') or index}. {row.get('Job Title', '')} at "
                f"{row.get('Company', '')} — {row.get('Match Score (%)', '')}%"
            )
            print(f"     Reason: {row.get('Reason', '')}")

    print(f"\n[3/4] Checking email & log status for {len(rows)} application(s) ...")
    ui_pause_total += wait_stage_gap(ui_available)
    if dry_run:
        entries = []
        for row in rows:
            subject, body = parse_draft(row.get("Draft Mail", ""), row.get("Job Title", ""))
            entries.append(
                {
                    "row": row,
                    "status": "Dry Run",
                    "sentAt": "",
                    "logPath": "",
                    "error": "",
                    "subject": subject,
                    "body": body,
                }
            )
        if ui_available:
            ok, pause = run_stage_ui(build_email_stage_payload(url, True, entries))
            ui_pause_total += pause
            if not ok:
                for entry in entries:
                    print_dry_run(entry["row"], sender)
        else:
            for entry in entries:
                print_dry_run(entry["row"], sender)
    else:
        entries = prepare_entries(rows)
        pending = [entry for entry in entries if entry["status"] == "Not Sent"]
        pending_count = len(pending)
        if pending_count:
            proceed = False
            if ui_available:
                decision, pause = prompt_send_emails(
                    build_email_stage_payload(url, False, entries, prompt=True)
                )
                ui_pause_total += pause
                if decision is None:
                    ui_available = False
                else:
                    proceed = decision
                    if not proceed:
                        print(f"\nCancelled — {pending_count} unsent email(s) were not sent. Pipeline ended.")
                        return 0
            if not ui_available:
                print_email_status(entries)
                proceed = ask_plain_send(pending_count)
                if not proceed:
                    print("Cancelled — no emails were sent.")
                    return 0

            pending_ids = {id(entry) for entry in pending}
            send_pending_entries(entries, sender, password, announce=ui_available)
            if ui_available:
                ok, pause = run_stage_ui(build_email_stage_payload(url, False, entries))
                ui_pause_total += pause
                if not ok:
                    for entry in entries:
                        if id(entry) not in pending_ids:
                            continue
                        if entry["status"] == "Sent":
                            print_applied(entry["row"], Path(entry["logPath"]), entry["sentAt"])
                        elif entry["status"] == "Failed":
                            print(
                                f"\nFailed to apply for {entry['row'].get('Job Title', '')} at "
                                f"{entry['row'].get('Company', '')}: {entry['error']}",
                                file=sys.stderr,
                            )
            else:
                for entry in entries:
                    if id(entry) not in pending_ids:
                        continue
                    if entry["status"] == "Sent":
                        print_applied(entry["row"], Path(entry["logPath"]), entry["sentAt"])
        else:
            if ui_available:
                ok, pause = run_stage_ui(build_email_stage_payload(url, False, entries))
                ui_pause_total += pause
                if not ok:
                    print_email_status(entries)
            else:
                print("\nAll application emails were already sent and logged:")
                print_email_status(entries, heading=False)

    sent_count = sum(1 for entry in entries if entry["status"] == "Sent")
    dry_count = sum(1 for entry in entries if entry["status"] == "Dry Run")
    failed_count = sum(1 for entry in entries if entry["status"] == "Failed")
    duration = max(0.0, time.monotonic() - started_at - ui_pause_total)

    if ui_available:
        print("\n[4/4] Opening pipeline dashboard ...")
        ui_pause_total += wait_stage_gap(True)
        meta = build_ui_meta(
            url=url,
            md_path=md_path,
            chars=chars,
            result_csv=result_csv,
            dry_run=dry_run,
            duration=duration,
            entries=entries,
            ai_source="cached" if cached else "fresh",
        )
        code = show_pipeline_ui(meta)
        if code != 0:
            for entry in entries:
                if entry["status"] == "Sent":
                    print_applied(entry["row"], Path(entry["logPath"]), entry["sentAt"])
                elif entry["status"] == "Dry Run":
                    print_dry_run(entry["row"], sender)
                elif entry["status"] == "Failed":
                    print(
                        f"\nFailed to apply for {entry['row'].get('Job Title', '')} at "
                        f"{entry['row'].get('Company', '')}: {entry['error']}",
                        file=sys.stderr,
                    )
            print(
                f"\n[4/4] Pipeline finished: {dry_count if dry_run else sent_count} of {len(rows)} "
                f"application(s) {'prepared (dry run)' if dry_run else 'sent'}."
            )
    else:
        print(
            f"\n[4/4] Pipeline finished: {dry_count if dry_run else sent_count} of {len(rows)} "
            f"application(s) {'prepared (dry run)' if dry_run else 'sent'}."
        )

    if failed_count:
        print(f"{failed_count} email(s) failed to send.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
