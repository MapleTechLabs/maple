// Navigation spans for an Effect UI app, named and shaped as the Foldkit adapter's: `pageload
// <Route>` from the document's navigation start, `navigate <Route>` from each URL change, each with
// `url.path`. A root Command or query span that starts while one is open is parented under it; the
// navigation ends once its children went quiet (150ms), or after a second when it started none, and
// at most after 30s (`maple.navigation.interrupted`). Web vitals link to the page load's span.
import type { SpanLink } from "@maple/sdk-core"
import {
	Array as Arr,
	BigInt as Big,
	Context,
	Exit,
	Number as Num,
	Option,
	Record as Rec,
	String as Str,
	Tracer,
} from "effect"
import { millisToNanos, nowNanos } from "../shared/time.js"

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0]

const QUIET_MS = 150
const START_GRACE_MS = 1_000
const MAX_MS = 30_000
const MAX_EVENTS = 50
/** At most this many names in `maple.navigation.pending`. */
const MAX_PENDING_NAMES = 10

/** A child still running: its name, and whether it holds its navigation while the page is hidden. */
interface PendingChild {
	readonly name: string
	readonly hasWork: boolean
	readonly sampled: boolean
}

interface Navigation {
	readonly kind: "pageload" | "navigate"
	readonly route: string
	readonly path: string
	readonly startTime: bigint
	readonly attributes: Readonly<Record<string, number>>
	span: Tracer.Span | undefined
	readonly pending: Set<PendingChild>
	events: number
	lastEnd: bigint
	isOpen: boolean
	/** The page was hidden at some point while the navigation was open. */
	wasHidden: boolean
	quietTimer: ReturnType<typeof setTimeout> | undefined
	capTimer: ReturnType<typeof setTimeout> | undefined
}

export interface NavigationInput {
	readonly kind: "pageload" | "navigate"
	readonly route: string
	readonly path: string
	readonly startTime: bigint
	readonly attributes?: Readonly<Record<string, number>> | undefined
}

/** How a navigation's child lets go of it before it ends, by span. */
const releasers = new WeakMap<Tracer.Span, () => void>()
/** How a navigation's child marks whether it has traced work, by span. */
const workMarkers = new WeakMap<Tracer.Span, (hasWork: boolean) => void>()

/**
 * A child stops holding its navigation open: UI work that is never exported, or a stream query
 * whose first value reached the page (its span lasts as long as the stream, and still exports).
 */
export const releaseSpan = (span: Tracer.Span): void => releasers.get(span)?.()

/**
 * A Command child: until it starts traced work it may only wait for a frame, so it holds its
 * navigation only while the page shows. Any other child holds it either way.
 */
export const markCommandSpan = (span: Tracer.Span): void => workMarkers.get(span)?.(false)

/** A Command child started a span of its own: it holds its navigation even while the page is hidden. */
export const markSpanWorking = (span: Tracer.Span): void => workMarkers.get(span)?.(true)

const isDocumentHidden = (): boolean =>
	typeof document !== "undefined" && document.visibilityState === "hidden"

export interface NavigationsOptions {
	/** Whether the page is hidden now. Defaults to `document.visibilityState`. */
	readonly isHidden?: (() => boolean) | undefined
	/** Whether a child's name may be copied onto the navigation; the app's drop rules decide. */
	readonly isNameExportable?: ((name: string) => boolean) | undefined
}

/**
 * While the page is hidden the browser paints no frame, so a Command waiting for one (a toast's
 * enter, a transition) never ends. Then a Command holds a navigation only once it started traced work.
 */
