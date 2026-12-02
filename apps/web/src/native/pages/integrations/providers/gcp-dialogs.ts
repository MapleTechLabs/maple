// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Removing a Google Cloud connection, as `view-gcp-dialogs`: a plain confirmation when nothing was
 * ever reported, else the cleanup script first and then the disconnect; and dismissing a removed
 * connection's cleanup script.
 */
import { FACTS } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector, V2GcpSetupScripts } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { TextLink } from "@maple/views/kit/TextLink"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { GCP_SCOPE_NAMES, gcpScopeLabel } from "../../../../page/infra-integrations/gcp/connector-state"
import { IAC_DOCS } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { neverReported } from "../../../../page/infra-integrations/gcp/integration/update-gcp"
import { gcpRemovalList } from "../../../../page/infra-integrations/gcp/setup-steps"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SetupStep, SetupSteps } from "../../../kit/SetupSteps"
import { DisconnectConfirm } from "../detail/IntegrationCard"
import { OpenCloudShellButton, ScriptBlock, SMALL } from "./gcp-parts"
import { type GcpDisconnect, GcpCardMessage as Msg } from "./gcp-model"
import { RemovalItem } from "./gcp-setup-methods"

type H = Html.H<Msg>

const DISCONNECT_ID = "gcp-disconnect"
const MUTED = typographyClass({ tone: "muted", className: "text-pretty" })

const fact = (h: H, term: string, detail: string) =>
	h.div.children(h.dt.class("font-medium").children(term), h.dd.class(MUTED).children(detail))

/** Nothing reported: the delete alone, with what it leaves behind. */
const QuietDisconnect = (h: H, connector: V2GcpConnector, state: GcpDisconnect | null) =>
	DisconnectConfirm(h, {
		provider: "gcp",
		id: DISCONNECT_ID,
		open: state !== null,
		isPending: state?.isPending === true,
		onClose: Msg.ClosedDisconnect(),
		onConfirm: Msg.ConfirmedDisconnect(),
		subject: gcpScopeLabel(connector),
		children: [
			h.dl
				.class(FACTS)
				.children(
					fact(h, "In Maple", "Removes the connection."),
					fact(
						h,
						"In Google Cloud",
						"Maple hasn't seen a setup finish or any data arrive. If you created anything, in the console or as code, delete it there. Maple also offers the cleanup script afterwards, which removes it however it was made.",
					),
				),
		],
	})

/** What the cleanup deletes: only the capabilities a run may have set up. */
const deletesText = (connector: V2GcpConnector): string =>
	`${Str.capitalize(
		Arr.join(
			Arr.filter(
				[
					connector.applied_logs_enabled === false
						? null
						: "the log sink, subscription, topic and push service account",
					connector.applied_metrics_enabled === false
						? null
						: "the read-only service account and its roles",
				],
				(part) => part !== null,
			),
			", and ",
		),
	)}.`

const scriptOf = (scripts: Keyed<V2GcpSetupScripts, LoadFailure>) => ({
	script: AsyncData.isSuccess(scripts.data) ? scripts.data.data.cleanup_script : null,
	failure: AsyncData.isFailure(scripts.data)
		? { message: scripts.data.error.message, isRetrying: false }
		: null,
})

const RemoveStep = (
	h: H,
	connector: V2GcpConnector,
	state: GcpDisconnect,
	scripts: Keyed<V2GcpSetupScripts, LoadFailure>,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) => {
	const cleaned = connector.applied_logs_enabled === false && connector.applied_metrics_enabled === false
	const { script, failure } = scriptOf(scripts)
	return SetupStep(
		h,
		{
			state: cleaned ? "done" : "current",
			title: ["Remove Maple's resources from Google Cloud"],
			hint:
				cleaned && connector.setup_reported_at !== null
					? [
							RelativeTime(h, {
								value: connector.setup_reported_at,
								prefix: "Cleaned up",
								...clock,
							}),
							".",
						]
					: [
							`Run the cleanup script in Cloud Shell, about ${connector.applied_logs_enabled === true ? "two minutes" : "a minute"}, or delete them in the console below. Set up with Terraform or Alchemy? `,
							TextLink(h, {
								href: `${IAC_DOCS}#change-or-remove`,
								tone: "inherit",
								className: "inline underline",
							})
								.attrs({ target: "_blank", rel: "noreferrer" })
								.children("Destroy it there"),
							", then disconnect.",
						],
		},
		cleaned
			? []
			: [
					h.dl
						.class("grid grid-cols-[auto_1fr] gap-x-3 text-xs/5")
						.children(
							h.dt.class("text-foreground").children("Deletes"),
							h.dd.class(MUTED).children(deletesText(connector)),
							h.dt.class("text-foreground").children("Keeps"),
							h.dd.class("text-muted-foreground").children("The APIs it switched on."),
						),
					ScriptBlock(
						h,
						{
							copyKey: "disconnect-cleanup",
							script,
							label: "cleanup script",
							failure,
							isShown: state.isScriptShown,
							onToggle: Msg.ClickedScriptToggle(),
							onRetry: Msg.ClickedScriptRetry(),
						},
						[OpenCloudShellButton(h, connector.project_id)],
					),
					h.details
						.class("text-xs/5")
						.children(
							h.summary
								.class("cursor-pointer text-foreground")
								.children("Delete them in the console instead"),
							h.ol
								.class("mt-2 flex list-decimal flex-col gap-2 pl-5")
								.children(
									...Arr.map(gcpRemovalList(connector, "all"), (item) =>
										RemovalItem(h, item),
									),
								),
						),
					h.p
						.class(cn(SMALL, "text-foreground-soft"))
						.children(
							connector.setup_reported_at === null
								? "Maple sees the cleanup script finish. Removed them another way? Disconnect anyway."
								: "Waiting for the cleanup script. This updates on its own.",
						),
				],
	)
}

