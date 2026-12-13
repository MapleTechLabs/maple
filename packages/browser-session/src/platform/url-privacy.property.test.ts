import * as Gen from "@maple/oracle/gen"
import { afterEach, describe, expect, it } from "vitest"
import { addUrlSanitizer, redactUrl, resetUrlSanitizersForTests, scrubUrl } from "./url-privacy"

afterEach(() => resetUrlSanitizersForTests())

const CREDENTIAL_PARAMS = [
	"token",
	"access_token",
	"code",
	"password",
	"api_key",
	"sig",
	"X-Amz-Signature",
	"oobCode",
	// Matched by their normalized suffix rather than by an exact name.
	"accessToken",
	"authToken",
	"auth_token",
	"user_token",
	"__clerk_db_jwt",
	"clientSecret",
	"x-api-key",
	"newPassword",
]

/** Long and random enough that finding it in the output means it leaked. */
const secret = Gen.matching(/^[A-Za-z0-9]{12,40}$/)

/** Upper/lower-cased letter by letter: parameter names match case-insensitively. */
const anyCase = (name: string) =>
	Gen.map(Gen.array(Gen.boolean, { minLength: name.length, maxLength: name.length }), (upper) =>
		Array.from(name)
			.map((ch, i) => (upper[i] ? ch.toUpperCase() : ch.toLowerCase()))
			.join(""),
	)

const credentialName = Gen.flatMap(Gen.pick(CREDENTIAL_PARAMS), anyCase)

const harmlessName = Gen.pick([
	"tab",
	"page",
	"q",
	"sort",
	"utm_source",
	"ref",
	"lang",
	"tokenizer_mode",
	"secretary",
	"keyboard",
])
const harmlessValue = Gen.matching(/^[a-z0-9-]{0,12}$/)
const harmlessQuery = Gen.map(Gen.array(Gen.all([harmlessName, harmlessValue]), { maxLength: 4 }), (pairs) =>
	pairs.map(([name, value]) => `${name}=${value}`).join("&"),
)

const base = Gen.pick([
	"https://app.test/reset",
	"http://localhost:3000/a/b",
	"/relative/path",
	"path/only",
	"//cdn.test/x",
])

/** Where in a URL a credential can ride. */
const placement = Gen.pick(["query", "fragment", "hash-route", "slashless-hash-route"])

const urlWithCredential = Gen.map(
	Gen.all({ base, name: credentialName, value: secret, other: harmlessQuery, placement }),
	({ base, name, value, other, placement }) => {
		const pair = other ? `${other}&${name}=${value}` : `${name}=${value}`
		const url =
			placement === "query"
				? `${base}?${pair}`
				: placement === "fragment"
					? `${base}#${pair}`
					: placement === "hash-route"
						? `${base}#/route?${pair}`
						: `${base}#route?${pair}`
		return { url, value }
	},
)

/** A URL `new URL` rejects: a space in the host. */
const unparsableUrlWithCredential = Gen.map(
	Gen.all({
		name: credentialName,
		value: secret,
		other: harmlessQuery,
		separator: Gen.pick(["?", "#", ";"]),
	}),
	({ name, value, other, separator }) => {
		const pair = other ? `${other}&${name}=${value}` : `${name}=${value}`
		return { url: `https://exa mple.test/a${separator}${pair}`, value }
	},
)

const userinfoUrl = Gen.map(
	Gen.all({
		user: secret,
		password: secret,
		start: Gen.pick(["https://", "http://", "//"]),
		host: Gen.pick(["app.test", "exa mple.test"]),
		rest: Gen.pick(["", "/x", "/x?page=2", "/#/route"]),
	}),
	({ user, password, start, host, rest }) => ({
		url: `${start}${user}:${password}@${host}${rest}`,
		user,
		password,
	}),
)

describe("redactUrl", () => {
	it("never lets a credential parameter's value through, wherever it rides", () => {
		Gen.assert(urlWithCredential, ({ url, value }) => {
			expect(redactUrl(url)).not.toContain(value)
		})
	})

	it("redacts a credential name however it is percent-encoded", () => {
		Gen.assert(Gen.all([Gen.pick(CREDENTIAL_PARAMS), secret]), ([name, value]) => {
			const encoded = Array.from(name)
				.map((ch) => `%${ch.charCodeAt(0).toString(16)}`)
				.join("")
			expect(redactUrl(`https://app.test/?${encoded}=${value}`)).not.toContain(value)
		})
	})

	it("redacts credentials in a URL the parser rejects", () => {
		Gen.assert(unparsableUrlWithCredential, ({ url, value }) => {
			expect(redactUrl(url)).not.toContain(value)
		})
	})

	it("drops the username and password from userinfo, parsable or not", () => {
		Gen.assert(userinfoUrl, ({ url, user, password }) => {
			const out = redactUrl(url)
			expect(out).not.toContain(user)
			expect(out).not.toContain(password)
		})
	})

	it("keeps a slashless hash route's path while redacting its query", () => {
		expect(redactUrl("https://app.test/#reset?token=abc123&page=2")).toBe(
			"https://app.test/#reset?token=REDACTED&page=2",
		)
	})

	it("leaves a URL with no credential parameter exactly as it was", () => {
		Gen.assert(Gen.all([base, harmlessQuery, Gen.boolean]), ([start, query, inFragment]) => {
			const url = query ? `${start}${inFragment ? "#" : "?"}${query}` : start
			expect(redactUrl(url)).toBe(url)
		})
	})

	it("is idempotent", () => {
		Gen.assert(
			Gen.oneOf(
				Gen.map(urlWithCredential, ({ url }) => url),
				Gen.map(unparsableUrlWithCredential, ({ url }) => url),
				Gen.map(userinfoUrl, ({ url }) => url),
				Gen.webUrl,
			),
			(url) => {
				const once = redactUrl(url)
				expect(redactUrl(once)).toBe(once)
			},
		)
	})

	it("returns any input without a query, fragment, userinfo or matrix part unchanged, and never throws", () => {
		Gen.assert(Gen.oneOf(Gen.unicodeText(), Gen.binaryText()), (url) => {
			const out = redactUrl(url)
			if (!/[?#@;]/.test(url)) expect(out).toBe(url)
			else expect(redactUrl(out)).toBe(out)
		})
	})
})

describe("scrubUrl", () => {
	it("keeps the default redaction whatever a host sanitizer does", () => {
		Gen.assert(
			Gen.all([urlWithCredential, Gen.unknownValue, Gen.boolean]),
			([{ url, value }, returned, throws]) => {
				resetUrlSanitizersForTests()
				addUrlSanitizer(() => {
					if (throws) throw new Error("broken sanitizer")
					return returned as string
				})
				const out = scrubUrl(url)
				expect(typeof out).toBe("string")
				// A sanitizer may rewrite the URL entirely, but it only ever sees the redacted one.
				if (typeof returned !== "string") expect(out).not.toContain(value)
			},
		)
	})
})
