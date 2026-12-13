// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { abs } from "@maple/math"
import { Command, Component, Mount, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { FocusGuard } from "@maple/views/kit/presence"
import { styleText } from "@maple/views/kit/style-text"
import { lockBodyScroll, markOutside, trapFocus } from "@maple/views/kit/overlay/portal"
import { SR_ONLY_STYLE } from "@maple/views/kit/overlay/transition.helpers"
import {
	Number as Num,
	Array as Arr,
	Effect,
	Option,
	Queue,
	Result,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { makeIsland } from "../../effect-island/island"
import { captureLandingError, trackLanding } from "../../lib/telemetry"
import { PART } from "./parts"
import type { Viewer, ViewerEvent } from "./viewer"

/**
 * The site's screenshot viewer. The Model holds what is open, `viewer.ts` runs the gestures, and
 * opening or closing renders inside a View Transition that carries the shot to and from its plate.
 * An Effect UI port of ramka (MIT, Copyright (c) 2026 Artur Bień): see ./LICENSE-ramka.
 */

// The static page's side: plates opt in, articles group, and Commands leave the two marks on
// the open gallery's plates so slides and the stylesheet can find them.
const ZOOMABLE = ":is(img, video)[data-zoomable]"
const PROSE_IMAGES = ".docs-content img"
const GROUP = ".docs-content, [data-lightbox-group]"
const TRIGGER = "data-lightbox-trigger"
const ORIGIN = "data-lightbox-origin"

/** Slides this far from the open one keep their image mounted, so a swipe lands on pixels. */
const PRELOAD = 1
/** A gallery this long gets a strip of thumbnails to jump through it. */
const THUMBNAILS_FROM = 5
const KEY_PAN_PX = 50
/** Outlasts the closing transition, which still needs the plate's mark. */
const RELEASE_AFTER = "600 millis"

// MODEL

/**
 * `src` is the full-size file; `preview`, what the plate already shows (its `srcset` pick or a
 * video's poster). A slide opens on the preview, so the morph never waits on the network, and
 * swaps in the full file once it has decoded.
 */
const Item = Schema.Struct({
	kind: Schema.Literals(["image", "video"]),
	src: Schema.String,
	preview: Schema.String,
	/** Pixel widths of the two files, 0 when unknown: the preview is drawn at the full file's size. */
	width: Schema.Number,
	previewWidth: Schema.Number,
	alt: Schema.String,
	caption: Schema.String,
})
type Item = typeof Item.Type

const LightboxModel = Schema.Struct({
	items: Schema.Array(Item),
	isOpen: Schema.Boolean,
	index: Schema.Number,
	isZoomed: Schema.Boolean,
	canZoomIn: Schema.Boolean,
	/** Full-size files that have decoded, so their slides show them instead of the preview. */
	decoded: Schema.Array(Schema.String),
	/** Counts closes, so a close's delayed clean-up can tell it is still the latest. */
	closes: Schema.Number,
})
type Model = typeof LightboxModel.Type

// MESSAGE

const ViewerKey = Schema.Literals([
	"Escape",
	"ArrowLeft",
	"ArrowRight",
	"ArrowUp",
	"ArrowDown",
	"Home",
	"End",
	"+",
	"=",
	"-",
	"_",
	"0",
])
type ViewerKey = typeof ViewerKey.Type

const LightboxMessage = UiSchema.TaggedEnum({
	/** `plate` is the pressed image's position among the page's plates; `isReady`, that its bitmap can paint. */
	PressedTrigger: {
		items: Schema.Array(Item),
		index: Schema.Number,
		plate: Schema.Number,
		isReady: Schema.Boolean,
	},
	MountedViewer: {},
	ChangedSlide: { index: Schema.Number },
	ChangedZoom: { isZoomed: Schema.Boolean, canZoomIn: Schema.Boolean },
	PressedKey: { key: ViewerKey },
	DecodedFull: { src: Schema.String },
	ClickedThumbnail: { index: Schema.Number },
	ClickedPrevious: {},
	ClickedNext: {},
	ClickedZoomIn: {},
	ClickedZoomOut: {},
	ClickedClose: {},
	Dismissed: {},
	SettledClose: { closes: Schema.Number },
})
type Message = typeof LightboxMessage.Type

// PLATES

type Plate = HTMLImageElement | HTMLVideoElement

const plates = () => Arr.fromIterable(document.querySelectorAll<Plate>(ZOOMABLE))

const unmark = () =>
	Arr.forEach(Arr.fromIterable(document.querySelectorAll(`[${TRIGGER}], [${ORIGIN}]`)), (plate) => {
		plate.removeAttribute(TRIGGER)
		plate.removeAttribute(ORIGIN)
	})

/**
 * Prose screenshots are worth enlarging too; a linked one keeps its link and a decorative one
 * (an avatar, no alt) stays as it is. Every plate becomes a button the keyboard can reach.
 */
const enlist = () => {
	Arr.forEach(Arr.fromIterable(document.querySelectorAll<HTMLImageElement>(PROSE_IMAGES)), (image) => {
		if (image.closest("a") === null && image.alt !== "") image.dataset["zoomable"] = ""
	})
	Arr.forEach(plates(), (plate) => {
		// A video's description is its `aria-label`, which becomes the button's label below.
		if (plate instanceof HTMLVideoElement && plate.dataset["alt"] === undefined) {
			plate.dataset["alt"] = plate.getAttribute("aria-label") ?? ""
		}
		const alt = altOf(plate)
		plate.tabIndex = 0
		plate.setAttribute("role", "button")
		plate.setAttribute("aria-haspopup", "dialog")
		plate.setAttribute("aria-label", alt === "" ? "Enlarge screenshot" : `Enlarge screenshot: ${alt}`)
	})
}

const altOf = (plate: Plate): string =>
	plate instanceof HTMLImageElement ? plate.alt : (plate.dataset["alt"] ?? "")

/** A `srcset`'s files and their widths, resolved like `currentSrc` so the two compare. */
const candidatesOf = (image: HTMLImageElement): ReadonlyArray<Readonly<{ url: string; width: number }>> =>
	Arr.filterMap(image.srcset.split(","), (entry) => {
		const [url, descriptor] = Str.trim(entry).split(/\s+/)
		const width = Number.parseInt(descriptor ?? "", 10)
		return url === undefined || url === "" || !descriptor?.endsWith("w") || Number.isNaN(width)
			? Result.failVoid
			: Result.succeed({ url: new URL(url, document.baseURI).href, width })
	})

const widthOf = (image: HTMLImageElement, url: string): number =>
	Arr.findFirst(candidatesOf(image), (candidate) => candidate.url === url).pipe(
		Option.map((candidate) => candidate.width),
		Option.getOrElse(() => 0),
	)

/**
 * What the plate paints now: an image's `srcset` pick, a video's poster. A lazy plate not yet
 * scrolled to has picked nothing, so its smallest copy stands in.
 */
const previewOf = (plate: Plate): string => {
	if (plate instanceof HTMLVideoElement) return plate.poster
	if (plate.currentSrc !== "") return plate.currentSrc
	const smallest = Arr.reduce(candidatesOf(plate), Option.none<string>(), (best, candidate) =>
		Option.isSome(best) && widthOf(plate, best.value) <= candidate.width
			? best
			: Option.some(candidate.url),
	)
	return Option.getOrElse(smallest, () => plate.src)
}

/** The full-size file: a `data-zoom-src`, else the plate's own `src` (never its narrower `srcset` pick). */
const sourceOf = (plate: Plate): string => {
	const full = plate.dataset["zoomSrc"] ?? ""
	if (full !== "") return full
	return plate.src !== "" ? plate.src : plate.currentSrc
}

/** A figure's caption sits under its shot; a frame's heading, above it, is not one. */
const captionOf = (image: Plate): string => {
	const caption = image.closest("figure")?.querySelector("figcaption") ?? null
	const isBelow =
		caption !== null && (image.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
	return isBelow ? Str.trim(caption.textContent) : ""
}

/** The shots of the article a plate sits in, in reading order; a plate on its own is a gallery of one. */
const galleryOf = (image: Plate): ReadonlyArray<Plate> => {
	const group = image.closest(GROUP)
	return group === null
		? [image]
		: Arr.filter(
				Arr.fromIterable(group.querySelectorAll<Plate>(ZOOMABLE)),
				(plate) => plate.closest(GROUP) === group,
			)
}

// GESTURES

class LightboxGesturesLoadError extends Schema.TaggedError<LightboxGesturesLoadError>()(
	"@maple/landing/LightboxGesturesLoadError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/**
 * The gesture engine (`viewer.ts`) loads on demand: when a plate is first hovered or focused, and
 * at the latest when one is pressed. A page nobody enlarges never downloads it. A failed load (a
 * deploy since, offline) is forgotten, so the next press tries again.
 */
let gestures: Promise<typeof import("./viewer")> | undefined
const loadGestures = () => {
	gestures ??= import("./viewer").catch((cause: unknown) => {
		gestures = undefined
		// Every press is dropped until a load succeeds: the error is how a dead lightbox shows up.
		captureLandingError(cause, { "maple.landing.component": "lightbox" })
		return Promise.reject(cause)
	})
	return gestures
}

const gesturesModule = Effect.tryPromise({
	try: loadGestures,
	catch: (cause) =>
		new LightboxGesturesLoadError({ message: "Couldn't load the lightbox gestures", cause }),
})

// COMMANDS

const steer = (f: (viewer: Viewer) => void) =>
	gesturesModule.pipe(
		Effect.map(({ viewerOf }) => {
			const viewer = viewerOf(document.querySelector(`[${PART.content}]`))
			if (viewer !== undefined) f(viewer)
		}),
		Effect.ignore,
		Effect.as(Component.noop),
	)

/** The track answers with `ChangedSlide` once it has moved, or not at all mid-swipe. */
const GoToSlide = Command.make("GoToLightboxSlide", { args: { index: Schema.Number } }, ({ index }) =>
	steer((viewer) => viewer.goTo(index)),
)

const StepZoom = Command.make(
	"StepLightboxZoom",
	{ args: { step: Schema.Literals(["in", "out", "reset"]) } },
	({ step }) => steer((viewer) => viewer.zoomBy(step)),
)

const PanMedia = Command.make(
	"PanLightboxMedia",
	{ args: { dx: Schema.Number, dy: Schema.Number } },
	({ dx, dy }) => steer((viewer) => viewer.panBy(dx, dy)),
)

/**
 * Marks the accepted press's gallery so slides can find their plates again. The pressed one is
 * the morph's origin only if its bitmap is ready: a transition snapshots the first frame as is.
 */
const MarkTriggers = Command.make(
	"MarkLightboxTriggers",
	{ args: { plate: Schema.Number, isReady: Schema.Boolean } },
	({ plate, isReady }) =>
		Effect.sync(() => {
			const image = plates()[plate]
			unmark()
			if (image !== undefined) {
				Arr.forEach(galleryOf(image), (member, index) => member.setAttribute(TRIGGER, String(index)))
				if (isReady) image.setAttribute(ORIGIN, "")
			}
			return Component.noop
		}),
)

const isInView = (element: Element): boolean => {
	const box = element.getBoundingClientRect()
	return box.bottom > 0 && box.top < window.innerHeight
}

/**
 * The plate of the slide on show becomes the one the viewer closes into, and the page scrolls
 * to it behind the backdrop: closing lands on the shot that was being looked at.
 */
const MoveOrigin = Command.make("MoveLightboxOrigin", { args: { index: Schema.Number } }, ({ index }) =>
	Effect.sync(() => {
		const plate = document.querySelector(`[${TRIGGER}="${index}"]`)
		Arr.forEach(Arr.fromIterable(document.querySelectorAll(`[${ORIGIN}]`)), (marked) =>
			marked.removeAttribute(ORIGIN),
		)
		if (plate !== null) {
			plate.setAttribute(ORIGIN, "")
			if (!isInView(plate)) plate.scrollIntoView({ block: "center", behavior: "instant" })
		}
		return Component.noop
	}),
)

/** Reports back once a close's transition is over; `update` drops it if the viewer moved on. */
const AwaitClosed = Command.make("AwaitLightboxClosed", { args: { closes: Schema.Number } }, ({ closes }) =>
	Effect.as(Effect.sleep(RELEASE_AFTER), LightboxMessage.SettledClose({ closes })),
)

/** Fetches and decodes a full-size file off screen; the slide swaps it in once it can paint. */
const DecodeFull = Command.make("DecodeLightboxFull", { args: { src: Schema.String } }, ({ src }) =>
	Effect.promise(() => {
		const full = new Image()
		full.src = src
		// A file that fails to decode would only replace a working preview with a broken image.
		return typeof full.decode === "function"
			? full.decode().then(
					() => true,
					() => false,
				)
			: Promise.resolve(true)
	}).pipe(
		Effect.map((isDecoded): Message | Component.Noop =>
			isDecoded ? LightboxMessage.DecodedFull({ src }) : Component.noop,
		),
	),
)

/** Keeps the open slide's thumbnail in view as the gallery moves. */
const RevealThumbnail = Command.make(
	"RevealLightboxThumbnail",
	{ args: { index: Schema.Number, isInstant: Schema.Boolean } },
	({ index, isInstant }) =>
		Effect.sync(() => {
			const thumbnail = document.querySelector(`[data-lightbox-thumbnail="${index}"]`)
			thumbnail?.scrollIntoView({
				block: "nearest",
				inline: "center",
				behavior: isInstant ? "instant" : "smooth",
			})
			return Component.noop
		}),
)

const ReleaseTriggers = Command.make("ReleaseLightboxTriggers", { args: {} }, () =>
	Effect.sync(() => {
		unmark()
		return Component.noop
	}),
)

const ReportOpened = Command.make("ReportLightboxOpened", { args: { label: Schema.String } }, ({ label }) =>
	Effect.sync(() => {
		trackLanding("media_opened", { label: Str.slice(0, 120)(label), path: window.location.pathname })
		return Component.noop
	}),
)

// TRIGGERS

/**
 * True when the plate has a frame to morph from: a transition snapshots the first frame as is.
 * A broken image counts as ready; it paints the same empty box either way.
 */
const isReady = (plate: Plate): boolean =>
	plate instanceof HTMLImageElement
		? plate.complete
		: plate.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA

const itemOf = (plate: Plate): Item => {
	const src = sourceOf(plate)
	const preview = previewOf(plate)
	return {
		kind: plate instanceof HTMLVideoElement ? "video" : "image",
		src,
		preview,
		width: plate instanceof HTMLImageElement ? widthOf(plate, new URL(src, document.baseURI).href) : 0,
		previewWidth: plate instanceof HTMLImageElement ? widthOf(plate, preview) : 0,
		alt: altOf(plate),
		caption: captionOf(plate),
	}
}

/**
 * Reads the press off the page. Nothing is marked here: `update` may still turn the press down.
 * Without its gestures the viewer cannot run, so a press whose load failed is dropped.
 */
const present = (plate: Plate): Effect.Effect<Option.Option<Message>> => {
	const gallery = galleryOf(plate)
	return Effect.as(
		gesturesModule,
		LightboxMessage.PressedTrigger({
			items: Arr.map(gallery, itemOf),
			index: gallery.indexOf(plate),
			plate: plates().indexOf(plate),
			isReady: isReady(plate),
		}),
	).pipe(Effect.option)
}

const plateOf = (target: EventTarget | null): Plate | null =>
	(target instanceof HTMLImageElement || target instanceof HTMLVideoElement) && target.matches(ZOOMABLE)
		? target
		: null

/** One listener for every plate on the page: they are static markup, not part of this view. */
const ListenForTriggers = Mount.makeStream("ListenForLightboxTriggers", {}, () =>
	Stream.callback<Plate>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				enlist()
				const onClick = (event: MouseEvent) => {
					const plate = plateOf(event.target)
					if (plate !== null) Queue.offerUnsafe(queue, plate)
				}
				// Hover or focus on a plate is a good sign a press follows: fetch the gestures now.
				const onIntent = (event: Event) => {
					if (plateOf(event.target) !== null) void loadGestures().catch(() => undefined)
				}
				const onKeyDown = (event: KeyboardEvent) => {
					const plate = plateOf(event.target)
					if (plate === null || (event.key !== "Enter" && event.key !== " ")) return
					event.preventDefault()
					// A key still held from closing the viewer must not open it again.
					if (!event.repeat) Queue.offerUnsafe(queue, plate)
				}
				document.addEventListener("click", onClick)
				document.addEventListener("keydown", onKeyDown)
				document.addEventListener("pointerover", onIntent, { passive: true })
				document.addEventListener("focusin", onIntent)
				return { onClick, onKeyDown, onIntent }
			}),
			({ onClick, onKeyDown, onIntent }) =>
				Effect.sync(() => {
					document.removeEventListener("click", onClick)
					document.removeEventListener("keydown", onKeyDown)
					document.removeEventListener("pointerover", onIntent)
					document.removeEventListener("focusin", onIntent)
				}),
		).pipe(Effect.andThen(Effect.never)),
	).pipe(
		Stream.mapEffect(present),
		Stream.filterMap((pressed) => Result.fromOption(pressed, () => undefined)),
	),
)

