#!/usr/bin/env bun
/**
 * Opens each route on one build and prints the API calls it made, which ones the stub answered
 * 404, and the console errors. For writing fixtures and content selectors, not for timing.
 *
 *   bun scripts/bench/discover.ts --side before /services /logs ...
 */
import path from "node:path"
import { parseArgs } from "node:util"
import { launchBrowser, openPage } from "./lib/browser"
import { defaultWorkDir, sideDir } from "./lib/paths"
import { serveStatic } from "./lib/server"
import { defaultStub } from "./lib/stub"
import { boardDocument } from "./lib/boards"
import { dashboardDocuments } from "./lib/fixtures"

// `/dashboards/dash_bench20` and friends.
for (const tiles of [20, 50, 200])
	dashboardDocuments.set(
		`dash_bench${tiles}`,
		boardDocument({ id: `dash_bench${tiles}`, tiles, tableRows: 50 }),
	)

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		side: { type: "string", default: "after" },
		dir: { type: "string", default: defaultWorkDir },
		wait: { type: "string", default: "4000" },
		html: { type: "boolean", default: false },
		shot: { type: "string" },
	},
})

const server = serveStatic(path.join(sideDir(values.dir, values.side), "apps/web/dist"), { spa: true })
const browser = await launchBrowser()
for (const route of positionals) {
	const bench = await openPage(browser, { throttle: 1, stub: defaultStub() })
	const errors: Array<string> = []
	bench.page.on("console", (message) => {
		if (message.type() === "error" || message.type() === "warning")
			errors.push(`${message.type()}: ${message.text().slice(0, 300)}`)
	})
	bench.page.on("pageerror", (error) => errors.push(`pageerror: ${error.message.slice(0, 300)}`))
	await bench.page.goto(`${server.url}${route}`)
	await bench.page.waitForTimeout(Number(values.wait))
	console.log(`\n=== ${values.side} ${route} -> ${bench.page.url()}`)
	for (const entry of bench.log.entries)
		console.log(`  ${entry.status} ${entry.method} ${entry.path}${entry.body ? `  ${entry.body}` : ""}`)
	for (const error of errors.slice(0, 15)) console.log(`  ! ${error}`)
	if (values.html) {
		const html = await bench.page.evaluate(() => document.body.innerHTML)
		console.log(html.slice(0, 6000))
	}
	if (values.shot)
		await bench.page.screenshot({
			path: path.join(values.shot, `${values.side}${route.replaceAll("/", "_")}.png`),
		})
	await bench.close()
}
await browser.close()
server.stop()
