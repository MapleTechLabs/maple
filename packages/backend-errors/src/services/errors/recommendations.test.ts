import { describe, expect, it } from "vitest"
import {
	type AttributeRecommendation,
	type ExistingIssueLike,
	canonicalKeysToProbe,
	detectAttributeRecommendations,
	planReconcileIssues,
} from "./recommendations"
import { Array as Arr } from "effect"

const key = (attributeKey: string, usageCount = 1) => ({ attributeKey, usageCount })

it("detectAttributeRecommendations", () => {
	{
		// flags double-emission (not a rename) when both deprecated and canonical are present
		const recs = detectAttributeRecommendations(
			[key("http.status_code"), key("http.response.status_code")],
			[],
		)
		expect.soft(recs).toHaveLength(1)
		expect.soft(recs[0]).toMatchObject({
			id: "dual:http.status_code",
			kind: "double-emission",
			applyable: false,
		})
	}
	{
		// caps generic naming advisories at 10, keeping the highest-usage keys
		const keys = Array.from({ length: 15 }, (_, i) => key(`customKey${i}`, i))
		const recs = detectAttributeRecommendations(keys, [])
		const naming = Arr.filter(recs, (r) => r.kind === "naming")
		expect.soft(naming).toHaveLength(10)
		expect.soft(Arr.map(naming, (r) => r.key)).toContain("customKey14")
		expect.soft(Arr.map(naming, (r) => r.key)).not.toContain("customKey0")
	}
	{
		// offers no applyable rename when a rare canonical key outside the top list is present
		// 250 busy keys push the canonical key out of a 200-key top list.
		const busy = Array.from({ length: 250 }, (_, i) => key(`app.key_${i}`, 1_000))
		const topKeys = [...busy.slice(0, 199), key("messaging.destination", 500)]
		const probe = canonicalKeysToProbe(topKeys, [])
		expect.soft(probe).toEqual(["messaging.destination.name"])
		// The service queries exactly the probed keys and appends what it finds.
		const recs = detectAttributeRecommendations([...topKeys, key("messaging.destination.name", 2)], [])
		expect.soft(recs).toEqual([
			expect.objectContaining({
				id: "dual:messaging.destination",
				kind: "double-emission",
				canonical: "messaging.destination.name",
				applyable: false,
			}),
		])
	}
})

const rec = (over: Partial<AttributeRecommendation> & { id: string }): AttributeRecommendation => ({
	kind: "rename",
	key: "http.status_code",
	canonical: "http.response.status_code",
	reason: "",
	usageCount: 1,
	applyable: true,
	...over,
})

const issue = (over: Partial<ExistingIssueLike> & { id: string }): ExistingIssueLike => ({
	number: 1,
	recommendationKey: "rename:http.status_code",
	sourceKey: "http.status_code",
	status: "open",
	...over,
})

describe("planReconcileIssues", () => {
	it("inserts a newly detected recommendation with the next per-org number", () => {
		const plan = planReconcileIssues(
			[rec({ id: "rename:http.status_code", usageCount: 9 })],
			[
				issue({
					id: "x",
					number: 7,
					recommendationKey: "rename:db.statement",
					sourceKey: "db.statement",
				}),
			],
			[],
			new Map([["http.status_code", 9]]),
		)
		expect(plan.inserts).toHaveLength(1)
		expect(plan.inserts[0]).toMatchObject({
			number: 8,
			recommendationKey: "rename:http.status_code",
			kind: "rename",
			sourceKey: "http.status_code",
			canonicalKey: "http.response.status_code",
			usageCount: 9,
		})
		// db.statement issue no longer detected, was open → resolved.
		expect(plan.updates).toContainEqual({ id: "x", nextStatus: "resolved" })
	})
	it("keeps a naming issue open while its key is still sent, though ten busier keys push it out", () => {
		const row = issue({ id: "x", recommendationKey: "naming:userId", sourceKey: "userId" })
		const planFor = (mapped: ReadonlyArray<string>, sent: ReadonlyArray<string>) =>
			planReconcileIssues([], [row], mapped, new Map(Arr.map(sent, (key) => [key, 5]))).updates
		expect(planFor([], ["userId"])).toEqual([{ id: "x", usageCount: 5 }])
		expect(planFor([], [])).toEqual([{ id: "x", nextStatus: "resolved" }])
		expect(planFor(["userId"], ["userId"])).toEqual([{ id: "x", nextStatus: "applied" }])
	})
	it("reopens an applied recommendation whose mapping was removed, and leaves a dismissed one", () => {
		const detected = [rec({ id: "rename:http.status_code", usageCount: 9 })]
		const planFor = (status: ExistingIssueLike["status"]) =>
			planReconcileIssues(detected, [issue({ id: "x", status })], [], new Map()).updates
		expect(planFor("applied")).toEqual([{ id: "x", usageCount: 9, nextStatus: "open" }])
		expect(planFor("dismissed")).toEqual([{ id: "x", usageCount: 9 }])
	})
})
