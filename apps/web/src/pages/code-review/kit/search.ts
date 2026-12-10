/** The Pull requests and Issues search box: typing is debounced into the URL's `q`. */
import { String as Str } from "effect"

export const SEARCH_DEBOUNCE_MS = 300
/** `CodeReviewListQuery`'s `q` cap: a longer term would be a 400. */
const MAX_TERM = 200

/** What the draft commits to the URL: trimmed, and nothing when blank. */
export const draftQuery = (draft: string): string | undefined =>
	Str.slice(0, MAX_TERM)(Str.trim(draft)) || undefined

/** The draft after the URL's `q` changes: kept while it still means the new `q`, else the URL's. */
export const syncedDraft = (draft: string, q: string | undefined): string =>
	draftQuery(draft) === q ? draft : (q ?? "")
