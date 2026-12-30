import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { noteStartedTraceId } from "../../events/trace-id"
import type { SessionEvent } from "../../events/events-sink"
import { forgetPatchesForTests } from "../../capture/patch"
import { configurePrivacy, resetConsentForTests, setConsent } from "../../identity/consent"
import { installNetworkCapture } from "./network"

const originalOpen = XMLHttpRequest.prototype.open
let uninstall: (() => void) | undefined

const urlOf = (input: RequestInfo | URL): string => (input instanceof Request ? input.url : input.toString())

afterEach(() => {
	uninstall?.()
	uninstall = undefined
	XMLHttpRequest.prototype.open = originalOpen
})

/** `open` as the browser takes it: the DOM types allow only a string or a URL, the browser any value. */
type AnyUrl = string | URL | null | { toString(): string }
type AnyBody = { toString(): string } | null | undefined
interface AnyBodySend {
	send(body?: AnyBody): void
}
const sendAny = (xhr: AnyBodySend, body: AnyBody): void => xhr.send(body)
interface AnyUrlOpen {
	open(method: string, url: AnyUrl): void
}
const openAny = (xhr: AnyUrlOpen, url: AnyUrl): void => xhr.open("GET", url)
interface AnyUrlFetch {
	fetch(input: AnyUrl): Promise<Response>
}
const fetchAny = (target: AnyUrlFetch, input: AnyUrl): Promise<Response> => target.fetch(input)

const request = (xhr: XMLHttpRequest): Promise<void> =>
	new Promise((resolve) => {
		// A macrotask later, so the capture's own `loadend` listener has run.
		xhr.addEventListener("loadend", () => setTimeout(resolve, 0))
		xhr.send()
	})