// VIEWER

const fromViewer = (event: ViewerEvent): Message => {
	switch (event._tag) {
		case "Slide":
			return LightboxMessage.ChangedSlide({ index: event.index })
		case "Zoom":
			return LightboxMessage.ChangedZoom({ isZoomed: event.isZoomed, canZoomIn: event.canZoomIn })
		case "Dismiss":
			return LightboxMessage.Dismissed()
	}
}

/**
 * Focus lives in the viewer while it is open: it comes back if it lands on the page behind or on
 * nothing (its control was hidden). Closing hands it to the plate the viewer closed into.
 */
const holdFocus = (root: HTMLElement, content: HTMLElement) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const previous = document.activeElement
			const reclaim = () => content.focus({ preventScroll: true })
			const onFocusIn = (event: FocusEvent) => {
				if (event.target instanceof Node && !root.contains(event.target)) reclaim()
			}
			const onFocusOut = (event: FocusEvent) => {
				if (event.relatedTarget !== null) return
				queueMicrotask(() => {
					if (root.isConnected && document.activeElement === document.body) reclaim()
				})
			}
			document.addEventListener("focusin", onFocusIn)
			root.addEventListener("focusout", onFocusOut)
			reclaim()
			return { previous, onFocusIn, onFocusOut }
		}),
		({ previous, onFocusIn, onFocusOut }) =>
			Effect.sync(() => {
				document.removeEventListener("focusin", onFocusIn)
				root.removeEventListener("focusout", onFocusOut)
				const plate = document.querySelector(`[${ORIGIN}]`) ?? previous
				if (plate instanceof HTMLElement && plate.isConnected) plate.focus({ preventScroll: true })
			}),
	)

