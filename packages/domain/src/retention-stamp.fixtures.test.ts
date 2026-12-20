import { describe, expect, it } from "vitest"
import { Option, Record as Rec, Schema } from "effect"
import fixtures from "../fixtures/retention-stamp.json" with { type: "json" }
import {
	readStoredRetentionOverrides,
	RetentionOverrides,
	retentionStampDays,
	sourceRetentionDays,
	StoredRetentionOverrides,
} from "./retention"

// The same fixture runs in `cargo test` against apps/ingest/src/retention.rs, which stamps rows.

const Stored = Schema.Struct({ organization: RetentionOverrides, source: RetentionOverrides })

// Stored values the gateway rounds up to a period: wider than what the API stores.
const StoredDays = Schema.Struct({
	traces: Schema.optionalKey(Schema.Int),
	logs: Schema.optionalKey(Schema.Int),
	metrics: Schema.optionalKey(Schema.Int),
	sessions: Schema.optionalKey(Schema.Int),
	events: Schema.optionalKey(Schema.Int),
	profiles: Schema.optionalKey(Schema.Int),
})

const Fixtures = Schema.Struct({
	cases: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			organization: StoredDays,
			source: StoredDays,
			expected: Schema.Record(Schema.String, Schema.Number),
		}),
	),
	invalidStored: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			organization: Schema.Unknown,
			source: Schema.Unknown,
			expected: Schema.Record(Schema.String, Schema.Number),
		}),
	),
})

const { cases, invalidStored } = Schema.decodeSync(Fixtures)(fixtures)

/** Both columns read as the database tables decode them, then stamped. */
const storedStamps = (organization: unknown, source: unknown) =>
	Rec.map(
		sourceRetentionDays(
			Schema.decodeUnknownSync(StoredRetentionOverrides)(organization),
			readStoredRetentionOverrides(source),
		),
		retentionStampDays,
	)

describe("retention stamp fixtures", () => {
	it("matches the gateway before and after storage", () => {
		for (const fixture of cases) {
			const stamps = Rec.map(
				sourceRetentionDays(fixture.organization, fixture.source),
				retentionStampDays,
			)
			expect(stamps, fixture.name).toEqual(fixture.expected)
			expect(storedStamps(fixture.organization, fixture.source), fixture.name).toEqual(fixture.expected)
		}
	})
})

// The gateway ignores these stored values signal by signal. Here they are what the API refuses to store.
describe("retention values the gateway ignores", () => {
	it("refuses to store invalid overrides", () => {
		for (const fixture of invalidStored) {
			expect(Option.isNone(Schema.decodeUnknownOption(Stored)(fixture)), fixture.name).toBe(true)
		}
	})
})

// Reading them back never fails: each signal stamps as the gateway stamps it.
describe("stored retention values as the tables read them", () => {
	it("falls back per signal when reading invalid overrides", () => {
		for (const fixture of invalidStored) {
			expect(storedStamps(fixture.organization, fixture.source), fixture.name).toEqual(fixture.expected)
		}
	})
})
