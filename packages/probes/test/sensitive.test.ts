import { expect, it } from "vitest"
import { sensitiveParameter } from "../src/runtime.ts"

it.each([
	"ingestKey",
	"signing_key",
	"encryptionKey",
	"privKey",
	"webhookSignature",
	"connectionString",
	"databaseDsn",
	"otp",
	"userPin",
	"cardCvc",
	"customer_dob",
	"OTPCode",
	"authHeader",
])("never offers %s for capture", (name) => {
	expect(sensitiveParameter(name)).toBe(true)
})

it.each([
	"provider",
	"shippingMethod",
	"cacheKey",
	"spinner",
	"option",
	"author",
	"HTTPMethod",
	"scheduledAtMs",
])("leaves %s to the application's allowlist", (name) => {
	expect(sensitiveParameter(name)).toBe(false)
})
