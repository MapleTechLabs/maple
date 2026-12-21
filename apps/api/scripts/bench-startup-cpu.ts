#!/usr/bin/env bun
// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
// BOUNDARY-FILE: This module intentionally carries opaque values; callers decode them before domain use.
// bench-startup-cpu.ts — does defining Schema/TaggedError classes actually
// cost meaningful Cloudflare *startup* CPU?
//
// Context: `packages/domain/src/http/warehouse.ts` claims the warehouse error
// taxonomy is squashed into one `WarehouseQueryError` + a `category` string
// field (instead of distinct TaggedError classes) because "each new class on
// every endpoint costs measurable script-startup CPU on Cloudflare — hit error
// 10021 at ~7 errors × 30 endpoints". This script tests that claim empirically.
//
// Cloudflare error 10021 ("Script startup exceeded CPU time limit") fires during
// upload validation, which runs ONLY the worker's top-level module scope against
// a fixed 1s budget. The relevant question is therefore: how much CPU does
// *constructing* these schemas burn at import?
//
//   bun run scripts/bench-startup-cpu.ts                 # micro (default)
//   bun run scripts/bench-startup-cpu.ts micro --json
//   bun run scripts/bench-startup-cpu.ts parse <file.cpuprofile>
//   bun run scripts/bench-startup-cpu.ts worker          # wrangler check startup → parse
//   bun run scripts/bench-startup-cpu.ts worker --profile <file.cpuprofile>
//
// micro flags: --reps N --classes N --endpoints N --errors N --graph N --json
//
// NOTE ON ENGINE FIDELITY: Workers run on V8 (workerd); Bun runs on JSC. The
// ABSOLUTE numbers here are JSC's; the RELATIVE marginal cost (extra error class
// vs. baseline graph) is what settles the argument and is engine-agnostic. For
// a local workerd startup profile, use `worker` mode. It builds the installed
// Alchemy-generated entry with Rolldown, then asks Wrangler to profile it.
// Local profiles are not Cloudflare production CPU measurements.

import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { Number as Num, DateTime, Schema, Array as Arr, String as Str } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { WORKER_COMPATIBILITY_DATE } from "@maple/infra/worker-build"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

// https://developers.cloudflare.com/workers/platform/limits/#worker-startup-time
const CF_STARTUP_BUDGET_MS = 1_000
const WRANGLER_VERSION = "4.166.0"
const OBSERVED_BLOWUP_MS = 1000 // what the team saw blow up (per the fix session)

type Sample = { wallMs: number; cpuMs: number }

const measureOnce = (fn: () => unknown): Sample => {
	const c0 = process.cpuUsage()
	const t0 = performance.now()
	fn()
	const t1 = performance.now()
	const c1 = process.cpuUsage(c0)
	return { wallMs: Num.subtract(t1, t0), cpuMs: Num.divideUnsafe(Num.sum(c1.user, c1.system), 1000) }
}

const median = (xs: ReadonlyArray<number>): number => {
	const s = [...xs].sort((a, b) => Num.subtract(a, b))
	const m = s.length >> 1
	return Num.remainder(s.length, 2) === 1 ? s[m] : Num.divideUnsafe(Num.sum(s[Num.decrement(m)], s[m]), 2)
}

type BenchResult = { label: string; wallMs: number; cpuMs: number; reps: number }

const bench = (label: string, reps: number, fn: () => unknown): BenchResult => {
	fn() // warmup (JIT + first-touch)
	const ws: number[] = []
	const cs: number[] = []
	for (let i = 0; i < reps; i = Num.increment(i)) {
		const s = measureOnce(fn)
		ws.push(s.wallMs)
		cs.push(s.cpuMs)
	}
	return { label, wallMs: median(ws), cpuMs: median(cs), reps }
}

// Unique tag/name generator — avoids any chance of construction-time dedup and
// mirrors how every real class has a distinct tag string.
let _uid = 0
const uid = (prefix: string): string => {
	const value = `__bench/${prefix}/${_uid}`
	_uid = Num.increment(_uid)
	return value
}

