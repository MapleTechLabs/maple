// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { docsUrl } from "../../../kit/docs"
import { NO_KEYS, serverKey, type SetupKeys } from "../../../kit/guided-setup"
import { isOwnService, TEST_TRACE_SERVICE } from "../../../kit/own-services"
import { ingestUrl } from "../../../platform/ingest-url"
import { CredentialRow } from "../../../kit/CredentialRow"
import { ConnectInstructions, FrameworkIconStrip, FrameworkPicker } from "../../../kit/GuidedSetup"
import { INLINE_LINK_CLASS, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { AgentHandoff } from "../../onboarding/quick-start/AgentHandoff"
import { MappingDialog, MappingDialogEvents } from "./MappingDialog"
import {
	canManageRules,
	canRollKeys,
	canViewPublicKey,
	frameworkOf,
	type IngestionCtx,
	IngestionTabMessage as Msg,
} from "./model"
import { ingestKeyRows } from "./view-keys"
import { deleteMappingDialog, mappingsSection, recommendationsSection } from "./view-mappings"
import { deleteRuleDialog, ingestRulesSection } from "./view-rules"

type H = Html.H<Msg>

/** The org's own (non-`demo-`, non-`maple-test`) services and their span rate. */
const connectionOf = (ctx: IngestionCtx) => {
	const overview = ctx.queries.overview
	const rows = AsyncResult.isSuccess(overview) ? overview.value : []
	const real = Arr.filter(rows, (row) => isOwnService(row.serviceName))
	const keys = ctx.queries.keys
	return {
		isConnected: real.length > 0,
		serviceCount: real.length,
		spansPerMinute: Num.divideUnsafe(
			Arr.reduce(real, 0, (sum, row) => Num.sum(sum, row.spanCount)),
			60,
		),
		keys: AsyncResult.isSuccess(keys)
			? ({ privateKey: keys.value.private_key, publicKey: keys.value.public_key } satisfies SetupKeys)
			: NO_KEYS,
	}
}

const BANNER_CLASS = "flex-row items-center gap-3 px-4 py-2.5"

/** The status read failed with nothing shown yet: no claim either way about telemetry. */
const unknownStatusBanner = (h: H) =>
	Panel(h, { className: BANNER_CLASS }).children(
		StatusDot(h, { tone: "neutral", size: "lg" }),
		Typography(h, { size: "sm", weight: "medium", className: "whitespace-nowrap" }).children(
			"Status unknown",
		),
		Typography(h, { size: "xs", tone: "muted", truncate: true, className: "font-prose" }).children(
			"Couldn't check for incoming telemetry",
		),
	)

const statusBanner = (h: H, ctx: IngestionCtx) => {
	if (AsyncResult.isFailure(ctx.queries.overview)) return unknownStatusBanner(h)
	const connection = connectionOf(ctx)
	const spansPerMinute = Num.round(connection.spansPerMinute, 0)
	return Panel(h, { className: BANNER_CLASS }).children(
		connection.isConnected
			? StatusDot(h, { tone: "ok", size: "lg" })
			: Icon(h, "PulseIcon", { size: 12, className: "text-primary shrink-0" }),
		Typography(h, { size: "sm", weight: "medium", className: "whitespace-nowrap" }).children(
			connection.isConnected ? "Receiving telemetry" : "Waiting for telemetry",
		),
		Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true }).children(
			connection.isConnected
				? Arr.join(
						[
							countLabel(connection.serviceCount, "service"),
							...(spansPerMinute > 0 ? [`${formatNumber(spansPerMinute)} spans/min`] : []),
						],
						" · ",
					)
				: "watching for your first trace",
		),
		h.div.class("grow"),
		connection.isConnected &&
			LinkButton(h, { variant: "ghost-muted", size: "sm", className: "gap-1.5", href: "/traces" }, [
				"Explore traces",
				Icon(h, "ArrowRightIcon"),
			]),
	)
}

/** A one-line pointer under the keys: an icon, a sentence and a link out. */
const pointerRow = (h: H, options: Readonly<{ icon: IconName; text: string; href: string; link: string }>) =>
	HStack(h, { gap: "2", align: "center", className: "text-muted-foreground px-4 py-2.5 text-xs" }).children(
		Icon(h, options.icon, { size: 12, className: "shrink-0" }),
		h.span.class("grow font-prose").children(options.text),
		TextLink(h, {
			href: options.href,
			tone: "foreground",
			className: "shrink-0 whitespace-nowrap",
		}).children(options.link, Icon(h, "ChevronRightIcon", { size: 12 })),
	)

