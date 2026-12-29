import {
	Number as Num,
	DateTime,
	Effect,
	Option,
	Schema,
	SchemaTransformation,
	Struct,
	Array as Arr,
	String as Str,
} from "effect"
import {
	StatusPageComponentId,
	StatusPageComponentStatus,
	StatusPageId,
	StatusPageIncidentImpact,
	StatusPageIncidentKind,
	StatusPageIncidentStatus,
	StatusPageUpdateSource,
	StatusPageVisibility,
	type UptimeMonitorStatus,
} from "@maple/primitives"
import { WebCrypto } from "effect/crypto"
import { Hex } from "effect/encoding"

// Status pages: the snapshot the publisher writes to edge storage and `apps/status` serves
// without touching Maple, plus the pure rules both sides share (component status, bars,
// freshness, the break-glass overlay).

export const STATUS_PAGE_SNAPSHOT_VERSION = 1
/** Days of uptime bars a snapshot carries; the page shows them a window at a time. */
export const STATUS_PAGE_HISTORY_DAYS = 365
/** Days of uptime bars in one window of the page. */
export const STATUS_PAGE_WINDOW_DAYS = 90
/** Resolved incidents stay listed, with their updates, this long. */
export const STATUS_PAGE_INCIDENT_HISTORY_DAYS = 14
/** Past this, the page says live checks are delayed instead of implying all is well. */
export const STATUS_PAGE_STALE_AFTER_MS = Num.multiply(5, 60_000)
/** Longest page link (website, logo, privacy, terms) the service stores; the editor checks it too. */
export const STATUS_PAGE_MAX_URL_LENGTH = 2048
/**
 * Largest uploaded logo or favicon, in bytes. An upload is stored as a base64 `data:` URL in the
 * page's URL column, so the edge serves it from the snapshot with no extra storage.
 */
export const STATUS_PAGE_MAX_IMAGE_BYTES = Num.multiply(128, 1024)
/** The image types an upload may be; the editor's file picker accepts the same. */
export const STATUS_PAGE_IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/svg+xml",
	"image/x-icon",
	"image/vnd.microsoft.icon",
] as const
const IMAGE_DATA_URL_PATTERN =
	/^data:image\/(?:png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/u
/** Base64 of the largest upload, plus room for the longest `data:<type>;base64,` prefix: a cheap first cut. */
const MAX_IMAGE_DATA_URL_LENGTH = Num.sum(
	Num.multiply(Math.ceil(Num.divideUnsafe(STATUS_PAGE_MAX_IMAGE_BYTES, 3)), 4),
	64,
)

/** Bytes a base64 payload decodes to: three per four characters, less one per `=`. */
const decodedBytes = (base64: string): number =>
	Num.subtract(
		Num.multiply(Num.divideUnsafe(base64.length, 4), 3),
		Str.endsWith("==")(base64) ? 2 : Str.endsWith("=")(base64) ? 1 : 0,
	)

/** An uploaded image: a base64 `data:` URL of an allowed image type, at most the size cap decoded. */
export const isStatusPageImageDataUrl = (value: string): boolean => {
	if (value.length > MAX_IMAGE_DATA_URL_LENGTH) return false
	const payload = IMAGE_DATA_URL_PATTERN.exec(value)?.[1]
	return payload !== undefined && payload.length > 0 && decodedBytes(payload) <= STATUS_PAGE_MAX_IMAGE_BYTES
}

/** A logo or favicon value the page may render: an https URL or an uploaded image. */
export const isStatusPageImageSource = (value: string): boolean =>
	isStatusPageImageDataUrl(value) ||
	(value.length <= STATUS_PAGE_MAX_URL_LENGTH &&
		URL.canParse(value) &&
		new URL(value).protocol === "https:")

/** Longest incident update message, in characters; the API, the service and the editor all check it. */
export const STATUS_PAGE_UPDATE_MAX_LENGTH = 20_000

/** Lowercase letters, digits and inner hyphens: the `<slug>` in `/s/<org key>/<slug>`, unique per org. */
export const StatusPageSlug = Schema.String.check(
	Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/u),
).annotate({ identifier: "@maple/StatusPageSlug", title: "Status Page Slug" })
export type StatusPageSlug = typeof StatusPageSlug.Type

/**
 * The org's part of a hosted address: the first 12 hex digits of SHA-256 over the org id. It
 * keeps slugs per org without putting the org id in the URL; web and the publisher both derive it.
 */
export const statusPageOrgKey = (orgId: string): Effect.Effect<string> =>
	// Effect's WebCrypto reference: `globalThis.crypto` in Workers, the browser and Node alike.
	Effect.gen(function* () {
		const crypto = yield* WebCrypto.WebCrypto
		const digest = yield* Effect.promise(() =>
			crypto.subtle.digest("SHA-256", new TextEncoder().encode(orgId)),
		)
		return Str.slice(0, 12)(Hex.encode(new Uint8Array(digest)))
	})

/** A page's hosted address on Maple's status domain, without the `/s/` prefix: `<org key>/<slug>`. */
export const statusPageAddress = (orgId: string, slug: string): Effect.Effect<string> =>
	Effect.map(statusPageOrgKey(orgId), (orgKey) => `${orgKey}/${slug}`)

const STATUS_PAGE_SLUG_MAX = 48

/**
 * A slug suggested from a page name: `Acme Status!` as `acme-status`. Lowercase letters and
 * digits, accents dropped, single inner hyphens. Not always a valid slug: a name with under three
 * letters or digits gives a short one.
 */
export const slugFromName = (name: string): string =>
	Str.replace(
		/-+$/u,
		"",
	)(
		Str.slice(
			0,
			STATUS_PAGE_SLUG_MAX,
		)(
			Str.replace(
				/^-+|-+$/gu,
				"",
			)(
				Str.replace(
					/[^a-z0-9]+/gu,
					"-",
				)(Str.replace(/\p{M}+/gu, "")(Str.normalize("NFKD")(Str.toLowerCase(name)))),
			),
		),
	)

/** Longest custom domain hostname Maple stores (DNS caps a name at 253 characters). */
export const STATUS_PAGE_CUSTOM_DOMAIN_MAX_LENGTH = 253

/**
 * Hostnames a customer may not claim: Maple's own, Cloudflare's shared ones and names that never
 * resolve publicly. A suffix match covers the name itself and every name under it.
 */
const RESERVED_CUSTOM_DOMAIN_SUFFIXES = [
	"maple.dev",
	"workers.dev",
	"pages.dev",
	"cloudflare.com",
	"localhost",
	"local",
	"internal",
	"test",
	"example",
	"invalid",
	"arpa",
] as const

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u

/**
 * Common two-label public suffixes: `acme.co.uk` is an apex, so it needs a fourth label. Not the
 * full public suffix list; a missed apex only sits in pending DNS until removed.
 */
