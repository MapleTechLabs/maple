// What the agent reports, written into the tables. Each report is an upsert: sending it again
// changes nothing and writes no activity. Runs in one transaction on the locked migration.

import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationItems,
	MigrationProblems,
	MigrationPullRequests,
	Migrations,
	MigrationServices,
	MigrationTools,
	type MigrationItemRow,
	type MigrationRow,
	type MigrationToolRow,
} from "@maple/db/tables"
import {
	MIGRATION_ISSUES_MAX,
	MIGRATION_ITEMS_MAX,
	MIGRATION_ITEMS_PER_REPORT,
	MIGRATION_SERVICES_MAX,
	MIGRATION_TOOLS_MAX,
	MigrationInvalidError,
	NOT_LIVE_YET,
	readyMigrationToolOf,
	type MigrationActor,
	type MigrationItemKind,
	type MigrationScope,
	type MigrationToolState,
} from "@maple/domain/migration/model"
import { pullRequestAddressOf, webAddressOf } from "@maple/domain/migration/web-address"
import type {
	MigrationItemReport,
	MigrationProblemReport,
	MigrationPullRequestReport,
	MigrationServiceReport,
	MigrationToolReport,
} from "@maple/domain/migration/reports"
import { Array as Arr, Effect, Number as Num, Option, Record as Rec } from "effect"
import { cleanLine } from "@maple/backend-core/text/clean-line"
import { existingIds, internalIdOf, isLinkedKind, LINKED_KINDS, type LinkedKind } from "./maple-objects"
import { namesOf, writeActivity, type MigrationActivityLine } from "./migration-activity"
import { finishWhenDone } from "./migration-end"

const invalid = (message: string) => Effect.fail(new MigrationInvalidError({ message }))

/** The last report of each key: one statement can't write the same row twice. */
const lastByKey = <Row>(rows: ReadonlyArray<Row>, key: (row: Row) => string): ReadonlyArray<Row> =>
	Arr.fromIterable(new Map(Arr.map(rows, (row) => [key(row), row])).values())

// Scope

const SCOPE_WORDS = {
	both: "live data and the history",
	live: "live data only",
	history: "the history only",
} as const satisfies { readonly [Scope in MigrationScope]: string }

/** What the person told the agent to move. They can change it until the import starts. */
export const writeScope = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	scope: MigrationScope,
	now: number,
) {
	if (migration.scope === scope) return
	if (migration.importApprovedAt !== null) {
		return yield* invalid("The import has started, so what moves can't change anymore.")
	}
	yield* db.run(
		PG.update(Migrations)
			// Without a history there is no import to wait for.
			.set({ scope, importState: scope === "live" ? "done" : "waiting" })
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
	)
	yield* writeActivity(db, migration, "agent", now, [{ tone: "info", text: `Moves ${SCOPE_WORDS[scope]}` }])
})

// Tools

/** Links are shown to people and to other agents, so what is no plain web address is left out. */
const linkFor = (value: string | null | undefined) => (value == null ? null : webAddressOf(value))

/** A tool a person left out stays out, unless the agent has gone on to read it. */
const nextToolState = (before: MigrationToolRow | undefined, reported: MigrationToolState) =>
	before?.state === "skipped" && (reported === "found" || reported === "needs_access")
		? "skipped"
		: reported

/** A later run of the adapter reports its steps again. What was read stays read, and the import with it. */
const isReadAgain = (before: MigrationToolState, reported: MigrationToolState) =>
	before === "read" && reported !== "read" && reported !== "skipped"

const TOOL_LINES = [
	["needs_access", "warn", "Needs access to"],
	["reading", "info", "Reading"],
	["read", "ok", "Read"],
	["skipped", "info", "Left out"],
] as const satisfies ReadonlyArray<readonly [MigrationToolState, MigrationActivityLine["tone"], string]>

export interface MigrationToolsReport {
	readonly tools: ReadonlyArray<MigrationToolReport>
	/** The agent has looked at every tool. */
	readonly finished: boolean
}

