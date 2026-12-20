import { defineNativePage, type NativePageSpec } from "../../../island"
import { detectionFormCrumbs } from "../sources"
import { DetectionFormPage, DetectionFormProps } from "./DetectionFormPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const detectionFormPageSpec: NativePageSpec<"SecurityDetectionNew", typeof DetectionFormProps.Type> = {
	routes: ["SecurityDetectionNew"],
	// One instance per detection being edited, or the new one.
	key: (route) => route.search.detectionId ?? "new",
	propsSchema: DetectionFormProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: detectionFormCrumbs(),
}

/** `/security/detections/new`: the editor of one audit log detection, new or (`?detectionId=`) existing. */
export const page = defineNativePage("SecurityDetectionNew", DetectionFormPage, detectionFormPageSpec)