const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
	"co.uk",
	"org.uk",
	"me.uk",
	"ltd.uk",
	"plc.uk",
	"ac.uk",
	"gov.uk",
	"com.au",
	"net.au",
	"org.au",
	"co.nz",
	"org.nz",
	"co.za",
	"co.jp",
	"ne.jp",
	"or.jp",
	"co.kr",
	"co.in",
	"com.br",
	"com.cn",
	"com.mx",
	"com.tr",
	"com.sg",
	"com.hk",
	"com.tw",
	"co.il",
	"com.ar",
	"co.id",
	"com.my",
	"com.ph",
	"github.io",
	"netlify.app",
	"vercel.app",
])

/** Trimmed, lower-cased, without a trailing dot: the one spelling a custom domain is stored in. */
export const normalizeCustomDomain = (raw: string): string =>
	Str.replace(/\.$/u, "")(Str.toLowerCase(Str.trim(raw)))

/**
 * Why a normalized hostname cannot be a status page's custom domain, or null when it can. A
 * subdomain is required (`status.acme.com`): an apex cannot CNAME to Maple.
 */
export const customDomainIssue = (hostname: string): string | null => {
	if (hostname === "") return "Enter a hostname, like status.acme.com."
	if (hostname.length > STATUS_PAGE_CUSTOM_DOMAIN_MAX_LENGTH)
		return `A hostname has at most ${STATUS_PAGE_CUSTOM_DOMAIN_MAX_LENGTH} characters.`
	if (Str.includes("/")(hostname)) return "Enter the hostname alone, without https:// or a path."
	const labels = Str.split(".")(hostname)
	if (!Arr.every(labels, (label) => HOSTNAME_LABEL.test(label)))
		return "Use letters, digits and hyphens between the dots, like status.acme.com."
	if (/^[0-9]+$/u.test(labels.at(-1) ?? "")) return "Enter a hostname, not an IP address."
	const suffixLabels = TWO_LABEL_PUBLIC_SUFFIXES.has(Arr.join(labels.slice(-2), ".")) ? 2 : 1
	if (labels.length < Num.sum(suffixLabels, 2))
		return "Use a subdomain, like status.acme.com: an apex domain cannot point at Maple."
	const reserved = Arr.findFirst(
		RESERVED_CUSTOM_DOMAIN_SUFFIXES,
		(suffix) => hostname === suffix || Str.endsWith(`.${suffix}`)(hostname),
	)
	return Option.match(reserved, {
		onNone: () => null,
		onSome: (suffix) => `Names under ${suffix} cannot be a custom domain.`,
	})
}

/** Why a customer adds a DNS record: to route the hostname to Maple, prove they own it, or get its certificate. */
export const StatusPageCustomDomainRecordPurpose = Schema.Literals(["routing", "ownership", "certificate"])
export type StatusPageCustomDomainRecordPurpose = typeof StatusPageCustomDomainRecordPurpose.Type

/** One DNS record the customer adds at their DNS provider. */
export const StatusPageCustomDomainDnsRecord = Schema.Struct({
	type: Schema.Literals(["CNAME", "TXT"]),
	name: Schema.String,
	value: Schema.String,
	purpose: StatusPageCustomDomainRecordPurpose,
})
export type StatusPageCustomDomainDnsRecord = typeof StatusPageCustomDomainDnsRecord.Type

/** The DNS label, under the hostname, of the TXT record that proves a claim on a custom domain. */
export const CUSTOM_DOMAIN_CHALLENGE_LABEL = "_maple-challenge"

/** True for the record that proves a claim: Maple sets a new domain up only once it is published. */
export const isCustomDomainChallengeRecord = (
	record: Pick<StatusPageCustomDomainDnsRecord, "type" | "name">,
): boolean => record.type === "TXT" && Str.startsWith(`${CUSTOM_DOMAIN_CHALLENGE_LABEL}.`)(record.name)

/** A custom domain as the API takes it: any case, trimmed, then checked by {@link customDomainIssue}. */
export const StatusPageCustomDomainHostname = Schema.String.pipe(
	Schema.decodeTo(
		Schema.String.check(
			Schema.makeFilter((hostname: string) => customDomainIssue(hostname) ?? undefined),
		),
		SchemaTransformation.transform<string, string>({
			decode: normalizeCustomDomain,
			encode: (hostname) => hostname,
		}),
	),
).annotate({
	identifier: "@maple/StatusPageCustomDomainHostname",
	title: "Status Page Custom Domain",
	description:
		"A subdomain you control, like `status.acme.com`. Not an apex domain, an IP address or a Maple hostname.",
	examples: ["status.acme.com"],
})

/** `YYYY-MM-DD`, UTC. */
export const StatusPageDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u))

/** How one day of a component's uptime bar reads, mildest first; {@link classifyDay} decides it. */
export const StatusPageDayState = Schema.Literals(["none", "ok", "maintenance", "degraded", "down"])
export type StatusPageDayState = typeof StatusPageDayState.Type

export const StatusPageDayBar = Schema.Struct({
	day: StatusPageDay,
	checks: Schema.Number,
	failures: Schema.Number,
	/** Checks taken while the monitor was down: the downtime share of the day. */
	downChecks: Schema.Number,
})
export type StatusPageDayBar = typeof StatusPageDayBar.Type

export const StatusPageSnapshotComponent = Schema.Struct({
	id: StatusPageComponentId,
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	group: Schema.NullOr(Schema.String),
	status: StatusPageComponentStatus,
	/** The status before incidents apply (monitor and manual override); the overlay derives from it. */
	baseStatus: StatusPageComponentStatus,
	showUptime: Schema.Boolean,
	/** Backed by an uptime monitor, so its status goes stale when the probes stop. */
	monitored: Schema.Boolean,
	/** Oldest first; empty when the component has no monitor or hides uptime. */
	days: Schema.Array(StatusPageDayBar),
})
export type StatusPageSnapshotComponent = typeof StatusPageSnapshotComponent.Type

export const StatusPageSnapshotUpdate = Schema.Struct({
	id: Schema.String,
	status: StatusPageIncidentStatus,
	body: Schema.String,
	at: Schema.Number,
	source: StatusPageUpdateSource,
	/** The break-glass entry this update was imported from, so the edge stops overlaying it. */
	overlayEntryId: Schema.NullOr(Schema.String),
})
export type StatusPageSnapshotUpdate = typeof StatusPageSnapshotUpdate.Type

export const StatusPageSnapshotIncident = Schema.Struct({
	id: Schema.String,
	kind: StatusPageIncidentKind,
	title: Schema.String,
	impact: StatusPageIncidentImpact,
	status: StatusPageIncidentStatus,
	startedAt: Schema.Number,
	resolvedAt: Schema.NullOr(Schema.Number),
	scheduledStart: Schema.NullOr(Schema.Number),
	scheduledEnd: Schema.NullOr(Schema.Number),
	componentIds: Schema.Array(Schema.String),
	/** The break-glass entry that opened it, so follow-ups posted against `bg-<entry>` still land. */
	openedByOverlayEntryId: Schema.NullOr(Schema.String),
	/** Newest first. */
	updates: Schema.Array(StatusPageSnapshotUpdate),
})
export type StatusPageSnapshotIncident = typeof StatusPageSnapshotIncident.Type

