/**
 * The shared detail pieces' states (header, Connect button, card shell, status card, disconnect
 * dialog): the Foldkit baselines and the Effect UI parity test draw each from the same case.
 */
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Schema } from "effect"
import { RailwayIntegrationStatus } from "@maple/domain/http"
import type { ProviderId } from "../../../kit/providers"
import { ABSENT, INTEGRATIONS_NOW, LINEAR_CONNECTED } from "../fixture-data"
import type { StatusAnswers } from "../hub-states"

export const FAILURE = toLoadFailure(new Error("The API is down"))
export const MEMBER = Policy.grantsOf(["org:member"])

/** Railway connected, synced five minutes before the fixture clock. */
export const RAILWAY_CONNECTED = Schema.decodeSync(RailwayIntegrationStatus)({
	...Schema.encodeSync(RailwayIntegrationStatus)(ABSENT.railway),
	connected: true,
	workspaceNames: "Acme",
	connectedAt: Num.subtract(INTEGRATIONS_NOW, 86_400_000),
	lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 300_000),
})

export type HeaderCase = Readonly<{
	integration: ProviderId
	statuses: StatusAnswers
	grants?: ReadonlyArray<Policy.Permission>
	/** The connect start is in flight. */
	isStarting?: boolean
	/** A plain "Sync now" button in the actions slot. */
	hasAction?: boolean
	/** A custom status line ("Custom line") in place of the overview's. */
	hasStatusLine?: boolean
}>

export const HEADER_STATES: ReadonlyArray<readonly [string, HeaderCase]> = [
	["loading", { integration: "linear", statuses: {} }],
	["available", { integration: "linear", statuses: { linear: { ok: ABSENT.linear } } }],
	["starting", { integration: "linear", statuses: { linear: { ok: ABSENT.linear } }, isStarting: true }],
	["member", { integration: "linear", statuses: { linear: { ok: ABSENT.linear } }, grants: MEMBER }],
	// Railway has no Connect button: its token form is on the card.
	["no-connect", { integration: "railway", statuses: { railway: { ok: ABSENT.railway } } }],
	["failed", { integration: "linear", statuses: { linear: { failed: FAILURE } } }],
	["connected", { integration: "linear", statuses: { linear: { ok: LINEAR_CONNECTED } }, hasAction: true }],
	["synced", { integration: "railway", statuses: { railway: { ok: RAILWAY_CONNECTED } } }],
	[
		"status-line",
		{ integration: "railway", statuses: { railway: { ok: RAILWAY_CONNECTED } }, hasStatusLine: true },
	],
	["oauth-docs", { integration: "cloudflare", statuses: { cloudflare: { ok: ABSENT.cloudflare } } }],
]

export type CardCase = Readonly<{
	/** The shared disconnect dialog's integration, or none. */
	integration: "linear" | null
	hasBadge: boolean
	titleClassName?: string
	titleWraps?: boolean
	hasSummary: boolean
	summaryLayout?: "spaced" | "tight" | "stacked"
	notice?: "alert" | "error"
	hasBody?: boolean
	actionsAtEnd?: boolean
	hasAfterActions?: boolean
	contentGap?: string | null
	hasTable?: boolean
	hasFooter?: boolean
	dialog?: "open" | "pending"
}>

export const CARD_STATES: ReadonlyArray<readonly [string, CardCase]> = [
	["plain", { integration: "linear", hasBadge: true, hasSummary: true }],
	[
		"tight",
		{
			integration: "linear",
			hasBadge: true,
			titleWraps: false,
			titleClassName: "font-mono",
			hasSummary: true,
			summaryLayout: "tight",
			notice: "alert",
			hasBody: true,
		},
	],
	[
		"stacked",
		{
			integration: null,
			hasBadge: false,
			hasSummary: true,
			summaryLayout: "stacked",
			notice: "error",
			actionsAtEnd: true,
			hasAfterActions: true,
			contentGap: null,
			hasTable: true,
			hasFooter: true,
		},
	],
	["no-summary", { integration: null, hasBadge: true, hasSummary: false, contentGap: "gap-3" }],
	["dialog-open", { integration: "linear", hasBadge: true, hasSummary: true, dialog: "open" }],
	["dialog-pending", { integration: "linear", hasBadge: true, hasSummary: true, dialog: "pending" }],
]

export type StatusCardCase = Readonly<{
	answer: "loading" | "failed" | "ok" | "stale"
	stale?: "render" | "failure"
	customLoading?: boolean
}>

export const STATUS_CARD_STATES: ReadonlyArray<readonly [string, StatusCardCase]> = [
	["loading", { answer: "loading" }],
	["custom-loading", { answer: "loading", customLoading: true }],
	["failed", { answer: "failed" }],
	["ok", { answer: "ok" }],
	["stale-render", { answer: "stale" }],
	["stale-failure", { answer: "stale", stale: "failure" }],
]