/**
 * Keys reach the viewer wherever focus sits, and only the viewer: taken in the capture phase and
 * stopped there, so Escape does not also close a panel of the page behind.
 */
const viewerKeys = (offer: (message: Message) => void) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const isViewerKey = Schema.is(ViewerKey)
			const onKeyDown = (event: KeyboardEvent) => {
				// A modified key is the browser's: ctrl and + still zooms the page.
				if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
				if (!isViewerKey(event.key)) return
				event.preventDefault()
				event.stopPropagation()
				offer(LightboxMessage.PressedKey({ key: event.key }))
			}
			document.addEventListener("keydown", onKeyDown, true)
			return onKeyDown
		}),
		(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown, true)),
	)

/**
 * On the viewer's root while it is open. The gestures start first: the track has to sit on its
 * slide before the opening frame is captured. Then focus, scroll lock and hiding the page.
/**
 * On the viewer's root while it is open. The gestures start first: the track has to sit on its
 * slide before the opening frame is captured. Then focus, scroll lock and hiding the page.
 */
const MountViewer = Mount.makeStream("MountLightboxViewer", {}, (element: HTMLElement) =>
	Stream.callback<Message>((queue) =>
		Effect.gen(function* () {
			const offer = (message: Message) => {
				Queue.offerUnsafe(queue, message)
			}
			const content = element.querySelector(`[${PART.content}]`)
			if (content instanceof HTMLElement) {
				// Loaded by the press that opened the viewer: this resolves at once.
				const loaded = yield* Effect.option(gesturesModule)
				if (Option.isSome(loaded)) {
					yield* Effect.acquireRelease(
						Effect.sync(() =>
							loaded.value.attachViewer(content, (event) => offer(fromViewer(event))),
						),
						(viewer) => Effect.sync(viewer.dispose),
					)
				}
				yield* holdFocus(element, content)
				yield* trapFocus(element, content)
				yield* viewerKeys(offer)
				yield* lockBodyScroll
				yield* markOutside(element, { mark: true, ariaHidden: true })
			}
			offer(LightboxMessage.MountedViewer())
			return yield* Effect.never
		}),
	),
)

