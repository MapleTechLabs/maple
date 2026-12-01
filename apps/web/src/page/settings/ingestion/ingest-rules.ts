import { V2IngestRule, V2IngestRuleStats, V2IngestRuleSuggestions } from "@maple/domain/http/v2"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { Array, Clock, Effect, Option, Result, Schema } from "effect"
import { AsyncData, Command } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { LoadFailure, settleTo } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { hourWindow } from "../ingest-rule/impact"
import * as Dialog from "@maple/views/ui/dialog"
import * as Menu from "@maple/views/ui/menu"
import { PageOutMessage, type PageReturn } from "../../contract"
import { ruleHref } from "../ingest-rule/hrefs"

// The "Ingest rules" section of the ingestion tab: list, toggle, reorder and delete.

const RuleId = V2IngestRule.fields.id
export const RulesData = AsyncData.Schema(Schema.Array(V2IngestRule), LoadFailure)
export const StatsData = AsyncData.Schema(V2IngestRuleStats, LoadFailure)
export const SuggestionsData = AsyncData.Schema(V2IngestRuleSuggestions, LoadFailure)

export const Model = Schema.Struct({
	rules: RulesData.schema,
	/** Hits over the last 24 hours; a failure only blanks the column. */
	stats: StatsData.schema,
	/** Rules the last 24 hours suggest; a failure only hides them. */
	suggestions: SuggestionsData.schema,
	/** Rows with a toggle in flight. */
	pending: Schema.Array(Schema.String),
	isMoving: Schema.Boolean,
	menus: Schema.Record(Schema.String, Menu.Model),
	deleteDialog: Dialog.Model,
	deleting: Schema.NullOr(V2IngestRule),
	isDeleting: Schema.Boolean,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	CompletedFetch: { result: Schema.Result(Schema.Array(V2IngestRule), LoadFailure) },
	CompletedFetchStats: { result: Schema.Result(V2IngestRuleStats, LoadFailure) },
	CompletedFetchSuggestions: { result: Schema.Result(V2IngestRuleSuggestions, LoadFailure) },
	ClickedRetry: {},
	Toggled: { id: RuleId },
	CompletedToggle: { id: RuleId, result: Schema.Result(Schema.Void, LoadFailure) },
	GotRowMenuMessage: { menuId: Schema.String, message: Menu.Message },
	CompletedMove: { result: Schema.Result(Schema.Void, LoadFailure) },
	GotDeleteDialogMessage: { message: Dialog.Message },
	ClickedConfirmDelete: {},
	CompletedDelete: { result: Schema.Result(Schema.Void, LoadFailure) },
})
export type Message = typeof Message.Type

type Return = PageReturn<Model, Message>

const PAGE_LIMIT = 100

export const FetchIngestRules = Command.define("FetchIngestRules", {
	messages: [Message.CompletedFetch],
	execute: Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* collectV2Pages((cursor) =>
			client.ingestRules.list({
				query: cursor === undefined ? { limit: PAGE_LIMIT } : { limit: PAGE_LIMIT, cursor },
			}),
		)
	}).pipe(settleTo((result) => Message.CompletedFetch({ result }))),
})

/** The last 24 whole UTC hours, the current one included. */
export const FetchIngestRuleStats = Command.define("FetchIngestRuleStats", {
	messages: [Message.CompletedFetchStats],
	execute: Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const now = yield* Clock.currentTimeMillis
		return yield* client.ingestRules.stats({ query: hourWindow(now, 24) })
	}).pipe(settleTo((result) => Message.CompletedFetchStats({ result }))),
})

/** Rules the last 24 hours of stored logs and spans suggest. */
export const FetchIngestRuleSuggestions = Command.define("FetchIngestRuleSuggestions", {
	messages: [Message.CompletedFetchSuggestions],
	execute: Effect.flatMap(MapleApiV2Client, (client) => client.ingestRules.suggestions()).pipe(
		settleTo((result) => Message.CompletedFetchSuggestions({ result })),
	),
})

const ToggleIngestRule = Command.define("ToggleIngestRule", {
	args: { id: RuleId, isEnabled: Schema.Boolean },
	messages: [Message.CompletedToggle],
	execute: ({ id, isEnabled }) =>
		Effect.flatMap(MapleApiV2Client, (client) =>
			client.ingestRules.update({ params: { id }, payload: { enabled: isEnabled } }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedToggle({ id, result })),
		),
})

/** Writes the whole new order in one request, so a failure never leaves it half applied. */
const MoveIngestRules = Command.define("MoveIngestRules", {
	args: { ids: Schema.Array(RuleId) },
	messages: [Message.CompletedMove],
	execute: ({ ids }) =>
		Effect.flatMap(MapleApiV2Client, (client) => client.ingestRules.reorder({ payload: { ids } })).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedMove({ result })),
		),
})

const DeleteIngestRule = Command.define("DeleteIngestRule", {
	args: { id: RuleId },
	messages: [Message.CompletedDelete],
	execute: ({ id }) =>
		Effect.flatMap(MapleApiV2Client, (client) => client.ingestRules.delete({ params: { id } })).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedDelete({ result })),
		),
})

export const init = (): Model => ({
	rules: AsyncData.Loading(),
	stats: AsyncData.Loading(),
	suggestions: AsyncData.Loading(),
	pending: [],
	isMoving: false,
	menus: {},
	deleteDialog: Dialog.init("ingest-rule-delete", "alert-dialog"),
	deleting: null,
	isDeleting: false,
})

