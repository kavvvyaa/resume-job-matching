import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import React, { useEffect, useRef, useState } from "react";
import { render, Box, Text, useApp, useInput, useStdin, useStdout } from "ink";

const h = React.createElement;
const DEFAULT_PAUSE_MS = 10000;

function resolvePauseMs(data) {
  const fromData = Number(data?.pauseMs);
  if (Number.isFinite(fromData) && fromData > 0) {
    return fromData;
  }
  const fromEnv = Number(process.env.PIPELINE_STAGE_PAUSE_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return DEFAULT_PAUSE_MS;
}

export function truncate(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (width <= 1) {
    return "";
  }
  if (text.length <= width) {
    return text.padEnd(width, " ");
  }
  return `${text.slice(0, width - 1)}…`;
}

function clip(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (width <= 1) {
    return "";
  }
  return text.length <= width ? text : `${text.slice(0, width - 1)}…`;
}

function wrapText(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  const limit = Math.max(1, Math.floor(Number(width) || 0));
  if (!text) {
    return [""];
  }
  const lines = [];
  let current = "";
  for (const word of text.split(" ")) {
    if (word.length > limit) {
      if (current) {
        lines.push(current);
        current = "";
      }
      let rest = word;
      while (rest.length > limit) {
        lines.push(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
      current = rest;
    } else if (!current) {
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

function scoreColor(score) {
  const numeric = Number(score) || 0;
  if (numeric >= 85) {
    return "green";
  }
  if (numeric >= 70) {
    return "yellow";
  }
  return "red";
}

function formatBodyLines(value, width) {
  const raw = String(value ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = [];
  for (const line of raw.split("\n")) {
    const cleaned = line.trim();
    if (!cleaned) {
      if (lines.length > 0 && lines[lines.length - 1] !== "") {
        lines.push("");
      }
    } else {
      lines.push(...wrapText(cleaned, width));
    }
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function statusStyle(status) {
  switch (status) {
    case "Sent":
      return { color: "green", icon: "●", label: "SENT" };
    case "Not Sent":
      return { color: "yellow", icon: "○", label: "NOT SENT" };
    case "Dry Run":
      return { color: "yellow", icon: "◆", label: "DRY RUN" };
    case "Failed":
      return { color: "red", icon: "✖", label: "FAILED" };
    default:
      return { color: "gray", icon: "○", label: String(status || "PENDING").toUpperCase() };
  }
}

function stepStyle(status) {
  switch (status) {
    case "done":
      return { icon: "✔", color: "green" };
    case "warn":
      return { icon: "!", color: "yellow" };
    case "skip":
      return { icon: "–", color: "gray" };
    default:
      return { icon: "•", color: "gray" };
  }
}

function useTerminalWidth() {
  const { stdout } = useStdout();
  const [width, setWidth] = useState(stdout.columns || 100);
  useEffect(() => {
    const onResize = () => setWidth(stdout.columns || 100);
    stdout.on("resize", onResize);
    return () => stdout.off("resize", onResize);
  }, [stdout]);
  return width;
}

function useAutoExit(delayMs, enabled = true) {
  const { exit } = useApp();
  const [remaining, setRemaining] = useState(Math.ceil(delayMs / 1000));
  useEffect(() => {
    if (!enabled || !delayMs) {
      return undefined;
    }
    const started = Date.now();
    setRemaining(Math.ceil(delayMs / 1000));
    const timer = setTimeout(() => exit(), delayMs);
    const ticker = setInterval(() => {
      const left = Math.max(
        0,
        Math.ceil((delayMs - (Date.now() - started)) / 1000)
      );
      setRemaining(left);
    }, 250);
    return () => {
      clearTimeout(timer);
      clearInterval(ticker);
    };
  }, [delayMs, enabled, exit]);
  return enabled ? remaining : 0;
}

function Field({ label, value, color = "white", labelWidth = 16, dim = false }) {
  return h(
    Box,
    { flexDirection: "row" },
    h(
      Box,
      { width: labelWidth, flexShrink: 0 },
      h(Text, { color: "gray" }, label)
    ),
    h(
      Box,
      { flexGrow: 1 },
      h(Text, { color, wrap: "wrap", dimColor: dim }, String(value || "—"))
    )
  );
}

function Chip({ label, value, color }) {
  return h(
    Box,
    { flexDirection: "row", marginRight: 2 },
    h(Text, { color: "gray" }, `${label} `),
    h(Text, { color, bold: true }, String(value))
  );
}

function computeNameColumns(applications, availableWidth) {
  const maxRoleLen = Math.max(
    4,
    ...applications.map((app) => String(app.jobTitle || "").length)
  );
  const maxCompanyLen = Math.max(
    7,
    ...applications.map((app) => String(app.company || "").length)
  );
  const available = Math.max(22, availableWidth);
  if (maxRoleLen + maxCompanyLen <= available) {
    const extra = available - maxRoleLen - maxCompanyLen;
    const roleExtra = Math.floor(extra * 0.55);
    return {
      roleWidth: maxRoleLen + roleExtra,
      companyWidth: maxCompanyLen + extra - roleExtra,
    };
  }
  const totalNeed = maxRoleLen + maxCompanyLen;
  const minRole = 8;
  const minCompany = 7;
  let roleWidth = Math.max(
    minRole,
    Math.min(maxRoleLen, Math.floor((available * maxRoleLen) / totalNeed))
  );
  let companyWidth = available - roleWidth;
  if (companyWidth < minCompany) {
    companyWidth = minCompany;
    roleWidth = Math.max(minRole, available - companyWidth);
  }
  if (roleWidth + companyWidth > available) {
    roleWidth = Math.max(4, available - companyWidth);
  }
  return { roleWidth, companyWidth };
}

function computeTableLayout(applications, tableWidth, { includeStatus = true } = {}) {
  const gap = tableWidth >= 86 ? 2 : 1;
  const rankWidth = Math.max(
    2,
    ...applications.map((app, index) => String(app.rank || index + 1).length + 1)
  );
  const scoreWidth = 5;
  const statusWidth = includeStatus
    ? Math.max(
        6,
        ...applications.map((app) => {
          const style = statusStyle(app.status);
          return `${style.icon} ${style.label}`.length;
        })
      )
    : 0;
  const fixed =
    rankWidth + scoreWidth + statusWidth + gap * (includeStatus ? 4 : 3);
  const availableForNames = Math.max(18, tableWidth - fixed);
  const { roleWidth, companyWidth } = computeNameColumns(applications, availableForNames);
  return {
    gap,
    rankWidth,
    scoreWidth,
    statusWidth,
    roleWidth,
    companyWidth,
    availableForNames,
  };
}

function MatchStageApp({ data }) {
  const { exit } = useApp();
  const width = useTerminalWidth();
  const cached = data.aiSource === "cached";
  const applications = data.applications || [];
  const summary = data.summary || {};
  const pauseMs = resolvePauseMs(data);
  const { isRawModeSupported } = useStdin();
  const remaining = useAutoExit(pauseMs);

  useInput(
    (input, key) => {
      if (key.return || input === " " || key.escape || input === "q") {
        exit();
      }
    },
    { isActive: isRawModeSupported === true }
  );

  const contentWidth = Math.max(56, width - 2);
  const cardWidth = Math.min(contentWidth, 132);
  const tableWidth = Math.max(48, cardWidth - 4);
  const { gap, rankWidth, scoreWidth, roleWidth, companyWidth } = computeTableLayout(
    applications,
    tableWidth,
    { includeStatus: false }
  );
  const reasonIndent = rankWidth + gap + scoreWidth + gap;
  const reasonWidth = Math.max(12, roleWidth - 2);
  const total = summary.matched ?? applications.length;

  const header = h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: cached ? "yellow" : "cyan",
      paddingX: 1,
      width: cardWidth,
    },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(Text, { color: "cyan", bold: true }, "✦  AI JOB MATCH  ✦"),
      h(
        Text,
        { color: cached ? "yellow" : "green", bold: true },
        cached ? "[2/4]  CACHED RESULT" : "[2/4]  FRESH MATCH"
      )
    ),
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(
        Box,
        { flexGrow: 1, marginRight: 2 },
        h(Text, { color: "gray", wrap: "truncate-end" }, data.url || "")
      ),
      h(
        Text,
        { color: "gray" },
        `${total} job${total === 1 ? "" : "s"} ranked`
      )
    )
  );

  const notice = h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: cached ? "yellow" : "cyan",
      paddingX: 1,
      width: cardWidth,
      marginTop: 1,
    },
    h(
      Text,
      { color: cached ? "yellow" : "green", bold: true },
      cached
        ? "✓ Jobs already compared against your resume by AI"
        : "✓ AI comparison complete"
    ),
    h(
      Text,
      { color: "white" },
      cached
        ? "Reusing the saved result — scrape and AI matching were skipped."
        : "Scraped jobs were compared against your resume with AI."
    ),
    h(
      Box,
      { flexDirection: "row", marginTop: 1 },
      h(Text, { color: "gray" }, "Result CSV  "),
      h(Text, { color: "green", wrap: "truncate-end" }, data.resultCsv || "—")
    )
  );

  const tableHeader = h(
    Box,
    { flexDirection: "row" },
    h(
      Box,
      { width: rankWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "#")
    ),
    h(
      Box,
      { width: scoreWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "SCORE")
    ),
    h(
      Box,
      { width: roleWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "ROLE")
    ),
    h(Box, { width: companyWidth }, h(Text, { color: "gray", bold: true }, "COMPANY"))
  );

  const jobBlocks = applications.map((app, index) => {
    const isSelected = index === 0;
    const reasonLines = wrapText(app.reason || "—", reasonWidth);
    return h(
      Box,
      { key: index, flexDirection: "column", marginTop: index === 0 ? 0 : 1 },
      h(
        Box,
        { flexDirection: "row" },
        h(
          Box,
          { width: rankWidth, marginRight: gap },
          h(
            Text,
            { color: isSelected ? "cyan" : "gray", bold: isSelected },
            `${isSelected ? "❯" : " "}${app.rank || index + 1}`.padEnd(rankWidth)
          )
        ),
        h(
          Box,
          { width: scoreWidth, marginRight: gap },
          h(
            Text,
            { color: scoreColor(app.matchScore), bold: isSelected },
            `${app.matchScore ?? "?"}%`.padStart(scoreWidth)
          )
        ),
        h(
          Box,
          { width: roleWidth, marginRight: gap },
          h(
            Text,
            { color: isSelected ? "cyan" : "white", bold: isSelected, wrap: "truncate-end" },
            truncate(app.jobTitle, roleWidth)
          )
        ),
        h(
          Box,
          { width: companyWidth },
          h(
            Text,
            { color: "white", bold: isSelected, wrap: "truncate-end" },
            truncate(app.company, companyWidth)
          )
        )
      ),
      ...reasonLines.map((line, lineIndex) =>
        h(
          Text,
          { key: lineIndex, color: "gray" },
          `${" ".repeat(reasonIndent)}${lineIndex === 0 ? "↳ " : "  "}${line}`
        )
      )
    );
  });

  return h(
    Box,
    { flexDirection: "column", paddingX: 1 },
    header,
    notice,
    h(
      Box,
      { flexDirection: "column", width: cardWidth, paddingX: 2, marginTop: 1 },
      tableHeader,
      ...jobBlocks
    ),
    h(
      Box,
      { marginTop: 1 },
      h(
        Text,
        { color: "gray" },
        remaining > 0
          ? `Continuing to [3/4] in ${remaining}s…  ·  Enter to continue now`
          : "Continuing to [3/4] email & log check…"
      )
    )
  );
}

function EmailStageApp({ data }) {
  const { exit } = useApp();
  const width = useTerminalWidth();
  const applications = data.applications || [];
  const summary = data.summary || {};
  const isDryRun = data.mode === "dry-run";
  const promptMode = Boolean(data.prompt);
  const pauseMs = resolvePauseMs(data);
  const decidedRef = useRef(false);
  const { isRawModeSupported } = useStdin();
  const remaining = useAutoExit(pauseMs, !promptMode);

  const decide = (value) => {
    if (decidedRef.current) {
      return;
    }
    decidedRef.current = true;
    if (data.decisionFile) {
      try {
        fs.writeFileSync(data.decisionFile, value, "utf8");
      } catch {
        // Missing decision file is treated as "no" by the pipeline.
      }
    }
    exit();
  };

  useInput(
    (input, key) => {
      if (!promptMode) {
        if (key.return || input === " " || key.escape || input === "q") {
          exit();
        }
        return;
      }
      const answer = String(input || "").toLowerCase();
      if (answer === "y") {
        decide("yes");
      } else if (answer === "n" || answer === "q" || key.escape) {
        decide("no");
      }
    },
    { isActive: isRawModeSupported === true }
  );

  const contentWidth = Math.max(56, width - 2);
  const cardWidth = Math.min(contentWidth, 132);
  const tableWidth = Math.max(48, cardWidth - 4);
  const { gap, rankWidth, scoreWidth, statusWidth, roleWidth, companyWidth } =
    computeTableLayout(applications, tableWidth, { includeStatus: true });
  const metaIndent = rankWidth + gap + scoreWidth + gap;
  const metaWidth = Math.max(20, tableWidth - metaIndent);

  const total = summary.total ?? applications.length;
  const sent =
    summary.sent ?? applications.filter((app) => app.status === "Sent").length;
  const pending =
    summary.pending ?? applications.filter((app) => app.status === "Not Sent").length;
  const prepared =
    summary.prepared ?? applications.filter((app) => app.status === "Dry Run").length;
  const rightSummary = isDryRun
    ? `${prepared} of ${total} prepared`
    : `${sent} of ${total} sent`;

  const header = h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: isDryRun ? "yellow" : "green",
      paddingX: 1,
      width: cardWidth,
    },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(Text, { color: "cyan", bold: true }, "✦  EMAIL & LOG STATUS  ✦"),
      h(
        Text,
        { color: isDryRun ? "yellow" : "green", bold: true },
        isDryRun ? "[3/4]  DRY RUN" : "[3/4]  LIVE RUN"
      )
    ),
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(
        Box,
        { flexGrow: 1, marginRight: 2 },
        h(Text, { color: "gray", wrap: "truncate-end" }, data.url || "")
      ),
      h(Text, { color: "gray" }, rightSummary)
    )
  );

  const tableHeader = h(
    Box,
    { flexDirection: "row" },
    h(
      Box,
      { width: rankWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "#")
    ),
    h(
      Box,
      { width: scoreWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "SCORE")
    ),
    h(
      Box,
      { width: roleWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "ROLE")
    ),
    h(
      Box,
      { width: companyWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "COMPANY")
    ),
    h(
      Box,
      { width: statusWidth },
      h(Text, { color: "gray", bold: true }, "STATUS")
    )
  );

  const jobBlocks = applications.map((app, index) => {
    const isSelected = index === 0;
    const style = statusStyle(app.status);
    let metaParts;
    let metaColor = "gray";
    if (app.status === "Sent") {
      metaParts = [
        `Sent ${app.sentAt || "—"}`,
        `Logged: ${app.logPath || "—"}`,
      ];
      metaColor = "green";
    } else if (app.status === "Failed") {
      metaParts = [`Failed: ${app.error || "SMTP error"}`];
      metaColor = "red";
    } else if (app.status === "Dry Run") {
      metaParts = ["Dry run — not sent, no log written"];
      metaColor = "yellow";
    } else {
      metaParts = ["Not sent yet — no log file"];
      metaColor = "yellow";
    }
    const metaLines = metaParts.flatMap((part) => wrapText(part, metaWidth));
    return h(
      Box,
      { key: index, flexDirection: "column", marginTop: index === 0 ? 0 : 1 },
      h(
        Box,
        { flexDirection: "row" },
        h(
          Box,
          { width: rankWidth, marginRight: gap },
          h(
            Text,
            { color: isSelected ? "cyan" : "gray", bold: isSelected },
            `${isSelected ? "❯" : " "}${app.rank || index + 1}`.padEnd(rankWidth)
          )
        ),
        h(
          Box,
          { width: scoreWidth, marginRight: gap },
          h(
            Text,
            { color: scoreColor(app.matchScore), bold: isSelected },
            `${app.matchScore ?? "?"}%`.padStart(scoreWidth)
          )
        ),
        h(
          Box,
          { width: roleWidth, marginRight: gap },
          h(
            Text,
            { color: isSelected ? "cyan" : "white", bold: isSelected, wrap: "truncate-end" },
            truncate(app.jobTitle, roleWidth)
          )
        ),
        h(
          Box,
          { width: companyWidth, marginRight: gap },
          h(
            Text,
            { color: "white", bold: isSelected, wrap: "truncate-end" },
            truncate(app.company, companyWidth)
          )
        ),
        h(
          Box,
          { width: statusWidth },
          h(
            Text,
            { color: style.color, bold: isSelected },
            `${style.icon} ${style.label}`.slice(0, statusWidth)
          )
        )
      ),
      ...metaLines.map((line, lineIndex) =>
        h(
          Text,
          { key: lineIndex, color: metaColor },
          `${" ".repeat(metaIndent)}${line}`
        )
      )
    );
  });

  const promptBox = promptMode
    ? h(
        Box,
        {
          flexDirection: "column",
          borderStyle: "round",
          borderColor: "yellow",
          paddingX: 1,
          width: cardWidth,
          marginTop: 1,
        },
        h(
          Text,
          { color: "yellow", bold: true },
          `✉  ${pending} email${pending === 1 ? "" : "s"} not sent yet`
        ),
        h(
          Text,
          { color: "white" },
          "Emails already sent and logged above will be skipped."
        ),
        h(
          Box,
          { flexDirection: "row", marginTop: 1 },
          h(Text, { color: "green", bold: true }, "[y] Yes, send now"),
          h(Text, { color: "gray" }, "      "),
          h(Text, { color: "red", bold: true }, "[n] No, end pipeline")
        )
      )
    : null;

  const footerText = promptMode
    ? "Press y to send the remaining email(s)  ·  n or Esc to end pipeline"
    : isDryRun
      ? `Dry run — nothing sent or logged  ·  [4/4] in ${remaining}s  ·  Enter to skip`
      : remaining > 0
        ? `Continuing to [4/4] in ${remaining}s…  ·  Enter to continue now`
        : "Continuing to [4/4] dashboard…";

  return h(
    Box,
    { flexDirection: "column", paddingX: 1 },
    header,
    h(
      Box,
      { flexDirection: "column", width: cardWidth, paddingX: 2, marginTop: 1 },
      tableHeader,
      ...jobBlocks
    ),
    promptBox,
    h(Box, { marginTop: 1 }, h(Text, { color: "gray" }, footerText))
  );
}

