import fs from "node:fs";
import process from "node:process";
import React, { useEffect, useRef, useState } from "react";
import { render, Box, Text, useApp, useInput, useStdin, useStdout } from "ink";

const h = React.createElement;

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const CIRCLED = ["①", "②", "③"];

const COLORS = {
  sky: "#38bdf8",
  violet: "#a78bfa",
  emerald: "#34d399",
  amber: "#fbbf24",
  rose: "#fb7185",
  slate: "#64748b",
  dim: "#475569",
  text: "#e2e8f0",
  muted: "#94a3b8",
  white: "#f8fafc",
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function clip(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (width <= 1) {
    return "";
  }
  if (text.length <= width) {
    return text;
  }
  return `${text.slice(0, Math.max(0, width - 1))}…`;
}

function pad(value, width) {
  const text = String(value ?? "");
  if (text.length >= width) {
    return text.slice(0, width);
  }
  return text + " ".repeat(width - text.length);
}

function wrapText(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) {
    return [""];
  }
  const limit = Math.max(8, Math.floor(width));
  const words = text.split(" ");
  const lines = [];
  let current = "";
  for (let word of words) {
    while (word.length > limit) {
      if (current) {
        lines.push(current);
        current = "";
      }
      lines.push(word.slice(0, limit));
      word = word.slice(limit);
    }
    if (!word) {
      continue;
    }
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= limit) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines.length > 0 ? lines : [""];
}

function progressBar(ratio, width, fillChar = "█", emptyChar = "░") {
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const cells = Math.max(1, Math.floor(width));
  const filled = Math.round(clamped * cells);
  return `${fillChar.repeat(filled)}${emptyChar.repeat(Math.max(0, cells - filled))}`;
}

function formatDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`;
}

function formatClock(date) {
  const d = date instanceof Date ? date : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function countFactsFromRows(rows) {
  let count = 0;
  for (const row of rows || []) {
    for (const key of ["Fact 1", "Fact 2", "Fact 3"]) {
      if (String(row?.[key] ?? "").trim()) {
        count += 1;
      }
    }
  }
  return count;
}

function countFactsFromLinks(links) {
  let count = 0;
  for (const link of links || []) {
    if (link.status === "done") {
      count += (link.facts || []).filter((f) => String(f || "").trim()).length;
    }
  }
  return count;
}

function useTerminalSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState({
    columns: stdout?.columns || 80,
    rows: stdout?.rows || 40,
  });
  useEffect(() => {
    if (!stdout) {
      return undefined;
    }
    const onResize = () =>
      setSize({ columns: stdout.columns || 80, rows: stdout.rows || 40 });
    stdout.on("resize", onResize);
    return () => stdout.off("resize", onResize);
  }, [stdout]);
  return size;
}

/* ------------------------------------------------------------------ */
/* state machine                                                       */
/* ------------------------------------------------------------------ */

function freshLink(index) {
  return {
    index,
    url: "",
    status: "pending",
    stages: { fetch: "pending", subject: "pending", facts: "pending" },
    details: {},
    topic: "",
    chars: 0,
    facts: [],
    error: "",
    markdownFile: "",
    startedAt: 0,
  };
}

const initialState = {
  mode: "waiting", // waiting | cycle | finalizing | summary
  runAt: "",
  runNumber: 0,
  history: [],
  linkCount: 0,
  linkFile: "",
  links: [],
  activeIndex: null,
  rows: [],
  success: 0,
  failed: 0,
  csvPath: "",
  saveError: "",
  repeatMinutes: null,
  assemblyMs: 0,
  holdMs: 0,
  assemblyEndsAt: 0,
  summaryEndsAt: 0,
  nextRunAt: null,
};

function applyEvent(state, event) {
  if (!event || typeof event !== "object") {
    return state;
  }
  switch (event.type) {
    case "cycle_start": {
      const count = Math.max(0, Number(event.linkCount) || 0);
      const runAt = event.runAt || formatDateTime(new Date());
      const runNumber = (state.runNumber || 0) + 1;
      return {
        ...state,
        mode: "cycle",
        runAt,
        runNumber,
        history: [
          ...(state.history || []),
          { runNumber, runAt },
        ],
        linkCount: count,
        linkFile: event.linkFile || state.linkFile || "link.txt",
        repeatMinutes:
          event.repeatMinutes ?? state.repeatMinutes ?? null,
        links: Array.from({ length: count }, (_, i) => freshLink(i + 1)),
        activeIndex: null,
        rows: [],
        success: 0,
        failed: 0,
        nextRunAt: null,
      };
    }
    case "link_start": {
      const index = Number(event.index) || 1;
      const stamp = Date.now();
      return {
        ...state,
        mode: "cycle",
        activeIndex: index,
        links: state.links.map((link) =>
          link.index === index
            ? {
                ...freshLink(index),
                url: event.url || "",
                status: "active",
                startedAt: stamp,
              }
            : link
        ),
      };
    }
    case "link_stage": {
      const index = Number(event.index) || 1;
      const stage = event.stage;
      return {
        ...state,
        links: state.links.map((link) =>
          link.index === index
            ? {
                ...link,
                stages: { ...link.stages, [stage]: event.status },
                details: event.detail
                  ? { ...link.details, [stage]: event.detail }
                  : link.details,
              }
            : link
        ),
      };
    }
    case "link_done": {
      const index = Number(event.index) || 1;
      const facts = Array.isArray(event.facts) ? event.facts.filter(Boolean) : [];
      return {
        ...state,
        activeIndex: state.activeIndex === index ? null : state.activeIndex,
        links: state.links.map((link) =>
          link.index === index
            ? {
                ...link,
                url: event.url || link.url,
                status: event.status === "Success" ? "done" : "failed",
                topic: event.topic || "",
                chars: Number(event.chars) || 0,
                markdownFile: event.markdownFile || "",
                facts,
                elapsedMs: Number(event.elapsedMs) || 0,
                error: event.error || "",
                stages: { fetch: "done", subject: "done", facts: "done" },
              }
            : link
        ),
      };
    }
    case "cycle_done": {
      const now = Date.now();
      const assemblyMs = Math.max(0, Number(event.assemblyMs) || 0);
      const holdMs = Math.max(0, Number(event.holdMs) || 0);
      const rows = Array.isArray(event.rows) ? event.rows : [];
      let links = state.links;
      if (rows.length > 0 && links.length === 0) {
        links = rows.map((row, i) => ({
          index: i + 1,
          url: row.Link || "",
          status: row.Status === "Success" ? "done" : "failed",
          topic: row.Topic || "",
          chars: Number(row.Chars) || 0,
          facts: [row["Fact 1"], row["Fact 2"], row["Fact 3"]].filter(Boolean),
          error: row.Error || "",
          markdownFile: row["Markdown File"] || "",
          stages: { fetch: "done", subject: "done", facts: "done" },
          details: {},
        }));
      }
      return {
        ...state,
        mode: "finalizing",
        activeIndex: null,
        links,
        rows,
        success: Number(event.success) || 0,
        failed: Number(event.failed) || 0,
        csvPath: event.csvPath || state.csvPath,
        saveError: event.saveError || "",
        repeatMinutes:
          event.repeatMinutes ?? state.repeatMinutes ?? null,
        assemblyMs,
        holdMs,
        assemblyEndsAt: now + assemblyMs,
        summaryEndsAt: now + assemblyMs + holdMs,
      };
    }
    case "idle": {
      return {
        ...state,
        nextRunAt:
          Number.isFinite(Number(event.nextRunAt)) && Number(event.nextRunAt) > 0
            ? Number(event.nextRunAt)
            : null,
        repeatMinutes:
          event.repeatMinutes ?? state.repeatMinutes ?? null,
      };
    }
    default:
      return state;
  }
}

function currentPhaseWords(state) {
  if (state.mode === "finalizing") {
    return "all sources captured — assembling the final report …";
  }
  const active = (state.links || []).find((l) => l.index === state.activeIndex);
  if (active) {
    const stages = active.stages || {};
    if (stages.fetch === "running") {
      return "fetching the page & saving a clean Markdown copy …";
    }
    if (stages.subject === "running") {
      return "reading the page & identifying its subject …";
    }
    if (stages.facts === "running") {
      return "extracting 3 standout facts worth knowing …";
    }
    return "opening the source & warming up the scraper …";
  }
  const total = (state.links || []).length;
  const completed = (state.links || []).filter(
    (l) => l.status === "done" || l.status === "failed"
  ).length;
  if (completed < total) {
    return completed === 0
      ? "opening the first source & warming up the scraper …"
      : "reading that result, then lining up the next source …";
  }
  return "wrapping things up …";
}

function taglineFor(state) {
  switch (state.mode) {
    case "cycle":
      return "Fetching every source, keeping a saved copy, and extracting 3 facts worth knowing.";
    case "finalizing":
      return "All sources are in — stitching every result into one tidy report.";
    case "summary":
      return "Scan complete — here is everything the alarm found, source by source.";
    case "idle":
      return "Resting quietly — the next sweep starts on its own.";
    default:
      return "Warming up the alarm — waiting for the first source list …";
  }
}

/* ------------------------------------------------------------------ */
/* pipeline rail (connected circle stages)                             */
/* ------------------------------------------------------------------ */

const RAIL_FILL_DEFAULT_MS = 12000;

function linkRailState(link) {
  if (!link) return "pending";
  if (link.status === "done") return "done";
  if (link.status === "failed") return "failed";
  if (link.status === "active") return "active";
  return "pending";
}

// Estimate how long the current link will take from earlier completed links
// in the same run, so the white line moves slowly across the whole stage.
function estimateLinkDuration(links, targetIndex) {
  const durations = (links || [])
    .filter(
      (link) =>
        link.index < targetIndex &&
        (link.status === "done" || link.status === "failed") &&
        Number(link.elapsedMs) > 0
    )
    .map((link) => Number(link.elapsedMs));
  if (durations.length === 0) {
    return RAIL_FILL_DEFAULT_MS;
  }
  return durations.reduce((sum, value) => sum + value, 0) / durations.length;
}

// The connector between stage N and stage N+1 is drawn into stage N+1's
// circle. It fills slowly while stage N+1 is processing and only touches the
// circle when that stage finishes.
function connectorFillCount(nextLink, links, len, now) {
  if (!nextLink) {
    return 0;
  }
  const nextState = linkRailState(nextLink);
  if (nextState === "done" || nextState === "failed") {
    return len;
  }
  if (nextState !== "active" || !nextLink.startedAt) {
    return 0;
  }
  const estimate = Math.max(800, estimateLinkDuration(links, nextLink.index));
  const elapsed = Math.max(0, (Number(now) || Date.now()) - nextLink.startedAt);
  const ratio = Math.max(0, Math.min(0.96, elapsed / estimate));
  return Math.min(Math.max(0, len - 1), Math.floor(len * ratio));
}

function Rail({ links, width, now }) {
  const n = (links || []).length;
  if (n === 0) {
    return null;
  }
  const totalCells = Math.max(n, Math.floor(width));
  const gaps = Math.max(0, n - 1);
  const connTotal = Math.max(0, totalCells - n);
  const base = gaps > 0 ? Math.floor(connTotal / gaps) : 0;
  let extra = gaps > 0 ? connTotal - base * gaps : 0;
  const spans = [];
  links.forEach((link, i) => {
    const st = linkRailState(link);
    const symbol =
      st === "done" || st === "failed" || st === "active" ? "⬤" : "◯";
    const color =
      st === "done"
        ? COLORS.white
        : st === "failed"
        ? COLORS.rose
        : st === "active"
        ? COLORS.sky
        : COLORS.dim;
    spans.push({
      text: symbol,
      color,
      bold: st !== "pending",
    });
    if (i < n - 1) {
      let len = Math.max(1, base);
      if (extra > 0) {
        len += 1;
        extra -= 1;
      }
      const filled = connectorFillCount(links[i + 1], links, len, now);
      if (filled > 0) {
        spans.push({ text: "━".repeat(filled), color: COLORS.white, bold: true });
      }
      if (len - filled > 0) {
        spans.push({ text: "━".repeat(len - filled), color: COLORS.dim });
      }
    }
  });
  return h(
    Box,
    { flexDirection: "row" },
    ...spans.map((span, i) =>
      h(Text, { key: i, color: span.color, bold: span.bold }, span.text)
    )
  );
}

/* ------------------------------------------------------------------ */
/* header                                                              */
/* ------------------------------------------------------------------ */

function Header({ state, cardWidth, spin }) {
  const compact = state.mode === "summary";
  const total = state.linkCount || (state.links || []).length;
  const linkFile = state.linkFile || "link.txt";
  const runAt = state.runAt || "";
  const inner = Math.max(40, cardWidth - 4);
  const scrapingLine = `Scraping ${total} link(s) from ${linkFile} ...`;

  if (compact) {
    const facts = countFactsFromRows(state.rows);
    const rowsCount = (state.rows || []).length;
    const savedShort = (() => {
      const raw = state.csvPath || "alarm_result.csv";
      const parts = raw.split(/[\\/]/);
      return parts.slice(-2).join("\\");
    })();
    const savedSegment = state.saveError
      ? "NOT SAVED — CSV write failed"
      : `saved → ${savedShort} (${rowsCount} rows)`;
    const scrapingFull = `${runAt ? `${runAt}  ·  ` : ""}${scrapingLine}`;
    return h(
      Box,
      {
        flexDirection: "column",
        borderStyle: "round",
        borderColor: COLORS.emerald,
        paddingX: 1,
        width: cardWidth,
      },
      h(
        Box,
        { flexDirection: "row", justifyContent: "space-between" },
        h(
          Text,
          { color: COLORS.emerald, bold: true },
          "✦  ALARM SCAN COMPLETE"
        ),
        h(
          Text,
          { color: COLORS.muted },
          formatClock(new Date())
        )
      ),
      h(
        Text,
        { wrap: "truncate" },
        h(Text, { color: COLORS.emerald }, "● "),
        h(Text, { color: COLORS.white, bold: true }, clip(scrapingFull, inner - 2))
      ),
      h(
        Text,
        { wrap: "truncate" },
        h(Text, { color: COLORS.emerald, bold: true }, `${state.success} succeeded`),
        h(Text, { color: COLORS.muted }, "  ·  "),
        h(
          Text,
          { color: state.failed > 0 ? COLORS.rose : COLORS.muted, bold: state.failed > 0 },
          `${state.failed} failed`
        ),
        h(Text, { color: COLORS.muted }, "  ·  "),
        h(Text, { color: COLORS.violet, bold: true }, `${facts} facts extracted`),
        h(Text, { color: COLORS.muted }, "  ·  "),
        h(
          Text,
          { color: state.saveError ? COLORS.rose : COLORS.sky, bold: !!state.saveError },
          clip(savedSegment, inner - 30)
        )
      )
    );
  }

  const tagline = taglineFor(state);
  const scrapingPrefix = total > 0 ? "Scraping " : "Scraping the link list from ";

  return h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: COLORS.sky,
      paddingX: 1,
      width: cardWidth,
    },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(
        Text,
        { color: COLORS.sky, bold: true },
        "◉  ALARM  ·  SCRAPE WATCH"
      ),
      h(
        Text,
        { color: COLORS.muted },
        state.runNumber > 0
          ? `RUN #${state.runNumber}  ·  ${runAt}`
          : formatDateTime(new Date())
      )
    ),
    h(Text, { color: COLORS.dim }, " "),
    h(
      Text,
      { wrap: "truncate" },
      h(Text, { color: COLORS.emerald, bold: true }, "● "),
      h(
        Text,
        { color: COLORS.emerald, bold: true },
        runAt || formatDateTime(new Date())
      )
    ),
    h(
      Text,
      { wrap: "truncate" },
      "  ",
      h(Text, { color: COLORS.sky, bold: true }, scrapingPrefix),
      total > 0 ? h(Text, { color: COLORS.amber, bold: true }, `${total} link(s)`) : null,
      total > 0 ? h(Text, { color: COLORS.white }, " from ") : null,
      h(
        Text,
        { color: COLORS.white },
        `${clip(linkFile, Math.max(20, inner - 32))} ...`
      )
    ),
    h(
      Text,
      { wrap: "truncate", color: COLORS.muted, italic: true },
      `  ${clip(tagline, inner)}`
    )
  );
}

