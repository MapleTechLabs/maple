/** Linear's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { Schema } from "effect"
import * as Policy from "@maple/domain/policy"
import { LinearIntegrationStatus } from "@maple/domain/http"
import { ABSENT, LINEAR_CONNECTED } from "../fixture-data"
import { FAILURE, MEMBER } from "../detail/piece-states"

export const LINEAR_REVOKED = Schema.decodeSync(LinearIntegrationStatus)({
	connected: true,
	workspaceName: "Acme Eng",
	connectedByUserId: null,
	revoked: true,
})

export const LINEAR_UNNAMED = Schema.decodeSync(LinearIntegrationStatus)({
	connected: true,
	workspaceName: null,
	connectedByUserId: null,
	revoked: false,
	features: {
		openIssuesEnabled: true,
		updateCommentsEnabled: false,
		reopenIssuesEnabled: true,
		resolveCommentsEnabled: true,
	},
})

export type LinearCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: Readonly<{ ok: LinearIntegrationStatus }> | Readonly<{ failed: typeof FAILURE }>
	grants?: ReadonlyArray<Policy.Permission>
	isStarting?: boolean
	dialog?: "open" | "pending"
	/** Reopening toggled off and saving, or that save failed. */
	save?: "saving" | "failed"
}>

export const SAVE_ERROR = "Linear is down"

export const LINEAR_STATES: ReadonlyArray<readonly [string, LinearCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: { ok: ABSENT.linear } }],
	["not-connected-member", { status: { ok: ABSENT.linear }, grants: MEMBER }],
	["starting", { status: { ok: ABSENT.linear }, isStarting: true }],
	["connected", { status: { ok: LINEAR_CONNECTED } }],
	["connected-member", { status: { ok: LINEAR_CONNECTED }, grants: MEMBER }],
	["revoked", { status: { ok: LINEAR_REVOKED } }],
	["unnamed", { status: { ok: LINEAR_UNNAMED } }],
	["reconnecting", { status: { ok: LINEAR_CONNECTED }, isStarting: true }],
	["disconnect-open", { status: { ok: LINEAR_CONNECTED }, dialog: "open" }],
	["disconnect-pending", { status: { ok: LINEAR_CONNECTED }, dialog: "pending" }],
	["saving", { status: { ok: LINEAR_CONNECTED }, save: "saving" }],
	["save-failed", { status: { ok: LINEAR_CONNECTED }, save: "failed" }],
]
