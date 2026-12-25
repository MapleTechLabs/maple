import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, String as Str } from "effect"
import { compile, compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { productEventsTimeseriesQuery } from "./product-events-explore"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-06-24 04:00:00",
	endTime: "2026-06-25 06:00:00",
	bucketSeconds: 3600,
}

const oneLine = (sql: string): string => Str.replace(/\s+/g, " ")(sql)

it("productEventsTimeseriesQuery", () => {
	// scopes to the org and buckets on the parameter
	const compiled = compileUnsafe(productEventsTimeseriesQuery({ metric: "count" }), params)
	expect.soft(compiled.tenantScope).toBe("single-tenant")
	expect.soft(compiled.sql).toContain("FROM product_events")
	expect.soft(compiled.sql).toContain("OrgId = 'org_1'")
	expect
		.soft(compiled.sql)
		.toContain("toStartOfInterval(product_events.Timestamp, INTERVAL 3600 SECOND) AS bucket")
	expect.soft(compiled.sql).toContain("count() AS value")
	expect.soft(compiled.sql).toContain("count() AS eventCount")
	expect.soft(compiled.rowSchemaSource).toBe("derived")

	// aggregates a numeric prop, reading text, NaN and infinity as no value
	const sqlFor = (metric: Parameters<typeof productEventsTimeseriesQuery>[0]["metric"]) =>
		oneLine(
			compileUnsafe(productEventsTimeseriesQuery({ metric, valueAttributeKey: "amount" }), params).sql,
		)
	const value =
		"if(isFinite(toFloat64OrNull(product_events.Attributes['amount'])), toFloat64OrNull(product_events.Attributes['amount']), NULL)"
	// No values reads 0 whichever the aggregate answers for an empty set: NULL or NaN.
	expect.soft(sqlFor("sum")).toContain(`ifNull(ifNotFinite(sum(${value}), 0), 0) AS value`)
	expect.soft(sqlFor("avg")).toContain(`ifNull(ifNotFinite(avgOrNull(${value}), 0), 0) AS value`)
	expect.soft(sqlFor("p95")).toContain(`ifNull(ifNotFinite(quantileOrNull(0.95)(${value}), 0), 0) AS value`)
	// The sample count is the rows that carry a number, not every row in the bucket.
	expect.soft(sqlFor("sum")).toContain(`countIf(${value} IS NOT NULL) AS eventCount`)

	// joins the sessions' dimensions only when a group-by reads one
	const plain = compileUnsafe(
		productEventsTimeseriesQuery({ metric: "count", groupBy: ["event_name"] }),
		params,
	).sql
	expect.soft(plain).not.toContain("session_replays")

	const grouped = oneLine(
		compileUnsafe(
			productEventsTimeseriesQuery({ metric: "visitors", groupBy: ["country", "utm_source"] }),
			params,
		).sql,
	)
	expect.soft(grouped).toContain("LEFT JOIN (SELECT")
	expect.soft(grouped).toContain("max(session_replays.Country) AS country")
	expect.soft(grouped).toContain("max(session_replays.UtmSource) AS utm_source")
	// The sessions are read under the caller's org, from a day before the window: a session
	// that started before it can still hold the window's events.
	expect.soft(grouped).toContain("session_replays.OrgId = 'org_1'")
	expect
		.soft(grouped)
		.toContain("session_replays.StartTime >= subtractHours(toDateTime('2026-06-24 04:00:00'), 24)")
	expect.soft(grouped).toContain("session_replays.SessionId != ''")

	// A filter on a session dimension reads the same sessions, so a group and the filter on it agree.
	const filtered = oneLine(
		compileUnsafe(productEventsTimeseriesQuery({ metric: "count", country: "DE" }), params).sql,
	)
	expect
		.soft(filtered)
		.toContain("session_replays.StartTime >= subtractHours(toDateTime('2026-06-24 04:00:00'), 24)")
	expect.soft(filtered).not.toContain("session_replays.StartTime >= '2026-06-24 04:00:00'")
	expect.soft(grouped).toContain("product_events.SessionId = sd.SessionId")
	// An event with no session groups as unset, not as a dropped row.
	expect.soft(grouped).toContain("coalesce(nullIf(coalesce(sd.country, ''), ''), '(none)')")
})

// Rows reach callers through `decodeRows`; an underived (or untyped series-cap)
// row schema would leave timestamps strings behind a `DateTime.Utc` type.
describe("product event rows decode timestamps to DateTime.Utc", () => {
	const tsRow = { bucket: "2026-06-24 04:00:00.000000000", groupName: "all", value: 1, eventCount: 1 }

	for (const [name, opts] of [
		["timeseries", { metric: "count" }],
		["timeseries, series-capped", { metric: "count", groupBy: ["event_name"], seriesLimit: 5 }],
	] as const) {
		it.effect(name, () =>
			Effect.gen(function* () {
				const compiled = yield* compile(productEventsTimeseriesQuery(opts), params)
				expect(compiled.rowSchemaSource).not.toBe("none")
				const [row] = yield* compiled.decodeRows([tsRow])
				assert.isDefined(row)
				expect(DateTime.toEpochMillis(row.bucket)).toBe(Date.UTC(2026, 5, 24, 4))
			}),
		)
	}
})
