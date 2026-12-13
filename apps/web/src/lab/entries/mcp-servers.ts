// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import type { McpServerItem } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../island"
import { mcpServersPageSpec } from "../../pages/mcp"
import { MCP_NOW, SERVERS } from "../../pages/mcp/fixture-data"
import { type McpAnswers, mcpIslandLayers } from "../../pages/mcp/fixtures"
import { McpServersPageNoDeps } from "../../pages/mcp/McpServersPage"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp-servers?item=<state>&data=worst`: the MCP server list (Effect UI) inside the real shell.

const ITEMS = ["loaded", "empty", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

/** Long names, a busy fleet of servers, one that never errs and one that always does. */
const WORST: ReadonlyArray<McpServerItem> = Arr.map(Arr.range(1, 24), (index) => ({
	service: `payments-reconciliation-mcp-gateway-eu-central-${index}`,
	protocolVersion: Num.remainder(index, 2) === 0 ? "2025-06-18" : "2024-11-05",
	calls: Num.multiply(98_765, index),
	errors: index === 1 ? 98_765 : Num.multiply(index, 13),
	p95: Num.multiply(12_345_000_000, index),
	tools: Num.sum(40, index),
	topClient: Num.remainder(index, 3) === 0 ? "Python (httpx)" : "codex-mcp-client-with-a-very-long-name",
	topClientShare: Num.divideUnsafe(1, index),
	lastCallMs: Num.subtract(MCP_NOW, Num.multiply(index, 86_400_000)),
	spark: Arr.map(Arr.range(1, 30), (bucket) => Num.remainder(Num.multiply(bucket, index), 17)),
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
