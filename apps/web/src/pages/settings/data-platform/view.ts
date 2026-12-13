// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type {
	ClickHouseTableDiffEntry,
	OrgClickHouseApplySchemaStatus,
	OrgClickHouseCollectorConfigResponse,
	OrgClickHouseSchemaDiffResponse,
	OrgClickHouseSettingsResponse,
} from "@maple/domain/http"
import { EMPTY_VALUE, formatNumber, formatStorageBytes } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import {
	Field,
	FieldDescription,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { Grid } from "@maple/views/kit/Grid"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	columnDriftResolvedByApply,
	schemaApplyPlan,
	type SchemaDiffStatus,
	schemaDiffCounts,
} from "./schema-apply-plan"
import type { WarehouseTotals } from "../../../queries/settings-data-platform"
import { CodeBlock } from "../../../kit/CodeBlock"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import {
	type ConnectionField,
	type DataPlatformTabMessage as Msg,
	DataPlatformTabMessage,
	type DataPlatformTabModel,
	type DataPlatformTabProps,
	draftOf,
	isRunActive,
	statusOf,
} from "./model"

type H = Html.H<Msg>
const M = DataPlatformTabMessage

export type DataPlatformCtx = Readonly<{
	model: DataPlatformTabModel
	props: DataPlatformTabProps
	queries: Readonly<{
		settings: AsyncResult.AsyncResult<OrgClickHouseSettingsResponse, LoadFailure>
		diff: AsyncResult.AsyncResult<OrgClickHouseSchemaDiffResponse, LoadFailure>
		applyStatus: AsyncResult.AsyncResult<OrgClickHouseApplySchemaStatus, LoadFailure>
		collectorConfig: AsyncResult.AsyncResult<OrgClickHouseCollectorConfigResponse, LoadFailure>
		usage: AsyncResult.AsyncResult<WarehouseTotals, LoadFailure>
	}>
}>

const failureOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): E | null =>
	AsyncResult.isFailure(result) ? Option.getOrNull(AsyncResult.error(result)) : null

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}
const ids = (name: string, hasDescription = false): FieldIds => {
	const base = { control: `ch-${name}`, label: `ch-${name}-label`, error: `ch-${name}-error` }
	return hasDescription ? { ...base, description: `ch-${name}-description` } : base
}

const isHttpUrl = (value: string): boolean =>
	URL.canParse(Str.trim(value)) && /^https?:/i.test(Str.trim(value))

const connectionStatus = (h: H, settings: OrgClickHouseSettingsResponse, props: DataPlatformTabProps) => {
	if (!settings.configured)
		return HStack(h, { gap: "2", align: "center", className: "border-b px-4 py-3 text-xs" }).children(
			StatusDot(h, { tone: "neutral" }),
			h.span.children("Not connected"),
			Typography(h, { tone: "muted" }).children("· Queries use Maple's warehouse"),
		)
	const isFailing = settings.syncStatus === "error"
	return VStack(h, { gap: "1", className: "border-b px-4 py-3 text-xs" }).children(
		HStack(h, { gap: "2" }).children(
			StatusDot(h, { tone: isFailing ? "crit" : "ok" }),
			h.span.children(isFailing ? "Connection error" : "Connected"),
			settings.lastSyncAt !== null &&
				Typography(h, { tone: "muted" }).children(
					"· last checked ",
					RelativeTime(h, {
						value: settings.lastSyncAt,
						nowMs: props.nowMs,
						timeZone: props.timeZone,
					}),
				),
		),
		isFailing &&
			settings.lastSyncError !== null &&
			h.p.class(cn("break-words pl-3.5", TONE_TEXT.crit)).children(settings.lastSyncError),
	)
}

type TextFieldOptions = Readonly<{
	name: string
	label: string
	value: string
	placeholder?: string
	type?: string
	isDisabled: boolean
	description?: string
	onInput: (value: string) => Msg
}>

const TextField = (h: H, options: TextFieldOptions) => {
	const state: FieldState = { ...IDLE, isFilled: options.value !== "" }
	const fieldIds = ids(options.name, options.description !== undefined)
	return Field(h, { state }).children(
		FieldLabel(h, { ids: fieldIds, state }).children(options.label),
		FieldInput(h, { ids: fieldIds, state })
			.attrs({ type: options.type, placeholder: options.placeholder })
			.value(options.value)
			.disabled(options.isDisabled)
			.on("input", ({ value }) => options.onInput(value)),
		options.description !== undefined &&
			FieldDescription(h, { ids: fieldIds, state }).children(options.description),
	)
}

