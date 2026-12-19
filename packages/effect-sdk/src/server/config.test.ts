import { describe, expect, it } from "vitest"
import * as EnvConfig from "./config.js"

describe("parseOtelResourceAttributes", () => {
	it("skips malformed pairs (no equals sign)", () => {
		const out = EnvConfig.parseOtelResourceAttributes("k=v,malformed,other=ok")
		expect(out).toEqual({ k: "v", other: "ok" })
	})
})

describe("resolveTraceSampleRate", () => {
	const rate = (env: Record<string, string>, warn: (message: string) => void = () => {}) =>
		EnvConfig.resolveTraceSampleRate((key) => env[key], warn)

	it("is unset without OTEL_TRACES_SAMPLER", () => {
		expect.soft(rate({})).toBeUndefined()
		// The argument alone selects nothing.
		expect.soft(rate({ OTEL_TRACES_SAMPLER_ARG: "0.1" })).toBeUndefined()

		// samples everything, with a warning, on a missing or invalid ratio
		const warnings: Array<string> = []
		const warn = (message: string) => void warnings.push(message)
		expect.soft(rate({ OTEL_TRACES_SAMPLER: "traceidratio" }, warn)).toBe(1)
		expect
			.soft(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "ten" }, warn))
			.toBe(1)
		expect
			.soft(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "1.5" }, warn))
			.toBe(1)
		expect
			.soft(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "-1" }, warn))
			.toBe(1)
		// A missing argument is the spec default, not a mistake.
		expect.soft(warnings).toHaveLength(3)
	})
})

it("parseOtlpHeaders", () => {
	// parses key=value pairs, lower-casing names and URL-decoding values
	expect.soft(EnvConfig.parseOtlpHeaders("X-Scope-OrgID=team%20a, Authorization=Bearer%20abc")).toEqual({
		"x-scope-orgid": "team a",
		authorization: "Bearer abc",
	})

	// keeps an equals sign inside a value and skips malformed pairs
	expect.soft(EnvConfig.parseOtlpHeaders("a=b=c,broken,=x")).toEqual({ a: "b=c" })

	// skips a header fetch would refuse, warning without quoting it
	const warnings: Array<string> = []
	const warn = (message: string) => void warnings.push(message)
	// A newline in a value, a space in a name, an empty value.
	const input = "x-api-key=s3cret%0Aline,bad name=v,authorization=,ok=1"
	expect.soft(EnvConfig.parseOtlpHeaders(input, warn)).toEqual({ ok: "1" })
	expect.soft(warnings).toHaveLength(1)
	expect.soft(warnings[0]).toContain("skipped 3")
	expect.soft(warnings[0]).not.toContain("s3cret")
})

describe("resolveOtlpHeaders", () => {
	const headers = (env: Record<string, string>) => EnvConfig.resolveOtlpHeaders((key) => env[key])
	const OTEL_EXPORTER_OTLP_HEADERS = "x-vendor-key=abc"

	it("keeps them from any other endpoint, so another backend's credential does not leak", () => {
		// No OTel endpoint: the export goes to Maple's ingest.
		expect(headers({ OTEL_EXPORTER_OTLP_HEADERS })).toEqual({})
		// MAPLE_ENDPOINT wins over the OTel endpoint.
		expect(
			headers({
				OTEL_EXPORTER_OTLP_HEADERS,
				OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318",
				MAPLE_ENDPOINT: "https://ingest.maple.dev",
			}),
		).toEqual({})
		// Set but blank still outranks the OTel endpoint where the endpoint is resolved.
		expect(
			headers({
				OTEL_EXPORTER_OTLP_HEADERS,
				OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318",
				MAPLE_ENDPOINT: "",
			}),
		).toEqual({})
	})
})
