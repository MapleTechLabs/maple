import { afterEach, expect, it, vi } from "vitest"
import { printDots } from "./dot-art-live"

// Left half solid ink, right half empty, twice as wide as it is tall.
const PLATE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="100" height="100"/></svg>')}`

const mount = async (style: string) => {
	document.body.innerHTML = `<div data-ink="237 146 53" style="--dot:2px;position:relative;${style}"><img src="${PLATE}" alt=""></div>`
	const box = document.body.querySelector("div")
	const plate = document.body.querySelector("img")
	if (!box || !plate) throw new Error("not mounted")
	await plate.decode()
	printDots(box)
	return box
}

/** Whether a dot is printed, counted from the canvas's top left. */
const printed = (canvas: HTMLCanvasElement, x: number, y: number) => {
	const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d")
	copy?.drawImage(canvas, 0, 0)
	return copy?.getImageData(x, y, 1, 1).data[3] === 255
}

afterEach(() => {
	vi.restoreAllMocks()
	document.body.innerHTML = ""
})

it("prints the whole plate across the box, one pixel per dot", async () => {
	const canvas = (await mount("width:401px;height:200px")).querySelector("canvas")
	if (!canvas) throw new Error("no canvas")
	expect([canvas.width, canvas.height, canvas.style.width]).toEqual([201, 100, "402px"])
	expect(printed(canvas, 2, 50)).toBe(true)
	expect(printed(canvas, 98, 50)).toBe(true)
	expect(printed(canvas, 104, 50)).toBe(false)
	expect(printed(canvas, 198, 50)).toBe(false)
})

it("crops the plate the way the box places it", async () => {
	const right = await mount("width:200px;height:200px;object-position:right bottom")
	const canvas = right.querySelector("canvas")
	if (!canvas) throw new Error("no canvas")
	expect(printed(canvas, 5, 50)).toBe(false)
})

it("prints again at the new size when the box changes", async () => {
	const box = await mount("width:400px;height:200px")
	box.style.width = "300px"
	await vi.waitFor(() => expect(box.querySelector("canvas")?.width).toBe(150))
})

it("keeps the last print when the plate it swaps to fails to load", async () => {
	const box = await mount("width:400px;height:200px")
	const plate = box.querySelector("img")
	if (!plate) throw new Error("no plate")
	const uncaught = vi.fn((event: ErrorEvent) => event.preventDefault())
	addEventListener("error", uncaught)
	const failed = new Promise((resolve) => plate.addEventListener("error", resolve, { once: true }))
	plate.src = "data:image/png;base64,AAAA"
	await failed
	box.style.width = "300px"
	await new Promise((resolve) => setTimeout(resolve, 100))
	removeEventListener("error", uncaught)
	expect(uncaught).not.toHaveBeenCalled()
	expect(box.querySelector("canvas")?.width).toBe(200)
})

it("sizes dots to whole device pixels", async () => {
	vi.stubGlobal("devicePixelRatio", 3)
	const canvas = (await mount("--dot:1.3px;width:400px;height:200px")).querySelector("canvas")
	expect(canvas?.width).toBe(300)
	vi.unstubAllGlobals()
})

it("prints a still picture without WebGL2", async () => {
	const getContext = HTMLCanvasElement.prototype.getContext
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
		this: HTMLCanvasElement,
		...args: Parameters<typeof getContext>
	) {
		return args[0] === "webgl2" ? null : getContext.apply(this, args)
	})
	const canvas = (await mount("width:400px;height:200px")).querySelector("canvas")
	if (!canvas) throw new Error("no canvas")
	expect(printed(canvas, 98, 99)).toBe(true)
	expect(printed(canvas, 104, 50)).toBe(false)
	const pixel = canvas.getContext("2d")?.getImageData(2, 0, 1, 1).data
	expect(Array.from(pixel ?? [])).toEqual([237, 146, 53, 255])
})

it("prints a still picture when the WebGL context is already lost", async () => {
	const getContext = HTMLCanvasElement.prototype.getContext
	const lost = vi.fn()
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
		this: HTMLCanvasElement,
		...args: Parameters<typeof getContext>
	) {
		const context = getContext.apply(this, args)
		if (context instanceof WebGL2RenderingContext) {
			context.getExtension("WEBGL_lose_context")?.loseContext()
			lost(context.isContextLost())
		}
		return context
	})
	const canvas = (await mount("width:400px;height:200px")).querySelector("canvas")
	if (!canvas) throw new Error("no canvas")
	expect(lost).toHaveBeenCalledWith(true)
	expect(printed(canvas, 98, 50)).toBe(true)
	expect(printed(canvas, 104, 50)).toBe(false)
})

it("marks the canvas printed only when the plate could be cropped", async () => {
	expect((await mount("width:400px;height:200px")).querySelector("canvas[data-grid]")).not.toBeNull()
	const getContext = HTMLCanvasElement.prototype.getContext
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
		this: HTMLCanvasElement,
		...args: Parameters<typeof getContext>
	) {
		return args[0] === "2d" ? null : getContext.apply(this, args)
	})
	expect((await mount("width:400px;height:200px")).querySelector("canvas[data-grid]")).toBeNull()
})

it("leaves the plate in place without a canvas", async () => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
	expect((await mount("width:400px;height:200px")).querySelector("canvas")).toBeNull()
})
