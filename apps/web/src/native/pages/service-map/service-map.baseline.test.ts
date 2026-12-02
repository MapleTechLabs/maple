// Baselines: the Foldkit service map page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "@maple/views/service-map/graph/service-map-utils"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import * as Tabs from "@maple/views/ui/tabs"
import { Array as Arr, Option, Record as Rec, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/service-map/message"
import {
	CloudflareStats,
	DbSummary,
	MapBundle,
	type Model,
	PlanetScaleStats,
} from "../../../page/service-map/model"
import { init, update } from "../../../page/service-map/update"
import { view } from "../../../page/service-map/view"
import { MAP_FACETS_WINDOW, MAP_NOW, MAP_STATES, MAP_WINDOW, type MapAnswers } from "./states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const contextOf = (answers: MapAnswers): PageContext => ({
	orgId,
	pinnedNamespace: answers.pinnedNamespace ?? null,
	timeZone: "UTC",
})

const STORED = { prefs: { minTrafficPct: 0, collapsedNamespaces: [] }, snapshots: [] }
const failure = toLoadFailure(new Error("The warehouse is unavailable"))

const KeyArgs = Schema.Struct({ key: Schema.String })
const keyOf = (args: unknown) =>
	Option.match(Schema.decodeUnknownOption(KeyArgs)(args), { onNone: () => "", onSome: ({ key }) => key })

type Command = Readonly<{ name: string; args?: unknown }>

/** The fixture's answer to one of the page's Commands; none for one it leaves pending. */
const answer = (command: Command, answers: MapAnswers): ReadonlyArray<Message> => {
	const key = keyOf(command.args)
	switch (command.name) {
		case "ResolveServiceMapWindow":
			return [
				Message.CompletedResolveWindow({
					window: MAP_WINDOW,
					timeZone: "UTC",
					facetsWindow: MAP_FACETS_WINDOW,
					nowMs: MAP_NOW,
					mode: "Load",
				}),
			]
		case "ReadServiceMapStored":
			return [Message.CompletedReadStored({ stored: STORED })]
		case "FetchServiceMapFacets": {
			const facets = answers.facets
			if (facets === undefined || facets === "pending") return []
			return [
				Message.CompletedFetchFacets({
					key,
					result: facets === "failed" ? Result.fail(failure) : Result.succeed(facets),
				}),
			]
		}
		case "FetchServiceMapBundle": {
			const bundle = answers.bundle
			if (bundle === undefined || bundle === "pending") return []
			return [
				Message.CompletedFetchBundle({
					key,
					result:
						bundle === "failed" ? Result.fail(failure) : Result.succeed(new MapBundle(bundle)),
				}),
			]
		}
		default:
			return answerSide(command.name, key, answers)
	}
}

/** The integration reads (always empty here), the database summary and signal presence. */
const answerSide = (name: string, key: string, answers: MapAnswers): ReadonlyArray<Message> => {
	switch (name) {
		case "FetchServiceMapCloudflare":
			return [
				Message.CompletedFetchCloudflare({
					key,
					result: Result.succeed(new CloudflareStats({ services: [] })),
				}),
			]
		case "FetchServiceMapPlanetScale":
			return [
				Message.CompletedFetchPlanetScaleStats({
					key,
					result: Result.succeed(new PlanetScaleStats({ databases: [] })),
				}),
			]
		case "FetchPlanetScaleInventory":
			return [Message.CompletedFetchPlanetScaleInventory({ key, result: Result.succeed([]) })]
		case "FetchCloudflareHyperdrives":
			return [Message.CompletedFetchHyperdrives({ key, result: Result.succeed([]) })]
		case "FetchServiceDbQuerySummary": {
			const summary = answers.dbSummary
			if (summary === undefined || summary === "pending") return []
			return [
				Message.CompletedFetchDbSummary({
					key,
					result:
						summary === "failed" ? Result.fail(failure) : Result.succeed(new DbSummary(summary)),
				}),
			]
		}
		case "LoadServiceMapSignalPresence":
			return answers.presence === undefined
				? []
				: [Message.CompletedLoadSignalPresence({ result: Result.succeed(answers.presence) })]
		default:
			return []
	}
}

/** Runs `messages` and every Command they ask for, answered, until nothing is left to answer. */
const settle = (
	model: Model,
	messages: ReadonlyArray<Message>,
	answers: MapAnswers,
	context: PageContext,
): Model =>
	Arr.reduce(messages, model, (current, message) => {
		const next = update(current, message, context)
		const replies = Arr.flatMap(next.commands ?? [], (command) => answer(command, answers))
		return settle(next.model, replies, answers, context)
	})

const toMap = (message: ServiceMap.Message) => Message.GotMapMessage({ message })

const withPane = (model: Model): Model =>
	Option.match(model.map, {
		onNone: () => model,
		onSome: (map) => ({
			...model,
			map: Option.some({ ...map, canvas: { ...map.canvas, pane: { width: 1440, height: 800 } } }),
		}),
	})

/** ELK answers with the synchronous layout; the pane has a size and every card is measured. */
const reveal = (model: Model, answers: MapAnswers, context: PageContext): Model =>
	Option.match(model.map, {
		onNone: () => model,
		onSome: (map) => {
			const positions = Rec.fromEntries(
				computeNodePositions([...map.graph.nodes], [...map.graph.edges], {
					...DEFAULT_LAYOUT_CONFIG,
				}),
			)
			const laid = withPane(
				settle(
					model,
					[
						toMap(
							ServiceMap.Message.SucceededElkLayout({
								signature: map.graph.signature,
								positions,
							}),
						),
					],
					answers,
					context,
				),
			)
			const nodes = Option.match(laid.map, {
				onNone: () => [],
				onSome: (laidMap) => laidMap.graph.nodes,
			})
			const measured = Canvas.Message.MeasuredNodes({
				nodes: Arr.map(nodes, (node) => ({ id: node.id, width: 220, height: 61, handles: [] })),
			})
			return settle(
				laid,
				[toMap(ServiceMap.Message.GotCanvasMessage({ message: measured }))],
				answers,
				context,
			)
		},
	})

export const serviceMapFoldkitModel = (answers: MapAnswers): Model => {
	const context = contextOf(answers)
	const entered = init({ search: answers.search ?? {} }, context)
	const loaded = Arr.reduce(
		Arr.flatMap(entered.commands ?? [], (command) => answer(command, answers)),
		entered.model,
		(model, message) => settle(model, [message], answers, context),
	)
	const charted =
		answers.isChartReady === true
			? settle(
					loaded,
					[Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
					answers,
					context,
				)
			: loaded
	const revealed = answers.isRevealed === true ? reveal(charted, answers, context) : charted
	const selected =
		answers.selected === undefined
			? revealed
			: settle(
					revealed,
					[toMap(ServiceMap.Message.PickedNode({ nodeId: answers.selected }))],
					answers,
					context,
				)
	return answers.isInfrastructureTab === true
		? settle(
				selected,
				[Message.GotServiceTabsMessage({ message: Tabs.Message.ClickedTab({ index: 1 }) })],
				answers,
				context,
			)
		: selected
}

describe("service map baselines", () => {
	it.each(MAP_STATES)("draws %s", async (name, answers) => {
		const context = contextOf(answers)
		const html = await foldkitHtml<Message>((h) => view(serviceMapFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