describe("installNetworkCapture", () => {
	it("links an XHR to a span its tracer started in open()", async () => {
		// Stands in for a tracing instrumentation installed first, which starts its span in `open`.
		const tracedOpen = originalOpen
		XMLHttpRequest.prototype.open = function (
			this: XMLHttpRequest,
			method: string,
			url: string | URL,
			async: boolean = true,
			username?: string | null,
			password?: string | null,
		) {
			noteStartedTraceId("0af7651916cd43dd8448eb211c80319c")
			tracedOpen.call(this, method, url, async, username, password)
		}
		const events: SessionEvent[] = []
		uninstall = installNetworkCapture(
			(event) => events.push(event),
			() => false,
		)

		const xhr = new XMLHttpRequest()
		xhr.open("GET", "/")
		await request(xhr)

		const network = events.find((event) => event.type === "network")
		expect(network?.traceId).toBe("0af7651916cd43dd8448eb211c80319c")
		expect(network?.net?.method).toBe("GET")
	})

	it("keeps text bodies of listed URLs only, cut to the limit", async () => {
		const realFetch = window.fetch
		// Under the capture, like the network would be.
		window.fetch = async () =>
			new Response('{"order":"12345678"}', { headers: { "content-type": "application/json" } })
		try {
			const events: SessionEvent[] = []
			uninstall = installNetworkCapture(
				(event) => events.push(event),
				() => false,
				{
					// Global on purpose: a stateful regex must still match every request.
					urls: [/\/orders/g],
					maxLength: 8,
				},
			)
			await fetch("https://api.test/orders")
			const response = await fetch("https://api.test/orders", {
				method: "POST",
				body: "request payload",
			})
			expect(await response.text()).toBe('{"order":"12345678"}')
			await fetch("https://api.test/other")
			await vi.waitFor(() => expect(events.filter((event) => event.type === "network")).toHaveLength(3))

			// Bodies are read in the background, so events can land in any order: find them by request.
			const network = events.filter((event) => event.type === "network")
			const listed = network.find((event) => event.net?.method === "POST")
			const other = network.find((event) => event.net?.url.endsWith("/other"))
			expect(listed?.attrs).toEqual({ "request.body": "request …", "response.body": '{"order"…' })
			expect(other?.attrs).toBeUndefined()
		} finally {
			uninstall?.()
			uninstall = undefined
			window.fetch = realFetch
		}
	})

	it("matches the full URL, never reads event streams, and keeps request bodies only when asked", async () => {
		const realFetch = window.fetch
		let streamed = false
		window.fetch = async (input) =>
			urlOf(input).includes("events")
				? new Response(
						new ReadableStream({
							start() {
								streamed = true
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					)
				: new Response("ok", { headers: { "content-type": "text/plain" } })
		try {
			const events: SessionEvent[] = []
			uninstall = installNetworkCapture(
				(event) => events.push(event),
				() => false,
				{ urls: [new RegExp(`^${location.origin}/api/`)], maxLength: 100, requestBodies: false },
			)
			await fetch("/api/login", { method: "POST", body: "password=hunter2" })
			await fetch("/api/events")
			await vi.waitFor(() => expect(events.filter((event) => event.type === "network")).toHaveLength(2))

			const byUrl = (part: string) => events.find((event) => event.net?.url.includes(part))
			const login = byUrl("login")
			const stream = byUrl("events")
			expect(login?.attrs).toEqual({ "response.body": "ok" })
			expect(stream?.attrs).toBeUndefined()
			expect(streamed).toBe(true)
		} finally {
			uninstall?.()
			uninstall = undefined
			window.fetch = realFetch
		}
	})

	it("reads only as much of a large body as it keeps", async () => {
		const realFetch = window.fetch
		let pulled = 0
		const chunk = new TextEncoder().encode("x".repeat(1_000))
		window.fetch = async () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						pulled++
						if (pulled > 1_000) controller.close()
						else controller.enqueue(chunk)
					},
				}),
				{ headers: { "content-type": "text/plain" } },
			)
		try {
			const events: SessionEvent[] = []
			uninstall = installNetworkCapture(
				(event) => events.push(event),
				() => false,
				{
					urls: ["https://api.test/"],
					maxLength: 2_500,
				},
			)
			await fetch("https://api.test/big")
			await vi.waitFor(() => expect(events.some((event) => event.type === "network")).toBe(true))
			const body = events.find((event) => event.type === "network")?.attrs?.["response.body"] ?? ""
			expect(body).toHaveLength(2_501)
			expect(pulled).toBeLessThan(10)
		} finally {
			uninstall?.()
			uninstall = undefined
			window.fetch = realFetch
		}
	})

	it("blanks credential-looking values in kept bodies, even in a body cut short", async () => {
		const realFetch = window.fetch
		window.fetch = async () =>
			new Response(
				'{"user":"ada","access_token":"eyJhbGciOi.secret","refresh":{"apiKey":"k-123"},"note":"x"}',
				{
					headers: { "content-type": "application/json" },
				},
			)
		try {
			const events: SessionEvent[] = []
			uninstall = installNetworkCapture(
				(event) => events.push(event),
				() => false,
				{ urls: ["https://api.test/"], maxLength: 1_000 },
			)
			await fetch("https://api.test/login", {
				method: "POST",
				body: "username=ada&password=hunter2&remember=1",
			})
			await vi.waitFor(() => expect(events.some((event) => event.type === "network")).toBe(true))
			const attrs = events.find((event) => event.type === "network")?.attrs ?? {}
			expect(attrs["request.body"]).toBe("username=ada&password=[REDACTED]&remember=1")
			expect(attrs["response.body"]).toBe(
				'{"user":"ada","access_token":"[REDACTED]","refresh":{"apiKey":"[REDACTED]"},"note":"x"}',
			)
		} finally {
			uninstall?.()
			uninstall = undefined
			window.fetch = realFetch
		}
	})

	it("blanks a credential key's whole value when it is an object, and a bare pass field", async () => {
		const realFetch = window.fetch
		window.fetch = async () =>
			new Response(
				'{"password":{"current":"hunter2","next":"hunter3"},"user":"ada","raw":"user=ada&pass=hunter5"}',
				{
					headers: { "content-type": "application/json" },
				},
			)
		try {
			const events: SessionEvent[] = []
			uninstall = installNetworkCapture(
				(event) => events.push(event),
				() => false,
				{ urls: ["https://api.test/"], maxLength: 1_000, requestBodies: true },
			)
			await fetch("https://api.test/login", { method: "POST", body: "user=ada&pass=hunter4" })
			await vi.waitFor(() => expect(events.some((event) => event.type === "network")).toBe(true))
			const attrs = events.find((event) => event.type === "network")?.attrs ?? {}
			// A string value holding a form body is redacted too, and the JSON stays valid.
			expect(attrs["response.body"]).toBe(
				'{"password":"[REDACTED]","user":"ada","raw":"user=ada&pass=[REDACTED]"}',
			)
			expect(attrs["request.body"]).toBe("user=ada&pass=[REDACTED]")
		} finally {
			uninstall?.()
			uninstall = undefined
			window.fetch = realFetch
		}
	})

	it("opens an XHR whose URL is null or an object with its own toString, as the browser does", async () => {
		const events: SessionEvent[] = []
		uninstall = installNetworkCapture(
			(event) => events.push(event),
			() => false,
		)
		const xhr = new XMLHttpRequest()
		openAny(xhr, { toString: () => "/?from-object" })
		await request(xhr)
		const nullXhr = new XMLHttpRequest()
		// The native method coerces `null` to "null", a relative URL.
		openAny(nullXhr, null)
		await request(nullXhr)
		expect(events.map((event) => event.net?.url)).toEqual(["/?from-object", "null"])
	})

	it("resolves a fetch given an object that is neither a URL nor a Request, as the browser does", async () => {
		const realFetch = window.fetch
		// Under the capture, like the network would be.
		window.fetch = async () => new Response("ok")
		try {
			const events: SessionEvent[] = []
			uninstall = installNetworkCapture(
				(event) => events.push(event),
				// What the sink's own filter does with the URL: without one this throws.
				(url) => url.startsWith("https://ingest.invalid/"),
			)
			// `fetch` stringifies a `Location`; it has no `url` of its own.
			const response = await fetchAny(window, window.location)
			expect(response.status).toBe(200)
			// A `url` property on something that is not a Request is not where `fetch` looks.
			const tagged = Object.assign(new URL("/orders", window.location.href), {
				url: "https://elsewhere.invalid/",
			})
			await fetchAny(window, tagged)
			await fetchAny(window, new Request(new URL("/from-request", window.location.href)))
			expect(events.map((event) => event.net?.url)).toEqual([
				window.location.href,
				tagged.href,
				new URL("/from-request", window.location.href).href,
			])
		} finally {
			uninstall?.()
			uninstall = undefined
			window.fetch = realFetch
		}
	})
})