// UPDATE

type Step = Readonly<{
	model: Model
	commands?: ReadonlyArray<Command.Command<Message | Component.Noop>>
}>

const close = (model: Model): Step => {
	if (!model.isOpen) return { model }
	const closes = Num.increment(model.closes)
	return { model: { ...model, isOpen: false, closes }, commands: [AwaitClosed.make({ closes })] }
}

/** The full-size files of the open slide and its mounted neighbours that are not in yet. */
const decodeAround = (items: ReadonlyArray<Item>, index: number, decoded: ReadonlyArray<string>) =>
	Arr.filterMap(items, (item, at) =>
		abs(Num.subtract(at, index)) <= PRELOAD &&
		item.kind === "image" &&
		item.src !== item.preview &&
		!decoded.includes(item.src)
			? Result.succeed(DecodeFull.make({ src: item.src }))
			: Result.failVoid,
	)

const hasThumbnails = (model: Model): boolean => model.items.length >= THUMBNAILS_FROM

const goTo = (model: Model, index: number): Step => {
	const target = Num.ReducerMin.combine(Num.decrement(model.items.length), Num.ReducerMax.combine(0, index))
	return target === model.index ? { model } : { model, commands: [GoToSlide.make({ index: target })] }
}

/** Arrows turn the page at rest and move the view over a zoomed shot. */
const arrow = (model: Model, dx: number, dy: number): Step =>
	model.isZoomed
		? {
				model,
				commands: [
					PanMedia.make({ dx: Num.multiply(dx, KEY_PAN_PX), dy: Num.multiply(dy, KEY_PAN_PX) }),
				],
			}
		: goTo(model, Num.sum(Num.sum(model.index, dx), dy))

