// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Effect UI already runs each Command and query fetch in its own span. This
// module reads the runtime's MessageLog beside those spans to
// - name the message that issued a Command and its scrubbed args, as the Foldkit adapter does,
// - replace the runtime's raw attributes (`message`, `path`, `trigger`) with `maple.effect_ui.*` ones,
// - drop a Command that finished without a child span (focus, scroll, timers),
// - report failed instances and slow phases.
import {
	Array as Arr,
	BigInt as Big,
	Cause,
	Context,
	Exit,
	Number as Num,
	Option,
	Predicate,
	Record as Rec,
	String as Str,
	Tracer,
} from "effect"
import { Query, type MessageLog, type Renderer } from "effect/ui"
import { makeRecentMessages, messageTag } from "../foldkit/message.js"
import type { CaptureExceptionOptions } from "../shared/flushable-tracer.js"
import { millisToNanos, nowNanos } from "../shared/time.js"
import { markCommandSpan, markSpanWorking, releaseSpan } from "./navigation.js"

/** Command args export as `maple.effect_ui.arg.<key>`. */
const ARG_PREFIX = "maple.effect_ui.arg."

/** At most this many issued Commands wait for their run to start. */
const MAX_ISSUED = 500
/** At most this many fetches per query wait for their span. */
const MAX_FETCHES = 50

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0]

export interface EffectUiTracingOptions {
	/** Commands exported even when they finish without a child span. */
	readonly keepCommands: ReadonlySet<string>
	/** Command args to span attributes (see `CommandArgsPolicy`). */
	readonly scrubArgs: (args: Readonly<Record<string, unknown>> | undefined) => Record<string, unknown>
	readonly captureException: (cause: unknown, options: CaptureExceptionOptions) => void
	/**
	 * A message no open Command sent, as an event for the navigation open now; false when none is.
	 */
	readonly onMessage?:
		| ((name: string, time: bigint, attributes: Record<string, unknown>) => boolean)
		| undefined
}

interface IssuedCommand {
	readonly message: string
	readonly args: Readonly<Record<string, unknown>> | undefined
	readonly source: SourceInfo
}

/** Where a message came from: the runtime's source tag and its name (`click`, a Command, a query). */
interface SourceInfo {
	readonly kind: string
	readonly name: string | undefined
}

const sourceInfo = (source: MessageLog.Source): SourceInfo => {
	switch (source._tag) {
		case "DomEvent":
		case "Command":
		case "Subscription":
		case "Query":
		case "Shared":
		case "Mount":
			return { kind: source._tag, name: source.name }
		default:
			return { kind: source._tag, name: undefined }
	}
}

/** How a Command ended, from the runtime's end entry. */
type Outcome =
	| {
			readonly _tag: "Completed"
			readonly wait: string | undefined
			readonly outstanding: ReadonlyArray<string>
	  }
	| { readonly _tag: "Interrupted"; readonly reason: string }
	| { readonly _tag: "Failed" }

/** At most this many message events on one span. */
const MAX_EVENTS = 50
/** A Command span waits at most this long for the runtime to log how it ended. */
const HOLD_MS = 15_000

export const messageEventAttributes = (
	tag: string,
	source: SourceInfo,
	component: string,
): Record<string, unknown> => ({
	"maple.effect_ui.event": "message",
	"maple.effect_ui.message": tag,
	"maple.effect_ui.source": source.kind,
	...Option.match(Option.fromUndefinedOr(source.name), {
		onNone: () => undefined,
		onSome: (name) => ({ "maple.effect_ui.source_name": name }),
	}),
	"maple.effect_ui.component": component,
})

/**
 * An instance path without its keys: `/Page[org_1]/Row[42]` is `/Page/Row`.
 * A key is chosen by the app and often holds ids.
 */
export const scrubPath = (path: string): string => Str.replace(/\[[^\]]*\]/g, "")(path)

const titleCase = (phase: string): string =>
	`${Str.toUpperCase(Str.slice(0, 1)(phase))}${Str.slice(1)(phase)}`

const isTabHidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden"

const isQuiet = (exit: Exit.Exit<unknown, unknown>): boolean =>
	Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)

// BOUNDARY: an issued Command is typed by the app; only its name and args are read.
const commandName = (command: unknown): string | undefined =>
	Predicate.hasProperty(command, "name") && typeof command.name === "string" ? command.name : undefined
const commandArgs = (command: unknown): Readonly<Record<string, unknown>> | undefined =>
	Predicate.hasProperty(command, "args") && Predicate.isObject(command.args) && !Arr.isArray(command.args)
		? { ...command.args }
		: undefined

const componentName = (entry: MessageLog.InstanceEntry): string => entry.component.definition.name

// BOUNDARY: a component's queries are typed by the app. Only a declared stream query's key (its span
// name) is read; a stream's definition carries `live`. Any other shape leaves the span as it was.
const declaredStreamQuery = (entry: MessageLog.QueryChanged): string | undefined => {
	const queries: unknown = entry.component.definition.queries
	const declared = Predicate.hasProperty(queries, entry.name) ? queries[entry.name] : undefined
	const query = Predicate.hasProperty(declared, "query") ? declared.query : undefined
	const def = Predicate.hasProperty(query, Query.TypeId) ? query[Query.TypeId] : undefined
	const isStream = Predicate.hasProperty(def, "live") && def.live !== undefined
	return isStream && Predicate.hasProperty(query, "key") && typeof query.key === "string"
		? query.key
		: undefined
}

