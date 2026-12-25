// The Foldkit code audit tabs scene tests, on the Effect UI page: what is read and when, the gates,
// the findings filters and their URL, the search debounce, runs, spend and the dialogs' outcomes.
import { SecurityAuditDisabledError, SecurityAuditForbiddenError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Record as Rec, type Scope, String as Str, Struct } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	findingsOf,
	githubStatusOf,
	RUN_IDS,
	runDetailOf,
	runsOf,
	settingsOf,
	targetsOf,
} from "../../../lab/security-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityFindingsSearch } from "../../../route/search"
import { Navigate, ShowToast } from "../../../app-requests"
import { SECURITY_NOW_MS } from "../fixtures"
import { tabsFixtureProps } from "./fixtures"
import {
	PollRuns,
	ReadSecurityClock,
	RefreshFinished,
	RetryTabs,
	StartSecurityRun,
	TabsMessage as Msg,
	type TabsModel,
	WaitSecuritySearchDebounce,
} from "./messages"
import { makeTabsPage, TabsPageNoDeps } from "./TabsPage"

const NOW = SECURITY_NOW_MS
const TARGETS = targetsOf(NOW)
const RUNS = runsOf(NOW)
const TARGET_IDS = Arr.map(TARGETS.targets, (target) => target.id)
const FINDINGS = {
	byTarget: Rec.fromEntries(Arr.map(TARGET_IDS, (id) => [id, findingsOf(NOW, id)] as const)),
	failed: {},
}
const TARGET_RUNS = Rec.fromEntries(
	Arr.map(TARGET_IDS, (id) => [id, { runs: Arr.filter(RUNS.runs, (run) => run.targetId === id) }] as const),
)
const LATEST = Rec.fromEntries(Arr.map(Rec.values(RUN_IDS), (id) => [id, runDetailOf(NOW, id)] as const))
const SETTINGS = settingsOf(NOW)
const MEMBER = Policy.grantsOf(["org:engineer"])
const findingsUrl = (search: SecurityFindingsSearch) => hrefOf(AppRoute.SecurityCodeFindings({ search }))
const elapsed = (generation: number) => Msg.ElapsedSearchDebounce({ generation })

const IDLE: TabsModel = {
	nowMs: NOW,
	startingTargetId: null,
	isAddTargetOpen: false,
	isSpendOpen: false,
	dialogGeneration: 0,
	searchDraft: "",
	searchGeneration: 0,
	collapsed: ["rejected"],
	liveRunIds: [],
}

const ALL = {
	grants: Policy.allPermissions,
	targets: TARGETS,
	runs: RUNS,
	settings: SETTINGS,
	githubStatus: githubStatusOf(),
	findings: FINDINGS,
	targetRuns: TARGET_RUNS,
	latestRuns: LATEST,
}

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>
}
const argsOf = (s: Pending) => s.pending[0]?.command.args
/** The args of the pending run of the command named `name`. */
const argsFor = (s: Pending, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (entry) => entry.command.name === name))?.command.args

const props = (tab: "overview" | "findings" | "runs", findingsSearch = {}, runsSearch = {}) =>
	tabsFixtureProps({ tab, answers: "loaded", findingsSearch, runsSearch })

/** A page whose clock is read and every read answered. */
const entered = (tab: "overview" | "findings" | "runs" = "overview", findingsSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(TabsPageNoDeps, props(tab, findingsSearch))
		s.expectExact(ReadSecurityClock).resolve(ReadSecurityClock, Msg.ReadClock({ nowMs: NOW }))
		s.loaded("grants", Policy.allPermissions)
		s.loaded("targets", TARGETS)
		s.loaded("runs", RUNS)
		s.loaded("settings", SETTINGS)
		s.loaded("githubStatus", githubStatusOf())
		s.loaded("findings", FINDINGS)
		s.loaded("targetRuns", TARGET_RUNS)
		s.loaded("latestRuns", LATEST)
		return s
	})

/** The page drawn over `queries`, the model `seed` over the idle one. */
const drawn = (
	tab: "overview" | "findings" | "runs",
	queries: Partial<typeof ALL>,
	options: Readonly<{ findingsSearch?: SecurityFindingsSearch; seed?: Partial<TabsModel> }> = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(makeTabsPage(), props(tab, options.findingsSearch ?? {}))
		s.given({ ...IDLE, ...options.seed }, queries)
		return s
	})

/** `ALL` without some reads, which stay unanswered. */
const without = <const K extends ReadonlyArray<keyof typeof ALL>>(...keys: K) => Struct.omit(ALL, keys)

