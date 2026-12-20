import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "vitest"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { WarehouseQueryError, type TenantContext } from "@maple/domain/http"
import type { IngestRuleSpec } from "@maple/domain/ingest-rules"
import { OrgId, UserId } from "@maple/primitives"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { IngestRulePreviewService, suggestRules, summarize } from "./IngestRulePreviewService"

describe("ingest rule preview totals", () => {
	const rows = [
		{ serviceName: "checkout", total: 1000, matched: 400 },
		{ serviceName: "api", total: 500, matched: 100 },
		{ serviceName: "quiet", total: 50, matched: 0 },
	]
	const sizes = new Map([
		["checkout", 300],
		["api", 1000],
	])

	it("lists the services with matches, busiest first", () => {
		expect(summarize("logs", rows, sizes, 0).services).toEqual([
			{ serviceName: "checkout", stored: 1000, matched: 400 },
			{ serviceName: "api", stored: 500, matched: 100 },
		])
		expect(summarize("logs", rows, sizes, 0).estimatedDropped).toBe(0)
	})
})

describe("suggested ingest rules", () => {
	const KB = 1000
	const spanSizes = new Map([
		["api", 500],
		["shop", 500],
	])

	it("samples a service's logs below warn when its info logs dominate, counting its debug logs too", () => {
		const suggestions = suggestRules(
			[
				{ serviceName: "api", level: "info", records: 900_000, bytes: 900_000 * KB },
				{ serviceName: "api", level: "debug", records: 100_000, bytes: 100_000 * KB },
				{ serviceName: "web", level: "info", records: 50_000, bytes: 50_000 * KB },
			],
			// A busy operation is never sampled: the gateway would keep the rest of its traces.
			[{ serviceName: "api", spanName: "GET /orders", records: 400_000 }],
			spanSizes,
			new Map(),
			{ logBytes: 1_050_000 * KB, spanBytes: 400_000 * 500 },
		)
		expect
			.soft(Arr.map(suggestions, (entry) => [entry.reason, entry.serviceName, entry.keepPercent]))
			.toEqual([
				["info_logs", "api", 10],
				["debug_logs", "api", 0],
			])
		expect.soft(suggestions[0]).toMatchObject({ records: 1_000_000, bytes: 1_000_000 * KB })
		expect.soft(suggestions[0]?.savedBytes).toBeCloseTo(1_000_000 * KB * 0.9)

		// suggests nothing for an org with no data
		expect.soft(suggestRules([], [], new Map(), new Map(), { logBytes: 0, spanBytes: 0 })).toEqual([])
	})
})

describe("ingest rule preview errors", () => {
	const tenant: TenantContext = {
		orgId: Schema.decodeSync(OrgId)("org_preview_errors"),
		userId: Schema.decodeSync(UserId)("user_preview_errors"),
		roles: [],
		permissions: Policy.grantsOf([]),
		authMode: "self_hosted",
	}
	const spec: IngestRuleSpec = {
		signals: ["logs"],
		conditions: [{ field: "body", op: "regex", value: "^retry [0-9]+$" }],
		action: { _tag: "drop", keepPercent: 0 },
	}
	/** Sizing reads answer empty; the match count fails with `failure`. */
	const previewWith = (failure: WarehouseQueryError) => {
		const warehouse = makeWarehouseServiceStub({
			// SAFETY: the preview hands the stub plain compiled queries, never a capability compile.
			compiledQuery: ((_tenant: unknown, compiled: CompiledQueryInput<unknown>) => {
				const query = compiledQueryOf(compiled)
				return Str.includes("countIf")(query.sql)
					? Effect.fail(failure)
					: query.decodeRows([]).pipe(Effect.orDie)
			}) as never,
		})
		return Effect.gen(function* () {
			const service = yield* IngestRulePreviewService
			return yield* service.preview(tenant, spec, Date.UTC(2026, 10, 23, 12))
		}).pipe(
			Effect.flip,
			Effect.provide(
				Layer.effect(IngestRulePreviewService, IngestRulePreviewService.make).pipe(
					Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
				),
			),
		)
	}

	it("answers a regex the warehouse cannot compile as an invalid rule, not a warehouse failure", async () => {
		const error = await Effect.runPromise(
			previewWith(
				new WarehouseQueryError({
					message: "Cannot compile re2",
					pipeName: "ingestRulePreviewLogs",
					clickhouseType: "CANNOT_COMPILE_REGEXP",
				}),
			),
		)
		expect(error._tag).toBe("@maple/http/errors/IngestRuleValidationError")
	})
})
