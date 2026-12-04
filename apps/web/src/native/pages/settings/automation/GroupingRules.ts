// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Settings > Automation's "Error grouping rules": one card per rule, its kind and patterns, then
 * Save. A refused save puts each problem under the rule it names.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GroupingConfigDocument, GroupingRulesUpdateRequest } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	GroupingConfig,
	GroupingRuleKind,
	MAX_GROUPING_PATTERN_CHARS,
	MAX_GROUPING_RULES,
} from "@maple/domain/tinybird/grouping-rules"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldError, FieldInput, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonBlock, SkeletonSlowNote } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	configOf,
	draftOf,
	fieldsOf,
	nextRuleId,
	problemsOf,
	RuleDraft,
	RuleField,
	SaveRefusal,
} from "./rule-drafts"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { GatedControl } from "../../../kit/GatedControl"
import { AdminOnlyNote, SettingsSection } from "../../../kit/SettingsSection"
import { GroupingRulesTag, ReadGroupingRules } from "../../../queries/settings-automation"

export const GroupingRulesProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	isKnownMember: Schema.Boolean,
})

export const GroupingRulesModel = Schema.Struct({
	/** The rules as edited, `null` while the form follows what is stored. */
	edits: Schema.NullOr(Schema.Array(RuleDraft)),
	/** When the stored rules the edits started from were saved: a save is refused if they moved on. */
	baseUpdatedAt: GroupingConfigDocument.fields.updatedAt,
	isSaving: Schema.Boolean,
	refusal: Schema.NullOr(SaveRefusal),
})
export type GroupingRulesModel = typeof GroupingRulesModel.Type

export const GROUPING_RULES_ENTRY: GroupingRulesModel = {
	edits: null,
	baseUpdatedAt: null,
	isSaving: false,
	refusal: null,
}

export const GroupingRulesMessage = UiSchema.TaggedEnum({
	ClickedRetryRules: {},
	ClickedLoadLatestRules: {},
	ClickedAddRule: {},
	ClickedRemoveRule: { id: Schema.String },
	ChangedRuleKind: { id: Schema.String, value: Schema.String },
	ChangedRuleField: { id: Schema.String, field: RuleField, value: Schema.String },
	ClickedSaveRules: {},
	SavedRules: { document: GroupingConfigDocument },
	RefusedSave: { refusal: SaveRefusal },
})
export type GroupingRulesMessage = typeof GroupingRulesMessage.Type
const Msg = GroupingRulesMessage

export class SaveGroupingRules extends Command.Service<SaveGroupingRules>()("automation/SaveGroupingRules", {
	args: {
		orgId: Schema.String,
		config: GroupingConfig,
		expectedUpdatedAt: GroupingConfigDocument.fields.updatedAt,
	},
	success: Msg,
	writes: (success, { orgId }) =>
		success._tag === "SavedRules" ? [ReadGroupingRules.set({ orgId }, success.document)] : [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ config, expectedUpdatedAt }) =>
					client.errors
						.updateGroupingRules({
							payload: new GroupingRulesUpdateRequest({
								rules: config.rules,
								expectedUpdatedAt,
							}),
						})
						.pipe(
							Effect.map((document) => Msg.SavedRules({ document })),
							Effect.catchTags({
								"@maple/http/errors/ErrorValidationError": (error) =>
									Effect.succeed(
										Msg.RefusedSave({
											refusal: {
												message: error.message,
												problems: problemsOf(
													error.details,
													Arr.map(config.rules, (rule) => rule.id),
												),
											},
										}),
									),
								"@maple/http/errors/ErrorForbiddenError": (error) =>
									Effect.succeed(
										Msg.RefusedSave({
											refusal: { message: error.message, problems: [] },
										}),
									),
							}),
							Effect.catch((error) =>
								Effect.succeed(
									Msg.RefusedSave({
										refusal: { message: toLoadFailure(error).message, problems: [] },
									}),
								),
							),
						),
		),
	)
}