const connectionPanel = (h: H, ctx: DataPlatformCtx, settings: OrgClickHouseSettingsResponse) => {
	const { model } = ctx
	const draft = draftOf(model, ctx.queries)
	const isBusy = model.isSaving || model.isDisconnecting
	const isValid = isHttpUrl(draft.url) && Str.trim(draft.user) !== "" && Str.trim(draft.database) !== ""
	const onField = (field: ConnectionField) => (value: string) => M.ChangedConnection({ field, value })
	const save = Button(h, { size: "sm", isLoading: model.isSaving, isDisabled: isBusy || !isValid }, [
		"Save and test",
	])
	const disconnect = Button(h, { variant: "outline", size: "sm", isDisabled: isBusy }, ["Disconnect"])
	return Panel(h, { className: "overflow-hidden" }).children(
		connectionStatus(h, settings, ctx.props),
		VStack(h, { gap: "4", className: "p-4" }).children(
			TextField(h, {
				name: "url",
				label: "ClickHouse URL",
				placeholder: "https://your-clickhouse.example.com:8123",
				value: draft.url,
				isDisabled: isBusy,
				description: "HTTP interface URL (port 8123 by default).",
				onInput: onField("url"),
			}),
			Grid(h, { sm: 2, gap: "3" }).children(
				TextField(h, {
					name: "user",
					label: "User",
					value: draft.user,
					isDisabled: isBusy,
					onInput: onField("user"),
				}),
				TextField(h, {
					name: "database",
					label: "Database",
					value: draft.database,
					isDisabled: isBusy,
					onInput: onField("database"),
				}),
			),
			TextField(h, {
				name: "password",
				label: "Password",
				type: "password",
				placeholder: settings.configured ? "Leave blank to keep the current password" : "Optional",
				value: model.password,
				isDisabled: isBusy,
				onInput: (value) => M.ChangedPassword({ value }),
			}),
			VStack(h, { gap: "3", className: "border-t pt-4" }).children(
				VStack(h, { gap: "0.5" }).children(
					Typography(h, { size: "xs", weight: "medium" }).children("Cloudflare Access (optional)"),
					Typography(h, { size: "xs", tone: "muted" }).children(
						"Authenticate private ClickHouse endpoints behind Cloudflare Tunnel and Access over HTTPS.",
					),
				),
				Grid(h, { sm: 2, gap: "3" }).children(
					TextField(h, {
						name: "access-client-id",
						label: "Access client ID",
						placeholder: "Optional",
						value: draft.accessClientId,
						isDisabled: isBusy,
						onInput: onField("accessClientId"),
					}),
					TextField(h, {
						name: "access-client-secret",
						label: "Access client secret",
						type: "password",
						placeholder: settings.hasAccessClientSecret
							? "Leave blank to keep the current secret"
							: "Optional",
						value: model.accessClientSecret,
						isDisabled: isBusy,
						onInput: (value) => M.ChangedAccessClientSecret({ value }),
					}),
				),
			),
		),
		HStack(h, {
			align: "center",
			justify: "between",
			wrap: true,
			className: "bg-surface-sunken gap-x-4 gap-y-2 border-t px-4 py-3",
		}).children(
			settings.configured
				? isBusy
					? disconnect
					: disconnect.on("click", M.ClickedDisconnect())
				: h.span,
			HStack(h, { gap: "3" }).children(
				Typography(h, { size: "xs", tone: "muted" }).children("Saving runs a test query first."),
				isBusy || !isValid ? save : save.on("click", M.ClickedSave()),
			),
		),
		ConfirmDialog(h, {
			id: "data-platform-disconnect",
			open: model.isDisconnectOpen,
			onClose: M.ClosedDisconnect(),
			title: "Disconnect your ClickHouse?",
			description:
				"This organization goes back to Maple's managed warehouse. Tables on your cluster are not touched: disconnecting only removes Maple's pointer to it.",
			confirmLabel: "Disconnect",
			onConfirm: M.ClickedConfirmDisconnect(),
			isPending: model.isDisconnecting,
		}),
	)
}