const pressedKey = (model: Model, key: ViewerKey): Step => {
	switch (key) {
		case "Escape":
			return close(model)
		case "ArrowLeft":
			return arrow(model, -1, 0)
		case "ArrowRight":
			return arrow(model, 1, 0)
		case "ArrowUp":
			return arrow(model, 0, -1)
		case "ArrowDown":
			return arrow(model, 0, 1)
		case "Home":
			return goTo(model, 0)
		case "End":
			return goTo(model, Num.decrement(model.items.length))
		case "+":
		case "=":
			return { model, commands: [StepZoom.make({ step: "in" })] }
		case "-":
		case "_":
			return { model, commands: [StepZoom.make({ step: "out" })] }
		case "0":
			return { model, commands: [StepZoom.make({ step: "reset" })] }
	}
}

const step = (model: Model, message: Message): Step =>
	LightboxMessage.match(message, {
		// A press while the viewer is open (a second click during a slow decode) is turned down.
		PressedTrigger: ({ items, index, plate, isReady }) =>
			model.isOpen
				? { model }
				: {
						model: { ...model, items, index, isOpen: true, isZoomed: false, canZoomIn: true },
						commands: [
							MarkTriggers.make({ plate, isReady }),
							ReportOpened.make({ label: items[index]?.alt ?? "" }),
							...decodeAround(items, index, model.decoded),
						],
					},
		// The strip opens on the pressed shot, wherever it sits in a long gallery.
		MountedViewer: () =>
			hasThumbnails(model)
				? { model, commands: [RevealThumbnail.make({ index: model.index, isInstant: true })] }
				: { model },
		// The track can still report a slide in the frames between a close and its render.
		ChangedSlide: ({ index }) =>
			!model.isOpen || index === model.index
				? { model }
				: {
						model: { ...model, index },
						commands: [
							MoveOrigin.make({ index }),
							...decodeAround(model.items, index, model.decoded),
							...(hasThumbnails(model)
								? [RevealThumbnail.make({ index, isInstant: false })]
								: []),
						],
					},
		DecodedFull: ({ src }) =>
			model.decoded.includes(src)
				? { model }
				: { model: { ...model, decoded: [...model.decoded, src] } },
		ClickedThumbnail: ({ index }) => goTo(model, index),
		ChangedZoom: ({ isZoomed, canZoomIn }) => ({ model: { ...model, isZoomed, canZoomIn } }),
		PressedKey: ({ key }) => (model.isOpen ? pressedKey(model, key) : { model }),
		ClickedPrevious: () => goTo(model, Num.decrement(model.index)),
		ClickedNext: () => goTo(model, Num.increment(model.index)),
		ClickedZoomIn: () => ({ model, commands: [StepZoom.make({ step: "in" })] }),
		ClickedZoomOut: () => ({ model, commands: [StepZoom.make({ step: "out" })] }),
		ClickedClose: () => close(model),
		Dismissed: () => close(model),
		// Reopened or closed again since: the marks belong to a later gallery or a later close.
		SettledClose: ({ closes }) =>
			!model.isOpen && closes === model.closes
				? { model, commands: [ReleaseTriggers.make({})] }
				: { model },
	})