function formatMinutes(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value)) return String(minutes);
  return `${value} min`;
}

/* ------------------------------------------------------------------ */
/* status block (LINK n / N + working line)                            */
/* ------------------------------------------------------------------ */

function StatusBlock({ state, spin, cardWidth }) {
  const total = state.links?.length || state.linkCount || 0;
  const completed = (state.links || []).filter(
    (l) => l.status === "done" || l.status === "failed"
  ).length;
  const allDone = state.mode === "finalizing" || state.mode === "summary";
  const number = allDone
    ? total
    : state.activeIndex ?? Math.min(total, completed);
  const spinChar = SPINNER_FRAMES[spin % SPINNER_FRAMES.length];
  const color = allDone ? COLORS.emerald : COLORS.sky;
  const inner = Math.max(30, cardWidth - 10);
  return h(
    Box,
    { flexDirection: "column" },
    h(
      Text,
      null,
      h(Text, { color: COLORS.sky, bold: true }, "LINK "),
      h(Text, { color: COLORS.white, bold: true }, `${number} / ${total}`),
      allDone
        ? h(Text, { color: COLORS.emerald, bold: true }, "   ·   ALL LINKS COMPLETE")
        : null
    ),
    h(
      Text,
      { wrap: "truncate" },
      h(Text, { color, bold: true }, `${spinChar} `),
      h(Text, { color: COLORS.white, bold: true }, "working"),
      h(
        Text,
        { color: COLORS.muted },
        ` — ${clip(currentPhaseWords(state), inner)}`
      )
    )
  );
}

