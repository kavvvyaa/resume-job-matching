import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import React, { useEffect, useState } from "react";
import { render, Box, Text, useApp, useInput, useStdout } from "ink";

const h = React.createElement;

/** Parse RFC-4180 style CSV into an array of row arrays. */
function parseCsv(text) {
  const source = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      field = "";
      if (row.some((cell) => cell !== "")) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell !== "")) {
      rows.push(row);
    }
  }

  if (rows.length === 0) {
    return [];
  }
  const headers = rows[0].map((header) => header.trim());
  return rows.slice(1).map((cells) => {
    const record = {};
    headers.forEach((header, index) => {
      record[header] = (cells[index] ?? "").trim();
    });
    return record;
  });
}

function truncate(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (width <= 1) {
    return "";
  }
  if (text.length <= width) {
    return text.padEnd(width, " ");
  }
  return `${text.slice(0, width - 1)}…`;
}

function wrapText(value, width) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) {
    return [""];
  }
  const lines = [];
  let current = "";
  for (const word of text.split(" ")) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines;
}

function scoreBar(score) {
  const numeric = Math.max(0, Math.min(100, Number(score) || 0));
  const filled = Math.round((numeric / 100) * 5);
  return `${
    "█".repeat(filled) + "░".repeat(5 - filled)
  } ${String(numeric).padStart(3, " ")}%`;
}

function parseDraft(raw) {
  const text = String(raw ?? "").trim();
  const match = text.match(/^Subject:\s*(.*?)\s*\|\s*Body:\s*([\s\S]*)$/i);
  if (match) {
    return { subject: match[1].trim(), body: match[2].trim() };
  }
  return { subject: "", body: text };
}

function printPlain(rows, csvPath) {
  const width = Math.max(48, Math.min(92, (process.stdout.columns || 96) - 4));
  const rule = "─".repeat(width);
  const lines = [`Matched Jobs (${rows.length}) — ${csvPath}`, rule];
  const wrapWidth = Math.max(30, width - 18);

  rows.forEach((row, index) => {
    if (index > 0) {
      lines.push(rule);
    }
    lines.push(
      `#${row["Rank"] || index + 1}  ${row["Job Title"] || ""} — ${
        row["Company"] || ""
      }  (${row["Match Score (%)"] || "?"}% match)`
    );
    const addField = (label, value) => {
      const wrapped = wrapText(value || "—", wrapWidth);
      lines.push(`${label.padEnd(17)}${wrapped[0]}`);
      wrapped.slice(1).forEach((line) => lines.push(`${" ".repeat(17)}${line}`));
    };
    addField("Company:", row["Company"]);
    addField("Location:", row["Location"]);
    addField("Date Posted:", row["Date Posted"]);
    addField("Match Score:", `${row["Match Score (%)"] || "?"}%`);
    addField("Matched Skills:", row["Matched Skills"]);
    addField("Contact Details:", row["Contact Details"]);
    addField("Reason:", row["Reason"]);
    const draft = parseDraft(row["Draft Mail"]);
    if (draft.subject) {
      addField("Subject:", draft.subject);
    }
    addField("Draft Mail:", draft.body);
  });

  lines.push(rule);
  console.log(lines.join("\n"));
}

function Field({ label, value, color = "white", labelWidth = 17 }) {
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
      h(Text, { color, wrap: "wrap" }, String(value || "—"))
    )
  );
}

