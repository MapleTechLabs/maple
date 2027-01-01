// The Foldkit All findings scene tests on the Effect UI page: the list and its links, each
// screen, the filters, tracking writes, the due-date policy and Linear issues.
import {
	IntegrationsPersistenceError,
	type SecurityFindingLinearResponse,
	SecurityFindingsForbiddenError,
	type SecurityFindingsListResponse,
	SecurityPostureDisabledError,
	type SecurityFindingTicket,
} from "@maple/domain/http"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import { ActorId } from "@maple/primitives"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Array as Arr, Effect, Option, Record as Rec, Schema, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { clearFindings, partialFindings, populatedFindings } from "../../../lab/security-findings-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityAllFindingsSearch } from "../../../route/search"
import { Navigate, ShowToast } from "../../../app-requests"
import { securityFixtureEnvelope } from "../fixtures"
import { FINDINGS_LINEAR, FINDINGS_OWNERS, FINDINGS_POLICY } from "./fixtures"
import { FindingsPageNoDeps, seededFindingsPage } from "./FindingsPage"
import {
	CreateFindingIssue,
	FindingsMessage as Msg,
	type FindingsModel,
	RetryFindings,
	SaveFindingPolicy,
	SetFindingTracking,
	UnlinkFindingIssue,
	WaitDueDateSettle,
} from "./messages"

const NOW = Date.UTC(2026, 11, 1, 12, 0)
const DAY = 24 * 60 * 60 * 1000
const CLOUD_KEY = "aws:111111111111:us-east-1:guardduty:9ac3f1"
const CLOUD_ROW = `cloud:${CLOUD_KEY}`
const failure = toLoadFailure(new IntegrationsPersistenceError({ message: "down" }))

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>
}
const argsFor = (s: Pending, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (entry) => entry.command.name === name))?.command.args

const props = (search: SecurityAllFindingsSearch = {}) => ({ ...securityFixtureEnvelope("org_acme"), search })
const href = (search: SecurityAllFindingsSearch = {}) => hrefOf(AppRoute.SecurityFindings({ search }))

type Reads = Readonly<{
	page?: SecurityFindingsListResponse
	search?: SecurityAllFindingsSearch
	linear?: SecurityFindingLinearResponse
	/** Leave the members and the policy unread. */
	isBare?: boolean
	seed?: Partial<FindingsModel>
}>

/** The page in a DOM with its first page and side reads answered. */
const drawn = (reads: Reads = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededFindingsPage(reads.seed), props(reads.search))
		s.loaded("clock", NOW)
		s.loaded("list", [reads.page ?? populatedFindings(NOW)])
		if (reads.isBare === true) Arr.forEach(["owners", "policy"] as const, (name) => s.keepPending(name))
		else {
			s.loaded("owners", FINDINGS_OWNERS)
			s.loaded("policy", FINDINGS_POLICY)
		}
		s.loaded("linear", reads.linear ?? FINDINGS_LINEAR)
		return s
	})

/** The same page without a DOM, for what its update sends. */
const storied = (reads: Reads = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(FindingsPageNoDeps, props(reads.search))
		s.loaded("clock", NOW)
		s.loaded("list", [reads.page ?? populatedFindings(NOW)])
		s.loaded("owners", FINDINGS_OWNERS)
		s.loaded("policy", FINDINGS_POLICY)
		s.loaded("linear", reads.linear ?? FINDINGS_LINEAR)
		return s
	})

const rows = HtmlLocator.role("row")
/** The row at `index` (0 is the header) when it holds `text`. */
const rowWith = (index: number, text: string) =>
	Locator.make(`row ${index} with ${text}`, (root) => {
		const row = Locator.all(root, rows)[index]
		return row !== undefined && Str.includes(text)(Locator.textOf(row)) ? [row] : []
	})

const expectNavigation = (s: Pending, url: string) =>
	expect(argsFor(s, "app/Navigate")).toMatchObject({ url })