/* ------------------------------------------------------------------ */
/* latest completed result (clear, wrapped, readable)                  */
/* ------------------------------------------------------------------ */

function CompletedLinkCard({ link, width, maxFactLines = 12, spaced = true }) {
  const ok = link.status === "done";
  const accent = ok ? COLORS.emerald : COLORS.rose;

  if (!ok) {
    return h(
      Box,
      { flexDirection: "column", width },
      h(
        Box,
        { flexDirection: "row", justifyContent: "space-between", width },
        h(Text, { color: accent, bold: true }, `✗ LINK ${link.index} · FAILED`),
        h(Text, { color: COLORS.muted }, "no facts extracted")
      ),
      h(Text, null, " "),
      h(
        Text,
        { color: COLORS.muted, wrap: "truncate" },
        clip(link.url || "", Math.max(10, width - 2))
      ),
      ...wrapText(link.error || "unknown error", Math.max(20, width - 4)).map((line, i) =>
        h(
          Text,
          { key: i, wrap: "truncate" },
          i === 0 ? h(Text, { color: COLORS.rose, bold: true }, "  ✗ ") : "    ",
          h(Text, { color: COLORS.rose }, line)
        )
      ),
      h(
        Text,
        { color: COLORS.muted, wrap: "truncate" },
        "  This source will be retried on the next scan."
      )
    );
  }

  const rawFacts = [0, 1, 2].map((i) => String(link.facts?.[i] ?? "").trim() || "—");
  const factCount = rawFacts.filter((fact) => fact !== "—").length;
  const meta = `${Number(link.chars || 0).toLocaleString()} chars · ${factCount} facts extracted`;
  const titleRaw = `✓ LINK ${link.index} · ${String(
    link.topic || link.url || "Untitled"
  ).toUpperCase()}`;
  const titleWidth = Math.max(14, width - meta.length - 1);
  const title = clip(titleRaw, titleWidth);
  const prefixWidth = 5;
  const textWidth = Math.max(24, width - prefixWidth - 1);
  const maxLines = Math.max(3, Number(maxFactLines) || 12);

  const lines = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < rawFacts.length; i += 1) {
    if (i > 0 && spaced) {
      if (used + 1 > maxLines) {
        truncated = true;
        break;
      }
      lines.push({ type: "space" });
      used += 1;
    }
    const wrapped = wrapText(rawFacts[i], textWidth);
    for (let li = 0; li < wrapped.length; li += 1) {
      if (used + 1 > maxLines) {
        truncated = true;
        break;
      }
      lines.push({
        type: "fact",
        index: i,
        first: li === 0,
        text: wrapped[li],
      });
      used += 1;
    }
    if (truncated) {
      break;
    }
  }

  return h(
    Box,
    { flexDirection: "column", width },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between", width },
      h(Text, { color: accent, bold: true }, title),
      h(Text, { color: COLORS.muted }, meta)
    ),
    h(Text, null, " "),
    ...lines.map((line, idx) => {
      if (line.type === "space") {
        return h(Text, { key: idx }, " ");
      }
      const isLast = idx === lines.length - 1;
      const prefix = line.first ? `   ${CIRCLED[line.index]} ` : "     ";
      const text = `${line.text}${truncated && isLast ? " …" : ""}`;
      return h(
        Text,
        { key: idx, wrap: "truncate" },
        h(
          Text,
          { color: line.first ? COLORS.violet : COLORS.text, bold: line.first },
          prefix
        ),
        h(Text, { color: COLORS.text }, text)
      );
    })
  );
}

