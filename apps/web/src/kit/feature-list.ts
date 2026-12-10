// An integration's features as one list of switches: the same list when connecting and afterwards.

/** Where a feature stands, when it is not simply working. A failure only shows while it is on. */
export type FeatureNote =
	| Readonly<{ _tag: "Pending"; text: string }>
	| Readonly<{ _tag: "Failing"; text: string }>
	| Readonly<{ _tag: "Info"; text: string }>
