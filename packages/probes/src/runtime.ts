import { trace, type Span } from "@opentelemetry/api"
import { performance } from "node:perf_hooks"

// One stable slot per instrumented function for the lifetime of the loaded module.
// Never recycle a slot. Previously loaded code could otherwise observe a later installation.
type Begin = (...args: readonly unknown[]) => (() => void) | undefined
export const hooks: Array<Begin | undefined> = []

export interface Activation {
	readonly revision: number
	readonly target: string
	readonly span_name?: string
	readonly parameter: string
	readonly expiresAt: number
	readonly maxEvents: number
}

export type Snapshot = Activation | { readonly revision: number; readonly target: null }

const MAX_DURATION_MS = 600_000
const MAX_EVENTS = 100

// Defense in depth for accidental allowlist entries. Names cannot establish
// that a value is safe to export, so the application's allowlist still applies.
const credential =
	/password|passwd|passphrase|passcode|pwd|token|secret|credential|apikey|accesskey|privatekey|authorization|cookie|sessionid|bearer|jwt|privkey|(?:ingest|signing|encryption|master|license)key|signature|connectionstring|securitycode/
const personal =
	/email|phone|firstname|lastname|fullname|address|dateofbirth|socialsecurity|creditcard|cardnumber|cvv|iban/
// Too short to match inside a longer name: "pin" would block "shipping".
const sensitiveWord = /^(?:auth|hmac|pem|sid|mnemonic|passport|otp|totp|mfa|pin|cvc|dob|dsn)$/i
export function sensitiveParameter(name: string) {
	const key = name.replace(/[_$]/g, "").toLowerCase()
	if (credential.test(key) || personal.test(key)) return true
	// Preserve word boundaries so the end of "class" and start of "Number" cannot form "ssn".
	const words = name.replace(/([a-z])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3_$2$4").split(/[_$0-9]+/)
	return words.some((word) => /^ssn|ssn$/i.test(word) || sensitiveWord.test(word)) || key === "ssn"
}

// BOUNDARY: untrusted JSON read from the configuration endpoint.
function isSnapshot(input: unknown): input is Snapshot {
	if (
		!input ||
		typeof input !== "object" ||
		!("revision" in input) ||
		typeof input.revision !== "number" ||
		!Number.isSafeInteger(input.revision) ||
		input.revision < 0 ||
		!("target" in input)
	)
		return false
	if (input.target === null) return true
	return (
		typeof input.target === "string" &&
		(!("span_name" in input) || typeof input.span_name === "string") &&
		"parameter" in input &&
		typeof input.parameter === "string" &&
		"expiresAt" in input &&
		typeof input.expiresAt === "number" &&
		Number.isSafeInteger(input.expiresAt) &&
		"maxEvents" in input &&
		typeof input.maxEvents === "number" &&
		Number.isInteger(input.maxEvents) &&
		input.maxEvents > 0 &&
		input.maxEvents <= MAX_EVENTS
	)
}

// BOUNDARY: a parameter of the host application. Never inspect or stringify an object.
function scalar(value: unknown): string | number | boolean | undefined {
	if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value
	if (typeof value === "string" && value.length <= 128) return value
	return undefined
}

export type SpanReader = (expectedName?: string) =>
	| {
			addEvent(name: string, attributes: Record<string, string | number | boolean>): void
	  }
	| undefined

function recordingSpan(expectedName?: string): Span | undefined {
	const span = trace.getActiveSpan()
	if (!span?.isRecording()) return
	if (expectedName !== undefined && (!("name" in span) || span.name !== expectedName)) return
	return span
}

export interface CaptureOptions {
	/** Only an explicit true permits this scalar to be exported to a retained trace. */
	readonly allowValue: (candidate: {
		readonly target: string
		readonly parameter: string
		readonly value: string | number | boolean
	}) => boolean
}

export interface Binding {
	readonly spanName?: string
	readonly slot: number
	readonly parameters: readonly string[]
}

export function controller(
	bindings: ReadonlyMap<string, Binding>,
	bound: Pick<ReadonlySet<number>, "has">,
	options: CaptureOptions,
	readSpan: SpanReader = recordingSpan,
) {
	const allowValue = options?.allowValue
	let revision = -1
	let observedRevision: number | undefined
	let current: number | undefined
	let armed: Begin | undefined
	let missing = false
	let timer: NodeJS.Timeout | undefined
	let closed = false

	function stop() {
		// Two bundled runtimes share slots: never clear a hook the other one armed.
		if (current !== undefined && hooks[current] === armed) hooks[current] = undefined
		current = undefined
		clearTimeout(timer)
	}

	// BOUNDARY: snapshot from a remote configuration source.
	function apply(input: unknown) {
		if (closed || !isSnapshot(input)) return "invalid"
		// A bundle can load a target's module after the poll that armed it.
		const arrived = missing && input.target !== null && bindings.has(input.target)
		if (input.revision < revision || (input.revision === revision && !arrived)) return "stale"
		revision = input.revision
		missing = false
		stop()
		// Reject replay and disarm the old capture even when this activation
		// arrived too late. Keep reporting the last accepted revision.
		const remaining = input.target === null ? 0 : Math.min(input.expiresAt - Date.now(), MAX_DURATION_MS)
		if (input.target !== null && remaining <= 0) return "invalid"
		observedRevision = revision
		if (input.target === null) return "stopped"

		const { target, parameter, expiresAt, maxEvents } = input
		const binding = bindings.get(target)
		missing = !binding
		const index = binding?.parameters.indexOf(parameter) ?? -1
		if (
			typeof allowValue !== "function" ||
			!binding ||
			index < 0 ||
			sensitiveParameter(parameter) ||
			(input.span_name !== undefined && input.span_name !== binding.spanName)
		)
			return "unavailable"
		// A slow host clock cannot extend the monotonic deadline past ten minutes.
		const deadline = performance.now() + remaining
		const activeRevision = revision
		const valid = () =>
			current === binding.slot &&
			revision === activeRevision &&
			Date.now() < expiresAt &&
			performance.now() < deadline
		let budget = maxEvents
		current = binding.slot
		timer = setTimeout(stop, remaining).unref()
		armed = (...args) => {
			if (!valid() || budget === 0) return
			const value = scalar(args[index])
			if (value === undefined) return
			let span
			try {
				span = readSpan(binding.spanName)
				if (!span || allowValue({ target, parameter, value }) !== true) return
			} catch {
				// A faulty tracer or policy must never break the application call.
				return
			}
			budget--
			if (budget === 0) hooks[binding.slot] = undefined
			const start = performance.now()
			return () => {
				if (!valid()) return
				try {
					span.addEvent("maple.probe", {
						"maple.probe.target": target,
						"maple.probe.revision": activeRevision,
						"maple.probe.duration_ms": performance.now() - start,
						[`maple.probe.arg.${parameter}`]: value,
					})
				} catch {
					// A failing reporter must not replace a return value or application exception.
				}
			}
		}
		hooks[current] = armed
		return bound.has(binding.slot) ? "active" : "pending"
	}

	return {
		apply,
		/** End the current capture, keeping its revision. */
		disarm: stop,
		manifest: () => ({
			revision: closed ? undefined : observedRevision,
			targets: [...bindings].map(([target, site]) => ({
				target,
				parameters: [...site.parameters],
				bound: bound.has(site.slot),
				...(site.spanName ? { span_name: site.spanName } : undefined),
			})),
		}),
		close() {
			closed = true
			stop()
		},
	}
}
