// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Add audit target dialog (Effect UI), as `page/security/kit/add-target-view`. Mounted afresh on
 * each open, so it starts from the org's default models; it creates the target, then its first run.
 */
import { GithubRepoSummary, SecurityAuditSettings } from "@maple/domain/http"
import type { View } from "effect/ui"
import { Command } from "effect/ui"
import { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Checkbox, labelId as checkboxLabelId } from "@maple/views/kit/Checkbox"
import { RadioCard } from "@maple/views/kit/ControlCard"
import * as Field from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { focusRadio, RadioGroup, type RadioGroupConfig } from "@maple/views/kit/RadioGroup"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { gridClass } from "@maple/views/kit/grid.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { formatUsd } from "./format"
import { AppRoute, hrefOf } from "../../../route"
import {
	AddTargetEvents,
	AddTargetMessage,
	type AddTargetModel,
	AddTargetModel as AddTargetModelSchema,
	addDraft,
	CreateSecurityTarget,
	DIALOG_ID,
	defaultBranch,
	errorsOf,
	fieldFailure,
	initialForm,
	MAX_SCOPE_PATHS,
	NO_ERRORS,
	requestOf,
	StartFirstRun,
} from "./add-target-form"
import { ModelPicker } from "./ModelPicker"

const Msg = AddTargetMessage
type H = Html.H<AddTargetMessage>

export const AddTargetProps = Schema.Struct({
	open: Schema.Boolean,
	/** The installation's active repositories; none means GitHub is not connected yet. */
	repositories: Schema.Array(GithubRepoSummary),
	/** The org's settings: its default models and what is left to spend. */
	orgSettings: Schema.NullOr(SecurityAuditSettings),
})

const idsOf = (name: string, hasDescription = true): Field.FieldIds => {
	const ids = {
		control: `${DIALOG_ID}-${name}`,
		label: `${DIALOG_ID}-${name}-label`,
		error: `${DIALOG_ID}-${name}-error`,
	}
	return hasDescription ? { ...ids, description: `${DIALOG_ID}-${name}-description` } : ids
}

const PROFILES = [
	{
		value: "deep",
		label: "Deep",
		hint: "Recommended",
		description: "Waves repeat until two critics find no missed units. Takes hours.",
	},
	{
		value: "quick",
		label: "Quick",
		hint: null,
		description: "Fewer units, one hunting wave. A first look in under an hour.",
	},
] as const

const FieldShell = (
	h: H,
	options: Readonly<{
		name: string
		label: View.Children<AddTargetMessage>
		description?: View.Children<AddTargetMessage> | undefined
		/** The field's validation message, undefined while it is valid. */
		error?: string | undefined
		isFilled: boolean
	}>,
	control: (ids: Field.FieldIds) => View.Content<AddTargetMessage>,
) => {
	const ids = idsOf(options.name, options.description !== undefined)
	const state = { ...Field.stateOf(Field.init(), options.error !== undefined), isFilled: options.isFilled }
	return Field.Field(h, { state }).children(
		Field.FieldLabel(h, { ids, state }).children(...options.label),
		control(ids),
		...(options.description === undefined
			? []
			: [Field.FieldDescription(h, { ids, state }).children(...options.description)]),
		...(options.error === undefined
			? []
			: [Field.FieldError(h, { ids, state }).attr("role", "alert").children(options.error)]),
	)
}

const RepositoryField = (
	h: H,
	model: AddTargetModel,
	repositories: ReadonlyArray<GithubRepoSummary>,
	error?: string,
) => {
	const entries: ReadonlyArray<SelectEntry> = Arr.map(repositories, (repo) => ({
		_tag: "Item" as const,
		item: { value: repo.fullName, label: repo.fullName },
	}))
	return FieldShell(
		h,
		{
			name: "repository",
			label: ["Repository"],
			description: [
				`From the ${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"} the Maple GitHub App can read. Missing one? `,
				TextLink(h, {
					href: hrefOf(AppRoute.Integrations({ search: {} })),
					tone: "inherit",
					className: "inline underline",
				}).children("Manage access in GitHub"),
				".",
			],
			error,
			isFilled: model.repository !== "",
		},
		(ids) =>
			Select(h, {
				key: `${DIALOG_ID}-repository`,
				props: { id: `${DIALOG_ID}-repository`, value: model.repository, entries },
				onEmit: { ChangedValue: ({ value }) => Msg.PickedRepository({ value }) },
				view: (select) =>
					h.div.class("contents").children(
						...SelectView(h, select, {
							entries,
							labelledBy: ids.label,
							describedBy: ids.description,
							className: "w-full",
							leading: [
								Icon(h, "GithubIcon", { size: 14, className: "text-muted-foreground" }),
							],
							renderValue: (value) => [
								value === ""
									? Typography(h, { tone: "muted" }).children("Pick a repository")
									: value,
							],
						}),
					),
			}),
	)
}