// VIEW

type H = Html.H<Message>
type Content = View.Content<Message>

const GLYPH = {
	close: "M6 6l12 12M18 6L6 18",
	previous: "M15 5l-7 7 7 7",
	next: "M9 5l7 7-7 7",
	zoomIn: "M12 5v14M5 12h14",
	zoomOut: "M5 12h14",
} as const

const glyph = (h: H, d: string) =>
	h.svg
		.attrs({
			viewBox: "0 0 24 24",
			width: "18",
			height: "18",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "2",
			"stroke-linecap": "square",
			"aria-hidden": "true",
		})
		.children(h.path.attr("d", d))

type Control = Readonly<{
	label: string
	d: string
	message: Message
	isDisabled?: boolean
	className?: string
	/** Out of the Tab order: a pointer's shortcut for something the keyboard already has. */
	isPointerOnly?: boolean
}>

/** A control at its limit stays focusable (`aria-disabled`), so the keyboard never loses its place. */
const control = (h: H, options: Control) =>
	h.button
		.attrs({
			type: "button",
			class: `lightbox__control ${options.className ?? ""}`,
			"aria-label": options.label,
			"aria-disabled": options.isDisabled === true ? "true" : undefined,
			"data-disabled": options.isDisabled === true ? "" : undefined,
			tabindex: options.isPointerOnly === true ? "-1" : undefined,
		})
		.on("click", options.message)
		.children(glyph(h, options.d))

