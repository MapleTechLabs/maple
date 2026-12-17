import { UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, HashSet, String as Str } from "effect"
import {
	ABSENT_CHECK_FRESH_MS,
	ABSENT_GROUP_MEMORY_MS,
	MAX_ABSENT_GROUPS_PER_CHECK,
	planAbsentGroups,
	type RememberedGroup,
} from "./absent-groups"

const NOW_MS = Date.UTC(2026, 0, 2, 12)

const group = (groupKey: string, fields: Partial<RememberedGroup> = {}): RememberedGroup => ({
	groupKey,
	lastReportedAt: NOW_MS - 60_000,
	lastEvaluatedAt: NOW_MS - 60_000,
	firing: false,
	retired: false,
	...fields,
})

const plan = (
	remembered: ReadonlyArray<RememberedGroup>,
	reported: ReadonlyArray<string> = [],
	excluded: ReadonlyArray<string> = [],
) =>
	planAbsentGroups({
		remembered,
		reported: HashSet.fromIterable(reported),
		excluded: HashSet.fromIterable(excluded),
		nowMs: NOW_MS,
	})

describe("planAbsentGroups", () => {
	it("checks a remembered group the check did not report, and leaves the reported ones alone", () => {
		assert.deepStrictEqual(plan([group("checkout"), group("payments")], ["checkout"]), {
			check: ["payments"],
			forget: [],
			deferred: [],
			expired: [],
		})
	})

	it("never checks an excluded service or the row that holds the rule's own error", () => {
		assert.deepStrictEqual(plan([group("internal"), group(UNGROUPED_GROUP_KEY)], [], ["internal"]), {
			check: [],
			forget: [],
			deferred: [],
			expired: [],
		})
	})

	it("forgets a retired group", () => {
		assert.deepStrictEqual(plan([group("payments", { retired: true })]), {
			check: [],
			forget: ["payments"],
			deferred: [],
			expired: [],
		})
	})

	it("keeps the row of a retired group while a flow episode still runs for it", () => {
		assert.deepStrictEqual(plan([group("payments", { retired: true, firing: true })]), {
			check: [],
			forget: [],
			deferred: [],
			expired: [],
		})
	})

	it("remembers a group for a day after its last data, then forgets it", () => {
		// Each was checked a minute ago: an empty-window check does not keep a group remembered.
		const atTheEdge = group("edge", { lastReportedAt: NOW_MS - ABSENT_GROUP_MEMORY_MS })
		const pastIt = group("gone", { lastReportedAt: NOW_MS - ABSENT_GROUP_MEMORY_MS - 1 })
		assert.deepStrictEqual(plan([atTheEdge, pastIt]), {
			check: ["edge"],
			forget: ["gone"],
			deferred: [],
			expired: [],
		})
	})

	it("closes the incident of a group silent for a day, and keeps its row for that close", () => {
		const silent = group("payments", {
			lastReportedAt: NOW_MS - ABSENT_GROUP_MEMORY_MS - 1,
			firing: true,
		})
		const stillInMemory = group("queue", { lastReportedAt: NOW_MS - 60_000, firing: true })
		assert.deepStrictEqual(plan([silent, stillInMemory]), {
			check: ["queue"],
			forget: [],
			deferred: [],
			expired: ["payments"],
		})
	})

	it("leaves a silent group the rule stopped checking to the telemetry check", () => {
		// The rule's checks failed for a day, or the group sat past the cap: nothing proves silence.
		const silentFor = { lastReportedAt: NOW_MS - ABSENT_GROUP_MEMORY_MS - 1, firing: true }
		const watched = group("watched", { ...silentFor, lastEvaluatedAt: NOW_MS - ABSENT_CHECK_FRESH_MS })
		const unwatched = group("unwatched", {
			...silentFor,
			lastEvaluatedAt: NOW_MS - ABSENT_CHECK_FRESH_MS - 1,
		})
		assert.deepStrictEqual(plan([watched, unwatched]), {
			check: [],
			forget: [],
			deferred: [],
			expired: ["watched"],
		})
	})

	it("judges a row from before last data was recorded by its last check", () => {
		const legacy = (groupKey: string, lastEvaluatedAt: number | null, firing = false) =>
			group(groupKey, { lastReportedAt: null, lastEvaluatedAt, firing })
		assert.deepStrictEqual(
			plan([
				legacy("checked", NOW_MS - 60_000),
				legacy("unchecked", NOW_MS - ABSENT_GROUP_MEMORY_MS - 1),
				legacy("errored", null),
				// Its last check says nothing about its data: the orphaned-incident pass decides.
				legacy("unchecked-firing", NOW_MS - ABSENT_GROUP_MEMORY_MS - 1, true),
			]),
			{ check: ["checked"], forget: ["unchecked", "errored"], deferred: [], expired: [] },
		)
	})

	it("checks the same groups under the cap on every tick and counts the rest", () => {
		const keys = Arr.map(
			Arr.range(1, MAX_ABSENT_GROUPS_PER_CHECK + 3),
			(n) => `host-${Str.padStart(3, "0")(String(n))}`,
		)
		const result = plan(Arr.map(Arr.reverse(keys), (key) => group(key)))
		assert.deepStrictEqual(result.check, Arr.take(keys, MAX_ABSENT_GROUPS_PER_CHECK))
		assert.deepStrictEqual(result.deferred, Arr.drop(keys, MAX_ABSENT_GROUPS_PER_CHECK))
		assert.deepStrictEqual(result.forget, [])
	})

	it("checks a newly silent group before the ones already firing when over the cap", () => {
		const firing = Arr.map(Arr.range(1, MAX_ABSENT_GROUPS_PER_CHECK), (n) =>
			group(`gone-${Str.padStart(3, "0")(String(n))}`, { firing: true }),
		)
		const result = plan([...firing, group("zz-new")])
		assert.strictEqual(result.check[0], "zz-new")
		assert.lengthOf(result.check, MAX_ABSENT_GROUPS_PER_CHECK)
		// The firing group that lost its slot is deferred, not forgotten: its incident stays open.
		assert.deepStrictEqual(result.deferred, [
			`gone-${Str.padStart(3, "0")(String(MAX_ABSENT_GROUPS_PER_CHECK))}`,
		])
		assert.deepStrictEqual(result.forget, [])
	})
})
