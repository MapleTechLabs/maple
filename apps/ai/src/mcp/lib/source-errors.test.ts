import { describe, expect, it } from "vitest"
import { IntegrationsUpstreamError } from "@maple/domain/http"
import { fromVcsLookupError } from "./source-errors"

const mapped = (error: IntegrationsUpstreamError) => fromVcsLookupError("search_source_code")(error)

describe("fromVcsLookupError", () => {
	it("keeps a GitHub outage a query failure", () => {
		const error = mapped(
			new IntegrationsUpstreamError({
				message: "Get pull request failed: 503 Service Unavailable",
				status: 503,
			}),
		)
		expect(error._tag).toBe("@maple/mcp/errors/McpQueryError")
	})
})
