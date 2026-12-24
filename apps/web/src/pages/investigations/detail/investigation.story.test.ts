import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Stream } from "effect"
import { assert, describe, expect, it } from "vitest"
import { investigationRow, rowInvestigation, ROW_ID } from "./fixture-row"
import { InvestigationMessage as Msg, ResolveInvestigation, RestartInvestigation } from "./messages"
import { withLoadWatchdog } from "./queries"
import { entered, expectNavigation, expectToast, reads, scenario, storied, story, synced } from "./scene"

const down = toLoadFailure(new Error("down"))

const RUNNING = { status: "investigating", report_json: null, diagnosed_at: null }
const FAILED = { status: "failed", report_json: null, diagnosed_at: null }

describe("investigation detail", () => {
	scenario("entry reads the clock and waits on the live shape", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.include(reads(s), "sync")
				s.keepPending("sync")
				s.expect(HtmlLocator.role("img", { name: "Loading the provenance graph" })).toExist()
			}),
		),
	)

	scenario("a malformed id is not found without a request", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ id: "not-a-uuid" })
				assert.notInclude(reads(s), "sync")
				s.expect(Locator.text("This investigation is unavailable")).toExist()
			}),
		),
	)

	scenario("a lost live connection offers a retry, which reads the shape again on a fresh collection", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("sync", { _tag: "Failed" })
				s.expect(Locator.text("Couldn't load this investigation")).toExist()
				s.click(HtmlLocator.role("button", { name: "Try again" }))
				// A fresh attempt is a new read of the shape: it shows loading again until it answers.
				assert.deepStrictEqual(
					Arr.findFirst(s.queryInfo, (info) => info.name === "sync").pipe((found) =>
						found._tag === "Some" ? found.value.args : undefined,
					),
					{ orgId: "org_parity", id: ROW_ID, attempt: 1 },
				)
				s.expect(HtmlLocator.role("img", { name: "Loading the provenance graph" })).toExist()
				s.keepPending("sync")
			}),
		),
	)

	scenario("a run started again counts from its own start, not from the first one", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(
					rowInvestigation({
						created_at: "2026-09-30T10:15:00.000Z",
						started_at: "2026-10-01T10:15:00.000Z",
						diagnosed_at: "2026-10-01T10:22:00.000Z",
					}),
				)
				s.expect(Locator.text("7m")).toExist()
			}),
		),
	)

	it("a lost shape (nothing synced within 30 s) becomes Failed, a synced one is mirrored", async () => {
		const timedOut = await Effect.runPromise(
			Stream.runCollect(withLoadWatchdog(Stream.never, "failed", "5 millis")),
		)
		expect(timedOut).toEqual(["failed"])
		const live = await Effect.runPromise(
			Stream.runCollect(withLoadWatchdog(Stream.make("ready", "changed"), "failed", "1 second")),
		)
		expect(live).toEqual(["ready", "changed"])
	})

	scenario("a diagnosis renders the verdict and reads the signals card's two series", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				assert.includeMembers(reads(s), ["logs", "traces"])
				s.expect(Locator.text("Suspected cause")).toExist()
				s.expect(
					HtmlLocator.role("application", { name: "Investigation provenance graph" }),
				).toExist()
				s.expect(HtmlLocator.role("button", { name: "Resolve" })).toExist()
			}),
		),
	)

	scenario("the signals card opens its service's logs and traces over the incident's window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				s.loaded("logs", [{ bucket: "2026-10-01 10:10:00", series: { INFO: 4 } }])
				s.loaded("traces", [
					{ serviceName: "checkout-api", spanCount: 457, p95LatencyMs: 12, errorRate: 0 },
				])
				const window = "startTime=2026-10-01+10%3A10%3A00&endTime=2026-10-01+10%3A22%3A00"
				const services = "services=%5B%22checkout-api%22%5D"
				const link = (name: string) => s.expect(HtmlLocator.role("link", { name }))
				link("View logs →").toHaveAttribute("href", `/logs?${services}&${window}`)
				link("View traces →").toHaveAttribute("href", `/traces?${services}&${window}`)
				link("Open service →").toHaveAttribute("href", `/services/checkout-api?${window}`)
			}),
		),
	)

	scenario("the traces row follows the investigation's service over the same window's overview", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				s.loaded("traces", [
					{ serviceName: "checkout-api", spanCount: 457, p95LatencyMs: 12, errorRate: 0 },
					{ serviceName: "payment-svc", spanCount: 731, p95LatencyMs: 40, errorRate: 0 },
				])
				s.expect(Locator.text("457")).toExist()
				const before = s.queryInfo
				// The evidence moves to payment-svc: the same window's rows answer for it, with no new read.
				const evidence = [
					{
						traceIds: [],
						logPatterns: [],
						relatedServices: ["payment-svc"],
						note: "Pool wait dominates.",
					},
				]
				s.loaded("sync", {
					_tag: "Ready",
					investigation: rowInvestigation({
						report_json: { ...investigationRow({}).report_json, evidence },
					}),
				})
				assert.deepStrictEqual(
					Arr.filter(s.queryInfo, (info) => info.name === "traces"),
					Arr.filter(before, (info) => info.name === "traces"),
				)
				s.expect(Locator.text("731")).toExist()
				s.expect(Locator.text("457")).toBeAbsent()
				// The logs row is per service, so it reads payment-svc's.
				s.keepPending("logs")
			}),
		),
	)

	scenario("the Evidence tab reads no signals and lists the findings", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(), { search: { tab: "evidence" } })
				assert.notInclude(reads(s), "logs")
				assert.notInclude(reads(s), "traces")
				s.expect(Locator.text("Pool wait dominates.")).toExist()
			}),
		),
	)

	scenario("Resolve writes once and toasts; a refusal says so and frees the buttons", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				s.send(Msg.ClickedPrimary()).expectExact(ResolveInvestigation)
				assert.deepStrictEqual(s.pending[0]?.command.args, { id: ROW_ID })
				// A second click while the write runs starts nothing.
				s.keepPending(ResolveInvestigation)
					.send(Msg.ClickedPrimary())
					.expectExact(ResolveInvestigation)
				s.resolve(ResolveInvestigation, Msg.SucceededResolve())
				assert.isNull(s.model.busy)
				expectToast(s, { type: "success", title: "Investigation resolved", description: "" })
				s.send(Msg.ClickedPrimary()).resolve(
					ResolveInvestigation,
					Msg.FailedResolve({ failure: down }),
				)
				assert.isNull(s.model.busy)
				expectToast(s, {
					type: "error",
					title: "Couldn't resolve investigation",
					description: down.message,
				})
			}),
		),
	)

	scenario("a run still in flight offers no resolve, which the server would refuse", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(RUNNING))
				s.expect(HtmlLocator.role("button", { name: "Resolve" })).toBeDisabled()
			}),
		),
	)

	scenario("a failed run's primary action restarts it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(FAILED))
				s.click(HtmlLocator.role("button", { name: "Run again" })).expectExact(RestartInvestigation)
				s.resolve(RestartInvestigation, Msg.SucceededRestart())
				expectToast(s, { type: "success", title: "Investigation restarted", description: "" })
			}),
		),
	)

	scenario("on the no-card trial, Run again and Reopen ask for a card, while Resolve stays", () =>
		story(
			Effect.gen(function* () {
				const restartable = [rowInvestigation(FAILED), rowInvestigation({ status: "resolved" })]
				yield* Effect.forEach(restartable, (investigation) =>
					Effect.map(synced(investigation, { aiCardGate: "trial" }), (s) => {
						s.expect(HtmlLocator.role("button", { name: "Run again" })).toBeAbsent()
						s.expect(HtmlLocator.role("button", { name: "Reopen" })).toBeAbsent()
						s.expect(HtmlLocator.role("link", { name: "Add card to use AI" })).toExist()
					}),
				)
				// Resolving runs no AI, so a diagnosed run keeps its button.
				const diagnosed = yield* synced(rowInvestigation(), { aiCardGate: "trial" })
				diagnosed.expect(HtmlLocator.role("button", { name: "Resolve" })).toExist()
				diagnosed.expect(HtmlLocator.role("link", { name: "Add card to use AI" })).toBeAbsent()
			}),
		),
	)

	scenario("a proposed action opens its panel through the URL, and a stale index opens nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				s.send(Msg.ClickedAction({ index: 0 }))
				expectNavigation(s, `/investigations/${ROW_ID}?action=0`, true)
				const opened = yield* synced(rowInvestigation(), { search: { action: 0 } })
				opened
					.expect(HtmlLocator.role("dialog", { name: "Roll payment-svc back to 3.4.1" }))
					.toExist()
				const stale = yield* synced(rowInvestigation(), { search: { action: 3 } })
				stale.expect(HtmlLocator.role("dialog")).toBeAbsent()
			}),
		),
	)

	scenario("the action panel opens only on Overview, and closing it drops `?action=`", () =>
		story(
			Effect.gen(function* () {
				const offTab = yield* synced(rowInvestigation(), { search: { tab: "evidence", action: 0 } })
				offTab.expect(HtmlLocator.role("dialog")).toBeAbsent()
				const early = yield* entered({ search: { action: 0 } })
				early.expect(HtmlLocator.role("dialog")).toBeAbsent()
				early.keepPending("sync")
				const opened = yield* synced(rowInvestigation(), { search: { action: 0 } })
				opened.expect(HtmlLocator.role("dialog")).toExist()
				const closing = yield* storied(rowInvestigation(), { search: { action: 0 } })
				closing.send(Msg.ClosedActionSheet())
				expectNavigation(closing, `/investigations/${ROW_ID}`, true)
			}),
		),
	)

	scenario("the follow-up composer hands the question to the Chat tab", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				s.click(HtmlLocator.role("button", { name: /Ask a follow-up/ }))
				expectNavigation(s, `/investigations/${ROW_ID}?tab=chat`, false)
			}),
		),
	)
})
