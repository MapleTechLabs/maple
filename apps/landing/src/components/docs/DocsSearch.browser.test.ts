import { afterEach, assert, describe, expect, it, vi } from "vitest"
import { hydrateIsland, serverRendered } from "../../effect-island/testing"
import type { SearchDoc, SearchIndexPayload } from "../../lib/docs-search"
import { MapleBrowser } from "@maple-dev/browser"
import { DocsSearch } from "./DocsSearch"
import { Array as Arr } from "effect"

const doc = (id: string, title: string, group: string, sections: SearchDoc["sections"] = []): SearchDoc => ({
	id,
	url: `/docs/${id}`,
	title,
	description: `${title} description`,
	group,
	intro: "",
	sections,
})

const index: SearchIndexPayload = {
	docs: [
		doc("explore/traces", "Traces", "Explore", [
			{ heading: "Filter traces", anchor: "filter", text: "Filter by service." },
		]),
		doc("getting-started/quickstart", "Quickstart", "Getting Started"),
		doc("explore/logs", "Logs", "Explore"),
	],
	icons: {},
}

const options = () =>
	Arr.map([...document.querySelectorAll('[role="option"]')], (option) => option.getAttribute("href"))
const press = (key: string, init: KeyboardEventInit = {}) =>
	document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }))

const mounted: Array<HTMLElement> = []

// Effect's fetch client reads `globalThis.fetch` once per process, so one stub serves every test.
const fetch = vi.fn(async () => Response.json(index))
vi.stubGlobal("fetch", fetch)

afterEach(() => {
	// Each island listens on the document until it unmounts.
	Arr.forEach(mounted.splice(0), (element) => element.dispatchEvent(new Event("astro:unmount")))
	fetch.mockReset()
	fetch.mockImplementation(async () => Response.json(index))
	vi.restoreAllMocks()
	document.body.innerHTML = ""
})

