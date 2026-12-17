// SAFETY-FILE: JSON in this test is the OTLP body the SDK under test posted, parsed before its fields are asserted.
// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { TestHost } from "effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema, Stream, Array as Arr, String as Str } from "effect"
import { afterEach, vi } from "vitest"
import { make } from "./make.js"

interface ExportedSpan {
	readonly name: string
	readonly spanId: string
	readonly parentSpanId?: string
	readonly startTimeUnixNano: string
	readonly endTimeUnixNano: string
	readonly events?: ReadonlyArray<{ readonly name: string; readonly timeUnixNano: string }>
}

interface OtlpBody {
	readonly resourceSpans?: ReadonlyArray<{
		readonly scopeSpans: ReadonlyArray<{ readonly spans: ReadonlyArray<ExportedSpan> }>
	}>
}

const PageMessage = UiSchema.TaggedEnum({ ClickedLoad: {}, LoadedBoard: {} })

// Effect UI starts every Command span with `root: true`, as the dashboard's `RunRootWork` does.
const LoadBoard = Command.make("LoadBoard", { args: {} }, () =>
	Effect.as(Effect.withSpan(Effect.void, "http.client GET"), PageMessage.LoadedBoard()),
)

const Page = Html.component({
	name: "Page",
	model: Schema.Struct({ loads: Schema.Finite }),
	message: PageMessage,
}).make({
	init: ($) => $.set({ loads: 0 }).run(LoadBoard.make({})),
	update: {
		ClickedLoad: ($) => $.run(LoadBoard.make({})),
		LoadedBoard: ($) => $.evolve({ loads: $.model.loads + 1 }),
	},
	view: (h) => h.div("page"),
})

// Emits once and stays open while the page lives, as a theme or a sync engine's subscription does.
class FollowTheme extends Query.StreamService<FollowTheme>()("FollowTheme", { success: Schema.String }) {
	static readonly layer = this.toLayer(() => Stream.concat(Stream.make("dark"), Stream.never))
}
// Takes `ms`: one entry slower than the quiet period, one faster, of the same query.
class ListRows extends Query.Service<ListRows>()("ListRows", {
	args: { ms: Schema.Finite },
	success: Schema.Array(Schema.String),
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ ms }) => Effect.withSpan(Effect.as(Effect.sleep(ms), ["a"]), "http.client GET")),
	)
}

const Charts = Html.component({
	name: "Charts",
	model: Schema.Struct({}),
	message: PageMessage,
	queries: {
		theme: { query: FollowTheme, args: () => ({}) },
		fastRows: { query: ListRows, args: () => ({ ms: 20 }) },
		slowRows: { query: ListRows, args: () => ({ ms: 300 }) },
	},
}).make({
	init: () => ({}),
	update: { ClickedLoad: ($) => $.model, LoadedBoard: ($) => $.model },
	view: (h) => h.div("charts"),
})

// Emits once, then closes 500ms later: long after the page load let go of it.
class ThemeOnce extends Query.StreamService<ThemeOnce>()("ThemeOnce", { success: Schema.String }) {
	static readonly layer = this.toLayer(() =>
		Stream.concat(Stream.make("dark"), Stream.drain(Stream.fromEffect(Effect.sleep(500)))),
	)
}

const ThemePage = Html.component({
	name: "ThemePage",
	model: Schema.Struct({}),
	message: PageMessage,
	queries: { theme: { query: ThemeOnce, args: () => ({}) } },
}).make({
	init: () => ({}),
	update: { ClickedLoad: ($) => $.model, LoadedBoard: ($) => $.model },
	view: (h) => h.div("theme"),
})

// Waits for the next frame, as a toast's enter or a kit transition does. A hidden tab paints no
// frame, so here the frame never comes. It calls nothing traced.
const AwaitPaint = Command.make("AwaitPaint", { args: {} }, () =>
	Effect.as(Effect.never, PageMessage.LoadedBoard()),
)

