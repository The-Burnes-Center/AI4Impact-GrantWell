import { Alert } from "react-bootstrap";
import { type NotificationType, useNotifications } from "./NotificationManager";

const TONE: Record<NotificationType, { variant: string; toast: string }> = {
  error: { variant: "danger", toast: "urgent" },
  warning: { variant: "warning", toast: "warning" },
  success: { variant: "success", toast: "success" },
  info: { variant: "info", toast: "info" },
};

const isUrgent = (type: NotificationType) => type === "error" || type === "warning";

export default function NotificationBar() {
  const { notifications } = useNotifications();

  // `transition={false}` is what lets the Alert's hardcoded role="alert" be dropped;
  // the enclosing live region is the single announcement source.
  const renderAlert = (notif: (typeof notifications)[number]) => (
    <Alert
      key={notif.id}
      variant={TONE[notif.type].variant}
      dismissible
      onClose={() => notif.onDismiss()}
      className={`gw-toast gw-toast--${TONE[notif.type].toast} mb-2`}
      transition={false}
      role={undefined}
    >
      {notif.content}
    </Alert>
  );

  // Both regions stay mounted so a toast is an insertion into an existing live
  // region. Screen readers reliably miss a role="status" created with its text.
  // aria-atomic="false" overrides role="alert"'s implicit atomic, so a second
  // toast does not re-read the ones already on screen.
  return (
    <>
      <div role="alert" aria-live="assertive" aria-atomic="false">
        {notifications.filter((n) => isUrgent(n.type)).map(renderAlert)}
      </div>
      <div role="status" aria-live="polite" aria-atomic="false">
        {notifications.filter((n) => !isUrgent(n.type)).map(renderAlert)}
      </div>
    </>
  );
}
