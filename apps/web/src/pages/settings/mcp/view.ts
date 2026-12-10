// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The MCP tab's markup: connect a client, the connected clients and the tool catalog. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { McpToolCatalogEntry } from "@maple/domain/http"
import type { V2McpConnection } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Label } from "@maple/views/kit/Label"
import { HStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { mcpUrl } from "../../../platform/mcp-url"
import {
	claudeCodeCommand,
	cursorInstallUrl,
	isMcpClient,
	MCP_CLIENTS,
	type McpClient,
	mcpClientConfig,
	vscodeInstallUrl,
} from "../../../kit/mcp-client-config"
import { REPLAY_BLOCK_CLASS } from "../../../kit/replay-privacy"
import { CodeBlock } from "../../../kit/CodeBlock"
import { INLINE_LINK_CLASS, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { CreateKeyDialog } from "../keys/CreateKeyDialog"
import { McpTabMessage, type McpTabModel, type McpTabProps } from "./McpTab"
import { connectedClientsSection } from "./view-clients"
import { toolsSection } from "./view-tools"

export type McpQueries = Readonly<{
	connections: AsyncResult.AsyncResult<ReadonlyArray<V2McpConnection>, LoadFailure>
	tools: AsyncResult.AsyncResult<ReadonlyArray<McpToolCatalogEntry>, LoadFailure>
}>

type H = Html.H<McpTabMessage>

const mcpEndpoint = `${mcpUrl}/mcp`
const CLIENT_VALUES = Arr.map(MCP_CLIENTS, (client) => client.id)
const CLIENT_LABELS = Arr.map(MCP_CLIENTS, (client) => client.label)
/** The client Tabs' id base. */
const TABS_ID_BASE = 12

const keysLink = (h: H) => h.a.attrs({ href: "/settings/keys", class: INLINE_LINK_CLASS }).children("Keys")

const snippet = (
	h: H,
	key: string,
	hint: ReadonlyArray<View.Content<McpTabMessage> | string>,
	code: string,
	language: string,
) =>
	h.div
		.class("space-y-2")
		.children(
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(hint),
			CodeBlock(h, { code, language, className: REPLAY_BLOCK_CLASS, copyKey: key }),
		)

const code = (h: H, text: string) => InlineCode(h).children(text)

const clientSnippets = (h: H, model: McpTabModel, client: McpClient) => {
	const apiKey = model.createdSecret ?? undefined
	const json = mcpClientConfig(client, mcpEndpoint, apiKey)
	switch (client) {
		case "claude-code":
			return [
				h.div
					.class("space-y-4")
					.children(
						snippet(
							h,
							"claude-code:0",
							["Run in your terminal"],
							claudeCodeCommand(mcpEndpoint, apiKey),
							"shell",
						),
						snippet(
							h,
							"claude-code:1",
							["Or add to ", code(h, ".mcp.json"), " in your project"],
							json,
							"json",
						),
					),
			]
		case "cursor":
			return [
				h.div.class("space-y-4").children(
					HStack(h, { gap: "3", align: "center", justify: "between", wrap: true }).children(
						Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "font-prose",
						}).children(
							"Install in one click, or paste the config into ",
							code(h, ".cursor/mcp.json"),
							".",
						),
						LinkButton(
							h,
							{
								href: cursorInstallUrl(mcpEndpoint, apiKey),
								variant: "outline",
								size: "sm",
								className: "gap-1.5",
							},
							[
								Icon(h, "CursorIcon", { size: 14 }),
								"Add to Cursor",
								Icon(h, "ExternalLinkIcon", {
									size: 12,
									className: "text-muted-foreground",
								}),
							],
						),
					),
					snippet(
						h,
						"cursor:0",
						[
							"Add to ",
							code(h, ".cursor/mcp.json"),
							" in your project, or",
							" ",
							code(h, "~/.cursor/mcp.json"),
							" for every project",
						],
						json,
						"json",
					),
				),
			]
		case "vscode":
			return [
				h.div.class("space-y-4").children(
					HStack(h, { gap: "3", align: "center", justify: "between", wrap: true }).children(
						Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "font-prose",
						}).children(
							"Install in one click, or paste the config into ",
							code(h, ".vscode/mcp.json"),
							".",
						),
						LinkButton(
							h,
							{
								href: vscodeInstallUrl(mcpEndpoint, apiKey),
								variant: "outline",
								size: "sm",
								className: "gap-1.5",
							},
							[
								Icon(h, "VsCodeIcon", { size: 14 }),
								"Add to VS Code",
								Icon(h, "ExternalLinkIcon", {
									size: 12,
									className: "text-muted-foreground",
								}),
							],
						),
					),
					snippet(
						h,
						"vscode:0",
						["Add to ", code(h, ".vscode/mcp.json"), " in your workspace"],
						json,
						"json",
					),
				),
			]
		case "windsurf":
			return [
				snippet(
					h,
					"windsurf:0",
					["Add to ", code(h, "~/.codeium/windsurf/mcp_config.json")],
					json,
					"json",
				),
			]
		case "other":
			return [
				snippet(
					h,
					"other:0",
					["Add the server URL to any client that supports remote MCP servers over HTTP"],
					json,
					"json",
				),
			]
	}
}

