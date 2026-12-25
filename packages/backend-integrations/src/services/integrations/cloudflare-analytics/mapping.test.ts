import { CF_METRIC } from "@maple/query-engine-integrations/cloudflare"
import { nth } from "@maple/backend-testing/nth"
import { assert, describe, it } from "@effect/vitest"
import { mapHttpGroups, mapWorkersGroups, SCOPE_NAME } from "./mapping"
import {
	mapDnsGroups,
	mapDurableObjectsGroups,
	mapFirewallGroups,
	mapQueueBacklogGroups,
	mapQueueConsumersGroups,
	MAX_DNS_QUERY_NAMES,
	MAX_HTTP_PATHS,
	OTHER_BUCKET,
	seriesKey,
} from "./mapping"
import { mapHttpDimensionGroups, mapHttpPathGroups, normalizePath, normalizeProtocol } from "./mapping"
import { topTrafficFilterVariables, topTrafficQuery } from "./queries"
import { Array as Arr, String as Str, Option } from "effect"

const BUCKET = "2026-07-02T12:00:00Z"
const BUCKET_TS = "2026-07-02 12:00:00.000"

describe("seriesKey", () => {
	const key = (metric_attributes: Record<string, string>) =>
		seriesKey({ timestamp: BUCKET_TS, metric_name: "m", service_name: "s", metric_attributes })

	it("ignores the order of the attributes", () => {
		assert.strictEqual(key({ a: "1", b: "2", c: "3" }), key({ c: "3", a: "1", b: "2" }))
	})

	it("gives different attribute sets different keys, also when values hold the separator", () => {
		const sets: ReadonlyArray<Record<string, string>> = [
			{},
			{ a: "" },
			{ "": "a" },
			{ a: "b" },
			{ b: "a" },
			{ ab: "" },
			{ a: "1", b: "2" },
			{ a: "2", b: "1" },
			{ a: "11:b1:2" },
			{ a: "1:b1:2" },
			{ a: "1", "b1:2": "" },
			{ "a1:1": "b1:2" },
			{ a: "1,b:2" },
			{ a: '1","b":"2' },
		]
		assert.strictEqual(new Set(Arr.map(sets, key)).size, sets.length)
	})

	it("keeps another time, metric or service apart", () => {
		const row = { timestamp: BUCKET_TS, metric_name: "m", service_name: "s", metric_attributes: {} }
		const rows = [
			row,
			{ ...row, timestamp: "2026-07-02 12:05:00.000" },
			{ ...row, metric_name: "n" },
			{ ...row, service_name: "t" },
		]
		assert.strictEqual(new Set(Arr.map(rows, seriesKey)).size, rows.length)
	})
})

describe("mapHttpGroups", () => {
	const input = {
		orgId: "org_test",
		zoneId: "zone-1",
		zoneName: "example.com",
		groups: [
			{
				count: 10,
				avg: { sampleInterval: 10 },
				sum: { edgeResponseBytes: 5000, visits: 8 },
				dimensions: { datetimeFiveMinutes: BUCKET, cacheStatus: "hit", edgeResponseStatus: 200 },
			},
		],
		latency: [
			{
				count: 10,
				quantiles: {
					edgeTimeToFirstByteMsP50: 42,
					edgeTimeToFirstByteMsP95: 180,
					edgeTimeToFirstByteMsP99: 400,
					originResponseDurationMsP50: 12,
					originResponseDurationMsP95: 90,
					originResponseDurationMsP99: 300,
				},
				dimensions: { datetimeFiveMinutes: BUCKET },
			},
		],
	}

	it("scales the ABR count by sampleInterval and emits delta sums", () => {
		const { sumRows } = mapHttpGroups(input)
		const requests = Option.getOrThrow(
			Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.requests),
		)
		assert.strictEqual(requests.value, 100)
		assert.strictEqual(requests.aggregation_temporality, 1)
		assert.strictEqual(requests.is_monotonic, true)
		assert.strictEqual(requests.timestamp, BUCKET_TS)
		assert.strictEqual(requests.service_name, "cloudflare/example.com")
		assert.deepStrictEqual(requests.metric_attributes, {
			"cache.status": "hit",
			"http.status_class": "2xx",
			"server.address": "unknown",
		})
		assert.strictEqual(requests.resource_attributes.maple_org_id, "org_test")
		assert.strictEqual(requests.resource_attributes["service.name"], "cloudflare/example.com")
		assert.strictEqual(requests.resource_attributes["cloudflare.zone.id"], "zone-1")
		assert.strictEqual(requests.scope_name, SCOPE_NAME)

		const bytes = Option.getOrThrow(Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.bytes))
		assert.strictEqual(bytes.value, 5000)
		assert.strictEqual(bytes.metric_unit, "By")
		const visits = Option.getOrThrow(
			Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.visits),
		)
		assert.strictEqual(visits.value, 8)
	})
})

