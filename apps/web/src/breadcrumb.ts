/** One crumb of the top bar's trail. */
export type BreadcrumbEntry = Readonly<{
	label: string
	href?: string
	/** The page draws this label as its own `<h1>`: a lone crumb like this is for screen readers only. */
	isPageHeading?: boolean
}>
