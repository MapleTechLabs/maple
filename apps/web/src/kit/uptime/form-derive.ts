import {
	UPTIME_DEFAULT_TIMEOUT_MS,
	UPTIME_MULTISTEP_DEFAULT_TIMEOUT_MS,
	type V2UptimeMonitorConfig,
} from "@maple/domain/http/v2"
import { parseHeartbeatCron } from "@maple/domain/uptime"
import { Number as Num, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import type { UptimeMonitor } from "./derive"
import { type AssertionDraft, type Form, emptyForm } from "./form"

// The form's checks, its wire payload, and the form an existing monitor opens as.

const isWhole = (value: string) => /^\d+$/u.test(Str.trim(value))

const whole = (value: string) => Number.parseInt(Str.trim(value), 10)

const isHttpUrl = (value: string) => {
	const trimmed = Str.trim(value)
	return /^https?:\/\/\S+$/u.test(trimmed) && URL.canParse(trimmed)
}

/** `api.acme.dev/health` from a URL, the default name of an HTTP check. */
export const nameFromUrl = (url: string): string => {
	const bare = Str.replace(/^https?:\/\//u, "")(Str.trim(url))
	return Str.replace(/\/$/u, "")(Str.replace(/[?#].*$/u, "")(bare))
}

/** The name a check takes until one is typed; a heartbeat has no target to name it after. */
export const defaultName = (form: Form): string => {
	switch (form.kind) {
		case "http":
			return nameFromUrl(form.url)
		case "tcp":
			return Str.trim(form.host) === ""
				? ""
				: Str.trim(form.port) === ""
					? Str.trim(form.host)
					: `${Str.trim(form.host)}:${Str.trim(form.port)}`
		case "dns":
			return Str.trim(form.hostname) === "" ? "" : `${form.recordType} ${Str.trim(form.hostname)}`
		case "multistep":
		case "heartbeat":
			return form.name
	}
}

// Obvious private targets, refused here with the server's sentences; the server stays authoritative.
const BLOCKED_NAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"])

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal"]

const PRIVATE_V4 = [
	/^0\./u,
	/^10\./u,
	/^127\./u,
	/^169\.254\./u,
	/^192\.168\./u,
	/^172\.(1[6-9]|2\d|3[01])\./u,
	/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u,
]

const PRIVATE_V6 = [/^::1?$/u, /^f[cd][0-9a-f]{0,2}:/u, /^fe[89ab][0-9a-f]?:/u, /^::ffff:/u]

const isIpLiteral = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/u.test(host) || Str.includes(":")(host)

/** True for a loopback, private, link-local or metadata host, by name or literal address. */
export const isPrivateHost = (raw: string): boolean => {
	const host = Str.replace(/\.$/u, "")(Str.replace(/^\[|\]$/gu, "")(Str.toLowerCase(Str.trim(raw))))
	if (BLOCKED_NAMES.has(host) || Arr.some(BLOCKED_SUFFIXES, (suffix) => Str.endsWith(suffix)(host)))
		return true
	if (Str.includes(":")(host)) return Arr.some(PRIVATE_V6, (pattern) => pattern.test(host))
	// Only a literal address: `10.example.com` is a public name.
	return isIpLiteral(host) && Arr.some(PRIVATE_V4, (pattern) => pattern.test(host))
}

const urlHostOf = (url: string): string | null =>
	URL.canParse(Str.trim(url)) ? new URL(Str.trim(url)).hostname : null

const hostIssue = (host: string): ReadonlyArray<string> =>
	Str.trim(host) !== "" && isPrivateHost(host)
		? [
				isIpLiteral(Str.replace(/^\[|\]$/gu, "")(Str.trim(host)))
					? `Host '${Str.trim(host)}' is not allowed (loopback, private, or metadata range)`
					: `URL host '${Str.trim(host)}' is not allowed (loopback, private, or metadata range)`,
			]
		: []

const STATUS_PATTERN = /^([1-5]xx|[1-5]\d\d)$/u

const assertionIssue = (row: AssertionDraft): string | null => {
	switch (row.type) {
		case "status":
			return STATUS_PATTERN.test(Str.trim(row.value))
				? null
				: "A status check needs a class like 2xx or a code like 204."
		case "latency":
			// The wire value is an Int: a huge digit run would serialize as null and fail the save.
			return isWhole(row.value) && whole(row.value) > 0 && Number.isSafeInteger(whole(row.value))
				? null
				: "A response time check needs a whole number of milliseconds."
		case "body":
			return Str.trim(row.value) === "" ? "A body check needs the text to look for." : null
		case "json_path":
			return Str.trim(row.target) === ""
				? "A JSON path check needs a path like $.status."
				: row.op === "equals" && Str.trim(row.value) === ""
					? "A JSON path check needs the value to compare with."
					: null
		case "header":
			return Str.trim(row.target) === ""
				? "A header check needs the header name."
				: row.op !== "exists" && Str.trim(row.value) === ""
					? "A header check needs the value to compare with."
					: null
	}
}

const EVERY_SECONDS = { seconds: 1, minutes: 60, hours: 3600 } as const

const everySeconds = (form: Form): number =>
	isWhole(form.everyValue)
		? Num.multiply(whole(form.everyValue), EVERY_SECONDS[form.everyUnit])
		: Number.NaN

export const graceSeconds = (form: Form): number =>
	isWhole(form.graceValue)
		? Num.multiply(whole(form.graceValue), EVERY_SECONDS[form.graceUnit])
		: Number.NaN

const MAX_GRACE_SECONDS = 86_400

/** What still blocks the save, one plain sentence each. */
/** A header line `parseHeaders` would skip, said out loud so the monitor is not saved without it. */
const headerLineIssues = (text: string): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(
			Arr.map(Str.split("\n")(text), (line) => Str.trim(line)),
			(line) =>
				line !== "" &&
				Option.match(Str.indexOf(":")(line), {
					onNone: () => true,
					onSome: (at) => Str.trim(Str.slice(0, at)(line)) === "",
				}),
		),
		(line) => `Header line '${line}' needs a name and a colon, like Authorization: Bearer token.`,
	)

/** A multi-step check's timeout covers its whole run, so it may be longer than one request's. */
const maxTimeoutMs = (form: Form): number => (form.kind === "multistep" ? 60000 : 30000)

export const formIssues = (form: Form): ReadonlyArray<string> => {
	const add = (condition: boolean, issue: string): ReadonlyArray<string> => (condition ? [issue] : [])
	const kindIssues: ReadonlyArray<string> = (() => {
		switch (form.kind) {
			case "http":
				return [
					...add(Str.trim(form.url) === "", "Add the URL to check."),
					...add(
						Str.trim(form.url) !== "" && !isHttpUrl(form.url),
						"The URL must start with http:// or https://.",
					),
					...(() => {
						const host = urlHostOf(form.url)
						return host !== null && isPrivateHost(host)
							? [`URL host '${host}' is not allowed (loopback, private, or metadata range)`]
							: []
					})(),
					...headerLineIssues(form.headers),
					...new Set(
						Arr.flatMap(form.assertions, (row) =>
							Option.toArray(Option.fromNullishOr(assertionIssue(row))),
						),
					),
				]
			case "tcp":
				return [
					...add(Str.trim(form.host) === "", "Add the host to connect to."),
					...hostIssue(form.host),
					...add(
						!isWhole(form.port) || whole(form.port) < 1 || whole(form.port) > 65535,
						"The port must be a whole number from 1 to 65535.",
					),
				]
			case "dns":
				return [
					...add(Str.trim(form.hostname) === "", "Add the hostname to resolve."),
					...hostIssue(form.hostname),
				]
			case "multistep":
				return add(
					(form.multistep?.steps.length ?? 0) === 0,
					"A multi-step check needs at least one step.",
				)
			case "heartbeat":
				return form.scheduleMode === "interval"
					? add(!(everySeconds(form) >= 60), "Heartbeats expect a ping at most once a minute.")
					: Str.trim(form.cronExpression) === ""
						? ["Add the cron expression of the job."]
						: add(
								Option.isNone(
									parseHeartbeatCron(Str.trim(form.cronExpression), form.cronTimezone),
								),
								`'${Str.trim(form.cronExpression)}' in ${form.cronTimezone} is not a valid cron schedule`,
							)
		}
	})()
	const checkIssues =
		form.kind === "heartbeat"
			? add(
					!(graceSeconds(form) >= 0 && graceSeconds(form) <= MAX_GRACE_SECONDS),
					"The grace period must be 0 to 24 hours.",
				)
			: [
					...add(
						!isWhole(form.failuresToDown) ||
							whole(form.failuresToDown) < 1 ||
							whole(form.failuresToDown) > 10,
						"Down after must be 1 to 10 failed checks.",
					),
					...add(
						!isWhole(form.timeoutMs) ||
							whole(form.timeoutMs) < 1000 ||
							whole(form.timeoutMs) > maxTimeoutMs(form),
						`The timeout must be 1000 to ${maxTimeoutMs(form)} ms.`,
					),
				]
	return [...add(Str.trim(form.name) === "", "Add a name."), ...kindIssues, ...checkIssues]
}

/** `Name: value` lines as a header record; lines without a colon are skipped. */
const parseHeaders = (text: string): Readonly<Record<string, string>> =>
	Rec.fromEntries(
		Arr.flatMap(Str.split("\n")(text), (line) =>
			Option.match(Str.indexOf(":")(line), {
				onNone: (): ReadonlyArray<readonly [string, string]> => [],
				onSome: (index) => {
					const name = Str.trim(Str.slice(0, index)(line))
					return name === "" ? [] : [[name, Str.trim(Str.slice(Num.increment(index))(line))]]
				},
			}),
		),
	)

const assertionToWire = (row: AssertionDraft) => {
	switch (row.type) {
		case "status":
			return { type: "status", op: row.op, value: Str.trim(row.value) }
		case "latency":
			return { type: "latency", under_ms: whole(row.value) }
		case "body":
			return { type: "body", op: row.op, value: Str.trim(row.value) }
		case "json_path":
			return row.op === "exists"
				? { type: "json_path", path: Str.trim(row.target), op: "exists" }
				: { type: "json_path", path: Str.trim(row.target), op: row.op, value: row.value }
		case "header":
			return row.op === "exists"
				? { type: "header", name: Str.trim(row.target), op: "exists" }
				: {
						type: "header",
						name: Str.trim(row.target),
						op: row.op,
						value: row.op === "contains" ? Str.trim(row.value) : row.value,
					}
	}
}

/** The wire config, as plain data the Command validates before sending. */
export const wireConfig = (form: Form): Readonly<Record<string, unknown>> => {
	const timeout = { timeout_ms: whole(form.timeoutMs) }
	switch (form.kind) {
		case "http":
			return {
				type: "http",
				url: Str.trim(form.url),
				method: form.method,
				headers: parseHeaders(form.headers),
				...(form.method === "POST" && form.body !== "" ? { body: form.body } : undefined),
				assertions: Arr.map(form.assertions, assertionToWire),
				...timeout,
			}
		case "tcp":
			return { type: "tcp", host: Str.trim(form.host), port: whole(form.port), ...timeout }
		case "dns":
			return {
				type: "dns",
				hostname: Str.trim(form.hostname),
				record_type: form.recordType,
				...(Str.trim(form.expected) === "" ? undefined : { expected: Str.trim(form.expected) }),
				...timeout,
			}
		case "multistep":
			return { ...(form.multistep ?? { type: "multistep", steps: [] }), ...timeout }
		case "heartbeat":
			return {
				type: "heartbeat",
				schedule:
					form.scheduleMode === "interval"
						? { type: "interval", seconds: everySeconds(form) }
						: {
								type: "cron",
								expression: Str.trim(form.cronExpression),
								timezone: form.cronTimezone,
							},
				grace_seconds: graceSeconds(form),
			}
	}
}

/** The create payload; an edit sends the same fields minus `kind`. */
export const wirePayload = (form: Form, isEdit: boolean): Readonly<Record<string, unknown>> => ({
	name: Str.trim(form.name),
	...(isEdit ? undefined : { kind: form.kind }),
	config: wireConfig(form),
	...(form.kind === "heartbeat"
		? undefined
		: { interval_seconds: form.intervalSeconds, failures_to_down: whole(form.failuresToDown) }),
	service_name: form.serviceName === "" ? null : form.serviceName,
	destination_ids: form.destinationIds,
})

const assertionFromWire = (
	assertion: NonNullable<Extract<V2UptimeMonitorConfig, { type: "http" }>["assertions"]>[number],
	id: number,
): AssertionDraft => {
	switch (assertion.type) {
		case "status":
			return { id, type: "status", op: assertion.op, target: "", value: assertion.value }
		case "latency":
			return { id, type: "latency", op: "under", target: "", value: String(assertion.under_ms) }
		case "body":
			return { id, type: "body", op: assertion.op, target: "", value: assertion.value }
		case "json_path":
			return {
				id,
				type: "json_path",
				op: assertion.op,
				target: assertion.path,
				value: assertion.op === "exists" ? "" : assertion.value,
			}
		case "header":
			return {
				id,
				type: "header",
				op: assertion.op,
				target: assertion.name,
				value: assertion.op === "exists" ? "" : assertion.value,
			}
	}
}

/** The largest unit that divides a heartbeat interval evenly. */
const everyOf = (seconds: number): Pick<Form, "everyValue" | "everyUnit"> =>
	Num.remainder(seconds, 3600) === 0
		? { everyValue: String(Num.divideUnsafe(seconds, 3600)), everyUnit: "hours" }
		: Num.remainder(seconds, 60) === 0
			? { everyValue: String(Num.divideUnsafe(seconds, 60)), everyUnit: "minutes" }
			: { everyValue: String(seconds), everyUnit: "seconds" }

export const formFromMonitor = (monitor: UptimeMonitor): Form => {
	const base = emptyForm({
		kind: monitor.kind,
		name: monitor.name,
		isNameEdited: true,
		intervalSeconds: monitor.interval_seconds,
		failuresToDown: String(monitor.failures_to_down),
		serviceName: monitor.service_name ?? "",
		destinationIds: monitor.destination_ids,
	})
	const config = monitor.config
	switch (config.type) {
		case "http": {
			const assertions = Arr.map(config.assertions ?? [], (assertion, index) =>
				assertionFromWire(assertion, Num.increment(index)),
			)
			return {
				...base,
				method: config.method ?? "GET",
				url: config.url,
				headers: Arr.join(
					Arr.map(Rec.toEntries(config.headers ?? {}), ([name, value]) => `${name}: ${value}`),
					"\n",
				),
				body: config.body ?? "",
				assertions,
				nextAssertionId: Num.increment(assertions.length),
				timeoutMs: String(config.timeout_ms ?? UPTIME_DEFAULT_TIMEOUT_MS),
			}
		}
		case "tcp":
			return {
				...base,
				host: config.host,
				port: String(config.port),
				timeoutMs: String(config.timeout_ms ?? UPTIME_DEFAULT_TIMEOUT_MS),
			}
		case "dns":
			return {
				...base,
				hostname: config.hostname,
				recordType: config.record_type,
				expected: config.expected ?? "",
				timeoutMs: String(config.timeout_ms ?? UPTIME_DEFAULT_TIMEOUT_MS),
			}
		case "multistep":
			return {
				...base,
				multistep: config,
				timeoutMs: String(config.timeout_ms ?? UPTIME_MULTISTEP_DEFAULT_TIMEOUT_MS),
			}
		case "heartbeat":
			return {
				...base,
				...(Num.remainder(config.grace_seconds, 60) === 0
					? { graceValue: String(Num.divideUnsafe(config.grace_seconds, 60)), graceUnit: "minutes" }
					: { graceValue: String(config.grace_seconds), graceUnit: "seconds" }),
				...(config.schedule.type === "interval"
					? { scheduleMode: "interval", ...everyOf(config.schedule.seconds) }
					: {
							scheduleMode: "cron",
							cronExpression: config.schedule.expression,
							cronTimezone: config.schedule.timezone,
						}),
			}
	}
}