const STATUS_COUNTS: ReadonlyArray<{ status: SchemaDiffStatus; label: string; tone: string }> = [
	{ status: "up_to_date", label: "Up to date", tone: "text-foreground" },
	{ status: "missing", label: "Missing", tone: TONE_TEXT.crit },
	{ status: "drifted", label: "Drifted", tone: TONE_TEXT.warn },
	{ status: "wrong_kind", label: "Wrong kind", tone: TONE_TEXT.warn },
]
const DRIFT_LABEL = {
	missing: "Missing column",
	extra: "Extra column",
	type_mismatch: "Type mismatch",
} as const
const kindLabel = (kind: ClickHouseTableDiffEntry["kind"]) =>
	kind === "materialized_view" ? "view" : "table"

const entrySummary = (entry: ClickHouseTableDiffEntry): { text: string; tone: string } => {
	switch (entry.status) {
		case "missing":
			return { text: "Missing, created on apply", tone: TONE_TEXT.crit }
		case "wrong_kind":
			return { text: `Exists as a ${kindLabel(entry.actualKind)}, fix manually`, tone: TONE_TEXT.warn }
		case "drifted":
			return {
				text: `Drifted, ${entry.columnDrifts.length} ${entry.columnDrifts.length === 1 ? "column" : "columns"}`,
				tone: TONE_TEXT.warn,
			}
		case "up_to_date":
			return { text: "Up to date", tone: "text-muted-foreground" }
	}
}

/** A fold toggle's chevron, turned while open. */
const chevron = (h: H, isOpen: boolean) =>
	Icon(h, "ChevronRightIcon", {
		size: 14,
		className: cn(
			typographyClass({ tone: "muted", className: "shrink-0 transition-transform" }),
			isOpen && "rotate-90",
		),
	})

const diffRow = (h: H, model: DataPlatformTabModel, entry: ClickHouseTableDiffEntry) => {
	const summary = entrySummary(entry)
	const head = [
		Icon(h, entry.status === "missing" ? "CircleXmarkIcon" : "CircleWarningIcon", {
			size: 14,
			className: cn("shrink-0", summary.tone),
		}),
		Typography(h, { mono: true, truncate: true }).children(entry.name),
		Typography(h, { tone: "muted" }).children(kindLabel(entry.kind)),
		h.span.class(cn("ml-auto shrink-0", summary.tone)).children(summary.text),
	]
	if (entry.status !== "drifted")
		return HStack(h, { gap: "2", align: "center", className: "border-b py-2 pr-3 pl-8.5 text-xs" })
			.key(entry.name)
			.children(head)
	const isExpanded = !model.collapsedDrift.includes(entry.name)
	return h.div
		.key(entry.name)
		.class("border-b")
		.children(
			Pressable(h, {
				className:
					"hover:bg-surface-sunken active:bg-surface-sunken flex w-full items-center gap-2 px-3 py-2 text-left text-xs",
			})
				.attr("aria-expanded", isExpanded ? "true" : "false")
				.on("click", M.ToggledDrift({ name: entry.name }))
				.children(chevron(h, isExpanded), head),
			isExpanded &&
				DividedList(h, { as: "ul", className: "bg-background mx-3 mb-3 overflow-hidden" }).children(
					Arr.map(entry.columnDrifts, (drift) => {
						const isResolved = columnDriftResolvedByApply(entry.kind, drift)
						return HStack(h, {
							align: "center",
							wrap: true,
							as: "li",
							className: "gap-x-3 gap-y-1 px-3 py-2 text-xs",
						})
							.key(`${drift.kind}:${drift.column}`)
							.children(
								h.span
									.class("text-muted-foreground w-28 shrink-0")
									.children(DRIFT_LABEL[drift.kind]),
								Typography(h, { mono: true, className: "min-w-0 break-all" }).children(
									drift.kind === "missing"
										? `${drift.column} ${drift.expectedType}`
										: drift.kind === "extra"
											? `${drift.column} ${drift.actualType}`
											: `${drift.column} ${drift.actualType} vs ${drift.expectedType}`,
								),
								h.span
									.class(
										cn(
											"ml-auto shrink-0",
											isResolved ? "text-muted-foreground" : TONE_TEXT.warn,
										),
									)
									.children(isResolved ? "Added on apply" : "Fix manually"),
							)
					}),
				),
		)
}