/** Retry, or Load latest after a refused save: the stored rules read again. */
export class RefreshGroupingRules extends Command.Service<RefreshGroupingRules>()(
	"automation/RefreshGroupingRules",
	{
		invalidates: () => [GroupingRulesTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const GroupingRulesDef = Html.component({
	name: "GroupingRules",
	props: GroupingRulesProps,
	model: GroupingRulesModel,
	message: GroupingRulesMessage,
	queries: { rules: { query: ReadGroupingRules, args: ({ props }) => ({ orgId: props.orgId }) } },
})

type Impl = Parameters<typeof GroupingRulesDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedAddRule: unknown }>
type Step = Parameters<Update["ClickedAddRule"]>[0]

const canManageOf = (props: { readonly grants: ReadonlyArray<Policy.Permission> }) =>
	Policy.can(props.grants, "error_policy:manage")

const storedOf = ($: {
	readonly queries: { readonly rules: AsyncResult.AsyncResult<GroupingConfigDocument, unknown> }
}) => Option.getOrNull(AsyncResult.value($.queries.rules))

/** The rules the form shows: the edits, else what is stored; `null` until the stored ones load. */
const draftRules = ($: Step | { readonly model: GroupingRulesModel; readonly queries: Step["queries"] }) => {
	const stored = storedOf($)
	return $.model.edits ?? (stored === null ? null : Arr.map(stored.rules, draftOf))
}

const edit = ($: Step, change: (draft: ReadonlyArray<RuleDraft>) => ReadonlyArray<RuleDraft>) => {
	const draft = draftRules($)
	if (draft === null || !canManageOf($.props) || $.model.isSaving) return $.model
	return $.evolve({
		edits: change(draft),
		baseUpdatedAt: $.model.edits === null ? (storedOf($)?.updatedAt ?? null) : $.model.baseUpdatedAt,
	})
}

const editRule = (id: string, change: (rule: RuleDraft) => RuleDraft) => (draft: ReadonlyArray<RuleDraft>) =>
	Arr.map(draft, (rule) => (rule.id === id ? change(rule) : rule))

const asKind = Schema.decodeUnknownOption(GroupingRuleKind)

const update: Update = {
	ClickedRetryRules: ($) => $.run(RefreshGroupingRules.make({})),
	// After a refused save (another tab saved first), drop the edits and follow the stored rules.
	ClickedLoadLatestRules: ($) =>
		$.evolve({ edits: null, refusal: null }).run(RefreshGroupingRules.make({})),
	ClickedAddRule: ($) =>
		edit($, (draft) =>
			draft.length >= MAX_GROUPING_RULES
				? draft
				: [
						...draft,
						{
							id: nextRuleId(
								draft,
								$.model.edits === null
									? (storedOf($)?.updatedAt ?? null)
									: $.model.baseUpdatedAt,
							),
							kind: "merge",
							service: "",
							exceptionType: "",
							message: "",
							frame: "",
							title: "",
						},
					],
		),
	ClickedRemoveRule: ($, { id }) => edit($, (draft) => Arr.filter(draft, (rule) => rule.id !== id)),
	ChangedRuleKind: ($, { id, value }) =>
		Option.match(asKind(value), {
			onNone: () => $.model,
			onSome: (kind) =>
				edit(
					$,
					editRule(id, (rule) => ({ ...rule, kind })),
				),
		}),
	ChangedRuleField: ($, { id, field, value }) =>
		edit(
			$,
			editRule(id, (rule) => ({ ...rule, [field]: value })),
		),
	ClickedSaveRules: ($) => {
		const draft = draftRules($)
		return draft === null || $.model.isSaving || !canManageOf($.props)
			? $.model
			: $.evolve({ isSaving: true, refusal: null }).run(
					SaveGroupingRules.make({
						orgId: $.props.orgId,
						config: configOf(draft),
						expectedUpdatedAt:
							$.model.edits === null ? (storedOf($)?.updatedAt ?? null) : $.model.baseUpdatedAt,
					}),
				)
	},
	SavedRules: ($) =>
		$.evolve({ isSaving: false, edits: null, baseUpdatedAt: null }).run(
			ShowToast.make({ type: "success", title: "Grouping rules saved", description: "" }),
		),
	RefusedSave: ($, { refusal }) => $.evolve({ isSaving: false, refusal }),
}

type H = Html.H<GroupingRulesMessage>
const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const KIND_OPTIONS = [
	selectOption("merge", "Merge into one issue"),
	selectOption("library-frames", "Treat frames as library code"),
	selectOption("app-frames", "Treat frames as app code"),
]

const FIELD_COPY = {
	service: { label: "Service", placeholder: "Every service" },
	exceptionType: { label: "Exception type", placeholder: "Any type" },
	message: { label: "Message", placeholder: "Any message" },
	frame: { label: "Frame", placeholder: "Any frame" },
	title: { label: "Title", placeholder: "Shown on the issues it groups" },
} satisfies Record<RuleField, { label: string; placeholder: string }>

/** The server writes a problem in lower case after the rule id; shown alone, it reads as a sentence. */
const sentence = (text: string): string => `${Str.capitalize(text)}${Str.endsWith(".")(text) ? "" : "."}`

const ruleProblems = (refusal: SaveRefusal | null, ruleId: string): ReadonlyArray<string> =>
	refusal === null
		? []
		: Arr.flatMap(refusal.problems, (problem) => (problem.ruleId === ruleId ? [problem.text] : []))

const RuleFieldView = (h: H, rule: RuleDraft, name: RuleField, isLocked: boolean) => {
	const ids = {
		control: `grouping-rule-${rule.id}-${name}`,
		label: `grouping-rule-${rule.id}-${name}-label`,
		error: `grouping-rule-${rule.id}-error`,
	}
	const state = { ...IDLE, isFilled: rule[name] !== "" }
	return Field(h, { state, className: name === "title" ? "sm:col-span-2" : undefined }).children(
		FieldLabel(h, { ids, state }).children(FIELD_COPY[name].label),
		FieldInput(h, { ids, state, isDisabled: isLocked })
			.attrs({
				placeholder: FIELD_COPY[name].placeholder,
				maxlength: String(name === "title" ? 200 : MAX_GROUPING_PATTERN_CHARS),
				spellcheck: "false",
			})
			.value(rule[name])
			.on("input", ({ value }) => Msg.ChangedRuleField({ id: rule.id, field: name, value })),
	)
}

const RuleCard = (h: H, model: GroupingRulesModel, rule: RuleDraft, canManage: boolean) => {
	const isLocked = !canManage || model.isSaving
	const problems = ruleProblems(model.refusal, rule.id)
	return Panel(h, { padded: "sm", className: "gap-3" })
		.key(rule.id)
		.children(
			HStack(h, { gap: "2", justify: "between" }).children(
				SelectControl(h, {
					id: `grouping-rule-${rule.id}-kind`,
					size: "sm",
					className: "w-full max-w-64",
					value: rule.kind,
					isDisabled: isLocked,
					ariaLabel: `Rule kind for ${rule.id}`,
					entries: KIND_OPTIONS,
					onChange: (value) => Msg.ChangedRuleKind({ id: rule.id, value }),
				}),
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "2xs", mono: true, tone: "subtle" }).children(rule.id),
					IconButton(
						h,
						{ label: `Remove rule ${rule.id}`, size: "icon-sm", isDisabled: isLocked },
						[Icon(h, "TrashIcon")],
					).on("click", Msg.ClickedRemoveRule({ id: rule.id })),
				),
			),
			h.div
				.class("grid gap-3 sm:grid-cols-2")
				.children(Arr.map(fieldsOf(rule.kind), (name) => RuleFieldView(h, rule, name, isLocked))),
			problems.length > 0 &&
				FieldError(h, {
					ids: {
						control: `grouping-rule-${rule.id}`,
						label: `grouping-rule-${rule.id}-label`,
						error: `grouping-rule-${rule.id}-error`,
					},
					state: { ...IDLE, isInvalid: true },
				})
					.attr("role", "alert")
					.children(Arr.join(Arr.map(problems, sentence), " ")),
		)
}

