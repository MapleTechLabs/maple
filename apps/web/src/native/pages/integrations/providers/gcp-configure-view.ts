// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An existing connection's Edit data and Reconnect in one dialog, as `view-gcp-configure`: the data
 * step, the Method step, then the Set up step for the method; the save confirmation beside it.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector, V2GcpSetupScripts } from "@maple/domain/http/v2"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { isUnexpectedError } from "@maple/web-data/lib/error-messages"
import * as AsyncData from "@maple/views/data/async-data"
import { GCP_SCOPE_NAMES } from "../../../../page/infra-integrations/gcp/connector-state"
import { CONFIGURE_DIALOG_ID } from "../../../../page/infra-integrations/gcp/integration/gcp-configure"
import { ChooseConfirm, ChooseStage, ConfigureHeader, ConfigurePanel } from "./gcp-configure-choose"
import { MethodApplyStage, MethodStage, type SetupState } from "./gcp-configure-method"
import { ApplyStage } from "./gcp-configure-run"
import { type GcpConfigure, GcpCardMessage as Msg, shownConnector } from "./gcp-model"

type H = Html.H<Msg>

export type ConfigureInputs = Readonly<{
	connectors: ReadonlyArray<V2GcpConnector>
	metricsAvailable: boolean
	/** The Set up step's read, under the filter it was asked with. */
	scripts: Keyed<V2GcpSetupScripts, LoadFailure>
	nowMs: number
	timeZone: string
}>

/** Only a settled read counts: a held-over one is for another filter. */
export const setupState = (scripts: Keyed<V2GcpSetupScripts, LoadFailure>): SetupState => {
	const data = scripts.data
	if (AsyncData.isSuccess(data)) return { setup: data.data, failure: null }
	if (AsyncData.isFailure(data))
		return {
			setup: null,
			failure: {
				message: isUnexpectedError(data.error) ? "Couldn't load the script." : data.error.message,
				isRetrying: false,
			},
		}
	return { setup: null, failure: null }
}

const stages = (h: H, configure: GcpConfigure, inputs: ConfigureInputs, cancel: View.Content<Msg>) => {
	const connector = shownConnector(inputs.connectors, configure)
	if (connector === undefined)
		return [
			ConfigureHeader(h, ["Google Cloud"], 1),
			ConfigurePanel(h).children(Skeleton(h, { className: "h-40 w-full" })),
		]
	const title = [
		GCP_SCOPE_NAMES[connector.scope_type],
		" ",
		Typography(h, { mono: true, className: "whitespace-nowrap" }).children(connector.scope_id),
	]
	const opened = configure.opened
	if (opened === null)
		return configure.connectionStage === "choose"
			? ChooseStage(h, configure, connector, {
					title,
					metricsAvailable: inputs.metricsAvailable,
					cancel,
				})
			: MethodStage(h, configure, connector, title)
	const state = setupState(inputs.scripts)
	return configure.method === "script"
		? ApplyStage(h, configure, connector, {
				title,
				opened,
				nowMs: inputs.nowMs,
				timeZone: inputs.timeZone,
				script: state.setup?.setup_script ?? null,
				failure: state.failure,
			})
		: MethodApplyStage(h, configure, connector, { title, nowMs: inputs.nowMs, state })
}

/** The dialog every step renders in, open while the wizard is; the confirmation sits beside it. */
export const GcpConfigureDialogs = (h: H, configure: GcpConfigure | null, inputs: ConfigureInputs) => {
	const connector = configure === null ? undefined : shownConnector(inputs.connectors, configure)
	return [
		Dialog(h, {
			key: CONFIGURE_DIALOG_ID,
			props: { id: CONFIGURE_DIALOG_ID, kind: "dialog", open: configure !== null, hasTrigger: false },
			onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedConfigure() : undefined),
			view: (dialog) => {
				if (configure === null) return h.text("")
				// Cancel closes the wizard, except while a save is out.
				const button = Button(
					h,
					{ variant: "outline", isDisabled: configure.isSaving, slot: "dialog-close" },
					["Cancel"],
				)
				const cancel = configure.isSaving ? button : dialog.close(button)
				return (
					DialogPortal(h, dialog, {
						hasDescription: false,
						className: "font-display sm:max-w-2xl",
						nestedDialogs: configure.isConfirmOpen ? 1 : 0,
					})?.children(...stages(h, configure, inputs, cancel)) ?? h.text("")
				)
			},
		}),
		configure !== null && connector !== undefined && ChooseConfirm(h, configure, connector),
	]
}
