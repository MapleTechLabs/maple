/**
 * Secrets and personal data a pull request hands to telemetry, found without a model: added lines
 * that put a sensitive name or a recognizable value into a span attribute, a span event or a log.
 * What a name cannot show (a whole object, a message built from input) is the reviewer's to find.
 */
import { PrReviewFinding, type PrReviewSeverity, type PullRequestFile } from "@maple/domain/http"
import { SEVERITY_RANK } from "../findings"
import {
	type DiffLine,
	isCommentLine,
	isLogCall,
	isRuntimeSource,
	parsePatch,
	SPAN_CALL,
	STRING_LITERAL,
} from "./diff"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

export type PrivacyKind = "secret" | "government_id" | "payment" | "contact" | "network" | "payload"

type Sink = "log" | "attribute" | "event"

/** Calls that put a value on a span, a span event or a log record's attributes. */
const ATTRIBUTE_SINK =
	/(?:setAttributes?|set_attributes?|annotateCurrentSpan|annotateSpans|annotateLogs|setTag|set_tag|\battributes\s*[:=]|\battribute\.(?:String|Int|Int64|Bool|Float64|StringSlice)\s*\(|\bzap\.(?:String|Any|Stringer|Reflect)\s*\(|\bslog\.(?:String|Any|Group)\s*\(|#\[instrument\(|\bfields\()/
const EVENT_SINK = /(?:addEvent|add_event)\s*\(/
/** Log calls `isLogCall` does not know: Rust's tracing macros, Go loggers, logrus fields. */
const MORE_LOGS =
	/(?:\b(?:info|warn|error|debug|trace|event)!\s*\(|\blogger\.(?:log|exception|critical|fatal)\s*\(|\blog\.(?:Info|Warn|Error|Debug|Printf|Println|Fatalf?)\s*\(|\bWithFields?\s*\()/

/** A line that passes the value through a redaction or a one-way transform first. */
const TRANSFORMED_LINE =
	/\b(?:redact\w*|mask\w*|hash\w*|sha(?:1|256|512)\w*|digest|anonymi[sz]e\w*|obfuscat\w*|scrub\w*|truncate\w*|Redacted\.make)\s*\(/i

/**
 * A value cut to a short prefix (`token.slice(0, 12)`), too short to use. Judged per entry like any
 * derived value: its comma is blanked first so the entry is not split, and its neighbours are still read.
 */
const SHORT_PREFIX = /(\.(?:slice|substring|substr)\(\s*0\s*),(\s*(?:[1-9]|1[0-6])\s*\))/g
const blankPrefixCommas = Str.replace(SHORT_PREFIX, "$1 $2")

/** Words before the match that make a name about the value, not the value: `hashedPassword`, `hasToken`. */
const NOT_THE_VALUE = new Set([
	"hash",
	"hashed",
	"encrypted",
	"masked",
	"redacted",
	"sanitized",
	"anonymized",
	"obfuscated",
	"truncated",
	"has",
	"is",
	"should",
	"can",
	"max",
	"min",
	"num",
	"total",
])

/**
 * Words that may follow the match and still name the value itself: `token.value`, `email_address`.
 * Any other word after it names something about the value (`tokenCount`, `auth.token.iss`,
 * `api_key_network.asn`, `widgetCredentialAction`), so the name is only flagged when the sensitive
 * word ends it or only these follow.
 */
const VALUE_WORDS = new Set([
	"value",
	"raw",
	"plain",
	"plaintext",
	"str",
	"string",
	"text",
	"header",
	"address",
	"number",
	"body",
	"data",
	// The parts of a postal address still locate a person (`shipping_address_line1`).
	"line1",
	"line2",
	"line3",
	"street",
	"city",
	"zip",
	"postcode",
])

/** A value word, or its plural (`phone_numbers`, `email_addresses`). */
const isValueWord = (word: string): boolean =>
	VALUE_WORDS.has(word) ||
	VALUE_WORDS.has(Str.slice(0, -1)(word)) ||
	VALUE_WORDS.has(Str.slice(0, -2)(word))

/** Single words, matched whole: `token` but not `tokens` (`gen_ai.usage.output_tokens`). */
const WORDS = new Map<string, PrivacyKind>([
	["password", "secret"],
	["passwd", "secret"],
	["passphrase", "secret"],
	["secret", "secret"],
	["token", "secret"],
	["credential", "secret"],
	["credentials", "secret"],
	["authorization", "secret"],
	["cookie", "secret"],
	["cookies", "secret"],
	["bearer", "secret"],
	["ssn", "government_id"],
	["passport", "government_id"],
	["cvv", "payment"],
	["cvc", "payment"],
	["iban", "payment"],
	["email", "contact"],
	["phone", "contact"],
	["surname", "contact"],
	["dob", "contact"],
	["birthday", "contact"],
	["birthdate", "contact"],
	["ip", "network"],
])

/** Two or three adjacent words, squashed: `api_key`, `privateKey`, `x-forwarded-for`. */
const COMPOUNDS = new Map<string, PrivacyKind>([
	["apikey", "secret"],
	["privatekey", "secret"],
	["secretkey", "secret"],
	["accesskey", "secret"],
	["signingkey", "secret"],
	["clientsecret", "secret"],
	["accesstoken", "secret"],
	["refreshtoken", "secret"],
	["sessiontoken", "secret"],
	["idtoken", "secret"],
	["setcookie", "secret"],
	["authheader", "secret"],
	["socialsecurity", "government_id"],
	["taxid", "government_id"],
	["nationalid", "government_id"],
	["driverslicense", "government_id"],
	["driverlicense", "government_id"],
	["creditcard", "payment"],
	["cardnumber", "payment"],
	["accountnumber", "payment"],
	["routingnumber", "payment"],
	["bankaccount", "payment"],
	["firstname", "contact"],
	["lastname", "contact"],
	["fullname", "contact"],
	["legalname", "contact"],
	["phonenumber", "contact"],
	["dateofbirth", "contact"],
	["streetaddress", "contact"],
	["homeaddress", "contact"],
	["billingaddress", "contact"],
	["shippingaddress", "contact"],
	["postalcode", "contact"],
	["zipcode", "contact"],
	["ipaddress", "network"],
	["remoteaddr", "network"],
	["clientip", "network"],
	["xforwardedfor", "network"],
	["xrealip", "network"],
])

/** Owners whose name, email or address is not a person's: `repoFullName`, `support.email`. */
const NOT_A_PERSON = new Set([
	"repo",
	"repository",
	"project",
	"org",
	"organization",
	"package",
	"service",
	"file",
	"branch",
	"team",
	"workspace",
	"app",
	"metric",
	"table",
	"host",
	"model",
	"vcs",
	"git",
	"commit",
	"job",
	"dataset",
	"bucket",
	"image",
	"container",
	"queue",
	"topic",
	"sender",
	"support",
	"noreply",
	"system",
])

/** Containers whose whole contents are whatever the caller sent. */
const PAYLOAD_WORDS = new Set(["body", "rawbody", "headers"])

/** A name's words: split on separators and camelCase, lowercased. */
const wordsOf = (name: string): ReadonlyArray<string> =>
	Arr.filter(
		Str.split(/[^a-z0-9]+/)(
			Str.toLowerCase(
				Str.replace(
					/([A-Z]+)([A-Z][a-z])/g,
					"$1 $2",
				)(Str.replace(/([a-z0-9])([A-Z])/g, "$1 $2")(name)),
			),
		),
		(word) => word.length > 0,
	)

/**
 * The sensitive word or compound that ends furthest right in a name, the longest on a tie, and the
 * words it spans. The rightmost is the one the name is about: `tokenResponse.access_token` is an
 * access token, `auth.token.iss` is not a token.
 */
const lastMatch = (words: ReadonlyArray<string>) => {
	let best: { readonly kind: PrivacyKind; readonly start: number; readonly end: number } | undefined
	const consider = (kind: PrivacyKind | undefined, start: number, end: number) => {
		if (
			kind !== undefined &&
			(best === undefined || end > best.end || (end === best.end && start < best.start))
		)
			best = { kind, start, end }
	}
	for (let start = 0; start < words.length; start = Num.increment(start)) {
		for (const span of [3, 2])
			if (Num.sum(start, span) <= words.length)
				consider(
					COMPOUNDS.get(Arr.join(words.slice(start, Num.sum(start, span)), "")),
					start,
					Num.sum(start, span),
				)
		consider(WORDS.get(words[start] ?? ""), start, Num.increment(start))
	}
	return best
}

/**
 * What a key or an expression (`{ chain: true }`, which alone can be a whole payload) names. A
 * word after the match that is not part of the value (`token.count`) or a non-person owner before
 * contact data (`repo.fullName`) makes it not sensitive.
 */
export const classifyName = (
	name: string,
	options: { readonly chain?: boolean } = {},
): PrivacyKind | undefined => {
	const words = wordsOf(name)
	const last = words.at(-1)
	if (last === undefined || Arr.some(words, (word) => NOT_THE_VALUE.has(word))) return undefined
	const match = lastMatch(words)
	if (match === undefined)
		return options.chain === true && words.length > 1 && PAYLOAD_WORDS.has(last) ? "payload" : undefined
	if (!Arr.every(words.slice(match.end), isValueWord)) return undefined
	if (match.kind === "contact" && Arr.some(words.slice(0, match.start), (word) => NOT_A_PERSON.has(word)))
		return undefined
	return match.kind
}

/** Values recognizable by their shape alone, wherever a telemetry call carries them. */
const VALUE_PATTERNS: ReadonlyArray<{
	readonly kind: PrivacyKind
	readonly label: string
	readonly pattern: RegExp
}> = [
	{ kind: "secret", label: "a JSON web token", pattern: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/ },
	{ kind: "secret", label: "a private key", pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
	{
		kind: "secret",
		label: "an API key",
		pattern: /\b(?:sk_live_\w{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|xox[abpr]-[\w-]{10,})/,
	},
	{ kind: "government_id", label: "a social security number", pattern: /\b\d{3}-\d{2}-\d{4}\b/ },
]

const CARD_CANDIDATE = /\b(?:\d[ -]?){13,19}\b/g
/** Card networks' leading digits, so a long numeric id is not read as a card. */
const CARD_ISSUER = /^(?:4|5[1-5]|2[2-7]|3[47]|6011|65)/

const luhn = (digits: string): boolean =>
	Num.remainder(
		Arr.reduce(Array.from(digits).reverse(), 0, (sum, char, i) => {
			const doubled = Num.multiply(Number(char), Num.remainder(i, 2) === 1 ? 2 : 1)
			return Num.sum(sum, doubled > 9 ? Num.subtract(doubled, 9) : doubled)
		}),
		10,
	) === 0

const hasCardNumber = (text: string): boolean =>
	Arr.some([...Str.matchAll(CARD_CANDIDATE)(text)], (match) => {
		const digits = Str.replace(/\D/g, "")(match[0])
		return digits.length >= 13 && digits.length <= 19 && CARD_ISSUER.test(digits) && luhn(digits)
	})

const INTERPOLATION = /\$\{([^}]*)\}/g
const PY_INTERPOLATION = /\{([^{}]*)\}/g
const IDENTIFIER_CHAIN = /[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*/g
/** `req.headers["x-api-key"]`: blanking literals would drop the key, so it is read on the raw line. */
const BRACKET_ACCESS = /([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\[["']([\w.-]+)["']\]/g
/** A literal short and spaceless enough to be an attribute key or a header name. */
const KEY_LITERAL = /^[A-Za-z_][\w.-]{1,63}$/
/** Longer lines are generated or minified code, and are not scanned. */
const MAX_LINE_CHARS = 1000

interface LineLiteral {
	readonly value: string
	readonly offset: number
	/** An object key (`"k": v`), or a call's first argument followed by its value (`set("k", v)`). */
	readonly key: "object" | "argument" | undefined
}

const matchCount = (pattern: RegExp, text: string): number =>
	Option.match(Str.match(pattern)(text), { onNone: () => 0, onSome: (found) => found.length })

/**
 * A line's string literals, and its code with each literal blanked to spaces of the same length,
 * interpolations (`${a}`, a Python f-string's `{a}`) left in place, so offsets match the line.
 */
const blankLiterals = (text: string) => {
	const literals: Array<LineLiteral> = []
	const interpolations: Array<readonly [number, number]> = []
	// @effect-diagnostics-next-line preferEffectString:off -- the replacer reads the match offset, which replaceWith drops
	const code = text.replace(
		STRING_LITERAL,
		(whole: string, quote: string, value: string, offset: number) => {
			const before = Str.slice(Num.ReducerMax.combine(0, Num.subtract(offset, 200)), offset)(text)
			const after = Str.slice(
				Num.sum(offset, whole.length),
				Num.sum(Num.sum(offset, whole.length), 4),
			)(text)
			// A key leads its value: `"k": v`, `set("k", v)`, Go's `slog.Info("msg", "k", v)`, or a
			// key alone on its line inside a call opened above.
			const key = SPAN_CALL.test(before)
				? undefined
				: /^\s*:/.test(after)
					? "object"
					: /(?:\(|,|^)\s*$/.test(before) && /^\s*,/.test(after)
						? "argument"
						: undefined
			literals.push({ value, offset, key })
			const pattern =
				quote === "`"
					? INTERPOLATION
					: /\b[rRbB]?[fF][rRbB]?$/.test(before)
						? PY_INTERPOLATION
						: undefined
			// Per UTF-16 unit, so offsets into `code` stay those of the source.
			const blank = Array.from({ length: whole.length }, () => " ")
			for (const match of pattern === undefined ? [] : Str.matchAll(pattern)(value)) {
				const inner = match[1] ?? ""
				const at = Num.sum(
					Num.sum(1, match.index ?? 0),
					Option.getOrElse(Str.indexOf(inner)(match[0]), () => -1),
				)
				blank.splice(
					at,
					inner.length,
					...Array.from({ length: inner.length }, (_, i) => inner[i] ?? ""),
				)
				interpolations.push([Num.sum(offset, at), Num.sum(Num.sum(offset, at), inner.length)])
			}
			return Arr.join(blank, "")
		},
	)
	return { literals, code, interpolations }
}

/** The comma-separated entries of a line's code, as `[start, end)` offsets. */
const segmentsOf = (code: string): ReadonlyArray<readonly [number, number]> => {
	const bounds = [-1, ...Arr.map([...Str.matchAll(/,/g)(code)], (match) => match.index ?? 0), code.length]
	return Arr.map(bounds.slice(1), (end, i) => [Num.increment(bounds[i] ?? -1), end] as const)
}

/**
 * An entry whose recorded value is derived, not the data: a comparison, a negation, a presence
 * check, a length, or a constant (`hasToken: token !== undefined`, `"cache": "hit"`).
 */
/**
 * A short prefix that is the entry's whole value (no operator before it, so `password + id.slice(0, 8)`
 * is not one). Only safe for a long secret: a prefix of a short value can be all of it.
 */
const SHORT_PREFIX_VALUE =
	/(?<!(?:[+*/%|&^~-]|\?(?!\.)).*)(?:^|(?<=[\w$])\(|:)\s*[\w$.?]+\.(?:slice|substring|substr)\(\s*0\s+(?:[1-9]|1[0-6])\s*\)[)}\];\s]*$/

/** Secrets far longer than any exempt prefix: a key, token or secret, not a password or a PIN. */
const prefixSafe = (kind: PrivacyKind, name: string) =>
	kind === "secret" &&
	!Arr.some(wordsOf(name), (word) => /^(?:pass(?:word|wd|phrase|code)|pin)$/.test(word))

const DERIVED_VALUE =
	/(?:[!=]==?|\bOption\.is(?:Some|None)\b|\.(?:length|size)\b|\bBoolean\(|\btypeof\b|(?:^|[(:])\s*!\s*[\w$]|(?:^|[(:])\s*(?:true|false|nil|-?\d+(?:\.\d+)?)[)}\];\s]*$|(?:^|[(:])\s*(["'])[^"'`$]*\1[)}\];\s]*$)/

/** Calls that hand their argument on unchanged, so what goes in still reaches the sink. */
const PASS_THROUGH =
	/^(?:JSON\.stringify|String|inspect|util\.inspect|format|util\.format|Redacted\.value|Option\.getOr\w+|encodeURIComponent|decodeURIComponent)$/

/** Identifier chains used as values or keys, with their offsets: `user.email`, not `sendEmail(`. */
const chainsOf = (code: string): ReadonlyArray<{ readonly chain: string; readonly offset: number }> =>
	Arr.map(
		Arr.filter([...Str.matchAll(IDENTIFIER_CHAIN)(code)], (match) => {
			const at = match.index ?? 0
			const after = Str.slice(
				Num.sum(at, match[0].length),
				Num.sum(Num.sum(at, match[0].length), 8),
			)(code)
			if (/^\s*\(/.test(after)) return /(?:^|\.)get[A-Z]\w*$/.test(match[0])
			// One indexed entry (`headers["x-github-event"]`), not the whole container.
			if (/^\s*\[/.test(after)) return false
			// An argument to a function that derives something from it (`fingerprintSql(body)`).
			const callee = /([\w$.]+)\(\s*$/.exec(
				Str.slice(Num.ReducerMax.combine(0, Num.subtract(at, 200)), at)(code),
			)?.[1]
			return callee === undefined || sinkIn(`${callee}(`) !== undefined || PASS_THROUGH.test(callee)
		}),
		(match) => ({ chain: match[0], offset: match.index ?? 0 }),
	)

const sinkIn = (text: string): Sink | undefined =>
	isLogCall(text) || MORE_LOGS.test(text)
		? "log"
		: EVENT_SINK.test(text)
			? "event"
			: ATTRIBUTE_SINK.test(text)
				? "attribute"
				: undefined

/** The telemetry call a line is in: its own, or one opened above it in the same hunk. */
const sinkOf = (lines: ReadonlyArray<DiffLine>, index: number): Sink | undefined => {
	const line = lines[index]
	if (line === undefined) return undefined
	const direct = sinkIn(line.text)
	if (direct !== undefined) return direct
	let depth = 0
	for (
		let i = Num.decrement(index);
		i >= Num.ReducerMax.combine(0, Num.subtract(index, 8));
		i = Num.decrement(i)
	) {
		const above = lines[i]
		if (above === undefined || above.hunk !== line.hunk || above.text.length > MAX_LINE_CHARS)
			return undefined
		if (above.kind === "del") continue
		const opened = blankLiterals(above.text).code
		depth = Num.sum(depth, Num.subtract(matchCount(/[({[]/g, opened), matchCount(/[)}\]]/g, opened)))
		if (depth > 0) return sinkIn(above.text)
	}
	return undefined
}

/** A hit: what the line exposes, how to name it in a title, and where it goes. */
export interface PrivacyHit {
	readonly kind: PrivacyKind
	readonly subject: string
	readonly sink: Sink
	/** The value itself was recognized (a JWT, a card number), not only a name that suggests it. */
	readonly byValue: boolean
}

const KIND_RANK = {
	secret: 0,
	government_id: 1,
	payment: 2,
	contact: 3,
	payload: 4,
	network: 5,
} as const satisfies Record<PrivacyKind, number>

/** What one added line hands to telemetry that it should not; at most one hit per line. */
export const privacyHitAt = (lines: ReadonlyArray<DiffLine>, index: number): PrivacyHit | undefined => {
	const line = lines[index]
	if (line === undefined || line.kind !== "add" || line.text.length > MAX_LINE_CHARS) return undefined
	if (isCommentLine(line.text) || TRANSFORMED_LINE.test(line.text)) return undefined
	// Same length as the line, so every offset below reads either.
	const text = blankPrefixCommas(line.text)
	const { literals, code, interpolations } = blankLiterals(text)
	const sink = sinkOf(lines, index)
	if (sink === undefined) return undefined
	for (const { kind, label, pattern } of VALUE_PATTERNS) {
		if (Arr.some(literals, (literal) => pattern.test(literal.value)))
			return { kind, subject: label, sink, byValue: true }
	}
	if (Arr.some(literals, (literal) => hasCardNumber(literal.value)))
		return { kind: "payment", subject: "a card number", sink, byValue: true }

	// Each comma-separated entry is judged on its own value: `{ email: user.email, ok: true }`.
	const segments = segmentsOf(code)
	// Keys and interpolations are blanked first: `set("k", v)` does not read its key as a constant,
	// and each `${...}` is judged on its own below.
	const blanked: ReadonlyArray<readonly [number, number]> = [
		...Arr.map(
			Arr.filter(literals, (literal) => literal.key !== undefined),
			(literal) => [literal.offset, Num.sum(Num.sum(literal.offset, literal.value.length), 2)] as const,
		),
		...interpolations,
	]
	const values = Arr.reduce(
		blanked,
		text,
		(acc, [start, end]) =>
			`${Str.slice(0, start)(acc)}${Str.repeat(Num.subtract(end, start))(" ")}${Str.slice(end)(acc)}`,
	)
	const segmentText = (start: number, end: number) => Str.trim(Str.slice(start, end)(values))
	const derived = Arr.map(segments, ([start, end]) => DERIVED_VALUE.test(segmentText(start, end)))
	const shortPrefix = Arr.map(segments, ([start, end]) => SHORT_PREFIX_VALUE.test(segmentText(start, end)))
	const segmentAt = (offset: number) =>
		Option.getOrElse(
			Arr.findFirstIndex(segments, ([start, end]) => offset >= start && offset <= end),
			() => -1,
		)
	/** Whether the value at `offset` is derived; `prefixOk` also accepts a short prefix of it. */
	const isDerived = (offset: number, prefixOk: boolean, valueFollows = false) => {
		const within = Arr.findFirst(interpolations, ([start, end]) => offset >= start && offset < end)
		if (Option.isSome(within)) {
			const inner = Str.trim(Str.slice(within.value[0], within.value[1])(text))
			return DERIVED_VALUE.test(inner) || (prefixOk && SHORT_PREFIX_VALUE.test(inner))
		}
		const at = segmentAt(offset)
		const derivedAt = (i: number) => derived[i] === true || (prefixOk && shortPrefix[i] === true)
		return derivedAt(at) || (valueFollows && derivedAt(Num.increment(at)))
	}

	const named: Array<{ readonly kind: PrivacyKind; readonly subject: string; readonly offset: number }> = []
	for (const literal of literals) {
		if (literal.key === undefined || !KEY_LITERAL.test(literal.value)) continue
		const kind = classifyName(literal.value)
		if (
			kind !== undefined &&
			!isDerived(literal.offset, prefixSafe(kind, literal.value), literal.key === "argument")
		)
			named.push({ kind, subject: `\`${literal.value}\``, offset: literal.offset })
	}
	for (const match of Str.matchAll(BRACKET_ACCESS)(text)) {
		const name = `${match[1]}.${match[2]}`
		const kind = classifyName(name, { chain: true })
		if (kind !== undefined && !isDerived(match.index ?? 0, prefixSafe(kind, name)))
			named.push({ kind, subject: `\`${match[0]}\``, offset: match.index ?? 0 })
	}
	for (const { chain, offset } of chainsOf(code)) {
		const kind = classifyName(chain, { chain: true })
		if (kind !== undefined && !isDerived(offset, prefixSafe(kind, chain)))
			named.push({ kind, subject: `\`${chain}\``, offset })
	}
	// A key naming a non-person owner (`vcs.repository.full_name`) speaks for its own entry, and for
	// the value entry after it in `set("k", v)`; never for other entries on the line.
	const ownerLiterals = Arr.filter(
		literals,
		(literal) =>
			literal.key !== undefined && Arr.some(wordsOf(literal.value), (word) => NOT_A_PERSON.has(word)),
	)
	const ownerSegments = new Set(
		Arr.flatMap(ownerLiterals, (literal) => {
			const at = segmentAt(literal.offset)
			return literal.key === "argument" ? [at, Num.increment(at)] : [at]
		}),
	)
	const [worst] = Arr.filter(
		named,
		(hit) => hit.kind !== "contact" || !ownerSegments.has(segmentAt(hit.offset)),
	).sort((a, b) => Num.subtract(KIND_RANK[a.kind], KIND_RANK[b.kind]))
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(worst), (worst) => ({
			kind: worst.kind,
			subject: worst.subject,
			sink,
			byValue: false,
		})),
	)
}

const SEVERITY = {
	secret: "critical",
	government_id: "critical",
	payment: "critical",
	contact: "warn",
	payload: "warn",
	network: "info",
} as const satisfies Record<PrivacyKind, PrReviewSeverity>

/**
 * A name alone is a guess (`auth.token.iss` reads like a token), so it is at most a warning; only a
 * recognized value is critical. Prod, 2026-11: most name-only critical findings were dismissed or
 * renamed around.
 */
const severityOf = (hit: PrivacyHit): PrReviewSeverity =>
	hit.byValue || SEVERITY_RANK[SEVERITY[hit.kind]] <= SEVERITY_RANK.warn ? SEVERITY[hit.kind] : "warn"

const TITLE = {
	secret: "Credential",
	government_id: "Government id",
	payment: "Payment data",
	contact: "Personal data",
	payload: "Whole request payload",
	network: "Client IP address",
} as const satisfies Record<PrivacyKind, string>

const SINK_LABEL = {
	log: "a log",
	attribute: "a span attribute",
	event: "a span event",
} as const satisfies Record<Sink, string>

/** The scan's titles end in the sink, which is how a stored finding is known to be the scan's. */
const SCAN_TITLE = / written to a (?:log|span attribute|span event)$/

const WHY = {
	secret: "Anyone who can read the organization's telemetry can read it, for the whole retention window. Drop it, or record only whether it is set, and rotate any value already sent.",
	government_id:
		"Regulated identifiers must not leave the system of record, and telemetry is neither access-controlled nor erasable per person. Drop it and record an internal reference instead.",
	payment:
		"Card and bank data in telemetry puts the telemetry pipeline in scope for PCI DSS. Drop it; the last four digits or a payment id are enough to debug with.",
	contact:
		"Telemetry is retained and readable by the whole workspace, outside the user database's access controls, so a deletion request cannot reach it. Record a stable id such as `user.id`, or a hash if you need to correlate.",
	payload:
		"A whole body or header set carries whatever the caller sent, including credentials, cookies and personal data. Record the fields you need by name.",
	network:
		"An IP address is personal data under GDPR. Record it only where the retention policy covers it, or drop the last octet.",
} as const satisfies Record<PrivacyKind, string>

/** Source in a language with a telemetry SDK. */
const SCANNED_SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|cs|php|scala|exs?)$/i
/** Tooling and generated code: a script's output reaches a terminal, a migration's strings are SQL. */
const NOT_SCANNED = /(^|\/)(?:scripts?|bin|tools|generated|migrations)\//

/** Most scan findings one review files, so a sweeping refactor cannot bury the reviewer's own. */
const MAX_PRIVACY_FINDINGS = 10

const otherLines = (lines: ReadonlyArray<number>) =>
	lines.length === 0
		? ""
		: ` Also on ${lines.length === 1 ? "line" : "lines"} ${Arr.join(Arr.map(lines.slice(0, 5), String), ", ")}${lines.length > 5 ? ` and ${Num.subtract(lines.length, 5)} more` : ""}.`

const scannedFile = (file: PullRequestFile) =>
	file.patch !== null &&
	isRuntimeSource(file.path) &&
	SCANNED_SOURCE.test(file.path) &&
	!NOT_SCANNED.test(file.path)

/**
 * Every added line where the scan recognized a credential's value (a critical hit), one entry per
 * line: the evidence a reviewer's critical on that line needs, which a grouped finding's one anchor
 * cannot carry for each line.
 */
export const privacyValueLines = (
	files: ReadonlyArray<PullRequestFile>,
): ReadonlyArray<{ readonly path: string; readonly line: number }> =>
	Arr.flatMap(Arr.filter(files, scannedFile), (file: PullRequestFile) => {
		const lines = parsePatch(file.patch)
		return Arr.flatMap(lines, (line, index) => {
			const hit = privacyHitAt(lines, index)
			return hit !== undefined && severityOf(hit) === "critical"
				? [{ path: file.path, line: line.newLine }]
				: []
		})
	})

/** The diff's privacy findings: one per file and kind of data, on its first line, naming the others. */
export const privacyFindings = (files: ReadonlyArray<PullRequestFile>): ReadonlyArray<PrReviewFinding> =>
	Arr.flatMap(Arr.filter(files, scannedFile), (file: PullRequestFile) => {
		const lines = parsePatch(file.patch)
		const byKind = new Map<
			PrivacyKind,
			{ hit: PrivacyHit; readonly lines: Array<number>; severity: PrReviewSeverity; anchor: number }
		>()
		Arr.forEach(lines, (line, index) => {
			const hit = privacyHitAt(lines, index)
			if (hit === undefined) return
			const seen = byKind.get(hit.kind)
			if (seen === undefined)
				byKind.set(hit.kind, {
					hit,
					lines: [line.newLine],
					severity: severityOf(hit),
					anchor: line.newLine,
				})
			else {
				seen.lines.push(line.newLine)
				// A recognized value on any line of the kind makes the one finding as severe as it,
				// anchored on that line so the severity sits where the value is.
				if (SEVERITY_RANK[severityOf(hit)] > SEVERITY_RANK[seen.severity]) {
					seen.severity = severityOf(hit)
					seen.hit = hit
					seen.anchor = line.newLine
				}
			}
		})
		return Arr.map(
			[...byKind.values()],
			({ hit, severity, lines: hitLines, anchor }) =>
				new PrReviewFinding({
					path: file.path,
					line: anchor,
					category: "security",
					checkId: "PII-01",
					severity,
					title: `${TITLE[hit.kind]} ${hit.subject} written to ${SINK_LABEL[hit.sink]}`,
					body: `${WHY[hit.kind]}${otherLines(Arr.filter(hitLines, (n) => n !== anchor))}`,
				}),
		)
	})
		.sort((a, b) => Num.subtract(SEVERITY_RANK[b.severity], SEVERITY_RANK[a.severity]))
		.slice(0, MAX_PRIVACY_FINDINGS)

/** Whether a finding is one this scan filed, by its check id and the shape of its title. */
export const isPrivacyScanFinding = (finding: { readonly checkId?: string; readonly title: string }) =>
	finding.checkId === "PII-01" && SCAN_TITLE.test(finding.title)

/**
 * The scan's findings the reviewer did not file itself: a reviewer finding with a privacy check id
 * on the same lines says it in its own words, with the context the scan lacks.
 */
export const withoutReviewerOverlap = (
	scanned: ReadonlyArray<PrReviewFinding>,
	reviewer: ReadonlyArray<PrReviewFinding>,
): ReadonlyArray<PrReviewFinding> =>
	Arr.filter(
		scanned,
		(finding) =>
			!Arr.some(
				reviewer,
				(own) =>
					own.checkId !== undefined &&
					Str.startsWith("PII-")(own.checkId) &&
					own.path === finding.path &&
					finding.line >= own.line &&
					finding.line <= (own.endLine ?? own.line),
			),
	)
