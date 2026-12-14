// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The builder's preview beside the form, its publish bar, and the coding agent setup. */
import type { View } from "effect/ui"
import {
	StatusPageComponentId,
	StatusPageComponentStatus,
	StatusPageId,
	UptimeMonitorId,
} from "@maple/domain"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import {
	DEFAULT_STATUS_PAGE_THEME,
	STATUS_PAGE_PRESET_DEFAULTS,
	StatusPageSlug,
} from "@maple/domain/status-page"
import { previewSnapshot } from "@maple/status-page"
import { failureMessage } from "@maple/views/data/load-failure"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { docsUrl } from "../../../kit/docs"
import { claudeCodeCommand, cursorInstallUrl, vscodeInstallUrl } from "../../../kit/mcp-client-config"
import { monitorStatusOf } from "../model/shared/derive"
import { orNull } from "../model/shared/form"
import { mcpUrl } from "../../../platform/mcp-url"
import { AppRoute, hrefOf } from "../../../route"
import { AgentPromptButton } from "../../../kit/AgentPromptButton"
import { CodeBlock } from "../../../kit/CodeBlock"
import { SettingsSection } from "../../../kit/SettingsSection"
import { newStatusPageHref, publicUrlOf, STATUS_PAGE_BASE_URL, statusPagesHref } from "../api"
import { daysOf, previewDocument, previewTheme } from "../preview-model"
import { PreviewFrame } from "../preview-view"
import { statusPageAgentPrompt } from "./agent-prompt"
import { BuilderMessage as Msg } from "./messages"
import { type BuilderModel, orderedRows } from "./state"
import { type H, NumberedSteps } from "./view-form"

const isSlug = Schema.is(StatusPageSlug)
const decodeMonitorId = Schema.decodeUnknownOption(UptimeMonitorId)
const decodeStatus = Schema.decodeUnknownOption(StatusPageComponentStatus)
const DRAFT_PAGE_ID = Schema.decodeSync(StatusPageId)("00000000-0000-4000-8000-000000000000")
const draftComponentId = (index: number) =>
	Schema.decodeSync(StatusPageComponentId)(
		`00000000-0000-4000-8000-${Str.padStart(12, "0")(String(Num.increment(index)))}`,
	)

/** The draft as the public renderer draws it, with the monitors' history from the last preview. */
const draftDocument = (model: BuilderModel, monitors: ReadonlyArray<V2UptimeMonitor>): string => {
	const nowMs = model.nowMs ?? 0
	const snapshot = previewSnapshot({
		pageId: DRAFT_PAGE_ID,
		page: {
			name: Str.trim(model.name) === "" ? "Status page" : Str.trim(model.name),
			slug: isSlug(model.slug) ? model.slug : "preview",
			orgKey: Option.getOrElse(model.orgKey, () => ""),
			description: null,
			websiteUrl: null,
			logoUrl: null,
			logoDarkUrl: null,
			faviconUrl: null,
			supportUrl: null,
			privacyUrl: null,
			termsUrl: null,
			customDomain: null,
			visibility: "public",
			showPoweredBy: true,
			theme: previewTheme(
				{
					...DEFAULT_STATUS_PAGE_THEME,
					...STATUS_PAGE_PRESET_DEFAULTS[model.preset],
					preset: model.preset,
					appearance: model.appearance,
				},
				model.previewScheme,
			),
		},
		components: Arr.map(orderedRows(model), (row, index) => {
			const monitorId = Option.getOrNull(decodeMonitorId(row.form.monitorId))
			const days = daysOf(model.previewHistory, monitorId)
			return {
				id: draftComponentId(index),
				name: Str.trim(row.form.name) === "" ? "Untitled component" : Str.trim(row.form.name),
				description: orNull(row.form.description),
				group: orNull(row.form.group),
				monitorStatus: monitorStatusOf(monitors, monitorId),
				manualStatus: Option.getOrNull(decodeStatus(row.form.manualStatus)),
				showUptime: row.form.showUptime,
				monitored: monitorId !== null,
				...Option.match(Option.fromUndefinedOr(days), {
					onNone: () => undefined,
					onSome: (days) => ({ days }),
				}),
			}
		}),
		incidents: [],
		nowMs,
	})
	return previewDocument({
		snapshot,
		nowMs,
		isSelectable: false,
		publicUrl: isSlug(model.slug)
			? Option.getOrNull(publicUrlOf(STATUS_PAGE_BASE_URL, model.orgKey, model.slug))
			: null,
	})
}