it("security code tabs: reads", async () => {
	// entry reads the targets, the runs, the settings and the GitHub installation; findings wait for the targets
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(TabsPageNoDeps, props("overview"))
				s.resolve(ReadSecurityClock, Msg.ReadClock({ nowMs: NOW }))
				assert.throws(() => s.loaded("findings", FINDINGS))
				assert.throws(() => s.loaded("targetRuns", TARGET_RUNS))
				s.loaded("targets", TARGETS)
				s.loaded("runs", RUNS)
				s.loaded("settings", SETTINGS)
				s.loaded("githubStatus", githubStatusOf())
				s.loaded("findings", FINDINGS)
				s.loaded("targetRuns", TARGET_RUNS)
				s.loaded("latestRuns", LATEST)
				s.keepPending("grants")
			}),
		),
	).resolves.toBeUndefined()

	// the targets answer reads every target's findings and own runs, and each one's latest run
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.deepStrictEqual(
					Rec.keys(s.queries.findings._tag === "Success" ? s.queries.findings.value.byTarget : {}),
					TARGET_IDS,
				)
				assert.strictEqual(s.queries.latestRuns._tag, "Success")
			}),
		),
	).resolves.toBeUndefined()

	// a tab change keeps the instance and reads nothing again
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.props(props("findings"))
				s.expectNone()
				s.props(props("runs"))
				s.expectNone()
				assert.strictEqual(s.queries.targets._tag, "Success")
			}),
		),
	).resolves.toBeUndefined()

	// Try again reads every tab's data again
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(Msg.ClickedRetry()).expectExact(RetryTabs)
				s.resolve(RetryTabs, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("security code tabs: live runs", async () => {
	// a poll reads the runs and the spend again
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(Msg.TickedPoll()).expectExact(PollRuns)
				s.resolve(PollRuns, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a run that leaves the live set re-reads the findings; one that joins it does not
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const live = Option.getOrThrow(Arr.head(RUNS.runs)).id
				s.send(Msg.SawLiveRuns({ runIds: [live] })).expectNone()
				s.send(Msg.SawLiveRuns({ runIds: [] })).expectExact(RefreshFinished)
				s.resolve(RefreshFinished, Component.noop)
				assert.deepStrictEqual(s.model.liveRunIds, [])
			}),
		),
	).resolves.toBeUndefined()

	// Start run opens the run it started
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("runs")
				const targetId = Option.getOrThrow(Arr.head(TARGET_IDS))
				s.send(Msg.ClickedStartRun({ targetId })).expectExact(StartSecurityRun)
				// A second click while it starts does nothing.
				s.keepPending(StartSecurityRun).send(Msg.ClickedStartRun({ targetId }))
				const started = Option.getOrThrow(Arr.head(RUNS.runs))
				s.resolve(StartSecurityRun, started).expectExact(Navigate)
				assert.deepStrictEqual(argsOf(s), {
					url: `/security/code/runs/${started.id}`,
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
				assert.strictEqual(s.model.startingTargetId, null)
			}),
		),
	).resolves.toBeUndefined()

	// a refused start says why and frees the button
	await expect(
		run(
			Effect.gen(function* () {
				const failure = toLoadFailure(new Error("Spend limit reached"))
				const s = yield* entered("runs")
				s.send(Msg.ClickedStartRun({ targetId: Option.getOrThrow(Arr.head(TARGET_IDS)) }))
				s.fail(StartSecurityRun, failure).expectExact(ShowToast)
				assert.deepStrictEqual(argsOf(s), {
					type: "error",
					title: failure.title,
					description: failure.message,
				})
				s.resolve(ShowToast, Component.noop)
				assert.strictEqual(s.model.startingTargetId, null)
			}),
		),
	).resolves.toBeUndefined()
})

