import { Notification } from "electron";
import { SystemNotificationAdapter, SystemNotificationRequest } from "../../core/notification-contracts";

/** Native adapter: the body is intentionally omitted so lock-screen previews cannot expose run text. */
export class ElectronNotificationAdapter implements SystemNotificationAdapter {
  async deliver(request: SystemNotificationRequest): Promise<void> {
    if (!Notification.isSupported()) throw new Error("当前系统不支持通知。");
    new Notification({ title: request.title, silent: !request.sound }).show();
  }
}
