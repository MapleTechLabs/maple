#!/usr/bin/env bun
/**
 * Model-checks every TLA+ config under specs/tla with everystate and holds each to the
 * verdict its first line names: `\* Expect: pass` or `\* Expect: violated <Invariant>`.
 * `Spec_Variant.cfg` checks `Spec.tla` in the same directory. A pass must reach more than
 * one distinct state, so a model that cannot leave Init does not pass by accident.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"

const root = join(import.meta.dir, "..")
const specsRoot = join(root, "specs/tla")
const everystate = join(root, "node_modules/everystate/bin/everystate.mjs")

const EXPECT_RE = /^\\\* Expect: (pass|violated ([A-Za-z_][A-Za-z0-9_]*))\b/

function* configs(dir: string): Generator<string> {
	for (const entry of readdirSync(dir).sort()) {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) yield* configs(path)
		else if (entry.endsWith(".cfg")) yield path
	}
}

interface Verdict {
	readonly status: string
	readonly name?: string
	readonly distinct?: number
}

const isVerdict = (value: unknown): value is Verdict =>
	typeof value === "object" && value !== null && "status" in value && typeof value.status === "string"

const readVerdict = (stdout: string): Verdict | undefined => {
	const last = stdout.trim().split("\n").at(-1) ?? ""
	if (!last.startsWith("{")) return undefined
	const parsed: unknown = JSON.parse(last)
	return isVerdict(parsed) ? parsed : undefined
}

const describe = (verdict: Verdict) =>
	verdict.status === "ok"
		? `pass (${verdict.distinct ?? 0} distinct states)`
		: `${verdict.status}${verdict.name ? ` ${verdict.name}` : ""}`

const failures: string[] = []
let checked = 0

for (const cfg of configs(specsRoot)) {
	const label = relative(root, cfg)
	const expect = EXPECT_RE.exec(readFileSync(cfg, "utf8").split("\n")[0] ?? "")
	if (!expect) {
		failures.push(`${label}: first line must be "\\* Expect: pass" or "\\* Expect: violated <Name>"`)
		continue
	}
	const spec = `${basename(cfg, ".cfg").split("_")[0]}.tla`
	const run = spawnSync(process.execPath, [everystate, "-json", "-config", basename(cfg), spec], {
		cwd: dirname(cfg),
		encoding: "utf8",
	})
	checked++
	const verdict = readVerdict(run.stdout)
	if (!verdict) {
		failures.push(`${label}: no result from everystate (exit ${run.status})\n${run.stderr}${run.stdout}`)
		continue
	}
	const ok =
		expect[1] === "pass"
			? verdict.status === "ok" && (verdict.distinct ?? 0) > 1
			: verdict.status === "invariant" && verdict.name === expect[2]
	const line = `${label}: expected ${expect[1]}, got ${describe(verdict)}`
	if (ok) console.log(`ok    ${line}`)
	else failures.push(line)
}

if (checked === 0 && failures.length === 0) {
	console.error(`No .cfg files found under ${relative(root, specsRoot)}`)
	process.exit(1)
}
if (failures.length > 0) {
	for (const failure of failures) console.error(`FAIL  ${failure}`)
	process.exit(1)
}
console.log(`${checked} TLA+ configs match their Expect line`)