describe("normalizePath", () => {
	it("strips query strings, guards empties, and truncates pathological lengths", () => {
		assert.strictEqual(normalizePath("/api/users"), "/api/users")
		assert.strictEqual(normalizePath("/search?q=hi&token=secret"), "/search")
		assert.strictEqual(normalizePath(null), "unknown")
		assert.strictEqual(normalizePath(""), "unknown")
		// A path that is nothing but a query string has no path to keep.
		assert.strictEqual(normalizePath("?a=1"), "unknown")
		const long = `/${Str.repeat(500)("x")}`
		assert.strictEqual(normalizePath(long).length, 201)
		assert.isTrue(Str.endsWith("…")(normalizePath(long)))
	})
})

describe("normalizeProtocol", () => {
	it("reduces Cloudflare's protocol label to the semconv version", () => {
		assert.strictEqual(normalizeProtocol("HTTP/1.1"), "1.1")
		assert.strictEqual(normalizeProtocol("HTTP/2"), "2")
		assert.strictEqual(normalizeProtocol("HTTP/3"), "3")
		assert.strictEqual(normalizeProtocol(null), "unknown")
		// Anything that isn't the documented shape passes through rather than being mangled.
		assert.strictEqual(normalizeProtocol("SPDY"), "SPDY")
	})
})

describe("mapHttpPathGroups", () => {
	const base = { orgId: "org_test", zoneId: "zone-1", zoneName: "example.com" }
	const group = (path: string, count: number, bytes = 0) => ({
		count,
		avg: { sampleInterval: 10 },
		sum: { edgeResponseBytes: bytes },
		dimensions: { datetimeFiveMinutes: BUCKET, clientRequestPath: path },
	})

	it("emits requests, bytes and errors under one url.path attribute", () => {
		const { sumRows, gaugeRows } = mapHttpPathGroups({
			...base,
			groups: [group("/api/users", 10, 5000)],
			errors: [group("/api/users", 2)],
		})
		assert.strictEqual(gaugeRows.length, 0)
		const byMetric = new Map(Arr.map(sumRows, (row) => [row.metric_name, row]))
		assert.strictEqual(byMetric.get(CF_METRIC.requestsByPath)?.value, 100)
		assert.strictEqual(byMetric.get(CF_METRIC.bytesByPath)?.value, 5000)
		assert.strictEqual(byMetric.get(CF_METRIC.errorsByPath)?.value, 20)
		for (const row of sumRows) {
			assert.strictEqual(row.metric_attributes["url.path"], "/api/users")
			assert.strictEqual(row.service_name, "cloudflare/example.com")
			assert.strictEqual(row.scope_name, SCOPE_NAME)
		}
	})

	it("adds the paths past the cap into one point per metric", () => {
		const kept = Arr.makeBy(MAX_HTTP_PATHS, (index) => group(`/kept/${index}`, 100, 10))
		const tail = Arr.makeBy(30, (index) => group(`/tail/${index}`, 1, 5))
		const { sumRows } = mapHttpPathGroups({ ...base, groups: [...kept, ...tail], errors: [] })
		const requests = Arr.filter(sumRows, (row) => row.metric_name === CF_METRIC.requestsByPath)
		assert.strictEqual(requests.length, MAX_HTTP_PATHS + 1)
		const other = Arr.filter(sumRows, (row) => row.metric_attributes["url.path"] === OTHER_BUCKET)
		assert.deepStrictEqual(
			Arr.map(other, (row) => [row.metric_name, row.value]),
			[
				[CF_METRIC.requestsByPath, 300],
				[CF_METRIC.bytesByPath, 150],
			],
		)
	})
})

