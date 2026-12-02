// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local query console, as the Foldkit `page/query/query.scene.test.ts` drove it: the reads on
// entry, Run and its answer, a refused run, Cancel, and the SQL written into the hash.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate } from "../../requests"
import { EXAMPLE_QUERIES } from "../../../lib/query-console"
import { DownloadRows, sqlHash } from "./def"
import { FIXTURE_TABLES, queryProps, runFailed } from "./fixtures"
import { LocalQueryPageNoDeps } from "./LocalQueryPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const RUN = HtmlLocator.role("button", { name: "Run" })
const CANCEL = HtmlLocator.role("button", { name: "Cancel" })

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
	it("entry reads the platform and the tables list, and runs nothing", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(LocalQueryPageNoDeps, queryProps("SELECT 1"))
				assert.deepStrictEqual(argsOf(s, "isMac"), {})
				assert.deepStrictEqual(argsOf(s, "tables"), { apiBase: "" })
				assert.strictEqual(argsOf(s, "run"), undefined)
				s.loaded("isMac", false).loaded("tables", FIXTURE_TABLES)
				s.expect(Locator.text("traces")).toExist()
			}),
		))

	it("Run posts the hash's SQL and shows the rows", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.expect(Locator.text("Run a query")).toExist()
				s.click(RUN)
				assert.deepStrictEqual(argsOf(s, "run"), { id: 0, sql: "SELECT 1", apiBase: "" })
				s.expect(CANCEL).toExist()
				s.loaded("run", { rows: [{ answer: 1 }], elapsedMs: 4 })
				s.expect(HtmlLocator.role("columnheader", { name: "answer" })).toExist()
				s.expect(Locator.text("4 ms")).toExist()
			}),
		))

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

	it("Cancel drops the run, so its request stops and the console goes idle", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.click(RUN)
				s.keepPending("run")
				s.click(CANCEL)
				assert.strictEqual(argsOf(s, "run"), undefined)
				s.expect(Locator.text("Run a query")).toExist()
			}),
		))

	it("a second run asks again under a new id", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.click(RUN)
				s.loaded("run", { rows: [{ answer: 1 }], elapsedMs: 4 })
				s.click(RUN)
				assert.deepInclude(argsOf(s, "run"), { id: 1 })
				s.keepPending("run")
			}),
		))

	it("an empty editor does not run", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("")
				s.expect(RUN).toBeDisabled()
				assert.strictEqual(argsOf(s, "run"), undefined)
			}),
		))

	it("an example writes its SQL into the hash, replacing the entry", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("")
				const example = EXAMPLE_QUERIES[0]
				assert.isDefined(example)
				s.click(HtmlLocator.role("button", { name: example.label })).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					hash: sqlHash(queryProps(""), example.sql),
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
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
