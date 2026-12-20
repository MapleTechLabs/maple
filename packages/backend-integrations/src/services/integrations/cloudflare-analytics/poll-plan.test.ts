import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/domain/http"
import { Array as Arr, Number as Num, Schema } from "effect"
import { type CloudflareAnalyticsStateRow, ZONE_DATASETS } from "./datasets"
import { ALL_CLOUDFLARE_FEATURES, disabledDatasets } from "./features"
import { buildWorkItems } from "./poll-plan"
import { HTTP_DATASET, MAX_QUERIES_PER_REQUEST } from "./queries"

const ORG_ID = Schema.decodeSync(OrgId)("org_cf_plan")
const NOW = Date.UTC(2026, 9, 21, 18, 0, 0)

const makeZoneRow = (zoneId: string, dataset: string): CloudflareAnalyticsStateRow => ({
	id: `row_${zoneId}_${dataset}`,
	orgId: ORG_ID,
	accountId: "acc_1",
	dataset,
	zoneId,
	zoneName: `${zoneId}.example.com`,
	enabled: true,
	watermarkAt: null,
	backfillAt: null,
	lastSuccessAt: null,
	lastError: null,
	lastErrorAt: null,
	leaseUntil: null,
	discoveredAt: NOW,
	quantilesAvailable: true,
	settingsJson: null,
	settingsFetchedAt: NOW,
	grantCallCap: null,
	liveScriptsJson: null,
	backoffUntil: null,
	backoffStreak: 0,
	backoffReason: null,
	createdAt: NOW,
	updatedAt: NOW,
})

const queryNodeCount = (
	parts: ReadonlyArray<{ readonly dataset: { readonly aliases: ReadonlyArray<string> } }>,
) => Arr.reduce(parts, 0, (sum, part) => Num.sum(sum, part.dataset.aliases.length))

describe("cloudflare-analytics/poll-plan buildWorkItems", () => {
	it("keeps zones * alias nodes within Cloudflare's 10-query limit with ALL_CLOUDFLARE_FEATURES across 2+ zones", () => {
		const disabled = disabledDatasets(ALL_CLOUDFLARE_FEATURES)
		const enabledZoneDatasets = Arr.filter(ZONE_DATASETS, (dataset) => !disabled.has(dataset.id))
		const zoneIds = ["zone_1", "zone_2", "zone_3"]
		const rows = Arr.flatMap(zoneIds, (zoneId) =>
			Arr.map(enabledZoneDatasets, (dataset) => makeZoneRow(zoneId, dataset.id)),
		)

		const items = buildWorkItems(rows, NOW)
		const zoneItems = Arr.filter(items, (item) => item.scope === "zone")
		// All 5 zone datasets total 8 aliases, so each document can hold at most 1 zone (1 * 8 <= 10).
		assert.strictEqual(zoneItems.length, zoneIds.length)
		for (const item of zoneItems) {
			const itemZoneCount = new Set(
				Arr.flatMap(item.parts, (part) => Arr.map(part.rows, (r) => r.zoneId)),
			).size
			const nodes = queryNodeCount(item.parts)
			assert.isAtMost(Num.multiply(itemZoneCount, nodes), MAX_QUERIES_PER_REQUEST)
		}
	})

	it("keeps zones * alias nodes within Cloudflare's 10-query limit with http_requests only across 6+ zones", () => {
		const zoneIds = ["zone_1", "zone_2", "zone_3", "zone_4", "zone_5", "zone_6", "zone_7"]
		const rows = Arr.map(zoneIds, (zoneId) => makeZoneRow(zoneId, HTTP_DATASET))

		const items = buildWorkItems(rows, NOW)
		const zoneItems = Arr.filter(items, (item) => item.scope === "zone")
		// http_requests emits 2 aliases ("groups", "latency"), so max 5 zones per document (5 * 2 = 10).
		assert.strictEqual(zoneItems.length, 2)
		const chunkSizes = Arr.map(
			zoneItems,
			(item) => new Set(Arr.flatMap(item.parts, (part) => Arr.map(part.rows, (r) => r.zoneId))).size,
		)
		assert.deepStrictEqual(chunkSizes, [5, 2])
		for (const item of zoneItems) {
			const itemZoneCount = new Set(
				Arr.flatMap(item.parts, (part) => Arr.map(part.rows, (r) => r.zoneId)),
			).size
			const nodes = queryNodeCount(item.parts)
			assert.isAtMost(Num.multiply(itemZoneCount, nodes), MAX_QUERIES_PER_REQUEST)
		}
	})
})
