/** Shared location-hash helpers for local-ui native pages. */
import { Subscription } from "effect/ui"
import { Number as Num, Schema, Stream } from "effect"
import { withParams } from "../lib/page-contract"
import { queryOf } from "../route"
import { Navigate } from "../requests"
import type { NativePageProps } from "../context"

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

/**
 * A page's search box. The hash moves a moment after a search is sent, so the box keeps both the
 * `q` it last saw there and the `q` it last sent: any other one came from outside and replaces the text.
 */
export const searchFields = {
	searchText: Schema.String,
	searchSeen: Schema.String,
	searchSent: Schema.String,
	/** Retires the debounce timers of text that has changed since. */
	searchVersion: Schema.Number,
}
const SearchModel = Schema.Struct(searchFields)
type SearchModel = typeof SearchModel.Type

export const initialSearch = (props: NativePageProps): SearchModel => {
	const q = hashSearchOf(props)
	return { searchText: q, searchSeen: q, searchSent: q, searchVersion: 0 }
}

/** The search box's text: what is typed, unless the hash's `q` was changed from outside. */
export const searchTextOf = (model: SearchModel, props: NativePageProps): string => {
	const q = hashSearchOf(props)
	return q === model.searchSeen || q === model.searchSent ? model.searchText : q
}

/** The hash's `q` settled on `q`: the search sent, or one from outside that replaces the text. */
export const settledSearch = (model: SearchModel, q: string): Partial<SearchModel> =>
	q === model.searchSent
		? { searchSeen: q }
		: { searchText: q, searchSeen: q, searchSent: q, searchVersion: Num.increment(model.searchVersion) }

export const searchSubscription = <Message>(props: NativePageProps, settled: (q: string) => Message) => {
	const q = hashSearchOf(props)
	return Subscription.make(`search|${q}`, Stream.succeed(settled(q)))
}

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const replaceHash = (hash: string) => Navigate.make({ hash, isReplace: true })
