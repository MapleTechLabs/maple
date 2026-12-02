// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Google Cloud card's component definition (props, model, messages, queries) and the step
 * helpers its update shares: the wizard patched, opened, moved to Method, and a save sent.
 */
import { Command } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { Array as Arr, Struct } from "effect"
import { gcpNothingSeen } from "../../../../page/infra-integrations/gcp/connector-state"
import { CAPABILITIES } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { chooseChanges } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-derive"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { ShowToast } from "../../../app-requests"
import { GcpStatus } from "../../../queries/integrations"
import { canManageOf, ProviderCardEvents, ProviderCardProps } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	GcpCardMessage as Msg,
	GcpCardModel,
	type GcpConfigure,
	scriptsFilter,
	shownConnector,
} from "./gcp-model"
import {
	GcpFleet,
	GcpInventory,
	GcpLogVolume,
	GcpSetupScripts,
	UpdateGcpConnector,
	WriteGcpRemoved,
} from "./gcp-queries"
import { findConnector, openedConfigure } from "./gcp-rules"

const connectorsIn = (status: { readonly connectors: ReadonlyArray<V2GcpConnector> } | null | undefined) =>
	status?.connectors ?? []

export const GcpCardDef = Html.component({
	name: "GcpCard",
	props: ProviderCardProps,
	model: GcpCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		status: { query: GcpStatus, args: ({ props }) => ({ orgId: props.orgId }) },
		logVolume: {
			query: GcpLogVolume,
			args: ({ props, model, queries }) =>
				Arr.some(
					connectorsIn(successOf(keyedOf(queries.status).data)),
					(c) => c.last_log_received_at !== null,
				)
					? { orgId: props.orgId, window: model.window }
					: undefined,
		},
		fleet: {
			query: GcpFleet,
			args: ({ props, model, queries }) =>
				Arr.some(
					connectorsIn(successOf(keyedOf(queries.status).data)),
					(c) => c.last_metrics_received_at !== null,
				)
					? { orgId: props.orgId, window: model.window }
					: undefined,
		},
		inventory: {
			query: GcpInventory,
			args: ({ props, queries }) =>
				Arr.some(
					connectorsIn(successOf(keyedOf(queries.status).data)),
					(c) => c.last_metrics_received_at !== null,
				)
					? { orgId: props.orgId }
					: undefined,
		},
		disconnectScripts: {
			query: GcpSetupScripts,
			args: ({ props, model, queries }) => {
				const connector =
					model.disconnect === null
						? undefined
						: findConnector(
								connectorsIn(successOf(keyedOf(queries.status).data)),
								model.disconnect.id,
							)
				return connector === undefined || gcpNothingSeen(connector)
					? undefined
					: { orgId: props.orgId, id: connector.id, applicationLogs: null }
			},
		},
		configureScripts: {
			query: GcpSetupScripts,
			args: ({ props, model, queries }) => {
				const configure = model.configure
				const connector =
					configure === null || configure.opened === null
						? undefined
						: shownConnector(connectorsIn(successOf(keyedOf(queries.status).data)), configure)
				return configure === null || connector === undefined
					? undefined
					: {
							orgId: props.orgId,
							id: connector.id,
							applicationLogs: scriptsFilter(connector, configure),
						}
			},
		},
	},
})

export type Impl = Parameters<typeof GcpCardDef.make>[0]
export type Queries = Parameters<Parameters<typeof GcpCardDef.view>[0]>[0]["queries"]
export type Step = Parameters<Extract<Impl["update"], { readonly ClickedRetry: unknown }>["ClickedRetry"]>[0]

export const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data) ?? null
export const connectorsOf = (queries: Queries) => connectorsIn(statusOf(queries))
export const metricsAvailableOf = (queries: Queries) => statusOf(queries)?.metrics_available ?? false
export const nowOf = ($: Readonly<{ model: GcpCardModel; props: ProviderCardProps }>) =>
	$.model.clockMs ?? $.props.nowMs

export const reread = RetryStatuses.make({ names: ["gcp"] })

export const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** The wizard patched, while it is open. */
export const withConfigure = ($: Step, patch: (configure: GcpConfigure) => Partial<GcpConfigure>) =>
	$.model.configure === null
		? $
		: $.evolve({ configure: { ...$.model.configure, ...patch($.model.configure) } })

export const shownOf = ($: Step) =>
	$.model.configure === null ? undefined : shownConnector(connectorsOf($.queries), $.model.configure)

/** The wizard as it opens on a connection, or null when there is none or the viewer may not manage. */
export const configureFor = ($: Step, id: string, stage: "choose" | "apply") => {
	const connector = findConnector(connectorsOf($.queries), id)
	return connector === undefined || !canManageOf($.props)
		? null
		: openedConfigure($.model, connector, stage, nowOf($))
}

export const openConfigure = ($: Step, id: string, stage: "choose" | "apply") => {
	const configure = configureFor($, id, stage)
	return configure === null ? $ : $.evolve({ configure, configureOpens: configure.opens })
}

export const writeRemoved = ($: Step, removed: GcpCardModel["removed"]) =>
	WriteGcpRemoved.make({ orgId: $.props.orgId, removed })

/** The Method step, with whether a run was asked for when the data step was left. */
export const toMethod = ($: Step, rerun: boolean) =>
	withConfigure($, () => ({ connectionStage: "method", rerun, opened: null }))

/** Sends only what changed: the API leaves an omitted capability as it is. */
export const save = ($: Step) => {
	const configure = $.model.configure
	const connector = shownOf($)
	if (configure === null || connector === undefined || configure.isSaving) return $
	const draft = configure.chooseFlags
	const { changed } = chooseChanges(connector, draft)
	const payload = Struct.pick(
		draft,
		Arr.map(changed, (capability) => CAPABILITIES[capability].flag),
	)
	const opens = configure.opens
	return $.evolve({ isWriting: true, configure: { ...configure, isSaving: true } }).run(
		UpdateGcpConnector.make({ id: connector.id, payload }).pipe(
			Command.match({
				onSuccess: () => Msg.CompletedUpdate({ opens, flags: draft, error: null }),
				onFailure: (error) => Msg.CompletedUpdate({ opens, flags: draft, error: error.message }),
			}),
		),
	)
}
