// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The /mcp page on fixture data, for its tests and lab entry: no API, no writes. */
import type { McpToolCatalogEntry } from "@maple/domain/http"
import type { V2McpConnection } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ListMcpConnections, ListMcpTools } from "../../../queries/mcp-settings"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { CreateApiKey } from "../keys/create-key"
import { MCP_NOW } from "./fixture-wire"
import { makeMcpPage } from "./McpPage"
import { type McpTabModel, RevokeMcpConnection, seededMcpTab } from "./McpTab"

export type McpAnswers = Readonly<{
	/** `null` never answers (still loading). */
	connections: Effect.Effect<ReadonlyArray<V2McpConnection>, LoadFailure> | null
	tools: Effect.Effect<ReadonlyArray<McpToolCatalogEntry>, LoadFailure> | null
	grants?: ReadonlyArray<Policy.Permission> | undefined
}>

const fixtureData = (answers: McpAnswers) =>
	Layer.mergeAll(
		ListMcpConnections.toLayer(() => answers.connections ?? Effect.never),
		ListMcpTools.toLayer(() => answers.tools ?? Effect.never),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		RevokeMcpConnection.toLayer(() => Effect.never),
		CreateApiKey.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const mcpFixtureLayer = (answers: McpAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; `requiresSession` reads the grants query. */
export const mcpFixtureProps = (orgId: string, requiresSession = false) => ({
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession }),
	media: DESKTOP_MEDIA,
})

/** The page with its tab entered with `seed`, not yet provided. */
export const seededMcpPage = (seed: Partial<McpTabModel> = {}) => makeMcpPage(seededMcpTab(seed), MCP_NOW)

/** The page on fixture data with the real app requests, for the shell lab. */
export const mcpIslandFixturePage = (answers: McpAnswers, seed: Partial<McpTabModel> = {}) =>
	seededMcpPage(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
