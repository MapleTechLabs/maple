import { Array as Arr } from "effect"
import { parseEmittedStatement } from "./ddl-emitter"
import type { DesiredTable } from "./diff"
import { migrations, type MigrationStatement } from "./migrations"
import { performanceOnlySearchColumns } from "./migrations/0010_search_indexes"

/** The snapshot used by both drift detection and apply. Optional search columns never block ingest. */
export const parseDesiredTables = (
	statements: ReadonlyArray<MigrationStatement> = migrations[0]?.statements ?? [],
): ReadonlyArray<DesiredTable> => {
	const out: DesiredTable[] = []
	for (const stmt of statements) {
		if (typeof stmt !== "string") continue
		const parsed = parseEmittedStatement(stmt)
		if (!parsed) continue
		out.push({
			name: parsed.name,
			kind: parsed.kind,
			columns:
				parsed.kind === "table"
					? Arr.filter(
							parsed.columns,
							(column) => !performanceOnlySearchColumns.has(`${parsed.name}.${column.name}`),
						)
					: [],
			createStatement: stmt,
		})
	}
	return out
}