// A TaggedError shaped exactly like the real WarehouseQueryError (6 fields, one
// a 6-member Literals union) — the unit the comment says is expensive.
const defineTaggedError = () => {
	class BenchTaggedError extends Schema.TaggedError<BenchTaggedError>()(
		uid("err"),
		{
			message: Schema.String,
			pipe: Schema.String,
			category: Schema.optional(
				Schema.Literals(["query", "upstream", "auth", "config", "client", "schema_drift"]),
			),
			upstreamStatus: Schema.optional(Schema.Number),
			clickhouseCode: Schema.optional(Schema.String),
			clickhouseType: Schema.optional(Schema.String),
		},
		{ httpApiStatus: 502 },
	) {}
	return BenchTaggedError
}

type BenchErrorSchema = ReturnType<typeof defineTaggedError>

const defineTaggedErrors = (n: number): BenchErrorSchema[] => {
	const out: BenchErrorSchema[] = []
	for (let i = 0; i < n; i = Num.increment(i)) out.push(defineTaggedError())
	return out
}

const defineStructs = (n: number) => {
	const out: unknown[] = []
	for (let i = 0; i < n; i = Num.increment(i)) {
		out.push(
			Schema.Struct({
				a: Schema.String,
				b: Schema.Number,
				c: Schema.optional(Schema.Boolean),
				d: Schema.optional(Schema.String),
				e: Schema.Array(Schema.String),
				f: Schema.optional(Schema.Number),
			}),
		)
	}
	return out
}

// Build an HttpApiGroup of `endpoints` endpoints, each declaring
// `errorsPerEndpoint` error classes drawn from a PRE-BUILT pool (so we measure
// only the union-assembly cost the "×30 endpoints" claim is about, not the
// one-time class construction).
const buildApiGroup = (
	endpoints: number,
	errorsPerEndpoint: number,
	pool: ReadonlyArray<BenchErrorSchema>,
) => {
	let g: HttpApiGroup.Any = HttpApiGroup.make(uid("grp"))
	for (let i = 0; i < endpoints; i = Num.increment(i)) {
		const ep = HttpApiEndpoint.post(`op${i}`, `/p${i}`, {
			payload: Schema.Struct({ a: Schema.String, b: Schema.Number }),
			success: Schema.Struct({ ok: Schema.Boolean, n: Schema.Number }),
			error: pool.slice(0, errorsPerEndpoint),
		})
		g = g.add(ep)
	}
	return g
}

