/** Shared location-hash helpers for local-ui native pages. */
import { Subscription } from "effect/ui"
import { Array as Arr, Number as Num, Option, Schema, Stream } from "effect"
import { withParams } from "../lib/page-contract"
import { queryOf } from "../route"
import { Navigate } from "../requests"
import type { NativePageProps } from "../context"

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

/**
 * A page's search box. The hash moves a moment after a search is sent, so the box keeps both the
 * `q` it last saw there and those it sent since: any other one came from outside and replaces the text.
 */
export const searchFields = {
	searchText: Schema.String,
	searchSeen: Schema.String,
	/** Sent, and not seen in the hash yet; oldest first. */
	searchSent: Schema.Array(Schema.String),
	/** Retires the debounce timers of text that has changed since. */
	searchVersion: Schema.Number,
}
const SearchModel = Schema.Struct(searchFields)
type SearchModel = typeof SearchModel.Type

export const initialSearch = (props: NativePageProps): SearchModel => {
	const q = hashSearchOf(props)
	return { searchText: q, searchSeen: q, searchSent: [], searchVersion: 0 }
}

/** The search box's text: what is typed, unless the hash's `q` was changed from outside. */
export const searchTextOf = (model: SearchModel, props: NativePageProps): string => {
	const q = hashSearchOf(props)
	return q === model.searchSeen || model.searchSent.includes(q) ? model.searchText : q
}

/** The hash's `q` settled on `q`: a search sent, or one from outside that replaces the text. */
export const settledSearch = (model: SearchModel, q: string): Partial<SearchModel> =>
	q === model.searchSeen
		? {}
		: Option.match(
				Arr.findFirstIndex(model.searchSent, (sent) => sent === q),
				{
					onNone: () => ({
						searchText: q,
						searchSeen: q,
						searchSent: [],
						searchVersion: Num.increment(model.searchVersion),
					}),
					// A newer search may still be on its way to the hash.
					onSome: (index) => ({
						searchSeen: q,
						searchSent: Arr.drop(model.searchSent, Num.increment(index)),
					}),
				},
			)

export const searchSubscription = <Message>(props: NativePageProps, settled: (q: string) => Message) => {
	const q = hashSearchOf(props)
	return Subscription.make(`search|${q}`, Stream.succeed(settled(q)))
}

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const replaceHash = (hash: string) => Navigate.make({ hash, isReplace: true })