export const menuIdOf = (id: string) => `ingest-rule-row-${id}`

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const refreshed = (model: Model): Return => ({
	model: { ...model, rules: Option.getOrElse(AsyncData.revalidate(model.rules), () => model.rules) },
	commands: [FetchIngestRules()],
})

const liftDeleteDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, deleteDialog: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) =>
		Message.GotDeleteDialogMessage({ message }),
	),
})

const rulesOf = (model: Model) => AsyncData.getOrElse(model.rules, () => [])

/** Every rule id in the new order, with one rule moved one step; `[]` when it cannot move. */
export const moved = (rules: ReadonlyArray<V2IngestRule>, id: string, step: -1 | 1) => {
	const found = Array.findFirstIndex(rules, (rule) => rule.id === id)
	if (Option.isNone(found)) return []
	const index = found.value
	const target = index + step
	if (target < 0 || target >= rules.length) return []
	return Array.flatMap(rules, (rule, position) => {
		const next = position === index ? rules[target] : position === target ? rules[index] : rule
		return next === undefined ? [] : [next.id]
	})
}

const picked = (model: Model, menuId: string, value: string): Return =>
	Option.match(
		Array.findFirst(rulesOf(model), (rule) => menuIdOf(rule.id) === menuId),
		{
			onNone: () => ({ model }),
			onSome: (rule): Return => {
				if (value === "edit")
					return {
						model,
						outMessage: PageOutMessage.RequestedNavigation({
							url: ruleHref(rule.id),
							isReplace: false,
						}),
					}
				if (value === "delete")
					return liftDeleteDialog({ ...model, deleting: rule }, Dialog.open(model.deleteDialog))
				const ids = model.isMoving ? [] : moved(rulesOf(model), rule.id, value === "up" ? -1 : 1)
				return ids.length === 0
					? { model }
					: { model: { ...model, isMoving: true }, commands: [MoveIngestRules({ ids })] }
			},
		},
	)

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		CompletedFetch: ({ result }) => ({
			model: { ...model, rules: AsyncData.settle(model.rules, result) },
		}),
		CompletedFetchStats: ({ result }) => ({
			model: { ...model, stats: AsyncData.settle(model.stats, result) },
		}),
		CompletedFetchSuggestions: ({ result }) => ({
			model: { ...model, suggestions: AsyncData.settle(model.suggestions, result) },
		}),
		ClickedRetry: () => ({
			model: {
				...model,
				rules: AsyncData.Loading(),
				stats: AsyncData.Loading(),
				suggestions: AsyncData.Loading(),
			},
			commands: [FetchIngestRules(), FetchIngestRuleStats(), FetchIngestRuleSuggestions()],
		}),
		Toggled: ({ id }) =>
			Option.match(
				Array.findFirst(rulesOf(model), (rule) => rule.id === id),
				{
					onNone: () => ({ model }),
					onSome: (rule): Return =>
						model.pending.includes(id)
							? { model }
							: {
									model: { ...model, pending: [...model.pending, id] },
									commands: [ToggleIngestRule({ id, isEnabled: !rule.enabled })],
								},
				},
			),
		CompletedToggle: ({ id, result }) => {
			const settled = { ...model, pending: Array.filter(model.pending, (entry) => entry !== id) }
			return Result.match(result, {
				onSuccess: () => refreshed(settled),
				onFailure: (error): Return => ({
					model: settled,
					outMessage: toast("error", "Couldn't update ingest rule", error.message),
				}),
			})
		},
		GotRowMenuMessage: ({ menuId, message: child }) => {
			const step = Menu.update(model.menus[menuId] ?? Menu.init(menuId), child)
			const next = { ...model, menus: { ...model.menus, [menuId]: step.model } }
			const commands = Command.mapMessages(step.commands ?? [], (inner) =>
				Message.GotRowMenuMessage({ menuId, message: inner }),
			)
			if (step.outMessage?._tag !== "SelectedItem") return { model: next, commands }
			const after = picked(next, menuId, step.outMessage.value)
			return { ...after, commands: [...commands, ...(after.commands ?? [])] }
		},
		CompletedMove: ({ result }) => {
			const after = refreshed({ ...model, isMoving: false })
			return Result.isFailure(result)
				? {
						...after,
						outMessage: toast("error", "Couldn't reorder ingest rules", result.failure.message),
					}
				: after
		},
		GotDeleteDialogMessage: ({ message: child }) =>
			model.isDeleting && Dialog.isDismissal(child)
				? { model }
				: liftDeleteDialog(model, Dialog.update(model.deleteDialog, child)),
		ClickedConfirmDelete: () =>
			model.deleting === null || model.isDeleting
				? { model }
				: {
						model: { ...model, isDeleting: true },
						commands: [DeleteIngestRule({ id: model.deleting.id })],
					},
		CompletedDelete: ({ result }) =>
			Result.match(result, {
				onSuccess: (): Return => {
					const closed = liftDeleteDialog(
						{ ...model, isDeleting: false },
						Dialog.close(model.deleteDialog),
					)
					const after = refreshed(closed.model)
					return {
						...after,
						commands: [...(closed.commands ?? []), ...(after.commands ?? [])],
						outMessage: toast("success", "Ingest rule deleted"),
					}
				},
				onFailure: (error): Return => ({
					model: { ...model, isDeleting: false },
					outMessage: toast("error", "Couldn't delete ingest rule", error.message),
				}),
			}),
	})
