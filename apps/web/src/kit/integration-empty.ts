import { type IconName } from "@maple/views/kit/icon.helpers"

// An integration page's empty state: the brand plate, what the page will show, and the way to connect.

export type IntegrationBrand = Readonly<{
	icon: IconName
	/** A monochrome twin for the dimmed backer plates (multicolour marks). */
	backerIcon?: IconName
	accent: string
	/** Monochrome marks: the glyph tints by class and the wash goes neutral. */
	iconClassName?: string
}>

export type IntegrationFeature = Readonly<{ label: string; title: string; description: string }>
