/** The organization's migrations: the current one, the list, and one's items and days. */
import { MigrationId } from "@maple/primitives"
import {
	V2Migration,
	V2MigrationDay,
	V2MigrationItem,
	V2MigrationSummary,
	V2MigrationUpdateParams,
} from "@maple/domain/http/v2"
import { MigrationCheckState, MigrationItemKind, MigrationItemState } from "@maple/domain/migration/model"
import { openPendingClipboardWrite, writeClipboard } from "@maple/ui/lib/clipboard"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Command, Query } from "effect/ui"
import { Array as Arr, Effect, Option, Result, Schema } from "effect"
import type { ClipboardOutcome } from "../kit/agent-handoff"
import { withPeriods } from "../pages/migration/derive"
import {
	ChangeKind,
	CopySource,
	MigrationLookupId,
	MigrationMessage,
	PromptMessage,
} from "../pages/migration/messages"
import { migrationPrompt } from "../pages/migration/prompt"
import { MapleApiV2Client } from "../platform/api-clients"
import { apiPublicUrl } from "../platform/api-base-url"

/** Every read of a migration; Try again and each change invalidate it. */
export const MigrationTag = Query.Tag("migration")

/** The migration `id` names, or the current one: the open one, else the latest, else `null`. */
export class GetMigration extends Query.Service<GetMigration>()("maple/GetMigration", {
	args: { orgId: Schema.String, id: MigrationLookupId },
	success: Schema.NullOr(V2Migration),
	error: LoadFailure,
	staleTime: "5 seconds",
	tags: [MigrationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					(id === null
						? client.migrations.current().pipe(Effect.map(({ migration }) => migration))
						: client.migrations.retrieve({ params: { id } })
					).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** The last 100 migrations, newest first: an organization has a handful. */
export class ListMigrations extends Query.Service<ListMigrations>()("maple/ListMigrations", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2MigrationSummary),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MigrationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				client.migrations
					.list({ query: { limit: 100 } })
					.pipe(Effect.mapBoth({ onSuccess: ({ data }) => data, onFailure: toLoadFailure })),
		),
	)
}

export const MigrationItemPage = Schema.Struct({
	data: Schema.Array(V2MigrationItem),
	nextCursor: Schema.NullOr(Schema.String),
})
export type MigrationItemPage = typeof MigrationItemPage.Type

/** A page of a migration's items: the first without a cursor, each "Load more" by the cursor before it. */
export class ListMigrationItemsPage extends Query.Service<ListMigrationItemsPage>()(
	"maple/ListMigrationItemsPage",
	{
		args: {
			orgId: Schema.String,
			id: MigrationId,
			tool: Schema.NullOr(Schema.String),
			kind: Schema.NullOr(MigrationItemKind),
			/** The tool's own word for a kind Maple has none for. */
			kindName: Schema.NullOr(Schema.String),
			state: Schema.NullOr(MigrationItemState),
			checkState: Schema.NullOr(MigrationCheckState),
			cursor: Schema.NullOr(Schema.String),
		},
		success: MigrationItemPage,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [MigrationTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, tool, kind, kindName, state, checkState, cursor }) =>
					client.migrations
						.listItems({
							params: { id },
							query: {
								limit: 100,
								cursor: cursor ?? undefined,
								tool: tool ?? undefined,
								kind: kind ?? undefined,
								kind_name: kindName ?? undefined,
								state: state ?? undefined,
								check_state: checkState ?? undefined,
							},
						})
						.pipe(
							Effect.mapBoth({
								onSuccess: ({ data, next_cursor }) => ({ data, nextCursor: next_cursor }),
								onFailure: toLoadFailure,
							}),
						),
		),
	)
}

/** Every imported day with the old tool's count and Maple's. */
export class ListMigrationDays extends Query.Service<ListMigrationDays>()("maple/ListMigrationDays", {
	args: { orgId: Schema.String, id: MigrationId },
	success: Schema.Array(V2MigrationDay),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MigrationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.migrations
						.listDays({ params: { id }, query: {} })
						.pipe(Effect.mapBoth({ onSuccess: ({ data }) => data, onFailure: toLoadFailure })),
		),
	)
}