function ResultsApp({ rows, csvPath }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [selected, setSelected] = useState(0);
  const [width, setWidth] = useState(stdout.columns || 100);

  useEffect(() => {
    const onResize = () => setWidth(stdout.columns || 100);
    stdout.on("resize", onResize);
    return () => stdout.off("resize", onResize);
  }, [stdout]);

  useInput((input, key) => {
    if (input === "q" || input === "Q" || key.escape) {
      exit();
      return;
    }
    if (key.downArrow || input === "j") {
      setSelected((current) => (current + 1) % rows.length);
    } else if (key.upArrow || input === "k") {
      setSelected((current) => (current - 1 + rows.length) % rows.length);
    }
  });

  const showContact = width >= 108;
  const titleWidth = Math.max(
    18,
    Math.min(40, width - (showContact ? 81 : 52))
  );
  const companyWidth = Math.max(16, Math.min(26, width - titleWidth - 22));
  const detailWidth = Math.max(44, Math.min(width - 1, 130));
  const selectedRow = rows[selected] || rows[0];
  const draft = parseDraft(selectedRow["Draft Mail"]);
  const ruleWidth = Math.max(20, detailWidth - 4);

  const headerRow = h(
    Box,
    { flexDirection: "row" },
    h(Box, { width: 5 }, h(Text, { color: "gray", bold: true }, "")),
    h(Box, { width: 13 }, h(Text, { color: "gray", bold: true }, "SCORE")),
    h(
      Box,
      { width: titleWidth },
      h(Text, { color: "gray", bold: true }, "JOB TITLE")
    ),
    h(
      Box,
      { width: showContact ? companyWidth : undefined },
      h(Text, { color: "gray", bold: true }, "COMPANY")
    ),
    showContact
      ? h(
          Box,
          { width: 27 },
          h(Text, { color: "gray", bold: true }, "CONTACT DETAILS")
        )
      : null
  );

  const tableRows = rows.map((row, index) => {
    const isSelected = index === selected;
    const textColor = isSelected ? "cyan" : undefined;
    return h(
      Box,
      { key: index, flexDirection: "row" },
      h(
        Box,
        { width: 5 },
        h(
          Text,
          { color: isSelected ? "green" : "gray", bold: isSelected },
          `${isSelected ? "❯" : " "} ${row["Rank"] || index + 1}`.padEnd(4)
        )
      ),
      h(
        Box,
        { width: 13 },
        h(
          Text,
          { color: isSelected ? "green" : "gray", bold: isSelected },
          scoreBar(row["Match Score (%)"])
        )
      ),
      h(
        Box,
        { width: titleWidth },
        h(
          Text,
          { color: textColor, bold: isSelected, wrap: "truncate-end" },
          truncate(row["Job Title"], titleWidth)
        )
      ),
      h(
        Box,
        { width: showContact ? companyWidth : undefined },
        h(
          Text,
          { color: textColor, bold: isSelected, wrap: "truncate-end" },
          truncate(row["Company"], showContact ? companyWidth : Math.max(16, width - titleWidth - 24))
        )
      ),
      showContact
        ? h(
            Box,
            { width: 27 },
            h(
              Text,
              { color: textColor, wrap: "truncate-end" },
              truncate(row["Contact Details"], 26)
            )
          )
        : null
    );
  });

  return h(
    Box,
    { flexDirection: "column", paddingX: 1 },
    h(
      Box,
      { flexDirection: "row", justifyContent: "space-between" },
      h(
        Text,
        { color: "cyan", bold: true },
        `Matched Jobs — Top ${rows.length}`
      ),
      h(Text, { color: "gray" }, csvPath)
    ),
    h(
      Text,
      { color: "gray" },
      `Resume matches ranked by AI · ${rows.length} result${
        rows.length === 1 ? "" : "s"
      }`
    ),
    h(Box, { marginTop: 1, flexDirection: "column" }, headerRow, ...tableRows),
    h(
      Box,
      {
        marginTop: 1,
        flexDirection: "column",
        borderStyle: "round",
        borderColor: "cyan",
        paddingX: 1,
        width: detailWidth,
      },
      h(
        Box,
        { flexDirection: "row", justifyContent: "space-between" },
        h(
          Text,
          { color: "cyan", bold: true, wrap: "truncate-end" },
          `${selectedRow["Job Title"]} — ${selectedRow["Company"]}`
        ),
        h(
          Text,
          { color: "green", bold: true },
          `${selectedRow["Match Score (%)"] || "?"}% match`
        )
      ),
      h(
        Text,
        { color: "gray" },
        [
          selectedRow["Location"],
          selectedRow["Date Posted"]
            ? `Posted ${selectedRow["Date Posted"]}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ")
      ),
      h(Box, { marginTop: 1, flexDirection: "column" },
        h(Field, { label: "Matched Skills:", value: selectedRow["Matched Skills"] }),
        h(Field, { label: "Contact Details:", value: selectedRow["Contact Details"], color: "green" }),
        h(Field, { label: "Reason:", value: selectedRow["Reason"] })
      ),
      h(
        Text,
        { color: "gray" },
        "─".repeat(ruleWidth)
      ),
      h(Text, { color: "cyan", bold: true }, "Draft Mail"),
      draft.subject
        ? h(Field, { label: "Subject:", value: draft.subject })
        : null,
      h(Field, { label: "Body:", value: draft.body })
    ),
    h(
      Text,
      { color: "gray" },
      "↑/↓ or j/k select job   ·   q quit"
    )
  );
}

function main() {
  const args = process.argv.slice(2);
  const plainOnly = args.includes("--plain");
  const csvPath = args.find((arg) => arg !== "--plain");
  if (!csvPath) {
    console.error("Usage: node results_ui.js <matched_result.csv> [--plain]");
    process.exit(1);
  }

  let raw;
  try {
    raw = fs.readFileSync(csvPath, "utf8");
  } catch (error) {
    console.error(`results_ui: could not read ${csvPath}: ${error.message}`);
    process.exit(1);
  }

  const rows = parseCsv(raw);
  if (rows.length === 0) {
    console.error(`results_ui: no result rows found in ${csvPath}`);
    process.exit(1);
  }

  if (plainOnly || !process.stdout.isTTY) {
    printPlain(rows, csvPath);
    return;
  }

  const app = render(h(ResultsApp, { rows, csvPath }), {
    exitOnCtrlC: true,
  });
  app.waitUntilExit();
}

export { ResultsApp, parseCsv };

const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (currentFile === entryFile) {
  main();
}
