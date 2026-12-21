import { Command, Component, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Popover, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { Array as Arr, Duration, Effect, Schema, Stream } from "effect"
import { isPermissionDenied, retrieveSetupKeys } from "../data/ingest-keys"
import { pollTicks } from "../data/poll"
import { currentWindow, TimeWindow } from "../data/time-range"
import { readEffectiveTimeZone } from "../platform/time-zone"
import { AgentHandoff, agentHandoffLayers } from "../pages/onboarding/quick-start/AgentHandoff"
import { ConnectKeys, ConnectPanelContent, POPOVER_ID, ServiceRow } from "./connect-panel-view"

// The top bar's Connect button (Effect UI), as `shell/connect-panel`: a popover with the ingest endpoint and
// keys, the live connection pill and the MCP card. The parent holds `open` (navigation closes it); the
// panel's body is mounted per opening, so each open reads the keys again and closing drops its state.

export const ConnectMessage = UiSchema.TaggedEnum({
	LoadedKeys: { keys: ConnectKeys },
	ResolvedWindow: { window: TimeWindow },
	SucceededLoadOverview: { services: Schema.Array(ServiceRow) },
	FailedLoadOverview: {},
	/** `useIntervalRefresh(refresh, { intervalMs: 15000 })` while the panel is open and the tab shown. */
	TickedPoll: {},
	ClickedRevealPublicKey: {},
	ClickedRevealPrivateKey: {},
})
export type ConnectMessage = typeof ConnectMessage.Type

/** The setup keys; a 403 refusal becomes `Denied` (the settings note), any other failure stays `Failed`. */
export class FetchConnectKeys extends Command.Service<FetchConnectKeys>()("shell/FetchConnectKeys", {
	success: ConnectMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<Effect.Services<typeof retrieveSetupKeys>>(),
			(context) => () =>
				retrieveSetupKeys.pipe(
					Effect.map((keys) =>
						ConnectMessage.LoadedKeys({
							keys: { _tag: "Ready", publicKey: keys.publicKey, privateKey: keys.privateKey },
						}),
					),
					Effect.catch((error) =>
						Effect.succeed(
							ConnectMessage.LoadedKeys({
								keys: isPermissionDenied(error)
									? { _tag: "Denied" }
									: { _tag: "Failed", failure: toLoadFailure(error) },
							}),
						),
					),
					Effect.provideContext(context),
				),
		),
	)
}

/** The effective zone's last hour, snapped as a mounted `useEffectiveTimeRange` resolves it. */
export class ResolveConnectWindow extends Command.Service<ResolveConnectWindow>()(
	"shell/ResolveConnectWindow",
	{
		success: ConnectMessage,
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(readEffectiveTimeZone, (timeZone) =>
			currentWindow({ preset: "1h", snap: true, timeZone }),
		).pipe(Effect.map((window) => ConnectMessage.ResolvedWindow({ window }))),
	)
}

/** `getServiceOverviewResultAtom({ data: { startTime, endTime } })`, the pin applied ("top"). */
export class FetchConnectOverview extends Command.Service<FetchConnectOverview>()(
	"shell/FetchConnectOverview",
	{
		args: { window: TimeWindow, pinnedNamespace: Schema.NullOr(Schema.String) },
		success: ConnectMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<Effect.Services<ReturnType<typeof getServiceOverview>>>(),
			(context) =>
				({ window, pinnedNamespace }) =>
					getServiceOverview({
						data:
							pinnedNamespace === null ? window : { ...window, namespaces: [pinnedNamespace] },
					}).pipe(
						Effect.map((response) =>
							ConnectMessage.SucceededLoadOverview({
								services: Arr.map(response.data, (row) => ({
									serviceName: String(row.serviceName),
									spanCount: row.spanCount ?? 0,
								})),
							}),
						),
						Effect.orElseSucceed(() => ConnectMessage.FailedLoadOverview()),
						Effect.provideContext(context),
					),
		),
	)
}

export const ConnectBodyModel = Schema.Struct({
	keys: ConnectKeys,
	/** The last-hour overview; empty until it lands, kept when a poll fails. */
	services: Schema.Array(ServiceRow),
	/** Resolved on open and again on each 15 s poll. */
	window: Schema.NullOr(TimeWindow),
	/** An overview read is out: a poll waits for it, so a slow answer still lands. */
	isOverviewInFlight: Schema.Boolean,
	/** The last overview read failed: the pill says the status is unknown until one succeeds. */
	isOverviewFailed: Schema.Boolean,
	isPublicKeyVisible: Schema.Boolean,
	isPrivateKeyVisible: Schema.Boolean,
})
export type ConnectBodyModel = typeof ConnectBodyModel.Type

const POLL_INTERVAL = Duration.seconds(15)

