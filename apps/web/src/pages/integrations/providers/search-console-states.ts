/** Search Console's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type * as Policy from "@maple/domain/policy"
import { SearchConsoleAvailableSitesResponse, SearchConsoleIntegrationStatus } from "@maple/domain/http"
import { Number as Num, Schema } from "effect"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

const status = (fields: Partial<typeof SearchConsoleIntegrationStatus.Encoded>) =>
	Schema.decodeSync(SearchConsoleIntegrationStatus)({
		...Schema.encodeSync(SearchConsoleIntegrationStatus)(ABSENT.searchConsole),
		...fields,
	})

const site = (n: number, siteUrl: string, enabled: boolean, lastError: string | null = null) => ({
	id: `0b9c3f2e-1d4a-4c7b-9e21-3b5d7f9a1c2${n}`,
	siteUrl,
	permissionLevel: "siteOwner",
	enabled,
	watermarkDate: null,
	backfillDate: null,
	lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 3_600_000),
	lastError,
})

export const GSC_NOT_CONFIGURED = status({ configured: false })

export const GSC_CONNECTED = status({
	connected: true,
	accountEmail: "seo@acme.dev",
	sites: [site(1, "https://acme.dev/", true), site(2, "https://gone.acme.dev/", true)],
})

export const GSC_FAILING = status({
	connected: true,
	accountEmail: "seo@acme.dev",
	sites: [site(1, "https://acme.dev/", true, "Google answered 403")],
})

export const GSC_NONE_IMPORTED = status({ connected: true, accountEmail: "seo@acme.dev", sites: [] })
export const GSC_REVOKED = status({
	...Schema.encodeSync(SearchConsoleIntegrationStatus)(GSC_CONNECTED),
	revoked: true,
})

/** Google's list: the saved property, one more, and one the account has not verified. */
export const GSC_SITES = Schema.decodeSync(SearchConsoleAvailableSitesResponse)({
	sites: [
		{ siteUrl: "https://acme.dev/", permissionLevel: "siteOwner", selectable: true, enabled: true },
		{
			siteUrl: "https://blog.acme.dev/",
			permissionLevel: "siteFullUser",
			selectable: true,
			enabled: false,
		},
		{
			siteUrl: "sc-domain:acme.io",
			permissionLevel: "siteUnverifiedUser",
			selectable: false,
			enabled: false,
		},
	],
})
export const GSC_NO_SITES = Schema.decodeSync(SearchConsoleAvailableSitesResponse)({ sites: [] })

export type SearchConsoleCase = Readonly<{
	status?: Readonly<{ ok: SearchConsoleIntegrationStatus }> | Readonly<{ failed: typeof FAILURE }>
	/** Google's property list, read only for a manager on a live grant; absent: still loading. */
	sites?: Readonly<{ ok: SearchConsoleAvailableSitesResponse }> | Readonly<{ failed: typeof FAILURE }>
	grants?: ReadonlyArray<Policy.Permission>
	/** The page's popup attempt is out for Google. */
	isConnecting?: boolean
	dialog?: "open"
	/** The blog property ticked; `saving` also clicked Save. */
	draft?: "dirty" | "saving"
}>

export const SEARCH_CONSOLE_STATES: ReadonlyArray<readonly [string, SearchConsoleCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-configured", { status: { ok: GSC_NOT_CONFIGURED } }],
	["not-connected", { status: { ok: ABSENT.searchConsole } }],
	["not-connected-member", { status: { ok: ABSENT.searchConsole }, grants: MEMBER }],
	["connecting", { status: { ok: ABSENT.searchConsole }, isConnecting: true }],
	["sites-loading", { status: { ok: GSC_CONNECTED } }],
	["connected", { status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES } }],
	["sites-failed", { status: { ok: GSC_CONNECTED }, sites: { failed: FAILURE } }],
	["no-sites", { status: { ok: GSC_NONE_IMPORTED }, sites: { ok: GSC_NO_SITES } }],
	["dirty", { status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES }, draft: "dirty" }],
	["saving", { status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES }, draft: "saving" }],
	["failing", { status: { ok: GSC_FAILING }, sites: { ok: GSC_SITES } }],
	["reconnecting", { status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES }, isConnecting: true }],
	["revoked", { status: { ok: GSC_REVOKED } }],
	["member", { status: { ok: GSC_CONNECTED }, grants: MEMBER }],
	["member-none", { status: { ok: GSC_NONE_IMPORTED }, grants: MEMBER }],
	["disconnect-open", { status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES }, dialog: "open" }],
]