const RefusalNotice = (h: H, refusal: SaveRefusal | null) => {
	if (refusal === null) return null
	const orgWide = Arr.flatMap(refusal.problems, (problem) =>
		problem.ruleId === null ? [problem.text] : [],
	)
	return Alert(h, { variant: "crit", size: "sm", role: "alert" }).children(
		AlertTitle(h).children(refusal.message),
		orgWide.length > 0 && AlertDescription(h).children(Arr.join(Arr.map(orgWide, sentence), " ")),
		HStack(h, { className: "mt-2" }).children(
			Button(h, { size: "sm", variant: "outline" }, ["Discard edits and load the latest rules"]).on(
				"click",
				Msg.ClickedLoadLatestRules(),
			),
		),
	)
}

const Editor = (
	h: H,
	model: GroupingRulesModel,
	draft: ReadonlyArray<RuleDraft>,
	props: typeof GroupingRulesProps.Type,
) => {
	const canManage = canManageOf(props)
	return VStack(h, { gap: "3" }).children(
		RefusalNotice(h, model.refusal),
		...(draft.length === 0
			? [EmptyMessage(h, { dashed: true }).children("No grouping rules yet")]
			: Arr.map(draft, (rule) => RuleCard(h, model, rule, canManage))),
		HStack(h, { gap: "2", justify: "between", wrap: true }).children(
			GatedControl(h, props, "error_policy:manage", (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: "outline",
						className: "gap-1",
						isDisabled: isLocked || model.isSaving || draft.length >= MAX_GROUPING_RULES,
					},
					[Icon(h, "PlusIcon"), "Add rule"],
				).on("click", Msg.ClickedAddRule()),
			),
			GatedControl(h, props, "error_policy:manage", (isLocked) =>
				Button(
					h,
					{ size: "sm", isLoading: model.isSaving, isDisabled: isLocked || model.edits === null },
					["Save rules"],
				).on("click", Msg.ClickedSaveRules()),
			),
		),
		!canManage &&
			props.isKnownMember &&
			AdminOnlyNote(h, [Policy.denialFor("error_policy:manage").message]),
	)
}

