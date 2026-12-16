import * as React from "react";
import { createContext, useState, useContext } from "react";
import { v4 as uuidv4 } from 'uuid';

export type NotificationType = "error" | "warning" | "success" | "info";

interface Notification {
  id: string;
  type: NotificationType;
  content: string;
  onDismiss: () => void;
}

interface NotificationContextValue {
  notifications: Notification[];
  addNotification: (type: NotificationType, content: string) => string;
}

const NotificationContext = createContext<NotificationContextValue>({
  notifications: [],
  addNotification: () => "",
});

export const NotificationProvider = ({ children }: { children: React.ReactNode }) => {
  const [notifications, setNotifications] = useState<Notification[]>([]);

  const removeNotification = (id: string) => {
    setNotifications((prev) => prev.filter((notif) => notif.id !== id));
  };

  const addNotification = (type: NotificationType, content: string): string => {
    const id = uuidv4();
    setNotifications((prev) => [...prev, { id, type, content, onDismiss: () => removeNotification(id) }]);
    return id;
  };

  return (
    <NotificationContext.Provider value={{ notifications, addNotification }}>
      {children}
    </NotificationContext.Provider>
  );
};

export const useNotifications = () => useContext(NotificationContext);
