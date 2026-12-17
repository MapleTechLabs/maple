// Run with Node 24 after building the app and demo. Exercise the exact embedded
// resource in an opaque sandbox, with a stub MCP Apps host and no live tenant.
import { strict as assert } from "node:assert"
import { test } from "node:test"
import { chromium } from "playwright"
import { appHtml } from "../src/mcp/resources/maple-app.generated.ts"

test("Maple MCP App", async (t) => {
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
			if (method === "tools/call")
				window.tell({
					id,
					result: { structuredContent: { found: true, spanName: "Full span details" } },
				})
			if (method === "ui/update-model-context") window.tell({ id, result: {} })
		})
		frame.srcdoc = html
	}, appHtml)
	await page.waitForFunction(() => window.sent.some((m) => m.method === "ui/notifications/initialized"))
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
	await frame.getByText("Use in chat").click()
	await frame.getByText("Added to context").waitFor()
	assert.equal(await frame.locator("img").count(), 0)
	assert.equal(await frame.locator(".bar").evaluate((b) => b.style.width), "100%")
	await frame.getByText("Full span →").click()
	await frame.getByText("Full span details").waitFor()
	assert.deepEqual(await page.evaluate(() => window.sent.find((m) => m.method === "tools/call").params), {
		name: "inspect_span",
		arguments: { trace_id: traceId, span_id: spanId },
	})
	await frame.getByText("← Back").click()
	await frame.getByText("Full span →").waitFor()
	await page.evaluate(() =>
		window.tell({
			method: "ui/notifications/tool-result",
			params: { isError: true, content: [{ type: "text", text: "Denied" }] },
		}),
	)
	await frame.getByText("Error: Denied").waitFor()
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
	await page.getByText("Services", { exact: true }).click()
	await page.locator(".node").filter({ hasText: "payments" }).click()
	assert.match(await page.locator(".focus").innerText(), /payments/)
	await page.getByLabel("Focus service").selectOption("gateway")
	assert.match(await page.locator(".focus").innerText(), /gateway/)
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