/** PrivateLink is set up per org by hand, so the request is an email with what we need to start. */
const PRIVATE_LINK_REQUEST_URL = `mailto:support@maple.dev?subject=${encodeURIComponent("AWS PrivateLink request")}&body=${encodeURIComponent("AWS region:\nAWS account ID that will connect:\nMaple organization:\n")}`

/** The OTLP endpoint plus the org's ingest keys. Members read the public key; engineers & admins see both. */
const endpointAndKeysSection = (h: H, ctx: IngestionCtx) => {
	const quickStart = AsyncResult.isSuccess(ctx.queries.quickStart) ? ctx.queries.quickStart.value : null
	const isChecklistHidden = quickStart?.checklistDismissed === true && !ctx.model.isChecklistReset
	return SettingsSection(
		h,
		{
			id: "ingestion-endpoint-heading",
			title: canViewPublicKey(ctx.props) ? "Endpoint & keys" : "Endpoint",
			description: ["Point your OTLP exporter at the endpoint and authenticate with an ingest key."],
			padded: false,
			actions: h.a
				.attrs({
					href: docsUrl("instrumentation"),
					target: "_blank",
					rel: "noopener noreferrer",
					class: cn("inline-flex items-center gap-1 text-xs whitespace-nowrap", INLINE_LINK_CLASS),
				})
				.children("Docs", Icon(h, "ExternalLinkIcon", { size: 12 })),
		},
		[
			h.div.class("divide-y").children(
				CredentialRow(h, {
					key: "endpoint",
					props: {
						label: "OTLP endpoint",
						badge: "HTTP",
						badgeClass: "text-muted-foreground",
						value: ingestUrl,
					},
				}),
				canViewPublicKey(ctx.props) && ingestKeyRows(h, ctx),
				pointerRow(h, {
					icon: "ConnectionIcon",
					text: "Give each sender its own token, rules and pause switch.",
					href: "/sources",
					link: "Manage sources",
				}),
				// PrivateLink reaches Maple's own ingest, so a self-hosted install has nothing to request.
				ctx.props.isHosted &&
					pointerRow(h, {
						icon: "LockIcon",
						text: "Sending from AWS? Reach Maple over PrivateLink, off the public internet. On request.",
						href: PRIVATE_LINK_REQUEST_URL,
						link: "Request PrivateLink",
					}),
				isChecklistHidden &&
					HStack(h, {
						gap: "2",
						align: "center",
						className: "text-muted-foreground px-4 py-2.5 text-xs",
					}).children(
						Icon(h, "CodeIcon", { size: 12, className: "shrink-0" }),
						h.span.class("grow font-prose").children("The Overview setup guide is hidden."),
						Button(h, { variant: "outline", size: "xs" }, ["Show setup guide"]).on(
							"click",
							Msg.ClickedResetOverviewChecklist(),
						),
					),
			),
		],
	)
}

const rollKeyDialog = (h: H, ctx: IngestionCtx) =>
	ConfirmDialog(h, {
		id: "ingestion-key-roll",
		open: ctx.model.isRollOpen,
		onClose: Msg.ClosedRoll(),
		title: `Regenerate ${ctx.model.rollType} key?`,
		description: [
			"This action cannot be undone. All existing integrations using this key will stop working immediately. You will need to update your",
			" ",
			ctx.model.rollType === "public" ? "client-side SDKs" : "server configurations",
			" with the new key.",
		],
		confirmLabel: "Regenerate key",
		onConfirm: Msg.ClickedConfirmRoll(),
		isPending: ctx.model.isRolling,
	})

const TEST_TRACE_NOTE = {
	Idle: "Verify your endpoint and ingest key right now by sending a sample trace from this page.",
	Sending: "Sending test trace…",
	Sent: `Sent as ${TEST_TRACE_SERVICE}. It appears in Traces within a few minutes.`,
} as const

