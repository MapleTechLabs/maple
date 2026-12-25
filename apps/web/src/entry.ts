// First: takes an OAuth return's fragment off the URL before anything else reads it.
import "./platform/oauth-return-boot"
import "./platform/url-can-parse"
import "./styles.css"

import { trackAvatarImageLoads } from "@maple/views/kit/avatar-image"
import { syncSkeletonSweeps } from "@maple/views/kit/skeleton-clock"
import { labEnabled, labPathOf, startLab } from "./lab/boot"
import { startNativeRoot } from "./root/Root"
import { nativeEntries } from "./root/registry"

trackAvatarImageLoads()
syncSkeletonSweeps()

const container = document.getElementById("app") ?? document.body

// `/lab/<path>` boots that lab page's own program instead of the app (scenarios, benches).
const labPath = labEnabled ? labPathOf(location.pathname) : undefined
if (labPath !== undefined) void startLab(labPath, container)
else startNativeRoot(container, nativeEntries)
