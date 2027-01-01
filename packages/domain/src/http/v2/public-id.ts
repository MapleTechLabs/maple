import {
	Number as Num,
	BigInt as Big,
	Effect,
	Option,
	Schema,
	SchemaAST,
	SchemaGetter,
	SchemaIssue,
	Array as Arr,
	String as Str,
} from "effect"

/**
 * Stripe-style prefixed public object IDs for the v2 API.
 *
 * Wire format: `<prefix>_<base58 body>` (e.g. `key_4CzLmR1pTx…`). The body is
 * a base58 encoding of the *internal* ID with a 1-byte mode header:
 *
 * - mode 0x01 — the internal ID is a UUID; the body is its 16 raw bytes
 * - mode 0x02 — the internal ID is a free-form string; the body is its UTF-8 bytes
 *
 * The codec lives entirely at the API boundary: handlers and services keep
 * using internal IDs (raw UUIDs / branded strings), and no DB migration is
 * needed. Encoding is deterministic and reversible.
 *
 * Clerk-issued IDs (`org_…`, `user_…`) are already prefixed public IDs and are
 * passed through as-is — they must NOT be wrapped with this codec.
 */

/** Registry of v2 public-ID prefixes — single source of truth. */
export const PublicIdPrefixes = {
	apiKey: "key",
	dashboard: "dash",
	dashboardVersion: "dbv",
	dashboardShare: "dshr",
	dashboardTemplate: "dtpl",
	alertRule: "alrt",
	alertDestination: "dest",
	alertIncident: "inc",
	escalationChain: "esc",
	alertFlow: "aflow",
	alertFlowRun: "afrun",
	oncallSchedule: "onc",
	oncallOverride: "ovr",
	alertSilence: "sil",
	alertMaintenanceWindow: "mw",
	actor: "actor",
	auditLogEntry: "alog",
	errorIssue: "iss",
	errorIncident: "einc",
	investigation: "inv",
	anomalyIncident: "anom",
	scrapeTarget: "scrp",
	uptimeMonitor: "upm",
	slo: "slo",
	statusPage: "stp",
	statusPageComponent: "stc",
	statusPageIncident: "sti",
	statusPageIncidentUpdate: "stu",
	recommendation: "rec",
	ingestKey: "ingk",
	source: "src",
	attributeMapping: "amap",
	ingestRule: "irule",
	sessionReplay: "srep",
	mobileDevice: "mdev",
	chatWorkspace: "chatw",
	agentFeedback: "afb",
	gcpConnector: "gcpc",
	awsConnection: "awsc",
	mcpConnection: "mcpc",
	deviceCredential: "dcred",
	dataSource: "dsrc",
	sourceMap: "smap",
	deployment: "depl",
	migration: "mig",
	migrationItem: "migi",
	/** Synthetic identity for logs, which have no native OTel record id. */
	log: "log",
	/** Reserved for the future events/webhooks system. */
	event: "evt",
	webhookEndpoint: "we",
} as const

export type PublicIdPrefix = (typeof PublicIdPrefixes)[keyof typeof PublicIdPrefixes]

// Bitcoin base58 alphabet (no 0/O/I/l).
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
const ALPHABET_MAP = new Map(Arr.map(Array.from(ALPHABET), (char, index) => [char, index]))

const base58Encode = (bytes: Uint8Array): string => {
	let zeros = 0
	while (zeros < bytes.length && bytes[zeros] === 0) zeros = Num.increment(zeros)

	const digits: number[] = []
	for (let i = zeros; i < bytes.length; i = Num.increment(i)) {
		let carry = bytes[i] ?? 0
		for (let j = 0; j < digits.length; j = Num.increment(j)) {
			carry = Num.sum(carry, (digits[j] ?? 0) << 8)
			digits[j] = Num.remainder(carry, 58)
			carry = Num.divideUnsafe(carry, 58) | 0
		}
		while (carry > 0) {
			digits.push(Num.remainder(carry, 58))
			carry = Num.divideUnsafe(carry, 58) | 0
		}
	}

	let out = Str.repeat(zeros)("1")
	// Every digit is already `% 58`, so the `""` fallback never applies.
	for (let i = Num.decrement(digits.length); i >= 0; i = Num.decrement(i))
		out = `${out}${Option.getOrElse(Str.charAt(ALPHABET, digits[i] ?? 0), () => "")}`
	return out
}

const BASE58_CHUNK_SIZE = 9
const BASE58_CHUNK_RADIX = 58n ** BigInt(BASE58_CHUNK_SIZE)

