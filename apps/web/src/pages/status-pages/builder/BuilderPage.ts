/**
 * `/status-pages/new`: first the choice between a coding agent (over the MCP) and the builder. The
 * builder: a page's name, address, components and look on one screen, beside the page as
 * visitors will get it, and the publish bar under both.
 */
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { slugFromName } from "@maple/domain/status-page"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { failureMessage } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, Equal, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { denialReason } from "../../../kit/session-grants"
import { groupIndexOf, groupOrder, moved, movedGroup } from "../model/shared/component-order"
import { componentDrags } from "../model/shared/component-drag"
import type { ComponentForm } from "../model/shared/form"
import { SLUG_TAKEN } from "../model/shared/slug"
import { StatusPageSetupMethod } from "../../../route/search"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { ListMonitors, MonitorsTag } from "../../../queries/alerts-core"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { newStatusPageHref, statusPageHref, statusPagesHref } from "../api"
import { historyFrom } from "../preview-model"
import {
	draftComponents,
	hasRowIssues,
	monitorCreated,
	monitorFailed,
	monitorKey,
	seedPicker,
	updatePicker,
} from "../shared/picker"
import {
	BuilderMessage as Msg,
	ComputeBuilderOrgKey,
	CreateBuilderMonitor,
	CreateBuilderPage,
	FetchBuilderPreview,
	FocusBuilderField,
	ReadBuilderClock,
	SetBuilderCustomDomain,
	TrackBuilderMonitorCreated,
	TrackPageCreated,
	WaitBuilderPreview,
} from "./messages"
import { MethodChoice } from "./SetupChoice"
import {
	BUILDER_INITIAL,
	BuilderModel,
	canManage,
	canSubmit,
	createPayload,
	customDomainToSet,
	type DraftRow,
	formOfDraft,
	gripIdOf,
	groupGripIdOf,
	knownMonitors,
	placed,
	previewDraft,
	SLUG_ID,
	seedRows,
} from "./state"
import {
	AddSheet,
	ComponentsSection,
	DomainSection,
	type FormInputs,
	LookSection,
	PageSection,
} from "./view-form"
import { AgentSetup, FooterBar, PreviewPanel } from "./view-side"

export const BuilderProps = nativePageProps({ setup: Schema.NullOr(StatusPageSetupMethod) })
export type BuilderProps = typeof BuilderProps.Type

export const BUILDER_BREADCRUMBS = [
	{ label: "Status pages", href: statusPagesHref() },
	{ label: "New", isPageHeading: true },
]

