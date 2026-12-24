#!/usr/bin/env python3
"""Display matched_result.csv using the React Ink UI with a plain-text fallback."""

import csv
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_CSV = BASE_DIR / "matched_result.csv"
UI_SCRIPT = BASE_DIR / "ui" / "results_ui.js"
UI_MODULES = BASE_DIR / "ui" / "node_modules"


def print_plain(csv_path: Path) -> int:
    try:
        with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            rows = [row for row in reader if any((value or "").strip() for value in row.values())]
    except OSError as exc:
        print(f"Error: could not read {csv_path}: {exc}", file=sys.stderr)
        return 1

    if not rows:
        print(f"No result rows found in {csv_path}", file=sys.stderr)
        return 1

    width = min(92, max(56, shutil.get_terminal_size((96, 30)).columns - 4))
    rule = "─" * width
    label_width = 18
    value_width = max(30, width - label_width)

    print(f"Matched Jobs ({len(rows)}) — {csv_path}")
    print(rule)

    def add_field(label: str, value: str) -> None:
        lines = textwrap.wrap(
            (value or "—").strip() or "—", width=value_width
        ) or ["—"]
        print(f"{label:<{label_width}}{lines[0]}")
        for line in lines[1:]:
            print(f"{'':<{label_width}}{line}")

    for index, row in enumerate(rows, start=1):
        if index > 1:
            print(rule)
        rank = row.get("Rank") or index
        print(
            f"#{rank}  {row.get('Job Title', '')} — {row.get('Company', '')}  "
            f"({row.get('Match Score (%)', '?')}% match)"
        )
        add_field("Company:", row.get("Company", ""))
        add_field("Location:", row.get("Location", ""))
        add_field("Date Posted:", row.get("Date Posted", ""))
        add_field("Match Score:", f"{row.get('Match Score (%)', '?')}%")
        add_field("Matched Skills:", row.get("Matched Skills", ""))
        add_field("Contact Details:", row.get("Contact Details", ""))
        add_field("Reason:", row.get("Reason", ""))
        add_field("Draft Mail:", row.get("Draft Mail", ""))
    print(rule)
    return 0


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    args = sys.argv[1:]
    plain_only = "--plain" in args
    positional = [arg for arg in args if arg != "--plain"]
    if len(positional) > 1:
        print("Usage: python view_results.py [matched_result.csv] [--plain]", file=sys.stderr)
        return 1

    csv_path = Path(positional[0]) if positional else DEFAULT_CSV
    if not csv_path.is_file():
        print(f"Error: CSV file not found: {csv_path}", file=sys.stderr)
        return 1

    node = shutil.which("node")
    if node and UI_SCRIPT.is_file() and UI_MODULES.is_dir() and not plain_only:
        command = [node, str(UI_SCRIPT), str(csv_path)]
        if not sys.stdout.isatty():
            command.append("--plain")
        completed = subprocess.run(command, cwd=str(BASE_DIR))
        if completed.returncode == 0:
            return 0

    return print_plain(csv_path)


if __name__ == "__main__":
    raise SystemExit(main())