export const writeTools = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	report: MigrationToolsReport,
	now: number,
) {
	const stored = yield* db.run(
		PG.from(MigrationTools)
			.select()
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
	)
	const before = new Map(Arr.map(stored, (tool) => [tool.tool, tool]))
	const notReady = Arr.findFirst(
		report.tools,
		(tool) => tool.adapter === "ready" && Option.isNone(readyMigrationToolOf(tool.tool)),
	)
	if (Option.isSome(notReady)) {
		return yield* invalid(
			`Maple ships no adapter for ${notReady.value.tool}. Write one and report it with adapter "written".`,
		)
	}
	const reported = Arr.map(
		lastByKey(report.tools, (tool) => tool.tool),
		(tool): MigrationToolRow => {
			const known = before.get(tool.tool)
			if (known !== undefined && isReadAgain(known.state, tool.state)) return known
			const state = nextToolState(known, tool.state)
			// Reported again without them, a tool that still waits for access keeps what to do about it.
			const kept = known?.state === state ? known : undefined
			return {
				orgId: migration.orgId,
				migrationId: migration.id,
				tool: tool.tool,
				name: cleanLine(tool.name) ?? tool.tool,
				state,
				adapter:
					tool.adapter ??
					known?.adapter ??
					(Option.isSome(readyMigrationToolOf(tool.tool)) ? "ready" : "written"),
				signals: tool.signals
					? Arr.map(
							lastByKey(tool.signals, (signal) => signal.signal),
							(signal) => ({
								signal: signal.signal,
								days: signal.days ?? null,
								records: signal.records ?? null,
								bytes: signal.bytes ?? null,
								unavailable: cleanLine(signal.unavailable),
							}),
						)
					: (known?.signals ?? []),
				note:
					state === "skipped"
						? null
						: tool.note == null
							? (kept?.note ?? null)
							: cleanLine(tool.note),
				accessUrl:
					state === "skipped"
						? null
						: tool.access_url == null
							? (kept?.accessUrl ?? null)
							: linkFor(tool.access_url),
				createdAt: known?.createdAt ?? now,
				updatedAt: now,
			}
		},
	)
	const all = lastByKey([...stored, ...reported], (tool) => tool.tool)
	if (all.length > MIGRATION_TOOLS_MAX) {
		return yield* invalid(`A migration holds at most ${MIGRATION_TOOLS_MAX} tools.`)
	}
	const open = Arr.filter(all, (tool) => tool.state !== "read" && tool.state !== "skipped")
	const firstOpen = open[0]
	if (report.finished && firstOpen !== undefined) {
		return yield* invalid(
			`${firstOpen.name} is still "${firstOpen.state}". Report every tool as read or skipped before finished: true.`,
		)
	}
	if (Arr.isReadonlyArrayNonEmpty(reported)) {
		yield* db.run(
			PG.insertInto(MigrationTools)
				.values(reported)
				.onConflictDoUpdate({
					target: ["migrationId", "tool"],
					set: (_, excluded) => ({
						name: excluded.name,
						state: excluded.state,
						adapter: excluded.adapter,
						signals: excluded.signals,
						note: excluded.note,
						accessUrl: excluded.accessUrl,
						updatedAt: excluded.updatedAt,
					}),
				}),
		)
	}
	// A tool found later opens the search again.
	const readFinishedAt = report.finished
		? (migration.readFinishedAt ?? now)
		: open.length > 0
			? null
			: migration.readFinishedAt
	if (readFinishedAt !== migration.readFinishedAt) {
		yield* db.run(
			PG.update(Migrations)
				.set({ readFinishedAt })
				.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
		)
	}
	const added = Arr.filter(reported, (tool) => !before.has(tool.tool))
	const lines: ReadonlyArray<MigrationActivityLine> = [
		...(added.length > 0
			? [{ tone: "info" as const, text: `Found ${namesOf(Arr.map(added, (tool) => tool.name))}` }]
			: []),
		...Arr.flatMap(TOOL_LINES, ([state, tone, verb]) => {
			const moved = Arr.filter(
				reported,
				(tool) => tool.state === state && before.get(tool.tool)?.state !== state,
			)
			return moved.length === 0
				? []
				: [{ tone, text: `${verb} ${namesOf(Arr.map(moved, (tool) => tool.name))}` }]
		}),
		...(readFinishedAt !== null && migration.readFinishedAt === null
			? [
					Arr.some(all, (tool) => tool.state === "read")
						? { tone: "ok" as const, text: "Looked at every tool" }
						: { tone: "warn" as const, text: "Found no tool to move from" },
				]
			: []),
	]
	yield* writeActivity(db, migration, "agent", now, lines)
})

