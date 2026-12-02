// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Effect UI already runs each Command and query fetch in its own span. This
// module reads the runtime's MessageLog beside those spans to
// - name the message that issued a Command and its scrubbed args, as the Foldkit adapter does,
// - replace the runtime's raw attributes (`message`, `path`, `trigger`) with `maple.effect_ui.*` ones,
// - drop a Command that finished without a child span (focus, scroll, timers),
// - report failed instances and slow phases.
import type { MessageLog, Renderer } from "@effect/ui"
import {
	Cause,
	Context,
	Exit,
	Option,
	Predicate,
	Tracer,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import type { CaptureExceptionOptions } from "../shared/flushable-tracer.js"
import { makeRecentMessages, messageTag } from "../foldkit/message.js"
import { nowNanos } from "../foldkit/tracer.js"
import { discardSpan } from "./navigation.js"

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
}

interface IssuedCommand {
	readonly message: string
	readonly args: Readonly<Record<string, unknown>> | undefined
}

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

export const makeEffectUiTracing = (options: EffectUiTracingOptions) => {
	const commandNames = new Set<string>()
	const queryNames = new Set<string>()
	/** Issued Commands by `session:seq:index`, until their run starts or ends. */
	const issued = new Map<string, IssuedCommand>()
	/** Open Command spans by span id, so `CommandStarted` can describe them. */
	const runs = new Map<string, EffectUiSpan>()
	/** `FetchStarted` entries by query name, oldest first, until their span starts. */
	const fetches = new Map<string, Array<MessageLog.FetchStarted>>()
	const recent = makeRecentMessages(20)
	let inner: Tracer.Tracer | undefined

	const issuedKey = (session: string, seq: number, index: number) => `${session}:${seq}:${index}`

	const issue = (session: string, seq: number, message: string, commands: ReadonlyArray<unknown>): void => {
		Arr.forEach(commands, (command, index) => {
			const name = commandName(command)
			if (name === undefined) return
			commandNames.add(name)
			issued.set(issuedKey(session, seq, index), { message, args: commandArgs(command) })
		})
		// A run that never logs its end (a disposed app) must not keep its entry forever.
		const overflow = issued.size - MAX_ISSUED
		if (overflow > 0)
			Arr.forEach(Arr.take(Array.from(issued.keys()), overflow), (key) => issued.delete(key))
	}

	const takeIssued = (entry: { readonly session: string; readonly issued: MessageLog.Issued }) => {
		const key = issuedKey(entry.session, entry.issued.seq, entry.issued.index)
		const command = issued.get(key)
		issued.delete(key)
		return command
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
			this.hasChildren = true
		}

		/** What the runtime's `CommandStarted` entry adds: the issuing message and the args. */
		describe(command: IssuedCommand): void {
			this.real.attribute("maple.effect_ui.message", command.message)
			const args = options.scrubArgs(command.args)
			Arr.forEach(Rec.keys(args), (key) => this.real.attribute(`${ARG_PREFIX}${key}`, args[key]))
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
			runs.delete(this.real.spanId)
			// UI work that called nothing traced: never ended, so never exported.
			const isUiOnly =
				this.role === "command" &&
				!this.hasChildren &&
				isQuiet(exit) &&
				!options.keepCommands.has(this.real.name)
			// A navigation's child still stops holding it open.
			if (isUiOnly) return discardSpan(this.real)
			this.real.end(endTime, exit)
		}
	}

	const startSpan = (tracer: Tracer.Tracer, spanOptions: SpanOptions): Tracer.Span => {
		if (Option.isSome(spanOptions.parent) && spanOptions.parent.value instanceof EffectUiSpan)
			spanOptions.parent.value.childStarted()
		if (queryNames.has(spanOptions.name)) {
			const span = new EffectUiSpan(tracer.span(spanOptions), "query")
			const fetch = takeFetch(spanOptions.name)
			if (fetch !== undefined) {
				span.attribute("maple.effect_ui.query.restart", fetch.restart)
				if (fetch.page !== undefined) span.attribute("maple.effect_ui.query.page", fetch.page)
			}
			return span
		}
		if (!commandNames.has(spanOptions.name)) return tracer.span(spanOptions)
		const span = new EffectUiSpan(tracer.span(spanOptions), "command")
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
		if (entry.issued !== undefined) takeIssued({ session: entry.session, issued: entry.issued })
		// An instance stopped on purpose (unmount, switch) did not fail.
		if (Cause.hasInterruptsOnly(entry.cause)) return
		const message = entry.update === undefined ? undefined : messageTag(entry.update.message)
		options.captureException(Cause.squash(entry.cause), {
			name: "effect_ui.failure",
			attributes: {
				"maple.exception.source": "effect_ui.failure",
				"maple.effect_ui.failed_in": entry.in,
				"maple.effect_ui.component": componentName(entry),
				"maple.effect_ui.path": scrubPath(entry.path),
				"maple.effect_ui.recent_messages": recent.read(),
				...(entry.name === undefined ? undefined : { "maple.effect_ui.failed_name": entry.name }),
				...(message === undefined ? undefined : { "maple.effect_ui.message": message }),
			},
		})
	}

	const record = (entry: MessageLog.Entry): void => {
		switch (entry._tag) {
			case "Mounted":
				return issue(entry.session, entry.seq, "init", entry.commands)
			case "Update": {
				const tag = messageTag(entry.message)
				recent.push(tag)
				return issue(entry.session, entry.seq, tag, entry.commands)
			}
			case "CommandStarted": {
				const command = takeIssued(entry)
				const span = runs.get(entry.spanId)
				if (command !== undefined && span !== undefined) span.describe(command)
				return
			}
			case "CommandEnded":
			case "CommandInterrupted":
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
		const startTime = endTime - BigInt(Math.round(slow.duration * 1_000_000))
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
