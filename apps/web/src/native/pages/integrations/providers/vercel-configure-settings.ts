// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The configure dialog's team list and settings fields, as `view-vercel-configure`. */
import type { Html } from "effect/ui/html"
import type { VercelTeam } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Checkbox, labelId as checkboxLabelId } from "@maple/views/kit/Checkbox"
import { Heading } from "@maple/views/kit/Heading"
import { Label } from "@maple/views/kit/Label"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import {
	Radio,
	RadioGroup,
	type RadioGroupConfig,
	labelId as radioLabelId,
} from "@maple/views/kit/RadioGroup"
import { DividedList } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, String as Str } from "effect"
import type { VercelPickableProject } from "../../../model/infra-integrations/vercel/integration/vercel-schema"
import {
	samplingLabel,
	VERCEL_SAMPLING_RATES,
} from "../../../model/infra-integrations/vercel/integration/vercel-model"
import { FeatureList } from "../../../kit/FeatureList"
import {
	CostNote,
	FrameworkBadge,
	pickedLabel,
	SIGNALS,
	SMALL,
	TeamLabel,
	TITLE,
} from "./vercel-configure-parts"
import { VercelCardMessage as Msg, type VercelConfigure } from "./vercel-model"

type H = Html.H<Msg>

const QUESTION = "Which team should Maple watch?"

/** The token's teams as radios, one row each. */
export const TeamList = (h: H, configure: VercelConfigure, teams: ReadonlyArray<VercelTeam>) => {
	const items = Arr.map(teams, (team) => ({
		value: team.id,
		id: `vercel-team-${team.id}`,
		inputId: `vercel-team-${team.id}-input`,
	}))
	const config: RadioGroupConfig<Msg> = {
		value: Option.fromNullishOr(configure.team),
		items,
		onSelect: (id) => Msg.PickedTeam({ id }),
		onMove: (item) => Msg.MovedTeam({ id: item.value, itemId: item.id }),
	}
	return VStack(h, { gap: "2" }).children(
		Heading(h, { level: 3, variant: "subsection", id: "vercel-team-heading" }).children(QUESTION),
		RadioGroup(h, {
			label: QUESTION,
			className: "gap-0 divide-y overflow-hidden rounded-md border",
		}).children(
			...Arr.map(teams, (team) => {
				const inputId = `vercel-team-${team.id}-input`
				return HStack(h, {
					gap: "3",
					className: "px-3 py-2.5 hover:bg-surface-sunken active:bg-surface-sunken",
				})
					.key(team.id)
					.children(
						...Radio(h, config, team.id),
						Label(h, { className: "flex min-w-0 flex-1 cursor-pointer gap-3 font-normal" })
							.attrs({ id: radioLabelId(inputId), for: inputId })
							.children(...TeamLabel(h, team)),
					)
			}),
		),
		h.p
			.class(SMALL)
			.children("One team per Maple organization. Drains are created on the team you pick."),
	)
}

const ProjectRow = (h: H, configure: VercelConfigure, project: VercelPickableProject) => {
	const inputId = `vercel-project-${project.id}`
	return h.li.key(project.id).children(
		Label(h, {
			className:
				"flex cursor-pointer gap-3 px-3 py-2 font-normal hover:bg-surface-sunken active:bg-surface-sunken",
		})
			.attr("id", checkboxLabelId(inputId))
			.children(
				...Checkbox(h, {
					id: `${inputId}-root`,
					inputId,
					isChecked: configure.draft.projectIds.includes(project.id),
					onToggle: Msg.ToggledProject({ id: project.id }),
				}),
				h.span.class("min-w-0 flex-1 truncate text-sm").children(project.name),
				FrameworkBadge(h, project.framework),
			),
	)
}

const ProjectList = (h: H, configure: VercelConfigure, projects: ReadonlyArray<VercelPickableProject>) => {
	const query = Str.toLowerCase(Str.trim(configure.projectQuery))
	const shown = Arr.filter(
		projects,
		(project) => query === "" || Str.includes(query)(Str.toLowerCase(project.name)),
	)
	return VStack(h, { className: "overflow-hidden rounded-md border" }).children(
		projects.length > 8 &&
			h.div.class("border-b p-2").children(
				SearchInput(h, {
					id: "vercel-project-search",
					value: configure.projectQuery,
					placeholder: "Search projects…",
					onInput: (value) => Msg.ChangedProjectQuery({ value }),
					onClear: Msg.ChangedProjectQuery({ value: "" }),
				}),
			),
		DividedList(h, { as: "ul", bordered: false, className: "max-h-56 overflow-y-auto" }).children(
			...(shown.length === 0
				? [
						h.li
							.class(cn(SMALL, "px-3 py-2"))
							.children(
								projects.length === 0
									? "This team has no projects yet."
									: "No project matches.",
							),
					]
				: Arr.map(shown, (project) => ProjectRow(h, configure, project))),
		),
		h.p
			.class(cn(SMALL, "border-t bg-surface-faint px-3 py-1.5"))
			.children(pickedLabel(configure.draft.projectIds.length, projects.length)),
	)
}

/** What the drains forward. Shared by connecting and by Configure. */
export const SettingsFields = (
	h: H,
	configure: VercelConfigure,
	projects: ReadonlyArray<VercelPickableProject>,
) => {
	const draft = configure.draft
	return VStack(h, { gap: "5" }).children(
		h.fieldset.class("flex flex-col gap-2").children(
			h.legend.class(cn(TITLE, "mb-2")).children("What should Vercel send?"),
			FeatureList(h, {
				idPrefix: "vercel",
				rows: Arr.map(SIGNALS, (signal) => ({
					spec: signal.spec,
					tag: signal.drain,
					isChecked: draft[signal.flag],
					onToggle: Msg.ToggledSignal({ signal: signal.flag }),
				})),
			}),
		),
		VStack(h, { gap: "2" }).children(
			HStack(h, { gap: "3", justify: "between" }).children(
				Heading(h, { level: 3, variant: "subsection" }).children("Projects"),
				SegmentedSelect(h, {
					ariaLabel: "Projects",
					size: "sm",
					value: draft.projectScope,
					options: [
						{ value: "all", label: "All projects" },
						{ value: "some", label: "Pick projects" },
					],
					onChange: (scope) => Msg.ChangedScope({ scope }),
				}),
			),
			draft.projectScope === "all"
				? h.p
						.class(SMALL)
						.children(
							projects.length === 0
								? "Every project on the team, including ones created later."
								: `All ${countLabel(projects.length, "project")}, and ones created later.`,
						)
				: ProjectList(h, configure, projects),
		),
		VStack(h, { gap: "2" }).children(
			HStack(h, { gap: "3", justify: "between" }).children(
				Label(h, { className: "text-sm/5 sm:text-sm/5" })
					.attr("for", selectControlId("vercel-sampling"))
					.children("Sampling"),
				SelectControl(h, {
					id: "vercel-sampling",
					value: String(draft.samplingRate),
					className: "w-44",
					entries: Arr.map(VERCEL_SAMPLING_RATES, (rate) =>
						selectOption(String(rate), samplingLabel(rate)),
					),
					onChange: (value) => Msg.ChangedSampling({ value }),
				}),
			),
			h.p
				.class(SMALL)
				.children(
					"Vercel samples logs and traces before it sends, so a lower rate also lowers its bill. The other drains are never sampled, so their counts and totals stay exact.",
				),
		),
		CostNote(h),
	)
}
