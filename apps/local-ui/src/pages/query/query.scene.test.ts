// The Local query console, as the Foldkit `page/query/query.scene.test.ts` drove it: the reads on
// entry, Run and its answer, a refused run, Cancel, and the SQL written into the hash.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"

import { DownloadRows } from "./def"
import { FIXTURE_TABLES, queryProps, runFailed } from "./fixtures"
import { LocalQueryPageNoDeps } from "./LocalQueryPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const RUN = HtmlLocator.role("button", { name: "Run" })

/** The console at `sql`, its platform and tables answered. */
const opened = (sql = "SELECT 1") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalQueryPageNoDeps, queryProps(sql))
		s.loaded("isMac", false).loaded("tables", FIXTURE_TABLES)
		return s
	})

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

describe("local query console", () => {
	it("a failed run shows the server's refusal", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.click(RUN)
				assert.deepInclude(argsOf(s, "run"), { sql: "SELECT 1" })
				s.loadFailed("run", runFailed("Query not allowed", "only SELECT"))
				s.expect(Locator.text("Query not allowed")).toExist()
				s.expect(Locator.text("only SELECT")).toExist()
			}),
		))

	it("Download saves the shown rows, and only once there are rows", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.expect(HtmlLocator.role("button", { name: "CSV" })).toBeDisabled()
				s.click(RUN)
				s.loaded("run", { rows: [{ answer: 1 }], elapsedMs: 4 })
				s.click(HtmlLocator.role("button", { name: "CSV" })).expectExact(DownloadRows)
				assert.deepStrictEqual(s.pending[0]?.command.args, { format: "Csv", rows: [{ answer: 1 }] })
				s.resolve(DownloadRows, Component.noop)
			}),
		))
})
