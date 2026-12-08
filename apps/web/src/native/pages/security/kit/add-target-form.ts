// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Add target form's state, rules and writes (Effect UI), as `page/security/kit/add-target`:
 * repository, branch, profile, scope and models, then the first run.
 */
import {
	type GithubRepoSummary,
	SecurityAuditBranch,
	SecurityAuditCreateTargetRequest,
	SecurityAuditRepository,
	SecurityAuditRun,
	type SecurityAuditSettings,
	SecurityAuditTarget,
} from "@maple/domain/http"
import {
	isSafeScopePath,
	SecurityAuditDiscoveryModel,
	SecurityAuditTargetId,
	SecurityAuditValidationModel,
} from "@maple/domain/security-audit"
import { Command, UiSchema } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import {
	Array as Arr,
	Effect,
	Option,
	Record as Rec,
	type Result,
	Schema,
	String as Str,
	type Types,
} from "effect"
import { createTarget, INVALID_REQUEST_CODE, startRun } from "./api"
import { MapleSecurityAuditClient } from "../../../../platform/api-clients"
import { SecurityRunsTag, SecuritySettingsTag, SecurityTargetsTag } from "../../../queries/security-code"

export const MAX_SCOPE_PATHS = 100
/** The API refuses a longer scope path. */
const MAX_SCOPE_PATH_LENGTH = 512
export const DIALOG_ID = "security-add-target"

export const Profile = Schema.Literals(["deep", "quick"])
export type Profile = typeof Profile.Type

export const AddTargetModel = Schema.Struct({
	repository: Schema.String,
	branch: Field.Model,
	profile: Profile,
	scopeDraft: Field.Model,
	scopePaths: Schema.Array(Schema.String),
	discovery: Schema.String,
	validation: Schema.String,
	startNow: Schema.Boolean,
	/** Errors show once the form was submitted, so an untouched field is not red. */
	isSubmitted: Schema.Boolean,
	isPending: Schema.Boolean,
	failure: Schema.NullOr(LoadFailure),
	/** The target the form created, while its first run is starting. */
	created: Schema.NullOr(SecurityAuditTarget),
})
export type AddTargetModel = typeof AddTargetModel.Type

export const AddTargetMessage = UiSchema.TaggedEnum({
	ClosedDialog: {},
	PickedRepository: { value: Schema.String },
	ChangedBranch: { value: Schema.String },
	FocusedBranch: {},
	BlurredBranch: {},
	PickedProfile: { value: Schema.String },
	MovedProfile: { value: Schema.String, id: Schema.String },
	CompletedFocusProfile: {},
	ChangedScope: { value: Schema.String },
	FocusedScope: {},
	BlurredScope: {},
	AddedScopePath: {},
	RemovedScopePath: { path: Schema.String },
	PickedDiscovery: { value: Schema.String },
	PickedValidation: { value: Schema.String },
	ToggledStartNow: {},
	Submitted: {},
	SucceededCreate: { target: SecurityAuditTarget },
	FailedCreate: { failure: LoadFailure },
	SucceededStartFirstRun: { run: SecurityAuditRun },
	FailedStartFirstRun: { failure: LoadFailure },
})
export type AddTargetMessage = typeof AddTargetMessage.Type

/** What the page does next: say so, and open the first run if one started. */
export const AddTargetEvents = UiSchema.TaggedEnum({
	Closed: {},
	Added: { target: SecurityAuditTarget, run: Schema.NullOr(SecurityAuditRun) },
	/** The target exists but its first run did not start; the page says why. */
	AddedWithoutRun: { target: SecurityAuditTarget, failure: LoadFailure },
})

/** A write changed the targets and runs, and so this month's spend. */
const AFTER_WRITE = { invalidates: () => [SecurityTargetsTag, SecurityRunsTag, SecuritySettingsTag] }

const onSecurityAudit =
	<Args, A>(
		write: (args: Args) => Effect.Effect<Result.Result<A, LoadFailure>, never, MapleSecurityAuditClient>,
	) =>
	(client: typeof MapleSecurityAuditClient.Service) =>
	(args: Args) =>
		Effect.flatMap(write(args), (result) => Effect.fromResult(result)).pipe(
			Effect.provideService(MapleSecurityAuditClient, client),
		)

export class CreateSecurityTarget extends Command.Service<CreateSecurityTarget>()(
	"securityCode/CreateTarget",
	{
		args: { payload: SecurityAuditCreateTargetRequest },
		success: SecurityAuditTarget,
		error: LoadFailure,
		...AFTER_WRITE,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleSecurityAuditClient,
			onSecurityAudit(({ payload }: { payload: SecurityAuditCreateTargetRequest }) =>
				createTarget(payload),
			),
		),
	)
}

export class StartFirstRun extends Command.Service<StartFirstRun>()("securityCode/StartFirstRun", {
	args: { targetId: SecurityAuditTargetId },
	success: SecurityAuditRun,
	error: LoadFailure,
	...AFTER_WRITE,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleSecurityAuditClient,
			onSecurityAudit(({ targetId }: { targetId: SecurityAuditTargetId }) => startRun(targetId)),
		),
	)
}

const isRepository = Schema.is(SecurityAuditRepository)
const isBranch = Schema.is(SecurityAuditBranch)
const isDiscoveryModel = Schema.is(SecurityAuditDiscoveryModel)
const isValidationModel = Schema.is(SecurityAuditValidationModel)

