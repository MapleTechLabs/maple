#!/usr/bin/env bun
/**
 * Recount per-file violations after a cleanup. Run `bun run lint:ui-baseline` or
 * `bun run lint:effect-numbers-baseline`. Increases require --allow-increase when
 * introducing a rule. New files have an allowance of zero.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema, Array as Arr, Number as Num, Record as Rec, String as Str } from "effect"

const encodeJsonTabbed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: "\t" }))

const root = join(import.meta.dir, "..")
const group = process.argv[2]
if (group !== "ui-kit" && group !== "effect-numbers") throw new Error("Expected ui-kit or effect-numbers")
const baselineFile = join(root, "scripts/oxlint-plugins", `${group}-baseline.json`)
const allowIncrease = process.argv.includes("--allow-increase")

const uiRules = [
	"empty-copy",
	"kit-class-layout-only",
	"no-arbitrary-spacing",
	"no-arbitrary-text-size",
	"no-arbitrary-z",
	"no-clickable-div",
	"no-faded-text",
	"no-handrolled-kit-look",
	"no-kit-styles-in-pages",
	"no-raw-color",
	"no-raw-control",
	"no-raw-heading",
	"no-raw-link",
	"no-raw-shadow",
	"popup-radius",
	"prefer-stack",
	"prefer-typography",
	"sheet-size",
	"surface-translucency",
	"ui-copy",
]

const RULES = group === "ui-kit" ? uiRules : ["no-native-arithmetic", "no-native-date", "no-native-math"]
const targets =
	group === "ui-kit"
		? ["apps/web/src", "apps/local-ui/src", "packages/views/src", "packages/ui/src"]
		: ["alchemy.run.ts", "scripts", "test", "apps", "packages", "lib", "examples"]
const flag = group === "ui-kit" ? "MAPLE_UI_BASELINE" : "MAPLE_EFFECT_NUMBERS_BASELINE"
const lint = Bun.spawnSync(
	// This count uses the base config. Directives for type-aware rules are only used by CI's full config.
	[
		"./node_modules/.bin/oxlint",
		"-c",
		".oxlintrc.json",
		"--report-unused-disable-directives-severity",
		"off",
		"--format",
		"json",
		...targets,
	],
	{ cwd: root, env: { ...process.env, [flag]: "off" }, stdout: "pipe", stderr: "inherit" },
)
if (lint.exitCode !== 0 && lint.exitCode !== 1) process.exit(1)
const Report = Schema.Struct({
	diagnostics: Schema.Array(
		Schema.Struct({ code: Schema.optional(Schema.String), filename: Schema.String }),
	),
})
const Baseline = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number))
const { diagnostics } = Schema.decodeSync(Schema.fromJsonString(Report))(lint.stdout.toString())

const counts: Record<string, Record<string, number>> = Rec.fromEntries(Arr.map(RULES, (rule) => [rule, {}]))
for (const { code, filename } of diagnostics) {
	if (code === undefined) throw new Error(`Cannot count violations in ${filename}`)
	const rule = code.match(/^maple\((.+)\)$/)?.[1]
	const ruleCounts = rule === undefined ? undefined : counts[rule]
	if (rule === undefined || !RULES.includes(rule) || ruleCounts === undefined) continue
	const normalized = filename.replaceAll("\\", "/")
	ruleCounts[normalized] = Num.increment(ruleCounts[normalized] ?? 0)
}

const previous = Schema.decodeSync(Schema.fromJsonString(Baseline))(readFileSync(baselineFile, "utf8"))
const grew = Arr.flatMap(RULES, (rule) =>
	Arr.map(
		Arr.filter(
			Rec.toEntries(counts[rule] ?? {}),
			([file, count]) => count > (previous[rule]?.[file] ?? 0),
		),
		([file, count]) => `  ${rule}  ${file}: ${previous[rule]?.[file] ?? 0} → ${count}`,
	),
)
if (grew.length > 0 && !allowIncrease) {
	console.error("These files gained violations. Fix them before lowering the baseline.\n")
	for (const line of grew.slice(0, 40)) console.error(line)
	if (grew.length > 40) console.error(`  … and ${Num.subtract(grew.length, 40)} more`)
	process.exit(1)
}

const sorted = Rec.fromEntries(
	Arr.map(RULES, (rule) => [
		rule,
		Rec.fromEntries(Rec.toEntries(counts[rule] ?? {}).sort(([a], [b]) => Str.localeCompare(b)(a))),
	]),
)
writeFileSync(baselineFile, `${encodeJsonTabbed(sorted)}\n`)

const total = (record: typeof Baseline.Type) =>
	Arr.reduce(Rec.values(record), 0, (sum, files) => Num.sum(sum, Num.sumAll(Rec.values(files))))
console.log(`${group} baseline: ${total(previous)} → ${total(sorted)} tolerated violations`)
