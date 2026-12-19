import { describe, expect, it } from "@effect/vitest"
import { AlertForbiddenError, AlertPersistenceError } from "@maple/domain/http"

import { toMcpHttpError } from "./map-http-error"

describe("toMcpHttpError", () => {
	it("reads a 403 as a permission problem in public words, never the internal tag", () => {
		const mapped = toMcpHttpError("create_alert_rule")(
			new AlertForbiddenError({ message: "Only admins can create alert rules" }),
		)
		expect({ tag: mapped._tag, reason: "reason" in mapped ? mapped.reason : undefined }).toEqual({
			tag: "@maple/mcp/errors/McpAuthInvalidError",
			reason: "insufficient_scope",
		})
		expect(mapped.message).not.toContain("@maple/")
	})

	it("keeps a retryable 5xx a real failure, saying a retry may work", () => {
		const mapped = toMcpHttpError("create_alert_rule")(
			new AlertPersistenceError({ message: "connection reset" }),
		)
		expect(mapped._tag).toBe("@maple/mcp/errors/McpQueryError")
		expect(mapped.message).toContain("Retrying in about 5s may work.")
	})
})