const schemaDiffView = (h: H, model: DataPlatformTabModel, diff: OrgClickHouseSchemaDiffResponse) => {
	const counts = schemaDiffCounts(diff.entries)
	const needsWork = Arr.filter(diff.entries, (entry) => entry.status !== "up_to_date")
	const upToDate = Arr.filter(diff.entries, (entry) => entry.status === "up_to_date")
	return [
		h.dl.class("grid grid-cols-2 border-b sm:grid-cols-4").children(
			Arr.map(STATUS_COUNTS, ({ status, label, tone }, index) =>
				h.div
					.key(status)
					.class(
						cn(
							"flex flex-col gap-1 px-4 py-3",
							index > 0 && "sm:border-l",
							Num.remainder(index, 2) === 1 && "border-l",
						),
					)
					.children(
						h.dt
							.class(typographyClass({ size: "2xs", tone: "muted", weight: "medium" }))
							.children(label),
						h.dd
							.class(
								cn(
									"font-mono text-xl font-semibold",
									counts[status] === 0 ? "text-muted-foreground" : tone,
								),
							)
							.children(String(counts[status])),
					),
			),
		),
		...(needsWork.length === 0 && diff.entries.length > 0
			? [
					h.p
						.class("text-muted-foreground border-b px-4 py-3 text-xs")
						.children("Every table and view matches what Maple expects."),
				]
			: []),
		...Arr.map(needsWork, (entry) => diffRow(h, model, entry)),
		...(upToDate.length === 0
			? []
			: [
					Pressable(h, {
						className:
							"hover:bg-surface-sunken active:bg-surface-sunken flex w-full items-center gap-2 border-b px-3 py-2 text-left text-xs",
					})
						.attr("aria-expanded", model.showUpToDate ? "true" : "false")
						.on("click", M.ToggledUpToDate())
						.children(
							chevron(h, model.showUpToDate),
							Icon(h, "CircleCheckIcon", {
								size: 14,
								className: cn("shrink-0", TONE_TEXT.info),
							}),
							Typography(h, { tone: "muted" }).children(
								model.showUpToDate ? "Hide" : "Show",
								" up-to-date tables and views (",
								String(upToDate.length),
								")",
							),
						),
					...(model.showUpToDate
						? [
								DividedList(h, { as: "ul", bordered: false, className: "border-b" }).children(
									Arr.map(upToDate, (entry) =>
										HStack(h, {
											gap: "2",
											align: "center",
											as: "li",
											className: "py-1.5 pr-3 pl-11 text-xs",
										})
											.key(entry.name)
											.children(
												Typography(h, { mono: true }).children(entry.name),
												Typography(h, { tone: "muted" }).children(
													kindLabel(entry.kind),
												),
											),
									),
								),
							]
						: []),
				]),
	]
}

const applyRunStatus = (h: H, status: OrgClickHouseApplySchemaStatus | null) => {
	if (status === null) return []
	const isRunning = status.status === "queued" || status.status === "running"
	const steps =
		status.stepsTotal !== null && status.stepsDone !== null
			? ` (${status.stepsDone}/${status.stepsTotal})`
			: ""
	const parts = [
		isRunning &&
			h.p
				.class("text-muted-foreground border-b px-4 py-3 text-xs")
				.children(
					status.phase ?? "Applying schema",
					steps,
					status.currentMigration !== null ? ` · migration ${status.currentMigration}` : "",
					". Runs in the background, safe to leave this page.",
				),
		status.status === "failed" &&
			status.errorMessage !== null &&
			h.p
				.class(cn("border-b px-4 py-3 text-xs break-words", TONE_TEXT.crit))
				.children("Last apply failed: ", status.errorMessage),
		!isRunning &&
			status.skipped.length > 0 &&
			VStack(h, { gap: "1.5", className: "border-b px-4 py-3 text-xs" }).children(
				h.p
					.class(TONE_TEXT.warn)
					.children(
						"The last apply skipped",
						" ",
						status.skipped.length === 1 ? "one step" : `${status.skipped.length} steps`,
						". Apply again once the cause is fixed.",
					),
				VStack(h, { gap: "1", as: "ul" }).children(
					Arr.map(status.skipped, (item) =>
						h.li
							.key(item.id)
							.class("text-muted-foreground")
							.children(
								Typography(h, { tone: "foreground", mono: true }).children(item.id),
								": ",
								item.reason,
							),
					),
				),
			),
	]
	return Arr.filter(parts, (part) => part !== false)
}

