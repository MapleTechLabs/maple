import { Layer } from "effect"
import { AlertDestinationsService } from "./services/notifications/AlertDestinationsService"
import { LiveActivitiesService } from "./services/push/LiveActivitiesService"
import { MobileDevicesService } from "./services/push/MobileDevicesService"
import { MobilePushService } from "./services/push/MobilePushService"

/** Alert destination, mobile push, and Live Activity services. */
export const NotificationsServicesLive = Layer.mergeAll(
	AlertDestinationsService.layer,
	MobileDevicesService.layer,
	LiveActivitiesService.layer,
	MobilePushService.layer,
)
