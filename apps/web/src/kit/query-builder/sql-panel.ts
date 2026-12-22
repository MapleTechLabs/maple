import { RAW_SQL_MACROS } from "@maple/domain/raw-sql"
import { Array as Arr } from "effect"

// The raw SQL panel's pieces every SQL editor shares: its header bar and the macro chips.

type RawSqlMacro = (typeof RAW_SQL_MACROS)[number]

/** One macro chip: the text it inserts and what it expands to. */
export type SqlMacroHint = readonly [token: string, description: string]

const MACRO_HINT = {
	$__orgFilter: ["$__orgFilter", "Required: expands to OrgId = '<your organization>'"],
	$__timeFilter: ["$__timeFilter(Column)", "Required: Column >= <start> AND Column <= <end>"],
	$__timeGroup: ["$__timeGroup(Column)", "Column floored to the start of its bucket: select it AS bucket"],
	$__startTime: ["$__startTime", "Range start as toDateTime('...')"],
	$__endTime: ["$__endTime", "Range end as toDateTime('...')"],
	$__interval_s: ["$__interval_s", "Auto-computed bucket size in seconds"],
} satisfies Readonly<Record<RawSqlMacro, SqlMacroHint>>

/** The macro chips, one per macro the engine expands, in the engine's order. */
export const SQL_MACRO_HINTS: ReadonlyArray<SqlMacroHint> = Arr.map(
	RAW_SQL_MACROS,
	(macro) => MACRO_HINT[macro],
)
