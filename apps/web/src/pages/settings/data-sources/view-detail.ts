// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2DataSource, V2DataSourceTestResult } from "@maple/domain/http/v2"
import { Number as Num, Array as Arr, Option } from "effect"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { type DsCtx, DataSourcesTabMessage as Msg } from "./model"
import { catalogSection } from "./view-catalog"
import {
	agentAccessLabel,
	environmentBadge,
	gatedSourceControl,
	type Inputs,
	kindBadge,
	statusLine,
} from "./view-parts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Msg>

const connectionRows = (h: H, source: V2DataSource): ReadonlyArray<View.Content<Msg>> =>
	source.connection.type === "clickhouse"
		? [
				KeyValue(h, { label: "URL", mono: true, wrap: true }, [source.connection.url]),
				KeyValue(h, { label: "User", mono: true }, [source.connection.user]),
				KeyValue(h, { label: "Database", mono: true }, [source.connection.database]),
				KeyValue(h, { label: "Password", mono: true }, [secretLabel(source)]),
			]
		: [
				KeyValue(h, { label: "Instance" }, [
					source.connection.instance === "production" ? "Production" : "Development",
				]),
				KeyValue(h, { label: "Secret key", mono: true }, [secretLabel(source)]),
			]

/** "ending x9Qa" for keys, "Set" for short passwords that get no hint, "None" when nothing is stored. */
const secretLabel = (source: { readonly has_secret: boolean; readonly secret_hint: string | null }): string =>
	!source.has_secret ? "None" : source.secret_hint === null ? "Set" : `ending ${source.secret_hint}`

/** The last test this visit: latency and warnings, or what the source said. */
export const testResult = (h: H, result: V2DataSourceTestResult) =>
	result.ok
		? Alert(h, { variant: result.warnings.length > 0 ? "warn" : "info", role: "status" }).children(
				Icon(h, result.warnings.length > 0 ? "CircleWarningIcon" : "CircleCheckIcon"),
				AlertTitle(h).children(`Connected in ${Num.round(result.latency_ms, 0)} ms`),
				result.warnings.length === 0
					? []
					: [
							AlertDescription(h).children(
								Arr.map(result.warnings, (warning) => h.p.children(warning)),
							),
						],
			)
		: Alert(h, { variant: "crit", role: "status" }).children(
				Icon(h, "CircleXmarkIcon"),
				AlertTitle(h).children("The test failed"),
				AlertDescription(h).children(result.error ?? "The source did not answer."),
			)

/** The connect-time test passed but warned, e.g. the user can write. */
const savedWithWarnings = (h: H, warnings: ReadonlyArray<string>) =>
	Alert(h, { variant: "warn", role: "status" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children("Connected, with a warning"),
		AlertDescription(h).children(Arr.map(warnings, (warning) => h.p.children(warning))),
	)

const actions = (h: H, ctx: DsCtx, source: V2DataSource, canManage: boolean) => {
	const gated = (control: (isLocked: boolean) => View.Content<Msg>) =>
		gatedSourceControl(h, canManage, control)
	return HStack(h, { gap: "2", wrap: true }).children(
		gated((isLocked) => {
			const button = Button(
				h,
				{
					variant: "outline",
					size: "sm",
					isDisabled: isLocked,
					isLoading: Arr.contains(ctx.model.testingIds, source.id),
				},
				["Test connection"],
			)
			return isLocked ? button : button.on("click", Msg.ClickedTest({ id: source.id }))
		}),
		gated((isLocked) => {
			const button = Button(h, { variant: "outline", size: "sm", isDisabled: isLocked }, [
				Icon(h, "PencilIcon"),
				"Edit",
			])
			return isLocked ? button : button.on("click", Msg.ClickedEdit({ id: source.id }))
		}),
		gated((isLocked) => {
			const button = Button(
				h,
				{ variant: isLocked ? "outline" : "destructive-outline", size: "sm", isDisabled: isLocked },
				[Icon(h, "TrashIcon"), "Delete"],
			)
			return isLocked ? button : button.on("click", Msg.ClickedDelete())
		}),
	)
}

const overview = (h: H, ctx: DsCtx, source: V2DataSource, inputs: Inputs) => {
	const test = Arr.findFirst(ctx.model.tests, (outcome) => outcome.id === source.id)
	return SettingsSection(h, { id: "data-source-overview", title: source.name, framed: false }, [
		VStack(h, { gap: "3" }).children(
			HStack(h, { gap: "2", wrap: true }).children(
				kindBadge(h, source.kind),
				environmentBadge(h, source.environment),
				statusLine(h, source),
			),
			Typography(h, { size: "sm", as: "p", className: "font-prose" }).children(source.description),
			source.status === "error" && source.last_error !== null && Option.isNone(test)
				? [
						Alert(h, { variant: "crit" }).children(
							Icon(h, "CircleXmarkIcon"),
							AlertTitle(h).children("Last check failed"),
							AlertDescription(h).children(source.last_error),
						),
					]
				: [],
			Option.match(test, { onNone: () => [], onSome: (outcome) => [testResult(h, outcome.result)] }),
			ctx.model.saveWarnings !== null && ctx.model.saveWarnings.id === source.id && Option.isNone(test)
				? [savedWithWarnings(h, ctx.model.saveWarnings.warnings)]
				: [],
			KeyValueList(h, { divided: true }).children(
				connectionRows(h, source),
				KeyValue(h, { label: "Agents" }, [agentAccessLabel(source)]),
				source.tags.length === 0
					? []
					: [KeyValue(h, { label: "Tags" }, [Arr.join(source.tags, ", ")])],
				KeyValue(h, { label: "Last checked" }, [
					source.last_checked_at === null
						? "Never"
						: RelativeTime(h, {
								value: source.last_checked_at,
								nowMs: inputs.nowMs,
								timeZone: inputs.timeZone,
							}),
				]),
			),
			actions(h, ctx, source, inputs.canManage),
		),
	])
}

export const detailView = (h: H, ctx: DsCtx, source: V2DataSource, inputs: Inputs) =>
	VStack(h, { gap: "6" }).children(
		HStack(h).children(
			Button(h, { variant: "ghost", size: "sm" }, [Icon(h, "ArrowLeftIcon"), "All data sources"]).on(
				"click",
				Msg.ClickedBack(),
			),
		),
		SettingsSections(h, [overview(h, ctx, source, inputs), catalogSection(h, ctx, source, inputs)]),
		ConfirmDialog(h, {
			id: "data-source-delete",
			open: ctx.model.isDeleteOpen,
			onClose: Msg.ClosedDelete(),
			title: `Delete ${source.name}?`,
			description:
				"Maple forgets the connection, its stored secret and the catalog notes. Dashboards and alerts that query it stop working. Nothing changes in the source itself.",
			confirmLabel: "Delete",
			onConfirm: Msg.ClickedConfirmDelete(),
			isPending: ctx.model.isDeleting,
		}),
	)
