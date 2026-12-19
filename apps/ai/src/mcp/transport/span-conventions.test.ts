import { describe, expect, it } from "@effect/vitest"
import type { FromClientEncoded } from "effect/rpc/RpcMessage"
import { mcpServerSpan, withMetaTraceContext } from "./span-conventions"

const request = (tag: string, payload: unknown) =>
	({ _tag: "Request", id: "7", tag, payload, headers: [] }) as const

const caller = { userAgent: undefined, clientAddress: undefined, userId: undefined, orgId: undefined }

describe("mcpServerSpan", () => {
	it("names the signed-in user, so a stateless server's calls still group into sessions", () => {
		const span = mcpServerSpan(request("tools/call", { name: "run_sql" }), "2025-06-18", {
			...caller,
			userId: "user_2abc",
		})
		expect(span.attributes.get("user.id")).toBe("user_2abc")
		const withOrg = mcpServerSpan(request("tools/call", { name: "run_sql" }), "2025-06-18", {
			...caller,
			orgId: "org_2xyz",
		})
		expect(withOrg.attributes.get("maple.org_id")).toBe("org_2xyz")
		expect(
			mcpServerSpan(request("tools/call", { name: "run_sql" }), "2025-06-18", caller).attributes.has(
				"user.id",
			),
		).toBe(false)
	})
})

describe("withMetaTraceContext", () => {
	const traced = (message: FromClientEncoded) => {
		const result = withMetaTraceContext(message)
		return result._tag === "Request" ? { traceId: result.traceId, spanId: result.spanId } : undefined
	}

	it("ignores a malformed traceparent", () => {
		expect(
			traced(request("tools/call", { name: "x", _meta: { traceparent: "not-a-traceparent" } })),
		).toEqual({
			traceId: undefined,
			spanId: undefined,
		})
	})

	it("drops trace fields set at the top level of the JSON-RPC body", () => {
		const spoofed = {
			...request("tools/call", { name: "x" }),
			traceId: "abc",
			spanId: "zz",
			sampled: false,
		}
		expect(traced(spoofed)).toEqual({ traceId: undefined, spanId: undefined })
	})

	it("takes the caller's span from a valid traceparent", () => {
		const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00"
		expect(traced(request("tools/call", { name: "x", _meta: { traceparent } }))).toEqual({
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
		})
	})
})
