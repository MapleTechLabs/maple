import { Array as Arr } from "effect"
import { afterEach, assert, describe, expect, it, vi } from "vitest"
import renderer from "../../effect-island/server"
import { hydrateIsland, serverRendered } from "../../effect-island/testing"
import { Lightbox } from "./Lightbox"

// An article with three shots (one captioned), a linked image and a decorative avatar, neither
// of them enlargeable, and outside it a marketing plate with a full-size source of its own.
const PAGE = `
	<article class="docs-content">
		<img id="avatar" src="/people/author.webp" alt="">
		<figure class="shot">
			<img id="first" src="/shots/first.webp" alt="First shot">
			<figcaption> The first caption. </figcaption>
		</figure>
		<a href="/elsewhere"><img id="linked" src="/shots/linked.webp" alt="Linked shot"></a>
		<figure class="shot"><img id="second" src="/shots/second.webp" alt="Second shot"></figure>
		<img id="third" src="/shots/third.webp" alt="Third shot">
	</article>
	<figure>
		<figcaption>dashboard / overview</figcaption>
		<img id="hero" data-zoomable data-zoom-src="/shots/hero@2x.webp" src="/shots/hero.webp" alt="Hero shot">
	</figure>
	<figure>
		<video id="clip" data-zoomable src="/clips/replay.mp4" poster="/clips/replay.webp" aria-label="Replay recording" muted></video>
	</figure>
	<section data-lightbox-group>
		<img id="wall-0" data-zoomable src="/shots/wall-0.webp" srcset="/shots/w/wall-0.webp 960w, /shots/wall-0.webp 2880w" sizes="100px" alt="Wall 0">
		<img id="wall-1" data-zoomable src="/shots/wall-1.webp" alt="Wall 1">
		<img id="wall-2" data-zoomable src="/shots/wall-2.webp" alt="Wall 2">
		<img id="wall-3" data-zoomable src="/shots/wall-3.webp" alt="Wall 3">
		<img id="wall-4" data-zoomable src="/shots/wall-4.webp" alt="Wall 4">
	</section>
`

const mounted: Array<HTMLElement> = []

const mount = async () => {
	document.body.innerHTML = PAGE
	const element = await serverRendered(Lightbox, {})
	const serverRoot = element.firstElementChild
	mounted.push(element)
	await hydrateIsland(element, Lightbox, {})
	// Hydrated in place: the server's root is the live one.
	expect(element.firstElementChild).toBe(serverRoot)
	// The island marks the plates once it is listening.
	await vi.waitFor(() => expect(plate("first").getAttribute("aria-haspopup")).toBe("dialog"))
	return element
}

const plate = (id: string): HTMLElement => {
	const element = document.getElementById(id)
	assert(element instanceof HTMLElement)
	return element
}

const dialogs = () => document.querySelectorAll('[role="dialog"]')
const dialog = () => dialogs().item(0)
const counter = () => document.querySelector("[data-lightbox-counter]")?.textContent ?? ""
const caption = () => document.querySelector("[data-lightbox-caption]")?.textContent ?? ""
const announced = () => document.querySelector('[role="dialog"] [aria-live]')?.textContent ?? ""
const pathOf = (url: string | null) => new URL(url ?? "", window.location.href).pathname
/** The slides that have their bitmap mounted, by path: a plate's `src` reads back resolved. */
const shown = () =>
	Arr.map([...document.querySelectorAll("img[data-lightbox-media]")], (image) =>
		pathOf(image.getAttribute("src")),
	)
const thumbnails = () => [...document.querySelectorAll<HTMLElement>("[data-lightbox-thumbnail]")]
const marked = (attribute: string) =>
	Arr.map([...document.querySelectorAll(`[${attribute}]`)], (element) => element.id)
const press = (key: string, init: KeyboardEventInit = {}) =>
	document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))
