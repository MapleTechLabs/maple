// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Badge, Separator } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { PopoverDescription, PopoverTitle } from "@maple/views/kit/Popover"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { toneBoxClass } from "@maple/views/kit/ToneBox"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import { claudeCodeCommand, cursorInstallUrl, vscodeInstallUrl } from "../../page/kit/mcp-client-config"
import { isOwnService } from "../../page/kit/own-services"
import { ingestUrl } from "../../platform/ingest-url"
import { mcpUrl } from "../../platform/mcp-url"
import { AppRoute } from "../../route/app-route"
import { hrefOf } from "../../route/routers"

// The Connect panel's content (Effect UI), as `shell/connect-panel-view`'s `connectPanel`: the endpoint and
// keys, the live pill, the coding-agent prompt (a slot: the parent mounts the hand-off) and the MCP card.

export const POPOVER_ID = "shell-connect"

/** The setup keys: both for an engineer and up, the public key alone (`privateKey` null) for a member. */
export const ConnectKeys = Schema.Union([
	Schema.TaggedStruct("Loading", {}),
	Schema.TaggedStruct("Ready", { publicKey: Schema.String, privateKey: Schema.NullOr(Schema.String) }),
	Schema.TaggedStruct("Failed", {}),
])
export type ConnectKeys = typeof ConnectKeys.Type

export const ServiceRow = Schema.Struct({ serviceName: Schema.String, spanCount: Schema.Number })
export type ServiceRow = typeof ServiceRow.Type

/** What the panel draws from: its key read, the last hour's services and the reveal toggles. */
export type ConnectBody = Readonly<{
	keys: ConnectKeys
	services: ReadonlyArray<ServiceRow>
	isOverviewFailed: boolean
	isPublicKeyVisible: boolean
	isPrivateKeyVisible: boolean
}>

const MCP_ENDPOINT = `${mcpUrl}/mcp`
const MCP_COMMAND = claudeCodeCommand(MCP_ENDPOINT)

/** The endpoint field's input-group glyph size, so every copy button in the panel matches it. */
const COPY_CLASS = "shrink-0 [&_svg:not([class*='size-'])]:size-4"

/** The org's own services: seeded `demo-` ones and onboarding's test trace do not count as a connection. */
export const realServices = (body: ConnectBody) =>
	Arr.filter(body.services, (row) => isOwnService(row.serviceName))

/** Amber while waiting, green once telemetry is observed, grey when the read failed. */
const StatusPill = <M>(h: Html.H<M>, body: ConnectBody) => {
	const services = realServices(body)
	const isConnected = services.length > 0
	if (!isConnected && body.isOverviewFailed) {
		return Badge(h, { pill: true, variant: "meta", size: "dense", className: "gap-1.5" }).children(
			StatusDot(h, { tone: "neutral" }),
			"Status unknown",
		)
	}
	return Badge(h, {
		pill: true,
		size: "dense",
		className: cn("gap-1.5", toneBoxClass(isConnected ? "info" : "primary")),
	}).children(
		...(isConnected
			? [StatusDot(h, { tone: "ok" }), `Connected · ${countLabel(services.length, "service")}`]
			: [Icon(h, "ClockIcon", { size: 12, className: "size-3" }), "Waiting for telemetry"]),
	)
}

/** A labelled field whose value is still loading. */
const FieldSkeleton = <M>(h: Html.H<M>, label: string) =>
	h.div
		.class("space-y-1")
		.children(
			Typography(h, { size: "xs", tone: "muted" }).children(label),
			Skeleton(h, { className: "h-8 w-full" }),
		)

const settingsHref = (tab: "ingestion" | "mcp") => hrefOf(AppRoute.Settings({ search: { tab } }))

/** Members cannot read the org's ingest keys. */
const KeysUnavailable = <M>(h: Html.H<M>) =>
	h.p
		.class(
			"rounded-md border border-dashed bg-surface-sunken px-3 py-2 font-prose text-xs text-muted-foreground",
		)
		.children(
			"Ask an org admin for your ingest keys, or open ",
			TextLink(h, {
				href: settingsHref("ingestion"),
				tone: "foreground",
				weight: "medium",
				className: "underline hover:no-underline active:no-underline",
			})
				.attr("aria-label", "Ingestion settings")
				.children(
					"Settings",
					Icon(h, "ArrowRightIcon", { size: 12 }).attr("aria-hidden", "true"),
					"Ingestion",
				),
			".",
		)

export type ConnectMessages<M> = Readonly<{ revealPublicKey: M; revealPrivateKey: M }>

/** The endpoint and both keys, masked. */
const Credentials = <M>(h: Html.H<M>, body: ConnectBody, messages: ConnectMessages<M>) => {
	const { keys } = body
	return h.div.class("space-y-3").children(
		CopyableField(h, { id: "connect-ingest-endpoint", label: "Ingest endpoint", value: ingestUrl }),
		...(keys._tag === "Failed"
			? [KeysUnavailable(h)]
			: keys._tag === "Ready"
				? [
						CopyableField(h, {
							id: "connect-public-key",
							label: "Public key",
							value: keys.publicKey,
							masked: {
								isVisible: body.isPublicKeyVisible,
								onToggle: messages.revealPublicKey,
							},
						}),
						// A member reads the public key only; the private field is left out for them.
						...(keys.privateKey === null
							? []
							: [
									CopyableField(h, {
										id: "connect-private-key",
										label: "Private key",
										value: keys.privateKey,
										masked: {
											isVisible: body.isPrivateKeyVisible,
											onToggle: messages.revealPrivateKey,
										},
									}),
								]),
					]
				: [FieldSkeleton(h, "Public key"), FieldSkeleton(h, "Private key")]),
	)
}

