// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Domains tab's view: the domains table, its empty and failed states, and the dialogs. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { NoOrganization } from "../../../kit/AccountSkeleton"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { StatusBadge } from "../../../kit/StatusBadge"
import type { ClerkEnrollment, DomainRow } from "../../../queries/settings-domains"
import {
	type DomainsQueries,
	DomainsTabMessage as Msg,
	type DomainsTabModel,
	type DomainsTabProps,
	ENROLLMENTS,
} from "./model"
import { AddDialog, VerifyDialog } from "./view-dialogs"

type H = Html.H<Msg>
export type DomainsCtx = Readonly<{ model: DomainsTabModel; props: DomainsTabProps; queries: DomainsQueries }>

export const DOMAINS_DESCRIPTION =
	"Claim the email domains your team uses. Anyone who signs up with a verified domain can join without waiting for an invite."

const ENROLLMENT_LABELS = {
	automatic_invitation: "Invite automatically",
	automatic_suggestion: "Suggest joining",
	manual_invitation: "Invite only",
} as const satisfies Record<ClerkEnrollment, string>

const ENROLLMENT_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(ENROLLMENTS, (mode): SelectEntry => ({
	_tag: "Item",
	item: { value: mode, label: ENROLLMENT_LABELS[mode] },
}))

/** Below `sm` the Status column goes: the Verify button or the select already says it. */
const COLUMN = { status: "hidden w-28 sm:table-cell", enrollment: "w-40 sm:w-48", actions: "w-12" } as const

const EnrollmentCell = (h: H, model: DomainsTabModel, row: DomainRow) =>
	TableCell(h).children(
		!row.isVerified
			? Button(h, { variant: "outline", size: "sm" }, ["Verify"]).on(
					"click",
					Msg.ClickedVerify({ id: row.id }),
				)
			: Select(h, {
					key: `domain-enrollment-${row.id}`,
					props: {
						id: `domain-enrollment-${row.id}`,
						value: row.enrollment,
						entries: ENROLLMENT_ENTRIES,
					},
					onEmit: { ChangedValue: ({ value }) => Msg.PickedEnrollment({ id: row.id, value }) },
					view: (select) =>
						h.div.class("contents").children(
							SelectView(h, select, {
								entries: ENROLLMENT_ENTRIES,
								ariaLabel: `Who joins from ${row.name}`,
								size: "sm",
								isDisabled: model.savingEnrollment.includes(row.id),
								className: "w-full min-w-0",
								renderValue: () => [ENROLLMENT_LABELS[row.enrollment]],
							}),
						),
				}),
	)

const DomainTableRow = (h: H, model: DomainsTabModel, row: DomainRow) =>
	TableRow(h)
		.key(row.id)
		.children(
			TruncatedTableCell(h).children(
				HStack(h, { gap: "2" }).children(
					Icon(h, "GlobeIcon", { className: "size-3.5 shrink-0 text-muted-foreground" }),
					TruncatedText(h, {
						text: row.name,
						className: typographyClass({ size: "xs", weight: "medium" }),
					}),
				),
			),
			TableCell(h, COLUMN.status).children(StatusBadge(h, row.isVerified ? "verified" : "unverified")),
			EnrollmentCell(h, model, row),
			TableCell(h).children(
				RowActionsMenu(h, {
					key: `domain-actions-${row.id}`,
					id: `domain-actions-${row.id}`,
					label: `Actions for ${row.name}`,
					entries: [
						...(row.isVerified
							? []
							: [
									{
										_tag: "Item" as const,
										value: "verify",
										label: "Verify",
										icon: "CircleCheckIcon" as const,
									},
								]),
						{
							_tag: "Item",
							value: "remove",
							label: "Remove",
							icon: "TrashIcon",
							variant: "destructive",
						},
					],
					onEmit: (event) =>
						Msg.PickedRowAction({
							id: row.id,
							value: event._tag === "SelectedItem" ? event.value : "",
						}),
				}),
			),
		)

const SkeletonRow = (h: H, index: number) =>
	TableRow(h)
		.key(`skeleton-${index}`)
		.children(
			TableCell(h).children(Skeleton(h, { className: "h-3 w-40" })),
			TableCell(h, COLUMN.status).children(Skeleton(h, { className: "h-4 w-16" })),
			TableCell(h).children(Skeleton(h, { className: "h-7 w-full" })),
			TableCell(h),
		)

const DomainsTable = (h: H, rows: ReadonlyArray<ReturnType<typeof SkeletonRow>>) =>
	Table(h, { className: "table-fixed" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Domain"]),
				TableHead(h, ["Status"], COLUMN.status),
				TableHead(h, ["New people"], COLUMN.enrollment),
				TableHead(h, [], COLUMN.actions),
			),
		),
		TableBody(h).children(rows),
	)

const NoDomains = (h: H) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h).children(Icon(h, "GlobeIcon", { size: 20 })),
			EmptyTitle(h).children("No domains yet"),
			EmptyDescription(h).children(
				"Add a domain like acme.com and confirm it with a code sent to an address on it.",
			),
		),
		Button(h, { size: "sm" }, ["Add domain"]).on("click", Msg.ClickedAdd()),
	)

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.isFailure(result)
		? Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause))
		: null

const DomainsBody = (h: H, ctx: DomainsCtx) => {
	const result = ctx.queries.domains
	if (AsyncResult.isSuccess(result))
		return result.value.length === 0
			? NoDomains(h)
			: DomainsTable(
					h,
					Arr.map(result.value, (row) => DomainTableRow(h, ctx.model, row)),
				)
	const failure = failureOf(result)
	return failure !== null
		? ErrorState(h, {
				failure,
				title: "Couldn't load domains",
				variant: "row",
				onRetry: Msg.ClickedRetry(),
			})
		: DomainsTable(
				h,
				Arr.map([0, 1], (index) => SkeletonRow(h, index)),
			)
}

const Footnote = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
		"People invited automatically join with the organization's default role. Public email providers like gmail.com can't be added.",
	)

export const domainsTabView = (h: H, ctx: DomainsCtx) =>
	AsyncResult.isSuccess(ctx.queries.org) && ctx.queries.org.value === null
		? NoOrganization(h, "Select or create an organization to manage its domains.")
		: SettingsSections(h, [
				SettingsSection(
					h,
					{ id: "settings-domains", title: "Verified domains", isLead: true, padded: false },
					[DomainsBody(h, ctx)],
				),
				Footnote(h),
				AddDialog(h, ctx),
				VerifyDialog(h, ctx),
				ConfirmDialog(h, {
					id: "domain-remove",
					open: ctx.model.isRemoveOpen,
					onClose: Msg.ClosedRemove(),
					title: `Remove ${ctx.model.removing?.name ?? "domain"}?`,
					description:
						"People from this domain will need an invite to join. Members who already joined keep their access.",
					confirmLabel: "Remove domain",
					isPending: ctx.model.isRemoving,
					onConfirm: Msg.ClickedConfirmRemove(),
				}),
			])

/** The page header's Add domain, shown once the organization is known. */
export const AddDomainButton = <M>(h: Html.H<M>, onClick: M) =>
	Button(h, { size: "sm" }, [Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add domain"]).on(
		"click",
		onClick,
	)
