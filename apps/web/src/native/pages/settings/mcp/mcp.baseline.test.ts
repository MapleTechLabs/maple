// Baselines: the Foldkit /mcp page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as TabsUi from "@maple/views/ui/tabs"
import { Array as Arr, Effect, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as McpMessage from "../../../../page/settings/mcp/message"
import * as McpView from "../../../../page/settings/mcp/view"
import {
	init,
	type Message,
	type Model,
	toMcp,
	toSettings,
	update,
	view,
} from "../../../../page/settings/mcp-page"
import { Message as SettingsMessage } from "../../../../page/settings/message"
import { createdMcpKey, MCP_NOW, mcpConnections, mcpTools } from "./fixture-wire"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const FAILURE = toLoadFailure(new Error("The API is down"))

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)
const mcp = (message: McpMessage.Message) => toMcp(message)

const entered = steps(init({ _tag: "Mcp" }, context).model, [
	toSettings(SettingsMessage.ReadClock({ nowMs: MCP_NOW })),
])
const loaded = steps(entered, [
	mcp(McpMessage.Message.CompletedFetchConnections({ result: Result.succeed(mcpConnections()) })),
	mcp(McpMessage.Message.CompletedFetchTools({ result: Result.succeed(mcpTools()) })),
])
/** The client tab picked, with no click direction: the port's seeded tab has none either. */
const onClient = (model: Model, selected: string): Model => ({
	...model,
	mcp: {
		...model.mcp,
		client: TabsUi.init({ idBase: 12, values: ["claude-code", "cursor", "windsurf", "other"], selected }),
	},
})

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", entered],
	["loaded", loaded],
	[
		"failed",
		steps(entered, [
			mcp(McpMessage.Message.CompletedFetchConnections({ result: Result.fail(FAILURE) })),
			mcp(McpMessage.Message.CompletedFetchTools({ result: Result.fail(FAILURE) })),
		]),
	],
	[
		"empty",
		steps(entered, [
			mcp(McpMessage.Message.CompletedFetchConnections({ result: Result.succeed([]) })),
			mcp(McpMessage.Message.CompletedFetchTools({ result: Result.succeed([]) })),
		]),
	],
	["client-cursor", onClient(loaded, "cursor")],
	["client-windsurf", onClient(loaded, "windsurf")],
	["client-other", onClient(loaded, "other")],
	["tools-search", steps(loaded, [mcp(McpMessage.Message.ChangedToolSearch({ value: "error" }))])],
	["tools-search-miss", steps(loaded, [mcp(McpMessage.Message.ChangedToolSearch({ value: "zzz" }))])],
	[
		"tools-flipped",
		steps(loaded, [
			mcp(McpMessage.Message.ToggledToolGroup({ groupId: "errors" })),
			mcp(McpMessage.Message.ToggledToolGroup({ groupId: "logs" })),
			mcp(McpMessage.Message.ClickedShowAllTools({ groupId: "errors" })),
		]),
	],
	[
		"revoke-open",
		steps(loaded, [
			mcp(McpMessage.Message.ClickedRevoke({ connectionId: mcpConnections()[0]?.id ?? ("" as never) })),
		]),
	],
	["create-key-open", steps(loaded, [mcp(McpMessage.Message.ClickedCreateMcpKey())])],
	// The created key's dialog is held at the dialog level (`keys/__parity__/dialog-created.html`).
	["key-in-snippets", { ...loaded, mcp: { ...loaded.mcp, createdSecret: createdMcpKey().secret } }],
]

// A dialog opened by a message draws its first frame (`data-starting-style`); the baseline is the
// settled open dialog, as the port draws one mounted open.
const settled = (html: string) => Str.replaceAll(' data-starting-style=""', "")(html)

beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("Foldkit /mcp page baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(settled(await html(model))).toMatchFileSnapshot(`__parity__/${name}.html`)
	})

	// The tab alone, for a viewer who sees only their own clients (the page above holds every permission).
	it("member tab", async () => {
		await expect(
			await foldkitHtml((h: HtmlBuilder<unknown>) =>
				h.submodel({
					slotId: "tab",
					model: loaded.mcp,
					view: McpView.view,
					viewInputs: {
						grants: Policy.grantsOf(["org:member"]),
						nowMs: MCP_NOW,
						timeZone: "UTC",
					},
					toParentMessage: (m) => m,
				}),
			),
		).toMatchFileSnapshot("__parity__/member-tab.html")
	})
})
