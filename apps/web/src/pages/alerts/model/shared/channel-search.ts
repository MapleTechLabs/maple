import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { indexOfFrom } from "@maple/strings"

/**
 * Ranking for the chat channel picker.
 *
 * The picker holds every channel a workspace has (tens of thousands is a real
 * shape), so search has to be both forgiving — people type `depaler` for
 * `deploy-alerts` — and cheap enough to run on every keystroke over the whole
 * list. Scoring is a single pass per channel with no allocation beyond the
 * lowercased name, and the caller renders only the top {@link CHANNEL_RESULT_LIMIT}.
 */

export interface RankableChannel {
	readonly name: string
	readonly is_member: boolean
}

export interface PickableChannel extends RankableChannel {
	readonly id: string
	readonly is_private: boolean
}

/** How many rows the picker renders. Beyond this the list is noise, not choice. */
export const CHANNEL_RESULT_LIMIT = 50

/**
 * Channel names are usually lowercase, but a platform may list display names
 * too, and users type `#` out of habit. Normalise both
 * sides the same way so neither can miss a match.
 */
const normalize = (value: string): string => Str.replace(/^#+/, "")(Str.toLowerCase(Str.trim(value)))

const isBoundary = (char: string): boolean => char === "-" || char === "_" || char === "." || char === " "

/**
 * Subsequence match: every query char appears in order. Returns a penalty
 * proportional to how scattered the match is (0 = contiguous), or `null` when
 * the chars don't all appear.
 */
const subsequencePenalty = (name: string, query: string): number | null => {
	let nameIndex = 0
	let gaps = 0
	let firstIndex = -1
	for (const char of query) {
		const found = indexOfFrom(name, char, nameIndex)
		if (found === -1) return null
		if (firstIndex === -1) firstIndex = found
		else gaps = Num.sum(gaps, Num.subtract(found, nameIndex))
		nameIndex = Num.increment(found)
	}
	return Num.sum(firstIndex, gaps)
}

/**
 * Score a channel name against a query. Higher is better; `null` means no match.
 *
 * The tiers are deliberately far apart so a weaker match can never outrank a
 * stronger one on length alone: exact > prefix > word-boundary prefix >
 * substring > subsequence. Within a tier, earlier and shorter wins.
 */
export const scoreChannelName = (name: string, query: string): number | null => {
	const haystack = normalize(name)
	const needle = normalize(query)
	if (needle.length === 0) return 0
	if (haystack === needle) return 10_000
	if (Str.startsWith(needle)(haystack))
		return Num.subtract(9_000, Num.ReducerMin.combine(haystack.length, 500))

	return Option.match(Str.indexOf(needle)(haystack), {
		onSome: (index) => {
			// `deploy-alerts` should surface for `alerts` ahead of `stale-alerting`:
			// a match that starts a word beats one that lands mid-word.
			const atWordStart = isBoundary(haystack[Num.decrement(index)] ?? "")
			const base = atWordStart ? 8_000 : 7_000
			return Num.subtract(
				Num.subtract(base, Num.ReducerMin.combine(index, 400)),
				Num.divideUnsafe(Num.ReducerMin.combine(haystack.length, 500), 100),
			)
		},
		onNone: () => {
			const penalty = subsequencePenalty(haystack, needle)
			if (penalty === null) return null
			return Num.subtract(
				Num.subtract(6_000, Num.ReducerMin.combine(penalty, 500)),
				Num.divideUnsafe(Num.ReducerMin.combine(haystack.length, 500), 100),
			)
		},
	})
}

/**
 * Filter + rank + cap the channel list for a query.
 *
 * With an empty query this is the "just opened the picker" view: channels the
 * bot is already in first (those are the ones that will actually work without
 * an `/invite`), then alphabetical. Ties at equal score resolve the same way,
 * so ranking never reshuffles arbitrarily between keystrokes.
 */
export const rankChannels = <T extends RankableChannel>(
	channels: ReadonlyArray<T>,
	query: string,
	limit: number = CHANNEL_RESULT_LIMIT,
): Array<T> => {
	const scored: Array<{ channel: T; score: number }> = []
	for (const channel of channels) {
		const score = scoreChannelName(channel.name, query)
		if (score !== null) scored.push({ channel, score })
	}
	scored.sort((a, b) => {
		if (b.score !== a.score) return Num.subtract(b.score, a.score)
		if (a.channel.is_member !== b.channel.is_member) return a.channel.is_member ? -1 : 1
		return Str.localeCompare(b.channel.name)(a.channel.name)
	})
	return Arr.map(scored.slice(0, Num.ReducerMax.combine(limit, 0)), (entry) => entry.channel)
}

/**
 * The exact string the Combobox shows for a channel — in the popup row, and,
 * once a channel is picked, written by the combobox into the input itself.
 *
 * Selection detection ({@link resolveSearchQuery}) *must* compare against this
 * and not against the bare name: a private channel's label carries a
 * ` (private)` suffix, and comparing against `name` alone made every private
 * pick look like a search for a channel that doesn't exist.
 */
export const channelLabel = (channel: Pick<PickableChannel, "name" | "is_private">): string =>
	channel.is_private ? `#${channel.name} (private)` : `#${channel.name}`

/**
 * The combobox writes the selected item's label into the input, which reads
 * the same as typing unless we recognise the label. Anything the input could plausibly be holding *because of* a selection
 * counts: the rendered label, and the plain `#name` / `name` forms so a stored
 * value or a manual retype of the name doesn't wipe the list either.
 */
const selectionEchoes = (channel: Pick<PickableChannel, "name" | "is_private">): ReadonlyArray<string> => [
	channelLabel(channel),
	`#${channel.name}`,
	channel.name,
]

/**
 * The query to actually search on: empty when the input merely echoes the
 * current selection, otherwise what the user typed.
 */
export const resolveSearchQuery = (
	input: string,
	selected: Pick<PickableChannel, "name" | "is_private"> | undefined,
): string => {
	if (selected === undefined) return input
	const typed = Str.toLowerCase(Str.trim(input))
	return Arr.some(selectionEchoes(selected), (echo) => Str.toLowerCase(echo) === typed) ? "" : input
}

export interface ChannelPickerView<T> {
	/** The rows to render, and the `items` handed to the combobox. */
	readonly visible: ReadonlyArray<T>
	/** True only when matches were actually dropped by the cap. */
	readonly truncated: boolean
}

/**
 * What the popup should show for a query.
 *
 * Two things the naive `visible.length < channels.length` version got wrong:
 * ranking one row past the cap is the only way to tell "we dropped matches"
 * apart from "exactly {@link CHANNEL_RESULT_LIMIT} channels matched" (any
 * narrowing query made the old check true, so filtering 60 channels to 3
 * claimed 50 were shown); and with the cap in play the selected channel is
 * often outside the top N, which leaves the Combobox unable to render its own
 * checkmark. On the unfiltered view we pull the selection in explicitly —
 * never on a filtered one, where showing a non-matching row would be a lie.
 */
export const channelPickerView = <T extends PickableChannel>(
	channels: ReadonlyArray<T>,
	searchQuery: string,
	selectedId: string | null,
	limit: number = CHANNEL_RESULT_LIMIT,
): ChannelPickerView<T> => {
	const ranked = rankChannels(channels, searchQuery, Num.increment(limit))
	const truncated = ranked.length > limit
	const visible = truncated ? ranked.slice(0, limit) : ranked
	if (Str.trim(searchQuery).length > 0 || selectedId === null || limit < 1) return { visible, truncated }
	if (Arr.some(visible, (channel) => channel.id === selectedId)) return { visible, truncated }
	return Option.match(
		Arr.findFirst(channels, (channel) => channel.id === selectedId),
		{
			onNone: () => ({ visible, truncated }),
			onSome: (selected) => ({
				visible: [selected, ...visible.slice(0, Num.decrement(limit))],
				truncated,
			}),
		},
	)
}