export const PreviewPanel = (h: H, model: BuilderModel, monitors: ReadonlyArray<V2UptimeMonitor>) =>
	VStack(h, {
		gap: "3",
		shrink: true,
		as: "section",
		className: "pb-16 min-[1000px]:sticky min-[1000px]:top-0",
	})
		.attr("aria-labelledby", "status-page-builder-preview")
		.children(
			HStack(h, { gap: "3", justify: "between", className: "min-h-7" }).children(
				HStack(h, { gap: "2" }).children(
					Heading(h, {
						level: 2,
						variant: "subsection",
						id: "status-page-builder-preview",
					}).children("Preview"),
					Typography(h, { size: "xs", tone: "muted", mono: true })
						.attr("aria-live", "polite")
						.children(model.isPreviewLoading ? "Updating" : ""),
				),
				model.appearance === "auto" &&
					SegmentedSelect(h, {
						size: "xs",
						ariaLabel: "Preview mode",
						value: model.previewScheme,
						onChange: (scheme) => Msg.PickedPreviewScheme({ scheme }),
						options: [
							{ value: "light", label: "Light" },
							{ value: "dark", label: "Dark" },
						],
					}),
			),
			PreviewFrame(h, {
				title: "Status page preview",
				document: draftDocument(model, monitors),
				className: "h-[560px] min-[1000px]:h-[calc(100dvh-20rem)] min-[1000px]:min-h-[520px]",
			}),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				model.previewFailure === null
					? "Exactly what visitors get, with your monitors' real uptime."
					: `Uptime history unavailable: ${failureMessage(model.previewFailure)}`,
			),
		)

export const FooterBar = (h: H, model: BuilderModel, isReady: boolean) =>
	ActionBar(h, {
		label: "Publish",
		leading: [
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Nothing is public until you publish.",
			),
		],
		actions: [
			LinkButton(h, { size: "sm", variant: "ghost", href: statusPagesHref() }, ["Cancel"]),
			Button(
				h,
				{
					size: "sm",
					variant: "outline",
					isLoading: model.submitting === "draft",
					isDisabled: !isReady,
				},
				["Save as draft"],
			).on("click", Msg.ClickedSubmit({ mode: "draft" })),
			Button(h, { size: "sm", isLoading: model.submitting === "publish", isDisabled: !isReady }, [
				"Publish page",
			]).on("click", Msg.ClickedSubmit({ mode: "publish" })),
		],
	})

const MCP_ENDPOINT = `${mcpUrl}/mcp`
const AGENT_PROMPT = statusPageAgentPrompt(MCP_ENDPOINT)

const AGENT_STEPS: ReadonlyArray<string> = [
	"Connects the Maple MCP if your agent does not have it yet.",
	"Asks whether to manage the page as code (Terraform or Alchemy, when your repo uses them) or directly through the MCP.",
	"Finds the endpoints your customers depend on and proposes an uptime monitor for each, and the components the page lists.",
	"Sets up the page, private until you approve it, and matches its colors, font and logo to your product.",
	"For a page your customers read, sets up your domain and gives you the DNS records to add.",
	"Publishes only after you approve.",
]

const AgentStep = (
	h: H,
	options: Readonly<{ id: string; title: string; description: string }>,
	children: ReadonlyArray<View.Content<Msg>>,
) =>
	SettingsSection(h, { id: options.id, title: options.title, description: [options.description] }, [
		VStack(h, { gap: "3" }).children(children),
	])

export const AgentSetup = (h: H) =>
	VStack(h, { gap: "8", className: "max-w-3xl pb-16" }).children(
		AgentStep(
			h,
			{
				id: "status-page-agent-mcp",
				title: "1. Connect the Maple MCP",
				description:
					"Your agent works on the page through the Maple MCP. Skip this if it is connected already; the prompt checks first.",
			},
			[
				CodeBlock(h, {
					code: claudeCodeCommand(MCP_ENDPOINT),
					language: "Claude Code",
					lang: "bash",
					copyKey: "mcp-command",
				}),
				HStack(h, { gap: "2", wrap: true }).children(
					LinkButton(h, { size: "sm", variant: "outline", href: cursorInstallUrl(MCP_ENDPOINT) }, [
						Icon(h, "CursorIcon"),
						"Add to Cursor",
					]),
					LinkButton(h, { size: "sm", variant: "outline", href: vscodeInstallUrl(MCP_ENDPOINT) }, [
						Icon(h, "VsCodeIcon"),
						"Add to VS Code",
					]),
					Typography(h, { size: "xs" }).children(
						TextLink(h, {
							href: hrefOf(AppRoute.Settings({ search: { tab: "mcp" } })),
							tone: "muted",
						}).children("Other clients"),
					),
				),
			],
		),
		AgentStep(
			h,
			{
				id: "status-page-agent-prompt",
				title: "2. Give your agent this prompt",
				description:
					"Run it in the repository of the product the page is for, so the agent can read its endpoints and brand.",
			},
			[
				AgentPromptButton(h, { key: "agent-prompt", props: { prompt: AGENT_PROMPT } }),
				CodeBlock(h, {
					code: AGENT_PROMPT,
					language: "Prompt",
					isPlain: true,
					bodyClassName: "max-h-72",
					copyKey: "agent-prompt-copy",
				}),
			],
		),
		AgentStep(
			h,
			{
				id: "status-page-agent-steps",
				title: "What your agent does",
				description:
					"It asks before each choice. The page shows up under Status pages as soon as the agent creates it.",
			},
			[
				NumberedSteps(h, AGENT_STEPS),
				Typography(h, { size: "xs", as: "div" }).children(
					HStack(h, { gap: "4", wrap: true }).children(
						TextLink(h, { href: docsUrl("statusPages"), tone: "muted" }).children(
							"Status pages docs",
						),
						TextLink(h, { href: newStatusPageHref("manual"), tone: "muted" }).children(
							"Set it up in the dashboard instead",
						),
					),
				),
			],
		),
	)