const PaintingPage = Html.component({
	name: "PaintingPage",
	model: Schema.Struct({}),
	message: PageMessage,
}).make({
	init: ($) => $.set({}).run(LoadBoard.make({}), AwaitPaint.make({})),
	update: {
		ClickedLoad: ($) => $.run(LoadBoard.make({}), AwaitPaint.make({})),
		LoadedBoard: ($) => $.model,
	},
	view: (h) => h.div("painting"),
})

/** The document's visibility, which a test flips with `set`. */
const stubVisibility = (initial: "visible" | "hidden") => {
	type Listener = (event: { readonly type: string; readonly target: unknown }) => void
	const listeners = new Set<Listener>()
	const document = {
		visibilityState: initial,
		addEventListener: (type: string, listener: Listener) => {
			if (type === "visibilitychange") listeners.add(listener)
		},
		removeEventListener: (_type: string, listener: Listener) => listeners.delete(listener),
	}
	vi.stubGlobal("document", document)
	return {
		set: (state: "visible" | "hidden") => {
			document.visibilityState = state
			listeners.forEach((listener) => listener({ type: "visibilitychange", target: document }))
		},
	}
}

const setup = (slowPhases: false | { readonly View: number } = false) => {
	// A stubbed `document` makes the session install its window listeners.
	vi.stubGlobal("window", {
		location: { pathname: "/boards/b_1" },
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
	})
	const bodies: Array<OtlpBody> = []
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		if (Str.endsWith("/v1/traces")(url) && typeof init?.body === "string")
			bodies.push(JSON.parse(init.body))
		return new Response(null, { status: 200 })
	})
	const maple = make({
		serviceName: "effect-ui-test",
		endpoint: "http://ingest.test",
		autoFlushInterval: false,
		replay: { enabled: false },
		emitSessionMeta: false,
		captureGlobalErrors: false,
		slowPhases,
		routeName: (pathname) => (Str.startsWith("/boards")(pathname) ? "Board" : "Services"),
	})
	const spans = () =>
		Arr.flatMap(bodies, (body) =>
			Arr.flatMap(body.resourceSpans ?? [], (resource) =>
				Arr.flatMap(resource.scopeSpans, (scope) => scope.spans),
			),
		)
	return { maple, spans }
}

const byName = (spans: ReadonlyArray<ExportedSpan>, name: string) =>
	Option.getOrThrow(Arr.findFirst(spans, (span) => span.name === name))
const childrenOf = (spans: ReadonlyArray<ExportedSpan>, parent: ExportedSpan) =>
	Arr.filter(spans, (span) => span.parentSpanId === parent.spanId)
const durationNanos = (span: ExportedSpan) => BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)
const endsAfterChildren = (spans: ReadonlyArray<ExportedSpan>, parent: ExportedSpan) =>
	Arr.every(
		childrenOf(spans, parent),
		(child) => BigInt(parent.endTimeUnixNano) >= BigInt(child.endTimeUnixNano),
	)
const lastChildEnd = (spans: ReadonlyArray<ExportedSpan>, parent: ExportedSpan) =>
	Arr.reduce(childrenOf(spans, parent), 0n, (latest, child) =>
		BigInt(child.endTimeUnixNano) > latest ? BigInt(child.endTimeUnixNano) : latest,
	)

/** Past the navigation's 150ms quiet period, on the real clock its timers use. */
const quiet = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 200)))