describe("installNetworkCapture on a reused XMLHttpRequest", () => {
	const textUrl = (text: string): string => `data:text/plain,${text}`
	const capture = (events: SessionEvent[]): void => {
		uninstall = installNetworkCapture(
			(event) => events.push(event),
			() => false,
			{ urls: [textUrl("allowed")], maxLength: 100 },
		)
	}
	const recorded = (events: ReadonlyArray<SessionEvent>) =>
		events.map((event) => [event.net?.url, event.attrs?.["response.body"]])

	it("never records an excluded response under the URL of the request before it", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		await request(xhr)
		xhr.open("GET", textUrl("private"))
		await request(xhr)
		expect(recorded(events)).toEqual([
			[textUrl("allowed"), "allowed"],
			[textUrl("private"), undefined],
		])
	})

	it("keeps each request's own response when the next one starts in its load handler", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		xhr.addEventListener(
			"load",
			() => {
				xhr.open("GET", textUrl("private"))
				xhr.send()
			},
			{ once: true },
		)
		xhr.send()
		await vi.waitFor(() => expect(events).toHaveLength(2))
		expect(recorded(events)).toEqual([
			[textUrl("allowed"), "allowed"],
			[textUrl("private"), undefined],
		])
	})

	it("records under each SDK's own settings when two on one page capture the same request", async () => {
		const first: SessionEvent[] = []
		const second: SessionEvent[] = []
		const stopFirst = installNetworkCapture(
			(event) => first.push(event),
			() => false,
		)
		// Another SDK bundles its own copy of this module, with its own patches.
		const copyUrl = new URL("./network.ts?second-sdk", import.meta.url).href
		const other: typeof import("./network") = await import(/* @vite-ignore */ copyUrl)
		expect(other.installNetworkCapture).not.toBe(installNetworkCapture)
		forgetPatchesForTests(window)
		forgetPatchesForTests(XMLHttpRequest.prototype)
		const stopSecond = other.installNetworkCapture(
			(event) => second.push(event),
			() => false,
			{ urls: [textUrl("allowed")], maxLength: 100 },
		)
		uninstall = () => {
			stopSecond()
			stopFirst()
		}
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		await request(xhr)
		expect(recorded(first)).toEqual([[textUrl("allowed"), undefined]])
		expect(recorded(second)).toEqual([[textUrl("allowed"), "allowed"]])
	})

	it("still records a request in flight when the browser refuses to reopen it", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		const finished = request(xhr)
		expect(() => xhr.open("BAD METHOD", textUrl("private"))).toThrow()
		await finished
		expect(recorded(events)).toEqual([[textUrl("allowed"), "allowed"]])
	})

	it("keeps the request a page opens while the arguments of a refused open are read", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		let reads = 0
		const url = {
			toString: () => {
				// The capture reads the URL first, the browser second.
				if (++reads === 1) return textUrl("allowed")
				xhr.open("GET", textUrl("private"))
				throw new Error("unreadable")
			},
		}
		expect(() => openAny(xhr, url)).toThrow("unreadable")
		await request(xhr)
		expect(recorded(events)).toEqual([[textUrl("private"), undefined]])
	})

	it("keeps the request a page opens while the capture reads the URL of a refused open", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		let reads = 0
		const url = {
			toString: () => {
				if (++reads > 1) throw new Error("unreadable")
				xhr.open("GET", textUrl("private"))
				return textUrl("allowed")
			},
		}
		expect(() => openAny(xhr, url)).toThrow("unreadable")
		await request(xhr)
		expect(recorded(events)).toEqual([[textUrl("private"), undefined]])
	})

	it("records a request the page aborts, with status 0", () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		xhr.send()
		xhr.abort()
		expect(events.map((event) => [event.net?.url, event.net?.status])).toEqual([[textUrl("allowed"), 0]])
	})

	it("keeps a request started while the body of the one before it was being read", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		const body = {
			toString: () => {
				xhr.open("GET", textUrl("private"))
				xhr.send()
				throw new Error("unreadable")
			},
		}
		expect(() => sendAny(xhr, body)).toThrow("unreadable")
		// Replaces the running request, which must take its listener with it.
		xhr.open("GET", textUrl("allowed"))
		await request(xhr)
		expect(recorded(events)).toEqual([[textUrl("allowed"), "allowed"]])
	})

	it("records the send that follows one whose body could not be read", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		const body = {
			toString: () => {
				throw new Error("unreadable")
			},
		}
		expect(() => sendAny(xhr, body)).toThrow("unreadable")
		await request(xhr)
		expect(recorded(events)).toEqual([[textUrl("allowed"), "allowed"]])
	})

	it("drops a request reopened before it finished", async () => {
		const events: SessionEvent[] = []
		capture(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", textUrl("allowed"))
		xhr.send()
		xhr.open("GET", textUrl("private"))
		await request(xhr)
		expect(recorded(events)).toEqual([[textUrl("private"), undefined]])
	})
})

