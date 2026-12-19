import { defineConfig } from "vitest/config"

// The suites build on the same schemas and query definitions. Load them once per worker.
export default defineConfig({ test: { isolate: false } })