describe("security all findings: the list", () => {
	it("opening the page reads the clock, owners, policy, Linear and the list under the URL's filters", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						FindingsPageNoDeps,
						props({ owner: "user_ada", overdue: "1" }),
					)
					const reads = Arr.map(s.queryInfo, (info) => info.name)
					expect(reads).toEqual(
						expect.arrayContaining(["clock", "list", "owners", "policy", "linear"]),
					)
					const list = Arr.findFirst(s.queryInfo, (info) => info.name === "list")
					expect(Option.getOrUndefined(list)?.args).toMatchObject({
						search: { owner: "user_ada", overdue: "1" },
					})
					// Destinations wait for the due-date dialog.
					const destinations = Arr.findFirst(s.queryInfo, (info) => info.name === "destinations")
					expect(Option.getOrUndefined(destinations)?.args).toBeUndefined()
					Arr.forEach(["clock", "list", "owners", "policy", "linear"] as const, (name) =>
						s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined()

		// while the first page loads, no table or empty state shows
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(FindingsPageNoDeps, props())
					s.expect(HtmlLocator.role("table", { name: "Security findings" })).toBeAbsent()
					s.expect(Locator.text("No open findings")).toBeAbsent()
					Arr.forEach(["clock", "list", "owners", "policy", "linear"] as const, (name) =>
						s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined()

		// every source's findings list in one table, worst first, each linking to its source page
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					// Row 0 is the header.
					s.expect(rowWith(1, "SQL injection in the orders export filter")).toExist()
					s.expect(rowWith(1, "Critical")).toExist()
					s.expect(rowWith(6, "Node.js 18.19.0")).toExist()
					const link = (name: string) => s.expect(HtmlLocator.role("link", { name }))
					link("SQL injection in the orders export filter").toHaveAttribute(
						"href",
						hrefOf(
							AppRoute.SecurityFinding({
								targetId: Schema.decodeSync(SecurityAuditTargetId)(
									"5ec0a0d1-0000-4000-8000-000000000001",
								),
								fingerprint: "sqli-orders-export",
							}),
						),
					)
					link("undici 6.19.2: Use of insufficiently random values").toHaveAttribute(
						"href",
						hrefOf(
							AppRoute.SecurityDependencies({
								search: { repo: "5ec0a0d1-0000-4000-8000-0000000000aa" },
							}),
						),
					)
					link(
						"EC2 instance is querying a domain associated with cryptocurrency mining",
					).toHaveAttribute(
						"href",
						hrefOf(
							AppRoute.SecurityCloudFinding({
								search: {
									connection: "8a3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80",
									region: "us-east-1",
									source: "guardduty",
									id: "9ac3f1",
								},
							}),
						),
					)
					link("CVE-2024-38063 on 14 devices").toHaveAttribute(
						"href",
						hrefOf(AppRoute.SecurityDevices()),
					)
					// Telemetry findings have no stored first sighting.
					s.expect(rowWith(2, "Not tracked")).toExist()
					s.expect(rowWith(1, "12d")).toExist()
					s.expect(HtmlLocator.role("link", { name: "All findings" })).toHaveAttribute(
						"href",
						href(),
					)
				}),
			),
		).resolves.toBeUndefined()

		// a source that could not be read says so, and one not set up is named under the list
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ page: partialFindings(NOW) })
					s.expect(Locator.text("Couldn't read Cloud")).toExist()
					s.expect(
						Locator.text("Not set up yet: Devices. Their findings join this list once they are."),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with every source clear the page says so and a page with more findings offers the next one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ page: clearFindings(NOW) })
					s.expect(Locator.text("No open findings")).toExist()
					s.expect(Locator.text("Every source that was read is clear.")).toExist()
					s.expect(HtmlLocator.role("table", { name: "Security findings" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		await expect(
			run(
				Effect.gen(function* () {
					const page = { ...populatedFindings(NOW), total: 60, nextOffset: 6 }
					const s = yield* drawn({ page })
					s.expect(HtmlLocator.role("button", { name: /Load more|Show more/ })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("security all findings: screens", () => {
	const failedWith = (cause: ReturnType<typeof toLoadFailure>) =>
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(FindingsPageNoDeps, props())
			s.loaded("clock", NOW)
			Arr.forEach(["owners", "policy", "linear"] as const, (name) => s.keepPending(name))
			s.loadFailed("list", cause)
			return s
		})

	it("an org outside the rollout is told so, not shown an error", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* failedWith(
						toLoadFailure(new SecurityPostureDisabledError({ message: "Not enabled" })),
					)
					s.expect(Locator.text("All findings is not enabled for this organization")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Try again" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a viewer without security access is told who can open it
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* failedWith(
						toLoadFailure(
							new SecurityFindingsForbiddenError({ message: "Missing security:manage" }),
						),
					)
					s.expect(Locator.text("Security is visible to admins and engineers only")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a failed read is an error whose retry reads everything again
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* failedWith(
						toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" })),
					)
					s.expect(Locator.text("Couldn't load security findings")).toExist()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryFindings)
					s.resolve(RetryFindings, Component.noop)
					s.loaded("list", [populatedFindings(NOW)])
					s.expect(HtmlLocator.role("table", { name: "Security findings" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("security all findings: filters", async () => {
	// a filter that matches nothing offers to clear it, which navigates to the unfiltered list
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn({ page: clearFindings(NOW), search: { source: "cloud" } })
				s.expect(Locator.text("No open findings")).toBeAbsent()
				// The toolbar's and the empty state's.
				const clear = HtmlLocator.role("button", { name: "Clear filters" })
				s.expect(clear).toHaveCount(2)
				const story = yield* storied({ page: clearFindings(NOW), search: { source: "cloud" } })
				story.send(Msg.ClickedClearFilters()).expectExact(Navigate)
				expectNavigation(story, href())
				story.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a filter or a submitted search navigates; owner and overdue ride the URL too
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				s.send(Msg.ChangedFilter({ filter: "severity", value: "high" })).expectExact(Navigate)
				expectNavigation(s, href({ severity: "high" }))
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedFilter({ filter: "owner", value: "mine" }))
				expectNavigation(s, href({ owner: "mine" }))
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedFilter({ filter: "overdue", value: "1" }))
				expectNavigation(s, href({ overdue: "1" }))
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedSearchText({ value: "  undici  " }))
				s.send(Msg.SubmittedSearch())
				expectNavigation(s, href({ q: "undici" }))
				s.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("security all findings: owners and due dates", async () => {
	// each row shows its owner and due date, and an overdue one says by how much
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn()
				s.expect(
					HtmlLocator.role("combobox", {
						name: "Owner of SQL injection in the orders export filter",
					}),
				).toHaveText("Ada Lovelace")
				s.expect(rowWith(1, "5d overdue")).toExist()
				s.expect(rowWith(3, "Due in 10d · set by hand")).toExist()
				s.expect(rowWith(2, "No due date")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// picking an owner saves it, and the row keeps the saved owner until the list reads it back
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				const owner = Arr.getUnsafe(FINDINGS_OWNERS.owners, 0)
				s.send(Msg.ChangedOwner({ source: "cloud", findingKey: CLOUD_KEY, value: owner.userId }))
				s.expectExact(SetFindingTracking)
				expect(argsFor(s, "securityFindings/SetTracking")).toEqual({
					request: { source: "cloud", findingKey: CLOUD_KEY, owner: owner.userId },
				})
				s.resolve(SetFindingTracking, {
					source: "cloud",
					findingKey: CLOUD_KEY,
					owner: {
						actorId: Schema.decodeSync(ActorId)("5ec0a0d1-0000-4000-8000-0000000000c1"),
						userId: owner.userId,
					},
					dueAt: NOW + 10 * DAY,
				})
				assert.deepStrictEqual(Rec.keys(s.model.overrides), [CLOUD_ROW])
				assert.deepStrictEqual(s.model.saving, [])
				// A fresh read of the list carries the write, so it stops shadowing the row.
				s.loaded("list", [{ ...populatedFindings(NOW), total: 7 }])
				assert.deepStrictEqual(s.model.overrides, {})
			}),
		),
	).resolves.toBeUndefined()

	// a due date saves once it holds still, so typing "12" for the day does not save "1" first
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				const typed = (value: string) => ({ source: "cloud", findingKey: CLOUD_KEY, value }) as const
				s.send(Msg.ChangedDueDate(typed("2026-12-01"))).keepPending(WaitDueDateSettle)
				s.send(Msg.ChangedDueDate(typed("2026-12-12")))
				s.resolve(WaitDueDateSettle, Msg.SettledDueDate(typed("2026-12-01")))
				assert.deepStrictEqual(s.model.saving, [])
				s.resolve(WaitDueDateSettle, Msg.SettledDueDate(typed("2026-12-12")))
				expect(argsFor(s, "securityFindings/SetTracking")).toMatchObject({
					request: { dueAt: Date.UTC(2026, 11, 12, 23, 59, 59, 999) },
				})
				assert.deepStrictEqual(s.model.dueDrafts, {})
				s.fail(SetFindingTracking, failure).resolve(ShowToast, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a due date set by hand is sent as the end of its UTC day; one write per row at a time
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				const settle = (value: string) =>
					s.resolve(
						WaitDueDateSettle,
						Msg.SettledDueDate({ source: "cloud", findingKey: CLOUD_KEY, value }),
					)
				s.send(Msg.ChangedDueDate({ source: "cloud", findingKey: CLOUD_KEY, value: "2026-12-24" }))
				settle("2026-12-24").expectExact(SetFindingTracking)
				expect(argsFor(s, "securityFindings/SetTracking")).toEqual({
					request: {
						source: "cloud",
						findingKey: CLOUD_KEY,
						dueAt: Date.UTC(2026, 11, 24, 23, 59, 59, 999),
					},
				})
				s.keepPending(SetFindingTracking)
				s.send(Msg.ChangedDueDate({ source: "cloud", findingKey: CLOUD_KEY, value: "" }))
				// The date waits for the write in flight.
				settle("").keepPending(WaitDueDateSettle)
				assert.strictEqual(s.pending.length, 2)
				s.fail(SetFindingTracking, failure)
				expect(argsFor(s, "app/ShowToast")).toMatchObject({
					type: "error",
					title: "Couldn't save the finding",
				})
				s.resolve(ShowToast, Component.noop).expectExact(WaitDueDateSettle)
				assert.deepStrictEqual(s.model.saving, [])
				// Clearing it goes back to the policy.
				settle("")
				expect(argsFor(s, "securityFindings/SetTracking")).toMatchObject({
					request: { dueAt: null },
				})
				s.fail(SetFindingTracking, failure).resolve(ShowToast, Component.noop)
				// A value that is not a day sends nothing.
				s.send(
					Msg.ChangedDueDate({ source: "cloud", findingKey: CLOUD_KEY, value: "2026-13-45" }),
				).expectNone()
			}),
		),
	).resolves.toBeUndefined()
})

it("security all findings: due-date policy", async () => {
	// the Due dates button waits for the policy, then is ready
	await expect(
		run(
			Effect.gen(function* () {
				const bare = yield* drawn({ isBare: true })
				bare.expect(HtmlLocator.role("button", { name: "Due dates" })).toBeDisabled()
				const ready = yield* drawn()
				ready
					.expect(HtmlLocator.role("button", { name: "Due dates" }))
					.toHaveAttribute("disabled", false)
			}),
		),
	).resolves.toBeUndefined()

	// the policy opens from the toolbar, refuses a bad number and saves
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				s.send(Msg.ClickedEditPolicy())
				assert.isTrue(s.model.isPolicyOpen)
				s.keepPending("destinations")
				s.send(Msg.ChangedPolicyDays({ severity: "critical", value: "0" }))
				s.send(Msg.SubmittedPolicy()).expectNone()
				s.send(Msg.ChangedPolicyDays({ severity: "critical", value: "3" }))
				s.send(Msg.SubmittedPolicy()).expectExact(SaveFindingPolicy)
				const next = { ...FINDINGS_POLICY, dueDays: { ...FINDINGS_POLICY.dueDays, critical: 3 } }
				expect(argsFor(s, "securityFindings/SavePolicy")).toEqual({ policy: next })
				s.resolve(SaveFindingPolicy, next)
				assert.isFalse(s.model.isPolicyOpen)
			}),
		),
	).resolves.toBeUndefined()
})

const LINEAR: SecurityFindingLinearResponse = {
	connected: true,
	teams: [
		{ id: "team_1", key: "SEC", name: "Security" },
		{ id: "team_2", key: "ENG", name: "Engineering" },
	],
	defaultTeamId: "team_2",
}
const NO_LINEAR: SecurityFindingLinearResponse = { connected: false, teams: [], defaultTeamId: null }

it("security all findings: Linear issues", async () => {
	// a row with an issue links to it and shows its state; the others offer to file one
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn({ linear: LINEAR })
				s.expect(HtmlLocator.role("link", { name: "SEC-12" })).toHaveAttribute(
					"href",
					"https://linear.app/acme/issue/SEC-12",
				)
				s.expect(rowWith(1, "In Progress")).toExist()
				s.expect(
					HtmlLocator.role("button", {
						name: "Create a Linear issue for Secrets probe answered: /.env",
					}),
				).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// without Linear connected, a row leads to connecting it and filing opens nothing
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn({ linear: NO_LINEAR })
				const connect = HtmlLocator.role("link", { name: "Connect Linear" })
				expect(s.all(connect).length).toBeGreaterThan(0)
				const story = yield* storied({ linear: NO_LINEAR })
				story.send(Msg.ClickedCreateIssue({ source: "cloud", findingKey: CLOUD_KEY, title: "EC2" }))
				assert.isFalse(story.model.isTicketOpen)
			}),
		),
	).resolves.toBeUndefined()

	// filing an issue uses the remembered team, then shows the issue on the row
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied({ linear: LINEAR })
				s.send(Msg.ClickedCreateIssue({ source: "cloud", findingKey: CLOUD_KEY, title: "EC2" }))
				assert.deepStrictEqual([s.model.isTicketOpen, s.model.ticketTeamId], [true, "team_2"])
				s.send(Msg.ChangedTicketTeam({ teamId: "team_1" }))
				s.send(Msg.SubmittedTicket()).expectExact(CreateFindingIssue)
				expect(argsFor(s, "securityFindings/CreateIssue")).toEqual({
					request: { source: "cloud", findingKey: CLOUD_KEY, teamId: "team_1" },
				})
				// A second submit while the first is in flight sends nothing.
				s.keepPending(CreateFindingIssue).send(Msg.SubmittedTicket())
				assert.strictEqual(s.pending.length, 1)
				const ticket = {
					provider: "linear",
					identifier: "SEC-13",
					url: "https://linear.app/acme/issue/SEC-13",
					state: "Todo",
				} satisfies SecurityFindingTicket
				s.resolve(CreateFindingIssue, ticket).expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
				assert.isFalse(s.model.isTicketOpen)
				// The team just used is the one offered next.
				s.send(Msg.ClickedCreateIssue({ source: "code", findingKey: "x", title: "Other" }))
				assert.strictEqual(s.model.ticketTeamId, "team_1")
				// The row shows the filed issue until the list reads it back.
				assert.deepStrictEqual(s.model.tickets, { [CLOUD_ROW]: ticket })
			}),
		),
	).resolves.toBeUndefined()

	// a failed issue says why and keeps the dialog open to retry
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied({ linear: LINEAR })
				s.send(Msg.ClickedCreateIssue({ source: "cloud", findingKey: CLOUD_KEY, title: "EC2" }))
				s.send(Msg.SubmittedTicket())
				s.fail(CreateFindingIssue, failure).expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
				assert.deepStrictEqual([s.model.isCreatingTicket, s.model.isTicketOpen], [false, true])
			}),
		),
	).resolves.toBeUndefined()

	// unlinking an issue sends one request, then the row offers to file a new one
	await expect(
		run(
			Effect.gen(function* () {
				const findingKey = "acme/shop@main#sqli-orders-export"
				const s = yield* storied({ linear: LINEAR })
				s.send(Msg.ClickedUnlinkIssue({ source: "code", findingKey })).expectExact(UnlinkFindingIssue)
				expect(argsFor(s, "securityFindings/UnlinkIssue")).toEqual({
					request: { source: "code", findingKey },
				})
				s.keepPending(UnlinkFindingIssue).send(Msg.ClickedUnlinkIssue({ source: "code", findingKey }))
				assert.strictEqual(s.pending.length, 1)
				s.resolve(UnlinkFindingIssue, { unlinked: true }).expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
				assert.deepStrictEqual(s.model.tickets, { [`code:${findingKey}`]: null })
			}),
		),
	).resolves.toBeUndefined()
})

it("an owner is not called a former member before the members are read", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn({ isBare: true })
				s.expect(Locator.text("Former member")).toBeAbsent()
				s.expect(
					HtmlLocator.role("combobox", {
						name: "Owner of SQL injection in the orders export filter",
					}),
				).toHaveText("Assigned")
			}),
		),
	).resolves.toBeUndefined())
