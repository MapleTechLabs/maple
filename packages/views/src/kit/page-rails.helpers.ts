import { Option } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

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