const base58Decode = (input: string): Uint8Array | null => {
	if (input.length === 0) return new Uint8Array(0)

	let zeros = 0
	while (zeros < input.length && input[zeros] === "1") zeros = Num.increment(zeros)

	let acc = 0n
	for (let i = zeros; i < input.length; i = Num.sum(i, BASE58_CHUNK_SIZE)) {
		const end = Num.ReducerMin.combine(Num.sum(i, BASE58_CHUNK_SIZE), input.length)
		let chunk = 0
		for (let k = i; k < end; k = Num.increment(k)) {
			const value = ALPHABET_MAP.get(Option.getOrElse(Str.charAt(input, k), () => ""))
			if (value === undefined) return null
			chunk = Num.sum(Num.multiply(chunk, 58), value)
		}
		const len = Num.subtract(end, i)
		const radix = len === BASE58_CHUNK_SIZE ? BASE58_CHUNK_RADIX : 58n ** BigInt(len)
		acc = Big.sum(Big.multiply(acc, radix), BigInt(chunk))
	}

	if (acc === 0n) return new Uint8Array(zeros)

	const hex = acc.toString(16)
	const padded = Num.remainder(hex.length, 2) === 1 ? `0${hex}` : hex
	const byteLen = Num.divideUnsafe(padded.length, 2)
	const out = new Uint8Array(Num.sum(zeros, byteLen))
	for (let i = 0; i < byteLen; i = Num.increment(i)) {
		out[Num.sum(zeros, i)] = Number.parseInt(
			Str.slice(Num.multiply(i, 2), Num.sum(Num.multiply(i, 2), 2))(padded),
			16,
		)
	}
	return out
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const MODE_UUID = 0x01
const MODE_UTF8 = 0x02

const uuidToBytes = (uuid: string): Uint8Array => {
	const hex = Str.replaceAll("-", "")(uuid)
	const bytes = new Uint8Array(16)
	for (let i = 0; i < 16; i = Num.increment(i))
		bytes[i] = Number.parseInt(Str.slice(Num.multiply(i, 2), Num.sum(Num.multiply(i, 2), 2))(hex), 16)
	return bytes
}

const bytesToUuid = (bytes: Uint8Array): string => {
	let hex = ""
	for (const byte of bytes) hex = `${hex}${Str.padStart(2, "0")(byte.toString(16))}`
	return `${Str.slice(0, 8)(hex)}-${Str.slice(8, 12)(hex)}-${Str.slice(12, 16)(hex)}-${Str.slice(16, 20)(hex)}-${Str.slice(20)(hex)}`
}

/** Encode an internal ID (raw UUID or free-form string) as a `<prefix>_…` public ID. */
export const encodePublicId = (prefix: PublicIdPrefix, internalId: string): string => {
	const isUuid = UUID_RE.test(internalId)
	const idBytes = isUuid ? uuidToBytes(Str.toLowerCase(internalId)) : new TextEncoder().encode(internalId)
	const bytes = new Uint8Array(Num.sum(1, idBytes.length))
	bytes[0] = isUuid ? MODE_UUID : MODE_UTF8
	bytes.set(idBytes, 1)
	return `${prefix}_${base58Encode(bytes)}`
}

/**
 * Upper bound on the base58 body length accepted by `decodePublicId`.
 * Covers UUIDs (~24 chars), composite log IDs, and long client-supplied
 * free-form IDs (such as stored session replay IDs up to ~1.5 KB UTF-8) while
 * still rejecting arbitrarily large untrusted payloads before decoding.
 */
export const MAX_PUBLIC_ID_BODY_LENGTH = 2048

/** Decode a `<prefix>_…` public ID back to its internal ID. Returns null on any mismatch. */
export const decodePublicId = (prefix: PublicIdPrefix, publicId: string): string | null => {
	if (!Str.startsWith(`${prefix}_`)(publicId)) return null
	const body = Str.slice(Num.increment(prefix.length))(publicId)
	if (body.length === 0 || body.length > MAX_PUBLIC_ID_BODY_LENGTH) return null

	const bytes = base58Decode(body)
	if (bytes === null || bytes.length < 2) return null

	const mode = bytes[0]
	const idBytes = bytes.subarray(1)
	if (mode === MODE_UUID) {
		if (idBytes.length !== 16) return null
		return bytesToUuid(idBytes)
	}
	if (mode === MODE_UTF8) {
		// `fatal` makes the decoder throw on an invalid sequence rather than
		// silently emitting U+FFFD, which would turn a corrupt ID into a
		// plausible-looking one.
		return Option.getOrNull(
			Option.liftThrowable(() => new TextDecoder("utf-8", { fatal: true }).decode(idBytes))(),
		)
	}
	return null
}

/**
 * Schema codec: wire `<prefix>_…` public ID ⇄ internal branded ID schema.
 *
 * Decoding a malformed or wrong-prefix ID fails schema decode, which the v2
 * error middleware surfaces as an `invalid_request_error`.
 */
export const PublicId = <S extends Schema.Codec<unknown, string>>(prefix: PublicIdPrefix, internal: S) => {
	const example = encodePublicId(prefix, "018f2b3c-4d5e-6f70-8192-a3b4c5d6e7f8")
	return (
		// Annotate the *encoded* base string: the OpenAPI schema renders the wire
		// form, and annotations on the transformation node above are dropped in the
		// encoded projection — so `description`/`examples`/`format` must live here to
		// surface in `/v2/docs`. Metadata only; decoding/encoding is unchanged.
		Schema.String.annotate({
			title: "Public ID",
			description: `Opaque, prefixed public object ID (e.g. \`${example}\`). A reversible base58 encoding of the internal ID — treat it as an opaque string.`,
			examples: [example],
			format: "maple.public_id",
		})
			.pipe(
				Schema.decodeTo(Schema.String, {
					decode: SchemaGetter.transformEffect((publicId: string) => {
						// A raw UUID is the internal id itself, which MCP tools and older clients hold.
						const internalId =
							decodePublicId(prefix, publicId) ??
							(UUID_RE.test(publicId) ? Str.toLowerCase(publicId) : null)
						return internalId === null
							? Effect.fail(
									new SchemaIssue.InvalidValue(
										{
											message: `Invalid ID: expected an ID with prefix "${prefix}_" or a UUID`,
										},
										publicId,
									),
								)
							: Effect.succeed(internalId)
					}),
					encode: SchemaGetter.transform((internalId: string) =>
						encodePublicId(prefix, internalId),
					),
				}),
				Schema.decodeTo(internal),
			)
			.annotate({ title: `Public ID (${prefix}_…)` })
			.pipe(
				Schema.annotateEncoded({
					identifier: SchemaAST.resolveIdentifier(internal.ast),
				}),
			)
	)
}
