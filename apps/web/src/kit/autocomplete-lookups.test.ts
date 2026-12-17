import { describe, it } from "@effect/vitest"
import { type QueryEngineExecuteRequest, QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import { type MapleInternalHttp, WarehouseExecutor } from "@maple/web-data/warehouse/warehouse-services"
import { mockedWarehouse } from "@maple/web-data/warehouse/testing"
import { Effect } from "effect"
import { strict as assert } from "node:assert"
import { type AutocompleteLookup, autocompleteLookup } from "./autocomplete-lookups"
import { lookupWhereValues } from "./where-field-command"

const window = { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" }

/** A warehouse that records each query it is asked and answers one key or one value. */
const recording =
	(queries: Array<unknown>) =>
	<A, E>(effect: Effect.Effect<A, E, WarehouseExecutor | MapleInternalHttp>) => {
		const answer = (request: QueryEngineExecuteRequest) =>
			Effect.sync(() => {
				queries.push(request.query)
				return new QueryEngineExecuteResponse({
					result:
						request.query.kind === "attributeValues"
							? { kind: "attributeValues", source: "traces", data: [{ value: "v1", count: 3 }] }
							: { kind: "attributeKeys", source: "traces", data: [{ key: "k", count: 3 }] },
				})
			})
		// The recording executor answers; the rest of the test warehouse fails as unmocked.
		return effect.pipe(
			Effect.provideService(WarehouseExecutor, { enqueue: answer, executeAlone: answer }),
			mockedWarehouse,
		)
	}

/** The queries one lookup sends. */
const queriesOf = (name: AutocompleteLookup) =>
	Effect.gen(function* () {
		const queries: Array<unknown> = []
		const answer = yield* autocompleteLookup(name, window).pipe(recording(queries))
		assert.deepStrictEqual(answer, { keys: ["k"] })
		return queries
	})

describe("autocomplete lookups", () => {
	it.effect("a logs query's keys come from the log scopes, never from a span's", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* queriesOf("logAttributeKeys"), [
				{ kind: "attributeKeys", source: "logs" },
			])
			assert.deepStrictEqual(yield* queriesOf("logResourceAttributeKeys"), [
				{ kind: "attributeKeys", source: "logs", scope: "resource" },
			])
		}),
	)

	it.effect("a traces query's keys still come from the span and trace resource scopes", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* queriesOf("spanAttributeKeys"), [
				{ kind: "attributeKeys", source: "traces", scope: "span" },
			])
			assert.deepStrictEqual(yield* queriesOf("resourceAttributeKeys"), [
				{ kind: "attributeKeys", source: "traces", scope: "resource" },
			])
		}),
	)
})

describe("where value reads", () => {
	const valuesQuery = (request: Parameters<typeof lookupWhereValues>[0]) =>
		Effect.gen(function* () {
			const queries: Array<unknown> = []
			yield* lookupWhereValues(request).pipe(recording(queries))
			return queries
		})

	it.effect("a resource key's values are read from the signal the lookup names", () =>
		Effect.gen(function* () {
			const key = { _tag: "Resource", ...window, attributeKey: "service.version" } as const
			assert.deepStrictEqual(yield* valuesQuery({ ...key, source: "logs" }), [
				{
					kind: "attributeValues",
					source: "logs",
					scope: "resource",
					attributeKey: "service.version",
				},
			])
			assert.deepStrictEqual(yield* valuesQuery(key), [
				{
					kind: "attributeValues",
					source: "traces",
					scope: "resource",
					attributeKey: "service.version",
				},
			])
		}),
	)

	it.effect(
		"a logs query's attribute key reads log record values, a traces query's reads span values",
		() =>
			Effect.gen(function* () {
				const key = { _tag: "Span", ...window, attributeKey: "order.id" } as const
				assert.deepStrictEqual(yield* valuesQuery({ ...key, source: "logs" }), [
					{ kind: "attributeValues", source: "logs", scope: "log", attributeKey: "order.id" },
				])
				assert.deepStrictEqual(yield* valuesQuery(key), [
					{ kind: "attributeValues", source: "traces", scope: "span", attributeKey: "order.id" },
				])
			}),
	)
})
