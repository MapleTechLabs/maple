import { describe, expect, it } from "vitest"
import { Option } from "effect"
import { parseSpanDetailFields, parseSpanLinks, spanFlagBits, spanFlagsHex } from "./span-detail"

const LINKED_TRACE = "ffffffffffffffffffffffffffffffff"

const links = (overrides: Partial<Parameters<typeof parseSpanLinks>[0]> = {}) => ({
	linksTraceId: JSON.stringify([LINKED_TRACE, "00000000000000000000000000000000"]),
	linksSpanId: JSON.stringify(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]),
	linksTraceState: JSON.stringify(["vendor=1", ""]),
	linksAttributes: JSON.stringify([{ "messaging.batch": "7" }, {}]),
	...overrides,
})

describe("parseSpanLinks", () => {
	it("zips the parallel arrays in stored order", () => {
		expect(parseSpanLinks(links())).toEqual([
			{
				traceId: LINKED_TRACE,
				spanId: "aaaaaaaaaaaaaaaa",
				traceState: "vendor=1",
				attributes: { "messaging.batch": "7" },
			},
			{
				traceId: "00000000000000000000000000000000",
				spanId: "bbbbbbbbbbbbbbbb",
				traceState: "",
				attributes: {},
			},
		])
	})

	it("tolerates shorter sibling arrays", () => {
		const [first] = parseSpanLinks(
			links({
				linksTraceId: JSON.stringify([LINKED_TRACE]),
				linksTraceState: "[]",
				linksAttributes: "[]",
			}),
		)
		expect(first).toEqual({
			traceId: LINKED_TRACE,
			spanId: "aaaaaaaaaaaaaaaa",
			traceState: "",
			attributes: {},
		})
	})

	it("returns no links for undecodable input", () => {
		expect(parseSpanLinks(links({ linksTraceId: "not json" }))).toEqual([])
		expect(parseSpanLinks(links({ linksTraceId: "[]" }))).toEqual([])
	})
})

describe("parseSpanDetailFields", () => {
	it("decodes events, links, scope and sampling from one row", () => {
		const fields = parseSpanDetailFields({
			...links(),
			spanStart: "2026-03-20 08:00:00.000000000",
			eventsTimestamp: JSON.stringify(["2026-03-20 08:00:00.250000000"]),
			eventsName: JSON.stringify(["exception"]),
			eventsAttributes: JSON.stringify([{ "exception.type": "TypeError" }]),
			traceState: "vendor=1",
			sampleRate: 4,
			resourceSchemaUrl: "https://opentelemetry.io/schemas/1.27.0",
			scopeSchemaUrl: "https://opentelemetry.io/schemas/1.26.0",
			scopeName: "@maple/http",
			scopeVersion: "1.2.0",
			scopeAttributes: JSON.stringify({ "scope.kind": "server" }),
			flags: 0x301,
			droppedAttributesCount: 3,
			droppedEventsCount: 0,
			droppedLinksCount: null,
		})
		// A stored 0 is "none dropped"; NULL, a row from before the column, stays unknown.
		expect([
			fields.flags,
			fields.droppedAttributesCount,
			fields.droppedEventsCount,
			fields.droppedLinksCount,
		]).toEqual([0x301, 3, 0, null])
		expect(fields.events).toEqual([
			{
				name: "exception",
				timestamp: "2026-03-20T08:00:00.250Z",
				offsetMs: 250,
				attributes: { "exception.type": "TypeError" },
			},
		])
		expect(fields.links).toHaveLength(2)
		expect(fields.scope).toEqual({
			name: "@maple/http",
			version: "1.2.0",
			schemaUrl: "https://opentelemetry.io/schemas/1.26.0",
			attributes: { "scope.kind": "server" },
		})
		expect(fields.traceState).toBe("vendor=1")
		expect(fields.sampleRate).toBe(4)
		expect(fields.resourceSchemaUrl).toBe("https://opentelemetry.io/schemas/1.27.0")
	})

	it("keeps a scope attribute stored with an empty value", () => {
		const fields = parseSpanDetailFields({
			...links(),
			spanStart: "2026-03-20 08:00:00.000000000",
			eventsTimestamp: "[]",
			eventsName: "[]",
			eventsAttributes: "[]",
			traceState: "",
			sampleRate: 1,
			resourceSchemaUrl: "",
			scopeSchemaUrl: "",
			scopeName: "@maple/http",
			scopeVersion: "",
			scopeAttributes: JSON.stringify({ "scope.label": "", "scope.kind": "server" }),
		})
		expect(fields.scope.attributes).toEqual({ "scope.label": "", "scope.kind": "server" })
		// A row read before the flags and dropped counts were selected: unknown, not 0.
		expect([
			fields.flags,
			fields.droppedAttributesCount,
			fields.droppedEventsCount,
			fields.droppedLinksCount,
		]).toEqual([null, null, null, null])
	})
})

describe("spanFlagBits", () => {
	const plain = (flags: number | null | undefined) => {
		const bits = spanFlagBits(flags)
		return {
			sampled: Option.getOrUndefined(bits.sampled),
			parentIsRemote: Option.getOrUndefined(bits.parentIsRemote),
		}
	}

	it("reads the sampled bit and the parent's remoteness", () => {
		expect(plain(0x301)).toEqual({ sampled: true, parentIsRemote: true })
		expect(plain(0x101)).toEqual({ sampled: true, parentIsRemote: false })
		expect(plain(0x300)).toEqual({ sampled: false, parentIsRemote: true })
	})

	it("says nothing about the parent unless the SDK set the known bit", () => {
		// Bit 9 alone is not a claim: bit 8 is what makes it one.
		expect(plain(0x201)).toEqual({ sampled: true, parentIsRemote: undefined })
		expect(plain(0x01)).toEqual({ sampled: true, parentIsRemote: undefined })
	})

	it("says nothing for 0, which is an SDK that reports no flags, and for unknown", () => {
		expect(plain(0)).toEqual({ sampled: undefined, parentIsRemote: undefined })
		expect(plain(null)).toEqual({ sampled: undefined, parentIsRemote: undefined })
		expect(plain(undefined)).toEqual({ sampled: undefined, parentIsRemote: undefined })
	})

	it("spells the flags as the wire does", () => {
		expect([spanFlagsHex(0x301), spanFlagsHex(1)]).toEqual(["0x301", "0x01"])
	})
})