/** One incident in the year-long calendar index: enough to mark its days, without updates. */
export const StatusPageIncidentHistoryEntry = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	kind: StatusPageIncidentKind,
	impact: StatusPageIncidentImpact,
	startedAt: Schema.Number,
	resolvedAt: Schema.NullOr(Schema.Number),
	/** The components it affected, so their bars carry it; older snapshots carry none. */
	componentIds: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
})
export type StatusPageIncidentHistoryEntry = typeof StatusPageIncidentHistoryEntry.Type

export const StatusPageThemePreset = Schema.Literals(["default", "maple", "mono", "midnight", "paper"])
export type StatusPageThemePreset = typeof StatusPageThemePreset.Type
export const StatusPageThemeAppearance = Schema.Literals(["auto", "light", "dark"])
export type StatusPageThemeAppearance = typeof StatusPageThemeAppearance.Type
export const StatusPageThemeRadius = Schema.Literals(["none", "sm", "md", "lg"])
export type StatusPageThemeRadius = typeof StatusPageThemeRadius.Type
export const StatusPageThemeFont = Schema.Literals(["sans", "serif", "mono"])
export type StatusPageThemeFont = typeof StatusPageThemeFont.Type

export const STATUS_PAGE_HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u
/** `#rrggbb`: the only colour form a theme stores, so nothing else can reach a stylesheet. */
export const StatusPageHexColor = Schema.String.check(Schema.isPattern(STATUS_PAGE_HEX_COLOR_PATTERN))

export const StatusPageTheme = Schema.Struct({
	preset: StatusPageThemePreset,
	appearance: StatusPageThemeAppearance,
	/** Links and highlights; applies in every appearance. */
	accent: Schema.NullOr(StatusPageHexColor),
	/** The overrides below apply only when the appearance is forced to light or dark. */
	background: Schema.NullOr(StatusPageHexColor),
	text: Schema.NullOr(StatusPageHexColor),
	card: Schema.NullOr(StatusPageHexColor),
	border: Schema.NullOr(StatusPageHexColor),
	radius: StatusPageThemeRadius,
	font: StatusPageThemeFont,
})
export type StatusPageTheme = typeof StatusPageTheme.Type

export const DEFAULT_STATUS_PAGE_THEME: StatusPageTheme = {
	preset: "default",
	appearance: "auto",
	accent: null,
	background: null,
	text: null,
	card: null,
	border: null,
	radius: "md",
	font: "sans",
}

/** The longest page, component or incident title. */
export const STATUS_PAGE_TITLE_MAX_LENGTH = 120
export const STATUS_PAGE_AUTO_INCIDENT_DELAY_MAX_MINUTES = 60

/** What a page's automatic incidents say; null text is the default, `{component}` the component's name. */
export const StatusPageAutoIncidentTemplate = Schema.Struct({
	title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(STATUS_PAGE_TITLE_MAX_LENGTH))),
	message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(STATUS_PAGE_UPDATE_MAX_LENGTH))),
	impact: StatusPageIncidentImpact,
	/** How long the monitor must stay down before the incident opens. */
	delay_minutes: Schema.Number.check(
		Schema.isInt(),
		Schema.isGreaterThanOrEqualTo(0),
		Schema.isLessThanOrEqualTo(STATUS_PAGE_AUTO_INCIDENT_DELAY_MAX_MINUTES),
	),
})
export type StatusPageAutoIncidentTemplate = typeof StatusPageAutoIncidentTemplate.Type

export const DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE: StatusPageAutoIncidentTemplate = {
	title: null,
	message: null,
	impact: "major",
	delay_minutes: 0,
}

export const DEFAULT_AUTO_INCIDENT_TITLE = "{component} is down"
export const DEFAULT_AUTO_INCIDENT_MESSAGE =
	"Automated checks for {component} are failing. We are investigating."

/** The title and first update an automatic incident on `component` opens with, cut to what an edit accepts. */
export const renderAutoIncident = (template: StatusPageAutoIncidentTemplate, component: string) => {
	// Split and join, not replaceAll: a `$&` in the name must stay text.
	const fill = (text: string) => Arr.join(Str.split("{component}")(text), component)
	return {
		title: Str.slice(
			0,
			STATUS_PAGE_TITLE_MAX_LENGTH,
		)(fill(template.title ?? DEFAULT_AUTO_INCIDENT_TITLE)),
		message: Str.slice(
			0,
			STATUS_PAGE_UPDATE_MAX_LENGTH,
		)(fill(template.message ?? DEFAULT_AUTO_INCIDENT_MESSAGE)),
	}
}

/** The font and corners each preset is designed around; picking a preset resets both to these. */
export const STATUS_PAGE_PRESET_DEFAULTS = {
	default: { font: "sans", radius: "md" },
	maple: { font: "mono", radius: "md" },
	mono: { font: "mono", radius: "none" },
	midnight: { font: "sans", radius: "md" },
	paper: { font: "serif", radius: "sm" },
} as const satisfies Record<
	StatusPageThemePreset,
	{ readonly font: StatusPageThemeFont; readonly radius: StatusPageThemeRadius }
>

/** Concrete CSS tokens for one colour scheme. */
export interface StatusPageThemeTokens {
	readonly bg: string
	readonly fg: string
	readonly muted: string
	readonly line: string
	readonly card: string
	readonly link: string
	readonly ok: string
	readonly degraded: string
	readonly partial: string
	readonly major: string
	readonly maint: string
	readonly none: string
	/** The theme's brand colour as a fill (marks, today in the calendar), and text on it. */
	readonly primary: string
	readonly primaryFg: string
}

/**
 * A scheme's tokens as rendered: `secondary` colours the site name and footer links; the
 * `*Tint` colours fill the status banner, each a mix of the status into the card colour.
 */
export interface ResolvedStatusPageThemeTokens extends StatusPageThemeTokens {
	readonly secondary: string
	readonly okTint: string
	readonly degradedTint: string
	readonly partialTint: string
	readonly majorTint: string
	readonly maintTint: string
}

export interface ResolvedStatusPageTheme {
	/** `auto` follows the visitor's scheme with both sets; `light`/`dark` forces that one set. */
	readonly appearance: StatusPageThemeAppearance
	/** The custom accent, or null; also folded into each set's `link`. */
	readonly accent: string | null
	readonly light: ResolvedStatusPageThemeTokens
	readonly dark: ResolvedStatusPageThemeTokens
	readonly radiusPx: number
	readonly fontStack: string
}

