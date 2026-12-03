/**
 * The product an email speaks for. Every product's org gets the same emails; a product other
 * than Maple puts its own name, mark and links on them and does not mention Maple.
 */

export interface EmailBrand {
	/** The product name in the header, the button and the alt text. */
	readonly name: string
	/** A hosted PNG for the header mark (Gmail and Outlook strip inline SVG); Maple's when absent. */
	readonly markSrc?: string | undefined
}

const MAPLE_MARK_SRC = "https://maple.dev/brand/logo/maple-mark-amber-256.png"
const MAPLE_SITE_URL = "https://maple.dev"

const MAPLE_EMAIL_BRAND: EmailBrand = { name: "Maple", markSrc: MAPLE_MARK_SRC }

const isMaple = (brand: EmailBrand): boolean => brand.name === MAPLE_EMAIL_BRAND.name

/** The values every page template reads for its product. */
export const brandValues = (brand: EmailBrand = MAPLE_EMAIL_BRAND, baseUrl = MAPLE_SITE_URL) => ({
	brandName: brand.name,
	markSrc: brand.markSrc ?? MAPLE_MARK_SRC,
	// The digest footer's product link, to its dashboard; only Maple's reads "Powered by Maple".
	poweredByLead: isMaple(brand) ? "Powered by " : "",
	poweredByUrl: baseUrl,
	alertsSignature: isMaple(brand) ? "🍁 Maple Alerts" : `${brand.name} Alerts`,
})
