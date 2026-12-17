import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { RuntimeMetrics, RuntimeSeries } from "./data"
import { runtimeCardOf } from "./derive-runtime"

const series = (
	fields: Partial<RuntimeSeries> & Pick<RuntimeSeries, "id" | "unit" | "aggregation">,
	values: ReadonlyArray<number>,
): RuntimeSeries => ({
	label: fields.id,
	hint: "What it covers.",
	metricName: `metric.${fields.id}`,
	points: Arr.map(values, (value, index) => ({ bucket: `2026-10-01T12:0${index}:00.000Z`, value })),
	...fields,
})

const read = (
	runtime: NonNullable<RuntimeMetrics>["runtime"],
	version: string,
	...entries: ReadonlyArray<RuntimeSeries>
): RuntimeMetrics => ({
	runtime,
	version,
	reports: entries.length > 0 ? "charted" : "none",
	series: entries,
})

describe("runtimeCardOf", () => {
	it("draws no card while the read is out and for a service whose runtime is unknown", () => {
		expect(runtimeCardOf(undefined)).toBeNull()
		expect(runtimeCardOf(null)).toBeNull()
	})

	it("names the runtime and its version, and links the runtime's own template", () => {
		expect(runtimeCardOf(read("nodejs", "22.11.0"))).toMatchObject({
			scope: "Node.js 22.11.0",
			templateId: "nodejs-runtime",
		})
		expect(runtimeCardOf(read("jvm", ""))).toMatchObject({ scope: "JVM", templateId: "jvm-runtime" })
		expect(runtimeCardOf(read("dotnet", "9.0.1"))?.templateId).toBe("dotnet-runtime")
	})

	it("says what sends the metrics for a known runtime that reports none", () => {
		expect(runtimeCardOf(read("go", "1.25.4"))).toEqual({
			kind: "on-ramp",
			scope: "Go 1.25.4",
			templateId: "go-runtime",
			onRamp: "go.opentelemetry.io/contrib/instrumentation/runtime sends them once the service calls runtime.Start(); its histograms also need metric.WithProducer(runtime.NewProducer()) on the metric reader.",
		})
	})

	it("does not tell a service that reports runtime metrics to install them", () => {
		// The catalog lists the metric; it has no point in the window.
		expect(
			runtimeCardOf(
				read("python", "", series({ id: "memory", unit: "bytes", aggregation: "avg" }, [])),
			),
		).toEqual({ kind: "quiet", scope: "Python", templateId: "python-runtime" })
	})

	it("says so when the service sends runtime metrics the card charts none of", () => {
		expect(
			runtimeCardOf({ runtime: "nodejs", version: "22.11.0", reports: "uncharted", series: [] }),
		).toEqual({ kind: "uncharted", scope: "Node.js 22.11.0", templateId: "nodejs-runtime" })
	})

	it("leads a level with where it stands now, and notes its peak", () => {
		const card = runtimeCardOf(
			read(
				"go",
				"1.25.4",
				series({ id: "memory", label: "Memory used", unit: "bytes", aggregation: "avg" }, [
					64 * 1024 * 1024,
					96 * 1024 * 1024,
					80 * 1024 * 1024,
				]),
				series({ id: "goroutines", unit: "count", aggregation: "avg" }, [120.4, 118.6]),
			),
		)
		expect(card?.kind === "series" ? card.tiles : []).toEqual([
			{
				id: "memory",
				label: "Memory used",
				hint: "What it covers. Read from metric.memory.",
				value: "80.0 MB",
				subline: "peak 96.0 MB",
				spark: [64 * 1024 * 1024, 96 * 1024 * 1024, 80 * 1024 * 1024],
			},
			{
				id: "goroutines",
				label: "goroutines",
				hint: "What it covers. Read from metric.goroutines.",
				value: "119",
				subline: "peak 120",
				spark: [120.4, 118.6],
			},
		])
	})

	it("leads a worst-case series with its worst, in the unit a reader expects", () => {
		const card = runtimeCardOf(
			read(
				"jvm",
				"21.0.5",
				series({ id: "gc-pause", unit: "seconds", aggregation: "max" }, [0.004, 0.0425, 0.012]),
			),
		)
		expect(card?.kind === "series" ? card.tiles[0] : null).toMatchObject({
			value: "42.5ms",
			subline: "longest in this window",
		})
	})

	it("leads a percentile with its highest, and does not call an estimate the longest", () => {
		const card = runtimeCardOf(
			read(
				"go",
				"1.25.4",
				series({ id: "gc-pause", unit: "seconds", aggregation: "p99" }, [0.0004, 0.0021, 0.0009]),
			),
		)
		expect(card?.kind === "series" ? card.tiles[0] : null).toMatchObject({
			value: "2.1ms",
			subline: "highest in this window",
		})
	})

	it("leads a rate with its average over the window, not its last, still filling bucket", () => {
		const card = runtimeCardOf(
			read(
				"dotnet",
				"9.0.1",
				series({ id: "gc-time", unit: "ratio", aggregation: "rate" }, [0.02, 0.04, 0.0]),
				series({ id: "gc-collections", unit: "per_second", aggregation: "rate" }, [0.5, 1.5]),
				series(
					{ id: "allocation-rate", unit: "bytes_per_second", aggregation: "rate" },
					[1024, 3072],
				),
			),
		)
		expect(
			Arr.map(card?.kind === "series" ? card.tiles : [], (tile) => [tile.value, tile.subline]),
		).toEqual([
			["2.0%", "peak 4.0%"],
			["1/s", "peak 1.5/s"],
			["2.0 KB/s", "peak 3.0 KB/s"],
		])
	})
})