// Palettes from shadcn themes (named in the comment) and Maple's own dashboard tokens, with text, links and status
// colours moved in lightness until they keep AA on the background and cards.
const PRESET_TOKENS = {
	// Vercel
	default: {
		light: {
			bg: "#fcfcfc",
			fg: "#000000",
			muted: "#525252",
			line: "#e4e4e4",
			card: "#ffffff",
			link: "#000000",
			ok: "#008536",
			degraded: "#b25c00",
			partial: "#c84400",
			major: "#dc2626",
			maint: "#2563eb",
			none: "#e6e6e6",
			primary: "#000000",
			primaryFg: "#ffffff",
		},
		dark: {
			bg: "#000000",
			fg: "#ffffff",
			muted: "#a4a4a4",
			line: "#242424",
			card: "#090909",
			link: "#ffffff",
			ok: "#22c55e",
			degraded: "#f59e0b",
			partial: "#f97316",
			major: "#ef4444",
			maint: "#3b82f6",
			none: "#1d1d1d",
			primary: "#ffffff",
			primaryFg: "#000000",
		},
	},
	// Maple, from the dashboard's own tokens
	maple: {
		light: {
			bg: "#fdfbf9",
			fg: "#191511",
			muted: "#71675d",
			line: "#e8e4df",
			card: "#ffffff",
			link: "#b15a00",
			ok: "#008536",
			degraded: "#ae5a00",
			partial: "#c84400",
			major: "#dc2626",
			maint: "#2563eb",
			none: "#e8e4df",
			primary: "#d87500",
			primaryFg: "#1b1814",
		},
		dark: {
			bg: "#1a1714",
			fg: "#e8e0d6",
			muted: "#9b9084",
			line: "#2a2520",
			card: "#1e1b17",
			link: "#e8872a",
			ok: "#22c55e",
			degraded: "#f59e0b",
			partial: "#f97316",
			major: "#f24948",
			maint: "#3b82f6",
			none: "#2a2520",
			primary: "#e8872a",
			primaryFg: "#1a1714",
		},
	},
	// Mono
	mono: {
		light: {
			bg: "#ffffff",
			fg: "#0a0a0a",
			muted: "#717171",
			line: "#e5e5e5",
			card: "#ffffff",
			link: "#737373",
			ok: "#008536",
			degraded: "#b25c00",
			partial: "#cc4700",
			major: "#dc2626",
			maint: "#2563eb",
			none: "#e7e7e7",
			primary: "#737373",
			primaryFg: "#fafafa",
		},
		dark: {
			bg: "#0a0a0a",
			fg: "#fafafa",
			muted: "#a1a1a1",
			line: "#383838",
			card: "#191919",
			link: "#858585",
			ok: "#22c55e",
			degraded: "#f59e0b",
			partial: "#f97316",
			major: "#ef4444",
			maint: "#3b82f6",
			none: "#262626",
			primary: "#737373",
			primaryFg: "#fafafa",
		},
	},
	// Cosmic Night
	midnight: {
		light: {
			bg: "#f5f5ff",
			fg: "#2a2a4a",
			muted: "#6c6c8a",
			line: "#e0e0f0",
			card: "#ffffff",
			link: "#6e56cf",
			ok: "#007f31",
			degraded: "#aa5700",
			partial: "#c44200",
			major: "#d82324",
			maint: "#2563eb",
			none: "#f0f0fa",
			primary: "#6e56cf",
			primaryFg: "#ffffff",
		},
		dark: {
			bg: "#0f0f1a",
			fg: "#e2e2f5",
			muted: "#a0a0c0",
			line: "#303052",
			card: "#1a1a2e",
			link: "#a48fff",
			ok: "#22c55e",
			degraded: "#f59e0b",
			partial: "#f97316",
			major: "#f24948",
			maint: "#3b82f6",
			none: "#222244",
			primary: "#a48fff",
			primaryFg: "#0f0f1a",
		},
	},
	// Vintage Paper
	paper: {
		light: {
			bg: "#f5f1e6",
			fg: "#4a3f35",
			muted: "#7a6853",
			line: "#dbd0ba",
			card: "#fffcf5",
			link: "#8b6540",
			ok: "#007b2f",
			degraded: "#a65400",
			partial: "#bf3f00",
			major: "#d32022",
			maint: "#2360e6",
			none: "#ece5d8",
			primary: "#8b6540",
			primaryFg: "#ffffff",
		},
		dark: {
			bg: "#2d2621",
			fg: "#ece5d8",
			muted: "#c5bcac",
			line: "#4a4039",
			card: "#3a322c",
			link: "#c0a080",
			ok: "#22c55e",
			degraded: "#f59e0b",
			partial: "#fc7720",
			major: "#ff716a",
			maint: "#5b9dff",
			none: "#534b44",
			primary: "#c0a080",
			primaryFg: "#2d2621",
		},
	},
} as const satisfies Record<
	StatusPageThemePreset,
	{ readonly light: StatusPageThemeTokens; readonly dark: StatusPageThemeTokens }
>

const RADIUS_PX = { none: 0, sm: 4, md: 8, lg: 14 } as const satisfies Record<StatusPageThemeRadius, number>

const FONT_STACKS = {
	sans: 'ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
	serif: 'ui-serif,Georgia,Cambria,"Times New Roman",Times,serif',
	mono: "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace",
} as const satisfies Record<StatusPageThemeFont, string>

const hexChannels = (hex: string): readonly [number, number, number] => [
	Number.parseInt(Str.slice(1, 3)(hex), 16),
	Number.parseInt(Str.slice(3, 5)(hex), 16),
	Number.parseInt(Str.slice(5, 7)(hex), 16),
]

/** `weight` of `a` mixed into `b`, as `#rrggbb`. */
/** `a` mixed into `b` at `weight` (0 to 1), both `#rrggbb`. */
export const mixHex = (a: string, b: string, weight: number): string => {
	const [ar, ag, ab] = hexChannels(a)
	const [br, bg, bb] = hexChannels(b)
	const channel = (x: number, y: number) =>
		Str.padStart(
			2,
			"0",
		)(
			Num.round(Num.sum(Num.multiply(x, weight), Num.multiply(y, Num.subtract(1, weight))), 0).toString(
				16,
			),
		)
	return `#${channel(ar, br)}${channel(ag, bg)}${channel(ab, bb)}`
}

/** WCAG 2 relative luminance of a `#rrggbb` colour. */
export const relativeLuminance = (hex: string): number => {
	const [r, g, b] = Arr.map(hexChannels(hex), (value) => {
		const c = Num.divideUnsafe(value, 255)
		return c <= 0.04045 ? Num.divideUnsafe(c, 12.92) : Num.divideUnsafe(Num.sum(c, 0.055), 1.055) ** 2.4
	})
	return Num.sum(
		Num.sum(Num.multiply(0.2126, r ?? 0), Num.multiply(0.7152, g ?? 0)),
		Num.multiply(0.0722, b ?? 0),
	)
}

/** WCAG 2 contrast ratio, 1 to 21. */
export const contrastRatio = (a: string, b: string): number => {
	const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => Num.subtract(y, x))
	return Num.divideUnsafe(Num.sum(light ?? 0, 0.05), Num.sum(dark ?? 0, 0.05))
}