function PipelineApp({ data }) {
  const { exit } = useApp();
  const width = useTerminalWidth();
  const applications = data.applications || [];
  const [selected, setSelected] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const { isRawModeSupported } = useStdin();

  useInput(
    (input, key) => {
      if (input === "q" || input === "Q" || key.escape) {
        exit();
        return;
      }
      if (key.downArrow || input === "j") {
        if (applications.length > 0) {
          setSelected((current) => (current + 1) % applications.length);
          setExpanded(false);
        }
      } else if (key.upArrow || input === "k") {
        if (applications.length > 0) {
          setSelected(
            (current) => (current - 1 + applications.length) % applications.length
          );
          setExpanded(false);
        }
      } else if (key.return || input === " ") {
        setExpanded((current) => !current);
      }
    },
    { isActive: isRawModeSupported === true }
  );

  const contentWidth = Math.max(56, width - 2);
  const cardWidth = Math.min(contentWidth, 132);
  const tableWidth = Math.max(48, cardWidth - 4);
  const selectedApp = applications[selected] || applications[0] || null;
  const summary = data.summary || {};
  const isDryRun = data.mode === "dry-run";
  const steps = data.steps || [];
  const aiCached = data.aiSource === "cached";
  const { gap, rankWidth, scoreWidth, statusWidth, roleWidth, companyWidth } =
    computeTableLayout(applications, tableWidth, { includeStatus: true });

  const stepWidth = Math.max(
    12,
    Math.floor((tableWidth - Math.max(0, steps.length - 1)) / Math.max(1, steps.length))
  );
  const bodyPreviewWidth = Math.max(28, cardWidth - 22);
  const bodyText = selectedApp ? String(selectedApp.body || "") : "";
  const allBodyLines = formatBodyLines(bodyText, bodyPreviewWidth);
  const collapsedLines = allBodyLines.slice(0, 4);
  const bodyPreview = expanded
    ? allBodyLines.join("\n")
    : allBodyLines.length > 4
      ? `${collapsedLines.join("\n")}\n… Press Enter to view full draft`
      : allBodyLines.join("\n");

  const header = h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: isDryRun ? "yellow" : "cyan",
      paddingX: 1,
      width: cardWidth,
    },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(Text, { color: "cyan", bold: true }, "✦  JOB APPLICATION PIPELINE  ✦"),
      h(
        Text,
        { color: isDryRun ? "yellow" : "green", bold: true },
        `[4/4]  ${isDryRun ? "DRY RUN" : "LIVE RUN"}`
      )
    ),
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(
        Box,
        { flexGrow: 1, marginRight: 2 },
        h(Text, { color: "gray", wrap: "truncate-end" }, data.url || "")
      ),
      h(
        Text,
        { color: "gray" },
        h(
          Text,
          { color: aiCached ? "yellow" : "cyan" },
          aiCached ? "CACHED AI" : "FRESH AI"
        ),
        `  ·  ${data.durationSeconds ?? 0}s`
      )
    )
  );

  const stepRow = h(
    Box,
    { flexDirection: "row", width: cardWidth, paddingX: 2, marginTop: 1 },
    ...steps.map((step, index) => {
      const style = stepStyle(step.status);
      return h(
        Box,
        {
          key: index,
          flexDirection: "column",
          width: stepWidth,
          marginRight: index === steps.length - 1 ? 0 : 1,
        },
        h(
          Text,
          { color: style.color, bold: true },
          `${style.icon} ${String(step.label || "").toUpperCase()}`
        ),
        h(
          Text,
          { color: "gray", wrap: "truncate-end" },
          truncate(step.detail || "", stepWidth)
        )
      );
    })
  );

  const stats = h(
    Box,
    { flexDirection: "row", width: cardWidth, paddingX: 2, marginTop: 1 },
    h(Chip, { label: "MATCHED", value: summary.matched ?? applications.length, color: "cyan" }),
    h(Chip, {
      label: "APPLIED",
      value: isDryRun ? `${summary.prepared ?? 0} prepared` : summary.sent ?? 0,
      color: isDryRun ? "yellow" : "green",
    }),
    h(Chip, {
      label: "FAILED",
      value: summary.failed ?? 0,
      color: (summary.failed ?? 0) > 0 ? "red" : "gray",
    }),
    h(Chip, {
      label: "TOP SCORE",
      value: `${summary.topScore ?? 0}%`,
      color: scoreColor(summary.topScore ?? 0),
    })
  );

  const tableHeader = h(
    Box,
    { flexDirection: "row" },
    h(
      Box,
      { width: rankWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "#")
    ),
    h(
      Box,
      { width: scoreWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "SCORE")
    ),
    h(
      Box,
      { width: roleWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "ROLE")
    ),
    h(
      Box,
      { width: companyWidth, marginRight: gap },
      h(Text, { color: "gray", bold: true }, "COMPANY")
    ),
    h(
      Box,
      { width: statusWidth },
      h(Text, { color: "gray", bold: true }, "STATUS")
    )
  );

  const tableRows = applications.map((app, index) => {
    const isSelected = index === selected;
    const style = statusStyle(app.status);
    return h(
      Box,
      { key: index, flexDirection: "row" },
      h(
        Box,
        { width: rankWidth, marginRight: gap },
        h(
          Text,
          { color: isSelected ? "cyan" : "gray", bold: isSelected },
          `${isSelected ? "❯" : " "}${app.rank || index + 1}`.padEnd(rankWidth)
        )
      ),
      h(
        Box,
        { width: scoreWidth, marginRight: gap },
        h(
          Text,
          { color: scoreColor(app.matchScore), bold: isSelected },
          `${app.matchScore}%`.padStart(scoreWidth)
        )
      ),
      h(
        Box,
        { width: roleWidth, marginRight: gap },
        h(
          Text,
          { color: isSelected ? "cyan" : "white", bold: isSelected, wrap: "truncate-end" },
          truncate(app.jobTitle, roleWidth)
        )
      ),
      h(
        Box,
        { width: companyWidth, marginRight: gap },
        h(
          Text,
          { color: "white", bold: isSelected, wrap: "truncate-end" },
          truncate(app.company, companyWidth)
        )
      ),
      h(
        Box,
        { width: statusWidth },
        h(
          Text,
          { color: style.color, bold: isSelected },
          `${style.icon} ${style.label}`.slice(0, statusWidth)
        )
      )
    );
  });

  const selectedStatus = selectedApp ? statusStyle(selectedApp.status) : null;
  const detail = selectedApp
    ? h(
        Box,
        {
          flexDirection: "column",
          borderStyle: "round",
          borderColor: "gray",
          paddingX: 1,
          marginTop: 1,
          width: cardWidth,
        },
        h(
          Box,
          { flexDirection: "row", justifyContent: "space-between" },
          h(
            Box,
            { flexGrow: 1, marginRight: 2 },
            h(
              Text,
              { color: "cyan", bold: true, wrap: "truncate-end" },
              `${selectedApp.jobTitle} — ${selectedApp.company}`
            )
          ),
          h(
            Text,
            { color: scoreColor(selectedApp.matchScore), bold: true },
            `${selectedApp.matchScore}% match`
          )
        ),
        h(
          Text,
          { color: "gray", wrap: "truncate-end" },
          `${selectedApp.location || "—"} · Posted ${selectedApp.datePosted || "—"} · To: ${
            selectedApp.contact || "—"
          }`
        ),
        h(
          Box,
          { flexDirection: "column", marginTop: 1 },
          h(Field, {
            label: "Status",
            value: `${selectedStatus.icon} ${selectedStatus.label}`,
            color: selectedStatus.color,
          }),
          h(Field, {
            label: "Matched Skills",
            value: selectedApp.matchedSkills,
            color: "white",
          }),
          h(Field, {
            label: "Reason",
            value: selectedApp.reason,
            color: "white",
          }),
          h(Field, {
            label: "Subject",
            value: selectedApp.subject,
            color: "cyan",
          }),
          h(Field, {
            label: "Draft Body",
            value: bodyPreview,
            color: expanded ? "white" : "gray",
          }),
          selectedApp.status === "Sent" || selectedApp.sentAt
            ? h(Field, {
                label: "Sent At",
                value: selectedApp.sentAt || "—",
                color: "green",
              })
            : null,
          selectedApp.status === "Sent"
            ? h(Field, {
                label: "Log File",
                value: selectedApp.logPath || "—",
                color: "green",
              })
            : null,
          isDryRun
            ? h(Field, {
                label: "Log File",
                value: "Not written (dry run — no email sent)",
                color: "yellow",
              })
            : null,
          selectedApp.status === "Failed"
            ? h(Field, {
                label: "Error",
                value: selectedApp.error || "Unknown SMTP error",
                color: "red",
              })
            : null
        )
      )
    : null;

  const footer = h(
    Text,
    { color: "gray" },
    "↑/↓ or j/k select application   ·   Enter show/hide full draft   ·   q quit"
  );

  return h(
    Box,
    { flexDirection: "column", paddingX: 1 },
    header,
    stepRow,
    stats,
    h(
      Box,
      { flexDirection: "column", width: cardWidth, paddingX: 2, marginTop: 1 },
      tableHeader,
      ...tableRows
    ),
    detail,
    h(Box, { marginTop: 1 }, footer)
  );
}

function main() {
  const raw = process.env.PIPELINE_RESULT;
  if (!raw) {
    console.error("pipeline_ui: missing PIPELINE_RESULT environment variable");
    process.exit(1);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    console.error(`pipeline_ui: invalid PIPELINE_RESULT JSON: ${error.message}`);
    process.exit(1);
  }
  let element;
  if (data.view === "match") {
    element = h(MatchStageApp, { data });
  } else if (data.view === "email") {
    element = h(EmailStageApp, { data });
  } else {
    element = h(PipelineApp, { data });
  }
  const app = render(element, { exitOnCtrlC: true });
  app.waitUntilExit();
}

export { PipelineApp, MatchStageApp, EmailStageApp };

const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (currentFile === entryFile) {
  main();
}