const BranchField = (h: H, model: AddTargetModel, error?: string) =>
	FieldShell(h, { name: "branch", label: ["Branch"], error, isFilled: model.branch.value !== "" }, (ids) =>
		InputGroup(h).children(
			InputGroupAddon(h, {}).children(Icon(h, "BranchForkIcon", { size: 14 })),
			InputGroupInput(h, { id: ids.control })
				.attrs({
					"aria-labelledby": ids.label,
					"aria-invalid": error === undefined ? undefined : "true",
					"aria-describedby": error === undefined ? undefined : ids.error,
					placeholder: "main",
					autocomplete: "off",
					spellcheck: "false",
				})
				.value(model.branch.value)
				.on("input", ({ value }) => Msg.ChangedBranch({ value }))
				.on("focus", Msg.FocusedBranch())
				.on("blur", Msg.BlurredBranch()),
		),
	)

const ProfileField = (h: H, model: AddTargetModel) => {
	const config: RadioGroupConfig<AddTargetMessage> = {
		value: Option.some(model.profile),
		items: Arr.map(PROFILES, (profile) => ({
			value: profile.value,
			id: `${DIALOG_ID}-profile-${profile.value}`,
			inputId: `${DIALOG_ID}-profile-${profile.value}-input`,
		})),
		onSelect: (value) => Msg.PickedProfile({ value }),
		onMove: (item) => Msg.MovedProfile({ value: item.value, id: item.id }),
	}
	return VStack(h, { gap: "2" }).children(
		Typography(h, { size: "sm", weight: "medium" })
			.attr("id", `${DIALOG_ID}-profile-label`)
			.children("Profile"),
		RadioGroup(h, { label: "Profile", className: gridClass({ cols: 2, gap: "2" }) }).children(
			...Arr.flatMap(PROFILES, (profile) =>
				RadioCard(h, { config, value: profile.value }, [
					VStack(h, { gap: "1", shrink: true, as: "span" }).children(
						Typography(h, { size: "sm", weight: "medium" }).children(
							profile.label,
							...(profile.hint === null
								? []
								: [
										h.span
											.class("ml-1.5 text-xs font-normal text-muted-foreground")
											.children(profile.hint),
									]),
						),
						Typography(h, { size: "xs", tone: "muted" }).children(profile.description),
					),
				]),
			),
		),
	)
}

const ScopeChip = (h: H, path: string) =>
	HStack(h, {
		gap: "1",
		align: "center",
		inline: true,
		as: "span",
		className: "max-w-full rounded-sm bg-muted py-0.5 pr-0.5 pl-1.5 font-mono text-xs",
	})
		.key(path)
		.children(
			Icon(h, "FolderIcon", { size: 12, className: "text-muted-foreground" }),
			Typography(h, { truncate: true }).children(path),
			IconButton(
				h,
				{
					label: `Remove ${path}`,
					size: "icon-2xs",
					variant: "ghost-muted",
					className: "pointer-coarse:after:hidden",
				},
				[Icon(h, "XmarkIcon", { size: 12 })],
			).on("click", Msg.RemovedScopePath({ path })),
		)

const ScopeField = (h: H, model: AddTargetModel, error?: string) =>
	FieldShell(
		h,
		{
			name: "scope",
			label: [
				"Scope paths",
				h.span.class("ml-1.5 font-normal text-muted-foreground").children("Optional"),
			],
			description: [
				"Leave empty to audit the whole repository. Paths outside the scope are recorded as out of scope, never as covered.",
			],
			error,
			isFilled: model.scopePaths.length > 0,
		},
		(ids) =>
			VStack(h, { gap: "2", className: "w-full" }).children(
				...(model.scopePaths.length === 0
					? []
					: [
							HStack(h, { gap: "1.5", align: "stretch", wrap: true }).children(
								...Arr.map(model.scopePaths, (path) => ScopeChip(h, path)),
							),
						]),
				Field.FieldInput(h, { ids, state: Field.stateOf(model.scopeDraft, error !== undefined) })
					.attrs({
						placeholder:
							model.scopePaths.length >= MAX_SCOPE_PATHS
								? "Scope is full"
								: "Add a path, then press Enter",
						autocomplete: "off",
						spellcheck: "false",
					})
					.value(model.scopeDraft.value)
					.on("input", ({ value }) => Msg.ChangedScope({ value }))
					.on("focus", Msg.FocusedScope())
					.on("blur", Msg.BlurredScope())
					.on("keydown", ({ key }) => (key === "Enter" ? Msg.AddedScopePath() : undefined), {
						preventDefault: true,
					}),
			),
	)