/** The most-blended mix of `fg` into `bg` (from 62% up to 100%) that keeps AA on `bg` and `card`. */
const readableMix = (fg: string, bg: string, card: string): string =>
	Option.getOrElse(
		Arr.findFirst(
			Arr.map(MUTED_WEIGHTS, (weight) => mixHex(fg, bg, weight)),
			(muted) =>
				contrastRatio(muted, bg) >= STATUS_PAGE_MIN_CONTRAST &&
				contrastRatio(muted, card) >= STATUS_PAGE_MIN_CONTRAST,
		),
		() => fg,
	)

const MUTED_WEIGHTS = Array.from({ length: 39 }, (_, step) => Num.sum(0.62, Num.multiply(step, 0.01)))

const withOverrides = (tokens: StatusPageThemeTokens, theme: StatusPageTheme): StatusPageThemeTokens => {
	const bg = theme.background ?? tokens.bg
	const fg = theme.text ?? tokens.fg
	const card = theme.card ?? tokens.card
	// Muted text follows a custom text or background, blended toward it only as far as stays readable.
	const presetReads =
		contrastRatio(tokens.muted, bg) >= STATUS_PAGE_MIN_CONTRAST &&
		contrastRatio(tokens.muted, card) >= STATUS_PAGE_MIN_CONTRAST
	const muted =
		theme.background === null && theme.text === null && presetReads
			? tokens.muted
			: readableMix(fg, bg, card)
	return {
		...tokens,
		bg,
		fg,
		muted,
		card,
		line: theme.border ?? tokens.line,
	}
}

const TINT_WEIGHTS = Array.from({ length: 10 }, (_, step) => Num.subtract(0.22, Num.multiply(step, 0.02)))

/** The strongest mix of `status` into `card` (22% down to 4%) that keeps `fg` text at AA on it. */
const statusTint = (status: string, card: string, fg: string): string =>
	Option.getOrElse(
		Arr.findFirst(
			Arr.map(TINT_WEIGHTS, (weight) => mixHex(status, card, weight)),
			(tint) => contrastRatio(fg, tint) >= STATUS_PAGE_MIN_CONTRAST,
		),
		() => card,
	)

/**
 * Links take the accent only where it stays readable on that mode's background; else the text
 * colour. The site name and footer links take it too, else the muted colour.
 */
const withAccent = (tokens: StatusPageThemeTokens, accent: string | null): ResolvedStatusPageThemeTokens => {
	const tints = {
		okTint: statusTint(tokens.ok, tokens.card, tokens.fg),
		degradedTint: statusTint(tokens.degraded, tokens.card, tokens.fg),
		partialTint: statusTint(tokens.partial, tokens.card, tokens.fg),
		majorTint: statusTint(tokens.major, tokens.card, tokens.fg),
		maintTint: statusTint(tokens.maint, tokens.card, tokens.fg),
	}
	// A custom accent always fills; as link text it needs AA on the background.
	const fill =
		accent === null
			? {}
			: {
					primary: accent,
					primaryFg:
						contrastRatio("#ffffff", accent) >= contrastRatio("#000000", accent)
							? "#ffffff"
							: "#000000",
				}
	return accent === null || contrastRatio(accent, tokens.bg) < STATUS_PAGE_MIN_CONTRAST
		? { ...tokens, ...tints, ...fill, secondary: tokens.muted }
		: { ...tokens, ...tints, ...fill, link: accent, secondary: accent }
}

/**
 * The concrete tokens a theme renders with. Auto takes the preset and accent only; a forced
 * appearance also takes the colour overrides for that mode. Status colours always come from the preset.
 */
export const resolveStatusPageTheme = (theme: StatusPageTheme): ResolvedStatusPageTheme => {
	const preset = PRESET_TOKENS[theme.preset]
	const accent = theme.accent == null ? null : Str.toLowerCase(theme.accent)
	const forced = (mode: "light" | "dark") =>
		theme.appearance === mode ? withOverrides(preset[mode], theme) : preset[mode]
	return {
		appearance: theme.appearance,
		accent,
		light: withAccent(forced("light"), accent),
		dark: withAccent(forced("dark"), accent),
		radiusPx: RADIUS_PX[theme.radius],
		fontStack: FONT_STACKS[theme.font],
	}
}

/** The token sets a visitor can actually see. */
export const visibleThemeTokens = (
	resolved: ResolvedStatusPageTheme,
): ReadonlyArray<ResolvedStatusPageThemeTokens> =>
	resolved.appearance === "auto"
		? [resolved.light, resolved.dark]
		: [resolved.appearance === "light" ? resolved.light : resolved.dark]

export const STATUS_PAGE_MIN_CONTRAST = 4.5

/** Two decimals, never rounded up to a passing 4.50. */
const formatRatio = (ratio: number): string => {
	const rounded = Num.divideUnsafe(Num.round(Num.multiply(ratio, 100), 0), 100)
	const shown = rounded >= STATUS_PAGE_MIN_CONTRAST && ratio < STATUS_PAGE_MIN_CONTRAST ? 4.49 : rounded
	return `${shown.toFixed(2)}:1`
}

const STATUS_COLOR_TOKENS = ["ok", "degraded", "partial", "major", "maint"] as const

/** Why the theme's text would be hard to read (below WCAG AA 4.5:1), or null when it is readable. */
export const themeContrastIssue = (theme: StatusPageTheme): string | null => {
	const issues = Arr.flatMap(visibleThemeTokens(resolveStatusPageTheme(theme)), (tokens) => {
		const onBackground = contrastRatio(tokens.fg, tokens.bg)
		const onCard = contrastRatio(tokens.fg, tokens.card)
		if (onBackground < STATUS_PAGE_MIN_CONTRAST)
			return [
				`Text on the background has a contrast of ${formatRatio(onBackground)}; it needs at least 4.5:1.`,
			]
		if (onCard < STATUS_PAGE_MIN_CONTRAST)
			return [`Text on cards has a contrast of ${formatRatio(onCard)}; it needs at least 4.5:1.`]
		// Status colours come from the preset, so an overridden card or background can wash them out.
		const statusRatio = Num.ReducerMin.combineAll(
			Arr.flatMap(STATUS_COLOR_TOKENS, (key) => [
				contrastRatio(tokens[key], tokens.bg),
				contrastRatio(tokens[key], tokens.card),
			]),
		)
		if (statusRatio < STATUS_PAGE_MIN_CONTRAST)
			return [
				`Status labels have a contrast of ${formatRatio(statusRatio)} on this background or card; they need at least 4.5:1.`,
			]
		return []
	})
	return issues[0] ?? null
}