const planList = (h: H, plan: ReturnType<typeof schemaApplyPlan>) => {
	const groups = Arr.filter(
		[
			{ label: "Create", items: plan.create },
			{
				label: "Add columns",
				items: Arr.map(plan.addColumns, (table) => `${table.name}: ${Arr.join(table.columns, ", ")}`),
			},
			{
				label: "Not resolved by apply (fix manually)",
				items: Arr.map(plan.unresolved, (entry) => `${entry.name}: ${entry.reason}`),
			},
		],
		(group) => group.items.length > 0,
	)
	if (groups.length === 0)
		return Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"No tables or columns to add; only pending migrations run.",
		)
	return h.div.class("max-h-56 space-y-3 overflow-y-auto text-xs").children(
		Arr.map(groups, (group) =>
			h.div
				.key(group.label)
				.class("space-y-1")
				.children(
					Typography(h, { tone: "muted", as: "p" }).children(
						group.label,
						" (",
						String(group.items.length),
						")",
					),
					h.ul
						.class("space-y-0.5 font-mono")
						.children(
							Arr.map(group.items, (item) => h.li.key(item).class("break-all").children(item)),
						),
				),
		),
	)
}

const schemaSection = (h: H, ctx: DataPlatformCtx, settings: OrgClickHouseSettingsResponse) => {
	const { model, props } = ctx
	const diff = Option.getOrNull(AsyncResult.value(ctx.queries.diff))
	const status = statusOf(ctx.queries)
	const isApplying = model.isStarting || isRunActive(ctx.queries)
	const plan = diff === null ? null : schemaApplyPlan(diff.entries)
	const isBehind = diff !== null && diff.appliedSchemaVersion !== diff.expectedSchemaVersion
	const hasWork = plan !== null && (plan.create.length > 0 || plan.addColumns.length > 0 || isBehind)
	const diffFailure = failureOf(ctx.queries.diff)
	const apply = Button(h, { size: "sm", isLoading: isApplying, isDisabled: isApplying || !hasWork }, [
		"Review and apply",
	])
	return SettingsSection<Msg, unknown>(
		h,
		{
			id: "data-platform-schema-heading",
			title: "Schema",
			description: ["Your cluster compared with the schema Maple expects."],
			padded: false,
			actions: RefreshButton(h, {
				variant: "outline",
				size: "sm",
				label: "Refresh diff",
				onRefresh: M.ClickedRefreshDiff(),
				isPending: AsyncResult.isSuccess(ctx.queries.diff) && ctx.queries.diff.waiting,
				isDisabled: isApplying,
			}),
		},
		[
			...(diffFailure !== null
				? [
						ErrorState(h, {
							failure: diffFailure,
							title: "Couldn't read your cluster's schema. Check that the connection works.",
							variant: "inline",
							className: "m-4",
						}),
					]
				: diff === null
					? [SkeletonList(h, { rows: 3, rowClassName: "h-9", gap: "2", className: "p-4" })]
					: schemaDiffView(h, model, diff)),
			...applyRunStatus(h, status),
			HStack(h, {
				align: "center",
				justify: "between",
				wrap: true,
				className: "bg-surface-sunken gap-x-4 gap-y-2 border-t px-4 py-3",
			}).children(
				Typography(h, { size: "xs", tone: "muted" }).children(
					settings.schemaVersion !== null && settings.lastSyncAt !== null
						? [
								"Last applied version",
								" ",
								TruncatedId(h, { value: settings.schemaVersion, kind: "sha", length: 10 }),
								" on",
								" ",
								Timestamp(h, {
									value: settings.lastSyncAt,
									timeZone: props.timeZone,
									nowMs: props.nowMs,
									withYear: true,
								}),
							]
						: ["Schema never applied"],
				),
				isApplying || !hasWork ? apply : apply.on("click", M.ClickedReviewApply()),
			),
			ConfirmDialog(h, {
				id: "data-platform-apply",
				open: model.isApplyOpen,
				onClose: M.ClosedApply(),
				tone: "default",
				icon: Icon(h, "AlertWarningIcon", { size: 20, className: "text-severity-warn" }),
				title: "Apply the schema to your cluster?",
				description: [
					"This runs DDL against",
					" ",
					Typography(h, { mono: true }).children(settings.chDatabase ?? ""),
					" on your cluster. Pending Maple migrations run first and can rebuild Maple's own views and backfill data. The snapshot pass then only adds what is listed below.",
				],
				confirmLabel: "Apply schema",
				onConfirm: M.ClickedConfirmApply(),
				isPending: model.isStarting,
				children: plan === null ? undefined : [planList(h, plan)],
			}),
		],
	)
}

