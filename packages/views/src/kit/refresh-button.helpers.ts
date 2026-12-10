// Framework-free state, ids and helpers the Effect UI kit reads.

// `RefreshButton`: a refresh button whose icon spins and which disables while the reload is pending.

export type RefreshButtonOptions<Message> = Readonly<{
	onRefresh: Message
	isPending?: boolean
	isIconOnly?: boolean
	label?: string
	size?: "xs" | "sm" | "default"
	variant?: "default" | "secondary" | "outline" | "ghost"
	isDisabled?: boolean
	/** Keeps the slot but hides the button, e.g. while a failure card offers its own retry. */
	isHidden?: boolean
	className?: string
	/** Base UI's `useId` for the tooltip trigger of the icon-only form. */
	triggerId?: string
}>
