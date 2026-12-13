// Navigation spans for an Effect UI app, named and shaped as the Foldkit adapter's: `pageload
// <Route>` from the document's navigation start, `navigate <Route>` from each URL change, each with
// `url.path`. A root Command or query span that starts while one is open is parented under it; the
// navigation ends once its children went quiet (150ms), or after a second when it started none, and
// at most after 30s (`maple.navigation.interrupted`). Web vitals link to the page load's span.
import type { SpanLink } from "@maple/sdk-core"
import { BigInt as Big, Context, Exit, Number as Num, Option, Record as Rec, Tracer } from "effect"
import { millisToNanos, nowNanos } from "../shared/time.js"

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0]

const QUIET_MS = 150
const START_GRACE_MS = 1_000
const MAX_MS = 30_000
const MAX_EVENTS = 50

interface Navigation {
	readonly kind: "pageload" | "navigate"
	readonly route: string
	readonly path: string
	readonly startTime: bigint
	readonly attributes: Readonly<Record<string, number>>
	span: Tracer.Span | undefined
	pending: number
	events: number
	lastEnd: bigint
	isOpen: boolean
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

/**
 * A child stops holding its navigation open: UI work that is never exported, or a stream query
 * whose first value reached the page (its span lasts as long as the stream, and still exports).
 */
export const releaseSpan = (span: Tracer.Span): void => releasers.get(span)?.()

export const makeNavigations = () => {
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

	const close = (navigation: Navigation, endTime: bigint, interrupted: boolean): void => {
		if (!navigation.isOpen) return
		navigation.isOpen = false
		clearTimeout(navigation.capTimer)
		clearTimeout(navigation.quietTimer)
		if (current === navigation) current = undefined
		if (navigation.span === undefined) return
		const cap = Big.sum(navigation.startTime, millisToNanos(MAX_MS))
		if (interrupted || endTime > cap) navigation.span.attribute("maple.navigation.interrupted", true)
		const end = Big.clamp(endTime, { minimum: navigation.startTime, maximum: cap })
		navigation.span.end(end, Exit.void)
	}

	const armQuiet = (navigation: Navigation, delayMs: number): void => {
		clearTimeout(navigation.quietTimer)
		navigation.quietTimer = setTimeout(() => close(navigation, navigation.lastEnd, false), delayMs)
	}

	/** A new navigation; the one still open ends where its last child ended. */
	const start = (input: NavigationInput): void => {
		if (current !== undefined) close(current, current.lastEnd, false)
		const navigation: Navigation = {
			...input,
			attributes: input.attributes ?? {},
			span: undefined,
			pending: 0,
			events: 0,
			lastEnd: input.startTime,
			isOpen: true,
			quietTimer: undefined,
			capTimer: undefined,
		}
		navigation.capTimer = setTimeout(() => close(navigation, nowNanos(), true), MAX_MS)
		current = navigation
		if (input.kind === "pageload") pageload = navigation
		armQuiet(navigation, START_GRACE_MS)
	}

	const childEnded = (navigation: Navigation, endTime: bigint): void => {
		navigation.pending = Num.decrement(navigation.pending)
		if (endTime > navigation.lastEnd) navigation.lastEnd = endTime
		if (navigation.pending <= 0 && navigation.isOpen) armQuiet(navigation, QUIET_MS)
	}

	/** A child span: ends (or lets go early, `releaseSpan`) through its navigation's count. */
	class ChildSpan implements Tracer.Span {
		readonly _tag = "Span"
		private isSettled = false
		constructor(
			private readonly real: Tracer.Span,
			private readonly navigation: Navigation,
		) {
			releasers.set(this, () => this.settle(nowNanos()))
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
			childEnded(this.navigation, endTime)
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
				navigation.pending = Num.increment(navigation.pending)
				clearTimeout(navigation.quietTimer)
				const parent = spanOf(navigation, tracer)
				return new ChildSpan(
					tracer.span({ ...options, parent: Option.some(parent), sampled: parent.sampled }),
					navigation,
				)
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

	return { start, wrap, pageloadLink, event }
}

export type Navigations = ReturnType<typeof makeNavigations>