/** The cleanup script first, then the disconnect. */
const CleanupDisconnect = (
	h: H,
	connector: V2GcpConnector,
	state: GcpDisconnect | null,
	scripts: Keyed<V2GcpSetupScripts, LoadFailure>,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	Dialog(h, {
		key: DISCONNECT_ID,
		props: { id: DISCONNECT_ID, kind: "dialog", open: state !== null, hasTrigger: false },
		onEmit: (event) =>
			event._tag === "RequestedClose" && state?.isPending !== true ? Msg.ClosedDisconnect() : undefined,
		view: (dialog) => {
			if (state === null) return h.text("")
			const cleaned =
				connector.applied_logs_enabled === false && connector.applied_metrics_enabled === false
			const busy = state.isPending
			const cancel = Button(h, { variant: "outline", isDisabled: busy, slot: "dialog-close" }, [
				"Cancel",
			])
			return (
				DialogPortal(h, dialog, { className: "sm:max-w-2xl" })?.children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", DISCONNECT_ID, "pr-8").children(
							`Disconnect ${GCP_SCOPE_NAMES[connector.scope_type]}`,
							" ",
							h.span.class("whitespace-nowrap").children(`${connector.scope_id}?`),
						),
					),
					DialogPanel(h, "dialog", DISCONNECT_ID).children(
						SetupSteps(h, { isTracked: true }).children(
							RemoveStep(h, connector, state, scripts, clock),
							SetupStep(
								h,
								{
									state: cleaned ? "current" : "pending",
									title: ["Disconnect from Maple"],
									hint: [
										"Maple stops accepting this connection's logs and reading its metrics. Data already in Maple is kept.",
									],
								},
								[],
							),
						),
						!cleaned &&
							h.p.class(cn(SMALL, "mt-4 flex items-start gap-1.5 text-foreground")).children(
								Icon(h, "AlertWarningIcon", {
									size: 12,
									className: "mt-1 shrink-0 text-severity-warn",
								}),
								connector.applied_logs_enabled === false
									? "If they're still there, disconnecting leaves the read-only service account in Google Cloud."
									: "If they're still there, disconnecting leaves Google Cloud publishing logs to Pub/Sub, billed by Google.",
							),
					),
					DialogFooter(h, "dialog").children(
						busy ? cancel : dialog.close(cancel),
						Button(
							h,
							{ variant: cleaned ? "destructive" : "destructive-outline", isLoading: busy },
							[cleaned ? "Disconnect" : "Disconnect anyway"],
						).on("click", Msg.ConfirmedDisconnect()),
					),
				) ?? h.text("")
			)
		},
	})

export const GcpDisconnectDialog = (
	h: H,
	connector: V2GcpConnector,
	state: GcpDisconnect | null,
	scripts: Keyed<V2GcpSetupScripts, LoadFailure>,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	neverReported(connector)
		? QuietDisconnect(h, connector, state)
		: CleanupDisconnect(h, connector, state, scripts, clock)

export const GcpDismissDialog = (h: H, isOpen: boolean) =>
	ConfirmDialog(h, {
		id: "gcp-dismiss-cleanup",
		open: isOpen,
		onClose: Msg.ClosedDismiss(),
		title: "Dismiss the cleanup script?",
		description:
			"Dismiss it once the cleanup has run. Maple keeps the script only here, so it can't be shown again.",
		tone: "default",
		hasIcon: false,
		confirmLabel: "Dismiss",
		onConfirm: Msg.ConfirmedDismiss(),
	})
