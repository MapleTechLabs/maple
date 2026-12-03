#!/usr/bin/env bun
/**
 * Before/after benchmark of the Foldkit to Effect UI migration. Runs every scenario against the two
 * production builds `prepare.ts` made, alternating which side goes first each run, and writes
 * `<out>/<stamp>.json` (every sample, per-metric stats) and `<out>/<stamp>.md` (the summary).
 *
 *   bun scripts/bench/run.ts [--scenario render,navigation,dashboards,load] [--runs 5] [--throttle 1,4]
 *                            [--dir <worktrees>] [--out <dir>] [--smoke] [--verbose]
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Schema } from "effect"
import { launchBrowser } from "./lib/browser"
import { defaultWorkDir, sideDir } from "./lib/paths"
import { markdown, summarize, type RunMeta, type Sample } from "./lib/report"
import { makeOpen, type Scenario, type Side } from "./lib/scenario"
import { serveStatic, type StaticServer } from "./lib/server"
import { dashboards } from "./scenarios/dashboards"
import { load } from "./scenarios/load"
import { navigation } from "./scenarios/navigation"
import { render } from "./scenarios/render"

const SCENARIOS: ReadonlyArray<Scenario> = [render, navigation, dashboards, load]

const { values } = parseArgs({
	options: {
		scenario: { type: "string", default: SCENARIOS.map((scenario) => scenario.name).join(",") },
		runs: { type: "string", default: "5" },
		throttle: { type: "string", default: "1,4" },
		dir: { type: "string", default: defaultWorkDir },
		out: { type: "string", default: path.join(import.meta.dirname, "results") },
		smoke: { type: "boolean", default: false },
		verbose: { type: "boolean", default: false },
	},
})

const runs = values.smoke ? 1 : Number(values.runs)
const throttles = values.throttle
	.split(",")
	.map(Number)
	.filter((rate) => rate >= 1)
const wanted = values.scenario.split(",").map((name) => name.trim())
const scenarios = SCENARIOS.filter((scenario) => wanted.includes(scenario.name))
const unknown = wanted.filter((name) => !SCENARIOS.some((scenario) => scenario.name === name))
if (unknown.length > 0 || scenarios.length === 0) {
	console.error(
		`unknown scenario(s): ${unknown.join(", ")}; known: ${SCENARIOS.map((scenario) => scenario.name).join(", ")}`,
	)
	process.exit(1)
}

const SIDES: ReadonlyArray<Side> = ["before", "after"]

/** What `prepare.ts` wrote next to each checkout. */
const decodeBuildInfo = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ ref: Schema.String, sha: Schema.String })),
)

interface Build {
	readonly checkout: string
	readonly web: StaticServer
	readonly landing: StaticServer | undefined
	readonly ref: string
	readonly sha: string
}

const builds = Object.fromEntries(
	SIDES.map((side): readonly [Side, Build] => {
		const checkout = sideDir(values.dir, side)
		const webDist = path.join(checkout, "apps/web/dist")
		if (!existsSync(path.join(webDist, "index.html"))) {
			console.error(`no web build at ${webDist}; run: bun scripts/bench/prepare.ts --dir ${values.dir}`)
			process.exit(1)
		}
		const landingDist = path.join(checkout, "apps/landing/dist")
		const info = existsSync(path.join(checkout, ".bench-build.json"))
			? decodeBuildInfo(readFileSync(path.join(checkout, ".bench-build.json"), "utf8"))
			: { ref: "?", sha: "?" }
		return [
			side,
			{
				checkout,
				web: serveStatic(webDist, { spa: true }),
				landing: existsSync(path.join(landingDist, "index.html"))
					? serveStatic(landingDist, { spa: false })
					: undefined,
				ref: info.ref,
				sha: info.sha,
			},
		]
	}),
) as Record<Side, Build>

const browser = await launchBrowser()
const samples: Array<Sample> = []
const startedAt = new Date().toISOString()
const loadAvg = os.loadavg()

for (const throttle of throttles) {
	for (let run = 1; run <= runs; run++) {
		// Alternate which side goes first, so drift over the run (thermal, caches) splits evenly.
		const order: ReadonlyArray<Side> = run % 2 === 1 ? SIDES : [...SIDES].reverse()
		for (const scenario of scenarios) {
			for (const side of order) {
				const build = builds[side]
				console.log(`[${throttle}x run ${run}/${runs}] ${scenario.name} ${side}`)
				await scenario.run({
					browser,
					side,
					webUrl: build.web.url,
					landingUrl: build.landing?.url,
					checkout: build.checkout,
					throttle,
					run,
					open: makeOpen(browser, throttle),
					verbose: values.verbose,
					record: (caseName, metrics) => {
						samples.push({
							scenario: scenario.name,
							case: caseName,
							throttle,
							side,
							run,
							metrics,
						})
						if (values.verbose || values.smoke)
							console.log(
								`    ${side} ${caseName}: ${Object.entries(metrics)
									.map(
										([key, value]) =>
											`${key}=${Number.isInteger(value) ? value : value.toFixed(1)}`,
									)
									.join(" ")}`,
							)
					},
				})
			}
		}
	}
}

const chromium = `Chromium ${browser.version()} headless shell`
await browser.close()
for (const build of Object.values(builds)) {
	build.web.stop()
	build.landing?.stop()
}

const meta: RunMeta = {
	startedAt,
	finishedAt: new Date().toISOString(),
	runs,
	throttles,
	scenarios: scenarios.map(({ name, description, parity }) => ({ name, description, parity })),
	builds: {
		before: { ref: builds.before.ref, sha: builds.before.sha },
		after: { ref: builds.after.ref, sha: builds.after.sha },
	},
	machine: {
		platform: os.platform(),
		arch: os.arch(),
		cpus: os.cpus()[0]?.model ?? "unknown",
		cores: os.cpus().length,
		memoryGb: Math.round(os.totalmem() / 1024 ** 3),
		loadAvg,
	},
	chromium,
	smoke: values.smoke,
}
const rows = summarize(samples)
mkdirSync(values.out, { recursive: true })
const stamp = `${startedAt.replace(/[:.]/g, "-")}${values.smoke ? "-smoke" : ""}`
const jsonPath = path.join(values.out, `${stamp}.json`)
const mdPath = path.join(values.out, `${stamp}.md`)
await Bun.write(jsonPath, JSON.stringify({ meta, rows, samples }, null, "\t"))
await Bun.write(mdPath, markdown(meta, rows))
const failed = samples.filter((sample) => sample.metrics.failed === 1)
console.log(`\nwrote ${jsonPath}\nwrote ${mdPath}`)
if (failed.length > 0) {
	console.log(
		`${failed.length} failed case(s): ${[...new Set(failed.map((sample) => `${sample.side} ${sample.case}`))].join("; ")}`,
	)
	process.exitCode = 1
}