const media = (h: H, model: Model, item: Item, isActive: boolean) => {
	const shared = {
		"data-lightbox-media": "",
		class: "lightbox__media",
		draggable: "false",
		"data-active": isActive ? "" : undefined,
	}
	if (item.kind === "video") {
		// The plate's loop, larger: muted and inline like the page's, playing only while on show.
		return (
			h.video
				.attrs({
					...shared,
					src: item.src,
					poster: item.preview === "" ? undefined : item.preview,
					"aria-label": item.alt,
					loop: "",
					playsinline: "",
					autoplay: isActive ? "" : undefined,
				})
				// The attribute only sets the default: a created element mutes through the property.
				.prop("muted", true)
		)
	}
	const isFull = item.preview === "" || model.decoded.includes(item.src)
	// A narrower copy declared at the full file's width lays out at the full file's size, so the
	// swap changes only the sharpness, never the box the morph landed in.
	const isAtFullSize = !isFull && item.width > 0 && item.previewWidth > 0
	return h.img.attrs({
		...shared,
		src: isFull ? item.src : item.preview,
		srcset: isAtFullSize ? `${item.preview} ${item.previewWidth}w` : undefined,
		sizes: isAtFullSize ? `${item.width}px` : undefined,
		alt: item.alt,
		// The opening frame is a snapshot: the bitmap has to be in it.
		decoding: "sync",
	})
}

const slide = (h: H, model: Model, item: Item, index: number) => {
	const isActive = index === model.index
	return h.div
		.attrs({
			"data-lightbox-slide": "",
			class: "lightbox__slide",
			role: "group",
			"aria-roledescription": "slide",
			"aria-label": `${Num.increment(index)} of ${model.items.length}`,
			"data-active": isActive ? "" : undefined,
			"aria-hidden": isActive ? undefined : "true",
		})
		.children(
			abs(Num.subtract(index, model.index)) <= PRELOAD &&
				h.div
					.attrs({ "data-lightbox-zoom": "", class: "lightbox__zoom" })
					.children(media(h, model, item, isActive)),
		)
}

/**
 * A long gallery's strip of thumbnails, drawn from what the plates already loaded. The counter and
 * arrow keys already say where you are; this is a pointer's shortcut, out of the Tab order like the steps.
 */
const thumbnails = (h: H, model: Model) =>
	h.div.attrs({ "data-lightbox-thumbnails": "", class: "lightbox__thumbnails lightbox__chrome" }).children(
		Arr.map(model.items, (item, index) =>
			h.button
				.attrs({
					type: "button",
					class: "lightbox__thumbnail",
					"data-lightbox-thumbnail": String(index),
					"aria-label": `Show screenshot ${Num.increment(index)}: ${item.alt}`,
					tabindex: "-1",
					"aria-current": index === model.index ? "true" : undefined,
					"data-active": index === model.index ? "" : undefined,
				})
				.on("click", LightboxMessage.ClickedThumbnail({ index }))
				.children(
					item.preview !== "" &&
						h.img.attrs({ src: item.preview, alt: "", draggable: "false", loading: "lazy" }),
				),
		),
	)

/** What a screen reader hears on each slide: the shot's description, not just its number. */
const announcement = (model: Model, item: Item | undefined): string => {
	if (item === undefined) return ""
	const position = model.items.length > 1 ? `${Num.increment(model.index)} of ${model.items.length}. ` : ""
	return `${position}${item.alt}${item.caption === "" ? "" : `. ${item.caption}`}`
}

