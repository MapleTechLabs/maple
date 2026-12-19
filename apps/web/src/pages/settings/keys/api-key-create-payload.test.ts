import { V2ApiKeyCreateParams } from "@maple/domain/http/v2"
import { createRequest, emptyForm } from "./create-key"
import { Schema, Option } from "effect"
import { describe, expect, it } from "vitest"
import { buildApiKeyCreatePayload } from "./api-key-create-payload"

describe("buildApiKeyCreatePayload", () => {
	it("requires an exact deployment when issuing a reporting key", () => {
		const props = { id: "test", kind: "standard", open: true, grants: ["probes:report"] } as const
		const empty = emptyForm(false)
		const model = {
			...empty,
			name: { ...empty.name, value: "SDK" },
			scopeLevels: { probe_reports: "write", probes: "read" },
		} as const
		expect(Option.isNone(createRequest(model, props))).toBe(true)
		const request = Option.getOrThrow(
			createRequest(
				{
					...model,
					probeService: { ...empty.probeService, value: "api:v2" },
					probeEnvironment: { ...empty.probeEnvironment, value: "prod" },
				},
				props,
			),
		)
		expect(Schema.decodeSync(V2ApiKeyCreateParams)(request.payload).scopes).toEqual([
			"probe_reports~api:v2~prod:write",
			"probes:read",
		])
	})
	it("omits absent optional JSON fields", () => {
		const payload = buildApiKeyCreatePayload("  CI key  ", "   ", undefined)

		expect(payload).toEqual({ name: "CI key" })
		expect(() => Schema.encodeUnknownSync(V2ApiKeyCreateParams)(payload)).not.toThrow()
	})

	it("preserves the MCP kind and a non-empty description", () => {
		const payload = buildApiKeyCreatePayload("  MCP key  ", "  Claude desktop  ", "mcp", {
			scopes: ["traces:read"],
		})

		expect(payload).toEqual({
			name: "MCP key",
			description: "Claude desktop",
			kind: "mcp",
		})
		// MCP authentication requires an unscoped MCP-kind key. Ignore scopes at
		// the payload boundary even if a caller accidentally supplies them.
		expect(() => Schema.encodeUnknownSync(V2ApiKeyCreateParams)(payload)).not.toThrow()
	})

	it("includes expiry and scopes when provided", () => {
		const payload = buildApiKeyCreatePayload("CI key", "", undefined, {
			expiresInSeconds: 30 * 86_400,
			scopes: ["api_keys:read"],
		})

		expect(payload).toEqual({
			name: "CI key",
			expires_in_seconds: 2_592_000,
			scopes: ["api_keys:read"],
		})
		expect(() => Schema.encodeUnknownSync(V2ApiKeyCreateParams)(payload)).not.toThrow()
	})

	it("omits an empty scopes selection", () => {
		const payload = buildApiKeyCreatePayload("CI key", "", undefined, { scopes: [] })

		expect(payload).toEqual({ name: "CI key" })
		expect(() => Schema.encodeUnknownSync(V2ApiKeyCreateParams)(payload)).not.toThrow()
	})
})