describe("installNetworkCapture across a consent withdrawal", () => {
	const realFetch = window.fetch
	const bodies = { urls: ["/orders", "data:"], maxLength: 100 }
	const install = (events: SessionEvent[]) =>
		installNetworkCapture(
			(event) => events.push(event),
			() => false,
			bodies,
		)
	beforeEach(() => {
		forgetPatchesForTests(window)
		configurePrivacy({ requireConsent: true, persistence: "memory" })
		setConsent(true)
	})
	afterEach(() => {
		uninstall?.()
		uninstall = undefined
		window.fetch = realFetch
		resetConsentForTests()
	})
	const regrant = (): void => {
		setConsent(false)
		setConsent(true)
	}

	it("drops a fetch that started before it, whether it answers, fails or is still being read", async () => {
		const settle: Array<{ resolve: (response: Response) => void; reject: (error: Error) => void }> = []
		window.fetch = () => new Promise((resolve, reject) => settle.push({ resolve, reject }))
		const events: SessionEvent[] = []
		uninstall = install(events)
		const text = { headers: { "content-type": "text/plain" } }

		const answered = fetch("/orders?answered")
		const failed = fetch("/orders?failed")
		const reading = fetch("/orders?reading")
		let finishBody = (): void => {}
		settle[2]?.resolve(
			new Response(
				new ReadableStream({
					start: (controller) => {
						finishBody = () => {
							controller.enqueue(new TextEncoder().encode("old order"))
							controller.close()
						}
					},
				}),
				text,
			),
		)
		await reading
		regrant()
		settle[0]?.resolve(new Response("old order", text))
		settle[1]?.reject(new TypeError("Failed to fetch"))
		finishBody()
		expect(await (await answered).text()).toBe("old order")
		await expect(failed).rejects.toThrow("Failed to fetch")

		const fresh = fetch("/orders?fresh")
		settle[3]?.resolve(new Response("new order", text))
		await fresh
		await vi.waitFor(() => expect(events.length).toBeGreaterThan(0))
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(events.map((event) => event.net?.url)).toEqual(["/orders?fresh"])
	})

	it("drops an XHR that started before it", async () => {
		const events: SessionEvent[] = []
		uninstall = install(events)
		const xhr = new XMLHttpRequest()
		xhr.open("GET", "data:text/plain,old")
		const done = request(xhr)
		regrant()
		await done
		expect(events).toEqual([])
	})

	it("never records an XHR whose open() it did not see under the URL of an earlier one", async () => {
		const events: SessionEvent[] = []
		const stop = install(events)
		const reused = new XMLHttpRequest()
		reused.open("GET", "data:text/plain,allowed")
		await request(reused)
		const unsent = new XMLHttpRequest()
		unsent.open("GET", "data:text/plain,allowed")
		expect(events).toHaveLength(1)

		setConsent(false)
		stop()
		reused.open("GET", "data:text/plain,private")
		unsent.open("GET", "data:text/plain,private")
		setConsent(true)
		uninstall = install(events)
		await request(reused)
		await request(unsent)
		expect(events).toHaveLength(1)

		reused.open("GET", "data:text/plain,seen")
		await request(reused)
		expect(events.map((event) => event.net?.url)).toEqual([
			"data:text/plain,allowed",
			"data:text/plain,seen",
		])
	})

	it("drops a fetch that outlives its capture, when the next one reuses the wrapper", async () => {
		let answer = (_response: Response): void => {}
		window.fetch = () => new Promise((resolve) => (answer = resolve))
		const events: SessionEvent[] = []
		const stop = install(events)
		const pending = fetch("/orders")
		stop()
		uninstall = install(events)
		answer(new Response("old session", { headers: { "content-type": "text/plain" } }))
		await pending
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(events).toEqual([])
	})
})

