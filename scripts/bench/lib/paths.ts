import os from "node:os"
import path from "node:path"

/** The fake API origin baked into both builds; the harness answers it with `page.route`. */
export const BENCH_API_ORIGIN = "http://bench-api.maple.test"

/** The Electric shape proxy, on its own origin so its long polls never take the API's connections. */
export const BENCH_SYNC_ORIGIN = "http://bench-sync.maple.test"

/** Where `prepare.ts` puts the two worktrees unless `--dir` says otherwise. */
export const defaultWorkDir = process.env.MAPLE_BENCH_DIR ?? path.join(os.tmpdir(), "maple-ui-bench")

export const sideDir = (workDir: string, side: string): string => path.join(workDir, `wt-${side}`)
