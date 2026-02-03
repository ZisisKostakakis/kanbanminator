/**
 * Browser Notifications Utility
 * 
 * Handles requesting permission and showing notifications.
 */

export async function requestNotificationPermission(): Promise<boolean> {
  if (!('Notification' in window)) {
    console.warn('This browser does not support notifications');
    return false;
  }

  if (Notification.permission === 'granted') {
    return true;
  }

  if (Notification.permission === 'denied') {
    console.warn('Notifications have been denied by the user');
    return false;
  }

  try {
    const permission = await Notification.requestPermission();
    return permission === 'granted';
  } catch (error) {
    console.error('Failed to request notification permission:', error);
    return false;
  }
}

export function isNotificationSupported(): boolean {
  return 'Notification' in window;
}

export function isNotificationGranted(): boolean {
  return isNotificationSupported() && Notification.permission === 'granted';
}

export function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (!isNotificationSupported()) {
    return 'unsupported';
  }
  return Notification.permission;
}

interface NotificationOptions {
  body?: string;
  icon?: string;
  tag?: string;
  requireInteraction?: boolean;
  onClick?: () => void;
}

export function showNotification(title: string, options: NotificationOptions = {}): Notification | null {
  if (!isNotificationGranted()) {
    return null;
  }

  const notification = new Notification(title, {
    body: options.body,
    icon: options.icon || '/kanbanminator-icon.png',
    tag: options.tag,
    requireInteraction: options.requireInteraction,
  });

  if (options.onClick) {
    notification.onclick = () => {
      window.focus();
      notification.close();
      options.onClick?.();
    };
  }

  return notification;
}

// Pre-defined notification types

export function notifyNewComments(count: number): void {
  if (count <= 0) return;
  
  showNotification('New PR Comments', {
    body: `${count} new comment${count === 1 ? '' : 's'} synced from Bitbucket`,
    tag: 'sync-complete',
  });
}

export function notifyTaskComplete(taskTitle: string, action: 'accepted' | 'rejected'): void {
  showNotification('Task Ready for Review', {
    body: `${action === 'accepted' ? 'Fix' : 'Rejection'} ready: ${taskTitle}`,
    tag: 'task-complete',
  });
}

export function notifyTaskError(taskTitle: string): void {
  showNotification('Task Failed', {
    body: `Failed to process: ${taskTitle}`,
    tag: 'task-error',
    requireInteraction: true,
  });
}

export function notifyApprovalComplete(taskTitle: string): void {
  showNotification('Changes Pushed', {
    body: `Successfully pushed and resolved: ${taskTitle}`,
    tag: 'approval-complete',
  });
}
