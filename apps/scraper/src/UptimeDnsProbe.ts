import { Resolver } from "node:dns/promises"
import { isIP } from "node:net"
import {
	Number as Num,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Result,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import type { UptimeDnsConfig, UptimeDnsRecordType } from "@maple/domain/uptime"
import { isPrivateAddress, parseExternalUrl } from "@maple/safe-fetch"
import { errorCodeOf, failed, formatSeconds, type ProbeOutcome, succeeded } from "./UptimeProbe"

export type DnsProbeConfig = typeof UptimeDnsConfig.Type

export class DnsQueryError extends Schema.TaggedError<DnsQueryError>()("@maple/scraper/DnsQueryError", {
	message: Schema.String,
	/** The resolver's code: `ENOTFOUND` (NXDOMAIN), `ENODATA`, `ETIMEOUT`, `ESERVFAIL`... */
	code: Schema.NullOr(Schema.String),
}) {}

/** Answers as text: MX is the exchange, TXT its chunks joined. */
export type DnsLookup = (
	hostname: string,
	recordType: UptimeDnsRecordType,
	timeoutMs: number,
) => Effect.Effect<ReadonlyArray<string>, DnsQueryError>

const query = (resolver: Resolver, hostname: string, recordType: UptimeDnsRecordType) => {
	switch (recordType) {
		case "A":
			return resolver.resolve4(hostname)
		case "AAAA":
			return resolver.resolve6(hostname)
		case "CNAME":
			return resolver.resolveCname(hostname)
		case "NS":
			return resolver.resolveNs(hostname)
		case "MX":
			return resolver
				.resolveMx(hostname)
				.then((records) => Arr.map(records, (record) => record.exchange))
		case "TXT":
			return resolver
				.resolveTxt(hostname)
				.then((records) => Arr.map(records, (chunks) => Arr.join(chunks, "")))
	}
}

/** The system's configured nameservers, one try, cancelled on interruption. */
export const systemDnsLookup: DnsLookup = (hostname, recordType, timeoutMs) =>
	Effect.suspend(() => {
		const resolver = new Resolver({ timeout: timeoutMs, tries: 1 })
		return Effect.tryPromise({
			try: () => query(resolver, hostname, recordType),
			catch: (cause) =>
				new DnsQueryError({
					message: cause instanceof Error ? cause.message : String(cause),
					code: errorCodeOf(cause),
				}),
		}).pipe(Effect.onInterrupt(() => Effect.sync(() => resolver.cancel())))
	})

/** The resolver the DNS probe uses; the system one unless a test swaps it. */
export const DnsLookupService = Context.Reference<DnsLookup>("@maple/scraper/DnsLookup", {
	defaultValue: () => systemDnsLookup,
})

const NAME_TYPES: ReadonlySet<UptimeDnsRecordType> = new Set(["CNAME", "MX", "NS"])
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/u

/** `2001:DB8:0::1` and `2001:db8::1` are one address: compare the URL parser's canonical spelling. */
const canonicalIpv6 = (value: string): string => {
	const bare = Str.replace(/^\[|\]$/gu, "")(value)
	return URL.canParse(`http://[${bare}]/`) ? new URL(`http://[${bare}]/`).hostname : Str.toLowerCase(bare)
}

/** Addresses compare as addresses, names case-insensitively without the root dot, TXT exactly. */
const normalize = (recordType: UptimeDnsRecordType, value: string): string => {
	const trimmed = Str.trim(value)
	if (recordType === "A")
		return IPV4.test(trimmed)
			? Arr.join(
					Arr.map(Str.split(".")(trimmed), (octet) => String(Number(octet))),
					".",
				)
			: trimmed
	if (recordType === "AAAA") return canonicalIpv6(trimmed)
	if (!NAME_TYPES.has(recordType)) return trimmed
	const lower = Str.toLowerCase(trimmed)
	return Str.endsWith(".")(lower) ? Str.slice(0, -1)(lower) : lower
}

const describeQueryFailure = (config: DnsProbeConfig, error: DnsQueryError): string => {
	switch (error.code) {
		case "ENOTFOUND":
			return `${config.hostname} does not exist (NXDOMAIN)`
		case "ENODATA":
			return `${config.hostname} has no ${config.recordType} records`
		case "ETIMEOUT":
			return `DNS query timed out after ${formatSeconds(config.timeoutMs)}`
		default:
			return `DNS lookup for ${config.hostname} failed (${error.code ?? error.message})`
	}
}

const MAX_LISTED_ANSWERS = 3

const stripTrailingDots = (value: string): string => {
	let end = value.length
	while (end > 0 && value[Num.decrement(end)] === ".") end = Num.decrement(end)
	return Str.slice(0, end)(value)
}

/** Whether `configured` is an external host allowed to be queried at probe time. */
const isAllowedHostname = (configured: string): boolean => {
	const trimmed = Str.trim(configured)
	const host = /^\[.*\]$/u.test(trimmed) ? Str.slice(1, -1)(trimmed) : trimmed
	if (host.length === 0) return false
	if (isIP(host) !== 0) return !isPrivateAddress(host)
	return Result.isSuccess(parseExternalUrl(`http://${host}/`))
}

/** An answer that is public/external: no private or reserved address, no internal-only name. */
const isPublicAnswer = (recordType: UptimeDnsRecordType, answer: string): boolean => {
	const trimmed = Str.trim(answer)
	switch (recordType) {
		case "A":
		case "AAAA":
			return !isPrivateAddress(trimmed)
		case "TXT":
			return true
		case "MX": {
			// RFC 7505 null MX ("0 .") advertises "accepts no mail" via the root label, which is public.
			if (trimmed === "." || trimmed === "") return true
			const stripped = stripTrailingDots(trimmed)
			return stripped.length > 0 && Result.isSuccess(parseExternalUrl(`http://${stripped}/`))
		}
		case "CNAME":
		case "NS": {
			const stripped = stripTrailingDots(trimmed)
			return stripped.length > 0 && Result.isSuccess(parseExternalUrl(`http://${stripped}/`))
		}
	}
}

/** Format a DNS answer for human-readable mismatch messages (empty MX exchange displays as `.`). */
const formatAnswer = (recordType: UptimeDnsRecordType, answer: string): string =>
	recordType === "MX" && Str.trim(answer) === "" ? "." : answer

/** The mismatch sentence, quoting only public answers. */
const describeMismatch = (
	config: DnsProbeConfig,
	expected: string,
	answers: ReadonlyArray<string>,
): string => {
	const quotable = Arr.filter(answers, (answer) => isPublicAnswer(config.recordType, answer))
	if (quotable.length === 0) {
		const records = answers.length === 1 ? "record" : "records"
		return `${config.hostname} resolved to ${answers.length} ${config.recordType} ${records}, none matched ${expected}`
	}
	const listed = Arr.map(quotable.slice(0, MAX_LISTED_ANSWERS), (answer) =>
		formatAnswer(config.recordType, answer),
	)
	const unlisted = Num.subtract(answers.length, listed.length)
	const more = unlisted > 0 ? ` and ${unlisted} more` : ""
	return `${config.recordType} records for ${config.hostname} are ${Arr.join(listed, ", ")}${more}, expected ${expected}`
}

export interface UptimeDnsProbeApi {
	/** Query one record type. Up when it resolves and, with `expected`, any answer equals it. */
	readonly probe: (config: DnsProbeConfig) => Effect.Effect<ProbeOutcome>
}

export class UptimeDnsProbe extends Context.Service<UptimeDnsProbe, UptimeDnsProbeApi>()(
	"@maple/scraper/UptimeDnsProbe",
	{
		make: Effect.gen(function* () {
			const lookup = yield* DnsLookupService

			const probe = (config: DnsProbeConfig) =>
				Effect.gen(function* () {
					if (!isAllowedHostname(config.hostname)) {
						return failed(
							0,
							"ssrf_refused",
							`Refused to query: ${config.hostname} is a loopback, private, or reserved host`,
						)
					}
					const startedAt = yield* Clock.currentTimeMillis
					const result = yield* lookup(config.hostname, config.recordType, config.timeoutMs).pipe(
						Effect.timeout(Duration.millis(config.timeoutMs)),
						Effect.result,
					)
					const currentTimeMs = yield* Clock.currentTimeMillis
					const durationMs = Num.subtract(currentTimeMs, startedAt)
					if (Result.isFailure(result)) {
						const error = result.failure
						return error._tag === "TimeoutError" || error.code === "ETIMEOUT"
							? failed(
									durationMs,
									"timeout",
									`DNS query timed out after ${formatSeconds(config.timeoutMs)}`,
								)
							: failed(durationMs, "dns", describeQueryFailure(config, error))
					}
					const answers = result.success
					if (answers.length === 0) {
						return failed(
							durationMs,
							"dns",
							`${config.hostname} has no ${config.recordType} records`,
						)
					}
					if (config.expected === undefined) {
						// Private addresses and internal targets must fail even without `expected`,
						// otherwise an existence check could probe split-horizon VPC names.
						if (Arr.some(answers, (answer) => !isPublicAnswer(config.recordType, answer))) {
							return failed(
								durationMs,
								"ssrf_refused",
								`Refused: ${config.hostname} resolved to a loopback, private, or reserved ${NAME_TYPES.has(config.recordType) ? "target" : "address"}`,
							)
						}
						return succeeded(durationMs)
					}
					const expected = normalize(config.recordType, config.expected)
					// A private address or internal target never confirms a check, or a monitor could map internal names.
					const confirms = (answer: string) =>
						isPublicAnswer(config.recordType, answer) &&
						normalize(config.recordType, answer) === expected
					if (Arr.some(answers, confirms)) {
						return succeeded(durationMs)
					}
					return failed(durationMs, "assertion", describeMismatch(config, config.expected, answers))
				})

			return { probe } satisfies UptimeDnsProbeApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