/** Try again: the monitors are read again. */
export class RetryBuilderMonitors extends Command.Service<RetryBuilderMonitors>()(
	"statusPageBuilder/RetryMonitors",
	{ invalidates: () => [MonitorsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const BuilderDef = Html.component({
	name: "StatusPageBuilder",
	props: BuilderProps,
	model: BuilderModel,
	message: Msg,
	queries: {
		monitors: {
			query: ListMonitors,
			args: ({ props }: { readonly props: BuilderProps }) => ({ orgId: props.context.orgId }),
			onChange: () => Msg.ChangedMonitors(),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: { readonly props: BuilderProps }) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
	},
})

type Queries = Parameters<Parameters<typeof BuilderDef.view>[0]>[0]["queries"]

const grantsOf = (props: BuilderProps, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(grants)
			? (grants.value ?? [])
			: []

const isSessionLoaded = (props: BuilderProps, grants: Queries["grants"]) =>
	!props.context.requiresSession || AsyncResult.isSuccess(grants)

const monitorsOf = (model: BuilderModel, monitors: Queries["monitors"]): ReadonlyArray<V2UptimeMonitor> =>
	knownMonitors(AsyncResult.isSuccess(monitors) ? monitors.value : [], model)

const formInputs = (model: BuilderModel, props: BuilderProps, queries: Queries): FormInputs => ({
	monitors: monitorsOf(model, queries.monitors),
	monitorsFailure: AsyncResult.matchWithError(queries.monitors, {
		onInitial: () => null,
		onError: (failure) => failure,
		onDefect: (defect) => toLoadFailure(defect),
		onSuccess: () => null,
	}),
	grants: grantsOf(props, queries.grants),
})

/** Something edited that a new visit would have to do again. */
const isStarted = (model: BuilderModel): boolean =>
	Str.trim(model.name) !== "" ||
	model.customDomain !== "" ||
	model.isSlugEdited ||
	model.preset !== BUILDER_INITIAL.preset ||
	model.appearance !== BUILDER_INITIAL.appearance ||
	!Equal.equals(model.rows, model.seededRows)

/** An edit: the preview is asked for again once the edits pause. */
const bumped = (model: BuilderModel): BuilderModel => ({
	...model,
	previewGeneration: Num.increment(model.previewGeneration),
})
const waitFor = (model: BuilderModel) => WaitBuilderPreview.make({ generation: model.previewGeneration })

/** The open row's fields, changed by `change`. */
const withOpenForm = (model: BuilderModel, change: (form: ComponentForm) => ComponentForm): BuilderModel => ({
	...model,
	rows: Arr.map(model.rows, (row) =>
		row.key === model.openKey ? { ...row, form: change(row.form) } : row,
	),
})

const rowsOf = (items: ReadonlyArray<{ readonly row: DraftRow }>) => Arr.map(items, (item) => item.row)

/** The row at `index` among its group's rows; nothing when it is already there. */
const movedRow = (model: BuilderModel, key: string, index: number): BuilderModel | null => {
	const next = moved(placed(model.rows), key, index)
	return next === null ? null : { ...model, rows: rowsOf(next) }
}

/** The group's rows, together, at the `index`th place among the groups. */
const movedGroupTo = (model: BuilderModel, group: string | null, index: number): BuilderModel | null => {
	const next = movedGroup(placed(model.rows), group, index)
	return next === null ? null : { ...model, rows: rowsOf(next) }
}

/** Add components: the monitors not on the page yet, none picked; a URL or a component by hand join them. */
const openedAdd = (model: BuilderModel, monitors: ReadonlyArray<V2UptimeMonitor>): BuilderModel => {
	const used = new Set(
		Arr.flatMap(model.rows, (row) => (row.form.monitorId === "" ? [] : [row.form.monitorId])),
	)
	return {
		...model,
		isAddOpen: true,
		addSession: Num.increment(model.addSession),
		addPicker: seedPicker(
			Arr.filter(monitors, (monitor) => !used.has(monitor.id)),
			false,
		),
	}
}

/** What is ticked joins the page at the end, and the sheet closes; `null` when nothing can be added. */
const submittedAdd = (model: BuilderModel): BuilderModel | null => {
	const components = draftComponents(model.addPicker)
	if (components.length === 0 || hasRowIssues(model.addPicker) || model.addPicker.isCreatingMonitor)
		return null
	const added = Arr.map(components, (component, index): DraftRow => ({
		key:
			component.monitor_id === null || component.monitor_id === undefined
				? `c:${Num.sum(model.nextKey, index)}`
				: monitorKey(component.monitor_id),
		form: formOfDraft(component),
	}))
	return bumped({
		...model,
		rows: [...model.rows, ...added],
		nextKey: Num.sum(model.nextKey, added.length),
		isAddOpen: false,
	})
}

/** Whether the Add sheet open now is the one `session` started in. */
const isAddSession = (model: BuilderModel, session: number): boolean =>
	model.isAddOpen && model.addSession === session

const navigate = (url: string) => Navigate.make({ url, isReplace: true })

const builderImpl = {
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		ComputedOrgKey: ($, { orgKey }) => $.evolve({ orgKey: Option.some(orgKey) }),
		// The first monitors read fills the list; later reads (a retry, a create) leave the user's rows.
		ChangedMonitors: ($) => {
			if ($.model.isSeeded || !AsyncResult.isSuccess($.queries.monitors)) return $.model
			const rows = seedRows($.queries.monitors.value)
			const next = bumped({ ...$.model, isSeeded: true, rows, seededRows: rows })
			return $.set(next).run(waitFor(next))
		},
		ClickedRetry: ($) => $.run(RetryBuilderMonitors.make({})),
		ChangedName: ($, { value }) => {
			const next = bumped({
				...$.model,
				name: value,
				slug: $.model.isSlugEdited ? $.model.slug : slugFromName(value),
			})
			return $.set(next).run(waitFor(next))
		},
		BlurredName: ($) => $.evolve({ isNameTouched: true }),
		ChangedSlug: ($, { value }) => {
			const slug = Str.toLowerCase(Str.trim(value))
			// Clearing the address hands it back to the name.
			const next = bumped({
				...$.model,
				slug: slug === "" ? slugFromName($.model.name) : slug,
				isSlugEdited: slug !== "",
			})
			return $.set(next).run(waitFor(next))
		},
		ChangedCustomDomain: ($, { value }) => $.evolve({ customDomain: value }),
		ClickedRow: ($, { key }) =>
			$.evolve({ openKey: $.model.openKey === key ? null : key, groupQuery: "" }),
		ChangedRowField: ($, { field, value }) => {
			if ($.model.openKey === null) return $.model
			const next = bumped(withOpenForm($.model, (form) => ({ ...form, [field]: value })))
			return $.set(next).run(waitFor(next))
		},
		ToggledRowUptime: ($) => {
			if ($.model.openKey === null) return $.model
			const next = bumped(withOpenForm($.model, (form) => ({ ...form, showUptime: !form.showUptime })))
			return $.set(next).run(waitFor(next))
		},
		SearchedGroup: ($, { query }) => $.evolve({ groupQuery: query }),
		PickedGroup: ($, { group }) => {
			if ($.model.openKey === null) return $.evolve({ groupQuery: "" })
			const next = bumped({ ...withOpenForm($.model, (form) => ({ ...form, group })), groupQuery: "" })
			return $.set(next).run(waitFor(next))
		},
		ClickedRemoveRow: ($, { key }) => {
			const next = bumped({
				...$.model,
				rows: Arr.filter($.model.rows, (row) => row.key !== key),
				openKey: $.model.openKey === key ? null : $.model.openKey,
			})
			return $.set(next).run(waitFor(next))
		},
		DroppedRow: ($, { key, index }) => {
			const moved = movedRow($.model, key, index)
			if (moved === null) return $.model
			const next = bumped(moved)
			return $.set(next).run(waitFor(next))
		},
		// An arrow key on the grip: one slot up (-1) or down (1), focus kept on the moved row's grip.
		PressedMoveRow: ($, { key, offset }) => {
			const from = groupIndexOf(placed($.model.rows), key)
			const moved = from === null ? null : movedRow($.model, key, Num.sum(from, offset))
			if (moved === null) return $.model
			const next = bumped(moved)
			return $.set(next).run(waitFor(next), FocusBuilderField.make({ id: gripIdOf(key) }))
		},
		DroppedGroup: ($, { group, index }) => {
			const moved = movedGroupTo($.model, group, index)
			if (moved === null) return $.model
			const next = bumped(moved)
			return $.set(next).run(waitFor(next))
		},
		PressedMoveGroup: ($, { group, offset }) => {
			const from = groupOrder(placed($.model.rows)).indexOf(group)
			const moved = from === -1 ? null : movedGroupTo($.model, group, Num.sum(from, offset))
			if (moved === null) return $.model
			const next = bumped(moved)
			return $.set(next).run(waitFor(next), FocusBuilderField.make({ id: groupGripIdOf(group) }))
		},
		ClickedAddComponents: ($) =>
			$.model.isAddOpen ? $.model : $.set(openedAdd($.model, monitorsOf($.model, $.queries.monitors))),
		// Held open while a monitor is created, so a reopened sheet cannot start a second create.
		RequestedCloseAddSheet: ($) =>
			$.model.addPicker.isCreatingMonitor ? $.model : $.evolve({ isAddOpen: false }),
		GotAddPickerMessage: ($, { message }) => {
			const step = updatePicker($.model.addPicker, message)
			const next = $.evolve({ addPicker: step.picker })
			return Option.match(step.createMonitor, {
				onNone: () => next,
				onSome: (url) => next.run(CreateBuilderMonitor.make({ session: $.model.addSession, url })),
			})
		},
		ClickedSubmitAdd: ($) => {
			const next = submittedAdd($.model)
			return next === null ? $.model : $.set(next).run(waitFor(next))
		},
		// A monitored URL goes straight onto the page, with any rows already ticked beside it.
		SucceededCreateMonitor: ($, { session, monitor }) => {
			const withMonitor = { ...$.model, createdMonitors: [...$.model.createdMonitors, monitor] }
			const track = TrackBuilderMonitorCreated.make({ kind: monitor.kind })
			// Closed or reopened since: keep the monitor, touch nothing else.
			if (!isAddSession($.model, session)) return $.set(withMonitor).run(track)
			const picked = { ...withMonitor, addPicker: monitorCreated($.model.addPicker, monitor) }
			const next = submittedAdd(picked)
			return next === null ? $.set(picked).run(track) : $.set(next).run(waitFor(next), track)
		},
		FailedCreateMonitor: ($, { session, failure }) =>
			isAddSession($.model, session)
				? $.evolve({ addPicker: monitorFailed($.model.addPicker, failure.message) })
				: $.model,
		PickedPreset: ($, { preset }) => {
			const next = bumped({ ...$.model, preset })
			return $.set(next).run(waitFor(next))
		},
		PickedAppearance: ($, { appearance }) => {
			const next = bumped({ ...$.model, appearance })
			return $.set(next).run(waitFor(next))
		},
		PickedPreviewScheme: ($, { scheme }) => $.evolve({ previewScheme: scheme }),
		ElapsedPreviewDebounce: ($, { generation }) =>
			generation !== $.model.previewGeneration
				? $.model
				: $.evolve({ isPreviewLoading: true }).run(
						FetchBuilderPreview.make({ generation, draft: previewDraft($.model) }),
					),
		// An answer older than the one shown is dropped; the newest keeps loading until it lands.
		SucceededFetchPreview: ($, { generation, draft, snapshot }) =>
			generation < $.model.previewShown
				? $.model
				: $.evolve({
						previewShown: generation,
						previewHistory: historyFrom(draft, snapshot),
						isPreviewLoading: generation !== $.model.previewGeneration,
						previewFailure: null,
					}),
		FailedFetchPreview: ($, { generation, failure }) =>
			generation < $.model.previewShown
				? $.model
				: $.evolve({
						previewShown: generation,
						isPreviewLoading: generation !== $.model.previewGeneration,
						previewFailure: failure,
					}),
		ClickedSubmit: ($, { mode }) =>
			!canSubmit($.model, grantsOf($.props, $.queries.grants))
				? $.evolve({ isNameTouched: true })
				: $.evolve({ submitting: mode, createFailure: null }).run(
						CreateBuilderPage.make({ mode, payload: createPayload($.model, mode) }),
					),
		// With a custom domain the buttons keep spinning until it is set too.
		SucceededCreate: ($, { mode, page }) =>
			Option.match(customDomainToSet($.model), {
				onSome: (hostname) =>
					$.run(TrackPageCreated.make({}), SetBuilderCustomDomain.make({ page, hostname })),
				onNone: () =>
					$.evolve({ submitting: null }).run(
						TrackPageCreated.make({}),
						mode === "publish"
							? navigate(statusPageHref(page.id, "live"))
							: Navigate.make({
									url: statusPageHref(page.id),
									isReplace: true,
									toast: {
										type: "success",
										title: "Saved as a draft",
										description: page.name,
									},
								}),
					),
			}),
		FailedCreate: ($, { failure }) =>
			failure.code === SLUG_TAKEN
				? $.evolve({ submitting: null, takenSlug: $.model.slug }).run(
						FocusBuilderField.make({ id: SLUG_ID }),
					)
				: $.evolve({ submitting: null, createFailure: failure }),
		// Either way the page exists: it opens on its Custom domain, with the DNS records to add.
		CompletedSetCustomDomain: ($, { page, hostname, failure }) =>
			$.evolve({ submitting: null }).run(
				Navigate.make({
					url: statusPageHref(page.id, "settings", "basic"),
					isReplace: true,
					toast:
						failure === null
							? {
									type: "success",
									title: `${page.name} created`,
									description: `Add the DNS records shown for ${hostname ?? "your domain"} to finish.`,
								}
							: {
									type: "error",
									title: `${page.name} created, but its custom domain wasn't set`,
									description: failure.message,
								},
				}),
			),
	},
	// A row's grip drags it within its group, while the list is shown and nothing is being created.
	subscriptions: ($) => {
		const canDrag =
			$.model.isSeeded && canManage(grantsOf($.props, $.queries.grants)) && $.model.submitting === null
		return [
			reportBreadcrumbs(BUILDER_BREADCRUMBS),
			confirmUnsavedEdits(
				$.model.submitting === null && isStarted($.model),
				"This status page has not been created yet. Leave without creating it?",
			),
			Subscription.make("component-drag", canDrag, (active) =>
				active
					? componentDrags.pipe(
							Stream.map(({ kind, key, index }) =>
								kind === "group"
									? Msg.DroppedGroup({ group: key === "" ? null : key, index })
									: Msg.DroppedRow({ key, index }),
							),
						)
					: Stream.empty,
			),
		]
	},
	view: (h, model) => {
		const inputs = formInputs(model, h.props, h.queries)
		const setup = h.props.setup
		const mayManage = canManage(inputs.grants)
		return DashboardPage(
			h,
			{
				title: setup === "agent" ? "Set up a status page with your agent" : "New status page",
				actions:
					setup === null || !mayManage
						? undefined
						: LinkButton(h, { size: "sm", variant: "ghost", href: newStatusPageHref() }, [
								Icon(h, "ArrowLeftIcon"),
								"Change method",
							]),
			},
			[
				!isSessionLoaded(h.props, h.queries.grants)
					? VStack(h, { gap: "4" })
							.attr("aria-busy", "true")
							.children(
								Skeleton(h, { className: "h-9 w-1/3" }),
								Skeleton(h, { className: "h-64 w-full" }),
							)
					: !mayManage
						? ResourceNotFound(h, {
								title: "Your role can't create status pages",
								description: `${denialReason("status_pages:edit")} You can read the existing pages.`,
								back: { href: statusPagesHref(), label: "Back to status pages" },
							})
						: setup === null
							? MethodChoice(h)
							: setup === "agent"
								? AgentSetup(h)
								: VStack(h, { gap: "6" }).children(
										h.div
											.class(
												"grid items-start gap-8 min-[1000px]:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]",
											)
											.children(
												VStack(h, {
													gap: "8",
													shrink: true,
													className: "pb-16",
												}).children(
													PageSection(h, model),
													DomainSection(h, model),
													ComponentsSection(h, model, inputs),
													LookSection(h, model),
													model.createFailure !== null &&
														Alert(h, { variant: "crit", size: "sm" }).children(
															Icon(h, "CircleXmarkIcon"),
															AlertTitle(h).children(
																"Couldn't create the page",
															),
															AlertDescription(h).children(
																failureMessage(model.createFailure),
															),
														),
												),
												PreviewPanel(h, model, inputs.monitors),
											),
										FooterBar(h, model, canSubmit(model, inputs.grants)),
										AddSheet(h, model, inputs),
									),
			],
		)
	},
} satisfies Omit<Parameters<typeof BuilderDef.make>[0], "init">

/** On entry: the clock and the org's address key; the monitors and grants are queries. */
const entryCommands = (props: BuilderProps) => [
	ReadBuilderClock.make({}),
	ComputeBuilderOrgKey.make({ orgId: props.context.orgId }),
]

export const BuilderPageNoDeps = BuilderDef.make({
	...builderImpl,
	init: ($) => $.set(BUILDER_INITIAL).run(...entryCommands($.props)),
})

/** The page entered with its Model already moved (seeded rows, a row open), for parity tests and the lab. */
export const seededBuilderPage = (seed: Partial<BuilderModel>) =>
	BuilderDef.make({ ...builderImpl, init: ($) => $.set({ ...BUILDER_INITIAL, ...seed }) })

export const builderLayers = [
	ListMonitors.layer,
	ReadSessionGrants.layer,
	RetryBuilderMonitors.layer,
	FetchBuilderPreview.layer,
	CreateBuilderMonitor.layer,
	CreateBuilderPage.layer,
	SetBuilderCustomDomain.layer,
	TrackPageCreated.layer,
	TrackBuilderMonitorCreated.layer,
	FocusBuilderField.layer,
	...appRequestsLayer,
] as const

export const BuilderPage = BuilderPageNoDeps.pipe(Component.provide([...builderLayers]))
