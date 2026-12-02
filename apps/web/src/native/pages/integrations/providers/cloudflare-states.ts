/** Cloudflare's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type { CloudflareIntegrationStatus, CloudflareUsageResponse } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { ZoneSortKey } from "../../../../page/infra-integrations/cloudflare/integration/cloudflare"
import { FAILURE, MEMBER } from "../detail/piece-states"
import {
	CF_ABSENT,
	CF_BACKFILLING,
	CF_COLLECTING,
	CF_DISCOVERING,
	CF_LIVE,
	CF_MIXED,
	CF_MULTI,
	CF_NEEDS_ACCESS,
	CF_NEEDS_ACCESS_EMPTY,
	CF_REVOKED,
	CF_USAGE,
	CF_USAGE_EMPTY,
} from "./cloudflare-fixtures-data"

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type CloudflareCase = Readonly<{
	/** Absent: the read never answers. */
	status?: Answer<CloudflareIntegrationStatus>
	usage?: Answer<CloudflareUsageResponse>
	grants?: ReadonlyArray<Policy.Permission>
	/** The zone board's status chip. */
	zoneFilter?: string
	zoneSearch?: string
	zoneSort?: ZoneSortKey
	workersExpanded?: boolean
	/** "Manage zones" open, with its name filter, a zone unticked, a save out or refused. */
	zones?: Readonly<{
		search?: string
		untick?: Readonly<{ accountId: string; zoneId: string }>
		isSaving?: boolean
		error?: string
	}>
	/** A feature switch flipped, its save out. */
	isFeatureSaving?: boolean
	/** A feature save refused with this message. */
	featureError?: string
}>

const ok = <A>(value: A) => ({ ok: value })
const live = { status: ok(CF_LIVE), usage: ok(CF_USAGE) } as const
const mixed = { status: ok(CF_MIXED), usage: ok(CF_USAGE) } as const

export const CLOUDFLARE_STATES: ReadonlyArray<readonly [string, CloudflareCase]> = [
	["loading", {}],
	["status-failed", { status: { failed: FAILURE } }],
	["not-connected", { status: ok(CF_ABSENT), usage: ok(CF_USAGE_EMPTY) }],
	["live", live],
	["usage-loading", { status: ok(CF_LIVE) }],
	["usage-failed", { status: ok(CF_LIVE), usage: { failed: FAILURE } }],
	["mixed", mixed],
	["backfilling", { status: ok(CF_BACKFILLING), usage: ok(CF_USAGE) }],
	["collecting", { status: ok(CF_COLLECTING), usage: ok(CF_USAGE_EMPTY) }],
	["discovering", { status: ok(CF_DISCOVERING), usage: ok(CF_USAGE_EMPTY) }],
	["needs-access", { status: ok(CF_NEEDS_ACCESS), usage: ok(CF_USAGE) }],
	["needs-access-empty", { status: ok(CF_NEEDS_ACCESS_EMPTY), usage: ok(CF_USAGE_EMPTY) }],
	["revoked", { status: ok(CF_REVOKED), usage: ok(CF_USAGE) }],
	["multi-account", { status: ok(CF_MULTI), usage: ok(CF_USAGE) }],
	["filter-issue", { ...mixed, zoneFilter: "issue" }],
	["search-no-match", { ...mixed, zoneSearch: "nothing.example" }],
	["sort-name", { ...mixed, zoneSort: "name" }],
	["workers-expanded", { ...live, workersExpanded: true }],
	["zones-dialog", { ...live, zones: {} }],
	["zones-dialog-multi", { status: ok(CF_MULTI), usage: ok(CF_USAGE), zones: { search: "site-1" } }],
	[
		"zones-dialog-saving",
		{ ...live, zones: { untick: { accountId: "acc_acme", zoneId: "z1" }, isSaving: true } },
	],
	[
		"zones-dialog-error",
		{
			...live,
			zones: {
				untick: { accountId: "acc_acme", zoneId: "z1" },
				error: "Only org admins can manage integrations",
			},
		},
	],
	["feature-saving", { ...live, isFeatureSaving: true }],
	["feature-error", { ...live, featureError: "Only org admins can manage integrations" }],
	["member", { ...live, grants: MEMBER }],
]

/** The page header's Cloudflare actions (Reconnect, Disconnect) and the shared confirmation. */
export type CloudflareHeaderCase = Readonly<{
	status: CloudflareIntegrationStatus
	isStarting?: boolean
	dialog?: "open" | "pending"
}>

export const CLOUDFLARE_HEADER_STATES: ReadonlyArray<readonly [string, CloudflareHeaderCase]> = [
	["single", { status: CF_LIVE }],
	["multi", { status: CF_MULTI }],
	["starting", { status: CF_LIVE, isStarting: true }],
	["dialog-single", { status: CF_LIVE, dialog: "open" }],
	["dialog-multi-pending", { status: CF_MULTI, dialog: "pending" }],
]
