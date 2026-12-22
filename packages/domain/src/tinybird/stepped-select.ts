import { Array as Arr, Record as Rec } from "effect"

/** One nested SELECT: what it computes, and an optional filter on the rows it reads. */
export interface SqlStep {
	readonly where?: string
	/** Expression by column name. One may read a name defined above it in the same step. */
	readonly columns: Readonly<Record<string, string>>
}

export interface SteppedSelect {
	readonly table: string
	/** The table's own columns that any expression may read. */
	readonly tableColumns: ReadonlyArray<string>
	readonly steps: ReadonlyArray<SqlStep>
	readonly select: string
	readonly where?: string
}

/** Whether `sql` mentions `name`. A mention inside a literal only carries a column too many. */
const mentions = (sql: string, name: string): boolean => new RegExp(`\\b${name}\\b`).test(sql)

const whereSql = (where: string | undefined): string =>
	where === undefined ? "" : `\n        WHERE ${where}`

/**
 * A SELECT over nested subqueries, one per step. A step carries only the columns something after
 * it reads, and an expression nothing reads is left out, so views can share one list of steps.
 */
export const steppedSelectSql = (spec: SteppedSelect): string => {
	// Last step first: what a step must compute depends on everything after it.
	const { steps } = Arr.reduceRight(
		spec.steps,
		{
			after: `${spec.select} ${spec.where ?? ""}`,
			steps: Arr.empty<SqlStep & { readonly after: string }>(),
		},
		(acc, step) => {
			const { columns, sql } = Arr.reduceRight(
				Rec.toEntries(step.columns),
				{ columns: Arr.empty<readonly [string, string]>(), sql: acc.after },
				(kept, [name, expression]) =>
					mentions(kept.sql, name)
						? {
								columns: Arr.prepend(kept.columns, [name, expression] as const),
								sql: `${kept.sql} ${expression}`,
							}
						: kept,
			)
			return {
				after: `${sql} ${step.where ?? ""}`,
				steps: Arr.prepend(acc.steps, {
					...step,
					columns: Rec.fromEntries(columns),
					after: acc.after,
				}),
			}
		},
	)
	const source = Arr.reduce(
		steps,
		{ from: spec.table, available: spec.tableColumns },
		({ from, available }, step) => {
			const carried = Arr.filter(available, (name) => mentions(step.after, name))
			const computed = Arr.map(
				Rec.toEntries(step.columns),
				([name, expression]) => `${expression} AS ${name}`,
			)
			return {
				from: `(
        SELECT
          ${Arr.join([...carried, ...computed], ",\n          ")}
        FROM ${from}${whereSql(step.where)}
        )`,
				available: [...carried, ...Rec.keys(step.columns)],
			}
		},
	)
	return `
        SELECT${spec.select}
        FROM ${source.from}${whereSql(spec.where)}
      `
}
