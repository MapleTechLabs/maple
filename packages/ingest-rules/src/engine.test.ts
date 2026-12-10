import { describe, expect, it } from "@effect/vitest"
import type { IngestRuleSpec } from "@maple/domain/ingest-rules"
import { INGEST_RULE_LIMITS } from "@maple/domain/ingest-rules"
import { Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { applyRules, compileRules, formatDouble, globMatches, scanCut, type RuleRecord } from "./engine"
import { text } from "./fuzz-arbitraries"
import { hmacSha256, sha256, toHex, utf8 } from "./sha256"

const maskEverything: IngestRuleSpec = {
	signals: ["logs"],
	conditions: [],
	action: {
		_tag: "redact",
		keys: ["*secret*"],
		detectors: ["email", "credit_card", "jwt", "api_token", "ipv4", "ipv6", "phone", "iban"],
		patterns: ["ORD-[0-9]+"],
		scopes: ["attributes", "body"],
		method: "mask",
	},
}
const compiled = compileRules([maskEverything], "salt")
const logRecord = (attributes: Record<string, string>, body: string): RuleRecord => ({
	signal: "logs",
	resource: { "service.name": "api" },
	attributes,
	body,
})
const keptRecord = (record: RuleRecord): RuleRecord => {
	const outcome = applyRules(compiled, record)
	expect(outcome._tag).toBe("kept")
	return outcome._tag === "kept" ? outcome.record : record
}
const Attributes = Schema.Record(Schema.String, Schema.String)

describe("sha256", () => {
	it("matches the FIPS 180-2 vectors", () => {
		expect(toHex(sha256(utf8("")))).toBe(
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		)
		expect(toHex(sha256(utf8("abc")))).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		)
		expect(toHex(sha256(utf8(Str.repeat(1000)("a"))))).toBe(
			"41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3",
		)
	})

	it("matches RFC 4231 HMAC test case 2", () => {
		expect(toHex(hmacSha256(utf8("Jefe"), utf8("what do ya want for nothing?")))).toBe(
			"5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
		)
	})
})

describe("sampling", () => {
	it("draws once per record for every matching drop rule, like the gateway", () => {
		const halfDrop = (value: string): IngestRuleSpec => ({
			signals: ["logs"],
			conditions: [{ field: "body", op: "contains", value }],
			action: { _tag: "drop", keepPercent: 50 },
		})
		const draws = [0.3, 0.7]
		const outcome = applyRules(
			compileRules([halfDrop("a"), halfDrop("b")], "salt"),
			logRecord({}, "a b"),
			() => draws.shift() ?? 1,
		)
		expect(outcome._tag).toBe("kept")
		expect(draws).toEqual([0.7])
	})
})

describe("formatDouble", () => {
	it("writes doubles the way Rust's {} does", () => {
		expect(Arr.map([Infinity, -Infinity, Number.NaN, -0, 1e21, 1.5e-7, 2], formatDouble)).toEqual([
			"inf",
			"-inf",
			"NaN",
			"-0",
			"1000000000000000000000",
			"0.00000015",
			"2",
		])
	})
})

describe("globMatches", () => {
	it("matches case-insensitively with stars anywhere", () => {
		expect(globMatches("*password*", "DB_PASSWORD_HASH")).toBe(true)
		expect(globMatches("http.request.header.*", "http.request.header.authorization")).toBe(true)
		expect(globMatches("a*b*c", "axxbyyc")).toBe(true)
		expect(globMatches("a*b*c", "axxbyy")).toBe(false)
		expect(globMatches("user.id", "user.ids")).toBe(false)
	})
})

