#!/usr/bin/env python3
"""Scrape a web page with the Firecrawl API and save it as markdown in data/."""

import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ENV_FILE = Path(__file__).resolve().parent / ".env"
DATA_DIR = Path(__file__).resolve().parent / "data"
UI_SCRIPT = Path(__file__).resolve().parent / "ui" / "scrape_ui.js"
UI_MODULES = Path(__file__).resolve().parent / "ui" / "node_modules"
FIRECRAWL_URL = "https://api.firecrawl.dev/v2/scrape"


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


def normalize_url(url: str) -> str:
    if "://" not in url:
        url = "https://" + url
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Not a valid http(s) URL: {url}")
    return url


def url_to_filename(url: str) -> str:
    """Build a filesystem-safe name from the URL, e.g. example-com-blog-post.md."""
    parsed = urllib.parse.urlparse(url)
    host = parsed.netloc.lower()
    if host.startswith("www."):
        host = host[4:]
    raw = host + parsed.path
    slug = re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")
    if not slug:
        slug = "scraped-page"
    slug = slug[:120].rstrip("-")
    return slug + ".md"


def scrape(url: str, api_key: str) -> str:
    payload = json.dumps({"url": url, "formats": ["markdown"]}).encode("utf-8")
    request = urllib.request.Request(
        FIRECRAWL_URL,
        data=payload,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            body = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Firecrawl API error (HTTP {exc.code}): {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Could not reach Firecrawl API: {exc.reason}") from exc

    try:
        result = json.loads(body)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Invalid JSON from Firecrawl API: {body[:300]}") from exc

    if not result.get("success"):
        raise RuntimeError(f"Firecrawl API returned an error: {result}")

    markdown = (result.get("data") or {}).get("markdown")
    if not isinstance(markdown, str) or not markdown.strip():
        raise RuntimeError("Firecrawl API response did not contain any markdown content.")
    return markdown


def print_saved_plain(meta: dict) -> None:
    print(f"Saved {meta['chars']:,} characters to {meta['path']}")


def show_success_ui(meta: dict) -> bool:
    """Render the React Ink success card; return False if it could not run."""
    if not sys.stdout.isatty() or not sys.stdin.isatty():
        return False
    node = shutil.which("node")
    if not node or not UI_SCRIPT.is_file() or not UI_MODULES.is_dir():
        return False
    try:
        env = dict(os.environ)
        env["SCRAPE_META"] = json.dumps(meta)
        completed = subprocess.run(
            [node, str(UI_SCRIPT)],
            cwd=str(UI_SCRIPT.parent),
            env=env,
        )
    except OSError:
        return False
    return completed.returncode == 0


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: python scrape.py <link>", file=sys.stderr)
        return 1

    try:
        url = normalize_url(sys.argv[1])
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    env = load_env(ENV_FILE)
    api_key = env.get("FIRECRAWL_API_KEY") or os.environ.get("FIRECRAWL_API_KEY")
    if not api_key:
        print(f"Error: FIRECRAWL_API_KEY not found in {ENV_FILE} or environment.", file=sys.stderr)
        return 1

    try:
        markdown = scrape(url, api_key)
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    output_path = DATA_DIR / url_to_filename(url)
    output_path.write_text(markdown, encoding="utf-8")

    meta = {
        "url": url,
        "path": str(output_path),
        "chars": len(markdown),
    }
    if not show_success_ui(meta):
        print_saved_plain(meta)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