/* ------------------------------------------------------------------ */
/* all-processed banner (shown right before the final report)          */
/* ------------------------------------------------------------------ */

function AllProcessedBanner({ state, now, width, spin }) {
  const total = state.links?.length || state.rows?.length || state.linkCount || 0;
  const facts = Math.max(
    countFactsFromRows(state.rows),
    countFactsFromLinks(state.links)
  );
  const spinChar = SPINNER_FRAMES[spin % SPINNER_FRAMES.length];
  const remainingMs = Math.max(0, (state.assemblyEndsAt || 0) - now);
  const ratio =
    state.assemblyMs > 0 ? 1 - remainingMs / state.assemblyMs : 1;
  const clamped = Math.max(0, Math.min(1, ratio));
  const barWidth = Math.max(12, Math.min(36, width - 8));
  const lineBar = progressBar(clamped, barWidth, "━", "─");
  const filled = Math.round(clamped * barWidth);
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return h(
    Box,
    { flexDirection: "column" },
    h(
      Text,
      { wrap: "truncate" },
      h(Text, { color: COLORS.emerald, bold: true }, "✦ ALL "),
      h(Text, { color: COLORS.emerald, bold: true }, `${total} SOURCES PROCESSED`),
      h(Text, { color: COLORS.muted }, "  ·  "),
      h(Text, { color: COLORS.emerald, bold: true }, `${state.success} succeeded`),
      h(Text, { color: COLORS.muted }, "  ·  "),
      h(
        Text,
        { color: state.failed > 0 ? COLORS.rose : COLORS.muted, bold: state.failed > 0 },
        `${state.failed} failed`
      ),
      h(Text, { color: COLORS.muted }, "  ·  "),
      h(Text, { color: COLORS.violet, bold: true }, `${facts} facts extracted`)
    ),
    h(
      Text,
      null,
      h(Text, { color: COLORS.text }, `${spinChar} Assembling the final report …`),
      h(Text, { color: COLORS.muted }, `  ${seconds}s`)
    ),
    h(
      Text,
      { wrap: "truncate" },
      h(Text, { color: COLORS.sky, bold: true }, lineBar.slice(0, filled)),
      h(Text, { color: COLORS.dim }, lineBar.slice(filled))
    )
  );
}

/* ------------------------------------------------------------------ */
/* summary cards (final report)                                        */
/* ------------------------------------------------------------------ */