describe("mapHttpDimensionGroups", () => {
	const base = { orgId: "org_test", zoneId: "zone-1", zoneName: "example.com" }

	it("maps country groups to ISO-code attributes on requests and bytes", () => {
		{
			const { sumRows } = mapHttpDimensionGroups({
				...base,
				countries: [
					{
						count: 4,
						avg: { sampleInterval: 10 },
						sum: { edgeResponseBytes: 900 },
						dimensions: { datetimeFiveMinutes: BUCKET, clientCountryName: "DE" },
					},
				],
				clients: [],
			})
			const requests = Option.getOrThrow(
				Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.requestsByCountry),
			)
			const bytes = Option.getOrThrow(
				Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.bytesByCountry),
			)
			assert.strictEqual(requests.value, 40)
			assert.strictEqual(requests.metric_attributes["geo.country_iso_code"], "DE")
			assert.strictEqual(bytes.value, 900)
		}
		{
			// labels missing dimensions rather than dropping the group
			const { sumRows } = mapHttpDimensionGroups({
				...base,
				countries: [],
				clients: [
					{
						count: 1,
						avg: { sampleInterval: 1 },
						dimensions: {
							datetimeFiveMinutes: BUCKET,
							clientRequestHTTPMethodName: null,
							clientRequestHTTPProtocol: null,
							clientDeviceType: null,
						},
					},
				],
			})
			assert.deepStrictEqual(sumRows[0]?.metric_attributes, {
				"http.request.method": "unknown",
				"network.protocol.version": "unknown",
				"cloudflare.device.type": "unknown",
			})
		}
	})
})

describe("mapWorkersGroups", () => {
	const input = {
		orgId: "org_test",
		accountId: "acct-1",
		groups: [
			{
				sum: { requests: 42, errors: 2, subrequests: 5 },
				quantiles: { cpuTimeP50: 1500, cpuTimeP99: 9000, durationP50: 0.002, durationP99: 0.05 },
				dimensions: { datetimeFiveMinutes: BUCKET, scriptName: "my-worker", status: "success" },
			},
		],
	}

	it("maps counters under cloudflare-worker/{script} with worker.status", () => {
		{
			const { sumRows } = mapWorkersGroups(input)
			const requests = Option.getOrThrow(
				Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.workerRequests),
			)
			assert.strictEqual(requests.value, 42)
			assert.strictEqual(requests.service_name, "cloudflare-worker/my-worker")
			assert.deepStrictEqual(requests.metric_attributes, { "worker.status": "success" })
			assert.strictEqual(requests.resource_attributes["cloudflare.account.id"], "acct-1")
			const errors = Option.getOrThrow(
				Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.workerErrors),
			)
			assert.strictEqual(errors.value, 2)
		}
		{
			// drops groups for scripts missing from the live-script set
			const stale = {
				sum: { requests: 7, errors: 0, subrequests: 0 },
				quantiles: null,
				dimensions: {
					datetimeFiveMinutes: BUCKET,
					scriptName: "maple-alerting-pr-42",
					status: "success",
				},
			}
			const { sumRows } = mapWorkersGroups({
				...input,
				groups: [...input.groups, stale],
				liveScripts: new Set(["my-worker"]),
			})
			assert.isTrue(sumRows.length > 0)
			assert.isTrue(Arr.every(sumRows, (row) => row.service_name === "cloudflare-worker/my-worker"))
		}
		{
			// emits everything when the live-script set is unavailable
			const { sumRows } = mapWorkersGroups({ ...input, liveScripts: null })
			assert.isTrue(Arr.some(sumRows, (row) => row.service_name === "cloudflare-worker/my-worker"))
		}
	})
})