it("security code tabs: findings filters", async () => {
	// the search box commits to the URL after the debounce, and only the last keystroke does
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("findings")
				s.send(Msg.ChangedSearchDraft({ value: "exp" })).expectExact(WaitSecuritySearchDebounce)
				s.keepPending(WaitSecuritySearchDebounce)
				s.send(Msg.ChangedSearchDraft({ value: "exports " }))
				// The first keystroke's debounce is stale: nothing.
				s.resolve(WaitSecuritySearchDebounce, elapsed(1)).expectExact(WaitSecuritySearchDebounce)
				s.resolve(WaitSecuritySearchDebounce, elapsed(2)).expectExact(Navigate)
				assert.deepStrictEqual(argsOf(s), { url: findingsUrl({ q: "exports" }), isReplace: true })
				s.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a search typed just before leaving Findings does not navigate back to it
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("findings")
				s.send(Msg.ChangedSearchDraft({ value: "exports" })).expectExact(WaitSecuritySearchDebounce)
				s.keepPending(WaitSecuritySearchDebounce)
				s.props(props("runs"))
				s.resolve(WaitSecuritySearchDebounce, elapsed(1)).expectNone()
			}),
		),
	).resolves.toBeUndefined()

	// a severity or status picked within the search debounce keeps what was typed
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("findings")
				s.send(Msg.ChangedSearchDraft({ value: "exports" })).expectExact(WaitSecuritySearchDebounce)
				s.keepPending(WaitSecuritySearchDebounce)
				s.send(Msg.PickedSeverity({ bucket: "high" })).expectExact(
					WaitSecuritySearchDebounce,
					Navigate,
				)
				assert.deepStrictEqual(argsFor(s, "app/Navigate"), {
					url: findingsUrl({ q: "exports", severity: "high" }),
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
				s.send(Msg.PickedStatus({ status: "fixed" })).expectExact(
					WaitSecuritySearchDebounce,
					Navigate,
				)
				assert.deepStrictEqual(argsFor(s, "app/Navigate"), {
					url: findingsUrl({ q: "exports", status: "fixed" }),
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
				// The URL caught up, so the debounce has nothing left to commit.
				s.props(props("findings", { q: "exports", status: "fixed" }))
				s.resolve(WaitSecuritySearchDebounce, elapsed(1)).expectNone()
			}),
		),
	).resolves.toBeUndefined()

	// clearing the filters keeps the status tab
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("findings", { status: "fixed", q: "exports", target: "x" })
				assert.strictEqual(s.model.searchDraft, "exports")
				s.send(Msg.ClickedClearFilters()).expectExact(Navigate)
				assert.deepStrictEqual(argsOf(s), {
					url: findingsUrl({ status: "fixed" }),
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
				assert.strictEqual(s.model.searchDraft, "")
			}),
		),
	).resolves.toBeUndefined()

	// rejected findings show unfolded whether the URL or the switch asked for them
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("findings")
				assert.deepStrictEqual(s.model.collapsed, ["rejected"])
				s.send(Msg.ToggledShowRejected()).expectExact(Navigate)
				assert.deepStrictEqual(argsOf(s), {
					url: findingsUrl({ rejected: true }),
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedRouteRejected({ rejected: true }))
				assert.deepStrictEqual(s.model.collapsed, [])
				const fromUrl = yield* Story.make(TabsPageNoDeps, props("findings", { rejected: true }))
				fromUrl.resolve(ReadSecurityClock, Msg.ReadClock({ nowMs: NOW }))
				assert.deepStrictEqual(fromUrl.model.collapsed, [])
				Arr.forEach(["grants", "targets", "runs", "settings", "githubStatus"] as const, (name) =>
					fromUrl.keepPending(name),
				)
			}),
		),
	).resolves.toBeUndefined()

	// the Runs target select narrows the runs through the URL
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered("runs")
				s.send(Msg.PickedRunsTarget({ value: "all" })).expectExact(Navigate)
				assert.deepStrictEqual(argsOf(s), { url: "/security/code/runs", isReplace: false })
				s.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