describe("DocsSearch island", () => {
	it("prefetches the index, opens on ⌘K, browses by group and ranks a query", async () => {
		const element = await serverRendered(DocsSearch, {})
		const trigger = element.querySelector("button")
		expect(trigger?.getAttribute("aria-label")).toBe("Search docs")

		await hydrateIsland(element, DocsSearch, {})
		// Hydrated in place: the server's button is the live one.
		expect(element.querySelector("button")).toBe(trigger)
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
		press("k", { metaKey: true })
		// Browse mode: groups in the sidebar's order, pages in index order.
		await vi.waitFor(() =>
			expect(options()).toEqual([
				"/docs/getting-started/quickstart",
				"/docs/explore/traces",
				"/docs/explore/logs",
			]),
		)
		expect(
			Arr.map(
				[...document.querySelectorAll('[data-slot="command-group-label"]')],
				(label) => label.textContent,
			),
		).toEqual(["Getting Started", "Explore"])

		const input = document.querySelector('[role="combobox"]')
		expect(input).toBeInstanceOf(HTMLInputElement)
		assert(input instanceof HTMLInputElement)
		input.value = "trace"
		input.dispatchEvent(new Event("input", { bubbles: true }))
		await vi.waitFor(() =>
			expect(options()).toEqual(["/docs/explore/traces", "/docs/explore/traces#filter"]),
		)
		expect(
			Arr.map([...document.querySelectorAll('[role="option"] mark')], (mark) => mark.textContent),
		).toContain("Trace")

		input.value = "zzqxvj"
		input.dispatchEvent(new Event("input", { bubbles: true }))
		await vi.waitFor(() =>
			expect(document.querySelector('[data-slot="command-empty"]')?.textContent).toContain(
				"No results for “zzqxvj”.",
			),
		)
		// The index is fetched once per page, however often the palette opens.
		expect(fetch).toHaveBeenCalledTimes(1)
		mounted.push(element)
	})

	/** Mounts the island and opens it with ⌘K. */
	const mountOpen = async () => {
		const element = await serverRendered(DocsSearch, {})
		mounted.push(element)
		await hydrateIsland(element, DocsSearch, {})
		press("k", { metaKey: true })
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull())
		return element
	}
	/** Opens the palette over the full index and types `query`. */
	const openWith = async (query: string): Promise<HTMLInputElement> => {
		await mountOpen()
		await vi.waitFor(() => expect(options()).toHaveLength(3))
		const input = document.querySelector('[role="combobox"]')
		expect(input).toBeInstanceOf(HTMLInputElement)
		assert(input instanceof HTMLInputElement)
		input.value = query
		input.dispatchEvent(new Event("input", { bubbles: true }))
		await vi.waitFor(() => expect(options()[0]).toBe("/docs/explore/traces"))
		return input
	}
	const key = (input: HTMLInputElement, name: string) =>
		input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))
	const isClosed = () => expect(document.querySelector('[role="dialog"]')).toBeNull()

	it("reports a dismissed search on close", async () => {
		const track = vi.spyOn(MapleBrowser, "track").mockImplementation(() => undefined)
		const input = await openWith("  trace ")
		key(input, "Escape")
		await vi.waitFor(isClosed)
		expect(track).toHaveBeenCalledExactlyOnceWith("docs_search", { query: "trace" })
	})

	it("does not report a search that opened a result", async () => {
		const track = vi.spyOn(MapleBrowser, "track").mockImplementation(() => undefined)
		// Chromium's `location.assign` cannot be stubbed: catch the navigation and cancel it instead.
		const visited: Array<string> = []
		const cancel = (event: NavigateEvent) => {
			visited.push(new URL(event.destination.url).pathname)
			event.preventDefault()
		}
		navigation.addEventListener("navigate", cancel)
		const input = await openWith("trace")
		key(input, "Enter")
		await vi.waitFor(() => expect(visited).toEqual(["/docs/explore/traces"]))
		navigation.removeEventListener("navigate", cancel)
		await vi.waitFor(isClosed)
		expect(track).not.toHaveBeenCalled()
	})

	it("unmounting while open removes the portal and releases the scroll lock", async () => {
		const element = await mountOpen()
		expect(document.querySelector("[data-base-ui-portal]")).not.toBeNull()
		expect(document.body.style.overflow).toBe("hidden")
		element.dispatchEvent(new Event("astro:unmount"))
		await vi.waitFor(() => expect(document.querySelector("[data-base-ui-portal]")).toBeNull())
		// The lock is released a frame after the portal leaves, so it is waited for, not read at once.
		await vi.waitFor(() => expect(document.body.style.overflow).toBe(""))
	})

	it("draws the index's page and group glyphs from their build-time markup", async () => {
		const glyph = '<svg data-glyph="page" viewBox="0 0 24 24"></svg>'
		const group = '<svg data-glyph="group" viewBox="0 0 24 24"></svg>'
		fetch.mockImplementation(async () =>
			Response.json({
				docs: [{ ...index.docs[0], icon: "traces" }, index.docs[1], index.docs[2]],
				icons: { traces: glyph, "group:Explore": group },
			}),
		)
		await mountOpen()
		await vi.waitFor(() => expect(options()).toHaveLength(3))
		const traces = document.querySelector('[role="option"][href="/docs/explore/traces"]')
		expect(traces?.querySelector('[aria-hidden="true"] > svg[data-glyph="page"]')).not.toBeNull()
		const labels = [...document.querySelectorAll('[data-slot="command-group-label"]')]
		const explore = labels.find((label) => label.textContent === "Explore")
		expect(explore?.querySelector('svg[data-glyph="group"]')).not.toBeNull()
	})

	it("says search could not load instead of no results", async () => {
		fetch.mockImplementation(async () => new Response("down", { status: 503 }))
		await mountOpen()
		const empty = () => document.querySelector('[data-slot="command-empty"]')?.textContent
		await vi.waitFor(() => expect(empty()).toContain("Search could not load."))
		const input = document.querySelector('[role="combobox"]')
		assert(input instanceof HTMLInputElement)
		input.value = "traces"
		input.dispatchEvent(new Event("input", { bubbles: true }))
		await vi.waitFor(() =>
			expect(document.querySelector("[role=combobox]")).toHaveProperty("value", "traces"),
		)
		expect(empty()).toContain("Search could not load.")
	})

	it("fetches the index again on the next open after a failed fetch", async () => {
		let isDown = true
		fetch.mockImplementation(async () =>
			isDown ? new Response("down", { status: 503 }) : Response.json(index),
		)
		await mountOpen()
		// The idle prefetch failed. Whether it was still out at the open (one request) or had
		// already failed (the open asked again) is a race; the palette stays usable, just empty.
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
		expect(options()).toEqual([])
		press("k", { metaKey: true })
		await vi.waitFor(isClosed)
		await Promise.all(Arr.map(fetch.mock.results, (result) => result.value))
		const failed = fetch.mock.calls.length
		isDown = false
		press("k", { metaKey: true })
		await vi.waitFor(() => expect(options()).toHaveLength(3))
		expect(fetch).toHaveBeenCalledTimes(failed + 1)
	})
})