const viewer = (h: H, model: Model): Content => {
	const count = model.items.length
	const isGallery = count > 1
	const item = model.items[model.index]
	const caption = item?.caption ?? ""
	return h.div
		.class("lightbox")
		.onMount(MountViewer({}))
		.children(
			h.div.attrs({ class: "lightbox__backdrop", "aria-hidden": "true" }),
			FocusGuard(h, "outside"),
			h.div
				.attrs({
					"data-lightbox-content": "",
					class: "lightbox__content",
					role: "dialog",
					"aria-modal": "true",
					"aria-label": isGallery ? "Screenshot gallery" : "Enlarged screenshot",
					tabindex: "-1",
					// Page-level shortcuts stand down for an open dialog (`isDialogOpen`).
					"data-open": "",
					"data-zoomed": model.isZoomed ? "" : undefined,
					"data-gallery": isGallery ? "" : undefined,
					// Room for a caption is kept across the whole gallery, so shots do not resize between slides.
					"data-captioned": Arr.some(model.items, (each) => each.caption !== "") ? "" : undefined,
					"data-thumbnails": hasThumbnails(model) ? "" : undefined,
				})
				.children(
					h.div
						.attrs({
							"data-lightbox-slides": "",
							class: "lightbox__slides",
							role: "group",
							"aria-roledescription": "carousel",
							"aria-label": "Screenshots",
						})
						.children(Arr.map(model.items, (each, index) => slide(h, model, each, index))),
					h.div
						.attrs({
							"aria-live": "polite",
							"aria-atomic": "true",
							style: styleText(SR_ONLY_STYLE),
						})
						.children(announcement(model, item)),
					h.div.class("lightbox__bar lightbox__chrome").children(
						h.div
							.attrs({
								"data-lightbox-counter": "",
								class: "lightbox__counter",
								"aria-hidden": "true",
							})
							.children(isGallery && `${Num.increment(model.index)} / ${count}`),
						h.div.class("lightbox__controls").children(
							control(h, {
								label: "Zoom out",
								d: GLYPH.zoomOut,
								message: LightboxMessage.ClickedZoomOut(),
								isDisabled: !model.isZoomed,
							}),
							control(h, {
								label: "Zoom in",
								d: GLYPH.zoomIn,
								message: LightboxMessage.ClickedZoomIn(),
								isDisabled: !model.canZoomIn,
							}),
							control(h, {
								label: "Close",
								d: GLYPH.close,
								message: LightboxMessage.ClickedClose(),
							}),
						),
					),
					// Hidden on touch and while zoomed, so they stay out of the Tab order: arrows turn the page.
					isGallery && [
						control(h, {
							label: "Previous screenshot",
							d: GLYPH.previous,
							message: LightboxMessage.ClickedPrevious(),
							isDisabled: model.index === 0,
							isPointerOnly: true,
							className: "lightbox__step lightbox__step--previous lightbox__chrome",
						}),
						control(h, {
							label: "Next screenshot",
							d: GLYPH.next,
							message: LightboxMessage.ClickedNext(),
							isDisabled: model.index === Num.decrement(count),
							isPointerOnly: true,
							className: "lightbox__step lightbox__step--next lightbox__chrome",
						}),
					],
					h.p
						.attrs({
							"data-lightbox-caption": "",
							class: "lightbox__caption lightbox__chrome",
							"aria-hidden": "true",
						})
						.children(caption !== "" && caption),
					hasThumbnails(model) && thumbnails(h, model),
				),
			FocusGuard(h, "outside"),
		)
}

const LightboxProps = Schema.Struct({})

const LightboxRoot = Html.component({
	name: "Lightbox",
	props: LightboxProps,
	model: LightboxModel,
	message: LightboxMessage,
}).make({
	init: () => ({
		items: [],
		isOpen: false,
		index: 0,
		isZoomed: false,
		canZoomIn: true,
		decoded: [],
		closes: 0,
	}),
	update: ($, message) => {
		const next = step($.model, message)
		const changed = $.set(next.model).run(...(next.commands ?? []))
		// Opening and closing are the two renders the browser animates between.
		return next.model.isOpen === $.model.isOpen ? changed : changed.viewTransition()
	},
	view: (h, model) =>
		h.div
			.class("contents")
			.onMount(ListenForTriggers({}))
			.children(model.isOpen && viewer(h, model)),
})

export const Lightbox = makeIsland({ component: LightboxRoot, Props: LightboxProps })
