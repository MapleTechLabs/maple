// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import { Number as Num, Effect, Queue, Schema, Stream, Array as Arr } from "effect"

// The rail's DOM side: its width, which rows intersect the viewport, the pointer and keyboard
// preview, and the jump itself (smooth, row at the top).

const VIEWPORT = "[data-slot=message-scroller-viewport]"
const ITEM = "[data-slot=message-scroller-item]"

const indexFromPointer = (rail: Element, clientY: number, count: number): number | null => {
	const rect = rail.getBoundingClientRect()
	if (count <= 0 || rect.height <= 0) return null
	if (count === 1) return 0
	const progress = Num.ReducerMax.combine(
		0,
		Num.ReducerMin.combine(1, Num.divideUnsafe(Num.subtract(clientY, rect.top), rect.height)),
	)
	return Num.ReducerMax.combine(
		0,
		Num.ReducerMin.combine(
			Num.decrement(count),
			Num.round(Num.multiply(progress, Num.decrement(count)), 0),
		),
	)
}

const scrollToRow = (viewport: Element | null, id: string): void => {
	const row = viewport?.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
	if (viewport instanceof HTMLElement && row instanceof HTMLElement)
		viewport.scrollTo({ top: Num.subtract(row.offsetTop, viewport.offsetTop), behavior: "smooth" })
}

/** What the rail reports: its width, the rows in view, the turn the pointer or keys preview. */
export const MinimapEvent = Schema.Union([
	Schema.TaggedStruct("MeasuredMinimapRail", { width: Schema.Number }),
	Schema.TaggedStruct("ChangedVisibleRows", { ids: Schema.Array(Schema.String) }),
	Schema.TaggedStruct("PreviewedTurn", { index: Schema.NullOr(Schema.Number) }),
])
export type MinimapEvent = typeof MinimapEvent.Type

/** Wires the rail on `element`; returns its teardown. */
export const attachMinimap = (element: Element, emit: (event: MinimapEvent) => void): (() => void) => {
	const viewport = element.parentElement?.querySelector(VIEWPORT) ?? null
	const visible = new Set<string>()
	const rail = () => element.querySelector("[data-turn-rail]")
	const count = () => Number(rail()?.getAttribute("data-turn-rail") ?? "0")
	const idAt = (index: number) =>
		element.querySelectorAll("[data-turn-id]")[index]?.getAttribute("data-turn-id") ?? null
	const resize = new ResizeObserver(() =>
		emit({ _tag: "MeasuredMinimapRail" as const, width: element.getBoundingClientRect().width }),
	)
	resize.observe(element)
	const intersection = new IntersectionObserver(
		(entries) => {
			Arr.forEach(entries, (entry) => {
				const id = entry.target.getAttribute("data-message-id")
				if (id === null) return
				if (entry.isIntersecting) visible.add(id)
				else visible.delete(id)
			})
			emit({ _tag: "ChangedVisibleRows" as const, ids: [...visible] })
		},
		{ root: viewport },
	)
	const observeRows = () => viewport?.querySelectorAll(ITEM).forEach((row) => intersection.observe(row))
	observeRows()
	const mutation = new MutationObserver(observeRows)
	if (viewport !== null) mutation.observe(viewport, { childList: true, subtree: true })
	let active: number | null = null
	const preview = (index: number | null) => {
		active = index
		emit({ _tag: "PreviewedTurn" as const, index })
	}
	const isPreview = (target: EventTarget | null) =>
		target instanceof Element && target.closest("[data-turn-minimap-preview]") !== null
	const onMove = (event: Event) => {
		const target = rail()
		if (!(event instanceof MouseEvent) || target === null || isPreview(event.target)) return
		const index = indexFromPointer(target, event.clientY, count())
		if (index !== active) preview(index)
	}
	const onClick = (event: Event) => {
		const stepTarget = event.target instanceof Element ? event.target.closest("[data-turn-target]") : null
		if (stepTarget !== null)
			return scrollToRow(viewport, stepTarget.getAttribute("data-turn-target") ?? "")
		const target = rail()
		if (!(event instanceof MouseEvent) || target === null || isPreview(event.target)) return
		if (!target.contains(event.target instanceof Node ? event.target : null)) return
		const index = indexFromPointer(target, event.clientY, count())
		const id = index === null ? null : idAt(index)
		if (id !== null) scrollToRow(viewport, id)
		if (target instanceof HTMLElement) target.blur()
	}
	const onKey = (event: Event) => {
		if (!(event instanceof KeyboardEvent) || event.target !== rail()) return
		const last = Num.decrement(count())
		const from = active ?? Number(rail()?.getAttribute("data-turn-current") ?? "0")
		const next = new Map([
			["ArrowDown", Num.ReducerMin.combine(last, Num.increment(from))],
			["ArrowUp", Num.ReducerMax.combine(0, Num.decrement(from))],
			["Home", 0],
			["End", last],
		]).get(event.key)
		if (next !== undefined) {
			event.preventDefault()
			preview(next)
		} else if (event.key === "Enter" || event.key === " ") {
			event.preventDefault()
			const id = active === null ? null : idAt(active)
			if (id !== null) scrollToRow(viewport, id)
		}
	}
	const onLeave = () => preview(null)
	const onFocus = (event: Event) => {
		if (event.target === rail() && active === null)
			preview(Number(rail()?.getAttribute("data-turn-current") ?? "0"))
	}
	const onBlur = (event: Event) => {
		if (event.target === rail()) preview(null)
	}
	element.addEventListener("mousemove", onMove)
	element.addEventListener("mouseleave", onLeave)
	element.addEventListener("click", onClick)
	element.addEventListener("keydown", onKey)
	element.addEventListener("focusin", onFocus)
	element.addEventListener("focusout", onBlur)
	return () => {
		resize.disconnect()
		intersection.disconnect()
		mutation.disconnect()
		element.removeEventListener("mousemove", onMove)
		element.removeEventListener("mouseleave", onLeave)
		element.removeEventListener("click", onClick)
		element.removeEventListener("keydown", onKey)
		element.removeEventListener("focusin", onFocus)
		element.removeEventListener("focusout", onBlur)
	}
}

/** On the minimap's wrapper, beside the scroller viewport. */
export const MountTurnMinimap = Mount.makeStream("MountChatTurnMinimap", {}, (element: Element) =>
	Stream.callback<MinimapEvent>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => attachMinimap(element, (event) => Queue.offerUnsafe(queue, event))),
			(release) => Effect.sync(release),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
