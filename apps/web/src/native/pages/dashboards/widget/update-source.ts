// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Raw SQL and PromQL editors' update: drafts, chips at the caret, and PromQL's completion list. */
import { Array as Arr, Option, Record as Rec, Result, String as Str } from "effect"
import {
	isRunnablePromql,
	promqlContextOf,
	promqlParseErrorOf,
	promqlSuggestionsOf,
	type PromqlState,
} from "../../../../page/dashboards/widget/promql"
import {
	type PromqlCompletionContext,
	promqlParseError,
} from "../../../../page/dashboards/widget/promql-complete"
import {
	DISCOVERY_PAGE,
	discoveryKey,
	discoveryRequestsFor,
} from "../../../../page/dashboards/widget/promql-suggest"
import { isRunnableSql, type RawSqlState } from "../../../../page/dashboards/widget/raw-sql"
import type { WidgetEditorModel } from "./def"
import {
	DelayPromqlParse,
	FetchPromqlDiscovery,
	FocusCaret,
	InsertSqlToken,
	PROMQL_TEXTAREA_ID,
	ReadPromqlCaret,
	SQL_TEXTAREA_ID,
	type WidgetEditorMessage,
} from "./messages"
import type { $ } from "./update"

const withSql = (model: WidgetEditorModel, change: (rawSql: RawSqlState) => RawSqlState) =>
	model.rawSql === null ? model : { ...model, rawSql: change(model.rawSql) }

/** The bucket input: empty is auto, anything else at least one second. */
const bucketOf = (value: string): number | null => (value === "" ? null : Math.max(1, Number(value)))

/** The min step input: empty is auto, anything else at least one second. */
const minStepOf = (value: string): number | null => {
	const parsed = Number(value)
	return value === "" || !Number.isFinite(parsed) ? null : Math.max(1, parsed)
}

/** The dashboard's variable names, which complete as `$name`. */
export const promqlVariablesOf = (model: WidgetEditorModel): ReadonlyArray<string> =>
	Arr.map(model.variables, (variable) => variable.name)

/** Keys that move the caret without an edit: the list follows the caret after them. */
const CARET_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"])