// Services

export const writeServices = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	services: ReadonlyArray<MigrationServiceReport>,
	now: number,
) {
	const stored = yield* db.run(
		PG.from(MigrationServices)
			.select("service")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
	)
	const known = new Set(Arr.map(stored, (row) => row.service))
	const reported = lastByKey(services, (service) => service.service)
	const added = Arr.filter(reported, (service) => !known.has(service.service))
	if (Num.sum(known.size, added.length) > MIGRATION_SERVICES_MAX) {
		return yield* invalid(`A migration holds at most ${MIGRATION_SERVICES_MAX} services.`)
	}
	if (!Arr.isReadonlyArrayNonEmpty(reported)) return
	yield* db.run(
		PG.insertInto(MigrationServices)
			.values(
				Arr.map(reported, (service) => ({
					orgId: migration.orgId,
					migrationId: migration.id,
					service: service.service,
					runtime: cleanLine(service.runtime),
					setupPath: cleanLine(service.setup_path),
					repository: cleanLine(service.repository),
					tools: Arr.dedupe(service.tools),
					liveSince: NOT_LIVE_YET,
					createdAt: now,
					updatedAt: now,
				})),
			)
			.onConflictDoUpdate({
				target: ["migrationId", "service"],
				set: (_, excluded) => ({
					runtime: excluded.runtime,
					setupPath: excluded.setupPath,
					repository: excluded.repository,
					tools: excluded.tools,
					updatedAt: excluded.updatedAt,
				}),
			}),
	)
	if (added.length === 0) return
	yield* writeActivity(db, migration, "agent", now, [
		{
			tone: "info",
			text: `Found ${counted(added.length, "service", "services")}: ${namesOf(Arr.map(added, ({ service }) => cleanLine(service) ?? "a service"))}`,
		},
	])
})

// Items

const KIND_WORDS = {
	dashboard: ["dashboard", "dashboards"],
	alert: ["alert", "alerts"],
	slo: ["SLO", "SLOs"],
	monitor: ["monitor", "monitors"],
	issue: ["issue", "issues"],
	other: ["other item", "other items"],
} as const satisfies { readonly [Kind in MigrationItemKind]: readonly [string, string] }

export const counted = (count: number, one: string, many: string): string =>
	`${count} ${count === 1 ? one : many}`

/** "12 dashboards and 1 alert" */
const countsByKind = (items: ReadonlyArray<{ readonly kind: MigrationItemKind }>): string =>
	namesOf(
		Arr.flatMap(Rec.toEntries(KIND_WORDS), ([kind, [one, many]]) => {
			const count = Arr.filter(items, (item) => item.kind === kind).length
			return count === 0 ? [] : [counted(count, one, many)]
		}),
	)

const itemKey = (item: { readonly tool: string; readonly kind: string; readonly sourceId: string }) =>
	`${item.tool}/${item.kind}/${item.sourceId}`

/** The Maple object behind a created item, or why the item can't be linked. */
const linkOf = (item: MigrationItemReport) => {
	if (item.state !== "created" || !isLinkedKind(item.kind)) return Effect.succeed(null)
	return item.maple_id
		? Effect.succeed({ kind: item.kind, id: internalIdOf(item.kind, item.maple_id) })
		: invalid(
				`"${item.name}" is created but has no maple_id. Send the id of the ${LINKED_KINDS[item.kind].noun} you created.`,
			)
}

const checkLinks = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	links: ReadonlyArray<{ readonly name: string; readonly kind: LinkedKind; readonly id: string }>,
) {
	yield* Effect.forEach(Rec.keys(LINKED_KINDS), (kind) =>
		Effect.gen(function* () {
			const ofKind = Arr.filter(links, (link) => link.kind === kind)
			const existing = yield* existingIds(
				db,
				migration.orgId,
				kind,
				Arr.dedupe(Arr.map(ofKind, (link) => link.id)),
			)
			const missing = Arr.findFirst(ofKind, (link) => !existing.has(link.id))
			if (Option.isSome(missing)) {
				return yield* invalid(
					`"${missing.value.name}" can't be linked: this organization has no ${LINKED_KINDS[kind].noun} ${missing.value.id}. Create it first and send the id you got. Nothing of this report was saved.`,
				)
			}
		}),
	)
})

