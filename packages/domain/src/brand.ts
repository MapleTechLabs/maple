import { Schema, String as Str } from "effect"

/**
 * The products the same servers ship under: Maple (observability, cost and security) and
 * Safesight (the security hub on its own). A web build is one brand (`VITE_BRAND`).
 */
export const BRAND_IDS = ["maple", "safesight"] as const
export const BrandId = Schema.Literals(BRAND_IDS)
export type BrandId = typeof BrandId.Type

export interface Brand {
	readonly id: BrandId
	/** The product name as it reads in a sentence and the tab title. */
	readonly name: string
	/** Lower-case wordmark beside the mark in onboarding headers. */
	readonly wordmark: string
	/** The marketing site, for "Back to website" and the logo link. */
	readonly websiteUrl: string
	readonly docsUrl: string
	/** One line for meta descriptions and the manifest. */
	readonly description: string
	readonly signIn: { readonly title: string; readonly subtitle: string }
	readonly signUp: { readonly title: string; readonly subtitle: string }
	/** The boot splash's caption while the session resolves. */
	readonly loadingCaption: string
	/** The browser chrome colour (manifest and `theme-color`). */
	readonly themeColor: string
	/** The signed-out screens' art panel: eyebrow, two-line headline, two-line body, footer note. */
	readonly account: {
		readonly eyebrow: string
		readonly headline: readonly [string, string]
		readonly body: readonly [string, string]
		readonly footnote: string
		/** Artwork behind the panel, or none for a flat brand panel. */
		readonly art: string | null
	}
}

export const BRANDS = {
	maple: {
		id: "maple",
		name: "Maple",
		wordmark: "maple",
		websiteUrl: "https://maple.dev",
		docsUrl: "https://maple.dev/docs",
		description: "OpenTelemetry observability: traces, logs and metrics for your distributed systems.",
		signIn: { title: "Sign in to Maple", subtitle: "Continue to your traces, logs, and metrics." },
		signUp: { title: "Create your account", subtitle: "Connect a service and start sending telemetry." },
		loadingCaption: "Collecting spans…",
		themeColor: "#171410",
		account: {
			eyebrow: "Open-source observability",
			headline: ["Understand", "what's happening."],
			body: ["Traces, logs, and metrics.", "One place to see the whole picture."],
			footnote: "Built on OpenTelemetry.",
			art: "/art/maple-auth-arch.webp",
		},
	},
	safesight: {
		id: "safesight",
		name: "Safesight",
		wordmark: "safesight",
		websiteUrl: "https://safesight.dev",
		docsUrl: "https://maple.dev/docs",
		description: "Security for engineering teams: code, dependencies, cloud and compliance in one list.",
		signIn: { title: "Sign in to Safesight", subtitle: "Continue to your findings." },
		signUp: { title: "Create your account", subtitle: "Connect a repository and see what to fix first." },
		loadingCaption: "Loading findings…",
		themeColor: "#10161a",
		account: {
			eyebrow: "Security for engineering teams",
			headline: ["Know what", "to fix first."],
			body: ["Code, dependencies, cloud and compliance.", "Ranked by what runs in production."],
			footnote: "Built by the Maple team.",
			art: null,
		},
	},
} as const satisfies Record<BrandId, Brand>

/** The brand a raw build setting names; anything unknown or missing is Maple. */
export const brandIdOf = (raw: string | undefined): BrandId =>
	Str.toLowerCase(Str.trim(raw ?? "")) === "safesight" ? "safesight" : "maple"
