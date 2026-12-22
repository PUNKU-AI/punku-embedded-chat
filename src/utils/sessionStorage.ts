import { ChatMessageType } from "../types/chatWidget";

const { v4: uuidv4 } = require('uuid');

export interface StoredSession {
  sessionId: string;
  messages: ChatMessageType[];
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number; // 0 = no absolute expiry (created with expiryHours 0)
  domain: string;
  flowId: string;
}

export interface SessionConfig {
  // 0 turns the limit off. A negative or non-numeric value uses the default.
  expiryHours?: number;
  idleExpiryHours?: number;
}

/** The part of the Web Storage API that a session store uses. */
export type SessionBackend = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export class SessionStorage {
  /** Where the sessions live: the page's localStorage. `MemorySessionStorage` keeps them in memory. */
  protected static backend(): SessionBackend {
    return localStorage;
  }

  private static readonly STORAGE_PREFIX = 'punku-chat-session';
  private static readonly DEFAULT_EXPIRY_HOURS = 24; // 1 day
  private static readonly DEFAULT_IDLE_EXPIRY_HOURS = 0.5 // 30 minutes
  private static readonly HOUR_MS = 60 * 60 * 1000;

  /**
   * Resolve a TTL value. An explicit 0 is kept. A missing, negative, or
   * non-numeric value (the web component turns a bad attribute into NaN)
   * uses the default.
   */
  private static resolveHours(value: number | undefined, fallback: number): number {
    const hours = value ?? fallback;
    return Number.isFinite(hours) && hours >= 0 ? hours : fallback;
  }

  /**
   * Get storage key for the current domain and flow
   */
  private static getStorageKey(flowId: string, domain: string = window.location.hostname): string {
    return `${this.STORAGE_PREFIX}-${domain}-${flowId}`;
  }

  /**
   * Check if the storage is available
   */
  private static isStorageAvailable(): boolean {
    try {
      const test = '__storage_test__';
      this.backend().setItem(test, test);
      this.backend().removeItem(test);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get stored session data from localStorage
   */
  static getStoredSession(flowId: string): StoredSession | null {
    if (!this.isStorageAvailable()) {
      console.warn('Local storage is not available');
      return null;
    }

    try {
      const storageKey = this.getStorageKey(flowId);
      const storedData = this.backend().getItem(storageKey);

      if (!storedData) {
        return null;
      }

      const session = JSON.parse(storedData) as StoredSession;

      // Validate the stored data structure
      if (!session.sessionId || !Array.isArray(session.messages) || !session.createdAt) {
        console.warn('Invalid session data structure, clearing...');
        this.clearSession(flowId);
        return null;
      }

      return session;
    } catch (error) {
      console.warn('Failed to parse stored session data:', error);
      // Clear corrupted data
      this.clearSession(flowId);
      return null;
    }
  }

  /**
   * Save session data to localStorage
   */
  static saveSession(session: StoredSession): boolean {
    if (!this.isStorageAvailable()) {
      return false;
    }

    try {
      const storageKey = this.getStorageKey(session.flowId, session.domain);
      this.backend().setItem(storageKey, JSON.stringify(session));
      return true;
    } catch (error) {
      console.warn('Failed to save session to localStorage:', error);
      return false;
    }
  }

  /**
   * Update messages in stored session
   */
  static updateMessages(flowId: string, messages: ChatMessageType[]): boolean {
    const session = this.getStoredSession(flowId);
    if (!session) {
      return false;
    }

    session.messages = messages;
    session.lastActiveAt = Date.now();

    return this.saveSession(session);
  }

  /**
   * Update session ID (when server provides new one)
   */
  static updateSessionId(flowId: string, newSessionId: string): boolean {
    const session = this.getStoredSession(flowId);
    if (!session) {
      return false;
    }

    session.sessionId = newSessionId;
    session.lastActiveAt = Date.now();

    return this.saveSession(session);
  }

  /**
   * Check if session is expired
   */
  static isSessionExpired(session: StoredSession, config: SessionConfig = {}): boolean {
    const now = Date.now();
    const expiryHours = this.resolveHours(config.expiryHours, this.DEFAULT_EXPIRY_HOURS);
    const idleExpiryHours = this.resolveHours(config.idleExpiryHours, this.DEFAULT_IDLE_EXPIRY_HOURS);

    // Check absolute expiration. 0 = no limit.
    const absoluteExpiry = session.expiresAt
      || (expiryHours > 0 ? session.createdAt + (expiryHours * this.HOUR_MS) : 0);
    if (absoluteExpiry > 0 && now > absoluteExpiry) {
      // console.log('Session expired by absolute expiry');
      return true;
    }

    // Check idle expiration. 0 = no limit.
    const idleExpiry = session.lastActiveAt + (idleExpiryHours * this.HOUR_MS);
    if (idleExpiryHours > 0 && now > idleExpiry) {
      // console.log('Session expired by idle expiry');
      return true;
    }

    return false;
  }

  /**
   * Create a new session
   */
  static createSession(
    flowId: string,
    providedSessionId?: string,
    config: SessionConfig = {}
  ): StoredSession {
    const now = Date.now();
    const expiryHours = this.resolveHours(config.expiryHours, this.DEFAULT_EXPIRY_HOURS);

    const session: StoredSession = {
      sessionId: providedSessionId || uuidv4(),
      messages: [],
      createdAt: now,
      lastActiveAt: now,
      expiresAt: expiryHours > 0 ? now + (expiryHours * this.HOUR_MS) : 0,
      domain: window.location.hostname,
      flowId: flowId
    };

    this.saveSession(session);
    return session;
  }

  /**
   * Clear session from localStorage
   */
  static clearSession(flowId: string): void {
    if (!this.isStorageAvailable()) {
      return;
    }

    try {
      const storageKey = this.getStorageKey(flowId);
      this.backend().removeItem(storageKey);
    } catch (error) {
      console.warn('Failed to clear session from localStorage:', error);
    }
  }

  /**
   * A session limit that the config names applies to a stored session too, counted from its start.
   * The limit can come after the session exists: an embed code with a public key gets it with the
   * live look, after the widget started.
   */
  private static applyConfiguredExpiry(session: StoredSession, config: SessionConfig): void {
    if (config.expiryHours === undefined) {
      return;
    }
    const expiryHours = this.resolveHours(config.expiryHours, this.DEFAULT_EXPIRY_HOURS);
    session.expiresAt = expiryHours > 0 ? session.createdAt + (expiryHours * this.HOUR_MS) : 0;
  }

  /**
   * Get or create session - main entry point
   */
  static getOrCreateSession(
    flowId: string,
    providedSessionId?: string,
    config: SessionConfig = {}
  ): { sessionId: string; messages: ChatMessageType[]; isNewSession: boolean } {

    // If session ID is explicitly provided, create new session with that ID
    if (providedSessionId) {
      const session = this.createSession(flowId, providedSessionId, config);
      return {
        sessionId: session.sessionId,
        messages: [],
        isNewSession: true
      };
    }

    // Try to get existing session
    const existingSession = this.getStoredSession(flowId);
    if (existingSession) {
      this.applyConfiguredExpiry(existingSession, config);
    }

    if (existingSession && !this.isSessionExpired(existingSession, config)) {
      // Update last active time
      existingSession.lastActiveAt = Date.now();
      this.saveSession(existingSession);

      return {
        sessionId: existingSession.sessionId,
        messages: existingSession.messages,
        isNewSession: false
      };
    }

    // Create new session (cleanup old one if it exists)
    if (existingSession) {
      this.clearSession(flowId);
    }

    const newSession = this.createSession(flowId, undefined, config);
    return {
      sessionId: newSession.sessionId,
      messages: [],
      isNewSession: true
    };
  }

  /**
   * Cleanup expired sessions (maintenance function)
   */
  static cleanupExpiredSessions(config: SessionConfig = {}): void {
    if (!this.isStorageAvailable()) {
      return;
    }

    try {
      const keysToRemove: string[] = [];

      const store = this.backend();
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key && key.startsWith(this.STORAGE_PREFIX)) {
          const stored = store.getItem(key);
          if (stored) {
            try {
              const session = JSON.parse(stored) as StoredSession;
              if (this.isSessionExpired(session, config)) {
                keysToRemove.push(key);
              }
            } catch {
              // Invalid data, mark for removal
              keysToRemove.push(key);
            }
          }
        }
      }

      keysToRemove.forEach(key => store.removeItem(key));
    } catch (error) {
      console.warn('Failed to cleanup expired sessions:', error);
    }
  }
}

// Cookieless mode (`cookieless="true"`): the sessions live in this map for the page's life, under the
// same keys as in localStorage. A reload starts a new chat.
const memorySessions = new Map<string, string>();

const memoryBackend: SessionBackend = {
  getItem: (key) => memorySessions.get(key) ?? null,
  setItem: (key, value) => {
    memorySessions.set(key, String(value));
  },
  removeItem: (key) => {
    memorySessions.delete(key);
  },
  key: (index) => Array.from(memorySessions.keys())[index] ?? null,
  get length() {
    return memorySessions.size;
  },
};

/** The same API as `SessionStorage`, without any browser storage. */
export class MemorySessionStorage extends SessionStorage {
  protected static backend(): SessionBackend {
    return memoryBackend;
  }
}

/** The session store of a widget: in memory in cookieless mode, else localStorage. */
export function sessionStore(cookieless?: boolean): typeof SessionStorage {
  return cookieless ? MemorySessionStorage : SessionStorage;
}

/** Tests only: forget the sessions kept in memory. */
export function resetMemorySessionsForTests(): void {
  memorySessions.clear();
}
