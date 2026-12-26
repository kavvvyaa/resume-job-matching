#!/usr/bin/env python3
"""Scrape every link in link.txt, pick 3 facts per page, and save results to alarm_result.csv.

Reuses the scrape-test logic from the parent folder (scrape.py / Firecrawl API).
Usage:
    python alarm.py                # single run
    python alarm.py --repeat 5     # run now, then every 5 minutes (also accepts --repeat 5m)
"""

import argparse
import csv
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

import schedule

ALARM_DIR = Path(__file__).resolve().parent
PROJECT_DIR = ALARM_DIR.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from scrape import load_env, normalize_url, scrape, url_to_filename  # noqa: E402

ENV_FILE = PROJECT_DIR / ".env"
SCRAPED_DIR = ALARM_DIR / "scraped"
RESULT_CSV = ALARM_DIR / "alarm_result.csv"
UI_DIR = ALARM_DIR / "ui"
UI_SCRIPT = UI_DIR / "alarm_ui.js"
UI_MODULES = UI_DIR / "node_modules"

ASSEMBLY_MS = 3000

CSV_COLUMNS = [
    "Run At",
    "Link",
    "Topic",
    "Status",
    "Chars",
    "Markdown File",
    "Fact 1",
    "Fact 2",
    "Fact 3",
    "Error",
]

GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-3.8-flash",
]
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

FACTS_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "facts": {
            "type": "ARRAY",
            "items": {"type": "STRING"},
        }
    },
    "required": ["facts"],
}

MAX_CONTENT_CHARS = 12000


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        return max(0, int(float(str(raw).strip())))
    except ValueError:
        return default


def stage_pause_ms() -> int:
    return env_int("ALARM_STAGE_PAUSE_MS", 1500)


def link_pause_ms() -> int:
    return env_int("ALARM_LINK_PAUSE_MS", 3000)


def final_pause_ms() -> int:
    return env_int("ALARM_FINAL_PAUSE_MS", 8000)


def pace(minimum_ms: int, since: float) -> None:
    """Sleep so at least `minimum_ms` elapsed since the `since` monotonic timestamp."""
    if minimum_ms <= 0:
        return
    remaining = minimum_ms / 1000.0 - (time.monotonic() - since)
    if remaining > 0:
        time.sleep(remaining)


class AlarmUI:
    """Connect alarm.py to the React Ink UI via a JSONL event file."""

    def __init__(self, node_path: str):
        fd, event_path = tempfile.mkstemp(prefix="alarm_ui_events_", suffix=".jsonl")
        os.close(fd)
        self.event_path = event_path
        self.node_path = node_path
        self.process = None
        self._closed = False

    def start(self) -> None:
        env = dict(os.environ)
        env["ALARM_UI_EVENTS"] = self.event_path
        self.process = subprocess.Popen(
            [self.node_path, str(UI_SCRIPT)],
            cwd=str(UI_DIR),
            env=env,
        )

    def emit(self, event_type: str, **payload) -> None:
        if self._closed:
            return
        event = {"type": event_type}
        event.update(payload)
        try:
            with open(self.event_path, "a", encoding="utf-8", newline="\n") as handle:
                handle.write(json.dumps(event, ensure_ascii=False) + "\n")
                handle.flush()
        except OSError:
            pass

    def alive(self) -> bool:
        return self.process is not None and self.process.poll() is None

    def wait(self) -> None:
        if self.process is not None:
            try:
                self.process.wait()
            except KeyboardInterrupt:
                pass

    def close(self) -> None:
        if self._closed:
            return
        self.emit("shutdown")
        self._closed = True
        if self.process is not None and self.process.poll() is None:
            try:
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:
                    self.process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    self.process.kill()
        try:
            os.unlink(self.event_path)
        except OSError:
            pass


def can_use_ui() -> bool:
    if os.environ.get("ALARM_PLAIN") == "1":
        return False
    forced = os.environ.get("ALARM_UI") == "1"
    if not forced and not (sys.stdout.isatty() and sys.stdin.isatty()):
        return False
    node = shutil.which("node")
    return bool(node and UI_SCRIPT.is_file() and UI_MODULES.is_dir())