/** An item reported as found again (the inventory ran twice) keeps what already became of it. */
const mergeItem = (
	before: MigrationItemRow | undefined,
	item: MigrationItemReport,
	mapleId: string | null,
) => {
	if (before === undefined) {
		return {
			state: item.state,
			reason: cleanLine(item.reason),
			mapleId,
			checkState: "unchecked",
			check: null,
			checkAfter: null,
		} as const
	}
	if (item.state === "found") {
		const { state, reason, checkState, check, checkAfter } = before
		return { state, reason, mapleId: before.mapleId, checkState, check, checkAfter }
	}
	const isSame = before.state === item.state && before.mapleId === mapleId
	return {
		state: item.state,
		reason: cleanLine(item.reason),
		mapleId,
		checkState: isSame ? before.checkState : "unchecked",
		check: isSame ? before.check : null,
		checkAfter: isSame ? before.checkAfter : null,
	} as const
}

const itemLine = (
	state: MigrationItemRow["state"],
	moved: ReadonlyArray<{ readonly kind: MigrationItemKind }>,
): MigrationActivityLine => {
	const what = countsByKind(moved)
	switch (state) {
		case "found":
			return { tone: "info", text: `Found ${what}` }
		case "created":
			return { tone: "ok", text: `Created ${what} in Maple` }
		case "cannot_move":
			return { tone: "warn", text: `Can't move ${what}` }
		case "stays":
			return { tone: "info", text: `Leaves ${what} in the old tool` }
		case "skipped":
			return { tone: "info", text: `Left out ${what}` }
	}
}

