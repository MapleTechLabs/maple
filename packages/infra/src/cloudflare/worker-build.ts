import { Option } from "effect"

/** Workers runtime compatibility date for every Maple Worker (and the cold-path build scripts). */
export const WORKER_COMPATIBILITY_DATE = "2026-10-01"

/**
 * A Website Worker's build cache key: its own tree plus the `@maple/*` sources it bundles.
 * `lockfile` is restated because providing `include` drops it.
 */
export const siteBuildMemo = (...extra: ReadonlyArray<string>) => ({
	include: ["**/*", "../../packages/*/src/**", "../../lib/*/src/**", ...extra],
	lockfile: true,
})

/**
 * Worker maps without `sourcesContent`, which is mostly `node_modules` and pushes the main chunk's
 * map past the 10 MiB upload cap (alerting: 12.8 MB, 2.7 MB without). Frames still map to file,
 * line and function; the issue page loses only the code snippet.
 */
export const WORKER_SOURCE_MAP_OUTPUT = { sourcemapExcludeSources: true } as const

/**
 * alchemy's default `pure` list minus `@distilled.cloud/railway`, whose side-effecting
 * `Object.assign(X.fields, …)` calls would be tree-shaken away.
 */
export const WORKER_PURE_OPTIONS = {
	replaceDefaults: true,
	packages: [
		"effect",
		"@effect/*",
		"alchemy",
		"@alchemy.run/*",
		"@distilled.cloud/core",
		"@distilled.cloud/cloudflare",
		"@distilled.cloud/anthropic",
		"@distilled.cloud/aws",
		"@distilled.cloud/gcp",
		"@distilled.cloud/planetscale",
		"@distilled.cloud/supabase",
		"@distilled.cloud/vercel",
	],
}

/**
 * Shared rolldown build config for Maple Workers. Always strips `sourcesContent` from `.map` files
 * so every Worker's bundle map stays under the 10 MiB source-map upload cap.
 */
export const mapleWorkerBuild = (options?: {
	readonly pure?: boolean
	readonly strictExecutionOrder?: boolean
}) => ({
	...(options?.pure === true ? { pure: WORKER_PURE_OPTIONS } : undefined),
	output: {
		...WORKER_SOURCE_MAP_OUTPUT,
		...Option.match(Option.fromUndefinedOr(options?.strictExecutionOrder), {
			onNone: () => undefined,
			onSome: (strictExecutionOrder) => ({ strictExecutionOrder }),
		}),
	},
})
