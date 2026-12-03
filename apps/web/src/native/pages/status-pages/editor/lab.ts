// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor as a shell lab mounts it: one state of `EDITOR_STATES`, over its fixture reads. */
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../../island"
import { AppRoute } from "../../../../route"
import { EDITOR_STATES, type EditorCase } from "../editor-states"
import { EDITOR_PUBLIC_ID, editorIslandFixturePage, editorReadsOf, editorSeedOf } from "./fixtures"
import { statusPageEditorSpec } from "./index"

const findCase = (name: string): Option.Option<EditorCase> =>
	Option.map(
		Arr.findFirst(EDITOR_STATES, ([state]) => state === name),
		([, c]) => c,
	)

/** A state by name; the live page when the name is unknown. */
export const editorCaseOf = (name: string): EditorCase =>
	Option.getOrElse(
		Option.orElse(findCase(name), () => findCase("page")),
		(): EditorCase => ({}),
	)

/** The route a state's lab shows in the shell: its page, tab and section. */
export const editorLabRoute = (c: EditorCase) =>
	AppRoute.StatusPage({
		pageId: c.rawPageId ?? EDITOR_PUBLIC_ID,
		search: { view: c.view, section: c.section },
	})

/** The editor seeded at the state, writes left unanswered, with a session as with Clerk. */
export const editorLabPage = (orgId: string, c: EditorCase) =>
	defineNativePage("StatusPage", editorIslandFixturePage(editorReadsOf(c), editorSeedOf(orgId, c)), {
		...statusPageEditorSpec,
		props: (_route, envelope) => ({
			pageId: c.rawPageId ?? EDITOR_PUBLIC_ID,
			search: { view: c.view, section: c.section },
			...envelope,
			context: { ...envelope.context, requiresSession: true },
		}),
	})
