/**
 * Fails when semconv renamed a metric or attribute the infra pages read to a name they do not read yet.
 * Reads semconv.com's rename table (the latest semconv release), so a new rename shows up here before a
 * customer's SDK starts sending it.
 *
 *   bun run semconv:drift
 */
import { Array as Arr, Record as Rec, Schema } from "effect"
import {
	DISK_POINT_ATTRIBUTES,
	INFRA_POINT_ATTRIBUTES,
	INFRA_ROLLUP_METRICS,
	NETWORK_POINT_ATTRIBUTES,
} from "../packages/domain/src/infra-rollup"

const RENAMES_URL = "https://semconv.com/api/renames.json"

const Rename = Schema.Struct({ from: Schema.String, to: Schema.String })
const Renames = Schema.Struct({
	version: Schema.String,
	renames: Schema.Array(Rename),
	metricRenames: Schema.Array(Rename),
})

const response = await fetch(RENAMES_URL)
if (!response.ok) {
	console.error(`${response.status} from ${RENAMES_URL}`)
	process.exit(1)
}
const table = Schema.decodeUnknownSync(Renames)(await response.json())

/** Each name group Maple reads, and the renames that apply to it. */
const groups = [
	{ kind: "metric", names: INFRA_ROLLUP_METRICS, renames: table.metricRenames },
	...Arr.map(
		Rec.toEntries({
			...INFRA_POINT_ATTRIBUTES,
			...NETWORK_POINT_ATTRIBUTES,
			...DISK_POINT_ATTRIBUTES,
		}),
		([key, names]) => ({
			kind: `attribute ${key}`,
			names,
			renames: table.renames,
		}),
	),
]

// The hostmetrics receiver's bare keys (`state`, `device`) are not semconv names: a semconv rename of a
// same-named key elsewhere (`state` in db.client) says nothing about them.
const isSemconvName = (name: string) => name.includes(".")

const drift = Arr.flatMap(groups, ({ kind, names, renames }) =>
	Arr.map(
		Arr.filter(
			renames,
			(rename) =>
				isSemconvName(rename.from) &&
				Arr.contains(names, rename.from) &&
				!Arr.contains(names, rename.to),
		),
		(rename) => `${kind}: ${rename.from} is now ${rename.to}, which Maple does not read`,
	),
)

if (Arr.isReadonlyArrayNonEmpty(drift)) {
	console.error(`semconv ${table.version} renamed names Maple reads:`)
	Arr.forEach(drift, (line) => console.error(`  ${line}`))
	console.error(
		"Add the new name to packages/domain/src/infra-rollup.ts (and a rollup migration for metrics).",
	)
	process.exit(1)
}
console.log(`No drift against semconv ${table.version}.`)
