import { Array as Arr, Number as Num, Option, Schema, String as Str } from "effect"

const NotFoundCandidateSchema = Schema.Struct({
	href: Schema.String,
	title: Schema.String,
	section: Schema.String,
})
export type NotFoundCandidate = typeof NotFoundCandidateSchema.Type

const decodeJsonArray = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
const decodeCandidate = Schema.decodeUnknownOption(NotFoundCandidateSchema)

/** Decodes the prerendered route catalog embedded in `404.astro`, dropping any malformed item. */
export const parseNotFoundCandidates = (raw: string): ReadonlyArray<NotFoundCandidate> =>
	Option.match(decodeJsonArray(raw), {
		onNone: () => [],
		onSome: (items) => Arr.flatMap(items, (item) => Option.toArray(decodeCandidate(item))),
	})

const STOP_TOKENS: ReadonlySet<string> = new Set([
	"a",
	"an",
	"and",
	"by",
	"for",
	"from",
	"how",
	"in",
	"index",
	"is",
	"of",
	"on",
	"or",
	"the",
	"to",
	"with",
])

const SECTION_PREFIXES: ReadonlySet<string> = new Set([
	"alternatives",
	"blog",
	"changelog",
	"compare",
	"customers",
	"docs",
	"features",
	"glossary",
	"guides",
	"integrations",
	"use-cases",
])

const cleanPath = (pathname: string): string => {
	const lowered = Str.toLowerCase(Str.trim(pathname))
	const withoutLocale = Str.replace(/^\/(?:en|ja|ko)(?=\/|$)/, "")(lowered)
	const withoutExt = Str.replace(/\.(?:md|html?)$/, "")(withoutLocale)
	return Str.replace(/\/+$/, "")(withoutExt)
}

const tokenize = (text: string): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.filter(
			Str.split(/[^a-z0-9]+/)(Str.toLowerCase(text)),
			(token) => token.length >= 2 && !STOP_TOKENS.has(token),
		),
	)

const editDistance = (a: string, b: string): number => {
	const prev = Array.from({ length: Num.increment(b.length) }, (_, j) => j)
	for (let i = 1; i <= a.length; i = Num.increment(i)) {
		let diag = prev[0] ?? 0
		prev[0] = i
		for (let j = 1; j <= b.length; j = Num.increment(j)) {
			const above = prev[j] ?? 0
			const left = prev[Num.decrement(j)] ?? 0
			prev[j] = Num.ReducerMin.combineAll([
				Num.increment(above),
				Num.increment(left),
				Num.sum(diag, a[Num.decrement(i)] === b[Num.decrement(j)] ? 0 : 1),
			])
			diag = above
		}
	}
	return prev[b.length] ?? 0
}

const tokenScore = (queryToken: string, candidateToken: string): number => {
	if (queryToken === candidateToken) return 3
	if (
		queryToken.length >= 3 &&
		candidateToken.length >= 3 &&
		(Str.startsWith(queryToken)(candidateToken) || Str.startsWith(candidateToken)(queryToken))
	) {
		return 2
	}
	const maxLen = Num.ReducerMax.combine(queryToken.length, candidateToken.length)
	if (maxLen < 4 || Math.abs(Num.subtract(queryToken.length, candidateToken.length)) > 2) return 0
	const maxEdits = maxLen >= 7 ? 2 : 1
	return editDistance(queryToken, candidateToken) <= maxEdits ? 1.5 : 0
}

/**
 * Ranks existing site routes closest to a missing pathname so `404.astro` can
 * suggest real recovery links without false positives on random paths.
 */
export const suggestNotFoundRoutes = (
	pathname: string,
	candidates: ReadonlyArray<NotFoundCandidate>,
	limit = 3,
): ReadonlyArray<NotFoundCandidate> => {
	const normalized = cleanPath(pathname)
	const segments = Arr.filter(Str.split("/")(normalized), Str.isNonEmpty)
	if (segments.length === 0) return []

	const firstSegment = segments[0] ?? ""
	const preferredPrefix = SECTION_PREFIXES.has(firstSegment) ? `/${firstSegment}` : undefined
	const queryTokens = Arr.filter(
		tokenize(normalized),
		(token) => token !== firstSegment || !SECTION_PREFIXES.has(token),
	)
	const effectiveTokens = queryTokens.length > 0 ? queryTokens : tokenize(normalized)
	if (effectiveTokens.length === 0) return []

	const scored: Array<{ readonly candidate: NotFoundCandidate; readonly score: number }> = []
	for (const candidate of candidates) {
		const href = cleanPath(candidate.href)
		if (href === "" || href === normalized) continue
		const hrefSegments = Arr.filter(Str.split("/")(href), Str.isNonEmpty)
		const leafTokens = tokenize(hrefSegments.at(-1) ?? "")
		const pathTokens = tokenize(href)
		const titleTokens = tokenize(candidate.title)
		const allTokens = Arr.dedupe([...pathTokens, ...titleTokens])
		if (allTokens.length === 0) continue

		let contentScore = 0
		for (const q of effectiveTokens) {
			let best = 0
			for (const t of allTokens) {
				const s = tokenScore(q, t)
				if (s > best) best = s
			}
			if (best > 0 && Arr.some(leafTokens, (t) => tokenScore(q, t) >= 2)) {
				best = Num.sum(best, 1)
			}
			contentScore = Num.sum(contentScore, best)
		}

		if (contentScore < 1.5) continue
		const sectionBonus =
			preferredPrefix !== undefined && Str.startsWith(`${preferredPrefix}/`)(`${href}/`) ? 0.75 : 0
		scored.push({ candidate, score: Num.sum(contentScore, sectionBonus) })
	}

	return Arr.map(
		scored
			.sort((a, b) => {
				if (b.score !== a.score) return Num.subtract(b.score, a.score)
				if (a.candidate.href.length !== b.candidate.href.length) {
					return Num.subtract(a.candidate.href.length, b.candidate.href.length)
				}
				return Str.localeCompare(b.candidate.href)(a.candidate.href)
			})
			.slice(0, limit),
		(entry) => entry.candidate,
	)
}
