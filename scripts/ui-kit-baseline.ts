#!/usr/bin/env bun
/**
 * Rewrites scripts/oxlint-plugins/ui-kit-baseline.json: the per-file counts the kit-first lint
 * rules (scripts/oxlint-plugins/ui-kit-rules.mjs, consistency-rules.mjs, ratchet.mjs) still
 * tolerate. Run it after fixing violations; lint reports a file whose count dropped until the
 * baseline follows.
 *
 * The baseline only shrinks: an entry that would grow, or a new file, fails unless you pass
 * `--allow-increase` (for a rule landing, never for new code).
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema, Array as Arr, Number as Num, Record as Rec, String as Str } from "effect"

const encodeJsonTabbed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: "\t" }))

const root = join(import.meta.dir, "..")
const baselineFile = join(root, "scripts/oxlint-plugins/ui-kit-baseline.json")
const allowIncrease = process.argv.includes("--allow-increase")

const RULES = [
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

const lint = Bun.spawnSync(
	[
		"./node_modules/.bin/oxlint",
		"-c",
		".oxlintrc.json",
		"--format",
		"json",
		"apps/web/src",
		"apps/local-ui/src",
		"packages/views/src",
		"packages/ui/src",
	],
	{ cwd: root, env: { ...process.env, MAPLE_UI_BASELINE: "off" }, stdout: "pipe", stderr: "inherit" },
)
const Report = Schema.Struct({
	diagnostics: Schema.Array(
		Schema.Struct({ code: Schema.optional(Schema.String), filename: Schema.String }),
	),
})
const Baseline = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number))
const { diagnostics } = Schema.decodeSync(Schema.fromJsonString(Report))(lint.stdout.toString())

const counts: Record<string, Record<string, number>> = Rec.fromEntries(Arr.map(RULES, (rule) => [rule, {}]))
for (const { code, filename } of diagnostics) {
	const rule = code?.match(/^maple\((.+)\)$/)?.[1]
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
	console.error(
		"These files gained kit-rule violations. Fix them (use the kit component the lint message names) instead of growing the baseline:\n",
	)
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
console.log(`ui-kit baseline: ${total(previous)} → ${total(sorted)} tolerated violations`)