def start_ui():
    if not can_use_ui():
        return None
    ui = AlarmUI(shutil.which("node"))
    try:
        ui.start()
    except OSError:
        ui.close()
        return None
    return ui


def find_link_file():
    """Locate link.txt in the alarm folder, current directory, or project root."""
    candidates = [
        ALARM_DIR / "link.txt",
        Path.cwd() / "link.txt",
        PROJECT_DIR / "link.txt",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def read_links(path: Path) -> list:
    """Read one link per line, skipping blanks and # comments."""
    links = []
    seen = set()
    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line in seen:
            continue
        seen.add(line)
        links.append(line)
    return links


def extract_topic(markdown: str, url: str) -> str:
    """Get the page subject from the first Markdown heading, else from the URL."""
    for raw_line in markdown.splitlines():
        line = raw_line.strip()
        if line.startswith("# "):
            title = line[2:].strip().strip("#").strip()
            if title:
                return title
    parsed = urllib.parse.urlparse(url)
    segment = urllib.parse.unquote(parsed.path.rstrip("/").split("/")[-1])
    topic = segment.replace("_", " ").strip()
    return topic or parsed.netloc


def normalize_fact(value) -> str:
    return " ".join(str(value or "").split())


def clean_markdown_for_facts(markdown: str) -> str:
    """Turn scraped Markdown into readable article text for fact extraction.

    Removes navigation noise (interlanguage links, infobox/navbox tables, images,
    badges) and Markdown link/emphasis syntax.
    """
    output = []
    for raw_line in markdown.splitlines():
        line = raw_line.strip()
        if not line:
            if output and output[-1] != "":
                output.append("")
            continue
        # Skip the interlanguage link list and its "Edit links" link.
        if line.startswith("- [") and (
            "wikipedia.org/wiki/" in line or "wikidata.org" in line
        ):
            continue
        if "Edit interlanguage links" in line or "sitelinks-wikipedia" in line:
            continue
        # Skip Markdown tables (infoboxes, navboxes, etc.).
        if line.startswith("|"):
            continue
        # Drop image/badge-only lines such as [![Featured article](img)](link).
        without_images = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", line)
        plain = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", without_images).strip()
        if not plain or not re.search(r"[A-Za-z0-9]", plain):
            continue
        if plain.startswith("[") and plain.endswith("]"):
            continue
        # Skip boilerplate lines that add nothing about the subject.
        if plain == "From Wikipedia, the free encyclopedia":
            continue
        if "redirect here" in plain or "For other uses, see" in plain:
            continue
        text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", without_images)
        text = text.replace("**", "").replace("__", "").replace("_", " ")
        text = re.sub(r"\[\d+\]", "", text)
        text = re.sub(r"\\\[[^\]]*\\\]", "", text)
        text = re.sub(r"\s+", " ", text).strip()
        if text:
            output.append(text)
    return "\n".join(output).strip()


def build_facts_prompt(topic: str, content: str) -> str:
    if len(content) > MAX_CONTENT_CHARS:
        content = content[:MAX_CONTENT_CHARS] + "\n...[truncated]..."
    return (
        "You are a fact extraction assistant. The scraped web page below is about: "
        f"{topic}.\n\n"
        f"Pick the 3 most important, interesting facts specifically about {topic} from "
        "the article text below. Each fact must be one short, self-contained sentence "
        "grounded in the article text. Focus on the subject itself (what it is, what it "
        "does, key numbers, records, characteristics), not on the website, other "
        'languages, links, or metadata. Return ONLY JSON of the form '
        '{"facts": ["fact 1", "fact 2", "fact 3"]}.\n\n'
        f"Article text:\n{content}"
    )


def call_gemini_facts(prompt: str, api_key: str) -> list:
    payload = json.dumps(
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 0.2,
                "responseMimeType": "application/json",
                "responseSchema": FACTS_SCHEMA,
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
            last_error = RuntimeError(
                f"Gemini API error for {model} (HTTP {exc.code}): {detail}"
            )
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

        if isinstance(parsed, dict):
            facts = parsed.get("facts")
        elif isinstance(parsed, list):
            facts = parsed
        else:
            facts = None
        if not isinstance(facts, list):
            raise RuntimeError(f"Gemini returned no facts array: {text[:300]}")

        cleaned = []
        for item in facts:
            fact = normalize_fact(item)
            if fact:
                cleaned.append(fact)
        if not cleaned:
            raise RuntimeError("Gemini returned an empty facts list.")
        return cleaned[:3]

    raise last_error or RuntimeError("All Gemini models failed.")


def fallback_facts(content: str, topic: str, count: int = 3) -> list:
    """Extract up to `count` sentences from the cleaned article text."""
    text = re.sub(r"\s+", " ", content).strip()
    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", text) if s.strip()]

    keyword = ""
    for word in re.findall(r"[A-Za-z0-9]+", topic.lower()):
        if len(word) >= 3:
            keyword = word
            break

    preferred = [
        s for s in sentences if keyword and keyword in s.lower() and 30 <= len(s) <= 320
    ]
    rest = [s for s in sentences if s not in preferred and 30 <= len(s) <= 320]
    picked = (preferred + rest)[:count]
    return [s if len(s) <= 320 else s[:317].rstrip() + "..." for s in picked]


def merge_facts(primary: list, fallback: list, count: int = 3) -> list:
    merged = []
    seen = set()
    for source in (primary, fallback):
        for raw_fact in source or []:
            fact = normalize_fact(raw_fact)
            if len(fact) < 8:
                continue
            key = fact.casefold()
            if key in seen:
                continue
            seen.add(key)
            merged.append(fact)
            if len(merged) >= count:
                return merged
    while len(merged) < count:
        merged.append("")
    return merged


def generate_facts(markdown: str, topic: str, api_key: str):
    """Return (3 facts, gemini_error_message)."""
    content = clean_markdown_for_facts(markdown)
    primary = []
    error = ""
    if api_key:
        try:
            primary = call_gemini_facts(build_facts_prompt(topic, content), api_key)
        except Exception as exc:  # noqa: BLE001 - fall back to extractive facts
            error = str(exc)
    fallback = fallback_facts(content, topic)
    return merge_facts(primary, fallback), error


def process_link(
    url: str,
    run_at: str,
    firecrawl_key: str,
    gemini_key: str,
    ui: AlarmUI | None = None,
    index: int = 1,
) -> dict:
    row = {column: "" for column in CSV_COLUMNS}
    row["Run At"] = run_at
    stage_pause = stage_pause_ms() if ui is not None else 0

    def stage(name: str, status: str, detail: str = "") -> None:
        if ui is None:
            return
        payload = {"index": index, "stage": name, "status": status}
        if detail:
            payload["detail"] = detail
        ui.emit("link_stage", **payload)

    try:
        normalized = normalize_url(url)
    except ValueError as exc:
        row["Link"] = url
        row["Status"] = "Failed"
        row["Error"] = str(exc)
        return row

    row["Link"] = normalized
    stage("fetch", "running")
    started = time.monotonic()
    try:
        markdown = scrape(normalized, firecrawl_key)
    except Exception as exc:  # noqa: BLE001 - record scrape failure per link
        row["Status"] = "Failed"
        row["Error"] = str(exc)
        return row

    SCRAPED_DIR.mkdir(parents=True, exist_ok=True)
    md_path = SCRAPED_DIR / url_to_filename(normalized)
    md_path.write_text(markdown, encoding="utf-8")
    stage("fetch", "done", f"{len(markdown):,} chars saved")
    pace(stage_pause, started)

    stage("subject", "running")
    started = time.monotonic()
    topic = extract_topic(markdown, normalized)
    stage("subject", "done", topic)
    pace(stage_pause, started)

    stage("facts", "running")
    started = time.monotonic()
    facts, gemini_error = generate_facts(markdown, topic, gemini_key)
    if gemini_error and ui is None:
        print(
            f"      Warning: Gemini fact extraction failed for {normalized}: {gemini_error}",
            file=sys.stderr,
        )
    fact_count = sum(1 for fact in facts[:3] if str(fact or "").strip())
    if ui is not None:
        stage("facts", "done", f"{fact_count} facts extracted")
    pace(stage_pause, started)

    row["Topic"] = topic
    row["Status"] = "Success"
    row["Chars"] = len(markdown)
    try:
        row["Markdown File"] = str(md_path.relative_to(ALARM_DIR))
    except ValueError:
        row["Markdown File"] = str(md_path)
    for fact_index, fact in enumerate(facts[:3], start=1):
        row[f"Fact {fact_index}"] = fact
    return row


def append_rows(rows: list) -> None:
    if not rows:
        return
    RESULT_CSV.parent.mkdir(parents=True, exist_ok=True)
    is_new = not RESULT_CSV.is_file() or RESULT_CSV.stat().st_size == 0
    encoding = "utf-8-sig" if is_new else "utf-8"
    mode = "w" if is_new else "a"
    with RESULT_CSV.open(mode, encoding=encoding, newline="") as handle:
        writer = csv.DictWriter(
            handle,
            fieldnames=CSV_COLUMNS,
            quoting=csv.QUOTE_MINIMAL,
            extrasaction="ignore",
        )
        if is_new:
            writer.writeheader()
        writer.writerows(rows)


def run_cycle(
    firecrawl_key: str,
    gemini_key: str,
    ui: AlarmUI | None = None,
    repeat_minutes=None,
) -> None:
    run_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    link_path = find_link_file()
    if link_path is None:
        message = f"link.txt not found in {ALARM_DIR}, {Path.cwd()} or {PROJECT_DIR}."
        if ui is not None:
            ui.emit(
                "cycle_done",
                runAt=run_at,
                rows=[],
                success=0,
                failed=0,
                csvPath=str(RESULT_CSV),
                assemblyMs=0,
                holdMs=1500,
                repeatMinutes=repeat_minutes,
                error=message,
            )
        else:
            print(f"Error: {message}", file=sys.stderr)
        return

    links = read_links(link_path)
    if ui is not None:
        ui.emit(
            "cycle_start",
            runAt=run_at,
            linkCount=len(links),
            linkFile=str(link_path),
            repeatMinutes=repeat_minutes,
        )
    else:
        print(f"\n[{run_at}] Scraping {len(links)} link(s) from {link_path} ...")
    if not links:
        if ui is not None:
            ui.emit(
                "cycle_done",
                runAt=run_at,
                rows=[],
                success=0,
                failed=0,
                csvPath=str(RESULT_CSV),
                assemblyMs=0,
                holdMs=1500,
                repeatMinutes=repeat_minutes,
            )
        else:
            print("No links found in link.txt.")
        return

    cycle_started = time.monotonic()
    rows = []
    for index, url in enumerate(links, start=1):
        if ui is not None:
            ui.emit("link_start", index=index, total=len(links), url=url)
            link_started = time.monotonic()
        else:
            print(f"  [{index}/{len(links)}] {url}")

        row = process_link(
            url,
            run_at,
            firecrawl_key,
            gemini_key,
            ui=ui,
            index=index,
        )
        rows.append(row)

        if ui is not None:
            facts = [row.get(f"Fact {number}", "") for number in range(1, 4)]
            ui.emit(
                "link_done",
                index=index,
                total=len(links),
                url=row["Link"],
                topic=row["Topic"],
                status=row["Status"],
                chars=int(row["Chars"] or 0),
                markdownFile=row["Markdown File"],
                facts=facts,
                error=row["Error"],
                elapsedMs=int((time.monotonic() - link_started) * 1000),
            )
            if index < len(links):
                pace(link_pause_ms(), time.monotonic())
        else:
            if row["Status"] == "Success":
                print(
                    f"      OK: {row['Topic']} ({row['Chars']:,} chars) -> "
                    f"{row['Markdown File']}"
                )
                for number in range(1, 4):
                    if row.get(f"Fact {number}"):
                        print(f"      Fact {number}: {row[f'Fact {number}']}")
            else:
                print(f"      FAILED: {row['Error']}")

    save_error = ""
    try:
        append_rows(rows)
    except OSError as exc:
        save_error = f"Could not save {RESULT_CSV}: {exc}"
    ok_count = sum(1 for row in rows if row["Status"] == "Success")
    if ui is not None:
        ui.emit(
            "cycle_done",
            runAt=run_at,
            rows=rows,
            success=ok_count,
            failed=len(rows) - ok_count,
            csvPath=str(RESULT_CSV),
            saveError=save_error,
            assemblyMs=ASSEMBLY_MS,
            holdMs=final_pause_ms(),
            repeatMinutes=repeat_minutes,
            durationMs=int((time.monotonic() - cycle_started) * 1000),
        )
    else:
        if save_error:
            print(f"Error: {save_error}", file=sys.stderr)
        else:
            print(f"[{run_at}] Saved {len(rows)} row(s) ({ok_count} success) to {RESULT_CSV}")


def parse_repeat_minutes(value: str) -> float:
    raw = str(value).strip().lower()
    for suffix in ("minutes", "minute", "mins", "min", "m"):
        if raw.endswith(suffix):
            raw = raw[: -len(suffix)].strip()
            break
    if not raw:
        raise ValueError("empty interval")
    minutes = float(raw)
    if minutes <= 0:
        raise ValueError("interval must be greater than zero")
    return minutes


def format_minutes(minutes: float) -> str:
    return str(int(minutes)) if float(minutes).is_integer() else str(minutes)


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)

    parser = argparse.ArgumentParser(
        description="Scrape every link in link.txt and save 3 facts per page to alarm_result.csv."
    )
    parser.add_argument(
        "--repeat",
        metavar="XM",
        help="Run every X minutes (e.g. --repeat 5 or --repeat 5m). Runs now, then repeats.",
    )
    args = parser.parse_args()

    repeat_minutes = None
    if args.repeat is not None:
        try:
            repeat_minutes = parse_repeat_minutes(args.repeat)
        except ValueError:
            print(
                f"Error: invalid --repeat value {args.repeat!r}. "
                "Use minutes, e.g. --repeat 5 or --repeat 5m.",
                file=sys.stderr,
            )
            return 1

    env = load_env(ENV_FILE)
    firecrawl_key = env.get("FIRECRAWL_API_KEY") or os.environ.get("FIRECRAWL_API_KEY")
    gemini_key = env.get("GEMINI_API_KEY") or os.environ.get("GEMINI_API_KEY")
    if not firecrawl_key:
        print(f"Error: FIRECRAWL_API_KEY not found in {ENV_FILE} or environment.", file=sys.stderr)
        return 1
    if not gemini_key:
        print(
            "Warning: GEMINI_API_KEY not found; facts will be extracted from page text instead.",
            file=sys.stderr,
        )
    if find_link_file() is None:
        print(
            f"Error: link.txt not found in {ALARM_DIR}, {Path.cwd()} or {PROJECT_DIR}.",
            file=sys.stderr,
        )
        return 1

    if repeat_minutes is None:
        ui = start_ui()
        if ui is None:
            run_cycle(firecrawl_key, gemini_key)
            return 0
        try:
            run_cycle(firecrawl_key, gemini_key, ui=ui, repeat_minutes=None)
            ui.wait()
        except KeyboardInterrupt:
            pass
        finally:
            ui.close()
        return 0

    ui = start_ui()
    if ui is None:
        schedule.clear()
        schedule.every(repeat_minutes).minutes.do(
            run_cycle, firecrawl_key, gemini_key
        )
        run_cycle(firecrawl_key, gemini_key)
        print(
            f"Repeating every {format_minutes(repeat_minutes)} minute(s). "
            "Press Ctrl+C to stop."
        )
        try:
            while True:
                schedule.run_pending()
                time.sleep(1)
        except KeyboardInterrupt:
            print("\nStopped.")
            return 0

    schedule.clear()
    context = {"job": None}

    def scheduled_cycle():
        run_cycle(
            firecrawl_key,
            gemini_key,
            ui=ui,
            repeat_minutes=repeat_minutes,
        )
        job = context.get("job")
        if job is not None:
            next_run = datetime.now() + timedelta(minutes=float(repeat_minutes))
            job.next_run = next_run
            ui.emit(
                "idle",
                nextRunAt=int(next_run.timestamp() * 1000),
                repeatMinutes=repeat_minutes,
            )

    job = schedule.every(repeat_minutes).minutes.do(scheduled_cycle)
    context["job"] = job
    try:
        scheduled_cycle()
        while ui.alive():
            schedule.run_pending()
            time.sleep(0.25)
    except KeyboardInterrupt:
        pass
    finally:
        ui.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