const view: Impl["view"] = (h, model) => {
	const draft = draftRules({ model, queries: h.queries })
	const result = h.queries.rules
	const failure = AsyncResult.isFailure(result) ? Option.getOrNull(AsyncResult.error(result)) : null
	return SettingsSection(
		h,
		{
			id: "automation-grouping-heading",
			title: "Error grouping rules",
			description: [
				"Rules merge matching errors into one issue and never split one apart. Every field is case-insensitive and * matches anything. When several rules match, the one lower in the list wins.",
			],
			framed: false,
		},
		[
			draft !== null
				? Editor(h, model, draft, h.props)
				: failure !== null
					? ErrorState(h, {
							failure,
							title: "Couldn't load the grouping rules",
							variant: "row",
							onRetry: Msg.ClickedRetryRules(),
						})
					: VStack(h, { gap: "2" }).children(
							SkeletonBlock(h, { height: "24" }),
							SkeletonSlowNote(h),
						),
		],
	)
}

export const GroupingRules = GroupingRulesDef.make({ init: () => GROUPING_RULES_ENTRY, update, view })

export const seededGroupingRules = (seed: Partial<GroupingRulesModel>) =>
	GroupingRulesDef.make({ init: () => ({ ...GROUPING_RULES_ENTRY, ...seed }), update, view })

export const groupingRulesLayers = [
	ReadGroupingRules.layer,
	SaveGroupingRules.layer,
	RefreshGroupingRules.layer,
] as const