describe("installNetworkCapture next to the app's own wrappers", () => {
	const realFetch = window.fetch
	afterEach(() => {
		window.fetch = realFetch
		XMLHttpRequest.prototype.send = originalSend
	})
	const originalSend = XMLHttpRequest.prototype.send
	const base = async () => new Response("ok", { headers: { "content-type": "text/plain" } })

	it("keeps a fetch wrapper installed after it working once capture is torn down", async () => {
		window.fetch = base
		const events: SessionEvent[] = []
		const stop = installNetworkCapture(
			(event) => events.push(event),
			() => false,
		)
		// An auth interceptor installed later, on top of the capture.
		const seen: string[] = []
		const underneath = window.fetch
		const interceptor: typeof fetch = (input, init) => {
			seen.push(urlOf(input))
			return underneath(input, init)
		}
		window.fetch = interceptor
		stop()

		expect(window.fetch).toBe(interceptor)
		expect(await (await fetch("https://api.test/after")).text()).toBe("ok")
		expect(seen).toEqual(["https://api.test/after"])
		// Torn down, the capture underneath only forwards.
		expect(events).toEqual([])
	})

	it("restores the original when nothing was installed on top", () => {
		window.fetch = base
		XMLHttpRequest.prototype.send = originalSend
		const stop = installNetworkCapture(
			() => {},
			() => false,
		)
		stop()
		expect(window.fetch).toBe(base)
		expect(XMLHttpRequest.prototype.send).toBe(originalSend)
	})

	it("does not grow the chain across repeated starts and stops under a foreign wrapper", async () => {
		window.fetch = base
		let depth = 0
		const counting =
			(inner: typeof fetch): typeof fetch =>
			(input, init) => {
				depth++
				return inner(input, init)
			}
		const first = installNetworkCapture(
			() => {},
			() => false,
		)
		const foreign = counting(window.fetch)
		window.fetch = foreign
		first()
		const events: SessionEvent[] = []
		for (let i = 0; i < 10; i++)
			installNetworkCapture(
				(event) => events.push(event),
				() => false,
			)()
		const stop = installNetworkCapture(
			(event) => events.push(event),
			() => false,
		)
		// The wrapper left under the foreign one is reused, not stacked on top again.
		expect(window.fetch).toBe(foreign)
		await fetch("https://api.test/once")
		stop()
		expect(depth).toBe(1)
		expect(events.filter((event) => event.type === "network")).toHaveLength(1)
	})
})

