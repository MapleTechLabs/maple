import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { type Browser, type Page, chromium } from "playwright"

let browser: Browser
let html: string

const root = resolve(import.meta.dir, "..")
// Spawn Node directly so teardown also works when the PATH entry is a version manager.
const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim()
const cli = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(root, "scripts/effect-audit.ts")]
const cwd = mkdtempSync(join(root, ".effect-audit-"))

beforeAll(async () => {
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
	html = execFileSync(node, [...cli, "--html"], { cwd, encoding: "utf8" })
	browser = await chromium.launch()
}, 30_000)

afterAll(async () => {
	rmSync(cwd, { recursive: true, force: true })
	await browser?.close()
})

/** Picks an option by its value, as a pointer would. */
const pick = async (page: Page, label: string, value: string) => {
	const list = page.getByRole("combobox", { name: label, exact: true })
	await list.click()
	await list.locator(`option[value="${value}"]`).click()
}

test("draws its own dropdowns and works them from the keyboard", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	expect(await page.locator("select").count()).toBe(0)
	const grouping = page.getByRole("combobox", { name: "Group by" })
	await grouping.press("ArrowDown")
	await grouping.press("w")
	await grouping.press("Escape")
	expect(await grouping.getAttribute("aria-expanded")).toBe("false")
	expect(await page.getByRole("button", { name: "packages/core, 2 keys" }).count()).toBe(0)
	await grouping.press("Enter")
	await grouping.press("End")
	await grouping.press("Enter")
	expect(await page.getByRole("button", { name: "packages/core, 2 keys" }).count()).toBe(1)
	// Tab keeps the highlighted option and moves on.
	await grouping.press("Enter")
	await grouping.press("Home")
	await grouping.press("Tab")
	expect(await grouping.locator("#text").innerText()).toBe("Domain")
	expect(await grouping.evaluate((list) => document.activeElement === list)).toBe(false)
	await page.close()
})

test("changing map size preserves the filtered reads tab and page", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	await page.getByRole("button", { name: "Codebase" }).click()
	await page.locator("#scope-tabs").getByRole("button", { name: /Reads/ }).click()
	const filter = page.getByLabel("Filter results")
	await filter.fill("#Orders")
	await page.getByRole("button", { name: "Next results" }).click()
	const results = await page.locator("#breakdown").innerText()
	expect(await page.locator("#code-pages").innerText()).toContain("7–7 of 7")
	await pick(page, "Size by", "keys")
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

test("suggests services while typing and opens the picked one", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	expect(await page.locator("datalist").count()).toBe(0)
	await page.getByRole("button", { name: "Service graph" }).click()
	const find = page.getByRole("combobox", { name: "Find a service" })
	const services = page.getByRole("listbox", { name: "Services" })
	await find.fill("stor")
	expect(await services.getByRole("option").count()).toBe(1)
	await find.press("Escape")
	expect(await services.isVisible()).toBe(false)
	await find.press("ArrowDown")
	await find.press("ArrowDown")
	await find.press("Enter")
	expect(await page.locator("#focus").innerText()).toContain("Storage")
	await find.fill("ord")
	await services.getByRole("option", { name: /^Orders/ }).click()
	expect(await page.locator("#focus").innerText()).toContain("Orders")
	expect(await services.isVisible()).toBe(false)
	await page.close()
})

test("overview includes the full graph and preserves filters across drill-downs", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	expect(await page.locator("#rescan").isVisible()).toBe(false)
	expect(await page.locator("#wheel .tick").count()).toBe(2)
	expect(await page.locator("#wheel g:first-child > path").count()).toBe(1)
	await pick(page, "Group by", "workspace")
	await page.getByRole("button", { name: "packages/core, 2 keys" }).click()
	const area = page.getByRole("combobox", { name: "Filter by group" })
	expect(await area.locator("#text").innerText()).toBe("packages/core")
	await page.getByLabel("Search keys or paths").fill("Storage")
	expect(await page.locator("#index button").count()).toBe(1)
	await page.locator("#index button").click()
	expect(await page.locator("#focus").innerText()).toContain("Storage")
	await page.getByRole("button", { name: "Overview" }).click()
	expect(await page.getByLabel("Search keys or paths").inputValue()).toBe("Storage")
	await page.getByRole("button", { name: /Clear filters/ }).click()
	expect(await page.locator("#index button").count()).toBe(2)
	await page.close()
})

