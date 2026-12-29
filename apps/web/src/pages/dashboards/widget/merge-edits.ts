/** The editor's edits put onto the widget as stored now, so a teammate's changes elsewhere on it stay. */
import { DashboardWidgetSchema } from "@maple/domain/http"
import { dataSourceQuerySet } from "@maple/widgets/dashboard"
import { encodeJson } from "@maple/views/data/request-key"
import { Array as Arr, Equal, Option, Record as Rec, Result, Schema } from "effect"
import { deriveDefaultWidgetTitle, loadQueryDrafts } from "./drafts"
import type { Widget } from "./lowering"

/** `untouched` and `edited` are the editor's own output, so what it only normalizes is no edit. */
export const WidgetEdits = Schema.Struct({
	/** The widget as the editor opened it. */
	opened: DashboardWidgetSchema,
	/** What Apply would write with nothing edited. */
	untouched: DashboardWidgetSchema,
	/** What Apply writes. */
	edited: DashboardWidgetSchema,
	/** Whether the title field was left empty, so `edited` is named after its query. */
	isTitleDerived: Schema.Boolean,
})
export type WidgetEdits = typeof WidgetEdits.Type

type Json = Readonly<Record<string, unknown>>

/** The four versions of one value. */
type Versions<A> = Readonly<{ opened: A; untouched: A; edited: A; current: A }>

const isJson = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const isString = Schema.is(Schema.String)
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const decodeWidget = Schema.decodeUnknownOption(DashboardWidgetSchema)

/** As it is stored: no present-`undefined` keys. */
const jsonOf = (widget: Widget): Json => decodeJson(encodeJson(widget))

const jsonOrEmpty = (value: unknown): Json => (isJson(value) ? value : {})

const eachOf = <A, B>({ opened, untouched, edited, current }: Versions<A>, f: (a: A) => B): Versions<B> => ({
	opened: f(opened),
	untouched: f(untouched),
	edited: f(edited),
	current: f(current),
})

/** Merged key by key; every other value is taken whole. */
const NESTED: ReadonlyArray<string> = ["display", "display.chartPresentation"]

const LABELS: Rec.ReadonlyRecord<string, string> = {
	dataSource: "query",
	visualization: "chart type",
	"display.chartId": "chart type",
	timeRange: "time range",
	"display.title": "title",
	"display.description": "description",
	"display.unit": "unit",
	"display.thresholds": "thresholds",
}

const labelOf = (path: string) => Option.getOrElse(Rec.get(LABELS, path), () => "display settings")

/** The edit wins over what it was made on; a value both sides changed differently is a conflict. */
const picked = (path: string, versions: Versions<unknown>): Result.Result<unknown, string> => {
	const { opened, untouched, edited, current } = versions
	if (NESTED.includes(path)) return merged(`${path}.`, eachOf(versions, jsonOrEmpty))
	// A teammate's save elsewhere on the widget normalizes this value, as `untouched` does.
	if (Equal.equals(current, opened) || Equal.equals(current, untouched)) return Result.succeed(edited)
	return Equal.equals(untouched, edited) || Equal.equals(current, edited)
		? Result.succeed(current)
		: Result.fail(labelOf(path))
}

const merged = (prefix: string, versions: Versions<Json>): Result.Result<Json, string> =>
	Result.map(
		Result.all(
			Arr.map(Arr.dedupe([...Rec.keys(versions.current), ...Rec.keys(versions.edited)]), (key) =>
				Result.map(
					picked(
						`${prefix}${key}`,
						eachOf(versions, (record) => record[key]),
					),
					(value) => [key, value] as const,
				),
			),
		),
		(entries) => Rec.fromEntries(Arr.filter(entries, ([, value]) => value !== undefined)),
	)

const typeOf = (widget: Json): Json => ({
	visualization: widget.visualization,
	chartId: jsonOrEmpty(widget.display).chartId,
})

const withType = (json: Json, { visualization, chartId }: Json): Json => ({
	...json,
	visualization,
	display: Rec.filter({ ...jsonOrEmpty(json.display), chartId }, (value) => value !== undefined),
})

