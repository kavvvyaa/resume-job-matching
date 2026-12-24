import React from "react";
import { render, Box, Text } from "ink";

const h = React.createElement;

function SuccessCard({ url, path, chars }) {
  return h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "round",
      borderColor: "green",
      paddingX: 1,
      marginY: 0,
    },
    h(Text, { color: "green", bold: true }, "✓ Page scraped successfully"),
    h(
      Box,
      { flexDirection: "row", marginTop: 1 },
      h(Box, { width: 18 }, h(Text, { color: "gray" }, "URL:")),
      h(Text, { color: "cyan", wrap: "wrap" }, url)
    ),
    h(
      Box,
      { flexDirection: "row" },
      h(Box, { width: 18 }, h(Text, { color: "gray" }, "Characters saved:")),
      h(Text, { color: "yellow", bold: true }, String(chars.toLocaleString()))
    ),
    h(
      Box,
      { flexDirection: "row" },
      h(Box, { width: 18 }, h(Text, { color: "gray" }, "Saved to:")),
      h(Text, { color: "white", wrap: "wrap" }, path)
    )
  );
}

function parseMeta() {
  const raw = process.env.SCRAPE_META || process.argv[2];
  if (!raw) {
    throw new Error("Missing scrape metadata (SCRAPE_META).");
  }
  const meta = JSON.parse(raw);
  if (!meta || typeof meta.url !== "string" || typeof meta.path !== "string") {
    throw new Error("Scrape metadata must include url and path.");
  }
  return {
    url: meta.url,
    path: meta.path,
    chars: Number.isFinite(Number(meta.chars)) ? Number(meta.chars) : 0,
  };
}

async function main() {
  let meta;
  try {
    meta = parseMeta();
  } catch (error) {
    console.error(`scrape_ui: ${error.message}`);
    process.exit(1);
  }

  const app = render(h(SuccessCard, meta), {
    exitOnCtrlC: true,
  });

  // Auto-close shortly after the card is painted.
  setTimeout(() => app.unmount(), 900);
  await app.waitUntilExit();
}

main();
