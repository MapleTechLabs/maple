import { describe, expect, it } from "vitest"
import * as EnvConfig from "./config.js"

describe("parseOtelResourceAttributes", () => {
	it("parses comma-separated key=value pairs", () => {
		const out = EnvConfig.parseOtelResourceAttributes(
			"k8s.pod.ip=10.0.0.1,k8s.pod.uid=abc-123,k8s.pod.name=web-7d4c",
		)
		expect(out).toEqual({
			"k8s.pod.ip": "10.0.0.1",
			"k8s.pod.uid": "abc-123",
			"k8s.pod.name": "web-7d4c",
		})
	})

	it("trims whitespace around keys and values", () => {
		const out = EnvConfig.parseOtelResourceAttributes(
			"  service.name = checkout , deployment.environment = prod ",
		)
		expect(out).toEqual({
			"service.name": "checkout",
			"deployment.environment": "prod",
		})
	})

	it("URL-decodes values per OTel spec", () => {
		const out = EnvConfig.parseOtelResourceAttributes("url=https%3A%2F%2Fexample.com%2Fpath")
		expect(out).toEqual({ url: "https://example.com/path" })
	})

	it("falls back to raw value when URL-decoding fails", () => {
		const out = EnvConfig.parseOtelResourceAttributes("bad=50%off")
		expect(out).toEqual({ bad: "50%off" })
	})

	it("skips malformed pairs (no equals sign)", () => {
		const out = EnvConfig.parseOtelResourceAttributes("k=v,malformed,other=ok")
		expect(out).toEqual({ k: "v", other: "ok" })
	})

	it("skips empty keys", () => {
		const out = EnvConfig.parseOtelResourceAttributes("=novalue,k=v")
		expect(out).toEqual({ k: "v" })
	})

	it("returns an empty object for an empty string", () => {
		expect(EnvConfig.parseOtelResourceAttributes("")).toEqual({})
	})
})

describe("resolveTraceSampleRate", () => {
	const rate = (env: Record<string, string>, warn: (message: string) => void = () => {}) =>
		EnvConfig.resolveTraceSampleRate((key) => env[key], warn)

	it("is unset without OTEL_TRACES_SAMPLER", () => {
		expect(rate({})).toBeUndefined()
		// The argument alone selects nothing.
		expect(rate({ OTEL_TRACES_SAMPLER_ARG: "0.1" })).toBeUndefined()
	})

	it("maps the always-on and always-off samplers, parent-based or not", () => {
		expect(rate({ OTEL_TRACES_SAMPLER: "always_on" })).toBe(1)
		expect(rate({ OTEL_TRACES_SAMPLER: "parentbased_always_on" })).toBe(1)
		expect(rate({ OTEL_TRACES_SAMPLER: "always_off" })).toBe(0)
		expect(rate({ OTEL_TRACES_SAMPLER: "parentbased_always_off" })).toBe(0)
	})

	it("reads the ratio samplers' argument", () => {
		expect(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "0.25" })).toBe(0.25)
		expect(
			rate({ OTEL_TRACES_SAMPLER: " ParentBased_TraceIdRatio ", OTEL_TRACES_SAMPLER_ARG: " 0.1 " }),
		).toBe(0.1)
	})

	it("samples everything, with a warning, on a missing or invalid ratio", () => {
		const warnings: Array<string> = []
		const warn = (message: string) => void warnings.push(message)
		expect(rate({ OTEL_TRACES_SAMPLER: "traceidratio" }, warn)).toBe(1)
		expect(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "ten" }, warn)).toBe(1)
		expect(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "1.5" }, warn)).toBe(1)
		expect(rate({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "-1" }, warn)).toBe(1)
		// A missing argument is the spec default, not a mistake.
		expect(warnings).toHaveLength(3)
	})

	it("ignores a sampler it cannot run, with a warning", () => {
		const warnings: Array<string> = []
		expect(
			rate({ OTEL_TRACES_SAMPLER: "jaeger_remote" }, (message) => void warnings.push(message)),
		).toBeUndefined()
		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain("jaeger_remote")
	})
})

describe("parseOtlpHeaders", () => {
	it("parses key=value pairs, lower-casing names and URL-decoding values", () => {
		expect(EnvConfig.parseOtlpHeaders("X-Scope-OrgID=team%20a, Authorization=Bearer%20abc")).toEqual({
			"x-scope-orgid": "team a",
			authorization: "Bearer abc",
		})
	})

	it("keeps an equals sign inside a value and skips malformed pairs", () => {
		expect(EnvConfig.parseOtlpHeaders("a=b=c,broken,=x")).toEqual({ a: "b=c" })
	})

	it("skips a header fetch would refuse, warning without quoting it", () => {
		const warnings: Array<string> = []
		const warn = (message: string) => void warnings.push(message)
		// A newline in a value, a space in a name, an empty value.
		const input = "x-api-key=s3cret%0Aline,bad name=v,authorization=,ok=1"
		expect(EnvConfig.parseOtlpHeaders(input, warn)).toEqual({ ok: "1" })
		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain("skipped 3")
		expect(warnings[0]).not.toContain("s3cret")
	})
})

describe("resolveOtlpHeaders", () => {
	const headers = (env: Record<string, string>) => EnvConfig.resolveOtlpHeaders((key) => env[key])
	const OTEL_EXPORTER_OTLP_HEADERS = "x-vendor-key=abc"

	it("applies the headers when OTEL_EXPORTER_OTLP_ENDPOINT is the endpoint in use", () => {
		expect(
			headers({ OTEL_EXPORTER_OTLP_HEADERS, OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318" }),
		).toEqual({
			"x-vendor-key": "abc",
		})
	})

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
