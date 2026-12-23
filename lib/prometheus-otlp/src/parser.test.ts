import { describe, expect, it } from "vitest"
import { countSamples, isNotExposition, parsePrometheusText, type PromMetricFamily } from "./parser"

const familyByName = (families: ReadonlyArray<PromMetricFamily>, name: string): PromMetricFamily => {
	const family = families.find((f) => f.name === name)
	if (!family) throw new Error(`family ${name} not found`)
	return family
}

describe("parsePrometheusText", () => {
	it("parses an empty body", () => {
		{
			const result = parsePrometheusText("")
			expect.soft(result.families).toEqual([])
			expect.soft(result.skippedLineCount).toBe(0)
		}
		{
			// parses a realistic node_exporter style payload
			const body = [
				"# HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.",
				"# TYPE node_cpu_seconds_total counter",
				'node_cpu_seconds_total{cpu="0",mode="idle"} 312.4',
				'node_cpu_seconds_total{cpu="0",mode="user"} 12.7',
				"# HELP node_memory_bytes Memory information.",
				"# TYPE node_memory_bytes gauge",
				"node_memory_bytes 1.073741824e+09",
				"# HELP http_request_duration_seconds Request latency.",
				"# TYPE http_request_duration_seconds histogram",
				'http_request_duration_seconds_bucket{le="0.1"} 1',
				'http_request_duration_seconds_bucket{le="1"} 4',
				'http_request_duration_seconds_bucket{le="+Inf"} 10',
				"http_request_duration_seconds_sum 12.5",
				"http_request_duration_seconds_count 10",
				"# HELP rpc_duration_seconds RPC latency summary.",
				"# TYPE rpc_duration_seconds summary",
				'rpc_duration_seconds{quantile="0.5"} 0.05',
				'rpc_duration_seconds{quantile="0.99"} 0.2',
				"rpc_duration_seconds_sum 102.1",
				"rpc_duration_seconds_count 800",
				"untyped_thing 42",
			].join("\n")

			const result = parsePrometheusText(body)
			expect.soft(result.skippedLineCount).toBe(0)

			const counter = familyByName(result.families, "node_cpu_seconds_total")
			expect.soft(counter.type).toBe("counter")
			expect.soft(counter.help).toBe("Seconds the CPUs spent in each mode.")
			expect.soft(counter.samples).toHaveLength(2)
			expect.soft(counter.samples[0]).toEqual({
				name: "node_cpu_seconds_total",
				labels: { cpu: "0", mode: "idle" },
				value: 312.4,
				timestampMs: null,
			})

			const gauge = familyByName(result.families, "node_memory_bytes")
			expect.soft(gauge.type).toBe("gauge")
			expect.soft(gauge.samples[0]?.value).toBe(1.073741824e9)
			expect.soft(gauge.samples[0]?.labels).toEqual({})

			const histogram = familyByName(result.families, "http_request_duration_seconds")
			expect.soft(histogram.type).toBe("histogram")
			expect
				.soft(histogram.samples.map((s) => s.name))
				.toEqual([
					"http_request_duration_seconds_bucket",
					"http_request_duration_seconds_bucket",
					"http_request_duration_seconds_bucket",
					"http_request_duration_seconds_sum",
					"http_request_duration_seconds_count",
				])

			const summary = familyByName(result.families, "rpc_duration_seconds")
			expect.soft(summary.type).toBe("summary")
			expect.soft(summary.samples).toHaveLength(4)

			const untyped = familyByName(result.families, "untyped_thing")
			expect.soft(untyped.type).toBe("untyped")
			expect.soft(untyped.samples[0]?.value).toBe(42)
		}
		{
			// handles label escapes, commas and braces inside values, and trailing commas
			const body = [
				"# TYPE weird gauge",
				'weird{path="C:\\\\temp\\\\f.txt",msg="say \\"hi\\"",multi="a\\nb",comma="x,y{z}",} 1',
			].join("\n")

			const result = parsePrometheusText(body)
			expect.soft(result.skippedLineCount).toBe(0)
			const family = familyByName(result.families, "weird")
			expect.soft(family.samples[0]?.labels).toEqual({
				path: "C:\\temp\\f.txt",
				msg: 'say "hi"',
				multi: "a\nb",
				comma: "x,y{z}",
			})
		}
		{
			// parses +Inf, -Inf and NaN values
			const body = [
				"# TYPE extremes gauge",
				'extremes{kind="pos"} +Inf',
				'extremes{kind="neg"} -Inf',
				'extremes{kind="nan"} NaN',
			].join("\n")
			const result = parsePrometheusText(body)
			const family = familyByName(result.families, "extremes")
			expect.soft(family.samples[0]?.value).toBe(Number.POSITIVE_INFINITY)
			expect.soft(family.samples[1]?.value).toBe(Number.NEGATIVE_INFINITY)
			expect.soft(Number.isNaN(family.samples[2]?.value)).toBe(true)
		}
		{
			// parses optional timestamps (ms for text format, seconds for OpenMetrics)
			const body = [
				"# TYPE ts_metric gauge",
				'ts_metric{src="prom"} 1 1712345678901',
				'ts_metric{src="om"} 2 1712345678.5',
			].join("\n")
			const result = parsePrometheusText(body)
			const family = familyByName(result.families, "ts_metric")
			expect.soft(family.samples[0]?.timestampMs).toBe(1712345678901)
			expect.soft(family.samples[1]?.timestampMs).toBe(1712345678500)
		}
		{
			// skips malformed lines without throwing
			const body = [
				"# TYPE good gauge",
				"good 1",
				'bad{unterminated="x 2',
				"no_value_here",
				"value_not_number abc",
				"good 3 ts-not-a-number",
				"{} 5",
			].join("\n")
			const result = parsePrometheusText(body)
			expect.soft(result.skippedLineCount).toBe(5)
			const family = familyByName(result.families, "good")
			expect.soft(family.samples).toHaveLength(1)
		}
	})

	it("tolerates OpenMetrics constructs: EOF, UNIT, unknown type, exemplars, _total counters, _created", () => {
		{
			const body = [
				"# TYPE http_requests counter",
				"# UNIT http_requests requests",
				"# HELP http_requests Total requests.",
				'http_requests_total{code="200"} 100 # {trace_id="abc123"} 1.0',
				'http_requests_created{code="200"} 1712345678.5',
				"# TYPE mystery unknown",
				"mystery 7",
				"# EOF",
			].join("\n")

			const result = parsePrometheusText(body)
			expect.soft(result.skippedLineCount).toBe(0)

			const counter = familyByName(result.families, "http_requests")
			expect.soft(counter.type).toBe("counter")
			expect.soft(counter.unit).toBe("requests")
			// exemplar kept on its sample, _created dropped
			expect.soft(counter.samples).toHaveLength(1)
			expect.soft(counter.samples[0]).toEqual({
				name: "http_requests_total",
				labels: { code: "200" },
				value: 100,
				timestampMs: null,
				exemplar: { labels: { trace_id: "abc123" }, value: 1, timestampMs: null },
			})

			const mystery = familyByName(result.families, "mystery")
			expect.soft(mystery.type).toBe("untyped")
		}
		{
			// parses OpenMetrics exemplars on counter _total and histogram _bucket samples
			const body = [
				"# TYPE rpc_calls counter",
				'rpc_calls_total{method="get"} 17 1520879607.789 # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736",span_id="00f067aa0ba902b7"} 0.67 1520879607.5',
				"# TYPE rpc_seconds histogram",
				'rpc_seconds_bucket{le="0.01"} 0',
				'rpc_seconds_bucket{le="0.1"} 8 # {} 0.054',
				'rpc_seconds_bucket{le="1"} 11 # {trace_id="KOO5S4vxi0o"} 0.67',
				'rpc_seconds_bucket{le="+Inf"} 17 # {trace_id="oHg5SJYRHA0",note="a # b"} 9.8 1520879607.789',
				"rpc_seconds_count 17",
				"rpc_seconds_sum 324789.3",
				"# EOF",
			].join("\n")

			const result = parsePrometheusText(body)
			expect.soft(result.skippedLineCount).toBe(0)

			const [counter] = familyByName(result.families, "rpc_calls").samples
			expect.soft(counter?.value).toBe(17)
			expect.soft(counter?.timestampMs).toBe(1520879607789)
			expect.soft(counter?.exemplar).toEqual({
				labels: { trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", span_id: "00f067aa0ba902b7" },
				value: 0.67,
				timestampMs: 1520879607500,
			})

			const buckets = familyByName(result.families, "rpc_seconds").samples
			expect.soft(buckets.map((sample) => sample.exemplar)).toEqual([
				undefined,
				{ labels: {}, value: 0.054, timestampMs: null },
				{ labels: { trace_id: "KOO5S4vxi0o" }, value: 0.67, timestampMs: null },
				{
					labels: { trace_id: "oHg5SJYRHA0", note: "a # b" },
					value: 9.8,
					timestampMs: 1520879607789,
				},
				undefined,
				undefined,
			])
		}
		{
			// keeps the sample when its exemplar is malformed
			const body = [
				"# TYPE jobs counter",
				'jobs_total{queue="a"} 5 # {trace_id="abc" 0.5',
				'jobs_total{queue="b"} 6 # {trace_id="abc"}',
				'jobs_total{queue="c"} 7 # {trace_id="abc"} fast',
				'jobs_total{queue="d"} 8 # {trace_id="abc"} 0.5 soon',
				'jobs_total{queue="e"} 9 # trace_id="abc" 0.5',
				'jobs_total{queue="f"} 10 # {trace_id="abc"} 0.5 1520879607.789 extra',
				'jobs_total{queue="h"} 12 # {trace_id="abc"} 0.5 Infinity',
				'jobs_total{queue="i"} 13 # {trace_id="abc"} 0.5 -5',
				'jobs_total{queue="g"} 11 # {trace_id="ok"} 0.5',
			].join("\n")

			const result = parsePrometheusText(body)
			expect.soft(result.skippedLineCount).toBe(0)
			const samples = familyByName(result.families, "jobs").samples
			expect.soft(samples.map((sample) => sample.value)).toEqual([5, 6, 7, 8, 9, 10, 12, 13, 11])
			expect
				.soft(samples.map((sample) => sample.exemplar?.labels.trace_id))
				.toEqual([
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					"ok",
				])
		}
		{
			// handles CRLF line endings and blank lines
			const result = parsePrometheusText("# TYPE a gauge\r\n\r\na 1\r\n")
			expect.soft(result.skippedLineCount).toBe(0)
			expect.soft(familyByName(result.families, "a").samples[0]?.value).toBe(1)
		}
		{
			// drops families that end up with no samples (TYPE/HELP only)
			const result = parsePrometheusText("# TYPE ghost counter\n# HELP ghost Never emitted.")
			expect.soft(result.families).toEqual([])
		}
	})
})

describe("countSamples", () => {
	it("sums samples across families", () => {
		const { families } = parsePrometheusText(
			'# TYPE a gauge\na 1\n# TYPE b counter\nb_total 2\nb_total{x="y"} 3\n',
		)
		expect(countSamples(families)).toBe(3)
		expect(countSamples([])).toBe(0)
	})
})

describe("isNotExposition", () => {
	it("tells a web page from an exposition with nothing to report", () => {
		const of = (body: string) => isNotExposition(parsePrometheusText(body))
		expect.soft(of("<!doctype html>\n<title>Sign in</title>\n")).toBe(true)
		expect.soft(of("")).toBe(false)
		expect.soft(of("# TYPE up gauge\n")).toBe(false)
		expect.soft(of("up 1\n")).toBe(false)
	})
})