describe("installNetworkCapture when capture itself throws", () => {
	const realFetch = window.fetch
	// The tests above leave an inert wrapper registered for a `fetch` that is gone.
	beforeEach(() => forgetPatchesForTests(window))
	afterEach(() => {
		// Capture first: it only unwraps while its wrapper is still the page's fetch.
		uninstall?.()
		uninstall = undefined
		window.fetch = realFetch
	})
	const brokenFilter = (): boolean => {
		throw new Error("filter broke")
	}

	it("resolves the app's fetch with the real response", async () => {
		window.fetch = async () => new Response("ok", { status: 201 })
		uninstall = installNetworkCapture(() => {}, brokenFilter)

		const response = await fetch("https://api.test/orders")

		expect(response.status).toBe(201)
		expect(await response.text()).toBe("ok")
	})

	it("resolves it when the body is read in the background, with no stray rejection", async () => {
		window.fetch = async () => new Response("ok", { headers: { "content-type": "text/plain" } })
		const rejections: unknown[] = []
		const onRejection = (event: PromiseRejectionEvent): void => {
			event.preventDefault()
			rejections.push(event.reason)
		}
		window.addEventListener("unhandledrejection", onRejection)
		try {
			uninstall = installNetworkCapture(() => {}, brokenFilter, { urls: ["/orders"], maxLength: 100 })

			const response = await fetch("https://api.test/orders")
			expect(await response.text()).toBe("ok")
			// `unhandledrejection` is dispatched a task after the microtasks drain.
			await new Promise((resolve) => setTimeout(resolve, 50))

			expect(rejections).toEqual([])
		} finally {
			window.removeEventListener("unhandledrejection", onRejection)
		}
	})

	it("rejects with the real fetch's own error", async () => {
		const failure = new TypeError("Failed to fetch")
		window.fetch = async () => {
			throw failure
		}
		uninstall = installNetworkCapture(() => {}, brokenFilter)

		await expect(fetch("https://api.test/orders")).rejects.toBe(failure)
	})

	it("still records a request the real fetch failed", async () => {
		const failure = new TypeError("Failed to fetch")
		window.fetch = async () => {
			throw failure
		}
		const events: SessionEvent[] = []
		uninstall = installNetworkCapture(
			(event) => events.push(event),
			() => false,
		)

		await expect(fetch("https://api.test/orders")).rejects.toBe(failure)

		expect(events.map((event) => [event.net?.status, event.attrs?.error])).toEqual([
			[0, "TypeError: Failed to fetch"],
		])
	})

	it("keeps an XHR's loadend listener from throwing on the page", async () => {
		const errors: unknown[] = []
		const onError = (event: ErrorEvent): void => {
			event.preventDefault()
			errors.push(event.error)
		}
		window.addEventListener("error", onError)
		try {
			uninstall = installNetworkCapture(() => {}, brokenFilter)
			const xhr = new XMLHttpRequest()
			xhr.open("GET", "/")
			await request(xhr)

			expect(xhr.readyState).toBe(XMLHttpRequest.DONE)
			expect(errors).toEqual([])
		} finally {
			window.removeEventListener("error", onError)
		}
	})
})
