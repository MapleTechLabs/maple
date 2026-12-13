import { describe, expect, it } from "vitest"
import { DateTime, Effect, Exit, Schema, Array as Arr } from "effect"
import { toInputSchema } from "../tools/registry"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { warehouseDateTime } from "@maple/query-engine"
import { normalizeArguments } from "./decode-issues"
import * as P from "./params"
import { CurrentWindowNotes, WindowNotes } from "./window-notes"

const decode = <S extends Schema.Codec<unknown, unknown, never, unknown>>(schema: S, input: unknown) =>
	Schema.decodeUnknownExit(schema)(input)

describe("MCP parameter vocabulary", () => {
	const limited = Schema.Struct({ limit: P.limit({ default: 20, max: 200, noun: "rows" }) })

	it("defaults, clamps and accepts numeric strings for limit", () => {
		expect(Schema.decodeSync(limited)({})).toEqual({ limit: 20 })
		expect(Schema.decodeSync(limited)({ limit: "15" })).toEqual({ limit: 15 })
		expect(Schema.decodeSync(limited)({ limit: 5000 })).toEqual({ limit: 200 })
		expect(Schema.decodeSync(limited)({ limit: 0.5 })).toEqual({ limit: 1 })
		expect(Exit.isFailure(decode(limited, { limit: "soon" }))).toBe(true)
		expect(Exit.isFailure(decode(limited, { limit: "" }))).toBe(true)
	})

	it("publishes the limit's default and cap in its description, as an optional number", () => {
		const schema = toInputSchema(limited)
		expect(schema.required ?? []).not.toContain("limit")
		expect(JSON.stringify(schema)).toContain("Max rows to return (default 20, max 200)")
	})

	it("reads a blank text filter as absent and trims the rest", () => {
		const schema = Schema.Struct({ service: P.service() })
		expect(Schema.decodeSync(schema)({ service: "  " })).toEqual({})
		expect(Schema.decodeSync(schema)({ service: " api " })).toEqual({ service: "api" })
		expect(Schema.decodeSync(schema)({})).toEqual({})
		expect(JSON.stringify(toInputSchema(schema))).toContain("Only this service")
	})

	it("trims a trace id and refuses a trace id and span id pasted together", () => {
		const schema = Schema.Struct({ trace_id: P.traceId("The trace ID") })
		const trace = "ed9fc071619c32b5bdf855e8202a3bdf"
		expect(Schema.decodeSync(schema)({ trace_id: ` ${trace} ` })).toEqual({ trace_id: trace })
		const pasted = decode(schema, { trace_id: `${trace} 469ca429fb394d61` })
		expect(Exit.isFailure(pasted)).toBe(true)
		expect(String(pasted)).toContain("a span id goes in `span_id`")
		expect(JSON.stringify(toInputSchema(schema))).toContain("The trace ID")
	})

	it("accepts a list as an array or a comma-separated string", () => {
		const schema = Schema.Struct({ services: P.optionalList("services") })
		expect(Schema.decodeSync(schema)({ services: "a, b,,c" })).toEqual({
			services: ["a", "b", "c"],
		})
		expect(Schema.decodeSync(schema)({ services: ["a"] })).toEqual({ services: ["a"] })
	})

	it("accepts boolean spellings", () => {
		const schema = Schema.Struct({ on: P.optionalFlag("on") })
		expect(Schema.decodeSync(schema)({ on: "true" })).toEqual({ on: true })
		expect(Schema.decodeSync(schema)({ on: "0" })).toEqual({ on: false })
		expect(Exit.isFailure(decode(schema, { on: "yes please" }))).toBe(true)
	})

	it("decodes a JSON parameter from its text or the object itself", () => {
		const Layout = Schema.Struct({ x: Schema.Number })
		const schema = Schema.Struct({ layout: P.optionalJson(Layout, "layout") })
		expect(Schema.decodeSync(schema)({ layout: '{"x":1}' })).toEqual({ layout: { x: 1 } })
		expect(Schema.decodeSync(schema)({ layout: { x: 2 } })).toEqual({ layout: { x: 2 } })
		expect(Exit.isFailure(decode(schema, { layout: '{"x":"one"}' }))).toBe(true)
	})

	describe("timeWindow", () => {
		const window = P.timeWindow({ defaultHours: 6, maxHours: 24 })
		const schema = Schema.Struct(window.fields)

		it("states the default and the cap in the published description", () => {
			const published = JSON.stringify(toInputSchema(schema))
			expect(published).toContain("Default: 6 hours before end_time.")
			expect(published).toContain("at most 1 day")
		})

		it("narrows a window wider than the cap and records why", async () => {
			const params = Schema.decodeSync(schema)({
				start_time: "2026-09-01 00:00:00",
				end_time: "2026-09-03 00:00:00",
			})
			const notes = new WindowNotes()
			const range = await Effect.runPromise(
				window
					.resolve(params, "search_traces")
					.pipe(Effect.provideService(CurrentWindowNotes, notes)),
			)
			expect(range).toEqual({ st: "2026-09-02 00:00:00", et: "2026-09-03 00:00:00" })
			expect(Arr.join(notes.notices, ",")).toContain("`search_traces` covers at most 1 day")
			const rendered = notes.decorate({ title: "T", scope: [["Time range", "x"]], blocks: [] })
			expect(rendered.scope?.at(-1)?.[0]).toBe("Now (UTC)")
		})

		it("rejects an inverted window", async () => {
			const params = Schema.decodeSync(schema)({
				start_time: "2026-09-03 00:00:00",
				end_time: "2026-09-01 00:00:00",
			})
			const exit = await Effect.runPromiseExit(window.resolve(params, "find_errors"))
			expect(JSON.stringify(exit)).toContain("is after end_time")
		})

		describe("relative bounds", () => {
			const known = ["start_time", "end_time"]
			const read = (input: Record<string, unknown>, nowMs: number) =>
				Schema.decodeUnknownExit(schema)(normalizeArguments(input, known, {}, new Map(), nowMs).args)
			const range = (input: Record<string, unknown>, nowMs: number) =>
				Schema.decodeUnknownSync(schema)(normalizeArguments(input, known, {}, new Map(), nowMs).args)

			it("says the bounds take relative values", () => {
				const published = JSON.stringify(toInputSchema(schema))
				expect(published).toContain("`-15m`")
				expect(published).toContain("`now`")
			})

			it("resolves to the absolute range the tool then reports", async () => {
				const nowMs = DateTime.nowUnsafe().epochMilliseconds
				const params = range({ start_time: "-15m", end_time: "now" }, nowMs)
				const resolved = await Effect.runPromise(window.resolve(params, "find_errors"))
				expect(resolved).toEqual({
					st: warehouseDateTime(nowMs - 15 * 60_000),
					et: warehouseDateTime(nowMs),
				})
			})

			it("rejects a start after the end, naming both resolved times", async () => {
				const nowMs = DateTime.nowUnsafe().epochMilliseconds
				const params = range({ start_time: "-1h", end_time: "-6h" }, nowMs)
				const exit = await Effect.runPromiseExit(window.resolve(params, "find_errors"))
				expect(JSON.stringify(exit)).toContain(
					`start_time (${warehouseDateTime(nowMs - 3_600_000)}) is after end_time (${warehouseDateTime(nowMs - 6 * 3_600_000)})`,
				)
			})

			it("refuses a bad unit and a future offset at the parameter boundary", () => {
				Arr.forEach(["-5y", "+1h", "-5", "-500d"], (value) => {
					const exit = read({ start_time: value }, DateTime.nowUnsafe().epochMilliseconds)
					expect(Exit.isFailure(exit)).toBe(true)
					expect(String(exit)).toContain("-15m")
					expect(String(exit)).toContain("at most 400 days back")
				})
			})
		})

		it("accepts ISO 8601 and the warehouse format alike", async () => {
			const params = Schema.decodeSync(schema)({
				start_time: "2026-09-01T00:00:00Z",
				end_time: "2026-09-01 03:00:00",
			})
			const range = await Effect.runPromise(window.resolve(params, "find_errors"))
			expect(range).toEqual({ st: "2026-09-01 00:00:00", et: "2026-09-01 03:00:00" })
		})
	})

	it("reads a dashboard id as its UUID or its REST id, and leaves another resource's REST id as sent", () => {
		const schema = Schema.Struct({ dashboard_id: P.resourceId("dashboard", "Dashboard") })
		const uuid = "018f2b3c-4d5e-6f70-8192-a3b4c5d6e7f8"
		const foreign = encodePublicId(PublicIdPrefixes.alertRule, uuid)
		const read = (value: string) => Schema.decodeSync(schema)({ dashboard_id: value }).dashboard_id
		expect(read(encodePublicId(PublicIdPrefixes.dashboard, uuid))).toBe(uuid)
		expect(read(` ${uuid} `)).toBe(uuid)
		expect(read(foreign)).toBe(foreign)
	})
})
