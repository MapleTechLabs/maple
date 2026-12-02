// First: takes an OAuth return's fragment off the URL before anything else reads it.
import "./platform/oauth-return-boot"
import "./styles.css"

import { Runtime } from "foldkit"
import type { UrlRequest } from "foldkit/navigation"
import type { Url } from "foldkit/url"
import { trackAvatarImageLoads } from "@maple/views/ui/avatar-image"
import { syncSkeletonSweeps } from "@maple/views/ui/skeleton-clock"
import { crashView } from "./crash/view"
import { labEnabled, labPathOf, startLab } from "./lab/boot"
import { Flags, flags, init, Message, Model, subscriptions, update, view } from "./main"
import { ResourcesLive } from "./platform/resources"
import { instrument } from "./platform/telemetry"

trackAvatarImageLoads()
syncSkeletonSweeps()

const container = document.getElementById("app") ?? document.body

const startApplication = () =>
	Runtime.run(
		Runtime.makeApplication(
			instrument({
				Model,
				Flags,
				init,
				update,
				view,
				subscriptions,
				resources: ResourcesLive,
				container,
				routing: {
					// Typed: `instrument` passes the config through, so Foldkit cannot infer them.
					onUrlRequest: (request: UrlRequest) => Message.ClickedLink({ request }),
					onUrlChange: (url: Url) => Message.ChangedUrl({ url }),
				},
				devTools: { Message },
				// `instrument` wraps `crash.report` with the `foldkit.crash` span; this only adds the page.
				crash: { view: crashView },
			}),
		),
		{ flags },
	)

/** The Effect UI root, loaded only when the flag is on, so the Foldkit build does not carry it. */
const startNativeApplication = () =>
	Promise.all([import("./native/root/Root"), import("./native/root/registry")]).then(([root, registry]) =>
		root.startNativeRoot(container, registry.nativeEntries),
	)

// `/lab/<path>` boots that lab page's own program instead of the app (scenarios, benches).
const labPath = labEnabled ? labPathOf(location.pathname) : undefined
if (labPath !== undefined) void startLab(labPath, container)
else if (import.meta.env.VITE_MAPLE_NATIVE_ROOT === "1") void startNativeApplication()
else startApplication()
