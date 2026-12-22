// Run with Node 24 after building the app and demo. Exercise the exact embedded
// resource in an opaque sandbox, with a stub MCP Apps host and no live tenant.
import { strict as assert } from "node:assert"
import { test } from "node:test"
import { chromium } from "playwright"
import { appHtml } from "../src/mcp/resources/maple-app.generated.ts"

await test("Maple MCP App", async (t) => {
	const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
	t.after(() => browser.close())
	const page = await browser.newPage({ viewport: { width: 720, height: 900 } })
	page.setDefaultTimeout(4000)
	const errors = []
	page.on("pageerror", (err) => errors.push(String(err)))
	const requests = []
	page.on("request", (r) => {
		if (/^https?:/.test(r.url())) requests.push(r.url())
	})
	await page.setContent('<iframe sandbox="allow-scripts" style="width:690px;height:850px"></iframe>')
	await page.evaluate((html) => {
		const frame = document.querySelector("iframe")
		window.sent = []
		window.tell = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*")
		window.addEventListener("message", (e) => {
			const { method, id } = e.data
			window.sent.push(e.data)
			if (method === "ui/initialize")
				window.tell({
					id,
					result: {
						protocolVersion: "2026-01-26",
						hostContext: { theme: "dark" },
						hostCapabilities: window.displayOnly
							? {}
							: { serverTools: {}, updateModelContext: { text: {} } },
					},
				})
			if (method === "tools/call" && window.deferRead) {
				window.deferredId = id
				return
			}
			if (method === "tools/call") {
				const structuredContent = window.nextResult ?? { found: true, spanName: "Full span details" }
				window.nextResult = undefined
				window.tell({ id, result: { structuredContent } })
			}
			if (method === "ui/update-model-context") {
				if (window.rejectSelection)
					window.tell({ id, error: { code: -32000, message: "Selection denied" } })
				else window.tell({ id, result: {} })
			}
		})
		frame.srcdoc = html
	}, appHtml)
	await page.waitForFunction(() => window.sent.some((m) => m.method === "ui/notifications/initialized"))
	for (const id of [0, "health-check"]) {
		await page.evaluate((id) => window.tell({ id, method: "ping" }), id)
		await page.waitForFunction((id) => window.sent.some((m) => m.id === id), id)
		assert.deepEqual(await page.evaluate((id) => window.sent.find((m) => m.id === id), id), {
			jsonrpc: "2.0",
			id,
			result: {},
		})
	}
	const frame = page.frameLocator("iframe")
	const traceId = "a".repeat(32),
		spanId = "b".repeat(16)
	const span = {
		spanId,
		spanName: "<img src=x onerror=alert(1)>",
		startTime: "2026-12-17 10:42:00.000000000",
		depth: 0,
		serviceName: "checkout",
		durationMs: 12,
		statusCode: "Ok",
		attributes: {},
	}
	await page.evaluate(
		(trace) =>
			window.tell({ method: "ui/notifications/tool-result", params: { structuredContent: trace } }),
		{ traceId, rootDurationMs: 12, spans: [span], logs: [] },
	)
	await page.evaluate(() => {
		window.rejectSelection = true
	})
	await frame.getByText("Use in chat").click()
	await frame.getByText("Error: Selection denied").waitFor()
	await page.evaluate(() => {
		window.rejectSelection = false
	})
	await frame.getByText("Use in chat").click()
	await frame.getByText("Added to context").waitFor()
	assert.equal(await frame.getByText("Error: Selection denied").count(), 0)
	assert.deepEqual(
		await page.evaluate(() => window.sent.findLast((m) => m.method === "ui/update-model-context").params),
		{
			content: [{ type: "text", text: `Selected Maple trace ${traceId}, span ${spanId}.` }],
		},
	)
	assert.equal(await frame.locator("img").count(), 0)
	assert.equal(await frame.locator(".bar").evaluate((b) => b.style.width), "100%")
	await frame.getByText("Full span →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await page.evaluate(() => window.sent.find((m) => m.method === "tools/call").params), {
		name: "inspect_span",
		arguments: { trace_id: traceId, span_id: spanId, timestamp: "2026-12-17 10:42:00" },
	})
	assert.equal(await frame.getByText("← Back").evaluate((b) => document.activeElement === b), true)
	await frame.getByText("← Back").click()
	await frame.getByText("Full span →").waitFor()
	await page.evaluate(() =>
		window.tell({
			method: "ui/notifications/tool-result",
			params: { isError: true, content: [{ type: "text", text: "Denied" }] },
		}),
	)
	await frame.getByText("Error: Denied").waitFor()
	const show = (structuredContent) =>
		page.evaluate(
			(result) =>
				window.tell({
					method: "ui/notifications/tool-result",
					params: { structuredContent: result },
				}),
			structuredContent,
		)
	const lastCall = () => page.evaluate(() => window.sent.findLast((m) => m.method === "tools/call").params)
	const start = "2026-12-17 10:42:00"
	const end = "2026-12-17 10:43:00"
	const row = { traceId, rootSpanName: "GET /cart", durationMs: 12, hasError: false, services: ["api"] }
	const earlier = "2026-12-17 06:00:00"
	const attributes = [{ key: "region", value: "eu", mode: "equals", scope: "resource" }]
	const search = {
		timeRange: { start: earlier, end },
		spanLevel: true,
		filters: {
			service: "api",
			rootOnly: false,
			hasError: false,
			spanKind: "Client",
			attributeFilters: attributes,
		},
		pagination: { offset: 20, limit: 20, hasMore: true, nextOffset: 47 },
		traces: [row],
	}
	const searchArgs = {
		start_time: earlier,
		end_time: end,
		span_level: true,
		service: "api",
		has_error: false,
		span_kind: "client",
		attribute_filters: JSON.stringify(attributes),
		limit: 20,
	}
	const lastSearch = async () => {
		const call = await lastCall()
		assert.equal(call.name, "search_traces")
		return JSON.parse(JSON.stringify(call.arguments))
	}
	await show({
		...search,
		coveredFrom: start,
		pagination: { offset: 0, limit: 20, hasMore: false },
		traces: [],
	})
	await frame.getByText("No matches in the searched interval.").waitFor()
	await frame
		.getByText(`Partial results. The search did not finish from ${earlier} to ${start} UTC.`)
		.waitFor()
	await frame.getByText("Search earlier interval →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastSearch(), { ...searchArgs, end_time: start, offset: 0 })

	await show({ ...search, coveredFrom: start })
	await frame.getByText("Next page →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastSearch(), { ...searchArgs, offset: 47 })
	await frame.getByText("← Back").click()
	await frame.getByText("Search earlier interval →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastSearch(), { ...searchArgs, offset: 0, end_time: start })

	await show({ ...search, pagination: { offset: 9980, limit: 20, hasMore: true, nextOffset: 10000 } })
	await frame.getByText("Next page →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastSearch(), { ...searchArgs, offset: 10000 })

	const finalPage = { offset: 10000, limit: 20, hasMore: true }
	const checkPageLimit = async (pagination) => {
		await show({ ...search, pagination })
		await frame.getByText(/Narrow the time range/).waitFor()
		assert.equal(await frame.getByText("Next page →").count(), 0)
		assert.equal(await frame.getByText(/Ask for the next page/).count(), 0)
	}
	await checkPageLimit(finalPage)

	await show({
		...search,
		spanLevel: false,
		traces: [],
		filters: { rootOnly: true, spanName: "cart", spanNameMatch: "contains", anySpanFilters: attributes },
	})
	await frame.getByText("No matches on this page.").waitFor()
	await frame.getByText("Next page →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastSearch(), {
		start_time: earlier,
		end_time: end,
		root_only: true,
		span_name: "cart",
		span_name_match: "contains",
		any_span_filters: JSON.stringify(attributes),
		limit: 20,
		offset: 47,
	})
	const log = {
		traceId,
		timestamp: "2026-12-17T10:42:00.123Z",
		severityText: "Info",
		serviceName: "api",
		body: "Cart loaded",
	}
	for (const [result, args] of [
		[{ traces: [{ ...row, startTime: start + ".123456789" }] }, { trace_id: traceId, timestamp: start }],
		[{ traces: [row] }, { trace_id: traceId }],
		[
			{ logs: [log], totalCount: 1 },
			{ trace_id: traceId, timestamp: start },
		],
	]) {
		await show({ timeRange: { start, end }, ...result })
		await frame.locator(".entry summary").click()
		await frame.getByText("View trace →").click()
		await frame.getByText("Full span details").waitFor()
		assert.deepEqual(await lastCall(), { name: "inspect_trace", arguments: args })
	}
	await show({ traceId, timestamp: start, rootDurationMs: 12, spans: [span], logs: [] })
	await frame.getByText(/Time-limited trace/).waitFor()
	await frame.getByText("Search full retention").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastCall(), { name: "inspect_trace", arguments: { trace_id: traceId } })

	await show({ timeRange: { start, end }, spanLevel: true, traces: [{ ...row, spanId, startTime: start }] })
	await frame.locator(".entry summary").click()
	await frame.getByText(spanId, { exact: true }).waitFor()
	await frame.getByText("Full span →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastCall(), {
		name: "inspect_span",
		arguments: { trace_id: traceId, span_id: spanId, timestamp: start },
	})

	// A terminal host notification must win even if an earlier read succeeds later.
	for (const { notification, expected, theme } of [
		{
			notification: { method: "ui/notifications/tool-cancelled" },
			expected: "Request cancelled.",
			theme: "light",
		},
		{
			notification: {
				method: "ui/notifications/tool-result",
				params: { isError: true, content: [{ type: "text", text: "Rejected" }] },
			},
			expected: "Error: Rejected",
			theme: "dark",
		},
	]) {
		await page.evaluate(() => {
			window.deferRead = true
		})
		await show({ timeRange: { start, end }, traces: [row] })
		await frame.locator(".entry summary").click()
		await frame.getByText("View trace →").click()
		await page.waitForFunction(() => window.deferredId !== undefined)
		await page.evaluate(
			({ notification, theme }) => {
				window.tell(notification)
				window.tell({
					id: window.deferredId,
					result: { structuredContent: { found: true, spanName: "Stale" } },
				})
				// Messages from this frame are ordered. Wait for the theme change to confirm delivery.
				window.tell({ method: "ui/notifications/host-context-changed", params: { theme } })
				window.deferredId = undefined
				window.deferRead = false
			},
			{ notification, theme },
		)
		await frame.locator(`html[style*="${theme}"]`).waitFor()
		assert.equal(await frame.locator("main").innerText(), expected)
		assert.equal(await frame.locator("main").evaluate((m) => m.inert), false)
		assert.equal(await frame.locator("#status").textContent(), "")
	}

	const query = {
		timeRange: { start, end },
		metric: "p95_duration",
		unit: "duration_ms",
		queryContext: {
			source: "traces",
			bucketSeconds: 60,
			serviceName: "checkout",
			environments: ["prod"],
		},
		result: {
			kind: "timeseries",
			data: [
				{ bucket: start, series: { value: 87 } },
				{ bucket: end, series: { value: 0 } },
			],
		},
	}
	const drill = frame.getByText("Traces in bucket →")
	const slider = frame.getByLabel("Inspect time bucket")
	await show(query)
	await drill.waitFor()
	assert.equal(await slider.inputValue(), "0")
	await slider.press("End")
	assert.equal(await drill.isDisabled(), true)
	await slider.press("Home")
	await drill.click()
	await frame.getByText("Full span details").waitFor()
	const scope = { service: "checkout", environment: "prod", start_time: start, end_time: end }
	assert.deepEqual(await lastCall(), {
		name: "search_traces",
		arguments: { ...scope, span_level: true, span_name: undefined },
	})
	const environments = ["prod", "staging"]
	await show({ ...query, queryContext: { ...query.queryContext, environments } })
	await page.evaluate(
		(result) => {
			window.nextResult = result
		},
		{
			...search,
			timeRange: { start, end },
			filters: { service: "checkout", environments, rootOnly: false },
		},
	)
	await drill.click()
	await frame.getByText("Environment · prod, staging").waitFor()
	const multiScope = {
		service: "checkout",
		environments,
		start_time: start,
		end_time: end,
		span_level: true,
	}
	assert.deepEqual(await lastSearch(), multiScope)
	await frame.getByText("Next page →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastSearch(), { ...multiScope, limit: 20, offset: 47 })

	await show({
		...query,
		queryContext: { ...query.queryContext, rootSpansOnly: true, spanName: "GET /cart" },
	})
	await drill.click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastCall(), {
		name: "search_traces",
		arguments: { ...scope, root_only: true, span_name: "GET /cart" },
	})
	await show({ ...query, queryContext: { ...query.queryContext, rootSpansOnly: true } })
	await drill.click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await lastCall(), {
		name: "search_traces",
		arguments: { ...scope, root_only: true, span_name: undefined },
	})

	await show({
		...query,
		result: {
			kind: "timeseries",
			data: [
				{ bucket: start, series: { value: 42 } },
				{ bucket: "2026-12-17 10:42:15", series: {} },
				{ bucket: "2026-12-17 10:42:30", series: {} },
				{ bucket: "2026-12-17 10:42:45", series: { value: 63 } },
			],
		},
	})
	const grouped = await frame.locator(".plot").boundingBox()
	await page.mouse.move(grouped.x + grouped.width / 3, grouped.y + 40)
	await page.mouse.down()
	await page.mouse.move(grouped.x + (grouped.width * 2) / 3, grouped.y + 40)
	await page.mouse.up()
	await frame.getByText("No values for these series.").waitFor()
	await frame.getByText("Reset zoom").click()
	await frame.locator(".plot").waitFor()
	await show({ ...query, queryContext: { source: "metrics" }, metric: "rate", unit: "bytes" })
	await frame.locator(".readout").filter({ hasText: " B/s" }).waitFor()
	assert.match(await frame.locator(".readout").innerText(), / B\/s/)
	assert.match(await frame.locator(".tick").first().innerText(), / B\/s/)
	const board = {
		id: "board",
		name: "Services",
		sections: [
			{
				id: "s",
				title: "Checkout",
				tabs: [
					{ id: "a", title: "API" },
					{ id: "b", title: "DB" },
				],
			},
		],
		widgets: ["b", "a", undefined].map((tabId) => ({
			id: tabId ?? "overview",
			sectionId: tabId && "s",
			tabId,
			display: { title: tabId ?? "overview" },
			layout: { x: 0, y: 0, w: 12, h: 5 },
			visualization: "stat",
			dataSource: {},
		})),
	}
	board.widgets.push({ ...board.widgets[1], id: "overlap", display: { title: "overlap" } })
	for (const result of [{ draft: board, warnings: [] }, { dashboard: board }]) {
		await show(result)
		await frame.getByText("draft" in result ? /Unsaved layout/ : /Saved dashboard/).waitFor()
		assert.deepEqual(await frame.locator(".board strong").allTextContents(), [
			"overview",
			"a",
			"overlap",
			"b",
		])
		assert.equal(await frame.locator(".board").count(), 3)
		await frame.getByText("Checkout · API").waitFor()
		for (const tile of await frame.locator(".tile summary").all()) await tile.click()
		assert.equal(await frame.locator(".tile[open]").count(), 4)
		const positions = await frame
			.locator(".board")
			.nth(1)
			.locator(".tile")
			.evaluateAll((tiles) => tiles.map((tile) => tile.getBoundingClientRect().toJSON()))
		assert.ok(positions[0].bottom <= positions[1].top)
	}
	await page.evaluate(() => window.tell({ id: 42, method: "ui/resource-teardown", params: {} }))
	await page.waitForFunction(() => window.sent.some((m) => m.id === 42 && m.result))
	await page.evaluate((html) => {
		window.displayOnly = true
		window.sent = []
		document.querySelector("iframe").srcdoc = html
	}, appHtml)
	await page.waitForFunction(() => window.sent.some((m) => m.method === "ui/notifications/initialized"))
	await page.evaluate(
		(trace) =>
			window.tell({ method: "ui/notifications/tool-result", params: { structuredContent: trace } }),
		{ traceId, rootDurationMs: 12, spans: [span], logs: [] },
	)
	await frame.locator(".bar").waitFor()
	assert.equal(await frame.getByText("Full span →").count(), 0)
	assert.equal(await frame.getByText("Use in chat").count(), 0)
	await show({ ...search, coveredFrom: start })
	await frame.getByText(/More results available.*offset 47/).waitFor()
	await frame.getByText(/Partial results/).waitFor()
	assert.equal(await frame.getByText("Search earlier interval →").count(), 0)
	assert.equal(await frame.getByText("Next page →").count(), 0)
	// Older tool results can still supply an offset beyond the input cap.
	await checkPageLimit({ ...finalPage, nextOffset: 10020 })
	await page.goto(new URL("../dist/maple-demo.html", import.meta.url).href)
	await page.getByLabel("Toggle children of Create order").click()
	assert.equal(await page.locator(".spanRow:visible").count(), 4)
	await page.getByText("Latency").click()
	const plot = await page.locator(".plot").boundingBox()
	await page.mouse.move(plot.x + plot.width * 0.55, plot.y + 40)
	await page.mouse.down()
	await page.mouse.move(plot.x + plot.width * 0.85, plot.y + 40)
	await page.mouse.up()
	await page.getByText("Reset zoom").click()
	await page.mouse.click(plot.x + (plot.width * 42) / 59, plot.y + 40)
	await page.getByText("Traces in bucket →").click()
	await page.getByText("POST /checkout").click()
	await page.getByText("View trace →").click()
	await page.locator(".bar").first().waitFor()
	await page.getByRole("button", { name: "Logs", exact: true }).click()
	await page.getByRole("searchbox").fill("timed out")
	assert.equal(await page.locator(".entry").count(), 1)
	await page.getByRole("searchbox").fill("")
	await page.getByRole("combobox", { name: "Severity" }).click()
	await page.getByRole("option", { name: "WARN" }).click()
	assert.equal(await page.locator(".entry").count(), 1)
	await page.getByText("Services", { exact: true }).click()
	await page.locator(".node").filter({ hasText: "payments" }).click()
	assert.match(await page.locator(".focus").innerText(), /payments/)
	const service = page.getByRole("combobox", { name: "Focus service" })
	assert.match(await service.innerText(), /payments/)
	await service.click()
	await page.getByRole("option", { name: "gateway" }).click()
	assert.match(await page.locator(".focus").innerText(), /gateway/)
	assert.equal(await page.getByRole("listbox").count(), 0)
	await service.press("ArrowDown")
	await service.press("p")
	await service.press("Enter")
	assert.match(await page.locator(".focus").innerText(), /payments/)
	await service.press("ArrowDown")
	await service.press("Home")
	await service.press("Tab")
	assert.match(await page.locator(".focus").innerText(), /checkout/)
	assert.equal(await service.evaluate((b) => document.activeElement === b), false)
	await service.press("ArrowDown")
	await service.press("p")
	await service.press("Enter")
	await service.press("ArrowDown")
	await service.press("Home")
	await service.press("Escape")
	assert.match(await page.locator(".focus").innerText(), /payments/)
	assert.equal(await page.locator("select").count(), 0)
	await page.getByText("Dashboard", { exact: true }).click()
	await page.getByText("Checkout latency").click()
	await page.getByText("Load data →").first().click()
	await page.locator(".plot path").waitFor()
	await page.setViewportSize({ width: 360, height: 800 })
	for (const tab of ["Trace", "Latency", "Logs", "Services", "Dashboard"]) {
		await page.locator("nav").getByText(tab).click()
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, tab)
	}
	assert.deepEqual(requests, [])
	assert.deepEqual(errors, [])
})