describe("mapFirewallGroups", () => {
	it("emits ABR-scaled event counts with action/source/rule/host attributes", () => {
		const { sumRows, gaugeRows } = mapFirewallGroups({
			orgId: "org_test",
			zoneId: "zone-1",
			zoneName: "example.com",
			groups: [
				{
					count: 5,
					avg: { sampleInterval: 4 },
					dimensions: {
						datetimeFiveMinutes: BUCKET,
						action: "block",
						source: "waf",
						ruleId: "rule-1",
						clientRequestHTTPHost: "api.example.com",
					},
				},
			],
		})
		assert.strictEqual(gaugeRows.length, 0)
		assert.strictEqual(sumRows.length, 1)
		const row = nth(sumRows, 0)
		assert.strictEqual(row.metric_name, CF_METRIC.firewallEvents)
		assert.strictEqual(row.value, 20)
		assert.strictEqual(row.service_name, "cloudflare/example.com")
		assert.deepStrictEqual(row.metric_attributes, {
			"firewall.action": "block",
			"firewall.source": "waf",
			"firewall.rule_id": "rule-1",
			"server.address": "api.example.com",
		})
	})
})

describe("mapDnsGroups", () => {
	it('folds query names past the top N into "other" and keeps response codes', () => {
		const groups = Array.from({ length: MAX_DNS_QUERY_NAMES + 5 }, (_, i) => ({
			count: 100 - i,
			avg: { sampleInterval: 1 },
			dimensions: {
				datetimeFiveMinutes: BUCKET,
				queryName: `q${i}.example.com`,
				responseCode: "NOERROR",
			},
		}))
		const { sumRows } = mapDnsGroups({
			orgId: "org_test",
			zoneId: "zone-1",
			zoneName: "example.com",
			groups,
		})
		const names = new Set(Arr.map(sumRows, (row) => row.metric_attributes["dns.query_name"]))
		assert.strictEqual(names.size, MAX_DNS_QUERY_NAMES + 1)
		assert.isTrue(names.has("other"))
		assert.isTrue(Arr.every(sumRows, (row) => row.metric_name === CF_METRIC.dnsQueries))
		assert.isTrue(Arr.every(sumRows, (row) => row.metric_attributes["dns.response_code"] === "NOERROR"))
	})

	it("adds the names past the cap into one point per bucket", () => {
		const group = (queryName: string, count: number, datetimeFiveMinutes: string) => ({
			count,
			avg: { sampleInterval: 1 },
			dimensions: { datetimeFiveMinutes, queryName, responseCode: "NOERROR" },
		})
		const kept = Arr.makeBy(MAX_DNS_QUERY_NAMES, (i) => group(`kept${i}.example.com`, 100, BUCKET))
		const tail = Arr.flatMap([BUCKET, "2026-07-02T12:05:00Z"], (bucket) =>
			Arr.makeBy(5, (index) => group(`tail${index}.example.com`, 2, bucket)),
		)
		const { sumRows } = mapDnsGroups({
			orgId: "org_test",
			zoneId: "zone-1",
			zoneName: "example.com",
			groups: [...kept, ...tail],
		})
		const other = Arr.filter(sumRows, (row) => row.metric_attributes["dns.query_name"] === OTHER_BUCKET)
		assert.deepStrictEqual(
			Arr.map(other, (row) => [row.timestamp, row.value]),
			[
				[BUCKET_TS, 10],
				["2026-07-02 12:05:00.000", 10],
			],
		)
	})
})