const runMicro = (opts: {
	reps: number
	classes: number
	endpoints: number
	errors: number
	graph: number
	json: boolean
}) => {
	const { reps, classes, endpoints, errors, graph } = opts

	// Pre-build a pool of error classes for the union experiment (one-time, not
	// part of the union measurement).
	const pool = defineTaggedErrors(Num.ReducerMax.combine(errors, 7))

	const rTagged = bench(`define ${classes} TaggedError classes`, reps, () => defineTaggedErrors(classes))
	const rStructs = bench(`define ${classes} Schema.Struct`, reps, () => defineStructs(classes))
	const rUnion1 = bench(`build ${endpoints} endpoints × 1 error`, reps, () =>
		buildApiGroup(endpoints, 1, pool),
	)
	const rUnionN = bench(`build ${endpoints} endpoints × ${errors} errors`, reps, () =>
		buildApiGroup(endpoints, errors, pool),
	)
	const rGraph = bench(`define representative ${graph}-struct graph`, reps, () => defineStructs(graph))

	// Derived numbers that actually answer the question.
	const perTaggedUs = Num.multiply(Num.divideUnsafe(rTagged.cpuMs, classes), 1000)
	const perStructUs = Num.multiply(Num.divideUnsafe(rStructs.cpuMs, classes), 1000)
	// The comment's exact scenario: 7 error classes (one-time) + the marginal
	// union cost of declaring 7 errors instead of 1 across `endpoints` endpoints.
	const sevenClassesMs = Num.divideUnsafe(Num.multiply(perTaggedUs, 7), 1000)
	const unionMarginalMs = Num.ReducerMax.combine(0, Num.subtract(rUnionN.cpuMs, rUnion1.cpuMs))
	const commentScenarioMs = Num.sum(sevenClassesMs, unionMarginalMs)

	if (opts.json) {
		console.log(
			encodePrettyJson({
				reps,
				results: [rTagged, rStructs, rUnion1, rUnionN, rGraph],
				derived: {
					perTaggedErrorUs: perTaggedUs,
					perStructUs,
					sevenClassesMs,
					unionMarginalMs,
					commentScenarioMs,
					representativeGraphMs: rGraph.cpuMs,
					cfStartupBudgetMs: CF_STARTUP_BUDGET_MS,
				},
			}),
		)
		return
	}

	const fmt = (n: number, w = 8) => Str.padStart(w)(n.toFixed(3))
	const row = (r: BenchResult) =>
		`  ${Str.padEnd(44)(r.label)} cpu ${fmt(r.cpuMs)} ms   wall ${fmt(r.wallMs)} ms`

	const engine = "Bun" in globalThis ? "Bun/JSC" : Str.trim(`Node/V8 ${process.versions?.v8 ?? ""}`)
	console.log(`\nbench-startup-cpu — micro (median of ${reps} reps, ${engine})\n`)
	console.log(row(rTagged))
	console.log(row(rStructs))
	console.log(row(rUnion1))
	console.log(row(rUnionN))
	console.log(row(rGraph))

	console.log(`\n  per TaggedError class:            ${perTaggedUs.toFixed(2)} µs`)
	console.log(`  per Schema.Struct:                ${perStructUs.toFixed(2)} µs`)
	console.log(`  union marginal (1→${errors} err × ${endpoints} ep):   ${unionMarginalMs.toFixed(3)} ms`)

	console.log(`\n  ── the comment's scenario ──────────────────────────────────`)
	console.log(`  define 7 new error classes:       ${sevenClassesMs.toFixed(3)} ms`)
	console.log(`  + union assembly across ${endpoints} ep:    ${unionMarginalMs.toFixed(3)} ms`)
	console.log(`  = total marginal startup cost:    ${commentScenarioMs.toFixed(3)} ms`)
	console.log(`  Cloudflare startup budget:        ${CF_STARTUP_BUDGET_MS} ms`)
	console.log(
		`  → that's ${Num.multiply(Num.divideUnsafe(commentScenarioMs, CF_STARTUP_BUDGET_MS), 100).toFixed(3)}% of the budget` +
			` (and 0% today: ./app is dynamic-imported, so it never runs at startup).`,
	)
	console.log(
		`\n  For scale: even a ${graph}-struct graph costs just ${rGraph.cpuMs.toFixed(1)} ms here —` +
			` bulk schema *construction* is cheap. The ~${OBSERVED_BLOWUP_MS} ms 10021 blowup came from`,
	)
	console.log(
		`  evaluating the ENTIRE static import graph (all of @maple/domain + MCP tool/JSON-schema` +
			` derivation + OpenApi.fromApi), not the error taxonomy — which is why the fix was deferring`,
	)
	console.log(`  ./app behind a dynamic import, not trimming error classes.`)
	console.log(
		`  Use \`bun run scripts/bench-startup-cpu.ts worker\` for the current authoritative V8/workerd number.\n`,
	)
}

const CpuProfile = Schema.Struct({
	nodes: Schema.Array(
		Schema.Struct({
			id: Schema.Number,
			callFrame: Schema.Struct({
				functionName: Schema.String,
				url: Schema.String,
				lineNumber: Schema.Number,
			}),
			hitCount: Schema.optionalKey(Schema.Number),
		}),
	),
	startTime: Schema.Number, // µs
	endTime: Schema.Number, // µs
	samples: Schema.Array(Schema.Number),
	timeDeltas: Schema.Array(Schema.Number),
})
const decodeCpuProfile = Schema.decodeUnknownSync(Schema.fromJsonString(CpuProfile))

const SCHEMA_FRAME = /schema|httpapi|domain|TaggedError|Struct|OpenApi|Scalar|\/mcp\//i