describe("applyRules properties", () => {
	it.prop(
		"masking twice changes nothing more than masking once",
		[Attributes, Schema.String],
		([attributes, body]) => {
			const once = keptRecord(logRecord(attributes, body))
			const twice = keptRecord(once)
			expect(twice.attributes).toEqual(once.attributes)
			expect(twice.body).toEqual(once.body)
		},
	)

	it.prop(
		"text with no digits, capitals, @, :, _ or - and no secret keys is untouched",
		[Attributes],
		([attributes]) => {
			const clean = Rec.fromEntries(
				Arr.map(
					Arr.filter(
						Rec.toEntries(attributes),
						([key]) => !Str.includes("secret")(Str.toLowerCase(key)),
					),
					([key, value]) => [key, Str.replace(/[0-9@A-Z:_-]/g, "x")(value)],
				),
			)
			expect(keptRecord(logRecord(clean, "plain words only")).attributes).toEqual(clean)
		},
	)
})

describe("scanCut", () => {
	it.prop(
		"cuts at the last whole code point within the byte cap, as the gateway does",
		[text],
		([value]) => {
			const cut = scanCut(value)
			const bytes = (part: string) => utf8(part).length
			expect(bytes(Str.slice(0, cut)(value))).toBeLessThanOrEqual(INGEST_RULE_LIMITS.scanBytes)
			expect(Str.slice(cut, cut + 1)(value)).not.toMatch(/^[\udc00-\udfff]$/u)
			const next = String.fromCodePoint(Option.getOrElse(Str.codePointAt(cut)(value), () => 0))
			if (cut < value.length)
				expect(bytes(Str.slice(0, cut)(value)) + bytes(next)).toBeGreaterThan(
					INGEST_RULE_LIMITS.scanBytes,
				)
		},
	)
})

describe("parse number types", () => {
	it("keeps whole numbers within 2^53 as ints and the rest as doubles", () => {
		const parseJson = compileRules(
			[
				{
					signals: ["logs"],
					conditions: [],
					action: { _tag: "parse", steps: [{ _tag: "json", source: "body" }] },
				},
			],
			"salt",
		)
		const outcome = applyRules(
			parseJson,
			logRecord({}, '{"a":1.0,"b":9007199254740993,"c":1e2,"d":-2.5}'),
		)
		const attributes = outcome._tag === "kept" ? outcome.record.attributes : {}
		expect(Rec.map(attributes, (value) => typeof value)).toEqual({
			a: "bigint",
			b: "number",
			c: "bigint",
			d: "number",
		})
	})
})

describe("printable UTF-8 bytes", () => {
	it("matches conditions and redacts printable UTF-8 bytes while keeping binary bytes opaque", () => {
		const rules = compileRules(
			[
				{
					signals: ["logs"],
					conditions: [{ field: "attribute", key: "payload", op: "contains", value: "dropme" }],
					action: { _tag: "drop", keepPercent: 0 },
				},
				{
					signals: ["logs"],
					conditions: [],
					action: {
						_tag: "redact",
						keys: [],
						detectors: ["email"],
						patterns: [],
						scopes: ["attributes", "body"],
						method: "mask",
					},
				},
			],
			"salt",
		)

		const dropped = applyRules(rules, {
			signal: "logs",
			resource: { "service.name": "api" },
			attributes: { payload: utf8("please\tdropme\nnow") },
		})
		expect(dropped._tag).toBe("dropped")

		const binaryNul = utf8("alice@example.org\u0000")
		const binaryInvalid = Uint8Array.from([0xff, 0x61, 0x40, 0x62, 0x2e, 0x63, 0x6f])
		const kept = applyRules(rules, {
			signal: "logs",
			resource: { "service.name": "api" },
			attributes: {
				prompt: utf8("email: alice@example.org"),
				binaryNul,
				binaryInvalid,
			},
			body: utf8("\ufeffcontact jane@example.com today"),
		})
		expect(kept._tag).toBe("kept")
		if (kept._tag !== "kept") return
		expect(kept.record.attributes).toEqual({
			prompt: utf8("email: [REDACTED:email]"),
			binaryNul,
			binaryInvalid,
		})
		expect(kept.record.body).toEqual(utf8("\ufeffcontact [REDACTED:email] today"))
	})
})
