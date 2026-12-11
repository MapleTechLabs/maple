// The Profiles tab's sample type and filters: how the URL holds them and how the read takes them.
import { PROFILE_POD_ATTRIBUTE, PROFILE_THREAD_ATTRIBUTE } from "@maple/domain/profiles"
import { Array as Arr, Option, String as Str } from "effect"
import type { ServiceSearch } from "../../route/search"

type Search = typeof ServiceSearch.Type

export interface ProfileAttribute {
	readonly key: string
	readonly value: string
}

/** `key=value` as the attribute box holds it; none until both sides are typed. */
export const parseProfileAttribute = (text: string | undefined): Option.Option<ProfileAttribute> => {
	const [key, ...rest] = Str.split("=")(text ?? "")
	const attribute = { key: Str.trim(key), value: Str.trim(Arr.join(rest, "=")) }
	return attribute.key === "" || attribute.value === "" ? Option.none() : Option.some(attribute)
}

const pairOf = (key: string, value: string | undefined) =>
	Option.map(Option.fromUndefinedOr(value), (found) => ({ key, value: found }))

/** Pod, thread and the typed attribute as the pairs a profile row must carry. */
export const profileAttributesOf = (search: Search): ReadonlyArray<ProfileAttribute> =>
	Arr.getSomes([
		pairOf(PROFILE_POD_ATTRIBUTE, search.profilePod),
		pairOf(PROFILE_THREAD_ATTRIBUTE, search.profileThread),
		parseProfileAttribute(search.profileAttr),
	])

/** A filter narrows the stacks; the sample type picks which profile, so it is not one. */
export const hasProfileFilters = (search: Search): boolean =>
	search.profileInstance !== undefined || profileAttributesOf(search).length > 0

/** The URL without the Profiles filters. */
export const withoutProfileFilters = (search: Search): Search => ({
	...search,
	profileInstance: undefined,
	profilePod: undefined,
	profileThread: undefined,
	profileAttr: undefined,
})

/** The URL without anything the Profiles tab put there: what another tab starts from. */
export const withoutProfileSearch = (search: Search): Search => ({
	...withoutProfileFilters(search),
	profileType: undefined,
	profileUnit: undefined,
})

export const PROFILE_DIMENSIONS = ["instance", "pod", "thread"] as const
export type ProfileDimension = (typeof PROFILE_DIMENSIONS)[number]

/** The URL with one dimension set; an empty value is every process, pod or thread. */
export const withProfileDimension = (search: Search, dimension: ProfileDimension, value: string): Search => {
	const picked = value === "" ? undefined : value
	switch (dimension) {
		case "instance":
			return { ...search, profileInstance: picked }
		case "pod":
			return { ...search, profilePod: picked }
		case "thread":
			return { ...search, profileThread: picked }
	}
}
