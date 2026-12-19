import { describe, expect, it } from "vitest"
import { ANTICIPATED_ERROR_IDENTIFIERS, isAnticipatedErrorIdentifier } from "./anticipated-errors"
import { deriveAnticipatedIdentifiers } from "./anticipated-errors-derive"

describe("ANTICIPATED_ERROR_IDENTIFIERS", () => {
	it("matches the reflection-derived set", () => {
		expect([...ANTICIPATED_ERROR_IDENTIFIERS].sort()).toEqual([...deriveAnticipatedIdentifiers()].sort())
	})

	it("includes exact tagged-error identifiers for 4xx business errors", () => {
		for (const identifier of [
			"@maple/http/errors/UnauthorizedError",
			"@maple/http/errors/RawSqlValidationError",
			"@maple/http/errors/IntegrationsNotConnectedError",
			"@maple/http/v2/InvalidRequestError",
			"@maple/http/v2/InvalidCredentialsError",
			"@maple/http/v2/RateLimitError",
			"@maple/http/errors/OnboardingAgentRunNotFoundError",
			"@maple/http/errors/OnboardingAgentRunClosedError",
		]) {
			expect(isAnticipatedErrorIdentifier(identifier), identifier).toBe(true)
		}
	})
})