type ClientMark = Readonly<{ name: IconName; className: string }>

/** `McpClientRow`: a client's mark and name, then its one way in. */
const ClientRow = <M>(h: Html.H<M>, mark: ClientMark, label: string, action: View.Content<M>) =>
	HStack(h, { gap: "2.5", align: "center", as: "li", className: "min-h-10 px-3 py-1.5" }).children(
		HStack(h, {
			align: "center",
			justify: "center",
			as: "span",
			className: "size-6 shrink-0 rounded-md border bg-background",
		}).children(Icon(h, mark.name, { size: 14, className: mark.className })),
		h.span.class("shrink-0 font-prose text-xs font-medium text-foreground").children(label),
		HStack(h, { gap: "1", align: "center", justify: "end", shrink: true, grow: true }).children(action),
	)

/** A copyable value at the end of a client row. */
const CopyAction = <M>(h: Html.H<M>, id: string, value: string, label: string) =>
	HStack(h, { gap: "1", align: "center", shrink: true }).children(
		h.code
			.class(
				"min-w-0 overflow-x-auto whitespace-nowrap font-mono text-2xs text-muted-foreground scroll-fade-x [scrollbar-width:none]",
			)
			.children(value),
		CopyButton(h, { key: id, props: { value, label, className: COPY_CLASS } }),
	)

/** A one-click install that hands the server entry to the editor. */
const InstallAction = <M>(h: Html.H<M>, href: string, label: string) =>
	LinkButton(h, { size: "xs", variant: "outline", className: "gap-1", href }, [
		label,
		Icon(h, "ExternalLinkIcon", { size: 12, className: "text-muted-foreground" }),
	])

/** Each client's fastest way to add Maple, the endpoint for any other. */
const McpCard = <M>(h: Html.H<M>) =>
	h.div
		.class("space-y-2")
		.children(
			HStack(h, { gap: "2", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { variant: "label" }, ["Connect your own agent · MCP"]),
				TextLink(h, {
					href: settingsHref("mcp"),
					tone: "muted",
					size: "xs",
					className: "shrink-0",
				}).children("All clients", Icon(h, "ArrowRightIcon", { size: 12 })),
			),
			Panel(h, { tone: "muted" }).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					ClientRow(
						h,
						{ name: "ClaudeIcon", className: "text-brand-claude" },
						"Claude Code",
						CopyAction(h, "connect-mcp-command", MCP_COMMAND, "Claude Code command"),
					),
					ClientRow(
						h,
						{ name: "CursorIcon", className: "text-foreground" },
						"Cursor",
						InstallAction(h, cursorInstallUrl(MCP_ENDPOINT), "Add to Cursor"),
					),
					ClientRow(
						h,
						{ name: "VsCodeIcon", className: "text-brand-vscode" },
						"VS Code",
						InstallAction(h, vscodeInstallUrl(MCP_ENDPOINT), "Add to VS Code"),
					),
					ClientRow(
						h,
						{ name: "ConnectionIcon", className: "text-primary" },
						"Any client",
						CopyAction(h, "connect-mcp-endpoint", MCP_ENDPOINT, "MCP endpoint"),
					),
				),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
				"Your client opens Maple in the browser to approve access.",
			),
		)

/** The footer's two links share one style. */
const LINK_CLASS =
	"font-prose text-muted-foreground underline underline-offset-2 hover:text-foreground active:text-foreground"

/** The panel, with the coding-agent prompt drawn by the caller. */
export const ConnectPanelContent = <M, R = never>(
	h: Html.H<M>,
	body: ConnectBody,
	messages: ConnectMessages<M>,
	agentPrompt: View.Content<M, R>,
) =>
	h.div.class("space-y-4").children(
		h.div
			.class("space-y-1.5")
			.children(
				HStack(h, { gap: "2", align: "start", justify: "between" }).children(
					PopoverTitle(h, POPOVER_ID, "text-base").children("Connect your app"),
					StatusPill(h, body),
				),
				PopoverDescription(h, POPOVER_ID, "text-xs").children(
					"Point your OpenTelemetry SDK at this endpoint to start streaming telemetry into Maple.",
				),
			),
		Credentials(h, body, messages),
		Separator(h, "horizontal"),
		h.div
			.class("space-y-2")
			.children(
				Eyebrow(h, { variant: "label" }, ["Use my coding agent"]),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
					"Paste this into Claude Code, Codex or Cursor. Your agent follows Maple's setup guide and checks that a real request arrives.",
				),
				agentPrompt,
			),
		McpCard(h),
		HStack(h, { align: "center", justify: "between", className: "text-xs" }).children(
			h.a.attrs({ href: settingsHref("ingestion"), class: LINK_CLASS }).children("Open setup guide"),
			h.a
				.attrs({
					href: "https://maple.dev/docs",
					target: "_blank",
					rel: "noopener noreferrer",
					class: LINK_CLASS,
				})
				.children("Documentation"),
		),
	)
