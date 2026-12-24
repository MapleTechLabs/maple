/** The Migrations tab: every move to Maple, open or over, with the way back into each. */
import { Html } from "effect/ui/html"
import type { V2MigrationSummary } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { UiSchema } from "effect/ui"
import { Array as Arr, Schema } from "effect"
import { ListMigrations, RefreshMigration } from "../../../queries/migration"
import { failureOf, latestValueOf } from "../../../queries/result"
import { AppRoute, hrefOf } from "../../../route"
import type { NavStatus } from "../../../root/shell/nav"
import { turnBadge } from "../../migration/derive"
import { listOf, usageLabel } from "../../migration/format"
import { ToolMark } from "../../migration/ToolMark"
import { FIRST_CELL, LAST_CELL, NameCell, WIDE_CELL } from "../../migration/name-cell"

export const MIGRATIONS_DESCRIPTION = "Move from any other tool, or look up what a past move did."

const MigrationsTabMessage = UiSchema.TaggedEnum({ ClickedRetry: {} })
type MigrationsTabMessage = typeof MigrationsTabMessage.Type
type H = Html.H<MigrationsTabMessage>

const MigrationsTabDef = Html.component({
	name: "MigrationsTab",
	props: Schema.Struct({ orgId: Schema.String, timeZone: Schema.String }),
	model: Schema.Struct({}),
	message: MigrationsTabMessage,
	queries: { migrations: { query: ListMigrations, args: ({ props }) => ({ orgId: props.orgId }) } },
})

/** The page header's way into another migration, or on with the open one. */
export const StartMigrationButton = <M>(h: Html.H<M>) =>
	LinkButton(h, { size: "sm", href: hrefOf(AppRoute.Migration({ search: { view: "start" } })) }, [
		"Start a migration",
	])

const isOver = (migration: V2MigrationSummary) =>
	migration.finished_at !== null || migration.stopped_at !== null

/** "Since Jan 2" while it is open, "Dec 23 to Dec 24" once it is over. */
const whenLabel = (migration: V2MigrationSummary, timeZone: string): string => {
	const day = (at: string) => formatDateInTimezone(at, { timeZone, withYear: false })
	const from = day(migration.created_at)
	const end = migration.finished_at ?? migration.stopped_at
	if (end === null) return `Since ${from}`
	return day(end) === from ? from : `${from} to ${day(end)}`
}

const statusOf = (migration: V2MigrationSummary): NavStatus =>
	migration.stopped_at === null ? turnBadge(migration.next_step, null) : { label: "Stopped", tone: "muted" }

const migrationRow = (h: H, migration: V2MigrationSummary, timeZone: string) => {
	const status = statusOf(migration)
	const when = whenLabel(migration, timeZone)
	const [tool] = migration.tools
	const names = listOf(Arr.map(migration.tools, ({ name }) => name))
	return TableRow(h)
		.key(migration.id)
		.children(
			NameCell(h, {
				mark:
					tool === undefined || migration.tools.length > 1
						? Icon(h, "LayersIcon", { size: 16, className: "shrink-0" })
						: ToolMark(h, tool.id),
				name: names === "" ? "No tool found yet" : names,
				detail:
					migration.items_created === 0
						? null
						: `${countLabel(migration.items_created, "item")} created in Maple`,
				phoneDetail: when,
			}),
			TableCell(h, WIDE_CELL).children(Typography(h, { size: "ui", tone: "muted" }).children(when)),
			NumericTableCell(h, WIDE_CELL).children(
				Typography(h, { size: "ui" }).children(usageLabel(migration.usage_usd)),
			),
			TableCell(h).children(Badge(h, { variant: status.tone }).children(status.label)),
			TableCell(h, `text-right ${LAST_CELL}`).children(
				LinkButton(
					h,
					{
						variant: "outline",
						size: "sm",
						href: hrefOf(AppRoute.Migration({ search: { id: migration.id } })),
					},
					[isOver(migration) ? "Open report" : "Continue"],
				),
			),
		)
}

const list = (h: H, migrations: ReadonlyArray<V2MigrationSummary>, timeZone: string) =>
	Panel(h).children(
		PanelHeader(h, { title: "All migrations" }),
		Table(h, { ariaLabel: "All migrations" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["From"], FIRST_CELL),
					TableHead(h, ["When"], WIDE_CELL),
					TableHead(h, ["Usage"], `text-right ${WIDE_CELL}`),
					TableHead(h, ["Status"]),
					TableHead(h, [], LAST_CELL),
				),
			),
			TableBody(h).children(Arr.map(migrations, (migration) => migrationRow(h, migration, timeZone))),
		),
	)

const nothingYet = (h: H) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "DownloadIcon", { size: 16 })),
			EmptyTitle(h).children("No migration yet"),
			EmptyDescription(h).children(
				"Your coding agent moves your services, history, dashboards and alerts over from the tools you use today.",
			),
		),
	)

export const MigrationsTab = MigrationsTabDef.make({
	init: () => ({}),
	update: { ClickedRetry: ($) => $.run(RefreshMigration.make({})) },
	view: (h) => {
		const read = h.queries.migrations
		const migrations = latestValueOf(read)
		const failure = failureOf(read)
		if (migrations !== null)
			return migrations.length === 0 ? nothingYet(h) : list(h, migrations, h.props.timeZone)
		return failure === null
			? SkeletonList(h, { rows: 3, label: "Loading migrations" })
			: ErrorState(h, {
					failure,
					title: "Couldn't load your migrations",
					onRetry: MigrationsTabMessage.ClickedRetry(),
				})
	},
})

export const migrationsTabLayers = [ListMigrations.layer, RefreshMigration.layer] as const
