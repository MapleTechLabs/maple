import { isRangeKey } from "../lib/time"
import { Array as Arr, Record as Rec } from "effect"
import type { LocalEnv } from "../env"
import type { TimeFormat } from "./kit/local-time"
import { type Location, queryOf } from "../route"

/**
 * What every page reads from the root: where the server is, the fragment it was opened on and
 * the viewer's remembered range. Never copied into a page Model.
 */
export type PageContext = Readonly<{
	env: LocalEnv
	location: Location
	rememberedRange: string
	/** The locale and zone timestamps render in. */
	timeFormat: TimeFormat
	/** In-app history exists, so a detail page's Back steps back instead of opening the list. */
	canGoBack: boolean
}>

/** The hash's own `range`, else the viewer's last pick. */
export const rangeOf = (context: PageContext): string => {
	const fromUrl = queryOf(context.location).get("range")
	return isRangeKey(fromUrl) ? fromUrl : context.rememberedRange
}

/** A list value repeats its key (`attrs=a&attrs=b`); empty, null or undefined removes it. */
export type ParamUpdates = Readonly<Record<string, string | ReadonlyArray<string> | null | undefined>>

/** Same path, keys set or (empty) removed. */
export const withParams = (location: Location, updates: ParamUpdates): string => {
	const next = queryOf(location)
	Arr.forEach(Rec.toEntries(updates), ([key, value]) => {
		next.delete(key)
		if (typeof value === "string") {
			if (value !== "") next.set(key, value)
		} else if (value) Arr.forEach(value, (entry) => next.append(key, entry))
	})
	const search = next.toString()
	return `#${location.path}${search ? `?${search}` : ""}`
}