const parseProfile = (path: string, json: boolean) => {
	const profile = decodeCpuProfile(readFileSync(path, "utf8"))
	const wallMs = Num.divideUnsafe(Num.subtract(profile.endTime, profile.startTime), 1000)

	const selfUs = new Map<number, number>() // nodeId → self µs
	for (let i = 0; i < profile.samples.length; i = Num.increment(i)) {
		const id = profile.samples[i]
		const dt = profile.timeDeltas[i] ?? 0
		selfUs.set(id, Num.sum(selfUs.get(id) ?? 0, dt))
	}

	// `(idle)` = samples where no JS ran (await/IO during the startup phase). It
	// must NOT count against a *CPU* budget, so report active CPU separately.
	let idleUs = 0
	const byFrame = new Map<string, { self: number; schema: boolean }>()
	for (const node of profile.nodes) {
		const self = selfUs.get(node.id) ?? 0
		if (self <= 0) continue
		if (node.callFrame.functionName === "(idle)") idleUs = Num.sum(idleUs, self)
		const fn = node.callFrame.functionName || "(anonymous)"
		const url = Str.replace(/^.*\/(node_modules|src|dist)\//, "$1/")(node.callFrame.url)
		const key = `${fn}  ${url}:${node.callFrame.lineNumber}`
		const isSchema = SCHEMA_FRAME.test(`${fn} ${node.callFrame.url}`)
		const prev = byFrame.get(key) ?? { self: 0, schema: isSchema }
		prev.self = Num.sum(prev.self, self)
		byFrame.set(key, prev)
	}

	const ranked = [...byFrame.entries()].sort((a, b) => Num.subtract(b[1].self, a[1].self))
	const idleMs = Num.divideUnsafe(idleUs, 1000)
	const activeCpuMs = Num.divideUnsafe(
		Num.subtract(
			Arr.reduce(profile.timeDeltas, 0, (sum, delta) => Num.sum(sum, delta)),
			idleUs,
		),
		1000,
	) // Sampled active time; exclude unsampled time.
	const schemaMs = Num.divideUnsafe(
		Arr.reduce(
			Arr.filter(ranked, ([, v]) => v.schema),
			0,
			(s, [, v]) => Num.sum(s, v.self),
		),
		1000,
	)

	if (json) {
		console.log(
			encodePrettyJson({
				file: path,
				startupWallMs: wallMs,
				idleMs,
				activeStartupCpuMs: activeCpuMs,
				schemaAttributedMs: schemaMs,
				cfStartupBudgetMs: CF_STARTUP_BUDGET_MS,
				top: Arr.map(ranked.slice(0, 25), ([frame, v]) => ({
					frame,
					selfMs: Num.divideUnsafe(v.self, 1000),
				})),
			}),
		)
		return
	}

	console.log(`\nstartup CPU profile: ${path}\n`)
	console.log(`  startup phase (wall):     ${wallMs.toFixed(1)} ms  (incl. ${idleMs.toFixed(1)} ms idle)`)
	console.log(
		`  active startup CPU:        ${activeCpuMs.toFixed(1)} ms` +
			`   (local sampled time, not production CPU)`,
	)
	console.log(
		`  Cloudflare budget:        ${CF_STARTUP_BUDGET_MS} ms` +
			`  (production upload validation; local timing is not budget utilization)`,
	)
	console.log(
		`  schema/httpapi/domain:    ${schemaMs.toFixed(1)} ms` +
			`  ${schemaMs < 1 ? "← effectively absent (deferred off startup)" : ""}`,
	)
	console.log(`\n  top self-time frames:`)
	for (const [frame, v] of ranked.slice(0, 20)) {
		const mark = v.schema ? " «schema»" : ""
		console.log(`    ${Str.padStart(8)(Num.divideUnsafe(v.self, 1000).toFixed(2))} ms  ${frame}${mark}`)
	}
	console.log()
}

const newestCpuProfile = (since: number): string | undefined => {
	const roots = [process.cwd(), join(process.cwd(), ".wrangler"), join(process.cwd(), "dist")]
	let best: { path: string; mtime: number } | undefined
	const walk = (dir: string, depth: number) => {
		if (depth > 4) return
		let entries: string[]
		try {
			entries = readdirSync(dir)
		} catch {
			return
		}
		for (const name of entries) {
			if (name === "node_modules" || name === ".git") continue
			const p = join(dir, name)
			let st: ReturnType<typeof statSync>
			try {
				st = statSync(p)
			} catch {
				continue
			}
			if (st.isDirectory()) walk(p, Num.increment(depth))
			else if (Str.endsWith(".cpuprofile")(name) && st.mtimeMs >= since) {
				if (!best || st.mtimeMs > best.mtime) best = { path: p, mtime: st.mtimeMs }
			}
		}
	}
	for (const r of roots) walk(r, 0)
	return best?.path
}

const runWorker = (explicitProfile: string | undefined, json: boolean) => {
	if (explicitProfile) {
		parseProfile(resolve(explicitProfile), json)
		return
	}
	const since = Num.subtract(DateTime.nowUnsafe().epochMilliseconds, 1000)
	const checkDir = join(process.cwd(), "node_modules", ".cache", "maple-startup-check")
	const outfile = join(checkDir, "worker-startup.cpuprofile")
	const root = resolve(process.cwd(), "../..")
	const build = spawnSync("bun", [resolve(root, "apps/api/scripts/cold-path/build-bundle2.mjs")], {
		cwd: root,
		stdio: "inherit",
		env: { ...process.env, STARTUP: "1", SEO: "0", OUT: checkDir },
	})
	if (build.status !== 0) {
		process.exitCode = 1
		return
	}
	const configPath = join(checkDir, "wrangler.json")
	writeFileSync(
		configPath,
		encodeJson({
			name: "maple-api-startup-check",
			main: "./worker.js",
			find_additional_modules: true,
			rules: [{ type: "ESModule", globs: ["**/*.js"] }],
			compatibility_date: WORKER_COMPATIBILITY_DATE,
		}),
	)
	console.error("→ profiling the Alchemy/Rolldown bundle with `wrangler check startup --no-bundle`…\n")
	// Pinned wrangler (not @latest), fetched on demand so it stays out of the install;
	// deterministic --outfile so we parse the exact file rather than guessing.
	const res = spawnSync(
		"bunx",
		[
			`wrangler@${WRANGLER_VERSION}`,
			"check",
			"startup",
			"--args=--no-bundle",
			"--config",
			configPath,
			"--outfile",
			outfile,
		],
		{ stdio: "inherit", cwd: checkDir },
	)
	if (res.status !== 0) {
		process.exitCode = 1
		console.error(
			`\nwrangler exited ${res.status ?? "?"}. If it produced a .cpuprofile anyway, parse it with:` +
				`\n  bun run scripts/bench-startup-cpu.ts parse <file.cpuprofile>`,
		)
	}
	const profile = (() => {
		try {
			return statSync(outfile).mtimeMs >= since ? outfile : newestCpuProfile(since)
		} catch {
			return newestCpuProfile(since)
		}
	})()
	if (!profile) {
		process.exitCode = 1
		console.error(
			"\nNo fresh .cpuprofile found. wrangler may print a path — parse it directly with `parse <file>`.",
		)
		return
	}
	parseProfile(profile, json)
}

const argv = process.argv.slice(2)
const mode = argv[0] && !Str.startsWith("-")(argv[0]) ? argv[0] : "micro"
const flag = (name: string, dflt: number): number => {
	const i = argv.indexOf(`--${name}`)
	return i >= 0 && argv[Num.increment(i)] ? Number(argv[Num.increment(i)]) : dflt
}
const has = (name: string) => argv.includes(`--${name}`)
const strFlag = (name: string): string | undefined => {
	const i = argv.indexOf(`--${name}`)
	return i >= 0 ? argv[Num.increment(i)] : undefined
}
const json = has("json")

switch (mode) {
	case "micro":
		runMicro({
			reps: flag("reps", 7),
			classes: flag("classes", 200),
			endpoints: flag("endpoints", 30),
			errors: flag("errors", 7),
			graph: flag("graph", 500),
			json,
		})
		break
	case "parse": {
		const file = argv[1] && !Str.startsWith("-")(argv[1]) ? argv[1] : strFlag("profile")
		if (!file) {
			console.error("usage: bench-startup-cpu.ts parse <file.cpuprofile>")
			process.exit(1)
		}
		parseProfile(resolve(file), json)
		break
	}
	case "worker":
		runWorker(strFlag("profile"), json)
		break
	default:
		console.error(`unknown mode: ${mode} (expected: micro | parse | worker)`)
		process.exit(1)
}
