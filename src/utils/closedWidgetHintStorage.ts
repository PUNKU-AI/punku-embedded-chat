// Cookieless mode: "shown" is remembered here for the page's life, never in sessionStorage.
const shownInMemory = new Set<string>();

export class ClosedWidgetHintStorage {
  private static readonly STORAGE_PREFIX = 'punku-chat-hint-shown';

  /**
   * Get storage key for the current domain and flow
   */
  private static getStorageKey(flowId: string, domain: string = window.location.hostname): string {
    return `${this.STORAGE_PREFIX}-${domain}-${flowId}`;
  }

  /**
   * Check if sessionStorage is available
   */
  private static isStorageAvailable(): boolean {
    try {
      const test = '__punku_hint_storage_test__';
      sessionStorage.setItem(test, test);
      sessionStorage.removeItem(test);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the closed-widget hint was already shown during this browsing session.
   * Falls back to false (hint shows again) when sessionStorage is unavailable.
   */
  static hasBeenShown(flowId: string, cookieless = false): boolean {
    if (cookieless) {
      return shownInMemory.has(this.getStorageKey(flowId));
    }
    if (!this.isStorageAvailable()) {
      return false;
    }

    try {
      return sessionStorage.getItem(this.getStorageKey(flowId)) === 'true';
    } catch {
      return false;
    }
  }

  /**
   * Remember that the closed-widget hint was shown during this browsing session.
   */
  static markShown(flowId: string, cookieless = false): void {
    if (cookieless) {
      shownInMemory.add(this.getStorageKey(flowId));
      return;
    }
    if (!this.isStorageAvailable()) {
      return;
    }

    try {
      sessionStorage.setItem(this.getStorageKey(flowId), 'true');
    } catch {
      // Storage write failed; the hint will show again on the next page.
    }
  }
}

/** Tests only: forget the hints remembered in memory. */
export function resetClosedWidgetHintMemoryForTests(): void {
  shownInMemory.clear();
}
