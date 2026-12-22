/** Shared location-hash helpers for local-ui native pages. */
import { withParams } from "../lib/page-contract"
import { queryOf } from "../route"
import { Navigate } from "../requests"
import type { NativePageProps } from "../context"

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

/** The search box's text: what is typed, unless the hash's `q` moved since. */
export const searchTextOf = (
	model: { readonly searchText: string; readonly searchSent: string },
	props: NativePageProps,
): string => {
	const q = hashSearchOf(props)
	return q === model.searchSent ? model.searchText : q
}

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const replaceHash = (hash: string) => Navigate.make({ hash, isReplace: true })
