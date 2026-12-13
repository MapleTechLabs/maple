import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { type Browser, chromium } from "playwright"

let browser: Browser
let html: string

beforeAll(async () => {
	const root = resolve(import.meta.dir, "..")
	const cwd = mkdtempSync(join(root, ".effect-audit-"))
	try {
		const config = "tsconfig.effect-audit.json"
		copyFileSync(join(root, config), join(cwd, config))
		const src = join(cwd, "packages/core/src")
		mkdirSync(src, { recursive: true })
		writeFileSync(
			join(src, "orders.ts"),
			`import { Context, Effect } from "effect"
export class Storage extends Context.Service<Storage, {}>()("store") {}
export class Orders extends Context.Service<Orders>()("orders", {
	make: Effect.gen(function* () {
		yield* Storage
		return {}
	})
}) {}
${"Effect.service(Orders)\n".repeat(7)}`,
		)
		html = execFileSync(
			"node",
			[
				"--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
				join(root, "scripts/effect-audit.ts"),
				"--html",
			],
			{ cwd, encoding: "utf8" },
		)
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
	browser = await chromium.launch()
}, 30_000)

afterAll(async () => {
	await browser?.close()
})

test("changing map size preserves the filtered reads tab and page", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	await page.locator("#scope-tabs").getByRole("button", { name: /Reads/ }).click()
	const filter = page.getByLabel("Filter results")
	await filter.fill("#Orders")
	await page.getByRole("button", { name: "Next results" }).click()
	const results = await page.locator("#breakdown").innerText()
	expect(await page.locator("#code-pages").innerText()).toContain("7–7 of 7")
	await page.getByLabel("Size by").selectOption("keys")
	expect(await page.locator("#atlas").innerText()).toContain("2 keys")
	expect(await filter.inputValue()).toBe("#Orders")
	expect(await page.locator('#scope-tabs [aria-pressed="true"]').innerText()).toContain("Reads")
	expect(await page.locator("#breakdown").innerText()).toBe(results)
})

test("following a read in either direction keeps its access site in the graph", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	await page.getByRole("button", { name: "Service graph" }).click()
	await page.getByLabel("Find a service").fill("Orders")
	await page.getByRole("button", { name: "Go", exact: true }).click()
	await page.locator("#tabs").getByRole("button", { name: /Reads/ }).click()
	for (const destination of ["Storage", "Orders"]) {
		await page.locator("#rows").getByRole("button", { name: destination }).click()
		expect(await page.locator("#focus").innerText()).toContain(destination)
		expect(await page.locator("#source").innerText()).toBe("yield* · packages/core/src/orders.ts:5")
	}
})