/** The models the target runs on, the org's unless changed here, and what the org has left. */
const ModelsField = (h: H, model: AddTargetModel, settings: SecurityAuditSettings | null, error?: string) => {
	const isOrgDefault =
		settings !== null &&
		model.discovery === settings.discoveryModel &&
		model.validation === settings.validationModel
	return VStack(h, { gap: "2" }).children(
		HStack(h, { gap: "3", align: "baseline", justify: "between" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children("Models"),
			...(isOrgDefault
				? [Typography(h, { size: "xs", tone: "muted" }).children("Using the org's defaults")]
				: []),
		),
		Grid(h, { cols: 2, gap: "2" }).children(
			ModelPicker(h, {
				stage: "discovery",
				id: `${DIALOG_ID}-discovery`,
				value: model.discovery,
				idPrefix: DIALOG_ID,
				onPick: (value) => Msg.PickedDiscovery({ value }),
			}),
			ModelPicker(h, {
				stage: "validation",
				id: `${DIALOG_ID}-validation`,
				value: model.validation,
				idPrefix: DIALOG_ID,
				onPick: (value) => Msg.PickedValidation({ value }),
			}),
		),
		...(error === undefined
			? []
			: [
					Typography(h, { size: "xs", tone: "destructive", as: "p" })
						.attr("role", "alert")
						.children(error),
				]),
		...(settings === null
			? []
			: [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						`${formatUsd(Num.ReducerMax.combine(0, Num.subtract(settings.monthlySpendLimitUsd, settings.spentUsd)))} left of the org's ${formatUsd(settings.monthlySpendLimitUsd)} monthly limit. A run that reaches it stops and lists what it did not cover.`,
					),
				]),
	)
}

const StartNowToggle = (h: H, model: AddTargetModel) => {
	const inputId = `${DIALOG_ID}-start-now`
	return Label(h, { className: "flex items-center gap-2 text-sm font-normal" })
		.id(checkboxLabelId(inputId))
		.children(
			...Checkbox(h, {
				id: `${inputId}-root`,
				inputId,
				isChecked: model.startNow,
				onToggle: Msg.ToggledStartNow(),
			}),
			"Start the first run now",
		)
}

/** No installation or no readable repository: the form cannot work, so it points at GitHub. */
const NotConnected = (h: H) =>
	Alert(h, { variant: "info" }).children(
		Icon(h, "GithubIcon"),
		AlertTitle(h).children("Connect GitHub first"),
		AlertDescription(h).children(
			"Audits read code through the Maple GitHub App. Connect it and pick the repositories it may read.",
			LinkButton(
				h,
				{ size: "sm", variant: "outline", href: hrefOf(AppRoute.Integrations({ search: {} })) },
				["Open integrations"],
			),
		),
	)

const FailureAlert = (h: H, model: AddTargetModel) =>
	model.failure === null || fieldFailure(model.failure) !== null
		? []
		: [
				Alert(h, { variant: "crit" }).children(
					Icon(h, "CircleWarningIcon"),
					AlertTitle(h).children(model.failure.title),
					AlertDescription(h).children(model.failure.message),
				),
			]

const AddTargetDef = Html.component({
	name: "SecurityAddTargetDialog",
	props: AddTargetProps,
	model: AddTargetModelSchema,
	message: AddTargetMessage,
	events: AddTargetEvents,
})