it("queue + durable object mappers", () => {
	// maps backlog and concurrency to gauges under cloudflare-queue/{id}, keeping zeros
	const backlog = mapQueueBacklogGroups({
		orgId: "org_test",
		accountId: "acct-1",
		groups: [
			{
				avg: { messages: 0, bytes: 1024, sampleInterval: 1 },
				dimensions: { datetimeFiveMinutes: BUCKET, queueId: "queue-abc" },
			},
		],
	})
	assert.strictEqual(backlog.sumRows.length, 0)
	const messages = Option.getOrThrow(
		Arr.findFirst(backlog.gaugeRows, (row) => row.metric_name === CF_METRIC.queueBacklogMessages),
	)
	// A drained queue (backlog 0) is a meaningful reading — gauges must not skip zeros.
	assert.strictEqual(messages.value, 0)
	assert.strictEqual(messages.service_name, "cloudflare-queue/queue-abc")
	assert.strictEqual(messages.resource_attributes["cloudflare.queue.id"], "queue-abc")
	const bytes = Option.getOrThrow(
		Arr.findFirst(backlog.gaugeRows, (row) => row.metric_name === CF_METRIC.queueBacklogBytes),
	)
	assert.strictEqual(bytes.value, 1024)

	const consumers = mapQueueConsumersGroups({
		orgId: "org_test",
		accountId: "acct-1",
		groups: [
			{
				avg: { concurrency: 3, sampleInterval: 1 },
				dimensions: { datetimeFiveMinutes: BUCKET, queueId: "queue-abc" },
			},
		],
	})
	assert.strictEqual(nth(consumers.gaugeRows, 0).metric_name, CF_METRIC.queueConsumerConcurrency)
	assert.strictEqual(nth(consumers.gaugeRows, 0).value, 3)

	// maps durable objects onto the implementing worker's service and normalizes wallTime µs→ms
	const { sumRows, gaugeRows } = mapDurableObjectsGroups({
		orgId: "org_test",
		accountId: "acct-1",
		groups: [
			{
				sum: { requests: 10, errors: 1 },
				quantiles: { wallTimeP50: 2000, wallTimeP99: 50_000 },
				dimensions: { datetimeFiveMinutes: BUCKET, scriptName: "my-worker" },
			},
			{
				sum: { requests: 7, errors: 0 },
				quantiles: null,
				dimensions: { datetimeFiveMinutes: BUCKET, scriptName: "deleted-worker" },
			},
		],
		liveScripts: new Set(["my-worker"]),
	})
	assert.isTrue(Arr.every(sumRows, (row) => row.service_name === "cloudflare-worker/my-worker"))
	assert.strictEqual(
		Option.getOrThrow(
			Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.durableObjectRequests),
		).value,
		10,
	)
	assert.strictEqual(
		Option.getOrThrow(Arr.findFirst(sumRows, (row) => row.metric_name === CF_METRIC.durableObjectErrors))
			.value,
		1,
	)
	const wallTimes = Arr.filter(gaugeRows, (row) => row.metric_name === CF_METRIC.durableObjectWallTime)
	assert.deepStrictEqual(
		Arr.map(wallTimes, (row) => [row.metric_attributes.quantile, row.value]),
		[
			["0.5", 2],
			["0.99", 50],
		],
	)
})

describe("query documents", () => {
	it("top-traffic filter values never reach the document text", () => {
		const filter = { contains: '" } evil {', hosts: ["a'; --"] }
		const doc = topTrafficQuery({ dimension: "path", limit: 15, filter })
		assert.notInclude(doc, "evil")
		assert.notInclude(doc, "a'; --")
		// They travel as variables instead, with the wildcards we add.
		assert.deepStrictEqual(topTrafficFilterVariables(filter), {
			pathLike: '%" } evil {%',
			hosts: ["a'; --"],
		})
	})
})
