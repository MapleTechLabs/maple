// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The create-key dialog: name, description, expiration and (for an API key) its access. The owner
 * holds `open` and hears `RequestedClose`, `CreatedKey` and `FailedCreate`; the form resets on close.
 */
import { Html } from "@effect/ui/html"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Option, Record as Rec } from "effect"
import {
	accessModeOf,
	canGrantFullAccess,
	canGrantLevel,
	CreateApiKey,
	CreateKeyEvents,
	CreateKeyMessage,
	type CreateKeyModel,
	CreateKeyModel as CreateKeyModelSchema,
	CreateKeyProps,
	createRequest,
	emptyForm,
	grantableLevel,
	SCOPE_FAMILIES,
	TrackKeyCreated,
} from "./create-key"
import { createKeyView } from "./create-key-view"

export const CreateKeyDialogDef = Html.component({
	name: "CreateKeyDialog",
	props: CreateKeyProps,
	model: CreateKeyModelSchema,
	message: CreateKeyMessage,
	events: CreateKeyEvents,
})

type Impl = Parameters<typeof CreateKeyDialogDef.make>[0]

const update: Impl["update"] = {
	ChangedName: ($, { value }) => $.evolve({ name: Field.changedValue($.model.name, value) }),
	FocusedName: ($) => $.evolve({ name: Field.focusedControl($.model.name) }),
	BlurredName: ($) => $.evolve({ name: Field.blurredControl($.model.name) }),
	ChangedDescription: ($, { value }) =>
		$.evolve({ description: Field.changedValue($.model.description, value) }),
	FocusedDescription: ($) => $.evolve({ description: Field.focusedControl($.model.description) }),
	BlurredDescription: ($) => $.evolve({ description: Field.blurredControl($.model.description) }),
	ChangedExpiration: ($, { value }) => $.evolve({ expiration: value }),
	ClickedAccessMode: ($, { mode }) =>
		mode === "full" && !canGrantFullAccess($.props) ? $.model : $.evolve({ accessMode: mode }),
	ClickedAllScopes: ($, { level }) =>
		$.evolve({
			scopeLevels: Rec.fromEntries(
				Arr.map(SCOPE_FAMILIES, (family) => [family.id, grantableLevel($.props, family, level)]),
			),
		}),
	ClickedClearScopes: ($) => $.evolve({ scopeLevels: {} }),
	ClickedScopeLevel: ($, { family, level }) =>
		Option.match(
			Arr.findFirst(SCOPE_FAMILIES, (entry) => entry.id === family),
			{
				onNone: () => $.model,
				onSome: (entry) =>
					canGrantLevel($.props, entry, level)
						? $.evolve({ scopeLevels: { ...$.model.scopeLevels, [family]: level } })
						: $.model,
			},
		),
	ChangedScopeFilter: ($, { value }) => $.evolve({ scopeFilter: value }),
	ClickedClearScopeFilter: ($) => $.evolve({ scopeFilter: "" }),
	// Enter in the filter stays a filter, not a submit of the create form.
	PressedScopeFilterEnter: ($) => $.model,
	// A create in flight stays in flight, so its secret lands in `created` and no second create starts.
	RequestedClose: ($) => $.set(emptyForm($.model.isCreating)).emit(CreateKeyEvents.RequestedClose()),
	ClickedCreate: ($) =>
		Option.match(createRequest($.model, $.props), {
			onNone: () => $.model,
			onSome: (request) => $.evolve({ isCreating: true }).run(CreateApiKey.make(request)),
		}),
	SucceededCreate: ($, { kind, created }) =>
		$.evolve({ isCreating: false, created })
			.run(
				TrackKeyCreated.make({
					kind,
					access: kind === "mcp" ? "full" : accessModeOf($.model, $.props),
				}),
			)
			.emit(CreateKeyEvents.CreatedKey({ secret: created.secret })),
	FailedCreate: ($, { kind, failure }) =>
		$.evolve({ isCreating: false }).emit(
			CreateKeyEvents.FailedCreate({
				title: kind === "mcp" ? "Couldn't create MCP key" : "Couldn't create API key",
				description: failure.message,
			}),
		),
	ToggledSecretVisible: ($) => $.evolve({ isSecretVisible: !$.model.isSecretVisible }),
	TrackedKeyCreated: ($) => $.model,
}

const view: Impl["view"] = (h, model) => createKeyView(h, model, h.props)

export const CreateKeyDialog = CreateKeyDialogDef.make({ init: () => emptyForm(false), update, view })

/** The dialog entered with `seed` over an empty form, as if those messages had already arrived. */
export const seededCreateKeyDialog = (seed: Partial<CreateKeyModel>) =>
	CreateKeyDialogDef.make({ init: () => ({ ...emptyForm(false), ...seed }), update, view })