test("loopback dashboard rescans on request and keeps the last successful scan", async () => {
	const server = spawn(node, [...cli, "--serve", "--port", "0", "--tree", "Orders"], { cwd })
	let page: Page | undefined
	try {
		page = await browser.newPage()
		let url = ""
		for await (const line of createInterface({ input: server.stdout })) {
			const address = line.match(/http:\/\/127\.0\.0\.1:\d+/)
			if (address) {
				url = address[0]
				break
			}
		}
		expect(url).not.toBe("")
		await page.goto(url)
		expect(await page.locator("#count").innerText()).toBe("2")
		expect((await page.request.get(url + "/tsconfig.effect-audit.json")).status()).toBe(404)
		expect((await page.request.post(url + "/rescan")).status()).toBe(403)
		writeFileSync(
			join(cwd, "packages/core/src/addition.ts"),
			'import { Context } from "effect"\nexport const Added = Context.Service<{}>("added")',
		)
		await page.getByRole("button", { name: "Rescan" }).click()
		await page.locator("#index").getByText("Added").waitFor({ state: "attached" })
		expect(await page.locator("#count").innerText()).toBe("3")
		rmSync(join(cwd, "packages/core/src/orders.ts"))
		const client = page.request
		const rescan = () => client.post(url + "/rescan", { headers: { Origin: url } })
		const responses = await Promise.all([rescan(), rescan()])
		expect(responses.map((response) => response.status())).toEqual([204, 204])
		await page.reload()
		expect(await page.locator("#count").innerText()).toBe("1")
		expect(await page.locator("#overview").isVisible()).toBe(true)
		rmSync(join(cwd, "packages"), { recursive: true })
		await page.getByRole("button", { name: "Rescan" }).click()
		await page.locator("#scan-error").waitFor()
		await page.reload()
		expect(await page.locator("#count").innerText()).toBe("1")
	} finally {
		server.kill()
		await page?.close()
	}
}, 30_000)

test("node review retains dependencies below the thresholds and follows the direction of a read", async () => {
	const page = await browser.newPage({ offline: true })
	await page.setContent(html)
	await page.locator("#expand").click()
	await page.locator("#show-nodes").press("Enter")
	expect(await page.locator("body").evaluate((body) => getComputedStyle(body).overflow)).not.toBe("hidden")
	await pick(page, "Review mode", "split")
	expect(await page.locator("#node-empty").innerText()).toContain("No matches")
	await page.getByLabel("Minimum dependencies").fill("1")
	expect(await page.locator("#review-title").innerText()).toContain("Split review · 1")
	expect(await page.locator("#connections circle").count()).toBe(2)
	expect(await page.locator("#connections path[marker-end]").count()).toBe(1)
	const orders = page.locator("#connections").getByRole("button", { name: /Orders in/ })
	await orders.press("Enter")
	expect(await orders.evaluate((node) => document.activeElement === node)).toBe(true)
	expect(await page.locator("#review-body").innerText()).toContain("Depends on · 1")
	expect(await page.locator("#review-body").innerText()).toContain("yield* · packages/core/src/orders.ts:5")
	await page
		.locator("#review-body")
		.getByRole("button", { name: /Storage/ })
		.click()
	expect(await page.locator("#review-body").innerText()).toContain("Used by · 1")
	await page.keyboard.press("Escape")
	expect(await page.getByLabel("Minimum dependencies").inputValue()).toBe("1")
	await pick(page, "Review mode", "issues")
	expect(await page.locator("#node-empty").innerText()).toContain("No audit findings")
	await page.close()
})

test("cross-domain view filters directed pairs and keeps qualified service identities", async () => {
	const page = await browser.newPage({ offline: true })
	// Keep the read in the caller's file and give both keys the same short name.
	const storage = "packages/db/src/store.ts"
	const moved = html
		.replaceAll("packages/core/src/orders.ts#Storage", storage + "#Orders")
		.replace('"file":"packages/core/src/orders.ts","line":2', '"file":"' + storage + '","line":2')
		.replace('"name":"Storage"', '"name":"Orders"')
	await page.setContent(moved)
	await page.getByRole("button", { name: "Node graph" }).click()
	await pick(page, "Review mode", "cross")
	await pick(page, "Caller domain", "packages/core")
	await pick(page, "Dependency domain", "packages/db")
	expect(await page.locator("#connections circle").count()).toBe(2)
	expect(await page.locator("#connections path[marker-end='url(#arrow-cross)']").count()).toBe(1)
	await pick(page, "Dependency domain", "packages/core")
	expect(await page.locator("#connections circle").count()).toBe(0)
	await page.close()
})