export const makeNavigations = (options: NavigationsOptions = {}) => {
	const isHidden = options.isHidden ?? isDocumentHidden
	const isNameExportable = options.isNameExportable ?? (() => true)
	let inner: Tracer.Tracer | undefined
	let current: Navigation | undefined
	let pageload: Navigation | undefined

	const spanOf = (navigation: Navigation, tracer: Tracer.Tracer): Tracer.Span => {
		if (navigation.span !== undefined) return navigation.span
		const span = tracer.span({
			name: `${navigation.kind} ${navigation.route}`,
			parent: Option.none(),
			annotations: Context.empty(),
			links: [],
			startTime: navigation.startTime,
			kind: "internal",
			root: true,
			sampled: true,
		})
		span.attribute("url.path", navigation.path)
		for (const [key, value] of Rec.toEntries(navigation.attributes)) span.attribute(key, value)
		navigation.span = span
		return span
	}

	/** A child that holds the navigation open now: any while the page shows, only working ones while hidden. */
	const holds = (child: PendingChild, hidden: boolean): boolean => !hidden || child.hasWork

	const close = (navigation: Navigation, endTime: bigint, interrupted: boolean): void => {
		if (!navigation.isOpen) return
		navigation.isOpen = false
		clearTimeout(navigation.capTimer)
		clearTimeout(navigation.quietTimer)
		if (current === navigation) current = undefined
		if (navigation.span === undefined) return
		const cap = Big.sum(navigation.startTime, millisToNanos(MAX_MS))
		if (interrupted || endTime > cap) {
			navigation.span.attribute("maple.navigation.interrupted", true)
			// What it still waited on, so a capped navigation names its holder.
			// Only children that held it, and only names the app would have exported itself.
			const hidden = isHidden()
			const holders = Arr.filter(Array.from(navigation.pending), (child) => holds(child, hidden))
			// A Command with no traced work yet may still be dropped when it ends: count it, no name.
			const idleCommands = Arr.filter(holders, (child) => !child.hasWork).length
			if (idleCommands > 0) navigation.span.attribute("maple.navigation.pending_commands", idleCommands)
			const named = Arr.filter(
				holders,
				(child) => child.hasWork && child.sampled && isNameExportable(child.name),
			)
			const names = Arr.dedupe(Arr.map(named, (child) => child.name))
			if (names.length > 0)
				navigation.span.attribute(
					"maple.navigation.pending",
					Arr.join(Arr.take(Arr.sort(names, Str.Order), MAX_PENDING_NAMES), ","),
				)
		}
		if (navigation.wasHidden) navigation.span.attribute("maple.navigation.hidden", true)
		const end = Big.clamp(endTime, { minimum: navigation.startTime, maximum: cap })
		navigation.span.end(end, Exit.void)
	}

	const armQuiet = (navigation: Navigation, delayMs: number): void => {
		clearTimeout(navigation.quietTimer)
		navigation.quietTimer = setTimeout(() => close(navigation, navigation.lastEnd, false), delayMs)
	}

	/** Ends the navigation after a quiet period once nothing holds it; waits while something does. */
	const recheck = (navigation: Navigation): void => {
		if (!navigation.isOpen) return
		const hidden = isHidden()
		if (hidden) navigation.wasHidden = true
		// Before its first child the navigation waits on the start grace.
		if (navigation.span === undefined) return
		if (Arr.some(Array.from(navigation.pending), (child) => holds(child, hidden))) {
			clearTimeout(navigation.quietTimer)
			navigation.quietTimer = undefined
		} else if (navigation.quietTimer === undefined) armQuiet(navigation, QUIET_MS)
	}

	/** A new navigation; the one still open ends where its last child ended. */
	const start = (input: NavigationInput): void => {
		if (current !== undefined) close(current, current.lastEnd, false)
		const navigation: Navigation = {
			...input,
			attributes: input.attributes ?? {},
			span: undefined,
			pending: new Set(),
			events: 0,
			lastEnd: input.startTime,
			isOpen: true,
			wasHidden: isHidden(),
			quietTimer: undefined,
			capTimer: undefined,
		}
		navigation.capTimer = setTimeout(() => close(navigation, nowNanos(), true), MAX_MS)
		current = navigation
		if (input.kind === "pageload") pageload = navigation
		armQuiet(navigation, START_GRACE_MS)
	}

	const childEnded = (navigation: Navigation, child: PendingChild, endTime: bigint): void => {
		navigation.pending.delete(child)
		if (endTime > navigation.lastEnd) navigation.lastEnd = endTime
		// A child's end restarts the quiet period, as each Command's result can fork follow-ups.
		clearTimeout(navigation.quietTimer)
		navigation.quietTimer = undefined
		recheck(navigation)
	}

	/** A child span: ends (or lets go early, `releaseSpan`) through its navigation's count. */
	class ChildSpan implements Tracer.Span, PendingChild {
		readonly _tag = "Span"
		private isSettled = false
		hasWork = true
		constructor(
			private readonly real: Tracer.Span,
			private readonly navigation: Navigation,
		) {
			releasers.set(this, () => this.settle(nowNanos()))
			workMarkers.set(this, (hasWork) => this.setWork(hasWork))
		}
		get name() {
			return this.real.name
		}
		get annotations() {
			return this.real.annotations
		}
		get kind() {
			return this.real.kind
		}
		get spanId() {
			return this.real.spanId
		}
		get traceId() {
			return this.real.traceId
		}
		get sampled() {
			return this.real.sampled
		}
		get parent() {
			return this.real.parent
		}
		get status() {
			return this.real.status
		}
		get attributes() {
			return this.real.attributes
		}
		get links() {
			return this.real.links
		}
		attribute(key: string, value: unknown): void {
			this.real.attribute(key, value)
		}
		event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
			this.real.event(name, startTime, attributes)
		}
		addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
			this.real.addLinks(links)
		}
		end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
			this.settle(endTime)
			this.real.end(endTime, exit)
		}
		private settle(endTime: bigint): void {
			if (this.isSettled) return
			this.isSettled = true
			childEnded(this.navigation, this, endTime)
		}
		private setWork(hasWork: boolean): void {
			if (this.hasWork === hasWork || this.isSettled) return
			this.hasWork = hasWork
			recheck(this.navigation)
		}
	}

	/**
	 * Parents a span with no parent that starts while a navigation is open under it. Effect UI starts
	 * every Command and query span with `root: true` (to drop the mount's stale span), so `root` is not checked.
	 */
	const wrap = (tracer: Tracer.Tracer): Tracer.Tracer => {
		inner = tracer
		return Tracer.make({
			span: (options: SpanOptions): Tracer.Span => {
				const navigation = current
				if (navigation === undefined || Option.isSome(options.parent)) return tracer.span(options)
				const parent = spanOf(navigation, tracer)
				const child = new ChildSpan(
					tracer.span({ ...options, parent: Option.some(parent), sampled: parent.sampled }),
					navigation,
				)
				navigation.pending.add(child)
				recheck(navigation)
				return child
			},
			context: tracer.context,
		})
	}

	/** An event on the navigation open now (at most `MAX_EVENTS`); false when none is open. */
	const event = (name: string, time: bigint, attributes: Record<string, unknown>): boolean => {
		const navigation = current
		if (navigation === undefined || inner === undefined || !navigation.isOpen) return false
		// The navigation ends at its last child or message, so its span covers its events.
		if (time > navigation.lastEnd) navigation.lastEnd = time
		if (navigation.events >= MAX_EVENTS) return true
		navigation.events = Num.increment(navigation.events)
		spanOf(navigation, inner).event(name, time, attributes)
		return true
	}

	/** The page load's span, for records about the whole document (web vitals) to link to. */
	const pageloadLink = (): SpanLink | undefined => {
		if (pageload === undefined || inner === undefined) return undefined
		if (pageload.span === undefined && !pageload.isOpen) return undefined
		const span = spanOf(pageload, inner)
		return { traceId: span.traceId, spanId: span.spanId, traceFlags: span.sampled ? 1 : 0 }
	}

	/** The page was hidden or shown: re-decide whether the open navigation still waits. */
	const visibilityChanged = (): void => {
		if (current !== undefined) recheck(current)
	}

	return { start, wrap, pageloadLink, event, visibilityChanged }
}

export type Navigations = ReturnType<typeof makeNavigations>
