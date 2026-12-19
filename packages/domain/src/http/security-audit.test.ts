import { Schema, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { IsoDateTimeString } from "@maple/primitives"
import { publicHttpErrorBody } from "./error-policy"
import {
	SecurityAuditCreateTargetRequest,
	SecurityAuditCreditsUsedUpError,
	SecurityAuditNotInPlanError,
} from "./security-audit"

const failureOf = (input: unknown) => {
	const result = Schema.decodeUnknownExit(SecurityAuditCreateTargetRequest)(input)
	return result._tag === "Failure" ? String(result.cause) : "decoded"
}

it("SecurityAuditCreateTargetRequest", () => {
	// says what a scope path may contain instead of a bare filter failure
	const message = failureOf({ repository: "acme/api", branch: "main", scopePaths: ["../etc"] })
	expect.soft(message).toContain("Expected a repository-relative path like src/api")
	expect.soft(message).not.toContain("<filter>")

	// names the expected shape of a repository and a branch instead of a regex
	const repository = failureOf({ repository: "not a repo", branch: "main" })
	const branch = failureOf({ repository: "acme/api", branch: "--upload-pack=x" })
	expect.soft(repository).toContain("Expected a GitHub repository as owner/name")
	expect.soft(branch).toContain("Expected a branch name of letters")
	expect.soft(Arr.some([repository, branch], (message) => Str.includes("RegExp")(message))).toBe(false)

	// says why a branch ending in .lock is refused
	expect
		.soft(failureOf({ repository: "acme/api", branch: "main.lock" }))
		.toContain("Expected a branch name that does not end in '/' or '.lock'")
})

describe("security audit credit refusals", () => {
	it("tells a client to retry used-up credits at their reset, and a plan without them never", () => {
		const usedUp = publicHttpErrorBody(
			new SecurityAuditCreditsUsedUpError({
				message: "Used up.",
				resetsAt: Schema.decodeSync(IsoDateTimeString)("2026-11-07T09:00:00.000Z"),
			}),
		)
		const notInPlan = publicHttpErrorBody(new SecurityAuditNotInPlanError({ message: "No credits." }))
		expect([
			[usedUp.retryable, usedUp.recovery, usedUp.retry_at],
			[notInPlan.retryable, notInPlan.recovery],
		]).toEqual([
			[true, "retry", "2026-11-07T09:00:00.000Z"],
			[false, "none"],
		])
	})
})