export const writeItems = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	reports: ReadonlyArray<MigrationItemReport>,
	now: number,
) {
	if (reports.length > MIGRATION_ITEMS_PER_REPORT) {
		return yield* invalid(`Send at most ${MIGRATION_ITEMS_PER_REPORT} items at once.`)
	}
	const items = lastByKey(reports, (item) => itemKey({ ...item, sourceId: item.source_id }))
	if (!Arr.isReadonlyArrayNonEmpty(items)) return
	const tools = yield* db.run(
		PG.from(MigrationTools)
			.select("tool")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
	)
	const known = new Set(Arr.map(tools, (row) => row.tool))
	const strange = Arr.findFirst(items, (item) => !known.has(item.tool))
	if (Option.isSome(strange)) {
		return yield* invalid(
			`"${strange.value.name}" belongs to ${strange.value.tool}, which is not in this migration. Report the tool with report_migration_tools first.`,
		)
	}
	const unexplained = Arr.findFirst(
		items,
		(item) => (item.state === "cannot_move" || item.state === "stays") && cleanLine(item.reason) === null,
	)
	if (Option.isSome(unexplained)) {
		return yield* invalid(
			`"${unexplained.value.name}" is ${unexplained.value.state} but has no reason. Say why in one line.`,
		)
	}
	const linked = yield* Effect.forEach(items, (item) =>
		Effect.map(linkOf(item), (link) => ({ item, link })),
	)
	yield* checkLinks(
		db,
		migration,
		Arr.flatMap(linked, ({ item, link }) => (link === null ? [] : [{ name: item.name, ...link }])),
	)
	const stored = yield* db.run(
		PG.from(MigrationItems)
			.select()
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.sourceId.in_(...Arr.map(items, (item) => item.source_id)),
			]),
	)
	const before = new Map(Arr.map(stored, (row) => [itemKey(row), row]))
	const rows = Arr.map(linked, ({ item, link }): MigrationItemRow => {
		const known = before.get(itemKey({ ...item, sourceId: item.source_id }))
		return {
			id: known?.id ?? randomUUID(),
			orgId: migration.orgId,
			migrationId: migration.id,
			tool: item.tool,
			kind: item.kind,
			sourceId: item.source_id,
			sourceUrl: linkFor(item.source_url) ?? known?.sourceUrl ?? null,
			kindName: item.kind === "other" ? (cleanLine(item.kind_name) ?? known?.kindName ?? null) : null,
			name: cleanLine(item.name) ?? cleanLine(item.source_id) ?? item.kind,
			detail: cleanLine(item.detail) ?? known?.detail ?? null,
			...mergeItem(known, item, link?.id ?? null),
			createdAt: known?.createdAt ?? now,
			// Not before its last comparison: without a check, the next one is named after this time.
			updatedAt: Num.max(now, Num.max(known?.updatedAt ?? 0, known?.check?.checkedAt ?? 0)),
		}
	})
	const added = Arr.filter(rows, (row) => !before.has(itemKey(row)))
	// Most issues come from files, so they have a limit of their own.
	const checkRoom = Effect.fnUntraced(function* (isIssue: boolean, most: number) {
		const more = Arr.filter(added, (row) => (row.kind === "issue") === isIssue).length
		if (more === 0) return
		const total = yield* db.run(
			PG.from(MigrationItems)
				.select(() => ({ count: PG.count() }))
				.where(($) => [
					$.orgId.eq(migration.orgId),
					$.migrationId.eq(migration.id),
					isIssue ? $.kind.eq("issue") : $.kind.neq("issue"),
				]),
		)
		if (Num.sum(total[0]?.count ?? 0, more) > most) {
			return yield* invalid(`A migration holds at most ${most} ${isIssue ? "issues" : "items"}.`)
		}
	})
	yield* checkRoom(true, MIGRATION_ISSUES_MAX)
	yield* checkRoom(false, MIGRATION_ITEMS_MAX)
	yield* db.run(
		PG.insertInto(MigrationItems)
			.values(rows)
			.onConflictDoUpdate({
				target: ["migrationId", "tool", "kind", "sourceId"],
				set: (_, excluded) => ({
					sourceUrl: excluded.sourceUrl,
					kindName: excluded.kindName,
					name: excluded.name,
					detail: excluded.detail,
					state: excluded.state,
					reason: excluded.reason,
					mapleId: excluded.mapleId,
					checkState: excluded.checkState,
					check: excluded.check,
					updatedAt: excluded.updatedAt,
				}),
			}),
	)
	// Something was made after the check: it is not over, and an alert among it is asked about.
	const isUnchecked = Arr.some(
		rows,
		(row) => row.state === "created" && row.checkState === "unchecked" && isLinkedKind(row.kind),
	)
	if (isUnchecked && migration.checkFinishedAt !== null) {
		yield* db.run(
			PG.update(Migrations)
				.set({ checkFinishedAt: null, alertsDecidedAt: null, reviewedAt: null })
				.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
		)
	}
	const moved = Arr.filter(rows, (row) => before.get(itemKey(row))?.state !== row.state)
	yield* writeActivity(
		db,
		migration,
		"agent",
		now,
		Arr.flatMap(["found", "created", "cannot_move", "stays", "skipped"] as const, (state) => {
			const inState = Arr.filter(moved, (row) => row.state === state)
			return inState.length === 0 ? [] : [itemLine(state, inState)]
		}),
	)
})

// Pull requests

/** `acme/shop#412` for GitHub and GitLab, else the address without its scheme. */
export const pullRequestLabel = (url: string): string => {
	const { host, pathname } = new URL(url)
	const [, repository, number] = /^\/(.+?)(?:\/-)?\/(?:pull|merge_requests)\/(\d+)/.exec(pathname) ?? []
	return repository === undefined || number === undefined ? `${host}${pathname}` : `${repository}#${number}`
}

const PULL_REQUEST_LINES = {
	open: { tone: "ok", text: "Opened a pull request" },
	merged: { tone: "ok", text: "The pull request is merged" },
	closed: { tone: "warn", text: "The pull request was closed" },
} as const

