import { OrgId } from "@maple/domain"
import { ActorId } from "@maple/primitives"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import {
	DEFAULT_SECURITY_DUE_DAYS,
	IntegrationsPersistenceError,
	SecurityFindingOwnersResponse,
	type SecurityFindingTicket,
	SecurityFindingsForbiddenError,
	SecurityFindingsListResponse,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MountNetworkAutoRetry } from "@maple/views/ui/error-state"
import { Array as Arr, Record as Rec, Result, Schema } from "effect"
import {
	all,
	change,
	Command,
	expect as expectView,
	given,
	Mount,
	nth,
	role,
	scene,
	text,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import {
	clearFindings,
	findingOwners,
	OWNER_GRACE,
	partialFindings,
	populatedFindings,
} from "../../../lab/security-findings-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityAllFindingsSearch } from "../../../route/search"
import type { PageContext } from "../../contract"
import {
	CreateLinearIssue,
	UnlinkTicket,
	FetchFirstPage,
	FetchLinear,
	FetchNextPage,
	FetchOwners,
	FetchPolicy,
	ReadFindingsClock,
	SavePolicy,
	SetTracking,
} from "./command"
import { type FindingsPage, Message, type Model } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_acme"),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasSecurityPosture: true,
}
const NOW = Date.UTC(2026, 11, 1, 12, 0)
const routeOf = (search: SecurityAllFindingsSearch = {}) => AppRoute.SecurityFindings({ search })
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()

const answeredWith = (
	result: Result.Result<FindingsPage, ReturnType<typeof toLoadFailure>>,
	search: SecurityAllFindingsSearch = {},
): Model =>
	Arr.reduce(
		[
			() => Message.ReadClock({ nowMs: NOW }),
			(model: Model) => Message.CompletedFetchFirstPage({ key: model.firstPage.key ?? "", result }),
		],
		init(routeOf(search), context).model,
		(model, toMessage) => pageUpdate(model, toMessage(model)).model,
	)
const loaded = (page: FindingsPage, search: SecurityAllFindingsSearch = {}) =>
	answeredWith(Result.succeed(page), search)

const DAY = 24 * 60 * 60 * 1000
const POLICY = { dueDays: DEFAULT_SECURITY_DUE_DAYS, overdueDestinationIds: [] }
const CLOUD_KEY = "aws:111111111111:us-east-1:guardduty:9ac3f1"

/** Loaded, with the members and the default policy read. */
const triaged = (): Model =>
	Arr.reduce(
		[
			Message.CompletedFetchOwners({
				result: Result.succeed(
					Schema.decodeSync(SecurityFindingOwnersResponse)({ owners: findingOwners }),
				),
			}),
			Message.CompletedFetchPolicy({ result: Result.succeed(POLICY) }),
		],
		loaded(populatedFindings(NOW)),
		(model, message) => pageUpdate(model, message).model,
	)