export const StatusPageSnapshotPage = Schema.Struct({
	name: Schema.String,
	slug: StatusPageSlug,
	/** {@link statusPageOrgKey} of the page's org; empty in snapshots published before slugs were per org. */
	orgKey: Schema.String.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(""))),
	description: Schema.NullOr(Schema.String),
	websiteUrl: Schema.NullOr(Schema.String),
	logoUrl: Schema.NullOr(Schema.String),
	// Branding added later: absent from older snapshots, which render without them.
	/** Shown instead of the logo in dark mode. */
	logoDarkUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	faviconUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	/** Where visitors get help, linked in the header. */
	supportUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	// Snapshots published before themes existed carry none; they render the default until republished.
	theme: StatusPageTheme.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_STATUS_PAGE_THEME))),
	showPoweredBy: Schema.Boolean,
	// Footer links; absent from snapshots published before they existed.
	privacyUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	termsUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	/**
	 * The page's active custom domain (`status.acme.com`), or null. When set it is the page's
	 * canonical address: feeds, the Slack command and emails link there.
	 */
	customDomain: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	/**
	 * Who may read the page. A password page has no feeds or subscribe options (feed readers
	 * cannot sign in); an internal one is never served at the edge. Absent before visibility existed.
	 */
	visibility: StatusPageVisibility.pipe(
		Schema.withDecodingDefaultTypeKey(Effect.succeed("public" as const)),
	),
})
export type StatusPageSnapshotPage = typeof StatusPageSnapshotPage.Type

/** Everything a status page shows, self-contained: serving it needs no other read. */
export const StatusPageSnapshot = Schema.Struct({
	schemaVersion: Schema.Literal(STATUS_PAGE_SNAPSHOT_VERSION),
	pageId: StatusPageId,
	revision: Schema.Number,
	generatedAt: Schema.Number,
	page: StatusPageSnapshotPage,
	/** SHA-256 (base64url) of the break-glass token; null when none is issued. */
	breakGlassTokenSha256: Schema.NullOr(Schema.String),
	/**
	 * The password hash (`status-page-access.ts`) of a password page, null otherwise. The status
	 * Worker checks posted passwords and signs access cookies with it; nothing renders it.
	 */
	passwordHash: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
	components: Schema.Array(StatusPageSnapshotComponent),
	/** Open incidents, upcoming and active maintenance, and recently resolved ones; newest first. */
	incidents: Schema.Array(StatusPageSnapshotIncident),
	/**
	 * Incidents and maintenance that started, or were still open, in the last
	 * `STATUS_PAGE_HISTORY_DAYS`, newest first. Older snapshots carry none.
	 */
	incidentHistory: Schema.Array(StatusPageIncidentHistoryEntry).pipe(
		Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
	),
})
export type StatusPageSnapshot = typeof StatusPageSnapshot.Type

/** The credentials only the edge holds. */
const SNAPSHOT_SECRETS = ["breakGlassTokenSha256", "passwordHash"] as const

/** A snapshot as the API returns it to members: without the credentials the edge checks. */
export const StatusPagePublicSnapshot = StatusPageSnapshot.mapFields(Struct.omit(SNAPSHOT_SECRETS))
export type StatusPagePublicSnapshot = typeof StatusPagePublicSnapshot.Type

export const toPublicStatusPageSnapshot = (snapshot: StatusPageSnapshot): StatusPagePublicSnapshot =>
	Struct.omit(snapshot, SNAPSHOT_SECRETS)

/**
 * Written after each successful publish sweep. `probesSeenAt` is the newest scheduled check result
 * across all monitors: when the prober stops, every monitored page goes delayed together.
 */
export const StatusPagePublisherHeartbeat = Schema.Struct({
	at: Schema.Number,
	probesSeenAt: Schema.NullOr(Schema.Number),
})
export type StatusPagePublisherHeartbeat = typeof StatusPagePublisherHeartbeat.Type

/** An update posted straight to the status Worker while Maple is down; imported into Postgres later. */
export const StatusPageOverlayEntry = Schema.Struct({
	/** Random UUID; the import is idempotent on it. */
	id: Schema.String,
	at: Schema.Number,
	/** The incident to update; null opens a new one titled `title`. */
	incidentId: Schema.NullOr(Schema.String),
	title: Schema.NullOr(Schema.String),
	/** Null keeps the incident's current status (a new incident starts `investigating`). */
	status: Schema.NullOr(StatusPageIncidentStatus),
	/** Null keeps the incident's current impact (a new incident starts `major`). */
	impact: Schema.NullOr(StatusPageIncidentImpact),
	body: Schema.String,
	componentIds: Schema.Array(Schema.String),
})
export type StatusPageOverlayEntry = typeof StatusPageOverlayEntry.Type

export const StatusPageOverlay = Schema.Struct({ entries: Schema.Array(StatusPageOverlayEntry) })
export type StatusPageOverlay = typeof StatusPageOverlay.Type

const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const
const MAINTENANCE_STATUSES = ["scheduled", "in_progress", "completed"] as const

/** Whether a status belongs to the kind: incidents and maintenance have separate lifecycles. */
export const statusFitsKind = (kind: StatusPageIncidentKind, status: StatusPageIncidentStatus): boolean =>
	kind === "incident"
		? Arr.some(INCIDENT_STATUSES, (allowed) => allowed === status)
		: Arr.some(MAINTENANCE_STATUSES, (allowed) => allowed === status)

export interface IncidentTransitionContext {
	readonly scheduledStart: number | null
	readonly scheduledEnd: number | null
	readonly now: number
}

/**
 * Why a status change is refused, or null when allowed. Incidents move freely within their
 * lifecycle (back a step, reopen). Maintenance may not reopen into a status the minute sweep
 * would advance at once: scheduled needs a start ahead, a move into in progress an end ahead.
 */
export const incidentTransitionIssue = (
	kind: StatusPageIncidentKind,
	from: StatusPageIncidentStatus,
	to: StatusPageIncidentStatus,
	context: IncidentTransitionContext,
): string | null => {
	if (!statusFitsKind(kind, to))
		return `Status '${to}' does not apply to ${kind === "maintenance" ? "maintenance" : "an incident"}`
	if (kind === "incident") return null
	const { scheduledStart, scheduledEnd, now } = context
	if (to === "scheduled" && from !== "scheduled" && (scheduledStart === null || scheduledStart <= now))
		return "Maintenance whose start has passed can't go back to scheduled"
	if (to === "in_progress" && from !== "in_progress" && (scheduledEnd === null || scheduledEnd <= now))
		return "Maintenance whose window has ended can't be in progress; post Completed instead"
	return null
}

export const STATUS_PAGE_OVERLAY_MAX_ENTRIES = 50

/** The incident an overlay entry opens: keyed by the entry id so a later entry can update it. */
export const overlayIncidentId = (entryId: string): string => `bg-${entryId}`

/** Whether a status-page incident or maintenance status closes the item. */
export const isResolvedStatus = (status: StatusPageIncidentStatus): boolean =>
	status === "resolved" || status === "completed"

/** Break-glass entries already imported into the snapshot; the edge skips them. */
const importedEntryIds = (snapshot: StatusPageSnapshot): ReadonlySet<string> =>
	new Set(
		Arr.flatMap(snapshot.incidents, (incident) =>
			Arr.flatMap(incident.updates, (update) =>
				update.overlayEntryId === null ? [] : [update.overlayEntryId],
			),
		),
	)

/** Which incident an entry targets: `bg-<entry>` also matches the imported incident it opened. */
const matchesTarget = (incident: StatusPageSnapshotIncident, targetId: string): boolean =>
	incident.id === targetId ||
	(incident.openedByOverlayEntryId !== null &&
		overlayIncidentId(incident.openedByOverlayEntryId) === targetId)

