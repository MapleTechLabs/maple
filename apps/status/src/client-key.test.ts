import { describe, expect, it } from "vitest"
import { clientRateLimitKey } from "./client-key"

describe("clientRateLimitKey", () => {
	it("keys an IPv4 client that arrives mapped into IPv6 by its IPv4 address", () => {
		expect(clientRateLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7")
		expect(clientRateLimitKey("::ffff:cb00:7107")).toBe("203.0.113.7")
		expect(clientRateLimitKey("0:0:0:0:0:ffff:203.0.113.8")).toBe("203.0.113.8")
	})
})
