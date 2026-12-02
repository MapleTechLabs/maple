// The framework-free part of `./person-avatar`: what Effect UI code takes from it.

/** Who a person card shows: name, their image and a muted line under it (email or username). */
export type PersonCardPerson = Readonly<{
	name: string
	imageUrl?: string | undefined
	detail?: string | undefined
}>
