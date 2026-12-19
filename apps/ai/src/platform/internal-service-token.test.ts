import { expect, it } from "vitest"
import { Option, Redacted } from "effect"
import { checkInternalServiceToken } from "./internal-service-token"

const configured = Option.some(Redacted.make("s3cret"))

it("checkInternalServiceToken", () => {
	// accepts the configured token behind the service prefix
	expect.soft(checkInternalServiceToken("maple_svc_s3cret", configured)).toBe("accepted")

	// rejects another token, or the right one without the prefix
	expect.soft(checkInternalServiceToken("maple_svc_other", configured)).toBe("rejected")
	expect.soft(checkInternalServiceToken("s3cret", configured)).toBe("rejected")
	expect.soft(checkInternalServiceToken("", configured)).toBe("rejected")

	// rejects a token of the same character length but more UTF-8 bytes
	expect.soft(checkInternalServiceToken("maple_svc_éééééé", configured)).toBe("rejected")

	// treats a blank configured token as none, so a bare prefix never matches it
	expect.soft(checkInternalServiceToken("maple_svc_", Option.some(Redacted.make("")))).toBe("unconfigured")
	expect.soft(checkInternalServiceToken("maple_svc_s3cret", Option.none())).toBe("unconfigured")
})
