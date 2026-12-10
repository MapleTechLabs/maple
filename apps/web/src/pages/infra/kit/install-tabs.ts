/** The install dialog's tabs: Kubernetes, Docker and Host, in that order. */
import { Schema } from "effect"

export const InstallTab = Schema.Literals(["kubernetes", "docker", "hosts"])
export type InstallTab = typeof InstallTab.Type
export const INSTALL_TABS: ReadonlyArray<InstallTab> = ["kubernetes", "docker", "hosts"]