function SummaryCard({ row, index, width }) {
  const ok = row.Status === "Success";
  const accent = ok ? COLORS.emerald : COLORS.rose;
  const inner = Math.max(30, width - 2);
  const topic = String(row.Topic || row.Link || "Untitled").toUpperCase();
  const leftPlain = `${String(index).padStart(2, "0")} · ${topic}`;
  const rightPlain = ok
    ? `✓ ${Number(row.Chars || 0).toLocaleString()} chars`
    : `✗ ${row.Status || "Failed"}`;
  const left = clip(leftPlain, Math.max(10, inner - rightPlain.length - 10));
  const fillCount = Math.max(1, inner - left.length - rightPlain.length - 6);
  const factWidth = Math.max(8, inner - 4);
  const facts = [row["Fact 1"], row["Fact 2"], row["Fact 3"]];
  const contentLines = [];
  if (ok) {
    for (let i = 0; i < 3; i += 1) {
      contentLines.push({
        number: CIRCLED[i],
        text: pad(clip(facts[i] || "—", factWidth), factWidth),
        muted: !facts[i],
      });
    }
  } else {
    contentLines.push({
      number: "!",
      text: pad(clip(row.Link || "", factWidth), factWidth),
      muted: true,
    });
    contentLines.push({
      number: "✗",
      text: pad(clip(row.Error || "Scrape failed", factWidth), factWidth),
      muted: false,
    });
    contentLines.push({
      number: "·",
      text: pad(clip("No facts extracted — source will be retried next scan.", factWidth), factWidth),
      muted: true,
    });
  }
  return h(
    Box,
    { flexDirection: "column", width },
    h(
      Text,
      null,
      h(Text, { color: accent }, "╭─ "),
      h(Text, { color: accent, bold: true }, left),
      h(Text, { color: accent }, ` ${"─".repeat(fillCount)} `),
      h(Text, { color: ok ? COLORS.emerald : COLORS.rose, bold: true }, rightPlain),
      h(Text, { color: accent }, " ─╮")
    ),
    ...contentLines.map((line, i) =>
      h(
        Text,
        { key: i, wrap: "truncate" },
        h(Text, { color: accent }, "│ "),
        h(Text, { color: accent === COLORS.emerald ? COLORS.violet : COLORS.rose, bold: true }, `${line.number} `),
        h(Text, { color: line.muted ? COLORS.muted : COLORS.text }, line.text),
        h(Text, { color: accent }, " │")
      )
    ),
    h(Text, { color: accent }, `╰${"─".repeat(inner)}╯`)
  );
}

function CompactSummaryLine({ row, index, width, twoLine }) {
  const ok = row.Status === "Success";
  const accent = ok ? COLORS.emerald : COLORS.rose;
  const topic = String(row.Topic || row.Link || "Untitled");
  const facts = [row["Fact 1"], row["Fact 2"], row["Fact 3"]].filter(Boolean);
  const title = ok
    ? `✓ ${String(index).padStart(2, "0")} · ${topic} · ${Number(row.Chars || 0).toLocaleString()} chars`
    : `✗ ${String(index).padStart(2, "0")} · ${topic} · Failed`;
  const factText = ok ? facts.join("  ·  ") : row.Error || "Scrape failed";
  if (!twoLine) {
    const lineWidth = Math.max(20, width - title.length - 12);
    return h(
      Text,
      { wrap: "truncate" },
      h(Text, { color: accent, bold: true }, title),
      h(Text, { color: COLORS.muted }, "  ·  "),
      h(Text, { color: COLORS.text }, clip(factText, lineWidth))
    );
  }
  return h(
    Box,
    { flexDirection: "column" },
    h(Text, { color: accent, bold: true }, clip(title, width)),
    ...facts.slice(0, 3).map((fact, i) =>
      h(
        Text,
        { key: i, wrap: "truncate" },
        h(Text, { color: COLORS.violet, bold: true }, `    ${CIRCLED[i]} `),
        h(Text, { color: COLORS.text }, clip(fact, Math.max(10, width - 8)))
      )
    )
  );
}

function SummaryFooter({ state, now, width, spin }) {
  const remaining = Math.max(0, Math.ceil((state.summaryEndsAt - now) / 1000));
  const isRepeat = !!state.repeatMinutes;
  const path = state.csvPath || "alarm_result.csv";
  const inner = Math.max(30, width - 4);
  const nextRemaining = (state.nextRunAt || 0) - now;
  const savedLine = state.saveError
    ? h(
        Text,
        { wrap: "truncate" },
        h(Text, { color: COLORS.rose, bold: true }, "  ✗ Report not saved: "),
        h(Text, { color: COLORS.rose }, clip(state.saveError, Math.max(10, inner - 24)))
      )
    : h(
        Text,
        { wrap: "truncate" },
        h(Text, { color: COLORS.emerald, bold: true }, "  ✓ Report saved: "),
        h(Text, { color: COLORS.sky }, clip(path, inner - 18))
      );

  if (isRepeat) {
    const countdown = state.nextRunAt ? formatCountdown(nextRemaining) : "--:--";
    const totalMs = Math.max(60000, (Number(state.repeatMinutes) || 1) * 60000);
    const ratio = state.nextRunAt
      ? Math.max(0, Math.min(1, 1 - nextRemaining / totalMs))
      : 0;
    const barWidth = Math.max(12, Math.min(36, inner - 8));
    const lineBar = progressBar(ratio, barWidth, "━", "─");
    const filled = Math.round(ratio * barWidth);
    return h(
      Box,
      { flexDirection: "column" },
      savedLine,
      h(
        Text,
        { wrap: "truncate" },
        h(Text, { color: COLORS.muted }, "  NEXT SCAN IN  "),
        h(Text, { color: COLORS.white, bold: true }, countdown)
      ),
      h(
        Text,
        { wrap: "truncate" },
        h(Text, { color: COLORS.sky, bold: true }, `  ${lineBar.slice(0, filled)}`),
        h(Text, { color: COLORS.dim }, lineBar.slice(filled))
      ),
      h(
        Text,
        { color: COLORS.muted },
        nextRemaining <= 0 && state.nextRunAt
          ? "  starting next scan …"
          : "  ·  Esc to stop"
      )
    );
  }

  return h(
    Box,
    { flexDirection: "column" },
    savedLine,
    h(Text, { color: COLORS.muted }, `    Enter finish early  ·  auto-closing in ${remaining}s`)
  );
}