export const writePullRequest = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	report: MigrationPullRequestReport,
	actor: MigrationActor,
	now: number,
) {
	const url = pullRequestAddressOf(report.url)
	if (url === null) return yield* invalid("The address of the pull request can't be used.")
	const stored = yield* db.run(
		PG.from(MigrationPullRequests)
			.select()
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id), $.url.eq(url)]),
	)
	const known = stored[0]
	if (known?.purpose !== "send" && report.purpose === "send") {
		const services = yield* db.run(
			PG.from(MigrationServices)
				.select("service")
				.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)])
				.limit(1),
		)
		if (services.length === 0) {
			return yield* invalid(
				"Report the services that send to Maple with report_migration_services first, then this pull request. Maple looks for the live data of these services.",
			)
		}
	}
	// Merged stays merged: a person may have said so before the agent noticed.
	const state = known?.state === "merged" ? known.state : report.state
	const isNewState = known?.state !== state
	const next = {
		purpose: report.purpose,
		state,
		stateChangedAt: known === undefined || isNewState ? now : known.stateChangedAt,
		title: cleanLine(report.title) ?? known?.title ?? null,
		updatedAt: now,
	}
	yield* db.run(
		PG.insertInto(MigrationPullRequests)
			.values({
				orgId: migration.orgId,
				migrationId: migration.id,
				url,
				createdAt: now,
				...next,
			})
			.onConflictDoUpdate({ target: ["migrationId", "url"], set: next }),
	)
	if (isNewState) {
		const line = PULL_REQUEST_LINES[state]
		yield* writeActivity(db, migration, actor, now, [
			{ tone: line.tone, text: `${line.text}: ${pullRequestLabel(url)}`, detail: next.title },
		])
	}
	if (isNewState || known?.purpose !== report.purpose) yield* finishWhenDone(db, migration, actor, now)
})

/** A person says it: the agent may be gone by the time a pull request is merged. */
export const mergePullRequest = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	url: string,
	now: number,
) {
	const rows = yield* db.run(
		PG.from(MigrationPullRequests)
			.select("url", "purpose")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.url.eq(pullRequestAddressOf(url) ?? url),
			]),
	)
	const known = rows[0]
	if (known === undefined) return yield* invalid("This migration has no such pull request.")
	yield* writePullRequest(db, migration, { ...known, state: "merged" }, "person", now)
})

// Problems

/** More than a week: keeps a mistyped number inside its column. */
const MINUTES_MAX = 100_000

export const writeProblem = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	report: MigrationProblemReport,
	now: number,
) {
	const problem = cleanLine(report.problem)
	if (problem === null) return yield* invalid("The problem has no words. Say in one line what went wrong.")
	const known = yield* db.run(
		PG.from(MigrationProblems)
			.select("id", "tool", "helped", "minutes")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.step.eq(report.step),
				$.problem.eq(problem),
			])
			.limit(1),
	)
	const before = known[0]
	// Told again, often to add what helped: what is left out this time stays as it was.
	const outcome = {
		tool: report.tool ?? before?.tool ?? null,
		helped: cleanLine(report.helped) ?? before?.helped ?? null,
		minutes:
			report.minutes == null
				? (before?.minutes ?? null)
				: Num.round(Num.clamp(report.minutes, { minimum: 0, maximum: MINUTES_MAX }), 0),
	}
	const knownId = before?.id
	if (knownId === undefined) {
		yield* db.run(
			PG.insertInto(MigrationProblems).values({
				id: randomUUID(),
				orgId: migration.orgId,
				migrationId: migration.id,
				at: now,
				step: report.step,
				problem,
				...outcome,
			}),
		)
	} else {
		yield* db.run(
			PG.update(MigrationProblems)
				.set(outcome)
				.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(knownId)]),
		)
	}
	if (report.blocking !== true) {
		if (knownId === undefined) {
			yield* writeActivity(db, migration, "agent", now, [
				{ tone: "warn", text: "Ran into a problem", detail: problem },
			])
		}
		return
	}
	const title = cleanLine(report.title)
	const shown = title ?? problem
	const current = migration.blocker
	const isSame = current !== null && current.step === report.step && current.title === shown
	const blocker = {
		step: report.step,
		title: shown,
		detail: title === null ? null : problem,
		reportedAt: isSame ? current.reportedAt : now,
	}
	yield* db.run(
		PG.update(Migrations)
			.set({ blocker })
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
	)
	if (!isSame) {
		yield* writeActivity(db, migration, "agent", now, [
			{ tone: "problem", text: `Needs help: ${blocker.title}`, detail: blocker.detail },
		])
	}
})
