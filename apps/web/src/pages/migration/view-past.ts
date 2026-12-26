/** A done step, opened again: what happened in it. */
import type { V2Migration, V2MigrationPullRequest, V2MigrationService } from "@maple/domain/http/v2"
import type { MigrationPullRequestState, MigrationScope } from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Array as Arr } from "effect"
import type { MigrationQueries, PageState } from "./def"
import { hasImport, stepPosition, usageOf } from "./derive"
import {
	activeToolNames,
	type Clock,
	openPullRequestLabel,
	pullRequestNumber,
	pullRequestRepository,
	totalUsageLabel,
} from "./format"
import { MigrationMessage, type TrailStep } from "./messages"
import { CheckResult } from "./view-check"
import { ImportedHistory } from "./view-history"
import { BoxHead } from "./view-now"
import { type H, LineRow, type Part, RowList } from "./view-parts"
import { ToolsPanel } from "./view-tools"
import { servicesLiveLabel } from "./words"

/** "Dec 23, 14:08". */
const timeLabel = (at: string, { timeZone }: Clock): string =>
	formatTimestampInTimezone(at, { timeZone, style: "range" })

const SCOPE_TEXT = {
	live: "You chose to move live data, without the history.",
	history: "You chose to move the history, without live data.",
	both: "You chose to move live data and the history.",
} as const satisfies { readonly [Scope in MigrationScope]: string }

const PULL_REQUEST_STATE = {
	open: { label: "Open", variant: "muted" },
	merged: { label: "Merged", variant: "ok" },
	closed: { label: "Closed", variant: "muted" },
} as const satisfies { readonly [State in MigrationPullRequestState]: { label: string; variant: string } }

const PullRequestRow = (h: H, { url, title, state }: V2MigrationPullRequest) => {
	const { label, variant } = PULL_REQUEST_STATE[state]
	return LineRow(h, {
		title: pullRequestRepository(url),
		detail: Arr.join([...Arr.fromNullishOr(pullRequestNumber(url)), ...Arr.fromNullishOr(title)], " "),
		trailing: HStack(h, { gap: "3" }).children(
			TextLink(h, { href: url, size: "xs", tone: "muted" })
				.attrs({ target: "_blank", rel: "noopener noreferrer" })
				.children(openPullRequestLabel(url), Icon(h, "ExternalLinkIcon", { size: 14 })),
			Badge(h, { variant }).children(label),
		),
	})
}

const ServiceRow = (h: H, clock: Clock, { name, skipped, live_since }: V2MigrationService) => {
	const isLive = live_since !== null
	return LineRow(h, {
		title: name,
		detail: isLive ? `First data ${timeLabel(live_since, clock)}` : "Nothing received",
		trailing: skipped
			? Badge(h, { variant: "muted" }).children("Left out")
			: Badge(h, { variant: isLive ? "ok" : "warn" }).children(isLive ? "Live" : "No data"),
	})
}

type Past = Readonly<{ title: string; detail: string | null; body: Part | null }>

const pastOf = (h: H, { clock }: PageState, migration: V2Migration, step: TrailStep): Past => {
	switch (step) {
		case "connect": {
			const times = [
				["Migration started", migration.created_at],
				["Agent connected", migration.connected_at],
				["Last heard from it", migration.agent_last_seen_at],
			] as const
			return {
				title: `${migration.agent_name ?? "Your agent"} connected`,
				detail: null,
				body: RowList(
					h,
					Arr.flatMap(times, ([title, at]) =>
						at === null ? [] : [LineRow(h, { title, detail: timeLabel(at, clock) })],
					),
				),
			}
		}
		case "find":
			return {
				title: `Your agent found ${countLabel(activeToolNames(migration).length, "tool")} to move`,
				detail: migration.scope === null ? null : SCOPE_TEXT[migration.scope],
				body: null,
			}
		case "live":
			return {
				title: servicesLiveLabel(migration),
				detail: null,
				body: RowList(h, [
					...Arr.map(
						Arr.filter(migration.pull_requests, ({ purpose }) => purpose === "send"),
						(pullRequest) => PullRequestRow(h, pullRequest),
					),
					...Arr.map(migration.services, (service) => ServiceRow(h, clock, service)),
				]),
			}
		case "history": {
			if (!hasImport(migration)) return { title: "No history was imported", detail: null, body: null }
			const { total, hasUnknown } = usageOf(migration)
			const finished = migration.import_finished_at
			const parts = [
				...(finished === null ? [] : [`Finished ${timeLabel(finished, clock)}.`]),
				...(hasUnknown ? [] : [`It adds ${totalUsageLabel(total)} of usage.`]),
			]
			return {
				title: "Your history is in Maple",
				detail: Arr.join(parts, " ") || null,
				body: ImportedHistory(h, migration),
			}
		}
		case "check": {
			const finished = migration.check_finished_at
			return {
				title: "Your agent compared Maple with your old tools",
				detail: finished === null ? null : `Finished ${timeLabel(finished, clock)}.`,
				body: CheckResult(h, migration),
			}
		}
	}
}

export const PastStep = (
	h: H,
	state: PageState,
	migration: V2Migration,
	step: TrailStep,
	queries: MigrationQueries,
) => {
	const { title, detail, body } = pastOf(h, state, migration, step)
	return VStack(h, { gap: "6", className: "min-w-0" }).children(
		Panel(h, { divided: true })
			.attr("aria-label", "What happened in this step")
			.children(
				BoxHead(h, {
					label: "Done",
					tone: "info",
					icon: "CircleCheckIcon",
					note: stepPosition(migration, step),
					title,
					detail,
					actions: [
						Button(h, { variant: "outline" }, ["Back to now"]).on(
							"click",
							MigrationMessage.PickedStep({ step: null }),
						),
					],
				}),
				body,
			),
		step === "find" && migration.tools.length > 0 && ToolsPanel(h, state, migration, queries.toolItems),
	)
}