export type Errors = Readonly<{
	repository: string | undefined
	branch: string | undefined
	scope: string | undefined
	models: string | undefined
}>

export const NO_ERRORS: Errors = {
	repository: undefined,
	branch: undefined,
	scope: undefined,
	models: undefined,
}

/** The paths the request would send: the added ones and the draft, once. */
const pathsOf = (model: AddTargetModel): ReadonlyArray<string> => {
	const draft = Str.trim(model.scopeDraft.value)
	return draft === "" || model.scopePaths.includes(draft) ? model.scopePaths : [...model.scopePaths, draft]
}

const draftError = (draft: string): string | undefined =>
	draft === ""
		? undefined
		: draft.length > MAX_SCOPE_PATH_LENGTH
			? `Keep each path under ${MAX_SCOPE_PATH_LENGTH} characters.`
			: isSafeScopePath(draft)
				? undefined
				: "Use a path inside the repository, like services/payments/src, without .. or a leading slash."

/** The draft is checked as it would be sent, and it counts toward the cap like an added path. */
const scopeError = (model: AddTargetModel): string | undefined =>
	draftError(Str.trim(model.scopeDraft.value)) ??
	(pathsOf(model).length > MAX_SCOPE_PATHS ? `At most ${MAX_SCOPE_PATHS} scope paths.` : undefined)

export const errorsOf = (model: AddTargetModel): Errors => ({
	repository: isRepository(model.repository) ? undefined : "Pick a repository.",
	branch: isBranch(Str.trim(model.branch.value)) ? undefined : "Enter a branch name git would accept.",
	scope: scopeError(model),
	models:
		model.discovery !== "" && model.discovery === model.validation
			? "Pick a different model to verify than to hunt, so it does not share the hunter's blind spots."
			: undefined,
})

const hasErrors = (errors: Errors): boolean => Arr.some(Rec.values(errors), (error) => error !== undefined)

/** The request the form describes; the draft path counts as added. */
export const requestOf = (
	model: AddTargetModel,
	orgSettings: SecurityAuditSettings | null,
): SecurityAuditCreateTargetRequest | null => {
	if (hasErrors(errorsOf(model))) return null
	const scopePaths = pathsOf(model)
	const request: Types.Mutable<SecurityAuditCreateTargetRequest> = {
		repository: model.repository,
		branch: Str.trim(model.branch.value),
		profile: model.profile,
	}
	// Only a pick that differs from the org's default is the target's own: the rest follow the org.
	if (isDiscoveryModel(model.discovery) && model.discovery !== orgSettings?.discoveryModel)
		request.discoveryModel = model.discovery
	if (isValidationModel(model.validation) && model.validation !== orgSettings?.validationModel)
		request.validationModel = model.validation
	return scopePaths.length === 0 ? request : { ...request, scopePaths }
}

type FormField = "repository" | "branch" | "scope" | "models"

/** Which form field a request path such as `scopePaths[0]` names. */
const fieldOfParam = (param: string): FormField | null =>
	Str.startsWith("scopePaths")(param)
		? "scope"
		: Str.startsWith("branch")(param)
			? "branch"
			: Str.startsWith("repository")(param)
				? "repository"
				: Str.startsWith("discoveryModel")(param) || Str.startsWith("validationModel")(param)
					? "models"
					: null

/** A server answer that belongs next to a field rather than above the form. */
export const fieldFailure = (
	failure: LoadFailure | null,
): Readonly<{ field: FormField; message: string }> | null => {
	if (failure === null) return null
	if (failure.code === "security_audit_repository_not_connected")
		return {
			field: "repository",
			message:
				"Maple's GitHub App cannot read this repository. Grant it access in GitHub, then try again.",
		}
	if (failure.code === "security_audit_same_models") return { field: "models", message: failure.message }
	if (failure.code === "security_audit_target_exists")
		return {
			field: "branch",
			message: "This branch is already a target. Open it from the targets table.",
		}
	const field =
		failure.code === INVALID_REQUEST_CODE && failure.param !== undefined
			? fieldOfParam(failure.param)
			: null
	return field === null ? null : { field, message: failure.message }
}

export const defaultBranch = (repo: GithubRepoSummary): string =>
	repo.trackedBranch ??
	Option.match(
		Arr.findFirst(repo.branches, (branch) => branch.isDefault),
		{ onNone: () => "", onSome: (branch) => branch.name },
	)

/** The draft path joins the list, unless it is empty, refused or the list is full. */
export const addDraft = (model: AddTargetModel): AddTargetModel => {
	const draft = Str.trim(model.scopeDraft.value)
	if (draft === "" || draftError(draft) !== undefined || model.scopePaths.length >= MAX_SCOPE_PATHS)
		return model
	return {
		...model,
		scopeDraft: Field.init(),
		scopePaths: model.scopePaths.includes(draft) ? model.scopePaths : [...model.scopePaths, draft],
	}
}

/** The form as it opens: the org's default models, nothing else filled in. */
export const initialForm = (orgSettings: SecurityAuditSettings | null): AddTargetModel => ({
	repository: "",
	branch: Field.init(),
	profile: "deep",
	scopeDraft: Field.init(),
	scopePaths: [],
	discovery: orgSettings?.discoveryModel ?? "",
	validation: orgSettings?.validationModel ?? "",
	startNow: true,
	isSubmitted: false,
	isPending: false,
	failure: null,
	created: null,
})