const collectorConfigSection = (h: H, ctx: DataPlatformCtx) => {
	const config = Option.getOrNull(AsyncResult.value(ctx.queries.collectorConfig))
	const failure = failureOf(ctx.queries.collectorConfig)
	const download = Button(h, { variant: "outline", size: "sm", isDisabled: config === null }, [
		Icon(h, "DownloadIcon", { size: 14 }),
		"Download collector.yaml",
	])
	return SettingsSection<Msg, unknown>(
		h,
		{
			id: "data-platform-collector-heading",
			title: "OpenTelemetry Collector",
			description: [
				"Run Maple's collector in your own cloud to send traces, logs, and metrics directly to your ClickHouse.",
			],
			actions: config === null ? download : download.on("click", M.ClickedDownloadCollectorConfig()),
		},
		[
			failure !== null
				? ErrorState(h, {
						failure,
						title: "Couldn't load the collector config.",
						variant: "inline",
					})
				: config === null
					? Skeleton(h, { className: "h-48 w-full rounded-md" })
					: VStack(h, { gap: "3" }).children(
							Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
								"Set ",
								Typography(h, { mono: true, tone: "foreground" }).children(
									config.passwordEnvVar,
								),
								" in your environment before running ",
								Typography(h, { mono: true, tone: "foreground" }).children(config.image),
								". Your ClickHouse password is never embedded in the file.",
							),
							CodeBlock(h, {
								fileName: "collector.yaml",
								lang: "yaml",
								code: config.yaml,
								copyKey: "data-platform-collector-yaml",
								scrollLabel: "OpenTelemetry Collector YAML configuration",
								fold: {
									isOpen: ctx.model.showFullCollectorConfig,
									lines: 18,
									onToggle: M.ToggledCollectorConfig(),
								},
							}),
						),
		],
	)
}

const STATS: ReadonlyArray<{
	key: keyof WarehouseTotals
	label: string
	icon: IconName
	tone: string
	format: (n: number) => string
}> = [
	{ key: "logs", label: "Logs", icon: "FileIcon", tone: "text-chart-2", format: formatNumber },
	{ key: "traces", label: "Traces", icon: "PulseIcon", tone: "text-chart-5", format: formatNumber },
	{ key: "metrics", label: "Metrics", icon: "ChartLineIcon", tone: "text-chart-3", format: formatNumber },
	{
		key: "dataSize",
		label: "Storage",
		icon: "DatabaseIcon",
		tone: "text-chart-1",
		format: formatStorageBytes,
	},
]

const usageSection = (h: H, ctx: DataPlatformCtx) => {
	const usage = ctx.queries.usage
	const item = (stat: (typeof STATS)[number], value: View.Content<Msg> | string) =>
		StatRailItem(h, {
			compact: true,
			eyebrow: stat.label,
			value,
			action: Icon(h, stat.icon, { size: 14, className: cn("shrink-0", stat.tone) }).attr(
				"aria-hidden",
				"true",
			),
		})
	return SettingsSection(
		h,
		{
			id: "data-platform-usage-heading",
			title: "Stored data",
			description: ["Totals from your organization's warehouse, all time."],
			framed: false,
		},
		[
			StatRail(h).children(
				AsyncResult.isSuccess(usage)
					? Arr.map(STATS, (stat) => item(stat, stat.format(usage.value[stat.key])))
					: AsyncResult.isFailure(usage)
						? Arr.map(STATS, (stat) =>
								item(
									stat,
									Typography(h, { size: "sm", tone: "muted" }).children(EMPTY_VALUE),
								),
							)
						: Arr.map(STATS, (stat) => item(stat, Skeleton(h, { className: "h-[26px] w-24" }))),
			),
		],
	)
}

export const dataPlatformTabView = (h: H, ctx: DataPlatformCtx) => {
	const settingsResult = ctx.queries.settings
	const settings = AsyncResult.isSuccess(settingsResult) ? settingsResult.value : null
	const failure = failureOf(settingsResult)
	return SettingsSections<Msg, unknown>(h, [
		SettingsSection<Msg, unknown>(
			h,
			{
				id: "data-platform-connection-heading",
				title: "Connection",
				description: ["Read queries for this organization run against your own ClickHouse server."],
				framed: false,
			},
			[
				failure !== null
					? ErrorState(h, { failure, title: "Couldn't load the connection" })
					: settings === null
						? Skeleton(h, { className: "h-72 w-full rounded-md" })
						: connectionPanel(h, ctx, settings),
			],
		),
		...(settings?.configured === true
			? [schemaSection(h, ctx, settings), collectorConfigSection(h, ctx)]
			: []),
		usageSection(h, ctx),
	])
}