test("node graph surfaces shared table writes, raw SQL/helper attribution, and dashed layer-provision edges", async () => {
	const dir = mkdtempSync(join(root, ".effect-audit-"))
	try {
		copyFileSync(join(root, "tsconfig.effect-audit.json"), join(dir, "tsconfig.effect-audit.json"))
		mkdirSync(join(dir, "packages/db/src/tables"), { recursive: true })
		mkdirSync(join(dir, "packages/backend/src/services/integrations"), { recursive: true })
		writeFileSync(
			join(dir, "packages/db/src/tables/scrape.ts"),
			`import * as PG from "@maple-dev/effect-orm/postgres"
export const ScrapeTargets = PG.table("scrape_targets", {})`,
		)
		writeFileSync(
			join(dir, "packages/backend/src/services/integrations/scrape.ts"),
			`import { Context, Effect, Layer } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as Orm from "@maple-dev/effect-orm/database"
import { ScrapeTargets } from "../../../../db/src/tables/scrape"

export class AuthDep extends Context.Service<AuthDep>()("auth-dep", {
	make: Effect.succeed({ ok: true }),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

const readAuth = Effect.gen(function* () {
	return yield* AuthDep
})

const writeViaHelper = () => PG.insertInto(ScrapeTargets)

export class ScrapeTargetsService extends Context.Service<ScrapeTargetsService>()("scrape-targets", {
	make: Effect.gen(function* () {
		writeViaHelper()
		return {}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

export class ScrapeTargetRuntimeService extends Context.Service<ScrapeTargetRuntimeService>()("scrape-runtime", {
	make: Effect.gen(function* () {
		yield* readAuth
		writeViaHelper()
		Orm.sql\`UPDATE scrape_targets AS t SET updated_at = now()\`
		return {}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AuthDep.layer))
}
`,
		)
		const richHtml = execFileSync(node, [...cli, "--html"], { cwd: dir, encoding: "utf8" })
		const page = await browser.newPage({ offline: true })
		await page.setContent(richHtml)
		const embedded = JSON.parse(await page.locator("#report").innerText())
		expect(embedded).not.toHaveProperty("sharedTables")
		expect(embedded).not.toHaveProperty("provisions")
		// The same insert helper has two owners. The update is the only other site.
		expect(
			await page
				.locator("#totals")
				.getByText("Write sites")
				.locator("..")
				.locator("strong")
				.innerText(),
		).toBe("2")
		expect(await page.locator("#tables code").innerText()).toBe("2")
		await page.locator("#tables button").click()
		expect(await page.locator("#breakdown .row").count()).toBe(2)
		const helperRow = page.locator("#breakdown .row").filter({ hasText: "via writeViaHelper" })
		expect(await helperRow.getByRole("button").count()).toBe(2)
		await helperRow.getByRole("button", { name: /ScrapeTargetRuntimeService/ }).click()
		expect(await page.locator('#rows [aria-current="true"]').innerText()).toContain("via writeViaHelper")
		await page.getByRole("button", { name: "Node graph" }).click()

		// Shared table writes mode shows multi-writer review evidence without a Repository/Store.
		await pick(page, "Review mode", "writes")
		expect(await page.locator("#review-title").innerText()).toContain("Shared table writes · 1")
		expect(await page.locator('#connections path[data-kind="write"]').count()).toBe(2)
		expect(await page.locator("#write-legend").isVisible()).toBe(true)
		await page.getByRole("button", { name: "ScrapeTargets table, 2 writers" }).click()
		expect(await page.locator("#review-title").innerText()).toBe("ScrapeTargets")
		expect(await page.locator("#connections circle").count()).toBe(2)
		const listText = await page.locator("#review-body").innerText()
		expect(listText).toContain("ScrapeTargets")
		expect(listText).toContain("2 writers · 2 sites")
		expect(listText).toContain("Same-domain review")
		expect(listText).toContain("raw SQL update")
		expect(listText).toContain("via writeViaHelper")

		// Selecting ScrapeTargetRuntimeService shows dashed layer-provision edge + shared tables + raw SQL.
		await page
			.locator("#review-body")
			.getByRole("button", { name: /ScrapeTargetRuntimeService/ })
			.click()
		expect(
			await page.locator('#connections path[data-kind="layer-provision"][stroke-dasharray]').count(),
		).toBe(1)
		const detailText = await page.locator("#review-body").innerText()
		expect(await page.locator("#write-legend").isVisible()).toBe(false)
		expect(detailText).toContain("Depends on · 0")
		expect(detailText).toContain("Layer-provisioned · 1")
		expect(detailText).toContain("Layer.provide")
		expect(detailText).toContain("Shared tables · 1")
		expect(detailText).toContain("raw SQL update · ScrapeTargets")

		// Split review must not inflate direct dependency counts with layer-provision-only links.
		await page.keyboard.press("Escape")
		await pick(page, "Review mode", "split")
		await page.getByLabel("Minimum dependencies").fill("1")
		expect(await page.locator("#node-empty").innerText()).toContain("No matches")

		await page.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}, 30_000)