/** The snapshot as visitors should see it, with break-glass updates not yet imported applied in order. */
export const applyOverlay = (
	snapshot: StatusPageSnapshot,
	overlay: StatusPageOverlay,
): StatusPageSnapshot => {
	const imported = importedEntryIds(snapshot)
	const entries = Arr.filter(overlay.entries, (entry) => !imported.has(entry.id)).sort((a, b) =>
		Num.subtract(a.at, b.at),
	)
	if (entries.length === 0) return snapshot
	const incidents = Arr.reduce(entries, snapshot.incidents, (list, entry) => {
		const targetId = entry.incidentId ?? overlayIncidentId(entry.id)
		const existing = Option.getOrUndefined(
			Arr.findFirst(list, (incident) => matchesTarget(incident, targetId)),
		)
		if (existing === undefined) {
			const status =
				entry.status !== null && statusFitsKind("incident", entry.status)
					? entry.status
					: "investigating"
			const opened: StatusPageSnapshotIncident = {
				id: targetId,
				kind: "incident",
				title: entry.title ?? "Service disruption",
				impact: entry.impact ?? "major",
				status,
				startedAt: entry.at,
				resolvedAt: isResolvedStatus(status) ? entry.at : null,
				scheduledStart: null,
				scheduledEnd: null,
				componentIds: entry.componentIds,
				openedByOverlayEntryId: entry.id,
				updates: [
					{
						id: entry.id,
						status,
						body: entry.body,
						at: entry.at,
						source: "break_glass",
						overlayEntryId: entry.id,
					},
				],
			}
			return [opened, ...list]
		}
		// A status from the other lifecycle (an incident status on maintenance) is ignored, not applied.
		const status =
			entry.status !== null && statusFitsKind(existing.kind, entry.status)
				? entry.status
				: existing.status
		const update: StatusPageSnapshotUpdate = {
			id: entry.id,
			status,
			body: entry.body,
			at: entry.at,
			source: "break_glass",
			overlayEntryId: entry.id,
		}
		return Arr.map(list, (incident) =>
			incident === existing
				? {
						...incident,
						title: entry.title ?? incident.title,
						impact: entry.impact ?? incident.impact,
						status,
						resolvedAt: isResolvedStatus(status) ? (incident.resolvedAt ?? entry.at) : null,
						componentIds:
							entry.componentIds.length > 0 ? entry.componentIds : incident.componentIds,
						updates: [update, ...incident.updates],
					}
				: incident,
		)
	})
	return { ...snapshot, incidents, components: withIncidentImpact(snapshot.components, incidents) }
}

const STATUS_RANK = {
	operational: 0,
	maintenance: 1,
	degraded: 2,
	partial_outage: 3,
	major_outage: 4,
} as const satisfies Record<StatusPageComponentStatus, number>

export const worstStatus = (statuses: ReadonlyArray<StatusPageComponentStatus>): StatusPageComponentStatus =>
	Arr.reduce<StatusPageComponentStatus, StatusPageComponentStatus>(
		statuses,
		"operational",
		(worst, status) => (STATUS_RANK[status] > STATUS_RANK[worst] ? status : worst),
	)

const IMPACT_STATUS = {
	none: "operational",
	minor: "degraded",
	major: "partial_outage",
	critical: "major_outage",
} as const satisfies Record<StatusPageIncidentImpact, StatusPageComponentStatus>

export const isActiveIncident = (incident: {
	readonly kind: StatusPageIncidentKind
	readonly status: StatusPageIncidentStatus
}): boolean =>
	incident.kind === "incident" ? incident.status !== "resolved" : incident.status === "in_progress"

/**
 * Whether a visitor sees the incident at `nowMs`: active, upcoming maintenance, or recently resolved.
 * The publisher and the editor's preview share it, so the preview never lists what the page hides.
 */
export const isListedIncident = (
	incident: {
		readonly published: boolean
		readonly kind: StatusPageIncidentKind
		readonly status: StatusPageIncidentStatus
		readonly scheduledEnd: number | null
		readonly resolvedAt: number | null
	},
	nowMs: number,
): boolean => {
	if (!incident.published) return false
	if (isActiveIncident(incident)) return true
	if (incident.kind === "maintenance" && incident.status === "scheduled") {
		return incident.scheduledEnd !== null && incident.scheduledEnd > nowMs
	}
	return (
		incident.resolvedAt !== null &&
		incident.resolvedAt >=
			Num.subtract(nowMs, Num.multiply(STATUS_PAGE_INCIDENT_HISTORY_DAYS, 86_400_000))
	)
}

/** What an active incident or maintenance does to the components it names. */
export const incidentComponentStatus = (incident: {
	readonly kind: StatusPageIncidentKind
	readonly impact: StatusPageIncidentImpact
}): StatusPageComponentStatus =>
	incident.kind === "maintenance" ? "maintenance" : IMPACT_STATUS[incident.impact]

/**
 * A component's status: the worst of its monitor (down is a major outage), a manual
 * override, and the active incidents or maintenance naming it.
 */
export const deriveComponentStatus = (input: {
	readonly monitorStatus: UptimeMonitorStatus | null
	readonly manualStatus: StatusPageComponentStatus | null
	readonly incidentStatuses: ReadonlyArray<StatusPageComponentStatus>
}): StatusPageComponentStatus =>
	worstStatus([
		input.monitorStatus === "down" ? "major_outage" : "operational",
		input.manualStatus ?? "operational",
		...input.incidentStatuses,
	])

const withIncidentImpact = (
	components: ReadonlyArray<StatusPageSnapshotComponent>,
	incidents: ReadonlyArray<StatusPageSnapshotIncident>,
): ReadonlyArray<StatusPageSnapshotComponent> => {
	const active = Arr.filter(incidents, isActiveIncident)
	// From `baseStatus`, not `status`: an incident the overlay resolves must stop counting.
	return Arr.map(components, (component) => ({
		...component,
		status: worstStatus([
			component.baseStatus,
			...Arr.map(
				Arr.filter(active, (incident) => incident.componentIds.includes(component.id)),
				incidentComponentStatus,
			),
		]),
	}))
}

/** The banner status: the worst component, or `operational` for an empty page. */
export const overallStatus = (snapshot: StatusPagePublicSnapshot): StatusPageComponentStatus =>
	worstStatus(Arr.map(snapshot.components, (component) => component.status))

/** Downtime share of a day's checks (about 15 minutes at one check a minute) that makes it `down`. */
export const DAY_DOWN_SHARE = 0.01
/** Failed share of a day's checks that makes it `degraded` while the monitor never went down. */
export const DAY_FAILED_SHARE = 0.05

export const DAY_STATE_RANK = {
	none: 0,
	ok: 1,
	maintenance: 2,
	degraded: 3,
	down: 4,
} as const satisfies Record<StatusPageDayState, number>

