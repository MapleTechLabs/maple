---
"@maple-dev/vite": minor
---

`mapleLocal()` runs a Maple local server beside `vite dev`. Each project gets its own store in `.maple/local/data` and its own port, so its telemetry never mixes with another project's or with `~/.maple/data`. The server starts with the dev server, stays up across Vite restarts and stops when the dev server closes. The browser bundle gets its URL as `import.meta.env.VITE_MAPLE_ENDPOINT`, server code Vite runs gets `MAPLE_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT`, and the startup banner links the dashboard. `mode: "memory"` keeps telemetry for one run only. It needs the Maple CLI (`maple`) on PATH, or `MAPLE_BIN`. `vite build`, `vite preview` and Vitest are unaffected.