/** The dialog opened on `seed` over the org's defaults, for tests and labs. */
export const makeAddTargetDialog = (seed: Partial<AddTargetModel> = {}) =>
	AddTargetDef.make({
		init: ($) => $.set({ ...initialForm($.props.orgSettings), ...seed }),
		update: {
			// A create in flight keeps the dialog: the answer has a form to land in.
			ClosedDialog: ($) => ($.model.isPending ? $.model : $.emit(AddTargetEvents.Closed())),
			PickedRepository: ($, { value }) => {
				const repo = Arr.findFirst($.props.repositories, (candidate) => candidate.fullName === value)
				return $.evolve({
					repository: value,
					branch: Field.init(
						Option.match(repo, { onNone: () => $.model.branch.value, onSome: defaultBranch }),
					),
					failure: null,
				})
			},
			ChangedBranch: ($, { value }) =>
				$.evolve({ branch: Field.changedValue($.model.branch, value), failure: null }),
			FocusedBranch: ($) => $.evolve({ branch: Field.focusedControl($.model.branch) }),
			BlurredBranch: ($) => $.evolve({ branch: Field.blurredControl($.model.branch) }),
			PickedProfile: ($, { value }) => $.evolve({ profile: value === "quick" ? "quick" : "deep" }),
			MovedProfile: ($, { value, id }) =>
				$.evolve({ profile: value === "quick" ? "quick" : "deep" }).run(
					focusRadio(id, Msg.CompletedFocusProfile()),
				),
			CompletedFocusProfile: ($) => $.model,
			ChangedScope: ($, { value }) =>
				$.evolve({ scopeDraft: Field.changedValue($.model.scopeDraft, value) }),
			FocusedScope: ($) => $.evolve({ scopeDraft: Field.focusedControl($.model.scopeDraft) }),
			BlurredScope: ($) => $.evolve({ scopeDraft: Field.blurredControl($.model.scopeDraft) }),
			AddedScopePath: ($) => $.set(addDraft($.model)),
			RemovedScopePath: ($, { path }) =>
				$.evolve({ scopePaths: Arr.filter($.model.scopePaths, (candidate) => candidate !== path) }),
			PickedDiscovery: ($, { value }) => $.evolve({ discovery: value, failure: null }),
			PickedValidation: ($, { value }) => $.evolve({ validation: value, failure: null }),
			ToggledStartNow: ($) => $.evolve({ startNow: !$.model.startNow }),
			Submitted: ($) => {
				if ($.model.isPending) return $.model
				const payload = requestOf($.model, $.props.orgSettings)
				if (payload === null) return $.evolve({ isSubmitted: true })
				return $.set({ ...addDraft($.model), isSubmitted: true, isPending: true, failure: null }).run(
					CreateSecurityTarget.make({ payload }).pipe(
						Command.match({
							onSuccess: (target) => Msg.SucceededCreate({ target }),
							onFailure: (failure) => Msg.FailedCreate({ failure }),
						}),
					),
				)
			},
			FailedCreate: ($, { failure }) => $.evolve({ isPending: false, failure }),
			SucceededCreate: ($, { target }) =>
				$.model.startNow
					? $.evolve({ created: target }).run(
							StartFirstRun.make({ targetId: target.id }).pipe(
								Command.match({
									onSuccess: (run) => Msg.SucceededStartFirstRun({ run }),
									onFailure: (failure) => Msg.FailedStartFirstRun({ failure }),
								}),
							),
						)
					: $.evolve({ isPending: false }).emit(AddTargetEvents.Added({ target, run: null })),
			SucceededStartFirstRun: ($, { run }) =>
				$.model.created === null
					? $.model
					: $.evolve({ isPending: false, created: null }).emit(
							AddTargetEvents.Added({ target: $.model.created, run }),
						),
			FailedStartFirstRun: ($, { failure }) =>
				$.model.created === null
					? $.model
					: $.evolve({ isPending: false, created: null }).emit(
							AddTargetEvents.AddedWithoutRun({ target: $.model.created, failure }),
						),
		},
		view: (h, model) => {
			const { repositories, orgSettings } = h.props
			const errors = model.isSubmitted ? errorsOf(model) : NO_ERRORS
			const server = fieldFailure(model.failure)
			const serverOn = (field: string) => (server?.field === field ? server.message : undefined)
			const hasRepositories = repositories.length > 0
			return FormDialog(h, {
				id: DIALOG_ID,
				open: h.props.open,
				onClose: Msg.ClosedDialog(),
				title: "Add audit target",
				description: "Pick a repository branch to audit. You can start a run as soon as it is added.",
				onSubmit: Msg.Submitted(),
				submitLabel: "Add target",
				isPending: model.isPending,
				isSubmitDisabled: !hasRepositories,
				footerStart: hasRepositories ? StartNowToggle(h, model) : undefined,
				panelClassName: vstackClass({ gap: "5" }),
				fields: hasRepositories
					? [
							...FailureAlert(h, model),
							RepositoryField(
								h,
								model,
								repositories,
								errors.repository ?? serverOn("repository"),
							),
							BranchField(h, model, errors.branch ?? serverOn("branch")),
							ProfileField(h, model),
							ScopeField(h, model, errors.scope ?? serverOn("scope")),
							ModelsField(h, model, orgSettings, errors.models ?? serverOn("models")),
						]
					: [NotConnected(h)],
			})
		},
	})

export const AddTargetDialog = makeAddTargetDialog()
