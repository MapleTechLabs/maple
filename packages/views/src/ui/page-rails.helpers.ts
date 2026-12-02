import { Option } from "effect"

// The framework-free part of `./page-rails`: what Effect UI code takes from it.

/**
 * The island element's markers for an Effect UI page's rails below `lg`: the filter rail's label
 * (empty for the default "Filters") and the context rail.
 */
export const NATIVE_FILTER_RAIL_ATTRIBUTE = "data-native-filter-rail"
export const NATIVE_RIGHT_RAIL_ATTRIBUTE = "data-native-right-rail"

/** The filter sheet's title: the rail's label (a settings nav), else "Filters". */
export const filterRailTitle = (label: Option.Option<string>): string =>
	Option.getOrElse(label, () => "Filters")

/** The filter sheet's sr-only description. */
export const filterRailDescription = (label: Option.Option<string>): string =>
	Option.match(label, {
		onNone: () => "Filter options for this page.",
		onSome: (name) => `${name} navigation.`,
	})

/** The context sheet's title and sr-only description. TODO(lg): `RightSidebar`'s `title` prop. */
export const RIGHT_RAIL_TITLE = "Details"
export const RIGHT_RAIL_DESCRIPTION = "Context for this page."
