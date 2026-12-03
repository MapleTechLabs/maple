/**
 * The product an email speaks for. Maple and Safesight orgs get the same emails; a Safesight
 * org's carry the Safesight name and mark and no "Powered by Maple" line.
 */
import { fill } from "./template"

export type EmailBrandId = "maple" | "safesight"

export interface EmailBrand {
	/** The product name in the header, the button and the alt text. */
	readonly name: string
	/** A hosted PNG: Gmail and Outlook strip inline SVG. */
	readonly markSrc: string
	/** The alert email's footer sign-off. */
	readonly alertsSignature: string
	/** Whether the digests end with "Powered by <name>". */
	readonly poweredBy: boolean
}

export const EMAIL_BRANDS = {
	maple: {
		name: "Maple",
		markSrc: "https://maple.dev/brand/logo/maple-mark-amber-256.png",
		alertsSignature: "🍁 Maple Alerts",
		poweredBy: true,
	},
	safesight: {
		name: "Safesight",
		// Hosted by the safesight.dev site; the source PNG is apps/web/public/brand/safesight.
		markSrc: "https://safesight.dev/brand/safesight-mark-256.png",
		alertsSignature: "Safesight Alerts",
		poweredBy: false,
	},
} as const satisfies Record<EmailBrandId, EmailBrand>

/** The digests' "Powered by Maple · " lead-in, or nothing for a brand that leaves it out. */
export const poweredByLine = (fragment: string, baseUrl: string, id: EmailBrandId = "maple"): string =>
	EMAIL_BRANDS[id].poweredBy ? fill(fragment, { baseUrl }) : ""

/** The values every page template reads for its brand. */
export const brandValues = (id: EmailBrandId = "maple") => ({
	brandName: EMAIL_BRANDS[id].name,
	markSrc: EMAIL_BRANDS[id].markSrc,
})
