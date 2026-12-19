import { expect, it } from "vitest"
import { ANTICIPATED_ERROR_IDENTIFIERS, isAnticipatedErrorIdentifier } from "./anticipated-errors"
import { deriveAnticipatedIdentifiers } from "./anticipated-errors-derive"

it("ANTICIPATED_ERROR_IDENTIFIERS", () => {
	// matches the reflection-derived set
	expect.soft([...ANTICIPATED_ERROR_IDENTIFIERS].sort()).toEqual([...deriveAnticipatedIdentifiers()].sort())

	// includes exact tagged-error identifiers for 4xx business errors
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
		expect.soft(isAnticipatedErrorIdentifier(identifier), identifier).toBe(true)
	}
})