describe("security all findings", () => {
	test("opening the page reads the clock, owners, policy and Linear, then the first page once, under its key", () => {
		const opened = init(routeOf(), context)
		const key = opened.model.firstPage.key ?? ""
		expect(key).not.toBe("")
		const requests = (commands: ReadonlyArray<{ readonly name: string; readonly args?: unknown }>) =>
			Arr.map(commands, ({ name, args }) => ({ name, args }))
		expect(requests(opened.commands ?? [])).toEqual(
			requests([
				ReadFindingsClock(),
				FetchOwners(),
				FetchPolicy(),
				FetchLinear(),
				FetchFirstPage({ key, search: {} }),
			]),
		)
	})

	test("while the first page loads, no table or empty state shows", () => {
		scene(
			{ update: pageUpdate, view },
			given(init(routeOf(), context).model),
			expectView(role("table", { name: "Security findings" })).toBeAbsent(),
			expectView(text("No open findings")).toBeAbsent(),
		)
	})

	test("every source's findings list in one table, worst first, each linking to its source page", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedFindings(NOW))),
			// Row 0 is the header.
			expectView(nth(all.role("row"), 1)).toContainText("SQL injection in the orders export filter"),
			expectView(nth(all.role("row"), 1)).toContainText("Critical"),
			expectView(nth(all.role("row"), 6)).toContainText("Node.js 18.19.0"),
			expectView(role("link", { name: "SQL injection in the orders export filter" })).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityFinding({
						targetId: Schema.decodeSync(SecurityAuditTargetId)(
							"5ec0a0d1-0000-4000-8000-000000000001",
						),
						fingerprint: "sqli-orders-export",
					}),
				),
			),
			expectView(
				role("link", { name: "undici 6.19.2: Use of insufficiently random values" }),
			).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityDependencies({
						search: { repo: "5ec0a0d1-0000-4000-8000-0000000000aa" },
					}),
				),
			),
			expectView(
				role("link", {
					name: "EC2 instance is querying a domain associated with cryptocurrency mining",
				}),
			).toHaveAttr(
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
			),
			expectView(role("link", { name: "CVE-2024-38063 on 14 devices" })).toHaveAttr(
				"href",
				hrefOf(AppRoute.SecurityDevices()),
			),
			// Telemetry findings have no stored first sighting.
			expectView(nth(all.role("row"), 2)).toContainText("Not tracked"),
			expectView(nth(all.role("row"), 1)).toContainText("12d"),
		)
	})

	test("All findings leads the Security rail", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedFindings(NOW))),
			expectView(role("link", { name: "All findings" })).toHaveAttr(
				"href",
				hrefOf(AppRoute.SecurityFindings({ search: {} })),
			),
		)
	})

	test("a source that could not be read says so, and one not set up is named under the list", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(partialFindings(NOW))),
			expectView(text("Couldn't read Cloud")).toExist(),
			expectView(
				text("Not set up yet: Devices. Their findings join this list once they are."),
			).toExist(),
		)
	})

	test("with every source clear the page says so", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(clearFindings(NOW))),
			expectView(text("No open findings")).toExist(),
			expectView(text("Every source that was read is clear.")).toExist(),
			expectView(role("table", { name: "Security findings" })).toBeAbsent(),
		)
	})

	test("a filter that matches nothing offers to clear it, which navigates to the unfiltered list", () => {
		const filtered = loaded(clearFindings(NOW), { source: "cloud" })
		scene(
			{ update: pageUpdate, view },
			given(filtered),
			expectView(text("No open findings")).toBeAbsent(),
			expectView(role("button", { name: "Clear filters" })).toExist(),
		)
		expect(pageUpdate(filtered, Message.ClickedClearFilters()).outMessage).toMatchObject({
			url: hrefOf(routeOf()),
		})
	})

	test("a filter or a submitted search navigates; the request follows the URL", () => {
		const model = loaded(populatedFindings(NOW))
		expect(
			pageUpdate(model, Message.ChangedFilter({ filter: "severity", value: "high" })).outMessage,
		).toMatchObject({ url: hrefOf(routeOf({ severity: "high" })) })
		const typed = pageUpdate(model, Message.ChangedSearchText({ value: "  undici  " })).model
		expect(pageUpdate(typed, Message.SubmittedSearch()).outMessage).toMatchObject({
			url: hrefOf(routeOf({ q: "undici" })),
		})
	})

	test("a page with more findings loads the next one from its offset", () => {
		const first = Schema.decodeSync(SecurityFindingsListResponse)({
			...Schema.encodeSync(SecurityFindingsListResponse)(populatedFindings(NOW)),
			total: 60,
			nextOffset: 6,
		})
		const model = loaded(first)
		const next = pageUpdate(model, Message.ClickedLoadMore())
		const key = model.firstPage.key ?? ""
		expect(Arr.map(next.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual(
			Arr.map(
				[FetchNextPage({ key, generation: model.laterPages.generation, search: {}, offset: 6 })],
				({ name, args }) => ({ name, args }),
			),
		)
	})

	test("an org outside the rollout is told so, not shown an error", () => {
		scene(
			{ update: pageUpdate, view },
			given(
				answeredWith(
					Result.fail(toLoadFailure(new SecurityPostureDisabledError({ message: "Not enabled" }))),
				),
			),
			expectView(text("All findings is not enabled for this organization")).toExist(),
			expectView(role("button", { name: "Retry" })).toBeAbsent(),
		)
	})

	test("a viewer without security access is told who can open it", () => {
		scene(
			{ update: pageUpdate, view },
			given(
				answeredWith(
					Result.fail(
						toLoadFailure(
							new SecurityFindingsForbiddenError({ message: "Missing security:manage" }),
						),
					),
				),
			),
			expectView(text("Security is visible to org admins and engineers only")).toExist(),
		)
	})

	test("a failed read is an error that retries into the findings", () => {
		const failed = answeredWith(
			Result.fail(toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" }))),
		)
		const key = pageUpdate(failed, Message.ClickedRetry()).model.firstPage.key ?? ""
		scene(
			{ update: pageUpdate, view },
			given(failed),
			expectView(text("Couldn't load security findings")).toExist(),
			Mount.resolve(
				MountNetworkAutoRetry({ retryKey: JSON.stringify(Message.ClickedRetry()) }),
				Message.ClickedRetry(),
			),
			Command.resolve(ReadFindingsClock(), Message.ReadClock({ nowMs: NOW })),
			Command.resolve(
				FetchFirstPage({ key, search: {} }),
				Message.CompletedFetchFirstPage({ key, result: Result.succeed(populatedFindings(NOW)) }),
			),
			Mount.expectEnded(MountNetworkAutoRetry),
			expectView(role("table", { name: "Security findings" })).toExist(),
		)
	})

	test("each row shows its owner and due date, and an overdue one says by how much", () => {
		scene(
			{ update: pageUpdate, view },
			given(triaged()),
			expectView(
				role("combobox", { name: "Owner of SQL injection in the orders export filter" }),
			).toHaveValue("user_ada"),
			expectView(nth(all.role("row"), 1)).toContainText("5d overdue"),
			expectView(nth(all.role("row"), 3)).toContainText("Due in 10d · set by hand"),
			expectView(nth(all.role("row"), 2)).toContainText("No due date"),
		)
	})

	test("picking an owner saves it, and the row keeps the saved owner", () => {
		const title = "EC2 instance is querying a domain associated with cryptocurrency mining"
		const saved = Schema.decodeSync(SecurityFindingOwnersResponse)({ owners: findingOwners }).owners[0]
		scene(
			{ update: pageUpdate, view },
			given(triaged()),
			change(role("combobox", { name: `Owner of ${title}` }), "user_ada"),
			Command.resolve(
				SetTracking({
					rowKey: `cloud:${CLOUD_KEY}`,
					request: { source: "cloud", findingKey: CLOUD_KEY, owner: saved?.userId ?? null },
				}),
				Message.CompletedSetTracking({
					rowKey: `cloud:${CLOUD_KEY}`,
					result: Result.succeed({
						source: "cloud",
						findingKey: CLOUD_KEY,
						owner: {
							actorId: Schema.decodeSync(ActorId)("5ec0a0d1-0000-4000-8000-0000000000c1"),
							userId: saved?.userId ?? null,
						},
						dueAt: NOW + 10 * DAY,
					}),
				}),
			),
			expectView(role("combobox", { name: `Owner of ${title}` })).toHaveValue("user_ada"),
		)
	})

	test("a due date set by hand is sent as the end of its UTC day; clearing it goes back to the policy", () => {
		const model = triaged()
		const set = pageUpdate(
			model,
			Message.ChangedDueDate({ source: "cloud", findingKey: CLOUD_KEY, value: "2026-12-24" }),
		)
		expect(set.commands?.[0]?.args).toEqual({
			rowKey: `cloud:${CLOUD_KEY}`,
			request: {
				source: "cloud",
				findingKey: CLOUD_KEY,
				dueAt: Date.UTC(2026, 11, 24, 23, 59, 59, 999),
			},
		})
		// One write per row at a time: a second edit waits for the first.
		const again = pageUpdate(
			set.model,
			Message.ChangedDueDate({ source: "cloud", findingKey: CLOUD_KEY, value: "" }),
		)
		expect(again.commands ?? []).toEqual([])
		const cleared = pageUpdate(
			model,
			Message.ChangedDueDate({ source: "cloud", findingKey: CLOUD_KEY, value: "" }),
		)
		expect(cleared.commands?.[0]?.args).toMatchObject({ request: { dueAt: null } })
	})

	test("a saved write shows until a fresh read of the list replaces it", () => {
		const rowKey = `cloud:${CLOUD_KEY}`
		const written = pageUpdate(
			triaged(),
			Message.CompletedSetTracking({
				rowKey,
				result: Result.succeed({ source: "cloud", findingKey: CLOUD_KEY, owner: null, dueAt: null }),
			}),
		).model
		expect(Rec.keys(written.overrides)).toEqual([rowKey])
		const retried = pageUpdate(written, Message.ClickedRetry()).model
		const reread = pageUpdate(
			retried,
			Message.CompletedFetchFirstPage({
				key: retried.firstPage.key ?? "",
				result: Result.succeed(populatedFindings(NOW)),
			}),
		).model
		expect(reread.overrides).toEqual({})
	})

	test("a write that fails says so and frees the row", () => {
		const rowKey = `cloud:${CLOUD_KEY}`
		const saving = pageUpdate(
			triaged(),
			Message.ChangedOwner({ source: "cloud", findingKey: CLOUD_KEY, value: OWNER_GRACE.userId }),
		).model
		const failed = pageUpdate(
			saving,
			Message.CompletedSetTracking({
				rowKey,
				result: Result.fail(toLoadFailure(new IntegrationsPersistenceError({ message: "down" }))),
			}),
		)
		expect(failed.outMessage?._tag).toBe("RequestedToast")
		expect(failed.model.saving).toEqual([])
	})

	test("the owner and overdue filters navigate, and the request carries them", () => {
		const model = triaged()
		expect(
			pageUpdate(model, Message.ChangedFilter({ filter: "owner", value: "mine" })).outMessage,
		).toMatchObject({ url: hrefOf(routeOf({ owner: "mine" })) })
		expect(
			pageUpdate(model, Message.ChangedFilter({ filter: "overdue", value: "1" })).outMessage,
		).toMatchObject({ url: hrefOf(routeOf({ overdue: "1" })) })
		const filtered = init(routeOf({ owner: "user_ada", overdue: "1" }), context)
		expect(
			Arr.findFirst(
				filtered.commands ?? [],
				(command) => command.name === "SecurityApiFindingsFirstPage",
			),
		).toMatchObject({ _tag: "Some" })
	})

	test("the due-date policy opens from the toolbar, refuses a bad number and saves", () => {
		const opened = pageUpdate(triaged(), Message.ClickedEditPolicy()).model
		expect(opened.policyDialog.isOpen).toBe(true)
		const bad = pageUpdate(opened, Message.ChangedPolicyDays({ severity: "critical", value: "0" })).model
		expect(pageUpdate(bad, Message.SubmittedPolicy()).commands ?? []).toEqual([])
		const good = pageUpdate(bad, Message.ChangedPolicyDays({ severity: "critical", value: "3" })).model
		const submitted = pageUpdate(good, Message.SubmittedPolicy())
		const next = { ...POLICY, dueDays: { ...POLICY.dueDays, critical: 3 } }
		expect(Arr.map(submitted.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual(
			Arr.map([SavePolicy({ policy: next })], ({ name, args }) => ({ name, args })),
		)
		const saved = pageUpdate(
			submitted.model,
			Message.CompletedSavePolicy({ result: Result.succeed(next) }),
		)
		expect(saved.model.policy).toEqual(next)
		expect(saved.model.policyDialog.isOpen).toBe(false)
		// Policy dates move on every row, so the list reads again.
		expect(
			Arr.some(saved.commands ?? [], (command) => command.name === "SecurityApiFindingsFirstPage"),
		).toBe(true)
	})

	test("the Due dates button waits for the policy, then is ready", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedFindings(NOW))),
			expectView(role("button", { name: "Due dates" })).toBeDisabled(),
		)
		scene(
			{ update: pageUpdate, view },
			given(triaged()),
			expectView(role("button", { name: "Due dates" })).toBeEnabled(),
		)
	})

	const LINEAR = {
		connected: true,
		teams: [
			{ id: "team_1", key: "SEC", name: "Security" },
			{ id: "team_2", key: "ENG", name: "Engineering" },
		],
		defaultTeamId: "team_2",
	}
	const NO_LINEAR = { connected: false, teams: [], defaultTeamId: null }
	const withLinear = (linear: typeof LINEAR | typeof NO_LINEAR) =>
		pageUpdate(triaged(), Message.CompletedFetchLinear({ result: Result.succeed(linear) })).model

	test("a row with an issue links to it and shows its state; the others offer to file one", () => {
		scene(
			{ update: pageUpdate, view },
			given(withLinear(LINEAR)),
			expectView(role("link", { name: "SEC-12" })).toHaveAttr(
				"href",
				"https://linear.app/acme/issue/SEC-12",
			),
			expectView(nth(all.role("row"), 1)).toContainText("In Progress"),
			expectView(
				role("button", { name: "Create a Linear issue for Secrets probe answered: /.env" }),
			).toExist(),
		)
	})

	test("without Linear connected, a row leads to connecting it", () => {
		const model = withLinear(NO_LINEAR)
		scene(
			{ update: pageUpdate, view },
			given(model),
			expectView(nth(all.role("link", { name: "Connect Linear" }), 0)).toHaveAttr(
				"href",
				hrefOf(AppRoute.Integrations({ search: { integration: "linear" } })),
			),
		)
		const clicked = pageUpdate(
			model,
			Message.ClickedCreateIssue({ source: "cloud", findingKey: CLOUD_KEY, title: "EC2" }),
		)
		expect(clicked.model.ticketDialog.isOpen).toBe(false)
	})

	test("filing an issue uses the remembered team, then shows the issue on the row", () => {
		const rowKey = `cloud:${CLOUD_KEY}`
		const opened = pageUpdate(
			withLinear(LINEAR),
			Message.ClickedCreateIssue({ source: "cloud", findingKey: CLOUD_KEY, title: "EC2" }),
		).model
		expect(opened.ticketDialog.isOpen).toBe(true)
		expect(opened.ticketTeamId).toBe("team_2")
		const picked = pageUpdate(opened, Message.ChangedTicketTeam({ teamId: "team_1" })).model
		const submitted = pageUpdate(picked, Message.SubmittedTicket())
		expect(Arr.map(submitted.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual(
			Arr.map(
				[
					CreateLinearIssue({
						rowKey,
						request: { source: "cloud", findingKey: CLOUD_KEY, teamId: "team_1" },
					}),
				],
				({ name, args }) => ({ name, args }),
			),
		)
		// A second submit while the first is in flight sends nothing.
		expect(pageUpdate(submitted.model, Message.SubmittedTicket()).commands ?? []).toEqual([])
		const ticket = {
			provider: "linear",
			identifier: "SEC-13",
			url: "https://linear.app/acme/issue/SEC-13",
			state: "Todo",
		} satisfies SecurityFindingTicket
		const done = pageUpdate(
			submitted.model,
			Message.CompletedCreateTicket({ rowKey, result: Result.succeed(ticket) }),
		)
		expect(done.model.ticketDialog.isOpen).toBe(false)
		expect(done.model.linear?.defaultTeamId).toBe("team_1")
		expect(done.outMessage?._tag).toBe("RequestedToast")
		// The row shows the issue once the dialog has gone.
		scene(
			{ update: pageUpdate, view },
			given({ ...withLinear(LINEAR), tickets: done.model.tickets }),
			expectView(role("link", { name: "SEC-13" })).toExist(),
		)
	})

	test("a failed issue says why and keeps the dialog open to retry", () => {
		const rowKey = `cloud:${CLOUD_KEY}`
		const opened = pageUpdate(
			withLinear(LINEAR),
			Message.ClickedCreateIssue({ source: "cloud", findingKey: CLOUD_KEY, title: "EC2" }),
		).model
		const submitted = pageUpdate(opened, Message.SubmittedTicket()).model
		const failed = pageUpdate(
			submitted,
			Message.CompletedCreateTicket({
				rowKey,
				result: Result.fail(toLoadFailure(new IntegrationsPersistenceError({ message: "down" }))),
			}),
		)
		expect(failed.outMessage?._tag).toBe("RequestedToast")
		expect(failed.model.isCreatingTicket).toBe(false)
		expect(failed.model.ticketDialog.isOpen).toBe(true)
	})

	test("unlinking an issue sends one request, then the row offers to file a new one", () => {
		const findingKey = "acme/shop@main#sqli-orders-export"
		const rowKey = `code:${findingKey}`
		const model = withLinear(LINEAR)
		const clicked = pageUpdate(model, Message.ClickedUnlinkIssue({ source: "code", findingKey }))
		expect(Arr.map(clicked.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual(
			Arr.map(
				[UnlinkTicket({ rowKey, request: { source: "code", findingKey } })],
				({ name, args }) => ({ name, args }),
			),
		)
		// A second click while the first is in flight sends nothing.
		expect(
			pageUpdate(clicked.model, Message.ClickedUnlinkIssue({ source: "code", findingKey })).commands ??
				[],
		).toEqual([])
		const done = pageUpdate(
			clicked.model,
			Message.CompletedUnlinkTicket({ rowKey, result: Result.succeed({ unlinked: true }) }),
		)
		expect(done.outMessage?._tag).toBe("RequestedToast")
		scene(
			{ update: pageUpdate, view },
			given(done.model),
			expectView(role("link", { name: "SEC-12" })).toBeAbsent(),
			expectView(
				role("button", {
					name: "Create a Linear issue for SQL injection in the orders export filter",
				}),
			).toExist(),
		)
	})
})