const NAME_TAIL = /^[A-Za-z0-9_:.]*/
// A duration stops before a subquery's `:` step.
const DURATION_TAIL = /^[A-Za-z0-9_]*/
const QUOTED_TAIL = { '"': /^(?:\\.|[^\\"\n])*/, "'": /^(?:\\.|[^\\'\n])*/, "`": /^[^`]*/ }

/** Where a pick's replacement ends: through the rest of the word (or quoted value) under the caret. */
const replaceEnd = (query: string, caret: number, context: PromqlCompletionContext): number => {
	const after = Str.slice(caret)(query)
	const tail =
		context.kind === "labelValue" && context.quote !== null
			? context.quote === "'"
				? QUOTED_TAIL["'"]
				: context.quote === "`"
					? QUOTED_TAIL["`"]
					: QUOTED_TAIL['"']
			: context.kind === "duration"
				? DURATION_TAIL
				: NAME_TAIL
	return caret + Option.match(Str.match(tail)(after), { onNone: () => 0, onSome: ([text]) => text.length })
}

/** The PromQL state set, and the discovery reads the open list still needs (asked once per session). */
const withPromql = ($: $, promql: PromqlState) => {
	const context = promqlContextOf(promql)
	const requests = context === null ? [] : discoveryRequestsFor(context, promql.discovery, promql.isSettled)
	const missing = Arr.filter(
		requests,
		(request) => !Arr.contains(promql.discovery.requested, discoveryKey(request)),
	)
	return $.evolve({
		promql: {
			...promql,
			discovery: {
				...promql.discovery,
				requested: [...promql.discovery.requested, ...Arr.map(missing, discoveryKey)],
			},
		},
	}).run(
		...Arr.map(missing, (request) =>
			FetchPromqlDiscovery.make({ key: discoveryKey(request), ...request, limit: DISCOVERY_PAGE }),
		),
	)
}

/** The highlighted (or picked) suggestion written over what the caret had typed. */
const accept = ($: $, promql: PromqlState, index: number) => {
	const context = promqlContextOf(promql)
	const suggestion = promqlSuggestionsOf(promql, promqlVariablesOf($.model))[index]
	if (context === null || suggestion === undefined)
		return $.evolve({ promql: { ...promql, completion: null } })
	const query = promql.draft.query
	const next =
		Str.slice(0, context.from)(query) +
		suggestion.insert +
		Str.slice(replaceEnd(query, promql.caret, context))(query)
	const caret = context.from + suggestion.insert.length
	const seq = promql.parseSeq + 1
	return withPromql($, {
		...promql,
		draft: { ...promql.draft, query: next },
		caret,
		parseSeq: seq,
		isSettled: false,
		// A call keeps the list open on its first argument.
		completion: Str.endsWith("(")(suggestion.insert) ? { activeIndex: 0 } : null,
	})
		.run(FocusCaret.make({ id: PROMQL_TEXTAREA_ID, caret }))
		.run(DelayPromqlParse.make({ seq }))
}

const pressed = ($: $, promql: PromqlState, key: string) => {
	const count = promqlSuggestionsOf(promql, promqlVariablesOf($.model)).length
	const active = promql.completion?.activeIndex ?? 0
	switch (key) {
		case " ":
			return $.run(ReadPromqlCaret.make({ id: PROMQL_TEXTAREA_ID, opens: true }))
		case "ArrowDown":
		case "ArrowUp": {
			const step = key === "ArrowDown" ? 1 : -1
			const activeIndex = count === 0 ? 0 : (active + step + count) % count
			return $.evolve({ promql: { ...promql, completion: { activeIndex } } })
		}
		case "Enter":
		case "Tab":
			return accept($, promql, active)
		default:
			return $.evolve({ promql: { ...promql, completion: null } })
	}
}

/** A PromQL message for an editor that holds a draft. */
const onPromql =
	<A>(step: ($: $, promql: PromqlState, payload: A) => ReturnType<typeof withPromql> | WidgetEditorModel) =>
	($: $, payload: A) =>
		$.model.promql === null ? $.model : step($, $.model.promql, payload)

type Payload<T extends WidgetEditorMessage["_tag"]> = Omit<Extract<WidgetEditorMessage, { _tag: T }>, "_tag">

export const sourceUpdate = {
	ChangedPreviewFailure: ($: $, { message }: Payload<"ChangedPreviewFailure">) =>
		$.evolve({ previewParseError: message === null ? null : promqlParseErrorOf(message) }),
	ChangedSql: ($: $, { value }: Payload<"ChangedSql">) =>
		$.set(withSql($.model, (sql) => ({ ...sql, draft: { ...sql.draft, sql: value } }))),
	ChangedSqlBucket: ($: $, { value }: Payload<"ChangedSqlBucket">) =>
		$.set(
			withSql($.model, (sql) => ({
				...sql,
				draft: { ...sql.draft, granularitySeconds: bucketOf(value) },
			})),
		),
	ClickedSqlToken: ($: $, { token }: Payload<"ClickedSqlToken">) =>
		$.model.rawSql === null
			? $.model
			: $.run(InsertSqlToken.make({ id: SQL_TEXTAREA_ID, sql: $.model.rawSql.draft.sql, token })),
	CompletedInsertSqlToken: ($: $, { sql, caret }: Payload<"CompletedInsertSqlToken">) =>
		$.set(withSql($.model, (raw) => ({ ...raw, draft: { ...raw.draft, sql } }))).run(
			FocusCaret.make({ id: SQL_TEXTAREA_ID, caret }),
		),
	ToggledSqlCollapsed: ($: $) =>
		$.set(withSql($.model, (sql) => ({ ...sql, isCollapsed: !sql.isCollapsed }))),
	ChangedPromqlLegend: onPromql(($, promql, { value }: Payload<"ChangedPromqlLegend">) =>
		$.evolve({ promql: { ...promql, draft: { ...promql.draft, legendFormat: value } } }),
	),
	ChangedPromqlMinStep: onPromql(($, promql, { value }: Payload<"ChangedPromqlMinStep">) =>
		$.evolve({ promql: { ...promql, draft: { ...promql.draft, minStepSeconds: minStepOf(value) } } }),
	),
	ChangedPromql: onPromql(($, promql, { value }: Payload<"ChangedPromql">) => {
		const seq = promql.parseSeq + 1
		return $.evolve({
			promql: { ...promql, draft: { ...promql.draft, query: value }, parseSeq: seq, isSettled: false },
		})
			.run(DelayPromqlParse.make({ seq }))
			.run(ReadPromqlCaret.make({ id: PROMQL_TEXTAREA_ID, opens: true }))
	}),
	ElapsedPromqlParseDelay: onPromql(($, promql, { seq }: Payload<"ElapsedPromqlParseDelay">) =>
		seq !== promql.parseSeq
			? $.model
			: withPromql($, { ...promql, parseError: promqlParseError(promql.draft.query), isSettled: true }),
	),
	GotPromqlCaret: onPromql(($, promql, { caret, opens }: Payload<"GotPromqlCaret">) =>
		withPromql($, {
			...promql,
			caret,
			completion: opens || promql.completion !== null ? { activeIndex: 0 } : null,
		}),
	),
	PressedPromqlKey: onPromql(($, promql, { key }: Payload<"PressedPromqlKey">) => pressed($, promql, key)),
	ReleasedPromqlKey: onPromql(($, promql, { key }: Payload<"ReleasedPromqlKey">) =>
		promql.completion !== null && CARET_KEYS.has(key)
			? $.run(ReadPromqlCaret.make({ id: PROMQL_TEXTAREA_ID, opens: false }))
			: $.model,
	),
	ClickedPromqlEditor: ($: $) => $.run(ReadPromqlCaret.make({ id: PROMQL_TEXTAREA_ID, opens: false })),
	BlurredPromqlEditor: onPromql(($, promql, _: Payload<"BlurredPromqlEditor">) =>
		$.evolve({ promql: { ...promql, completion: null } }),
	),
	PickedPromqlSuggestion: onPromql(($, promql, { index }: Payload<"PickedPromqlSuggestion">) =>
		accept($, promql, index),
	),
	CompletedFetchPromqlDiscovery: onPromql(
		($, promql, { key, result }: Payload<"CompletedFetchPromqlDiscovery">) =>
			// A failed read completes nothing rather than retrying on every keystroke.
			withPromql($, {
				...promql,
				discovery: {
					...promql.discovery,
					entries: Rec.set(
						promql.discovery.entries,
						key,
						Result.isSuccess(result) ? result.success : [],
					),
				},
			}),
	),
}

/** Run preview in Raw SQL or PromQL: the draft is staged, unless Apply would refuse it. */
export const runSourcePreview = ($: $, kind: "rawSql" | "promql") => {
	const model = $.model
	if (kind === "promql")
		return model.promql === null || !isRunnablePromql(model.promql)
			? model
			: $.evolve({ promql: { ...model.promql, staged: model.promql.draft } })
	return model.rawSql === null || !isRunnableSql(model.rawSql)
		? model
		: $.evolve({ rawSql: { ...model.rawSql, staged: model.rawSql.draft } })
}