function HistoryPopup({ state, cardWidth }) {
  const history = state.history || [];
  const inner = Math.max(30, cardWidth - 4);
  const runs = history
    .slice()
    .reverse()
    .slice(0, Math.max(5, Math.min(12, history.length)));
  return h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: COLORS.violet,
      paddingX: 1,
      width: cardWidth,
    },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(Text, { color: COLORS.violet, bold: true }, "⌘  SCRAPE HISTORY"),
      h(
        Text,
        { color: COLORS.muted },
        `${history.length} run${history.length === 1 ? "" : "s"} this command`
      )
    ),
    h(Text, null, " "),
    runs.length === 0
      ? h(Text, { color: COLORS.muted }, "  No runs have started yet.")
      : h(
          Box,
          { flexDirection: "column" },
          ...runs.map((run, i) => {
            const current = run.runNumber === state.runNumber;
            const tag = `RUN #${String(run.runNumber).padStart(2, "0")}`;
            return h(
              Text,
              { key: i, wrap: "truncate" },
              h(
                Text,
                { color: current ? COLORS.sky : COLORS.muted, bold: current },
                `  ${current ? "▸" : " "} ${tag}  `
              ),
              h(Text, { color: current ? COLORS.white : COLORS.text }, "·  "),
              h(
                Text,
                { color: current ? COLORS.white : COLORS.muted },
                clip(run.runAt || "—", Math.max(18, inner - 30))
              ),
              h(
                Text,
                { color: current ? COLORS.sky : COLORS.emerald, bold: current },
                `   ${current ? "● current" : "✓ done"}`
              )
            );
          })
        ),
    h(Text, null, " "),
    h(Text, { color: COLORS.muted }, "  c close  ·  the alarm keeps running")
  );
}

/* ------------------------------------------------------------------ */
/* views                                                               */
/* ------------------------------------------------------------------ */

function CycleView({ state, rowsAvailable, layout, spin, now, isFinalizing }) {
  const { cardWidth, marginLeft } = layout;
  const innerWidth = Math.max(40, cardWidth - 4);
  const completed = (state.links || []).filter(
    (l) => l.status === "done" || l.status === "failed"
  );
  const latest = completed.length > 0 ? completed[completed.length - 1] : null;
  const fixedLines = 7 + 2 + 3 + (isFinalizing ? 4 : 0) + 2;
  const maxFactLines = Math.max(3, rowsAvailable - fixedLines - 1);
  const spacedFacts = rowsAvailable >= 30;

  return h(
    Box,
    { flexDirection: "column", marginLeft },
    h(Header, { state, cardWidth, spin }),
    h(
      Box,
      { flexDirection: "column", marginLeft: 2, marginTop: 1 },
      h(Rail, {
        links: state.links,
        width: Math.max(20, innerWidth),
        now,
      })
    ),
    h(
      Box,
      { flexDirection: "column", marginLeft: 2, marginTop: 1 },
      h(StatusBlock, { state, spin, cardWidth })
    ),
    isFinalizing
      ? h(
          Box,
          { flexDirection: "column", marginLeft: 2, marginTop: 1 },
          h(AllProcessedBanner, {
            state,
            now,
            width: innerWidth,
            spin,
          })
        )
      : null,
    latest
      ? h(
          Box,
          { flexDirection: "column", marginLeft: 2, marginTop: 1 },
          h(CompletedLinkCard, {
            link: latest,
            width: Math.max(40, cardWidth - 4),
            maxFactLines,
            spaced: spacedFacts,
          })
        )
      : null
  );
}

function SummaryView({ state, layout, spin }) {
  const { cardWidth, marginLeft, rows } = layout;
  const data = state.rows || [];
  const n = data.length;
  const gaps = Math.max(0, n - 1);
  const footerLines = state.repeatMinutes ? 4 : 2;
  const headerAndFooter = 5 + 1 + 1 + footerLines;
  let mode = "card";
  let needed = 5 * n + gaps + headerAndFooter;
  if (needed > rows) {
    needed = 4 * n + gaps + headerAndFooter;
    mode = needed <= rows ? "double" : "single";
  }
  const now = Date.now();
  return h(
    Box,
    { flexDirection: "column", marginLeft },
    h(Header, { state, cardWidth, spin }),
    h(Text, null, " "),
    ...data.map((row, i) => {
      const item =
        mode === "card"
          ? h(SummaryCard, {
              row,
              index: i + 1,
              width: cardWidth,
            })
          : h(CompactSummaryLine, {
              row,
              index: i + 1,
              width: cardWidth - 2,
              twoLine: mode === "double",
            });
      return h(
        Box,
        {
          key: i,
          flexDirection: "column",
          marginTop: i > 0 ? 1 : 0,
        },
        item
      );
    }),
    n === 0
      ? h(Text, { color: COLORS.muted }, "  No links were found in link.txt.")
      : null,
    h(Text, null, " "),
    h(Box, { flexDirection: "column", marginLeft: 0 },
      h(SummaryFooter, { state, now, width: cardWidth, spin })
    )
  );
}

