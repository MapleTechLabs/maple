import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Number as Num, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { DescribeWarehouseTablesOutput } from "@maple/domain/mcp-outputs"
import {
	describeWarehouseTable,
	listWarehouseTables,
	suggestWarehouseTables,
} from "@maple/backend-core/warehouse/warehouse-catalog"
import * as P from "../lib/params"
import { doc, type DocBlock, type ToolDoc } from "../lib/tool-doc"

const TOOL = "describe_warehouse_tables"

type Output = typeof DescribeWarehouseTablesOutput.Type
type Described = NonNullable<Output["described"]>[number]

/** More would bury the columns an agent asked for under ones it did not. */
const MAX_TABLES = 5

/** `["trace_list_mv"]` arrives as one comma-split item when a client JSON-encodes the list. */
const tableNames = (raw: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.filter(
			Arr.map(raw, (name) => Str.trim(Str.replace(/[[\]"'`]/g, "")(name))),
			(name) => name !== "",
		),
	)

const describe = (name: string) => {
	const info = describeWarehouseTable(name)
	if (info === null) {
		const names = Arr.map(listWarehouseTables(), (t) => t.name)
		const suggested = suggestWarehouseTables(name)
		const hint =
			suggested.length === 0
				? ""
				: ` Did you mean ${Arr.join(
						Arr.map(suggested, (t) => `"${t}"`),
						" or ",
					)}?`
		return Effect.fail(
			new McpInvalidInputError({
				message: `No table named "${name}".${hint} Available tables: ${Arr.join(names, ", ")}.`,
				parameter: "tables",
			}),
		)
	}
	const sortingKey = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(info.sortingKey), (sortingKey) =>
			typeof sortingKey === "string" ? [sortingKey] : [...sortingKey],
		),
	)
	return Effect.succeed<Described>({
		name: info.name,
		...Option.match(Option.fromUndefinedOr(info.description), {
			onNone: () => undefined,
			onSome: (description) => ({ description }),
		}),
		columns: Arr.map(info.columns, (c) => ({
			name: c.name,
			type: c.type,
			...Option.match(Option.fromUndefinedOr(c.jsonPath), {
				onNone: () => undefined,
				onSome: (jsonPath) => ({ jsonPath }),
			}),
		})),
		...Option.match(Option.fromUndefinedOr(sortingKey), {
			onNone: () => undefined,
			onSome: (sortingKey) => ({ sortingKey }),
		}),
		...Option.match(Option.fromUndefinedOr(info.notes), {
			onNone: () => undefined,
			onSome: (notes) => ({ notes: [...notes] }),
		}),
	})
}

const renderTable = (info: Described): ToolDoc => {
	const blocks: Array<DocBlock> = []
	if (info.description !== undefined) blocks.push(doc.text(info.description))
	blocks.push(
		doc.heading("Columns"),
		doc.list(
			Arr.map(
				info.columns,
				(c) =>
					`\`${c.name}\`: ${c.type}${c.jsonPath === undefined ? "" : ` (jsonPath: \`${c.jsonPath}\`)`}`,
			),
		),
	)
	if (info.sortingKey !== undefined && info.sortingKey.length > 0) {
		blocks.push(
			doc.heading("Sorting key"),
			doc.text(`\`(${Arr.join(info.sortingKey, ", ")})\`: filter on these for fast queries.`),
		)
	}
	if (info.notes !== undefined && info.notes.length > 0) {
		blocks.push(doc.heading("Notes"), doc.list(info.notes))
	}
	return { title: `\`${info.name}\``, blocks }
}

export function registerDescribeWarehouseTablesTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Describe Warehouse Tables",
		description:
			"Table and column catalog for raw warehouse SQL (run_sql, raw_sql widgets, raw_query alert rules). With no arguments it lists every table; with `tables` it gives those tables' columns, sorting key and notes on enum casing, units, the columns rollups lack, and how to read the raw OTel shapes: span events and links, exemplars, histogram and exponential histogram buckets, profiles. Read it before writing SQL rather than guessing names.",
		parameters: Schema.Struct({
			tables: P.optionalList(`Tables whose columns and notes to return (at most ${MAX_TABLES})`),
		}),
		aliases: { table: "tables" },
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading table schemas", "Describing warehouse tables"],
		handler: Effect.fn("McpTool.describeWarehouseTables")(function* ({ tables }) {
			const names = tableNames(tables ?? [])
			if (names.length > 0) {
				if (names.length > MAX_TABLES) {
					return yield* new McpInvalidInputError({
						message: `Ask for at most ${MAX_TABLES} tables at a time; got ${names.length}.`,
						parameter: "tables",
					})
				}
				return { described: yield* Effect.forEach(names, describe) }
			}
			return {
				tables: Arr.map(listWarehouseTables(), (t) => ({
					name: t.name,
					...Option.match(Option.fromUndefinedOr(t.description), {
						onNone: () => undefined,
						onSome: (description) => ({ description }),
					}),
					columnCount: t.columnCount,
					...Option.match(Option.fromUndefinedOr(t.timeColumn), {
						onNone: () => undefined,
						onSome: (timeColumn) => ({ timeColumn }),
					}),
				})),
			}
		}),
		render: (output) => {
			const [only, ...more] = output.described ?? []
			if (only !== undefined && more.length === 0) return renderTable(only)
			if (only !== undefined) {
				return {
					title: `${Num.increment(more.length)} warehouse tables`,
					blocks: Arr.flatMap([only, ...more], (info) => {
						const one = renderTable(info)
						return [doc.heading(one.title), ...(one.blocks ?? [])]
					}),
				}
			}
			const tables = output.tables ?? []
			return {
				title: `Warehouse tables (${tables.length})`,
				blocks: [
					doc.table(
						["Table", "Time column", "Description", "Columns"],
						Arr.map(tables, (t) => [
							t.name,
							t.timeColumn ?? "-",
							t.description ?? "-",
							String(t.columnCount),
						]),
					),
				],
				next: Arr.map(tables.slice(0, 1), (t) =>
					doc.next(TOOL, { tables: [t.name] }, "the full column list and notes for a table"),
				),
			}
		},
	})
}