export const makeEffectUiTracing = (options: EffectUiTracingOptions) => {
	const commandNames = new Set<string>()
	const queryNames = new Set<string>()
	/** Issued Commands by `session:seq:index`, until their run starts or ends. */
	const issued = new Map<string, IssuedCommand>()
	/** Open Command spans by span id, so `CommandStarted` can describe them. */
	const runs = new Map<string, EffectUiSpan>()
	/** Query spans still running, by query name. */
	const openQueries = new Map<string, Set<EffectUiSpan>>()
	/** `FetchStarted` entries by query name, oldest first, until their span starts. */
	const fetches = new Map<string, Array<MessageLog.FetchStarted>>()
	const recent = makeRecentMessages(20)
	let inner: Tracer.Tracer | undefined

	const issuedKey = (session: string, seq: number, index: number) => `${session}:${seq}:${index}`

	const issue = (
		session: string,
		seq: number,
		message: string,
		source: SourceInfo,
		commands: ReadonlyArray<unknown>,
	): void => {
		Arr.forEach(commands, (command, index) => {
			const name = commandName(command)
			if (name === undefined) return
			commandNames.add(name)
			issued.set(issuedKey(session, seq, index), { message, args: commandArgs(command), source })
		})
		// A run that never logs its end (a disposed app) must not keep its entry forever.
		const overflow = Num.subtract(issued.size, MAX_ISSUED)
		if (overflow > 0)
			Arr.forEach(Arr.take(Array.from(issued.keys()), overflow), (key) => issued.delete(key))
	}

	const takeIssued = (entry: { readonly session: string; readonly issued: MessageLog.Issued }) => {
		const key = issuedKey(entry.session, entry.issued.seq, entry.issued.index)
		const command = issued.get(key)
		issued.delete(key)
		return command
	}

	/** Command spans by the `issued` entry that made them, until their end entry. */
	const startedSpans = new Map<string, EffectUiSpan>()

	const settleIssued = (session: string, entry: MessageLog.Issued, outcome: Outcome): void => {
		const key = issuedKey(session, entry.seq, entry.index)
		const span = startedSpans.get(key)
		startedSpans.delete(key)
		span?.settle(outcome)
	}

	/** A message sent by an open Command goes on its span; any other on the open navigation. */
	const messageEvent = (entry: MessageLog.Update, tag: string, source: SourceInfo): void => {
		const attributes = messageEventAttributes(tag, source, componentName(entry))
		const time = nowNanos()
		const from =
			entry.source._tag === "Command" && entry.source.spanId !== undefined
				? runs.get(entry.source.spanId)
				: undefined
		if (from !== undefined) return from.message(time, attributes)
		options.onMessage?.(tag, time, attributes)
	}

	const takeFetch = (name: string): MessageLog.FetchStarted | undefined => {
		const queue = fetches.get(name)
		const fetch = queue?.shift()
		if (queue !== undefined && queue.length === 0) fetches.delete(name)
		return fetch
	}

	class EffectUiSpan implements Tracer.Span {
		readonly _tag = "Span"
		private hasChildren = false

		constructor(
			private readonly real: Tracer.Span,
			private readonly role: "command" | "query",
		) {}

		get name(): string {
			return this.real.name
		}
		get annotations(): Context.Context<never> {
			return this.real.annotations
		}
		get kind(): Tracer.SpanKind {
			return this.real.kind
		}
		get spanId(): string {
			return this.real.spanId
		}
		get traceId(): string {
			return this.real.traceId
		}
		get sampled(): boolean {
			return this.real.sampled
		}
		get parent(): Option.Option<Tracer.AnySpan> {
			return this.real.parent
		}
		get status(): Tracer.SpanStatus {
			return this.real.status
		}
		get attributes(): ReadonlyMap<string, unknown> {
			return this.real.attributes
		}
		get links(): ReadonlyArray<Tracer.SpanLink> {
			return this.real.links
		}

		childStarted(): void {
			if (this.hasChildren) return
			this.hasChildren = true
			// Traced work keeps holding the navigation even while the page is hidden.
			markSpanWorking(this.real)
		}

		/** Stops holding the navigation it runs under open; the span still exports when it ends. */
		releaseNavigation(): void {
			releaseSpan(this.real)
		}

		/** What the runtime's `CommandStarted` entry adds: the issuing message, where it came from, the args. */
		describe(command: IssuedCommand): void {
			this.real.attribute("maple.effect_ui.message", command.message)
			this.real.attribute("maple.effect_ui.source", command.source.kind)
			if (command.source.name !== undefined)
				this.real.attribute("maple.effect_ui.source_name", command.source.name)
			const args = options.scrubArgs(command.args)
			Arr.forEach(Rec.keys(args), (key) => this.real.attribute(`${ARG_PREFIX}${key}`, args[key]))
		}

		private events = 0
		/** A message this Command sent, as an event; the last one is its result. */
		message(time: bigint, attributes: Record<string, unknown>): void {
			if (this.isExported) return
			// The result is the last message even past the event cap.
			this.result = attributes["maple.effect_ui.message"]
			if (this.events >= MAX_EVENTS) return
			this.events = Num.increment(this.events)
			this.real.event(String(this.result), time, attributes)
		}
		private result: unknown = undefined

		/** Set when the span ended before the runtime logged how: the end, held until then. */
		private held: { readonly endTime: bigint; readonly exit: Exit.Exit<unknown, unknown> } | undefined
		private outcome: Outcome | undefined
		private holdTimer: ReturnType<typeof setTimeout> | undefined
		private isExported = false

		/** The runtime's end entry for this Command: written, then the held span exports. */
		settle(outcome: Outcome): void {
			if (this.outcome !== undefined) return
			this.outcome = outcome
			if (this.held !== undefined) this.export(this.held.endTime, this.held.exit)
		}

		private export(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
			if (this.isExported) return
			this.isExported = true
			clearTimeout(this.holdTimer)
			runs.delete(this.real.spanId)
			const outcome = this.outcome
			if (outcome !== undefined) {
				this.real.attribute("maple.effect_ui.command.outcome", outcome._tag)
				if (outcome._tag === "Interrupted")
					this.real.attribute("maple.effect_ui.command.interrupt_reason", outcome.reason)
				if (outcome._tag === "Completed" && outcome.wait !== undefined) {
					this.real.attribute("maple.effect_ui.command.wait", outcome.wait)
					if (outcome.outstanding.length > 0)
						this.real.attribute("maple.effect_ui.command.outstanding", outcome.outstanding)
				}
			}
			if (typeof this.result === "string")
				this.real.attribute("maple.effect_ui.command.result", this.result)
			this.real.end(endTime, exit)
		}

		attribute(key: string, value: unknown): void {
			// The runtime's own attributes: the instance path, the Command's mode, its raw
			// message (which can hold anything a user typed) and a fetch's trigger.
			if (key === "path" && typeof value === "string")
				return this.real.attribute("maple.effect_ui.path", scrubPath(value))
			if (key === "message") return this.real.attribute("maple.effect_ui.message", messageTag(value))
			if (this.role === "command" && key === "mode")
				return this.real.attribute("maple.effect_ui.command.mode", value)
			if (this.role === "query" && key === "trigger")
				return this.real.attribute("maple.effect_ui.query.trigger", value)
			this.real.attribute(key, value)
		}
		event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
			this.real.event(name, startTime, attributes)
		}
		addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
			this.real.addLinks(links)
		}
		end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
			if (this.role === "query") {
				const open = openQueries.get(this.real.name)
				open?.delete(this)
				if (open?.size === 0) openQueries.delete(this.real.name)
				return this.real.end(endTime, exit)
			}
			// UI work that called nothing traced: never ended, so never exported.
			const isUiOnly = !this.hasChildren && isQuiet(exit) && !options.keepCommands.has(this.real.name)
			if (isUiOnly) {
				runs.delete(this.real.spanId)
				// A navigation's child still stops holding it open.
				return releaseSpan(this.real)
			}
			// The runtime logs how the Command ended (its result, a wait on refetches) after its span
			// ended: hold the export, at its own end time, until then.
			if (this.outcome !== undefined) return this.export(endTime, exit)
			this.held = { endTime, exit }
			this.holdTimer = setTimeout(() => this.export(endTime, exit), HOLD_MS)
		}
	}

	const startSpan = (tracer: Tracer.Tracer, spanOptions: SpanOptions): Tracer.Span => {
		if (Option.isSome(spanOptions.parent) && spanOptions.parent.value instanceof EffectUiSpan)
			spanOptions.parent.value.childStarted()
		if (queryNames.has(spanOptions.name)) {
			const span = new EffectUiSpan(tracer.span(spanOptions), "query")
			const open = openQueries.get(spanOptions.name) ?? new Set()
			openQueries.set(spanOptions.name, open.add(span))
			const fetch = takeFetch(spanOptions.name)
			if (fetch !== undefined) {
				span.attribute("maple.effect_ui.query.restart", fetch.restart)
				if (fetch.page !== undefined) span.attribute("maple.effect_ui.query.page", fetch.page)
			}
			return span
		}
		if (!commandNames.has(spanOptions.name)) return tracer.span(spanOptions)
		const real = tracer.span(spanOptions)
		// Until it calls something traced, a Command may only be waiting for a frame.
		markCommandSpan(real)
		const span = new EffectUiSpan(real, "command")
		runs.set(span.spanId, span)
		return span
	}

	const wrap = (tracer: Tracer.Tracer): Tracer.Tracer => {
		inner = tracer
		return Tracer.make({
			context: tracer.context,
			span: (spanOptions) => startSpan(tracer, spanOptions),
		})
	}

	const reportFailure = (entry: MessageLog.Failed): void => {
		if (entry.issued !== undefined) {
			takeIssued({ session: entry.session, issued: entry.issued })
			settleIssued(entry.session, entry.issued, { _tag: "Failed" })
		}
		// An instance stopped on purpose (unmount, switch) did not fail.
		if (Cause.hasInterruptsOnly(entry.cause)) return
		const message = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(entry.update), (update) => messageTag(update.message)),
		)
		options.captureException(Cause.squash(entry.cause), {
			name: "effect_ui.failure",
			attributes: {
				"maple.exception.source": "effect_ui.failure",
				"maple.effect_ui.failed_in": entry.in,
				"maple.effect_ui.component": componentName(entry),
				"maple.effect_ui.path": scrubPath(entry.path),
				"maple.effect_ui.recent_messages": recent.read(),
				...Option.match(Option.fromUndefinedOr(entry.name), {
					onNone: () => undefined,
					onSome: (name) => ({ "maple.effect_ui.failed_name": name }),
				}),
				...Option.match(Option.fromUndefinedOr(message), {
					onNone: () => undefined,
					onSome: (message) => ({ "maple.effect_ui.message": message }),
				}),
			},
		})
	}

	const record = (entry: MessageLog.Entry): void => {
		switch (entry._tag) {
			case "Mounted":
				return issue(
					entry.session,
					entry.seq,
					"init",
					{ kind: "Mount", name: undefined },
					entry.commands,
				)
			case "Update": {
				const tag = messageTag(entry.message)
				const source = sourceInfo(entry.source)
				recent.push(tag)
				messageEvent(entry, tag, source)
				return issue(entry.session, entry.seq, tag, source, entry.commands)
			}
			case "CommandStarted": {
				const command = takeIssued(entry)
				const span = runs.get(entry.spanId)
				if (span !== undefined) {
					startedSpans.set(issuedKey(entry.session, entry.issued.seq, entry.issued.index), span)
					// A run whose end is never logged (a disposed app) must not keep its entry forever.
					const overflow = Num.subtract(startedSpans.size, MAX_ISSUED)
					if (overflow > 0)
						Arr.forEach(Arr.take(Array.from(startedSpans.keys()), overflow), (key) =>
							startedSpans.delete(key),
						)
				}
				if (command !== undefined && span !== undefined) span.describe(command)
				return
			}
			case "CommandEnded":
				takeIssued(entry)
				return settleIssued(entry.session, entry.issued, {
					_tag: "Completed",
					wait: entry.waitEnded,
					outstanding: Arr.dedupe(Arr.map(entry.outstanding ?? [], (awaited) => awaited.query)),
				})
			case "CommandInterrupted":
				takeIssued(entry)
				return settleIssued(entry.session, entry.issued, {
					_tag: "Interrupted",
					reason: entry.reason,
				})
			case "CommandDropped":
				takeIssued(entry)
				return
			case "FetchStarted": {
				queryNames.add(entry.query)
				const queue = fetches.get(entry.query) ?? []
				if (queue.length < MAX_FETCHES) queue.push(entry)
				fetches.set(entry.query, queue)
				return
			}
			case "QueryChanged": {
				// A stream's span lasts as long as its stream: once a value reached the page, the page
				// has its data, so the stream stops holding the navigation open.
				const name = declaredStreamQuery(entry)
				const open = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(name), (name) => openQueries.get(name)),
				)
				return open?.forEach((span) => span.releaseNavigation())
			}
			case "Failed":
				return reportFailure(entry)
			default:
				return
		}
	}

	/** One `update`, view or flush over its budget, as a finished span. */
	const recordSlow = (slow: Renderer.SlowPhase): void => {
		// A hidden tab is throttled or frozen by the browser, so its wall-clock phases measure that, not the app.
		if (inner === undefined || isTabHidden()) return
		const endTime = nowNanos()
		const startTime = Big.subtract(endTime, millisToNanos(slow.duration))
		const span = inner.span({
			name: `effect_ui.${slow.phase}`,
			parent: Option.none(),
			annotations: Context.empty(),
			links: [],
			startTime,
			kind: "internal",
			root: true,
			sampled: true,
		})
		span.attribute("maple.effect_ui.phase", titleCase(slow.phase))
		span.attribute("maple.effect_ui.duration_ms", slow.duration)
		span.attribute("maple.effect_ui.threshold_ms", slow.budget)
		if (slow.phase !== "flush") {
			span.attribute("maple.effect_ui.component", slow.component)
			span.attribute("maple.effect_ui.path", scrubPath(slow.path))
		}
		if (slow.phase === "update") span.attribute("maple.effect_ui.message", messageTag(slow.message))
		span.end(endTime, Exit.void)
	}

	const messageLog: MessageLog.MessageLog = { enabled: true, record }

	return { messageLog, wrap, recordSlow }
}
