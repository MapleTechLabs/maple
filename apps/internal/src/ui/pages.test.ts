import { Array as Arr, Effect, Option, Order, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	backfillingInventory,
	featureEmpty,
	featureWithOrgs,
	lastRunErrorInventory,
	MALICIOUS_ERROR,
	MALICIOUS_ORG_ID,
	neverCollectedInventory,
	populatedInventory,
} from "./fixtures"
import { groupByTier } from "./inventory"
import { renderErrorPage, renderFeaturePage, renderInventoryPage, renderNotFoundPage } from "./index"

const render = (page: Effect.Effect<string>) => Effect.runPromise(page)

const indexOf = (html: string, text: string): number => Option.getOrElse(Str.indexOf(text)(html), () => -1)

describe("inventory page", () => {
	it("renders a full document with the inlined CSS and no scripts", async () => {
		const html = await render(renderInventoryPage(populatedInventory, { window: 30 }))
		expect(Str.startsWith("<!DOCTYPE html>")(html)).toBe(true)
		expect(html).toContain("<style>")
		expect(html).toContain(">Feature usage</title>")
		expect(html).not.toContain("<script")
		expect(html).toContain("Updated 2 hours ago")
		expect(html).toContain('href="/feature/traces?window=30"')
		expect(html).toContain("own org is excluded")
	})

	it("orders the tier label rows Core, Build out, Watch, Cut candidates", async () => {
		const html = await render(renderInventoryPage(populatedInventory, { window: 30 }))
		const positions = Arr.map(["core", "build", "watch", "cut"], (tier) =>
			indexOf(html, `data-tier="${tier}"`),
		)
		expect(Arr.every(positions, (position) => position > 0)).toBe(true)
		expect(positions).toEqual(Arr.sort(positions, Order.Number))
	})

	it("sorts each tier by orgs in the window, most first", () => {
		const groups = groupByTier(populatedInventory.features, 7)
		Arr.forEach(groups, (group) => {
			const orgs = Arr.map(group.features, (feature) => feature.windows[7].orgs)
			expect(orgs).toEqual(Arr.reverse(Arr.sort(orgs, Order.Number)))
		})
		expect(Arr.map(groups, (group) => group.meta.tier)).toEqual(["core", "build", "watch", "cut"])
	})

	it("marks the current window and links the others", async () => {
		const html = await render(renderInventoryPage(populatedInventory, { window: 7 }))
		expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>7d<\/a>/)
		expect(html).toContain('href="/?window=90"')
		expect(html).toContain('href="/feature/traces?window=7"')
	})

	it("explains the first collect when nothing was collected", async () => {
		const html = await render(renderInventoryPage(neverCollectedInventory, { window: 30 }))
		expect(html).toContain("No usage collected yet")
		expect(html).toContain("Collecting now")
		expect(html).not.toContain("<table")
	})

	it("shows the last run error as escaped text", async () => {
		const html = await render(renderInventoryPage(lastRunErrorInventory, { window: 30 }))
		expect(html).toContain("Last collect failed.")
		expect(html).not.toContain(MALICIOUS_ERROR)
		expect(html).not.toContain("<script>")
		expect(html).toContain("&lt;script&gt;")
	})

	it("shows a stale banner when the newest data is hours old, and none when current", async () => {
		const stale = await render(renderInventoryPage(lastRunErrorInventory, { window: 30 }))
		expect(stale).toContain("Data is stale.")
		expect(stale).toContain("from 1 day ago")
		const current = await render(renderInventoryPage(populatedInventory, { window: 30 }))
		expect(current).not.toContain("Data is stale.")
	})

	it("marks only the backfilling feature's row with its data-through day", async () => {
		const html = await render(renderInventoryPage(backfillingInventory, { window: 30 }))
		expect(html).toContain("Backfilling, data through Oct 2")
		expect(Str.split('data-backfilling="true"')(html)).toHaveLength(2)
		const current = await render(renderInventoryPage(populatedInventory, { window: 30 }))
		expect(current).not.toContain("Backfilling")
	})
})

describe("feature page", () => {
	it("lists the orgs and escapes their ids", async () => {
		const html = await render(renderFeaturePage(featureWithOrgs))
		expect(html).toContain("Session replay")
		expect(html).toContain("Counts orgs that recorded a replay.")
		expect(html).toContain('href="/?window=30"')
		expect(html).toContain("org_2pQx7Lw0ZkAqv9JcE1bN4tRmY8s")
		expect(html).not.toContain(MALICIOUS_ORG_ID)
		expect(html).not.toContain("<img")
		expect(html).toContain("Paying")
	})

	it("shows an empty state without orgs", async () => {
		const html = await render(renderFeaturePage(featureEmpty))
		expect(html).toContain("No orgs used this")
		expect(html).not.toContain("<table")
	})
})

describe("not found and error pages", () => {
	it("render in the shell", async () => {
		expect(await render(renderNotFoundPage())).toContain("Not found")
		const html = await render(renderErrorPage(`<b onmouseover="x">boom</b>`))
		expect(html).toContain("Something went wrong")
		expect(html).not.toContain("<b onmouseover")
		expect(html).toContain("&lt;b onmouseover")
	})
})
