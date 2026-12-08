// Framework-free state, ids and helpers the Effect UI kit reads.

/** Who a person card shows: name, their image and a muted line under it (email or username). */
export type PersonCardPerson = Readonly<{
	name: string
	imageUrl?: string | undefined
	detail?: string | undefined
}>