const oauthNote = (h: H, model: McpTabModel) =>
	model.createdSecret === null
		? h.p.children(
				"Client without OAuth?",
				" ",
				TextLinkButton(h, { size: "xs", className: "align-baseline underline-offset-4" })
					.on("click", McpTabMessage.ClickedCreateMcpKey())
					.children("Create an MCP key"),
				" ",
				"in",
				" ",
				keysLink(h),
			)
		: Typography(h, { tone: "muted", as: "p" }).children(
				"Key created and added to the snippets above. Manage it in",
				" ",
				keysLink(h),
				".",
			)

const connectSection = (h: H, model: McpTabModel) =>
	SettingsSection(
		h,
		{
			id: "mcp-connect-heading",
			title: "Connect a client",
			description: ["Add Maple as a remote MCP server in your editor or agent."],
		},
		[
			h.div.class("space-y-4").children(
				h.div.class("space-y-1.5").children(
					// A sans field label: mono is for the value, not its name.
					Label(h, {
						className: "block font-prose text-xs font-normal text-muted-foreground sm:text-xs",
					})
						.attr("for", "mcp-server-url")
						.children("Server URL"),
					CopyableField(h, { id: "mcp-server-url", value: mcpEndpoint, copyLabel: "Server URL" }),
				),
				TabsView(h, {
					idBase: TABS_ID_BASE,
					values: CLIENT_VALUES,
					selected: model.client,
					onSelect: (value) => McpTabMessage.SelectedClient({ value }),
					variant: "underline",
					labels: CLIENT_LABELS,
					panelClassName: "pt-3",
					panel: (value) => (isMcpClient(value) ? clientSnippets(h, model, value) : undefined),
				}),
				h.div
					.class("space-y-1 border-t pt-3 font-prose text-xs")
					.children(
						Typography(h, { tone: "muted", as: "p" }).children(
							"Your client opens Maple in the browser to approve access.",
						),
						oauthNote(h, model),
					),
			),
			CreateKeyDialog(h, {
				key: "mcp-create-key",
				props: { id: "mcp-create-key", open: model.isCreateKeyOpen, kind: "mcp", grants: [] },
				onEmit: {
					RequestedClose: () => McpTabMessage.ClosedCreateKey(),
					CreatedKey: ({ secret }) => McpTabMessage.CreatedKey({ secret }),
					FailedCreate: ({ title, description }) =>
						McpTabMessage.FailedCreateKey({ title, description }),
				},
			}),
		],
	)

/** The line under the MCP page title. */
export const MCP_DESCRIPTION = "Let AI agents and editors query this org's telemetry over MCP."

export const mcpTabView = (h: H, model: McpTabModel, props: McpTabProps, queries: McpQueries) =>
	SettingsSections(h, [
		connectSection(h, model),
		connectedClientsSection(h, model, props, queries.connections),
		toolsSection(h, model, queries.tools),
	])