/** The poll: the migration, the items the page lists while that is a single read, and the days still being counted. */
export class PollMigration extends Command.Service<PollMigration>()("migration/Poll", {
	args: { readsItems: Schema.Boolean, readsDays: Schema.Boolean },
	invalidates: ({ readsItems, readsDays }) => [
		GetMigration,
		...(readsItems ? [ListMigrationItemsPage] : []),
		...(readsDays ? [ListMigrationDays] : []),
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads everything about migrations again (Try again). */
export class RefreshMigration extends Command.Service<RefreshMigration>()("migration/Refresh", {
	invalidates: () => [MigrationTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/**
 * Asks for a code and puts the prompt with it on the clipboard. The clipboard write opens first,
 * synchronously in the click's task: Safari refuses one that starts after the request.
 */
export class CopyMigrationPrompt extends Command.Service<CopyMigrationPrompt>()("migration/CopyPrompt", {
	args: { orgId: Schema.String, source: CopySource, sentence: Schema.String },
	success: PromptMessage,
	writes: (success, { orgId }) =>
		success._tag === "SettledPrompt" && success.started !== null
			? [GetMigration.set({ orgId, id: null }, success.started.migration)]
			: [],
	invalidates: () => [MigrationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ source, sentence }) =>
					Effect.gen(function* () {
						const pending = yield* Effect.sync(openPendingClipboardWrite)
						const answer = yield* client.migrations
							.start()
							.pipe(Effect.mapError(toLoadFailure), Effect.result)
						if (Result.isFailure(answer)) {
							yield* Effect.sync(pending.cancel)
							return PromptMessage.SettledPrompt({
								source,
								clipboard: "refused",
								started: null,
								failure: answer.failure,
							})
						}
						const { code, migration } = answer.success
						const prompt = migrationPrompt(sentence, { code, apiUrl: apiPublicUrl })
						yield* Effect.sync(() => pending.fill(prompt))
						const clipboard = yield* Option.match(pending.written, {
							onNone: () => Effect.succeed<ClipboardOutcome>("not_attempted"),
							onSome: (written) =>
								Effect.map(
									Effect.promise(() => written),
									(ok): ClipboardOutcome => (ok ? "written" : "refused"),
								),
						})
						return PromptMessage.SettledPrompt({
							source,
							clipboard,
							started: { prompt, migration },
							failure: null,
						})
					}),
		),
	)
}

/** Where the browser takes no pending write: the prompt once it exists. */
export class WriteMigrationPrompt extends Command.Service<WriteMigrationPrompt>()("migration/WritePrompt", {
	args: { source: CopySource, prompt: Schema.String },
	success: PromptMessage,
}) {
	static readonly layer = this.toLayer(({ source, prompt }) =>
		Effect.map(writeClipboard(prompt), (isWritten) => PromptMessage.WrotePrompt({ source, isWritten })),
	)
}

/** The answer to a change, or why it was refused. */
const settledChange = (kind: ChangeKind) =>
	Effect.match({
		onSuccess: (migration: V2Migration) =>
			MigrationMessage.SettledChange({ kind, migration, failure: null }),
		onFailure: (error: unknown) =>
			MigrationMessage.SettledChange({ kind, migration: null, failure: toLoadFailure(error) }),
	})

/** One change by the person; the migration the API answers becomes what the page shows. */
export class ChangeMigration extends Command.Service<ChangeMigration>()("migration/Change", {
	args: {
		orgId: Schema.String,
		id: MigrationId,
		/** The read the page shows, by id or the current one. */
		lookupId: MigrationLookupId,
		kind: ChangeKind,
		change: V2MigrationUpdateParams,
	},
	success: MigrationMessage,
	optimistic: ({ orgId, lookupId, change }) => [
		GetMigration.patch({ orgId, id: lookupId }, (migration) =>
			migration === null ? null : withPeriods(migration, change),
		),
	],
	writes: (success, { orgId, lookupId }) =>
		success._tag === "SettledChange" && success.migration !== null
			? [GetMigration.set({ orgId, id: lookupId }, success.migration)]
			: [],
	invalidates: () => [MigrationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, kind, change }) =>
					client.migrations.update({ params: { id }, payload: change }).pipe(settledChange(kind)),
		),
	)
}

/** Turns on these alerts and leaves the others off; the answer asks about none of them again. */
export class TurnOnMigrationAlerts extends Command.Service<TurnOnMigrationAlerts>()(
	"migration/TurnOnAlerts",
	{
		args: {
			orgId: Schema.String,
			id: MigrationId,
			lookupId: MigrationLookupId,
			itemIds: Schema.Array(Schema.String),
		},
		success: MigrationMessage,
		writes: (success, { orgId, lookupId }) =>
			success._tag === "SettledChange" && success.migration !== null
				? [GetMigration.set({ orgId, id: lookupId }, success.migration)]
				: [],
		invalidates: () => [MigrationTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, itemIds }) =>
					client.migrations
						.enableAlerts({ params: { id }, payload: { item_ids: itemIds } })
						.pipe(settledChange("enable_alerts")),
		),
	)
}

/** Says that these differences are fine and turns the alerts on that have them. */
export class TurnOnDifferingAlerts extends Command.Service<TurnOnDifferingAlerts>()(
	"migration/TurnOnDifferingAlerts",
	{
		args: {
			orgId: Schema.String,
			id: MigrationId,
			lookupId: MigrationLookupId,
			items: Schema.Array(Schema.Struct({ id: Schema.String, checked_at: Schema.String })),
		},
		success: MigrationMessage,
		writes: (success, { orgId, lookupId }) =>
			success._tag === "SettledChange" && success.migration !== null
				? [GetMigration.set({ orgId, id: lookupId }, success.migration)]
				: [],
		invalidates: () => [MigrationTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, items }) =>
					Effect.gen(function* () {
						const accepted = yield* client.migrations
							.update({
								params: { id },
								payload: { accept_items: items, turns_on_accepted: true },
							})
							.pipe(settledChange("accept"))
						if (accepted.failure !== null) return accepted
						// Accepted by now, so a failure here is about the alerts alone, and the page asks about them again.
						return yield* client.migrations
							.enableAlerts({
								params: { id },
								payload: { item_ids: Arr.map(items, (item) => item.id) },
							})
							.pipe(settledChange("enable_alerts"))
					}),
		),
	)
}