describe("MapleEffectUi.make navigations", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	// Live: the children must carry real timestamps, as in a browser.
	it.live("parents root Commands under the page load and each navigation, which end after them", () =>
		Effect.gen(function* () {
			const { maple, spans } = setup()
			const root = yield* TestHost.mount(Page, {}).pipe(Effect.provide(maple.layer))
			yield* TestHost.settle
			yield* quiet

			maple.navigated("/services")
			root.send(PageMessage.ClickedLoad())
			yield* TestHost.settle
			yield* quiet
			yield* Effect.promise(() => maple.flush())

			const exported = spans()
			const pageload = byName(exported, "pageload Board")
			const navigate = byName(exported, "navigate Services")
			expect(Arr.map(childrenOf(exported, pageload), (span) => span.name)).toEqual(["LoadBoard"])
			expect(Arr.map(childrenOf(exported, navigate), (span) => span.name)).toEqual(["LoadBoard"])
			// The page load starts at the document's start (the worker's, in Node), so pin its end instead.
			expect(BigInt(pageload.endTimeUnixNano)).toBe(lastChildEnd(exported, pageload))
			expect(durationNanos(navigate)).toBeGreaterThan(0n)
			expect(endsAfterChildren(exported, pageload)).toBe(true)
			expect(endsAfterChildren(exported, navigate)).toBe(true)
			yield* Effect.promise(() => maple.dispose())
		}).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
	)

	it.live("records a message no Command sent as an event on the navigation open then", () =>
		Effect.gen(function* () {
			const { maple, spans } = setup()
			const root = yield* TestHost.mount(Page, {}).pipe(Effect.provide(maple.layer))
			yield* TestHost.settle
			yield* quiet

			maple.navigated("/services")
			root.send(PageMessage.ClickedLoad())
			yield* TestHost.settle
			yield* quiet
			yield* Effect.promise(() => maple.flush())

			const exported = spans()
			const names = (span: ExportedSpan) => Arr.map(span.events ?? [], (event) => event.name)
			expect(names(byName(exported, "navigate Services"))).toEqual(["ClickedLoad"])
			// LoadBoard sent LoadedBoard, so it sits on the Command's span, not the navigation's.
			expect(
				Arr.flatMap(
					Arr.filter(exported, (span) => span.name === "LoadBoard"),
					names,
				),
			).toContain("LoadedBoard")
			yield* Effect.promise(() => maple.dispose())
		}).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
	)

	it.live("a navigation with only messages ends at its last message", () =>
		Effect.gen(function* () {
			const { maple, spans } = setup()
			const root = yield* TestHost.mount(Page, {}).pipe(Effect.provide(maple.layer))
			yield* TestHost.settle
			yield* quiet

			maple.navigated("/services")
			yield* quiet
			// No Command runs: the message is the navigation's only record, 150ms after it started.
			root.send(PageMessage.LoadedBoard())
			yield* TestHost.settle
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1_200)))
			yield* Effect.promise(() => maple.flush())

			const navigate = byName(spans(), "navigate Services")
			const lastEvent = Arr.last(navigate.events ?? [])
			expect(Option.map(lastEvent, (event) => event.name)).toEqual(Option.some("LoadedBoard"))
			expect(Option.map(lastEvent, (event) => event.timeUnixNano)).toEqual(
				Option.some(navigate.endTimeUnixNano),
			)
			yield* Effect.promise(() => maple.dispose())
		}).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
	)

	// Slow-phase spans are also started `root: true`, so they join the open navigation too.
	it.live("parents slow view spans under the page load, which still ends after its quiet period", () =>
		Effect.gen(function* () {
			const { maple, spans } = setup({ View: 0 })
			yield* TestHost.mount(Page, {}).pipe(Effect.provide(maple.layer))
			yield* TestHost.settle
			yield* quiet
			yield* Effect.promise(() => maple.flush())

			const exported = spans()
			const pageload = byName(exported, "pageload Board")
			const children = Arr.map(childrenOf(exported, pageload), (span) => span.name)
			expect(children).toContain("effect_ui.view")
			expect(children).toContain("LoadBoard")
			// The quiet timer ends it at its last child's end; the 30s cap would end it later, at "now".
			expect(BigInt(pageload.endTimeUnixNano)).toBe(lastChildEnd(exported, pageload))
			yield* Effect.promise(() => maple.dispose())
		}).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
	)

	// A stream query's span lasts as long as its stream: it stops holding the page load at its first value.
	it.live(
		"a stream query open for the page's life lets go of the page load, the slowest query still holds it",
		() =>
			Effect.gen(function* () {
				const { maple, spans } = setup()
				yield* TestHost.mount(Charts, {}).pipe(Effect.provide(maple.layer))
				yield* TestHost.settle
				// Past the slow query and the quiet period after it, far short of the 30s cap.
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 600)))
				yield* Effect.promise(() => maple.flush())

				const exported = spans()
				const pageload = byName(exported, "pageload Board")
				const children = childrenOf(exported, pageload)
				expect(Arr.map(children, (span) => span.name)).toEqual(["ListRows", "ListRows"])
				// The quiet timer ended it at the slow entry's end: not the cap at "now", and not the
				// fast entry's value, which must not let go of the slow fetch of the same query.
				expect(BigInt(pageload.endTimeUnixNano)).toBe(lastChildEnd(exported, pageload))
				// The stream is still open, so its span has not ended yet.
				expect(Arr.some(exported, (span) => span.name === "FollowTheme")).toBe(false)
				yield* Effect.promise(() => maple.dispose())
			}).pipe(Effect.scoped, Effect.provide([FollowTheme.layer, ListRows.layer, TestHost.layer()])),
	)

	// Letting go of the navigation must not drop the stream's span: it still exports when the stream closes.
	it.live("a released stream query span still exports under the page load when its stream closes", () =>
		Effect.gen(function* () {
			const { maple, spans } = setup()
			yield* TestHost.mount(ThemePage, {}).pipe(Effect.provide(maple.layer))
			yield* TestHost.settle
			// Past the stream's close at 500ms and the quiet period.
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 900)))
			yield* Effect.promise(() => maple.flush())

			const exported = spans()
			const pageload = byName(exported, "pageload Board")
			const theme = byName(exported, "ThemeOnce")
			expect(theme.parentSpanId).toBe(pageload.spanId)
			// The page load ended at the quiet timer after the first value; the stream ran on past it.
			expect(BigInt(theme.endTimeUnixNano)).toBeGreaterThan(BigInt(pageload.endTimeUnixNano))
			yield* Effect.promise(() => maple.dispose())
		}).pipe(Effect.scoped, Effect.provide([ThemeOnce.layer, TestHost.layer()])),
	)

	// A background tab paints no frame: a Command waiting for one must not hold the page load to the cap.
	it.live(
		"a page loaded in a hidden tab ends after its traced work, not at a Command waiting to paint",
		() =>
			Effect.gen(function* () {
				stubVisibility("hidden")
				const { maple, spans } = setup()
				yield* TestHost.mount(PaintingPage, {}).pipe(Effect.provide(maple.layer))
				yield* TestHost.settle
				yield* quiet
				yield* Effect.promise(() => maple.flush())

				const exported = spans()
				const pageload = byName(exported, "pageload Board")
				expect(Arr.map(childrenOf(exported, pageload), (span) => span.name)).toEqual(["LoadBoard"])
				expect(BigInt(pageload.endTimeUnixNano)).toBe(lastChildEnd(exported, pageload))
				yield* Effect.promise(() => maple.dispose())
			}).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
	)

	it.live("a navigation the tab hides during lets go of a Command waiting to paint", () =>
		Effect.gen(function* () {
			const visibility = stubVisibility("visible")
			const { maple, spans } = setup()
			const root = yield* TestHost.mount(PaintingPage, {}).pipe(Effect.provide(maple.layer))
			yield* TestHost.settle
			yield* quiet

			maple.navigated("/services")
			root.send(PageMessage.ClickedLoad())
			yield* TestHost.settle
			yield* quiet
			// Visible, the Command still holds the navigation open.
			yield* Effect.promise(() => maple.flush())
			expect(Arr.some(spans(), (span) => span.name === "navigate Services")).toBe(false)

			visibility.set("hidden")
			yield* quiet
			yield* Effect.promise(() => maple.flush())
			const exported = spans()
			const navigate = byName(exported, "navigate Services")
			expect(BigInt(navigate.endTimeUnixNano)).toBe(lastChildEnd(exported, navigate))
			yield* Effect.promise(() => maple.dispose())
		}).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
	)
})
