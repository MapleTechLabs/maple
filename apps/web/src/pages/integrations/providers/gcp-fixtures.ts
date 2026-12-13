// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Google Cloud's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import { Number as Num, Effect, Layer } from "effect"
import { resolveWindow } from "../../../data/time-range"
import { Navigate, ShowToast } from "../../../app-requests"
import { GcpStatus } from "../../../queries/integrations"
import { TrackIntegration } from "../detail/detail-commands"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { gcpCardImpl } from "./gcp"
import { GcpCardDef } from "./gcp-def"
import { type GcpCardModel, type GcpConfigure, initGcpConfigure } from "./gcp-model"
import {
	ConfirmGcpRemoval,
	CopyGcpPrompt,
	DeleteGcpConnector,
	GcpFleet,
	GcpInventory,
	GcpLogVolume,
	GcpSetupScripts,
	ReadGcpRemoved,
	RetryGcpScripts,
	UpdateGcpConnector,
	CreateGcpConnector,
	WriteGcpRemoved,
} from "./gcp-queries"
import type { GcpAnswer, GcpCase, GcpConfigureCase } from "./gcp-states"

export const gcpProps = (
	c: Readonly<{ grants?: ReadonlyArray<Policy.Permission> }> = {},
): ProviderCardProps => ({
	integration: "gcp",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: false, isPending: false },
	connectedVersion: 0,
})

/** A read answering as the case has it; absent, it never answers (still loading). */
const answer = <A>(given: GcpAnswer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** Every read answering as `case` has it; writes never answer. */
export const gcpLayer = (c: GcpCase) =>
	Layer.mergeAll(
		GcpStatus.toLayer(() => answer(c.status)),
		GcpLogVolume.toLayer(() => answer(c.band?.logVolume)),
		GcpFleet.toLayer(() => answer(c.band?.fleet)),
		GcpInventory.toLayer(() => answer(c.band?.inventory)),
		GcpSetupScripts.toLayer(() => answer(c.disconnect?.scripts ?? c.configure?.scripts)),
		RetryGcpScripts.toLayer(() => Effect.void),
		DeleteGcpConnector.toLayer(() => Effect.never),
		UpdateGcpConnector.toLayer(() => Effect.never),
		CreateGcpConnector.toLayer(() => Effect.never),
		ConfirmGcpRemoval.toLayer(() => Effect.never),
		ReadGcpRemoved.toLayer(() => Effect.succeed(c.removed ?? [])),
		WriteGcpRemoved.toLayer(() => Effect.void),
		CopyGcpPrompt.toLayer(() => Effect.succeed(true)),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		TrackIntegration.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

const connectorOf = (c: GcpCase, n: number | undefined) =>
	c.status !== undefined && "ok" in c.status ? c.status.ok.connectors[Num.decrement(n ?? 1)] : undefined

const configureOf = (c: GcpCase, given: GcpConfigureCase): GcpConfigure | null => {
	const connector = connectorOf(c, given.connector)
	if (connector === undefined) return null
	const base = initGcpConfigure(connector, 1, given.isSaving === true)
	return {
		...base,
		chooseFlags: { ...base.chooseFlags, ...given.flags },
		filter: given.filter ?? base.filter,
		isFilterOpen: given.isFilterOpen === true,
		isConfirmOpen: given.isConfirmOpen === true,
		method: given.method ?? "script",
		connectionStage: given.stage === "method" ? "method" : "choose",
		rerun: given.stage === "choose" ? null : false,
		opened:
			given.stage === "apply" && given.opened !== undefined
				? {
						at: Num.subtract(INTEGRATIONS_NOW, given.opened.msAgo),
						rerun: given.opened.rerun,
						seen: connector.setup_reported_at,
					}
				: null,
		sinkExisted: connector.applied_logs_enabled === true,
		isScriptExpanded: given.isScriptExpanded === true,
		isPromptShown: given.prompt !== undefined,
		promptCopied: given.prompt ?? null,
		isConfirmingRemoval: given.isConfirmingRemoval === true,
	}
}

/** The card as `case` left it: its dialogs open, its wizard on a step. */
export const gcpModelOf = (c: GcpCase): GcpCardModel => {
	const disconnect = c.disconnect === undefined ? undefined : connectorOf(c, c.disconnect.connector)
	const configure = c.configure === undefined ? null : configureOf(c, c.configure)
	return {
		window: resolveWindow({ preset: "24h", snap: true, timeZone: "UTC" }, INTEGRATIONS_NOW),
		workloadFilter: c.workloadFilter?.value ?? "all",
		disconnect:
			disconnect === undefined
				? null
				: {
						id: disconnect.id,
						isScriptShown: c.disconnect?.isScriptShown === true,
						isPending: c.disconnect?.isPending === true,
					},
		removed: c.removed ?? [],
		dismissingId: c.isDismissOpen === true ? (c.removed?.[0]?.id ?? null) : null,
		configure,
		configureOpens: configure === null ? 0 : 1,
		isWriting: c.configure?.isSaving === true,
		clockMs: null,
		draft: null,
	}
}

export const seededGcpCard = (c: GcpCase) =>
	GcpCardDef.make({ ...gcpCardImpl, init: ($) => $.set(gcpModelOf(c)) })