/** The query and what the editor builds from it. A list's columns are picked by hand, not built. */
const queryOf = (widget: Json) => {
	const { sparkline, columns } = jsonOrEmpty(widget.display)
	const derived: Json = widget.visualization === "list" ? { sparkline } : { sparkline, columns }
	return { dataSource: widget.dataSource, derived }
}

/** `json` with the query and its derived values from one side: a sparkline of the other's query is wrong. */
const withOneQuery = (json: Json, versions: Versions<Json>): Result.Result<Json, string> => {
	const queries = eachOf(versions, queryOf)
	const isMine =
		Equal.equals(queries.current, queries.opened) ||
		Equal.equals(queries.current, queries.untouched) ||
		Equal.equals(queries.current, queries.edited)
	if (!isMine && !Equal.equals(queries.untouched, queries.edited)) return Result.fail(labelOf("dataSource"))
	const { dataSource, derived } = isMine ? queries.edited : queries.current
	return Result.succeed({
		...json,
		dataSource,
		display: Rec.filter({ ...jsonOrEmpty(json.display), ...derived }, (value) => value !== undefined),
	})
}

/** `json` with a list query's generated id set to `id`: every save makes a new one, so it is no edit. */
const withListQueryId = (json: Json, id: Option.Option<string>): Json => {
	const source = jsonOrEmpty(json.dataSource)
	const queries = source.queries
	return json.visualization !== "list" || Option.isNone(id) || !Arr.isArray(queries)
		? json
		: {
				...json,
				dataSource: {
					...source,
					queries: Arr.map(queries, (query, index) =>
						index === 0 ? { ...jsonOrEmpty(query), id: id.value } : query,
					),
				},
			}
}

const listQueryIdOf = (json: Json): Option.Option<string> => {
	const { queries } = jsonOrEmpty(json.dataSource)
	return Option.liftPredicate(isString)(Arr.isArray(queries) ? jsonOrEmpty(queries[0]).id : undefined)
}

const queryTitleOf = (widget: Widget) =>
	Option.map(Option.fromNullishOr(dataSourceQuerySet(widget.dataSource)), (set) =>
		deriveDefaultWidgetTitle(loadQueryDrafts(set).queries),
	)

/** Never named and left so: the default title follows the query, and a name they typed meanwhile stays. */
const withTheirTitle = (
	{ opened, untouched, edited, isTitleDerived }: WidgetEdits,
	current: Widget,
): Widget => {
	const { title } = current.display
	return isTitleDerived &&
		opened.display.title === undefined &&
		title !== undefined &&
		title !== untouched.display.title
		? { ...edited, display: { ...edited.display, title } }
		: edited
}

/** A title either side derived from its query names the merged query instead, or goes when that names none. */
const retitled = (
	{ opened, edited, isTitleDerived }: WidgetEdits,
	current: Widget,
	merged: Widget,
): Widget => {
	const { title, ...display } = merged.display
	const isMine = isTitleDerived && title === edited.display.title
	const isTheirs =
		title === current.display.title &&
		Option.exists(queryTitleOf(current), (derived) => derived === title)
	if (title === opened.display.title || !(isMine || isTheirs)) return merged
	return Option.match(queryTitleOf(merged), {
		onNone: () => ({ ...merged, display }),
		onSome: (title) => ({ ...merged, display: { ...display, title } }),
	})
}

/** `current` with only the edited fields changed, or the name of the field both sides changed. */
export const mergedWidget = (edits: WidgetEdits, current: Widget): Result.Result<Widget, string> => {
	const { opened, untouched } = edits
	const versions: Versions<Widget> = {
		opened,
		untouched,
		edited: withTheirTitle(edits, current),
		current,
	}
	const stored = eachOf(versions, jsonOf)
	const jsons = eachOf(stored, (json) => withListQueryId(json, listQueryIdOf(stored.edited)))
	// The type is two fields: half of each side's pick is a type nobody chose.
	return picked("visualization", eachOf(jsons, typeOf)).pipe(
		Result.flatMap((type) => Result.map(merged("", jsons), (json) => withType(json, jsonOrEmpty(type)))),
		Result.flatMap((json) => withOneQuery(json, jsons)),
		Result.flatMap((json) => Result.fromOption(decodeWidget(json), () => "settings")),
		Result.map((widget) => retitled(edits, current, widget)),
	)
}