describe("security code tabs: what each tab shows", () => {
	it("an org outside the rollout sees the not-enabled state, not an error", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(makeTabsPage(), props("overview"))
					s.given(IDLE, {
						grants: Policy.allPermissions,
						runs: RUNS,
						settings: SETTINGS,
						githubStatus: githubStatusOf(),
					})
					s.loadFailed(
						"targets",
						toLoadFailure(
							new SecurityAuditDisabledError({ message: "Security audits are not enabled" }),
						),
					)
					s.expect(Locator.text("Security audits are not enabled for this organization")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Try again" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// an org outside the securityAudit rollout is told so without reading the audit API
		await expect(
			run(
				Effect.gen(function* () {
					const base = props("overview")
					const s = yield* HtmlScene.make(makeTabsPage(), {
						...base,
						context: { ...base.context, hasSecurityAudit: false },
					})
					s.given(IDLE, { grants: Policy.allPermissions })
					const audit = ["targets", "runs", "settings", "githubStatus"]
					expect(
						Arr.filter(
							s.queryInfo,
							(entry) => audit.includes(entry.name) && entry.args !== undefined,
						),
					).toEqual([])
					s.expect(Locator.text("Security audits are not enabled for this organization")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a refused findings read is gated, the targets still show
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn("overview", {
						...without("findings", "latestRuns"),
						grants: MEMBER,
					})
					s.loaded("latestRuns", LATEST)
					s.loadFailed(
						"findings",
						toLoadFailure(new SecurityAuditForbiddenError({ message: "Admins only" })),
					)
					s.expect(Locator.text("acme/api-gateway", { exact: false })).toExist()
					s.expect(Locator.text("Your role can't open Security")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// one target's failed findings read leaves the other targets' counts; a 403 on one gates the list
		await expect(
			run(
				Effect.gen(function* () {
					const [failing] = TARGET_IDS
					const kept = Rec.filter(FINDINGS.byTarget, (_, id) => id !== failing)
					const withFailure = (failure: ReturnType<typeof toLoadFailure>) => ({
						byTarget: kept,
						failed: failing === undefined ? {} : { [failing]: failure },
					})
					const plain = toLoadFailure(new Error("upstream timed out"))
					const overview = yield* drawn("overview", { ...ALL, findings: withFailure(plain) })
					// The other targets still count their open leads; the failing one's cell stays blank.
					const leadsOf = (repository: string) =>
						Locator.inside(
							Locator.make(`row of ${repository}`, (root) =>
								Arr.filter(Locator.all(root, Locator.tag("tr")), (row) =>
									Str.includes(repository)(Locator.textOf(row)),
								),
							),
							Locator.attr("title", /^\d+ critical/),
						)
					// Every target's row as it reads with all findings in, the failing one's emptied.
					const answered = yield* drawn("overview", ALL)
					const expectLeads = (s: typeof overview) => {
						Arr.forEach(TARGETS.targets, (target) => {
							const all = answered.all(leadsOf(target.repository)).length
							s.expect(leadsOf(target.repository)).toHaveCount(target.id === failing ? 0 : all)
						})
					}
					assert.isAbove(answered.all(leadsOf(TARGETS.targets[0]?.repository ?? "")).length, 0)
					expectLeads(overview)
					overview.expect(Locator.text("Couldn't load findings")).toExist()
					// Open leads and Resolved say so too, beside the one the page already showed.
					overview.expect(Locator.text("Couldn't load")).toHaveCount(3)
					const findings = yield* drawn("findings", { ...ALL, findings: withFailure(plain) })
					findings.expect(Locator.text("Couldn't load findings")).toExist()
					findings.expect(HtmlLocator.role("button", { name: "Try again" })).toExist()
					const refused = toLoadFailure(new SecurityAuditForbiddenError({ message: "Admins only" }))
					const gated = yield* drawn("overview", { ...ALL, findings: withFailure(refused) })
					gated.expect(Locator.text("Needs a role that opens Security")).toExist()
					gated.expect(Locator.text("Your role can't open Security")).toExist()
					expectLeads(gated)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("recent runs that failed or are still loading do not read as none", () =>
		expect(
			run(
				Effect.gen(function* () {
					const none = Locator.text("No runs yet. Start one from a target.")
					const pending = yield* drawn("overview", without("runs", "latestRuns"))
					pending.expect(none).toBeAbsent()
					pending.keepPending("runs")
					const failed = yield* drawn("overview", without("runs", "latestRuns"))
					failed.loadFailed("runs", toLoadFailure(new Error("upstream timed out")))
					failed.keepPending("latestRuns")
					failed.expect(none).toBeAbsent()
					failed.expect(Locator.text("Couldn't load runs")).toExist()
					const empty = yield* drawn("overview", {
						...without("latestRuns"),
						runs: { runs: [] },
						targetRuns: {},
					})
					empty.expect(none).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("coverage reads as unknown, not unmapped, until the latest runs are in; then it sums them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const pending = yield* drawn("overview", without("latestRuns"))
					pending.expect(Locator.text("Not mapped")).toBeAbsent()
					pending.expect(Locator.text("no run has mapped a repository yet")).toBeAbsent()
					pending.keepPending("latestRuns")
					const answered = yield* drawn("overview", ALL)
					// gateway 212 of 212, dashboard 64 of 148, billing 38 of 54.
					answered.expect(Locator.text("314 / 414")).toExist()
					answered.expect(Locator.text("212 / 212")).toExist()
					const noRuns = yield* drawn("overview", {
						...without("latestRuns"),
						runs: { runs: [] },
						targetRuns: {},
					})
					noRuns.expect(Locator.text("Not mapped")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the Overview counts open leads and resolved findings, and links to them
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn("overview", ALL)
					s.expect(Locator.text("8 confirmed · 2 to validate")).toExist()
					s.expect(Locator.text("1 fixed · 1 dismissed")).toExist()
					s.expect(HtmlLocator.role("link", { name: "View" })).toHaveAttribute(
						"href",
						findingsUrl({ status: "fixed" }),
					)
				}),
			),
		).resolves.toBeUndefined()

		// the Overview shows this month's spend against the org's limit
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn("overview", ALL)
					s.expect(Locator.text("of $2,000.00")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Spend & models" })).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a member sees Add target, Spend & models and Edit limit locked
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn("overview", { ...ALL, grants: MEMBER })
					s.expect(HtmlLocator.role("button", { name: "Spend & models" })).toBeDisabled()
					s.expect(HtmlLocator.role("button", { name: "Edit limit" })).toBeDisabled()
					s.expect(HtmlLocator.role("button", { name: "Add target" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()

		// targets that fail to load show the error with a retry on the Findings tab
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(makeTabsPage(), props("findings"))
					s.given(IDLE, {
						grants: Policy.allPermissions,
						runs: RUNS,
						settings: SETTINGS,
						githubStatus: githubStatusOf(),
					})
					s.loadFailed("targets", toLoadFailure(new Error("unexpected body")))
					s.expect(Locator.text("Couldn't load findings")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Try again" })).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// with no target, Findings hides its filters and Runs offers Add target
		await expect(
			run(
				Effect.gen(function* () {
					const empty = {
						...without("latestRuns"),
						targets: { targets: [] },
						runs: { runs: [] },
						findings: { byTarget: {}, failed: {} },
						targetRuns: {},
					}
					const findings = yield* drawn("findings", empty)
					findings.expect(Locator.text("No findings yet")).toExist()
					findings.expect(HtmlLocator.role("textbox", { name: /Search/ })).toBeAbsent()
					const runs = yield* drawn("runs", empty)
					runs.expect(Locator.text("Add a target, then start its first run.")).toExist()
					runs.expect(HtmlLocator.role("combobox", { name: "Target" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an empty status tab reads as filtered, with Clear filters, only when a filter besides the status is set", () =>
		expect(
			run(
				Effect.gen(function* () {
					const status = yield* drawn("findings", ALL, {
						findingsSearch: { status: "accepted_risk" },
					})
					status.expect(Locator.text("No accepted risks")).toExist()
					status.expect(HtmlLocator.role("button", { name: "Clear filters" })).toBeAbsent()
					const filtered = yield* drawn("findings", ALL, {
						findingsSearch: { status: "accepted_risk", q: "exports" },
					})
					filtered.expect(HtmlLocator.role("button", { name: "Clear filters" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

it("security code tabs: dialogs", async () => {
	// Add target opens the dialog afresh, and an added target with a run opens that run
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(Msg.ClickedAddTarget())
				assert.isTrue(s.model.isAddTargetOpen)
				assert.strictEqual(s.model.dialogGeneration, 1)
				const target = Option.getOrThrow(Arr.head(TARGETS.targets))
				const started = Option.getOrThrow(Arr.head(RUNS.runs))
				s.send(Msg.AddedTarget({ target, run: started })).expectExact(Navigate)
				assert.deepStrictEqual(argsOf(s), {
					url: `/security/code/runs/${started.id}`,
					isReplace: false,
					toast: {
						type: "success",
						title: `${target.repository} added`,
						description: "The first run has started.",
					},
				})
				s.resolve(Navigate, Component.noop)
				assert.isFalse(s.model.isAddTargetOpen)
			}),
		),
	).resolves.toBeUndefined()

	// a target added without a run says how to start one, or why its run did not start
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const target = Option.getOrThrow(Arr.head(TARGETS.targets))
				s.send(Msg.AddedTarget({ target, run: null })).expectExact(ShowToast)
				assert.deepStrictEqual(argsOf(s), {
					type: "success",
					title: `${target.repository} added`,
					description: "Start a run from the Runs tab.",
				})
				s.resolve(ShowToast, Component.noop)
				const failure = toLoadFailure(new Error("Credits used up"))
				s.send(Msg.AddedTargetWithoutRun({ target, failure })).expectExact(ShowToast)
				assert.deepStrictEqual(argsOf(s), {
					type: "error",
					title: `${target.repository} added, but the first run did not start`,
					description: failure.message,
				})
				s.resolve(ShowToast, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// Spend & models opens only once the settings are in, and a save says so
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(Msg.ClickedSpendAndModels())
				assert.isTrue(s.model.isSpendOpen)
				s.send(Msg.SavedSpend({ settings: SETTINGS })).expectExact(ShowToast)
				assert.deepStrictEqual(argsOf(s), {
					type: "success",
					title: "Spend & models saved",
					description: "New runs use them; running audits check the limit before each agent.",
				})
				s.resolve(ShowToast, Component.noop)
				assert.isFalse(s.model.isSpendOpen)
			}),
		),
	).resolves.toBeUndefined()
})