const ConnectBodyDef = Html.component({
	name: "ConnectPanelBody",
	props: Schema.Struct({ orgId: Schema.String, pinnedNamespace: Schema.NullOr(Schema.String) }),
	model: ConnectBodyModel,
	message: ConnectMessage,
})

/** The panel's reads and toggles; mounting it is the panel opening. */
export const ConnectPanelBodyNoDeps = ConnectBodyDef.make({
	init: ($) =>
		$.set({
			keys: { _tag: "Loading" },
			services: [],
			window: null,
			isOverviewInFlight: false,
			isOverviewFailed: false,
			isPublicKeyVisible: false,
			isPrivateKeyVisible: false,
		}).run(FetchConnectKeys.make(), ResolveConnectWindow.make()),
	update: {
		LoadedKeys: ($, { keys }) => $.evolve({ keys }),
		// The open read and every poll: the overview follows the clock, not the window at open.
		ResolvedWindow: ($, { window }) =>
			$.evolve({ window, isOverviewInFlight: true }).run(
				FetchConnectOverview.make({ window, pinnedNamespace: $.props.pinnedNamespace }),
			),
		SucceededLoadOverview: ($, { services }) =>
			$.evolve({ services, isOverviewInFlight: false, isOverviewFailed: false }),
		// One failed poll keeps the services already found, so the pill does not un-detect them.
		FailedLoadOverview: ($) => $.evolve({ isOverviewInFlight: false, isOverviewFailed: true }),
		TickedPoll: ($) =>
			$.model.window === null || $.model.isOverviewInFlight
				? $.model
				: $.run(ResolveConnectWindow.make()),
		ClickedRevealPublicKey: ($) => $.evolve({ isPublicKeyVisible: !$.model.isPublicKeyVisible }),
		ClickedRevealPrivateKey: ($) => $.evolve({ isPrivateKeyVisible: !$.model.isPrivateKeyVisible }),
	},
	subscriptions: ($) => [
		// Paused while the tab is hidden or offline (`pollTicks`), from the first resolved window.
		$.model.window !== null &&
			Subscription.make("connect-poll", "open", () =>
				Stream.map(pollTicks(POLL_INTERVAL), () => ConnectMessage.TickedPoll()),
			),
	],
	view: (h, model) =>
		ConnectPanelContent(
			h,
			model,
			{
				revealPublicKey: ConnectMessage.ClickedRevealPublicKey(),
				revealPrivateKey: ConnectMessage.ClickedRevealPrivateKey(),
			},
			AgentHandoff(h, {
				key: "agent",
				props: {
					surface: "connect_panel",
					publicKey: model.keys._tag === "Ready" ? model.keys.publicKey : "",
					showsProgress: true,
					isCompact: false,
				},
			}),
		),
})

export const connectPanelLayers = [
	FetchConnectKeys.layer,
	ResolveConnectWindow.layer,
	FetchConnectOverview.layer,
	...agentHandoffLayers,
] as const

export const ConnectPanelBody = ConnectPanelBodyNoDeps.pipe(Component.provide(connectPanelLayers))

export type ConnectPanelInputs<M> = Readonly<{
	open: boolean
	orgId: string
	pinnedNamespace: string | null
	onOpenChange: (open: boolean) => M
}>

/** The popover frame: the Connect trigger and the portal holding `content` while open. */
export const ConnectPopover = <M, R = never>(
	h: Html.H<M>,
	inputs: Pick<ConnectPanelInputs<M>, "open" | "onOpenChange">,
	content: View.Content<M, R>,
) =>
	Popover(h, {
		key: POPOVER_ID,
		props: { id: POPOVER_ID, open: inputs.open, align: "end" },
		onEmit: (event): M | undefined => inputs.onOpenChange(event._tag === "RequestedOpen"),
		view: (popover) =>
			h.div.class("contents").children(
				PopoverWithTrigger(
					h,
					popover,
					// Outline: each page's own primary action keeps the orange; empty states carry the on-ramp.
					popover.trigger(
						Button(
							h,
							{ size: "sm", variant: "outline", className: "gap-2", slot: "popover-trigger" },
							[Icon(h, "ConnectionIcon", { className: "text-primary" }), "Connect"],
						),
					),
					PopoverPortal(h, popover, {
						// Wide enough to cover the page header actions under it, not leave a sliver of one showing.
						className: "w-[27.5rem] max-w-[calc(100vw-1rem)]",
						hasTitle: true,
						hasDescription: true,
					}).children(inputs.open && content),
				),
			),
	})

/** The popover trigger and, while open, the panel (keyed by org: another org's answers never land). */
export const ConnectPanel = <M>(h: Html.H<M>, inputs: ConnectPanelInputs<M>) =>
	ConnectPopover(
		h,
		inputs,
		ConnectPanelBody(h, {
			key: inputs.orgId,
			props: { orgId: inputs.orgId, pinnedNamespace: inputs.pinnedNamespace },
		}),
	)
