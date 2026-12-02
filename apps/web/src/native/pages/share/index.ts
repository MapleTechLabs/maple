// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { ShareProps } from "./def"
import { SharePage } from "./SharePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const sharePageSpec: NativePageSpec<"Share", typeof ShareProps.Type> = {
	routes: ["Share"],
	key: (route) => route.token,
	propsSchema: ShareProps,
	props: (route, envelope) => ({ token: route.token, search: route.search, ...envelope }),
	breadcrumbs: [],
}

/**
 * `/share/$token`: a public page outside the shell. The root renders it bare and gives it a
 * context without a signed-in org (see `pageContextOf`); one instance per token.
 */
export const page = defineNativePage("Share", SharePage, sharePageSpec)