const testTraceRow = (h: H, ctx: IngestionCtx, keys: SetupKeys) => {
	const apiKey = serverKey(keys)
	const { testTrace } = ctx.model
	const send = Button(
		h,
		{
			variant: "outline",
			size: "sm",
			isLoading: testTrace._tag === "Sending",
			isDisabled: apiKey === null,
		},
		[testTrace._tag === "Sent" ? "Send another" : "Send test trace"],
	)
	return HStack(h, {
		gap: "3",
		justify: "between",
		wrap: true,
		className: "border-t px-4 py-3",
	}).children(
		testTrace._tag === "Failed"
			? Typography(h, { size: "xs", tone: "error", as: "p", className: "min-w-48 flex-1" })
					.attr("role", "alert")
					.children(testTrace.message)
			: Typography(h, { size: "xs", tone: "muted", as: "p", className: "min-w-48 flex-1" })
					.attr("aria-live", "polite")
					.children(TEST_TRACE_NOTE[testTrace._tag]),
		apiKey === null ? send : send.on("click", Msg.ClickedSendTestTrace({ apiKey })),
	)
}

const addServiceSection = (h: H, ctx: IngestionCtx) => {
	const connection = connectionOf(ctx)
	const isOpen = !connection.isConnected || ctx.model.isSetupExpanded
	const framework = frameworkOf(ctx)
	return SettingsSection(
		h,
		{
			id: "ingestion-add-service-heading",
			title: connection.isConnected ? "Add another service" : "Send your first telemetry",
			description: [
				connection.isConnected
					? "Install steps for a new service, or let your coding agent wire it up for you."
					: "Point your OpenTelemetry SDK at Maple, or let your coding agent wire it up for you.",
			],
			padded: false,
		},
		[
			isOpen
				? h.div.children(
						// Its own wrapping row, so the chips never crowd the section heading.
						h.div.class(stripClass("header")).children(
							FrameworkPicker(h, {
								selected: framework,
								compact: true,
								onSelect: (selected) => Msg.ClickedFramework({ framework: selected }),
							}),
						),
						ConnectInstructions(h, {
							framework,
							keys: connection.keys,
							setupTab: ctx.model.setupTab,
							packageTab: ctx.model.packageTab,
							onSetupTab: (value) => Msg.PickedSetupTab({ value }),
							onPackageTab: (value) => Msg.PickedPackageTab({ value }),
							variant: "flush",
							agentPrompt: AgentHandoff(h, {
								key: "ingestion-agent-handoff",
								props: {
									surface: "ingestion_settings",
									publicKey: connection.keys.publicKey ?? "",
									showsProgress: true,
									isCompact: false,
								},
							}),
						}),
						testTraceRow(h, ctx, connection.keys),
					)
				: HStack(h, { gap: "3", className: "px-4 py-3" }).children(
						FrameworkIconStrip(h),
						h.span
							.class("text-muted-foreground min-w-0 grow truncate text-xs")
							.children("Node.js, Python, Go, Java, Ruby, the browser and more"),
						Button(h, { variant: "outline", size: "sm" }, [
							"Show setup",
							Icon(h, "ChevronRightIcon").attr("data-icon", "inline-end"),
						]).on("click", Msg.ClickedShowSetup()),
					),
		],
	)
}

const mappingDialog = (h: H, ctx: IngestionCtx) => {
	const opening = ctx.model.mappingDialog
	if (opening === null) return []
	return [
		MappingDialog(h, {
			key: `mapping-dialog-${opening.opening}`,
			props: { orgId: ctx.props.orgId, editing: opening.editing, open: ctx.model.isMappingOpen },
			onEmit: (event) =>
				MappingDialogEvents.match(event, {
					Saved: ({ isCreate }) => Msg.SavedMapping({ isCreate }),
					Closed: () => Msg.ClosedMappingDialog(),
				}),
		}),
	]
}

export const ingestionTabView = (h: H, ctx: IngestionCtx) =>
	SettingsSections<Msg, unknown>(h, [
		statusBanner(h, ctx),
		endpointAndKeysSection(h, ctx),
		addServiceSection(h, ctx),
		...recommendationsSection(h, ctx),
		ingestRulesSection(h, ctx),
		mappingsSection(h, ctx),
		...mappingDialog(h, ctx),
		deleteMappingDialog(h, ctx),
		...(canManageRules(ctx.props) ? [deleteRuleDialog(h, ctx)] : []),
		...(canRollKeys(ctx.props) ? [rollKeyDialog(h, ctx)] : []),
	])
