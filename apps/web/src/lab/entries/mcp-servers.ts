// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import type { McpServerItem } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { mcpServersPageSpec } from "../../native/pages/mcp"
import { MCP_NOW, SERVERS } from "../../native/pages/mcp/fixture-data"
import { type McpAnswers, mcpIslandLayers } from "../../native/pages/mcp/fixtures"
import { McpServersPageNoDeps } from "../../native/pages/mcp/McpServersPage"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp-servers?item=<state>&data=worst`: the MCP server list (Effect UI) inside the real shell.

const ITEMS = ["loaded", "empty", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

/** Long names, a busy fleet of servers, one that never errs and one that always does. */
const WORST: ReadonlyArray<McpServerItem> = Arr.map(Arr.range(1, 24), (index) => ({
	service: `payments-reconciliation-mcp-gateway-eu-central-${index}`,
	protocolVersion: index % 2 === 0 ? "2025-06-18" : "2024-11-05",
	calls: 98_765 * index,
	errors: index === 1 ? 98_765 : index * 13,
	p95: 12_345_000_000 * index,
	tools: 40 + index,
	topClient: index % 3 === 0 ? "Python (httpx)" : "codex-mcp-client-with-a-very-long-name",
	topClientShare: 1 / index,
	lastCallMs: MCP_NOW - index * 86_400_000,
	spark: Arr.map(Arr.range(1, 30), (bucket) => (bucket * index) % 17),
}))

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination while reading /internal/mcp/servers"
				: "The warehouse is down",
		),
	)

const answersOf = (item: Item, data: LabData): McpAnswers => ({
	servers:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(failure(data))
				: () =>
						Effect.succeed({
							servers: item === "empty" ? [] : data === "worst" ? WORST : SERVERS,
						}),
})

export const lab = nativeShellLab("MCP servers", {
	path: "/lab/mcp-servers",
	items: ITEMS,
	route: AppRoute.McpServers({ search: {} }),
	orgId: "org_lab_mcp",
	page: (item, data) =>
		defineNativePage(
			"McpServers",
			McpServersPageNoDeps.pipe(Component.provide(mcpIslandLayers(answersOf(item, data)))),
			mcpServersPageSpec,
		),
})