const button = (label: string): HTMLElement => {
	const element = document.querySelector(`button[aria-label="${label}"]`)
	assert(element instanceof HTMLElement)
	return element
}
/** The page is hidden last, so the viewer's keys are attached once it is. */
const listening = () =>
	vi.waitFor(() => expect(document.querySelector("body > [aria-hidden='true']")).not.toBeNull())
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Full-size bitmaps that finish decoding only when the test says so. */
const holdDecodes = () => {
	const pending: Array<() => void> = []
	vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(
		() => new Promise<void>((resolve) => pending.push(resolve)),
	)
	return () => Arr.forEach(pending.splice(0), (resolve) => resolve())
}
const stallDecodes = () => {
	holdDecodes()
}

afterEach(() => {
	Arr.forEach(mounted.splice(0), (element) => element.dispatchEvent(new Event("astro:unmount")))
	vi.restoreAllMocks()
	document.body.innerHTML = ""
})

describe("Lightbox island", () => {
	it("renders nothing until a plate is pressed", async () => {
		const markup = (await renderer.renderToStaticMarkup(Lightbox, {}, {}, { hydrate: "idle" })).html
		expect(markup).not.toContain("dialog")
		await mount()
		expect(dialogs()).toHaveLength(0)
	})

	it("makes each enlargeable shot a labelled button, and leaves links and decoration alone", async () => {
		await mount()
		expect(plate("second").tabIndex).toBe(0)
		expect(plate("second").getAttribute("role")).toBe("button")
		expect(plate("second").getAttribute("aria-label")).toBe("Enlarge screenshot: Second shot")
		expect(plate("linked").hasAttribute("data-zoomable")).toBe(false)
		expect(plate("avatar").hasAttribute("data-zoomable")).toBe(false)
		expect(plate("avatar").hasAttribute("role")).toBe(false)
	})

	it("opens an article's shots as one gallery, on the one that was clicked", async () => {
		await mount()
		// The pressed plate is the morph's origin only once its bitmap can paint; wait for it.
		const second = plate("second")
		assert(second instanceof HTMLImageElement)
		await vi.waitFor(() => expect(second.complete).toBe(true))
		second.click()
		await vi.waitFor(() => expect(counter()).toBe("2 / 3"))
		// The open slide and its neighbours have their bitmaps; the link and the avatar are not slides.
		expect(shown()).toEqual(["/shots/first.webp", "/shots/second.webp", "/shots/third.webp"])
		expect(document.querySelector("[data-lightbox-media][data-active]")?.getAttribute("alt")).toBe(
			"Second shot",
		)
		expect(dialog()?.getAttribute("aria-label")).toBe("Screenshot gallery")
		// The viewer claims focus after mounting its gesture handlers.
		await vi.waitFor(() => expect(dialog()?.contains(document.activeElement)).toBe(true))
		expect(announced()).toBe("2 of 3. Second shot")
		await vi.waitFor(() => expect(marked("data-lightbox-trigger")).toEqual(["first", "second", "third"]))
		expect(marked("data-lightbox-origin")).toEqual(["second"])
	})

	it("turns pages with the keyboard and the step buttons, and stops at the ends", async () => {
		await mount()
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		expect(caption()).toBe("The first caption.")
		expect(announced()).toBe("1 of 3. First shot. The first caption.")
		expect(button("Previous screenshot").getAttribute("aria-disabled")).toBe("true")

		await listening()
		press("ArrowRight")
		await vi.waitFor(() => expect(counter()).toBe("2 / 3"))
		expect(caption()).toBe("")
		button("Next screenshot").click()
		await vi.waitFor(() => expect(counter()).toBe("3 / 3"))
		press("ArrowRight")
		press("Home")
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		press("End")
		await vi.waitFor(() => expect(counter()).toBe("3 / 3"))
		button("Previous screenshot").click()
		await vi.waitFor(() => expect(counter()).toBe("2 / 3"))
	})

	it("leaves a modified key to the browser", async () => {
		await mount()
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		await listening()
		const zoomPage = new KeyboardEvent("keydown", {
			key: "+",
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		})
		document.dispatchEvent(zoomPage)
		expect(zoomPage.defaultPrevented).toBe(false)
		const turnPage = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })
		document.dispatchEvent(turnPage)
		expect(turnPage.defaultPrevented).toBe(true)
	})

	it("closes on Escape, into the plate of the slide that was open", async () => {
		await mount()
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		await listening()
		press("End")
		await vi.waitFor(() => expect(marked("data-lightbox-origin")).toEqual(["third"]))

		press("Escape")
		await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
		expect(document.activeElement).toBe(plate("third"))
		expect(document.querySelector("body > [aria-hidden='true']")).toBeNull()
		expect(document.body.style.overflow).toBe("")
	})

	it("pulls focus back when it lands on the page behind", async () => {
		await mount()
		plate("first").click()
		await vi.waitFor(() => expect(dialog()?.contains(document.activeElement)).toBe(true))
		plate("second").focus()
		expect(dialog()?.contains(document.activeElement)).toBe(true)
	})

	it("closes from its Close button and can be opened again", async () => {
		await mount()
		plate("third").click()
		await vi.waitFor(() => expect(counter()).toBe("3 / 3"))
		button("Close").click()
		await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
	})

	it("opens a plate outside an article alone, from its full-size source", async () => {
		await mount()
		vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined)
		plate("hero").click()
		await vi.waitFor(() => expect(dialog()?.getAttribute("aria-label")).toBe("Enlarged screenshot"))
		await vi.waitFor(() => expect(shown()).toEqual(["/shots/hero@2x.webp"]))
		expect(counter()).toBe("")
		expect(announced()).toBe("Hero shot")
		expect(document.querySelector('button[aria-label="Next screenshot"]')).toBeNull()
		// A frame's heading above the shot is not its caption.
		expect(caption()).toBe("")
	})

	it("opens on what the plate shows while the full-size file decodes, then swaps it in", async () => {
		await mount()
		const release = holdDecodes()
		// The case under test is a plate whose bitmap has settled; hydration no longer waits a frame for it.
		const hero = plate("hero")
		assert(hero instanceof HTMLImageElement)
		await vi.waitFor(() => expect(hero.complete).toBe(true))
		hero.click()
		await vi.waitFor(() => expect(dialogs()).toHaveLength(1))
		// The plate's own bitmap is ready, so the morph starts from it without waiting on the network.
		await vi.waitFor(() => expect(marked("data-lightbox-origin")).toEqual(["hero"]))
		expect(shown()).toEqual(["/shots/hero.webp"])
		release()
		await vi.waitFor(() => expect(shown()).toEqual(["/shots/hero@2x.webp"]))
	})

	it("opens the full capture behind a plate's narrower srcset pick, at the full file's size", async () => {
		await mount()
		const release = holdDecodes()
		plate("wall-0").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 5"))
		// The 960w copy the plate shows is declared 2880 px wide, so the swap never resizes the shot.
		const slide = document.querySelector("img[data-lightbox-media][data-active]")
		assert(slide instanceof HTMLImageElement)
		expect(shown()[0]).toBe("/shots/w/wall-0.webp")
		expect(slide.getAttribute("sizes")).toBe("2880px")
		expect(slide.getAttribute("srcset")).toMatch(/\/shots\/w\/wall-0\.webp 960w$/)
		release()
		await vi.waitFor(() => expect(shown()[0]).toBe("/shots/wall-0.webp"))
		expect(slide.hasAttribute("srcset")).toBe(false)
	})

	it("keeps the preview when the full-size file fails to decode", async () => {
		await mount()
		vi.spyOn(HTMLImageElement.prototype, "decode").mockRejectedValue(
			new DOMException("broken", "EncodingError"),
		)
		plate("hero").click()
		await vi.waitFor(() => expect(dialogs()).toHaveLength(1))
		await pause(200)
		expect(shown()).toEqual(["/shots/hero.webp"])
	})

	it("opens without the morph when the plate has not loaded, and still returns focus", async () => {
		await mount()
		Object.defineProperty(plate("hero"), "complete", { value: false })
		plate("hero").focus()
		plate("hero").click()
		await vi.waitFor(() => expect(dialogs()).toHaveLength(1))
		await vi.waitFor(() => expect(marked("data-lightbox-trigger")).toEqual(["hero"]))
		expect(marked("data-lightbox-origin")).toEqual([])
		await listening()
		press("Escape")
		await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
		expect(document.activeElement).toBe(plate("hero"))
	})

	it("turns down a second press made while the first is still opening", async () => {
		await mount()
		stallDecodes()
		plate("hero").click()
		plate("first").click()
		await vi.waitFor(() => expect(dialog()?.getAttribute("aria-label")).toBe("Enlarged screenshot"))
		await pause(300)
		// The second press neither opened nor left its marks on the article's plates.
		expect(dialogs()).toHaveLength(1)
		expect(marked("data-lightbox-trigger")).toEqual(["hero"])
	})

	it("keeps a reopened gallery's marks when an earlier close's clean-up comes due", async () => {
		await mount()
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		await listening()
		press("Escape")
		await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
		await pause(350)
		plate("second").click()
		await vi.waitFor(() => expect(counter()).toBe("2 / 3"))
		// The first close's clean-up was due 600 ms after it: by now it has come and gone.
		await pause(450)
		expect(marked("data-lightbox-origin")).toEqual(["second"])
		press("Escape")
		await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
		await vi.waitFor(() => expect(marked("data-lightbox-trigger")).toEqual([]), { timeout: 2000 })
	})

	it("plays a recording in the viewer, from its poster", async () => {
		await mount()
		expect(plate("clip").getAttribute("aria-label")).toBe("Enlarge screenshot: Replay recording")
		plate("clip").click()
		await vi.waitFor(() => expect(dialogs()).toHaveLength(1))
		const video = document.querySelector("video[data-lightbox-media]")
		assert(video instanceof HTMLVideoElement)
		expect(pathOf(video.getAttribute("src"))).toBe("/clips/replay.mp4")
		expect(pathOf(video.getAttribute("poster"))).toBe("/clips/replay.webp")
		expect(video.muted).toBe(true)
		expect(announced()).toBe("Replay recording")
	})

	it("gives a long gallery thumbnails that jump to their slide", async () => {
		await mount()
		plate("wall-1").click()
		await vi.waitFor(() => expect(counter()).toBe("2 / 5"))
		expect(thumbnails()).toHaveLength(5)
		expect(thumbnails()[1]?.getAttribute("aria-current")).toBe("true")
		thumbnails()[3]?.click()
		await vi.waitFor(() => expect(counter()).toBe("4 / 5"))
		expect(thumbnails()[3]?.getAttribute("aria-current")).toBe("true")
		expect(thumbnails()[1]?.hasAttribute("aria-current")).toBe(false)
	})

	it("keeps thumbnails off a short gallery", async () => {
		await mount()
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		expect(thumbnails()).toHaveLength(0)
	})

	it("opens from the keyboard on a focused plate", async () => {
		await mount()
		plate("second").dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
		)
		await vi.waitFor(() => expect(counter()).toBe("2 / 3"))
	})

	it("ignores a key still held down from closing", async () => {
		await mount()
		plate("second").dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }),
		)
		await pause(300)
		expect(dialogs()).toHaveLength(0)
	})

	it("keeps its keys from the page behind", async () => {
		await mount()
		const behind = vi.fn()
		document.addEventListener("keydown", behind)
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		await listening()
		press("Escape")
		await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
		expect(behind).not.toHaveBeenCalled()
		// Closed, the viewer takes nothing: the page hears its keys again.
		press("Escape")
		expect(behind).toHaveBeenCalledTimes(1)
		document.removeEventListener("keydown", behind)
	})

	it("takes every listener it put on the document back off when the island unmounts", async () => {
		const added = vi.spyOn(document, "addEventListener")
		const removed = vi.spyOn(document, "removeEventListener")
		const element = await mount()
		plate("first").click()
		await vi.waitFor(() => expect(counter()).toBe("1 / 3"))
		// The same handler, not just the same event type: a leak keeps the original on the document.
		const pressListeners = Arr.filter(
			added.mock.calls,
			([type]) => type === "click" || type === "keydown",
		)
		expect(Arr.map(pressListeners, ([type]) => type)).toEqual(
			expect.arrayContaining(["click", "keydown", "keydown"]),
		)
		element.dispatchEvent(new Event("astro:unmount"))
		await vi.waitFor(() =>
			expect(Arr.map(removed.mock.calls, ([type, handler]) => [type, handler])).toEqual(
				expect.arrayContaining(Arr.map(pressListeners, ([type, handler]) => [type, handler])),
			),
		)
	})
})