/* ------------------------------------------------------------------ */
/* app                                                                 */
/* ------------------------------------------------------------------ */

function App() {
  const { exit } = useApp();
  const { isRawModeSupported } = useStdin();
  const { columns, rows } = useTerminalSize();
  const [state, setState] = useState(initialState);
  const [now, setNow] = useState(Date.now());
  const [historyOpen, setHistoryOpen] = useState(false);
  const spinRef = useRef(0);
  const exitedRef = useRef(false);
  const processedRef = useRef(0);

  const requestExit = () => {
    if (exitedRef.current) return;
    exitedRef.current = true;
    exit();
  };

  // Animation / countdown ticker.
  useEffect(() => {
    const timer = setInterval(() => {
      spinRef.current += 1;
      setNow(Date.now());
    }, 80);
    return () => clearInterval(timer);
  }, []);

  // Read events from the JSONL event file written by alarm.py.
  useEffect(() => {
    const eventPath = process.env.ALARM_UI_EVENTS;
    if (!eventPath) {
      return undefined;
    }
    const timer = setInterval(() => {
      let content = "";
      try {
        content = fs.readFileSync(eventPath, "utf8");
      } catch {
        return;
      }
      const complete = content.split("\n").slice(0, -1);
      if (complete.length <= processedRef.current) {
        return;
      }
      const fresh = complete.slice(processedRef.current);
      processedRef.current = complete.length;
      const events = [];
      let shutdown = false;
      for (const line of fresh) {
        try {
          const event = JSON.parse(line);
          events.push(event);
          if (event.type === "shutdown") shutdown = true;
        } catch {
          // Ignore a partial or malformed line.
        }
      }
      if (events.length > 0) {
        setState((prev) => events.reduce(applyEvent, prev));
      }
      if (shutdown) {
        requestExit();
      }
    }, 70);
    return () => clearInterval(timer);
  }, []);

  // Mode transitions driven by time.
  useEffect(() => {
    if (state.mode === "finalizing" && state.assemblyEndsAt > 0 && now >= state.assemblyEndsAt) {
      setState((prev) =>
        prev.mode === "finalizing" ? { ...prev, mode: "summary" } : prev
      );
    }
  }, [now, state.mode, state.assemblyEndsAt]);

  useEffect(() => {
    if (state.mode !== "summary" || state.summaryEndsAt <= 0) {
      return;
    }
    if (now < state.summaryEndsAt) {
      return;
    }
    if (!state.repeatMinutes && !historyOpen) {
      requestExit();
    }
  }, [now, state.mode, state.summaryEndsAt, state.repeatMinutes, historyOpen]);

  useInput(
    (input, key) => {
      if (historyOpen) {
        if (input === "c" || input === "C" || key.escape) {
          setHistoryOpen(false);
          return;
        }
        if (input === "q" || input === "Q") {
          requestExit();
        }
        return;
      }
      if (input === "h" || input === "H") {
        setHistoryOpen(true);
        return;
      }
      if (key.escape || input === "q" || input === "Q") {
        requestExit();
        return;
      }
      if (key.return || input === " ") {
        const stamp = Date.now();
        if (state.mode === "finalizing") {
          setState((prev) => ({
            ...prev,
            mode: "summary",
            assemblyEndsAt: stamp,
            summaryEndsAt: stamp + Math.max(1500, prev.holdMs || 0),
          }));
        } else if (state.mode === "summary") {
          if (!state.repeatMinutes) {
            requestExit();
          }
        }
      }
    },
    { isActive: isRawModeSupported === true }
  );

  const cardWidth = Math.max(60, Math.min(columns - 2, 128));
  const marginLeft = Math.max(0, Math.floor((columns - cardWidth) / 2));
  const layout = { columns, rows, cardWidth, marginLeft };

  if (historyOpen) {
    return h(
      Box,
      { flexDirection: "column", marginLeft },
      h(Header, { state, cardWidth, spin: spinRef.current }),
      h(Text, null, " "),
      h(HistoryPopup, { state, cardWidth })
    );
  }

  if (state.mode === "waiting") {
    const spinChar = SPINNER_FRAMES[spinRef.current % SPINNER_FRAMES.length];
    return h(
      Box,
      { flexDirection: "column", marginLeft },
      h(Header, { state, cardWidth, spin: spinRef.current }),
      h(
        Text,
        { color: COLORS.muted },
        `  ${spinChar} preparing the alarm …`
      )
    );
  }

  if (state.mode === "summary") {
    return h(SummaryView, {
      state,
      layout,
      spin: spinRef.current,
    });
  }

  return h(CycleView, {
    state,
    rowsAvailable: rows,
    layout,
    spin: spinRef.current,
    now,
    isFinalizing: state.mode === "finalizing",
  });
}

/* ------------------------------------------------------------------ */
/* entry                                                               */
/* ------------------------------------------------------------------ */

const app = render(h(App), { exitOnCtrlC: true });
await app.waitUntilExit();
