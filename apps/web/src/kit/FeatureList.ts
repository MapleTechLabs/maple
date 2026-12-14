// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { IntegrationFeatureSpec } from "@maple/domain/integration-features"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Array as Arr, Option } from "effect"
import type { FeatureNote } from "./feature-list"

// `SwitchRow`, `FeatureList` and `FeaturePanel` (Effect UI), as `page/kit/switch-row` and
// `page/kit/feature-list`: an integration's features as one list of switches.

type Content<M> = View.Content<M>

export type SwitchRowOptions<M> = Readonly<{
	id: string
	label: string
	description?: string | undefined
	/** A status beside the label (a badge); not part of the switch's name. */
	status?: Content<M> | undefined
	isChecked: boolean
	isDisabled?: boolean | undefined
	/** Why the viewer may not flip it: the switch draws disabled with this as its tooltip. */
	lockReason?: string | undefined
	onToggle?: M | undefined
	className?: string | undefined
}>

/** A settings row whose control is a switch: a checked switch marks the row, label and description filled. */
export const SwitchRow = <M>(
	h: Html.H<M>,
	options: SwitchRowOptions<M>,
	children: ReadonlyArray<Content<M>> = [],
) => {
	const isLocked = options.lockReason !== undefined
	const isDisabled = isLocked || options.isDisabled === true
	const [track, input] = SwitchControl(h, {
		id: options.id,
		inputId: `${options.id}-input`,
		isChecked: options.isChecked,
		isDisabled,
		labelledBy: `${options.id}-label`,
		describedBy: options.description === undefined ? undefined : `${options.id}-description`,
		isFilled: options.isChecked,
		onToggle: isLocked ? undefined : options.onToggle,
	})
	// The track takes the lock; the hidden input stays outside the hover target.
	const control =
		options.lockReason === undefined
			? [track, input]
			: [LockedControl(h, options.lockReason, track), input]
	const row = SettingRow(h, {
		ids: {
			control: `${options.id}-input`,
			label: `${options.id}-label`,
			description: `${options.id}-description`,
		},
		label: options.label,
		description: options.description,
		className: options.className,
		status: options.status,
		framed: false,
		filled: options.isChecked,
		disabled: isDisabled,
		control,
	})
	return children.length === 0 ? row : row.children(...children)
}

type RowCommon<M> = Readonly<{
	spec: IntegrationFeatureSpec
	/** A short tag beside the title (the drain a feature creates). */
	tag?: string | undefined
	note?: FeatureNote | undefined
	/** Shown under the row: a filter it owns, what saving it does. */
	children?: ReadonlyArray<Content<M>> | undefined
}>

/** A feature switched here. */
export type FeatureSwitchRow<M> = RowCommon<M> &
	Readonly<{
		isChecked: boolean
		isDisabled?: boolean | undefined
		lockReason?: string | undefined
		onToggle: M
	}>

/** A feature set elsewhere: a link to where it is switched. */
export type FeatureLinkRow<M> = RowCommon<M> & Readonly<{ link: Readonly<{ href: string; label: string }> }>

/** A feature set with a form of its own: its control, if any. */
export type FeatureControlRow<M> = RowCommon<M> & Readonly<{ control: ReadonlyArray<Content<M>> }>

export type FeatureRow<M> = FeatureSwitchRow<M> | FeatureLinkRow<M> | FeatureControlRow<M>

const NOTE_VARIANT = { Pending: "warn", Failing: "crit", Info: "meta" } as const

const status = <M>(h: Html.H<M>, row: FeatureRow<M>, isChecked: boolean) => {
	if (row.note !== undefined && (row.note._tag !== "Failing" || isChecked))
		return Badge(h, { variant: NOTE_VARIANT[row.note._tag], size: "xs" }).children(row.note.text)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(row.tag), (tag) =>
			Badge(h, { variant: "outline", size: "xs", mono: true }).children(tag),
		),
	)
}

const withChildren = <M>(
	row: ReturnType<typeof SettingRow<M>>,
	children: ReadonlyArray<Content<M>> | undefined,
) => (children === undefined || children.length === 0 ? row : row.children(...children))

const linkRow = <M>(h: Html.H<M>, id: string, row: FeatureLinkRow<M>) =>
	// The label names no control: a link is named by its own text.
	withChildren(
		SettingRow(h, {
			ids: { control: `${id}-link`, label: `${id}-label`, description: `${id}-description` },
			className: "p-3",
			label: row.spec.title,
			description: row.spec.summary,
			status: status(h, row, true),
			control: [
				LinkButton(h, { size: "sm", variant: "outline", href: row.link.href }, [row.link.label]),
			],
		}),
		row.children,
	)

const controlRow = <M>(h: Html.H<M>, id: string, row: FeatureControlRow<M>) =>
	withChildren(
		SettingRow(h, {
			ids: { control: `${id}-control`, label: `${id}-label`, description: `${id}-description` },
			className: "p-3",
			label: row.spec.title,
			description: row.spec.summary,
			status: status(h, row, true),
			control: row.control,
		}),
		row.children,
	)

/** An integration's features as switches, one row each, with a note for one that is pending or failing. */
export const FeatureList = <M>(
	h: Html.H<M>,
	options: Readonly<{
		idPrefix: string
		rows: ReadonlyArray<FeatureRow<M>>
		className?: string | undefined
		/** False inside a panel, where the list runs to its edges. */
		bordered?: boolean | undefined
		/** Why this person may not flip any of them: every switch locks and says so. */
		lockReason?: string | undefined
	}>,
) => {
	const bordered = options.bordered ?? true
	return DividedList(h, {
		as: "div",
		bordered,
		className: options.className ?? (bordered ? "rounded-lg" : undefined),
	}).children(
		...Arr.map(options.rows, (row) => {
			const id = `${options.idPrefix}-${row.spec.id}`
			if ("link" in row) return linkRow(h, id, row)
			if ("control" in row) return controlRow(h, id, row)
			return SwitchRow(
				h,
				{
					id,
					className: "p-3",
					label: row.spec.title,
					description: row.spec.summary,
					isChecked: row.isChecked,
					onToggle: row.onToggle,
					isDisabled: row.isDisabled,
					lockReason: row.lockReason ?? options.lockReason,
					status: status(h, row, row.isChecked),
				},
				row.children ?? [],
			)
		}),
	)
}

/** A connected integration's feature list as a titled panel, with the error of a change that did not save. */
export const FeaturePanel = <M>(
	h: Html.H<M>,
	options: Readonly<{
		idPrefix: string
		rows: ReadonlyArray<FeatureRow<M>>
		/** Why the last change did not save; its switch is back where it was. */
		error: string | null
		title?: string | undefined
		lockReason?: string | undefined
	}>,
) =>
	Panel(h, {}).children(
		PanelHeader(h, { title: options.title ?? "What Maple collects", divided: true }),
		options.error === null
			? null
			: PanelBody(h).children(
					Alert(h, { variant: "crit" }).children(
						Icon(h, "CircleWarningIcon"),
						AlertTitle(h).children("Couldn't save that change"),
						AlertDescription(h).children(options.error),
					),
				),
		FeatureList(h, {
			idPrefix: options.idPrefix,
			rows: options.rows,
			bordered: false,
			lockReason: options.lockReason,
		}),
	)