export const worstDayState = (states: ReadonlyArray<StatusPageDayState>): StatusPageDayState =>
	Arr.reduce<StatusPageDayState, StatusPageDayState>(states, "none", (worst, state) =>
		DAY_STATE_RANK[state] > DAY_STATE_RANK[worst] ? state : worst,
	)

/** What the checks alone say: scattered failed checks are noise, sustained ones and downtime are not. */
const checksDayState = (bar: StatusPageDayBar): StatusPageDayState => {
	if (bar.checks === 0) return "none"
	if (bar.downChecks >= Num.multiply(bar.checks, DAY_DOWN_SHARE)) return "down"
	if (bar.downChecks > 0 || bar.failures >= Num.multiply(bar.checks, DAY_FAILED_SHARE)) return "degraded"
	return "ok"
}

const INCIDENT_DAY_STATE = {
	operational: "none",
	maintenance: "maintenance",
	degraded: "degraded",
	partial_outage: "down",
	major_outage: "down",
} as const satisfies Record<StatusPageComponentStatus, StatusPageDayState>

/**
 * A day of a component's bar. `incident` is the worst status an incident or maintenance gave the
 * component that day (`operational` for none). Incidents raise the checks' verdict; maintenance
 * replaces it, since downtime it announced was planned.
 */
export const classifyDay = (
	bar: StatusPageDayBar,
	incident: StatusPageComponentStatus = "operational",
): StatusPageDayState => {
	const fromIncident = INCIDENT_DAY_STATE[incident]
	return fromIncident === "maintenance" ? fromIncident : worstDayState([fromIncident, checksDayState(bar)])
}

/** Checks that went wrong on a day: failed, or taken while down (a passing check can be one while it recovers). */
export const badChecks = (day: StatusPageDayBar): number => Num.max(day.failures, day.downChecks)

/** Share of checks that neither failed nor were taken while down, as a percentage; null when nothing was checked. */
export const uptimePercent = (days: ReadonlyArray<StatusPageDayBar>): number | null => {
	const checks = Arr.reduce(days, 0, (sum, day) => Num.sum(sum, day.checks))
	if (checks === 0) return null
	const bad = Arr.reduce(days, 0, (sum, day) => Num.sum(sum, badChecks(day)))
	return Num.multiply(Num.divideUnsafe(Num.subtract(checks, bad), checks), 100)
}

export const utcDay = (ms: number): string => Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(ms)))

/** The last `count` UTC days ending today, oldest first. */
export const lastDays = (nowMs: number, count: number): ReadonlyArray<string> =>
	Array.from({ length: count }, (_, index) =>
		utcDay(Num.subtract(nowMs, Num.multiply(Num.subtract(Num.decrement(count), index), 86_400_000))),
	)

/** One bar per day of the window, empty where no row exists. */
export const fillDays = (
	days: ReadonlyArray<string>,
	rows: ReadonlyArray<StatusPageDayBar>,
): ReadonlyArray<StatusPageDayBar> => {
	const byDay = new Map(Arr.map(rows, (row) => [row.day, row]))
	return Arr.map(days, (day) => byDay.get(day) ?? { day, checks: 0, failures: 0, downChecks: 0 })
}

export type StatusPageFreshness =
	| { readonly _tag: "live"; readonly updatedAt: number }
	| { readonly _tag: "delayed"; readonly updatedAt: number }

/**
 * Whether the page reflects live checks. `updatedAt` is when its state was last confirmed:
 * the publisher's last good sweep, and for a page with monitors also the newest probe result.
 * Either going quiet (Maple down, or the probes stopped) makes the page say so rather than look green.
 */
export const pageFreshness = (input: {
	readonly snapshot: StatusPageSnapshot
	readonly heartbeat: StatusPagePublisherHeartbeat | null
	readonly nowMs: number
}): StatusPageFreshness => {
	const publisherAt = Num.ReducerMax.combine(input.snapshot.generatedAt, input.heartbeat?.at ?? 0)
	const monitored = Arr.some(input.snapshot.components, (component) => component.monitored)
	const probesSeenAt = input.heartbeat?.probesSeenAt ?? null
	// Monitors with no probe time to confirm them (heartbeat unreadable, or no probe ran) are not live.
	if (monitored && probesSeenAt === null) return { _tag: "delayed", updatedAt: publisherAt }
	const updatedAt =
		monitored && probesSeenAt !== null ? Num.ReducerMin.combine(publisherAt, probesSeenAt) : publisherAt
	return Num.subtract(input.nowMs, updatedAt) > STATUS_PAGE_STALE_AFTER_MS
		? { _tag: "delayed", updatedAt }
		: { _tag: "live", updatedAt }
}

export const STATUS_PAGE_BREAK_GLASS_PREFIX = "mstat_"

/** SHA-256 of the token, base64url: the token carries 256 random bits, so no key is needed. */
export const sha256Base64Url = async (value: string): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
	return Str.replace(
		/=+$/u,
		"",
	)(
		Str.replaceAll(
			"/",
			"_",
		)(Str.replaceAll("+", "-")(btoa(String.fromCharCode(...new Uint8Array(digest))))),
	)
}

/** Edge storage keys, shared by the publisher and the status Worker. */
export const StatusPageKeys = {
	host: (hostname: string) => `host:${Str.toLowerCase(hostname)}`,
	/**
	 * Path addressing (`/s/<address>`), for hosts without a page of their own such as workers.dev.
	 * The address is {@link statusPageAddress}; a bare slug is the key of a page published before
	 * slugs were per org, which the status Worker redirects to its current address.
	 */
	slug: (address: string) => `slug:${address}`,
	snapshot: (pageId: string) => `page:${pageId}:snapshot`,
	/**
	 * One key per break-glass entry, written once by the status Worker and deleted by the
	 * reconciler once a published snapshot carries it: nothing rewrites a shared value.
	 */
	overlayEntry: (pageId: string, entryId: string) => `overlay:${pageId}:${entryId}`,
	overlayPage: (pageId: string) => `overlay:${pageId}:`,
	overlayAll: "overlay:",
	heartbeat: "meta:heartbeat",
	/** R2 copy of the snapshot, read when KV fails. */
	snapshotObject: (pageId: string) => `pages/${pageId}/snapshot.json`,
	hostObject: (hostname: string) => `hosts/${Str.toLowerCase(hostname)}`,
	slugObject: (address: string) => `slugs/${address}`,
} as const

/**
 * What the publisher leaves in R2 where it took a snapshot or a slug route off the edge. The
 * status Worker reads it as "not here" for certain, where a missing object could be an outage.
 */
export const STATUS_PAGE_TOMBSTONE = '{"gone":true}'

export const isStatusPageTombstone = (raw: string): boolean => Str.trim(raw) === STATUS_PAGE_TOMBSTONE

export const decodeStatusPageSnapshotJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StatusPageSnapshot),
)
export const decodeStatusPageOverlayEntryJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StatusPageOverlayEntry),
)
export const decodeStatusPageHeartbeatJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StatusPagePublisherHeartbeat),
)
