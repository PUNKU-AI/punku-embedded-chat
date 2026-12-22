import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ChatTrigger from "./chatTrigger";
import ChatWindow from "./chatWindow";
import { ChatMessageType, LoadingMessages } from "../types/chatWidget";
import { SessionConfig, sessionStore } from "../utils/sessionStorage";
import { ClosedWidgetHintStorage } from "../utils/closedWidgetHintStorage";
import { Language, toLanguage, translations } from "../translations";
import { chooseLanguage, safeAreaGap, subscribeVisualViewport, ViewportEdge, VisualViewportBox, watchPageZoom } from "./utils";
import type { PunkuChatErrorDetail } from "./clientErrors";
import BookingkitCheckoutModal from "./components/BookingkitCheckoutModal";
import { getBookingkitCheckoutUrl, openNativeBookingkitCheckout } from "./bookingkitCheckout";
import { installNitroLinkRecovery } from "./nitroLinkRecovery";
import { ClosedWidgetHintLayout, layoutClosedWidgetHint } from "./closedWidgetHintLayout";
import { useHeaderIconOverride } from "./headerIconOverrides";
import { guardHintColors } from "./controlColors";
import { belowBlockingDialog, usePageDialogs } from "./pageDialogs";
import { HOST_TOGGLE_SELECTOR, isVisitorAction, watchVisitorInput } from "./visitorAction";
import { useWindowCoversTrigger } from "./windowCover";
import { observeClosedWidgetHintVisibility } from "./closedWidgetHintVisibility";
import { getScaledFrameStyle, trackScaledFrame, useScaledPage } from "./scaledPage";
import type { AnchorMetrics } from "./anchoredChatWindow";
import {
  DEFAULT_TRIGGER_SIZE,
  VIEWPORT_MARGIN,
  getAnchoredChatWindowPlacement,
  isTabletLayout,
  isTriggerOnLeftSide,
  useAnchorMetrics,
} from "./anchoredChatWindow";

type ProgrammaticMessage = {
  id: number;
  message: string;
};

type TriggerPosition = {
  x: number;
  y: number;
  zIndex?: number;
};

const CLOSED_HINT_TOP_EDGE_THRESHOLD = DEFAULT_TRIGGER_SIZE + VIEWPORT_MARGIN;
// Distance of a top-left or top-right trigger from the top edge.
const CORNER_TOP_OFFSET = 20;
export const DEFAULT_HOST_URL = "https://app.punku.ai";
// Above floating WhatsApp buttons (99999999 and lower). Below the banners of
// large cookie consent tools (Cookiebot 2147483631, Usercentrics 2147483640,
// OneTrust 2147483645), so the trigger cannot cover their buttons. A modal or
// consent dialog with a lower value, such as Borlabs Cookie (999999), makes
// the widget step below it while it is visible (pageDialogs.ts).
export const DEFAULT_Z_INDEX = 2147483000;
export const MAX_Z_INDEX = 2147483647;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && isFinite(value);

// The host page element that has the focus, or null: none, or the widget has it.
// Inside a page component (an open shadow root), the control itself, not the component.
const focusedPageElement = (widgetRoot: HTMLElement | null): HTMLElement | null => {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  if (!(focused instanceof HTMLElement) || focused === document.body || focused === document.documentElement) {
    return null;
  }
  const rootNode = widgetRoot?.getRootNode();
  const host = typeof ShadowRoot !== "undefined" && rootNode instanceof ShadowRoot ? rootNode.host : null;
  return focused === host || widgetRoot?.contains(focused) ? null : focused;
};

// CSS ignores a fractional z-index and an exponent such as 1e+21. The root
// would then fall back to auto. A negative value paints the widget below the
// page content, which can hide the trigger, so 0 is the minimum.
const normalizeZIndex = (value: unknown): number | undefined =>
  isFiniteNumber(value) ? Math.min(Math.max(Math.round(value), 0), MAX_Z_INDEX) : undefined;

const getZIndex = (value: number | undefined) => normalizeZIndex(value) ?? DEFAULT_Z_INDEX;

const normalizeTriggerPosition = (position: unknown): TriggerPosition | null => {
  if (!position || typeof position !== "object") {
    return null;
  }

  const { x, y, zIndex } = position as {
    x?: unknown;
    y?: unknown;
    zIndex?: unknown;
  };

  if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
    return null;
  }

  const normalizedZIndex = normalizeZIndex(zIndex);
  return {
    x,
    y,
    ...(normalizedZIndex !== undefined ? { zIndex: normalizedZIndex } : {}),
  };
};

const getAnchoredChatWindowStyle = (
  triggerPosition: TriggerPosition,
  { viewport, triggerSize }: AnchorMetrics,
  chatWindowWidth?: number,
  chatWindowHeight?: number
): React.CSSProperties => {
  const placement = getAnchoredChatWindowPlacement(
    { ...triggerPosition, ...triggerSize },
    viewport,
    chatWindowWidth,
    chatWindowHeight
  );

  return {
    top: `${placement.top}px`,
    left: `${placement.left}px`,
    bottom: "",
    right: "",
    // The tablet rules in chatWindow/index.tsx read the size from here.
    ...(isTabletLayout(viewport)
      ? {
          "--cl-anchored-window-width": `${placement.width}px`,
          "--cl-anchored-window-height": `${placement.height}px`,
        }
      : {}),
    zIndex: typeof triggerPosition.zIndex === "number"
      ? Math.min(triggerPosition.zIndex + 1, MAX_Z_INDEX)
      : 9999,
  } as React.CSSProperties;
};

type CornerOffsets = { top: number; right: number; bottom: number; left: number };

/*
 * The distances of a fixed box from the layout viewport edges, as the
 * browser resolves its insets, so with the safe areas. `fallback` gives an
 * edge that does not resolve to px, as in jsdom.
 */
export const readCornerOffsets = (element: HTMLElement, fallback: CornerOffsets): CornerOffsets => {
  const style = getComputedStyle(element);
  const read = (value: string, otherwise: number) => (/^-?[\d.]+px$/.test(value) ? parseFloat(value) : otherwise);
  return {
    top: read(style.top, fallback.top),
    right: read(style.right, fallback.right),
    bottom: read(style.bottom, fallback.bottom),
    left: read(style.left, fallback.left),
  };
};

/*
 * The shift from a box at a layout viewport corner to the same corner of the
 * visible part of the page. `box` is the unshifted box. `offsets` are its
 * distances from the layout viewport edges, so they give those edges.
 */
export const getVisibleCornerShift = (
  box: Pick<DOMRect, "top" | "right" | "bottom" | "left">,
  screen: VisualViewportBox,
  corner: string,
  offsets: CornerOffsets
) => ({
  x: corner.endsWith("-left")
    ? screen.offsetLeft - (box.left - offsets.left)
    : screen.offsetLeft + screen.width - (box.right + offsets.right),
  y: corner.startsWith("top-")
    ? screen.offsetTop - (box.top - offsets.top)
    : screen.offsetTop + screen.height - (box.bottom + offsets.bottom),
});

export default function ChatWidget({
  api_key,
  publishable_key,
  output_type = "chat",
  input_type = "chat",
  output_component,
  chat_trigger_style,
  host_url = DEFAULT_HOST_URL,
  flow_id,
  tweaks,
  send_icon_style,
  bot_message_style,
  user_message_style,
  chat_window_style,
  mobile_chat_window_style,
  height,
  width,
  error_message_style,
  send_button_style,
  online,
  online_message,
  branding,
  offline_message,
  window_title,
  chat_position,
  placeholder,
  input_style,
  placeholder_sending,
  loading_messages,
  ai_notice_text,
  unavailable_contact_email,
  show_ai_notice,
  checkout_card_venue,
  input_container_style,
  additional_headers,
  session_id,
  start_open = false,
  theme = "default",
  welcome_message,
  suggestions,
  show_feedback = false,
  header_icon,
  header_icon_name,
  trigger_icon,
  button_color,
  button_text_color,
  background_color,
  bot_message_color,
  user_message_color,
  bot_message_text_color,
  user_message_text_color,
  widget_id = "punku-chat-widget",
  ttl_hours,
  idle_expiration_hours,
  default_language,
  link_color,
  bottom_offset,
  top_offset,
  left_offset,
  right_offset,
  closed_widget_hint_text: closedWidgetHintTextProp,
  show_closed_widget_hint = false,
  show_close_button_on_desktop = false,
  closed_widget_hint_auto_hide_ms,
  closed_widget_hint_show_once = true,
  closed_widget_hint_position = "left",
  closed_widget_hint_background_color,
  closed_widget_hint_text_color,
  on_client_error,
  client_error_report_url,
  enable_client_error_reporting = true,
  enable_trigger_relocation = true,
  z_index,
  cookieless = false,
}: {
  api_key?: string;
  /** The public key of the embed code. The widget trades it for a visitor token. */
  publishable_key?: string;
  input_value: string,
  output_type: string,
  input_type: string,
  output_component?: string;
  send_icon_style?: React.CSSProperties;
  chat_position?: string;
  chat_trigger_style?: React.CSSProperties;
  bot_message_style?: React.CSSProperties;
  user_message_style?: React.CSSProperties;
  chat_window_style?: React.CSSProperties;
  /** The place and size of the open window on phones (640 px wide or less). */
  mobile_chat_window_style?: React.CSSProperties;
  online?: boolean;
  online_message?: string;
  branding?: "punku-ai" | "punku-ai-bookingkit";
  offline_message?: string;
  height?: number;
  width?: number;
  window_title?: string;
  error_message_style?: React.CSSProperties;
  send_button_style?: React.CSSProperties;
  placeholder_sending?: string;
  loading_messages?: LoadingMessages;
  /** Replaces the AI notice under the input (EU AI Act, Article 50). */
  ai_notice_text?: string;
  /** Public contact shown when the assistant has no usable credits. */
  unavailable_contact_email?: string;
  /** false hides the AI notice, for sites that show it elsewhere. */
  show_ai_notice?: boolean;
  /** The second line of each checkout card, for example the name of the venue. */
  checkout_card_venue?: string;
  placeholder?: string;
  input_style?: React.CSSProperties;
  input_container_style?: React.CSSProperties;
  host_url?: string;
  flow_id: string;
  tweaks?: { [key: string]: any };
  additional_headers?: { [key: string]: string };
  session_id?: string;
  start_open?: boolean;
  theme?: "default" | "dark" | "ocean" | "aurora" | "punku-ai-bookingkit" | "swarovski";
  welcome_message?: string;
  /** Up to four questions under the welcome message; a tap sends one. */
  suggestions?: string[];
  show_feedback?: boolean;
  header_icon?: string;
  header_icon_name?: string;
  trigger_icon?: string;
  button_color?: string;
  button_text_color?: string;
  background_color?: string;
  bot_message_color?: string;
  user_message_color?: string;
  bot_message_text_color?: string;
  user_message_text_color?: string;
  widget_id?: string;
  ttl_hours?: number;
  idle_expiration_hours?: number;
  default_language?: string;
  link_color?: string;
  bottom_offset?: number;
  top_offset?: number;
  left_offset?: number;
  right_offset?: number;
  closed_widget_hint_text?: string;
  show_closed_widget_hint?: boolean;
  show_close_button_on_desktop?: boolean;
  closed_widget_hint_auto_hide_ms?: number;
  closed_widget_hint_show_once?: boolean;
  closed_widget_hint_position?: "left" | "top" | "bottom";
  closed_widget_hint_background_color?: string;
  closed_widget_hint_text_color?: string;
  on_client_error?: (detail: PunkuChatErrorDetail) => void;
  client_error_report_url?: string;
  enable_client_error_reporting?: boolean;
  enable_trigger_relocation?: boolean;
  z_index?: number;
  /** `cookieless="true"`: no localStorage, sessionStorage, cookies or IndexedDB. A chat lasts until the page reloads. */
  cookieless?: boolean;
}) {
  // Initialize session with persistence
  const sessionConfig: SessionConfig = useMemo(() => ({
    expiryHours: ttl_hours,
    idleExpiryHours: idle_expiration_hours
  }), [ttl_hours, idle_expiration_hours]);

  // The session store is chosen at mount: localStorage, or memory in cookieless mode.
  const [store] = useState(() => sessionStore(cookieless));
  // Run once at mount. A call in the render body writes to the store on each
  // render, and with a session_id prop it resets the stored history each time.
  // flow_id and session_id are read at mount only.
  const [sessionData] = useState(() =>
    store.getOrCreateSession(flow_id, session_id, sessionConfig)
  );

  const { headerIcon, onImageError: onHeaderIconError } = useHeaderIconOverride({
    headerIcon: header_icon,
    hostUrl: host_url,
    flowId: flow_id,
  });
  const [open, setOpen] = useState(start_open);
  const [checkout, setCheckout] = useState<{ url: string; opener: HTMLAnchorElement } | null>(null);
  const checkoutUrl = checkout?.url ?? null;
  const closeCheckout = useCallback(() => setCheckout(null), []);
  const openCheckout = useCallback((url: string, opener: HTMLAnchorElement): boolean => {
    if (!getBookingkitCheckoutUrl(url)) return false;
    if (openNativeBookingkitCheckout(url)) return true;
    if (typeof HTMLDialogElement === "undefined" ||
        typeof HTMLDialogElement.prototype.showModal !== "function") return false;
    setCheckout({ url, opener });
    return true;
  }, []);
  // A page load ends every stream: an answer saved while it streamed is
  // complete now, so its checkout card can show (AnswerParagraph).
  const [messages, setMessages] = useState<ChatMessageType[]>(() =>
    sessionData.messages.map((message) => (message.streaming ? { ...message, streaming: false } : message))
  );
  const [isClearing, setIsClearing] = useState(false);
  const [isRefreshingSession, setIsRefreshingSession] = useState(false);
  const [showClosedWidgetHint, setShowClosedWidgetHint] = useState(false);
  const closedHintExposureRef = useRef<{
    flowId: string;
    // The site's own text; null for the default text, which follows the language.
    text: string | null;
    autoHideMs: number | undefined;
    showOnce: boolean;
    expiresAt: number | null;
  } | null>(null);
  const [programmaticMessage, setProgrammaticMessage] = useState<ProgrammaticMessage | null>(null);
  const [triggerPositionOverride, setTriggerPositionOverride] = useState<TriggerPosition | null>(null);

  // default_language, else the page or browser language (utils.ts).
  const [currentLanguage, setCurrentLanguage] = useState<Language>(() => chooseLanguage(default_language, theme));
  // Without a site text, the hint speaks the chat's language. An empty text
  // turns the hint off.
  const closed_widget_hint_text =
    closedWidgetHintTextProp ?? (translations[currentLanguage] || translations.en).closedHint;
  // Follow a page that sets or changes <html lang> after the widget starts,
  // such as a language switch in a single-page app.
  useEffect(() => {
    const update = () => setCurrentLanguage(chooseLanguage(default_language, theme));
    update();
    if (toLanguage(default_language)) return;
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    return () => observer.disconnect();
  }, [default_language, theme]);
  const sessionId = useRef(sessionData.sessionId);
  const programmaticMessageId = useRef(0);
  const widgetRootRef = useRef<HTMLDivElement>(null);
  const closedWidgetHintRef = useRef<HTMLDivElement>(null);
  const triggerAnchorRef = useRef<HTMLDivElement>(null);
  const [closedHintLayout, setClosedHintLayout] = useState<ClosedWidgetHintLayout | null>(null);

  useEffect(() => installNitroLinkRecovery(widgetRootRef.current), []);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef(open);
  const triggerPositionRef = useRef(triggerPositionOverride);
  openRef.current = open;
  triggerPositionRef.current = triggerPositionOverride;
  function updateLastMessage(message: ChatMessageType) {
    setMessages((prev) => {
      prev[prev.length - 1] = message;
      return [...prev];
    });
  }
  function addMessage(message: ChatMessageType) {
    setMessages((prev) => [...prev, message]);
  }
  // Try again removes the error message before it sends the visitor's text again.
  function removeLastMessage() {
    setMessages((prev) => prev.slice(0, -1));
  }

  // Inject Euclid font into document.head for Shadow DOM compatibility
  useEffect(() => {
    const FONT_STYLE_ID = 'punku-euclid-font';
    if (document.getElementById(FONT_STYLE_ID)) return;

    // Extract @font-face rules from styles and inject into document head
    const fontFaceRegex = /@font-face\s*\{[^}]+\}/g;
    const fontFaces = styles.match(fontFaceRegex);

    if (fontFaces && fontFaces.length > 0) {
      const fontStyle = document.createElement('style');
      fontStyle.id = FONT_STYLE_ID;
      fontStyle.textContent = fontFaces.join('\n');
      document.head.appendChild(fontStyle);
    }
  }, []);
  // Auto-save messages to localStorage whenever they change
  useEffect(() => {
    // Don't auto-save if we're in the middle of clearing a session
    if (!isClearing && messages.length > 0) {
      store.updateMessages(flow_id, messages);
    }
  }, [messages, flow_id, isClearing, store]);

  useEffect(() => {
    const trigger = triggerRef.current;
    if (open || !show_closed_widget_hint || !closed_widget_hint_text.trim() || !trigger) {
      closedHintExposureRef.current = null;
      setShowClosedWidgetHint(false);
      return;
    }

    // A new site text is a new hint. The default text in a new page language is not.
    const hintSource = closedWidgetHintTextProp ?? null;
    const previousExposure = closedHintExposureRef.current;
    if (previousExposure && (previousExposure.flowId !== flow_id || previousExposure.text !== hintSource ||
        previousExposure.autoHideMs !== closed_widget_hint_auto_hide_ms || previousExposure.showOnce !== closed_widget_hint_show_once)) {
      closedHintExposureRef.current = null;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const stopWatching = observeClosedWidgetHintVisibility(trigger, (visible) => {
      if (!visible) {
        setShowClosedWidgetHint(false);
        return;
      }

      let exposure = closedHintExposureRef.current;
      if (!exposure) {
        // Hidden responsive embeds must check again when they become visible.
        if (closed_widget_hint_show_once && ClosedWidgetHintStorage.hasBeenShown(flow_id, cookieless)) {
          setShowClosedWidgetHint(false);
          return;
        }
        exposure = {
          flowId: flow_id,
          text: hintSource,
          autoHideMs: closed_widget_hint_auto_hide_ms,
          showOnce: closed_widget_hint_show_once,
          expiresAt: typeof closed_widget_hint_auto_hide_ms === "number" && closed_widget_hint_auto_hide_ms > 0
            ? Date.now() + closed_widget_hint_auto_hide_ms : null,
        };
        closedHintExposureRef.current = exposure;
        if (closed_widget_hint_show_once) ClosedWidgetHintStorage.markShown(flow_id, cookieless);
      }

      // Keep the original deadline through observer updates and StrictMode replay.
      const remaining = exposure.expiresAt === null ? null : exposure.expiresAt - Date.now();
      setShowClosedWidgetHint(remaining === null || remaining > 0);
      if (timeout === undefined && remaining !== null && remaining > 0) {
        timeout = setTimeout(() => setShowClosedWidgetHint(false), remaining);
      }
    });
    return () => {
      stopWatching();
      if (timeout !== undefined) clearTimeout(timeout);
    };
  }, [open, closed_widget_hint_text, closedWidgetHintTextProp, show_closed_widget_hint, closed_widget_hint_auto_hide_ms, closed_widget_hint_show_once, flow_id, cookieless]);

  // Function to start a new session
  const startNewSession = useCallback(() => {
    // Set refreshing flag to show loading message
    setIsRefreshingSession(true);

    // Set clearing flag to prevent auto-save during session clearing
    setIsClearing(true);

    // Clear current session
    store.clearSession(flow_id);

    // Create new session
    const newSessionData = store.getOrCreateSession(flow_id, undefined, sessionConfig);

    // Update component state
    sessionId.current = newSessionData.sessionId;
    setMessages([]);

    // Clear the clearing and refreshing flags after state is updated
    // Use setTimeout to ensure state updates have processed
    setTimeout(() => {
      setIsClearing(false);
      setIsRefreshingSession(false);
    }, 500); // Show loading message for at least 500ms for better UX
  }, [flow_id, sessionConfig, store]);

  // Function to validate if current session is still valid
  const validateSession = useCallback((): boolean => {
    const storedSession = store.getStoredSession(flow_id);
    if (!storedSession) {
      return false; // No session found
    }

    // Check if session is expired
    return !store.isSessionExpired(storedSession, sessionConfig);
  }, [flow_id, sessionConfig, store]);

  const setOpenWithSessionValidation = useCallback((isOpen: boolean) => {
    const isValid = validateSession();
    if (!isValid) {
      startNewSession();
    }
    setOpen(isOpen);
  }, [startNewSession, validateSession]);

  const queueProgrammaticMessage = useCallback((message: unknown) => {
    if (typeof message !== "string" || message.trim() === "") {
      return;
    }

    programmaticMessageId.current += 1;
    setProgrammaticMessage({
      id: programmaticMessageId.current,
      message,
    });
  }, []);

  // The host page control that opened the chat: it gets the focus back when
  // the chat closes from inside (ChatWindow). None for the launcher.
  const openerRef = useRef<HTMLElement | null>(null);
  // True when a visitor action opened the chat: the launcher, or api.open()
  // in the handler of the visitor's click, tap or key press, or a moment
  // after a click on a control that has gone since, such as the button of a
  // page notice. Only then does the window take the focus as it opens
  // (ChatWindow). start_open and a timer are no visitor action
  // (visitorAction.ts).
  const openedByVisitorRef = useRef(false);
  useEffect(() => watchVisitorInput(), []);
  // A zoom that a rotation leaves is not the visitor's: the open window then
  // fits the visible area. The widget watches for it also while it is closed.
  useEffect(() => watchPageZoom(), []);

  const openWidget = useCallback((userMessage?: string) => {
    if (!openRef.current) {
      openerRef.current = focusedPageElement(widgetRootRef.current);
      // A page field that has the focus keeps it after a later open.
      openedByVisitorRef.current = isVisitorAction(openerRef.current);
    }
    setOpenWithSessionValidation(true);
    queueProgrammaticMessage(userMessage);
  }, [queueProgrammaticMessage, setOpenWithSessionValidation]);

  // A chat that the launcher opens or closes gives the focus back to the launcher.
  const toggleFromLauncher = useCallback((isOpen: boolean) => {
    openerRef.current = null;
    openedByVisitorRef.current = true;
    setOpenWithSessionValidation(isOpen);
  }, [setOpenWithSessionValidation]);

  const closeWidget = useCallback(() => setOpen(false), []);

  // ChatWindow puts a function here while its dialog is open (Escape).
  const dismissWindowDialogRef = useRef<(() => boolean) | null>(null);

  const setTriggerPosition = useCallback((position: unknown): boolean => {
    if (position === null || typeof position === "undefined") {
      setTriggerPositionOverride(null);
      return true;
    }

    const nextPosition = normalizeTriggerPosition(position);
    if (!nextPosition) {
      return false;
    }

    setTriggerPositionOverride(nextPosition);
    return true;
  }, []);

  const resetTriggerPosition = useCallback(() => {
    setTriggerPositionOverride(null);
  }, []);

  useEffect(() => {
    if (!open || checkoutUrl) return;

    const handlePointerDown = (event: PointerEvent) => {
      const root = widgetRootRef.current;
      if (!root) return;

      const target = event.target as Node | null;
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      const rootNode = root.getRootNode();
      const shadowHost =
        typeof ShadowRoot !== "undefined" && rootNode instanceof ShadowRoot
          ? rootNode.host
          : null;

      const clickedInside =
        (target && root.contains(target)) ||
        path.includes(root) ||
        (shadowHost !== null && path.includes(shadowHost));

      // Else the press closes the widget, and the click that follows opens it again.
      const clickedHostToggle = path.some(
        (node) => node instanceof Element && node.matches(HOST_TOGGLE_SELECTOR),
      );

      if (!clickedInside && !clickedHostToggle) {
        closeWidget();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // An open dialog in the window closes first; the next Escape closes the chat.
        if (dismissWindowDialogRef.current?.()) return;
        closeWidget();
      }
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [closeWidget, open, checkoutUrl]);

  const handleProgrammaticMessageHandled = useCallback((id: number) => {
    setProgrammaticMessage((current) => (
      current?.id === id ? null : current
    ));
  }, []);

  // Expose widget control methods globally
  useEffect(() => {
    const globalWidgetId = widget_id || "punku-chat-widget";

    // Create global API object
    const widgetApi = {
      open: openWidget,
      close: closeWidget,
      isOpen: () => openRef.current,
    };
    (window as any)[`${globalWidgetId}_api`] = widgetApi;

    let triggerApi: any;
    let previousPunkuTrigger: unknown;

    if (enable_trigger_relocation) {
      triggerApi = {
        setPosition: setTriggerPosition,
        resetPosition: resetTriggerPosition,
      };

      Object.defineProperty(triggerApi, "position", {
        configurable: true,
        enumerable: true,
        get: () => triggerPositionRef.current,
        set: (position: unknown) => {
          setTriggerPosition(position);
        },
      });

      Object.assign(widgetApi, {
        setTriggerPosition,
        resetTriggerPosition,
        trigger: triggerApi,
      });

      const existingPunkuGlobal = (window as any).punku;
      const punkuGlobal =
        existingPunkuGlobal && typeof existingPunkuGlobal === "object"
          ? existingPunkuGlobal
          : {};
      previousPunkuTrigger = punkuGlobal.trigger;

      punkuGlobal.trigger = triggerApi;
      (window as any).punku = punkuGlobal;
    }

    // Cleanup function
    return () => {
      if ((window as any)[`${globalWidgetId}_api`] === widgetApi) {
        delete (window as any)[`${globalWidgetId}_api`];
      }

      if (triggerApi && (window as any).punku?.trigger === triggerApi) {
        if (previousPunkuTrigger && previousPunkuTrigger !== triggerApi) {
          (window as any).punku.trigger = previousPunkuTrigger;
        } else {
          delete (window as any).punku.trigger;
        }
      }

      if ((window as any).punku && Object.keys((window as any).punku).length === 0) {
        delete (window as any).punku;
      }
    };
  }, [closeWidget, enable_trigger_relocation, openWidget, resetTriggerPosition, setTriggerPosition, widget_id]);

  const styles = `
/* Euclid Circular B Font - Embedded for Swarovski theme */
@font-face {
  font-family: 'Euclid Circular B';
  src: url(data:font/truetype;charset=utf-8;base64,AAEAAAAPAIAAAwBwRkZUTYSLZ7cAAgvAAAAAHEdERUYT9RZbAAEaJAAAAE5HUE9Tp+XSKgABMSQAANqaR1NVQig7PcIAARp0AAAWrk9TLzJqpXKoAAABeAAAAGBjbWFwgtKRBgAADOAAAAR2Z2FzcP//AAMAARocAAAACGdseWbl/il6AAAW4AAA5LRoZWFkEguEuwAAAPwAAAA2aGhlYQfuBdsAAAE0AAAAJGhtdHigDFc4AAAB2AAACwhsb2NhP/V/NgAAEVgAAAWIbWF4cAPIChYAAAFYAAAAIG5hbWWlK7EiAAD7lAAACH9wb3N0+c/uTgABBBQAABYHAAEAAAADAEJwTZ3ZXw889QALA+gAAAAA1z2Z7QAAAADXqabB/pr+/gVpA+gAAAAIAAIAAAAAAAAAAQAAA+j+9AAABYr+mv6bBWkAAQAAAAAAAAAAAAAAAAAAAsEAAQAAAsMKEwDDAAAAAAACAAAAAQABAAAAQAAAAAAAAAADAkwBLAAFAAACvAKKAAAAjAK8AooAAAHdAEkBEwAAAgsDBAAAAAAAAKAAAn9QAAA7AAAAIAAAAABTd1R5AEAAIP7/Atz+9AAAA+gBDCAAAJcAAAAAAfQCxgAAACAADAK2AGEAAAAAAU0AAAD1AAABCgBDAZYARQLlACICBQAuA+IAIQLhAEMAzABFAQwAMQELAB8BqAAqAfYAJwD4ABwBfQBEAPQAOAHxABYCbAA/ATgACgIpADICQgAvAmIAEQImACUCLAAlAfIAHAI2ADECLAAsAQoAQwEYAC4BnAAiAjYARwGcACQB9gAiAy8AMQLGAAgCdABjAvQAMALTAGMCKgBjAhAAYwL9ADAC/QBjARIAYwILABYCmABjAiMAYwN2AGMDGgBjAz4AMAJIAGMDRwAwAnQAYwIlACcCNwAQAtgAWgK2AAoDrgAYApYABwKdABECQgAhASoAYQHxABYBKgAZAaoANwIZADoAAP+jAnoALAJ6AFYCNwAsAnoALAJGAC0BYQARAncALQJKAFYA8gBEAPr/9AIWAFYA8gBWA3IAVgJKAFYCYgAsAnsAVgJ6ACwBZQBWAb8AJgFvABACQABOAhsACALvAA4CBgAHAhwACgHfACgBNAAfAQUAYQE0ABkBsABIAPUAAAD8ADwCUQAuAisANQKSAB8BBQBhAcsANgAA/1wDPQAvAakALgHOAC8BfQBEAz0ALwAA/2IBUgAvAWAAIgFtAB8AAP+jAmQAHwEIAEIAAP+YAOAADQGUAC0BzgAzAwgADQL9AA0DjAAfAekAJwLGAAgCxgAIAsYACALGAAgCxgAIAsYACAOK/+oC9AAwAioAYwIqAGMCKgBjAioAYwES//kBEgBjARL/5QES/+UC2AAeAxoAYwM+ADADPgAwAz4AMAM+ADADPgAwAfYAOQM+ADAC2ABaAtgAWgLYAFoC2ABaAp0AEQJSAGMCOQBWAnoALAJ6ACwCegAsAnoALAJ6ACwCegAsA4gAKgI3ACwCRgAtAkYALQJGAC0CRgAtAPL/2gDyAFYA8v/fAPL/3gJiACwCSgBWAmIALAJiACwCYgAsAmIALAJiACwCbgAyAkAATgJAAE4CQABOAkAATgIcAAoCegBWAhwACgLGAAgCegAsAsYACAJ6ACwCxgAIAnoALAL0ADACNwAsAvQAMAI3ACwC9AAwAjcALAL0ADACNwAsAtMAYwJ6ACwC2AAeAnoALAIqAGMCRgAtAioAYwJGAC0CKgBjAkYALQIqAGMCRgAtAioAYwJGAC0C/QAwAncALQL9ADACdwAtAv0AMAJ3AC0C/QAwAncALQL9AGMCSgBWAwUAHQJKAAwBEv/hAPL/0AES/+sA8v/bARL/7wDy/98BEgALAPL//AESAFMA8gBWAgsAFgD6/+YCmABjAhYAVgIjAGMA8gBWAiMAYwDyAD4CIwBjAPIAVgInAGMBeABWAjMAKQE2ACoDGgBjAkoAVgMaAGMCSgBWAxoAYwJKAFYDGgBjAkoAVgM+ADACYgAsAz4AMAJiACwDPgAwAmIALASIADAEBwAsAnQAYwFlAFYCdABjAWUAPwJ0AGMBZQA5AiUAJwG/ACYCJQAnAb8AJgIlACcBvwAmAiUAJwG/ACYCNwAQAW8AEAI3ABABbwAQAlEAHQF9ABkC2ABaAkAATgLYAFoCQABOAtgAWgJAAE4C2ABaAkAATgLYAFoCQABOAtgAWgJAAE4DrgAYAu8ADgKdABECHAAKAp0AEQJCACEB3wAoAkIAIQHfACgCQgAhAd8AKAMxACMCJQAnAb8AJgI3ABABbwAQAp0AEQIcAAoA+v/0AkQAKQDzACwA9gAyAAD/ZgAA/2YAAP9mAAD/ygAA/4cAAP+wAAD/VwAA/2ECKgBjAuUAEQH/AGMC8wAwAiQAJwESAGMBEv/uAgsAFgQDABUEFABjAu4AEQKYAGMCsgAoAukAYwLGAAgCbABjAnQAYwH/AGMC8QAiAioAYwO2//kCOgAXAxoAYwMaAGMCmABjAtUAFQN2AGMC/QBjAz4AMALqAGMCSABjAvQAMAI3ABACsgAoA1sALAKWAAcC9gBjAq0ALQPeAGMD+ABjAr0AEANBAGMCTABjAvMAHwQpAGMCcP/7AnoALAJ3AEICHQBWAZUAVgJpACICRgAtAvz//gHaAB4CXABWAlwAVgIDAFYCPQAVArIAVgJdAFYCYgAsAlIAVgJ7AFYCNwAsAbkAEQIdAAoC0gAsAgYABwJnAFYCGQAqAy4AVgNIAFYCOQASAroAVgHtAFYCNgAgAx8AVgIG//4CRgAtAkoADAGVAFYCNgAsAb8AJgDyAEQA8v/eAPr/9AMmABUDQwBWAkoADAIDAFYCHQAKAlkAVgK8ABwCIgATAz4AMAJiACwDAgALAk4ACAH/AGMBlQBWAg4AEwGjABIDzP/5AxD//gKtAGMCFgBWAxcAYwJ3AFYCnQARAh0ACQKcABECHQAJArUABwIgAAcCxwAtAjMAKgKtAGMCSgBWARIAYwDyAFYDMQAjAkYAKwMaAGMCXABWAz4AMAJiACwCsgAoAh0ACgOuABgC7wAOA64AGALvAA4DrgAYAu8ADgJ1AGMBEgBTAPIARAM+ADACYgAsAtgAWgJAAE4CnQARAhwACgJOAAAA9AAAAH0AAAAAAAACLgBEAi4ARADzACwA9gAyAPgAHAGfACwBogAyAaQAHAH3AB4CGQAvAakATAK4ADMFigAhASoALwEqADMAtP8+AQIAAAGGACgBhQAUAVwAGQFYABYBSgAbAWgAIQFYABsBhgAoAOAADQFgACIBbQAfAYUAFAFcABkBWAAWAUoAGwFoACEBWAAbA4sAIwJRADMCXQAjAmYANARcAGMDPQAvA04AIwL3AA0C9QANBAMADQMKAA0DgQAiAvkADQNwACIDfQAfA5UAFALGAA0DOQAZAwUADQOJAB8DeAAZAy4AGwGdAA0DNgAsAsMALwM2ADoCwAAuAt8AaQLfAC4C2QAxAtkAYANQACwDUABUA10ALgNdAF8CNABGAAD/ZgAA/2YCtwARAlMAEQJTABEDqQARA6kAEQAAAAAAAAAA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A74D4APyBAYEFgRMBKQEwATsBRYFMgVKBV4FhgWeBaoFxgXgBfAGDAYiBkQGZAaUBrgG8AcCBx4HMgdOB2oHggeYB6oHugfMB94H6gf4CCAISAhwCJgIxAjkCRoJOAlUCXoJkgmeCdAJ7goMCjIKWgp0CqgKygrqCvwLGgsyC0YLXAuOC5wLzgvkC+QMAAw4DGwMkAykDPgNGg1aDX4NmA2kDeAN7g4MDkIOeg6IDqAOsg7WDuYPBA8eD0gPkA/iEBoQPBBeEIQQuhDwESYRTBGUEbIR0BHyEiQSOBJMEmISihKsEt4TBhMwE1wTmhPYE/IUHhRAFGQUihTCFOAVAhU4FWYVlBXEFgYWSBaKFuIXKBdaF4wXwhgIGBwYMBhGGGoYmhjUGPgZHBlEGXwZtBncGgIaKBpQGooapBrMGvobHBtKG3QbsBveHB4cThx8HLAc4h0aHVAdgh20HdoeCh4sHlweeh6sHtIfEB82H3Afnh/iIAIgNiBoIKYg3iEmIVwhoCHYIh4iQCJoIoYirCLUIvwjECMkI0AjYCOCI7Yj0CPcJAAkIiROJHgkjiSiJMIk4CT2JQolKCVCJVolbiWMJbIl2iYKJiomUiZ2JqAmyCbsJx4nUCeAJ6on3CggKEoobCigKMwo+CkcKVwpmCnaKhgqbirAKwIrQCtiK5QrrivWK+4sFixOLIgsrCzSLP4tMC1oLaItzC34LiouYC6GLqwuzC7qLxwvOi9YL3wvoC/AL+AwDjBWMJwwvjDwMQ4xKDFAMWoxgjGaMaoxujHUMegyCjIoMkoyXjKQMsAy2DMGMz4zSjNuM4ozvDPoNAo0LDRcNHI0jjS0NOA08DUWNS41VjWONaQ1yDXiNgA2HDY0NlY2ajaKNrQ2xjbmNx43OjdSN3I3ijeoN8o38DgOODw4ajiSOLo46jkWOSY5Sjl2OZY5yDneOgY6Hjo8OlY6bDqKOpw6wjrqOvw7HjtWO247hjukO7o71jv2PBw8OjxmPJA8sjz4PSo9QD1sPaA9vD3gPgY+Nj5cPoI+oD7UPuo/Ej86P3A/lD+yP9A/5j/8QBRAKkBaQIJApEDCQOJBAEEYQS5BTEFoQY5BrkHWQfxCHEI6QkZCUkKAQqxCyELkQwxDMENYQ4BDokPGQ+hEDERCRHpEnkS4ROJFEkU+RWhFlEWyRcxFzEXMRcxFzEXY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B3oHggeKB5IHmgeiB6oHsge6B8IHygfSB9oH4gfqB/IH+ggCCAoIEggaCCIIKggyCDoIQghKCFIIWghiCGoIcgh6CIIIigiSCJoIogiqCLIIugjCCMoI0gjaCOII6gjyCPoJAgkKCRIJGgkiCSoJMgk6CUIJSglSCVoJYglqCXIJegmCCYoJkgmaCaIJqgmyCboJwgnKCdIJ2gniCeoJ8gn6CgIKCgoSAAATNwc3ARMHJDIVNDciNDIUIxYXNDIUIxYVFCMWFzQyFCMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGBzIUIjUGBzIUIjQzJjU0MhU0MyY0NyI0MhU0NyI0MzIXNDciNDMyFzQ3IjQzMhc0NyI0MhU0NyI0MhU0NyI1NDciNDIVNDciNDMyFzQ3IjQzMhc0NyI0MhU0NyI0MhU0NyI1NDciNDMyFzQ3IjQyFTQ3IjQyFTQ3IjQyFTQ3IjQyFTQ3IjU0NyI0MhU0NyI0MzIXNDciNDIVNDciNDIVNDciNDIVNDciNDIVNDciNTQ3IjQyFTQ3IjQzMhc0NyI0MhU0NyI0MzIXNDciNDMyFzQ3IjU0NyI0MhU0NyI0MhU0NyI0MhU0NyI0MhU0NyI0MhU0NyI1NDciNDIVNDciNDMyFzQ3IjQzMhc0NyI0MzIXNDciNDIVNDciNDMyFzQ3IjU0NyInMhc0NyI1NDciNDIUIxYXNDIUIxYXNDIUIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIxYVFCI1BiMWFRQiNQYjFhUUIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIxYVFCI1BiMWFRQjFhUUIjUGIyI1BiMiNQYjIjQzMhc0NyI1NDciNDMyFzQ3IjU0NyI0MhU0NyI1NDciNDMyFzQ3IjU0NyI0MhU0NyI1NDciNDMyFzQ3IjU0NyI0MhU0NyI0MzIXNDciNTQ3IjQzMhc0NyI1NDciNDMyFzQ3IjU0NyI0MhU0NyI1NDciNAIyFCI1BiMWFRQjFhUUIjUGIyI1BiMiNQYjIjUGIyI1BiMiNQYjIjUGIyI1BiMWFRQiNQYjIjUGIyI1BiMiNQYjIjUGIyI1BiMiNQYjIjUGIyI1NDciNQYjIjU0NyI0MhU0MhU0MzIXNDIVNDMyFzQyFTQyFTQyFTQyFTQyFTQ3IjQzMhc0MhU0MzIXNDIVNDIVNDMyFzQzMhc0MzIXAwYjFhU0NyI3BiMWFTQ3IjcGIxYVNDciNwYjFhc0NyI1BiMWFzQ3IjMiNQYjFhc0NwYjFhc0NyIjIjUGIxYXNDcGIxYVNDciJwYjFhc0NyI3BiMWFTQ3IjcGIxYVNDciNwYjFhc0NyI3BiMWFzQ3IicGIxYVNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciNwYjFhc0NyInBiMWFzQ3IicGIxYVNDciJwYjFhc0NyInBiMWFzQ3IgcGIxYXNDciJwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciJwYjFhc0NyInBiMWFTQ3IicGIxYVNDciJwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciJwYjFhc0NyIHBiMWFTQ3IicGIxYVNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFTQ3IicGIxYVNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciJQYjFhU0NyIHBiMWFTQ3IiMiNQYjFhU0NwYjFhU0NyInBiMWFzQ3IjcGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciNQYjFhU0NyIXIjUGIxYXNDcGIxYVNDciIyI1BiMWFTQ3BiMWFTQ3IicGIxYVNDciIyI1BiMWFTQ3BiMWFzQ3IicGIxYVNDciJwYjFhc0NyI3BiMWFTQ3IicGIxYXNDciNwYjFhc0NyInBiMWFTQ3IjcGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IjUGIxYXNDciFyI1BiMWFTQ3BiMWFTQ3IiMiNQYjFhU0NwYjFhc0NyInBiMWFzQ3IiMiNQYjFhc0NwYjFhU0NyInBiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFzQ3IicGIxYVNDciNwYjFhU0NyInBiMWFzQ3IicGIxYVNDciJwYjFhc0NyInBiMWFzQ3IjcGIxYVNDciJwYjFhc0NyI3BiMWFzQ3IicGIxYVNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciNQYjFhU0NyIXBiMWFTQ3IicGIxYXNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYXNDciFyI1BiMWFzQ3BiMWFzQ3IiMiNQYjFhU0NwYjFhU0NyInBiMWFTQ3IiMiNQYjFhc0NwYjFhU0NyInBiMWFzQ3IicGIxYVNDciIyI1BiMWFTQ3BiMWFTQ3IicGIxYXNDciJwYjFhc0NyInBiMWFzQ3IicGIxYXNDciFwYjFhU0NyInBiMWFzQ3IjcGIxYXNDciJwYjFhc0NyInBiMWFTQ3IjcGIxYVNDciJwYjFhU0NyInBiMWFzQ3IjcGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IhciNQYjFhU0NwYjFhU0NyIjIjUGIxYXNDcGIxYVNDciJwYjFhc0NyIjIjUGIxYVNDcGIxYVNDciJwYjFhc0NyInBiMWFTQ3IiMiNQYjFhc0NwYjFhc0NyInBiMWFTQ3IicGIxYXNDciJwYjFhc0NyI3BiMWFzQ3IicGIxYXNDciJwYjFhU0NyInBiMWFzQ3IjcGIxYXNDciJwYjFhc0NyI3BiMWFTQ3IicGIxYVNDciJwYjFhc0NyIHIjUGIxYVNDciNQYjFhU0NwYjFhc0NyIHIjUGIxYVNDcGIxYXNDciIyI1BiMWFTQ3BiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFzQ3IjcGIxYVNDciJwYjFhU0NyI3BiMWFzQ3IicGIxYVNDciJwYjFhU0NyI3BiMWFzQ3IicGIxYVNDciNwYjFhU0NyInBiMWFTQ3IjciNQYjFhU0NwYjFhU0NyIHBiMWFzQ3IjUGIxYVNDciFyI1BiMWFzQ3IjUGIxYVNDcGIxYXNDciIyI1BiMWFTQ3BiMWFzQ3IicGIxYVNDciAQYjFhU0NyIBBiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFzQ3IgEiNQYjFhU0AQYjFhU0NyIBBiMWFTQ3IuqBg+n+YfLNAWsKBAQKBAMBCgQEBAMBCgQECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAQECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAQECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQEBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgQECgQEBAQKBAQFBAEEBAUEAQQEBQQBBAQKBAQKBAQEBAoEBAUEAQQEBQQBBAQKBAQKBAQEBAUEAQQECgQECgQECgQECgQEBAQKBAQFBAEEBAoEBAoEBAoEBAoEBAQECgQEBQQBBAQKBAQFBAEEBAUEAQQEBAQKBAQKBAQKBAQKBAQKBAQEBAoEBAUEAQQEBQQBBAQFBAEEBAoEBAUEAQQEBARfBAEEBAQECgQDAQoEAwEKBAQKAQMEBAQKAQMECgEDBAQECgEDBAQECgEDBAQECgEDBAoBAwQEBAoBAwQEBAoBAwQEBAoBAwQEBAoBAwQEBAoBBAUBBAUBBAUFBAEEBAQEBQQBBAQEBAoEBAQEBQQBBAQEBAoEBAQEBQQBBAQEBAoEBAUEAQQEBAQFBAEEBAQEBQQBBAQEBAoEBAQEUAoKAQMEBAQKAQQFAQQFAQQFAQQFAQQFAQQFAQQFAQMECgEEBQEEBQEEBQEEBQEEBQEEBQEEBQEEBQQEAQQFBAQKCgUEAQoFBAEKCgoKCgQEBQQBCgUEAQoKBQQBBQQBBQQBoAEDBAQECgEDBAQECgEDBAQECgEDAwEEBAEDAwEEBA4EAQMDAQoBAwMBBAQGBAEDAwEUAQMEBAQKAQMDAQQECgEDBAQECgEDBAQECgEDAwEEBEYBAwMBBAQKAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQoAQMDAQQECgEDAwEEBAoBAwQEBAoBAwMBBAQKAQMDAQQEKAEDAwEEBAoBAwQEBAoBAwQEBDIBAwQEBAoBAwMBBAQKAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQyAQMEBAQKAQMDAQQEMgEDBAQECgEDBAQECgEDBAQECgEDBAQECgEDBAQEKAEDBAQECgEDBAQECgEDBAQECgEDBAQECgEDBAQECgEDBAQEATYBAwQEBNIBAwQEBAYEAQMEFAEDBAQECgEDAwEEBBQBAwQEBAoBAwQEBBQBAwQEBAoBAwQEBBQBAwQEBAoBAwQEBAoBAwQEBAEDBAQEDgQBAwMBCgEDBAQEBgQBAwQUAQMEBAQKAQMEBAQGBAEDBB4BAwMBBAQKAQMEBAQKAQMDAQQEFAEDBAQECgEDAwEEBBQBAwMBBAQKAQMEBAQUAQMEBAQKAQMEBAQKAQMEBAQBAwMBBAQOBAEDBAoBAwQEBAYEAQMEFAEDAwEEBAoBAwMBBAQGBAEDAwEeAQMEBAQKAQMEBAQKAQMEBAQeAQMEBAQKAQMDAQQECgEDBAQEHgEDBAQECgEDAwEEBAoBAwQEBEYBAwMBBAQKAQMDAQQECgEDBAQECgEDAwEEBBQBAwMBBAQKAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQBAwQEBFABAwQEBAoBAwMBBAQKAQMEBAQKAQMEBAQKAQMDAQQEDgQBAwMBCgEDAwEEBAYEAQMEFAEDBAQECgEDBAQEBgQBAwMBHgEDBAQECgEDAwEEBAoBAwQEBAYEAQMEKAEDBAQECgEDAwEEBAoBAwMBBAQKAQMDAQQEUAEDAwEEBGQBAwQEBAoBAwMBBAQeAQMDAQQECgEDAwEEBAoBAwQEBBQBAwQEBAoBAwQEBAoBAwMBBAQUAQMEBAQKAQMEBAQKAQMEBAQOBAEDBAoBAwQEBAYEAQMDARQBAwQEBAoBAwMBBAQGBAEDBB4BAwQEBAoBAwMBBAQKAQMEBAQGBAEDAwEoAQMDAQQECgEDBAQECgEDAwEEBAoBAwMBBAQoAQMDAQQECgEDAwEEBAoBAwQEBAoBAwMBBAQUAQMDAQQECgEDAwEEBAoBAwQEBAoBAwQEBHgBAwMBBAQuBAEDBAQEAQMEKAEDAwEEBCQEAQMECgEDAwEEBAYEAQMEFAEDBAQECgEDBAQECgEDBAQECgEDAwEEBBQBAwQEBAoBAwQEBBQBAwMBBAQKAQMEBAQKAQMEBAQUAQMDAQQECgEDBAQEFAEDBAQECgEDBAQEGAQBAwQKAQMEBAQUAQMDAQQEAQMEBAQOBAEDAwEEBAEDBAoBAwMBBAQGBAEDBBQBAwMBBAQKAQMEBAT+6AEDBAQEASIBAwQEBAoBAwQEBBQBAwQEBAoBAwMBBAT+7AQBAwQBGAEDBAQE/vIBAwQEBAKjMPwK/hQBkgxWBQQBCgoBAwQKAQQFAQMECgEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAMBCgQDAQoKAQQFBQUBCAEKBQQBCgQDAQoEAwEKBAMBCgUEAQoFBAEFBAEKBQQBCgQDAQoEAwEKBQQBCgUEAQUEAQoEAwEKBQQBCgUEAQoFBAEKBQQBBQQBCgUEAQoEAwEKBQQBCgUEAQoFBAEKBQQBBQQBCgUEAQoEAwEKBQQBCgQDAQoEAwEFBAEKBQQBCgUEAQoFBAEKBQQBCgUEAQUEAQoFBAEKBAMBCgQDAQoEAwEKBQQBCgQDAQUEAfAEAwEFBAEKCgEDBAoBAwQKAQQFBAQBBAUBBAUEBAEEBQQEAQQFAQQFBAQBBAUBBAUEBAEEBQEEBQQEAQQFBAQBBAUBBAUEBAEEBQEEBQQEAQQFAQQFBAQBBAUBBAUEBAEEBQEEBQQEBAQEBAoEAwEFBAEKBAMBBQQBCgUEAQUEAQoEAwEFBAEKBQQBBQQBCgQDAQUEAQoFBAEKBAMBBQQBCgQDAQUEAQoEAwEFBAEKBQQBBQQBCv7KCgQEAQQFAQQFBAQEBAQEBAQEBAQEBAQEBAEEBQQEBAQEBAQEBAQEBAQEBAQFBAEEBAUEAQoFBQUFBAQFBQQEBQUFBQUFBQUFBAEKBAQFBQQEBQUFBQQEBAQE/qoEAQQEAQ4EAQQEAQ4EAQQEAQ4EAQMDAQ4EAQMDAQQEAQMDDwQBAwMBBAQBAwMPBAEEBAEEBAEDAwEOBAEEBAEOBAEEBAEOBAEDAwH0BAEDAwEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEOBAEDAwEEBAEDAwEEBAEEBAEEBAEDAwEEBAEDAwEQBAEDAwEEBAEEBAEEBAEEBAEOBAEEBAEEBAEDAwEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEOBAEEBAEEBAEDAwEQBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEOBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAEEBAHiBAEEBAEEBAEEBA8EAQQEAQQEAQMDAQ4EAQQEAQQEAQQEAQ4EAQQEAQQEAQQEAQ4EAQQEAQQEAQQEAQ4EAQQEAQ4EAQQEAQoEBAEDAw8EAQQEAQQEAQQEDwQBBAQBBAQBBAQBBAQBBAQPBAEDAwEEBAEEBAEEBAEDAwEOBAEEBAEEBAEDAwEOBAEDAwEEBAEEBAEOBAEEBAEEBAEEBAEOBAEEBAEOBAEDAwEKBAQBBAQPBAEEBAEEBAEEBA8EAQMDAQQEAQMDAQQEAQMDDwQBBAQBBAQBBAQBBAQBBAQBDgQBBAQBBAQBAwMBBAQBBAQBDgQBBAQBBAQBAwMBBAQBBAQBuAQBAwMBBAQBAwMBDgQBBAQBBAQBAwMBDgQBAwMBBAQBBAQBDgQBBAQBBAQBBAQBDgQBBAQBDgQBBAQB2AQBBAQBBAQBAwMBDgQBBAQBBAQBBAQBDgQBAwMBFAQEAQMDDwQBAwMBBAQBBAQPBAEEBAEEBAEEBAEEBAEDAw8EAQQEAQQEAQMDAQQEAQQEAQQEAQQEDwQBBAQBBAQBAwMBBAQBAwMBBAQBAwMBwgQBAwMBsAQBBAQBBAQBAwMBDgQBAwMBBAQBAwMBBAQBBAQBDgQBBAQBBAQBBAQBBAQBAwMBDgQBBAQBBAQBBAQBDgQBBAQBFAQEAQQEDwQBBAQBBAQBAwMPBAEEBAEEBAEDAwEEBAEEBA8EAQQEAQQEAQMDAQQEAQQEAQQEAQMDDwQBAwMBBAQBBAQBBAQBAwMBBAQBAwMBDgQBAwMBBAQBAwMBBAQBBAQBBAQBAwMBDgQBAwMBBAQBAwMBDgQBBAQBBAQBBAQBrgQBAwMBZAQEAQQECwQEAQQEXwQBAwMBUAQEAQQEDwQBAwMBBAQBBAQPBAEEBAEEBAEEBAEOBAEEBAEEBAEDAwEOBAEEBAEEBAEEBAEOBAEDAwEEBAEEBAEEBAEEBAEOBAEDAwEEBAEEBAEOBAEEBAEEBAEEBAEyBAQBBAQZBAEEBAEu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IAAyADAAMQA4ACAAYgB5ACAAUwB3AGkAcwBzACAAVAB5AHAAZQBmAGEAYwBlAHMALgAgAEEAbABsACAAcgBpAGcAaAB0AHMAIAByAGUAcwBlAHIAdgBlAGQALgAgAHwARABDAE4AVAAAQ29weXJpZ2h0IChjKSAyMDE4IGJ5IFN3aXNzIFR5cGVmYWNlcy4gQWxsIHJpZ2h0cyByZXNlcnZlZC4gfERDTlQAAGgAdAB0AHAAOgAvAC8AdwB3AHcALgBzAHcAaQBzAHMAdAB5AHAAZQBmAGEAYwBlAHMALgBjAG8AbQAAaHR0cDovL3d3dy5zd2lzc3R5cGVmYWNlcy5jb20AAGgAdAB0AHAAOgAvAC8AdwB3AHcALgBzAHcAaQBzAHMAdAB5AHAAZQBmAGEAYwBlAHMALgBjAG8AbQAAaHR0cDovL3d3dy5zd2lzc3R5cGVmYWNlcy5jb20AAFAAbABlAGEAcwBlACAAcgBlAGYAZQByACAAdABvACAAdABoAGUAIABsAGkAYwBlAG4AcwBlACAAeQBvAHUAIABhAGMAYwBlAHAAdABlAGQAIAB3AGgAZQBuACAAcAB1AHIAYwBoAGEAcwBpAG4AZwAuAABQbGVhc2UgcmVmZXIgdG8gdGhlIGxpY2Vuc2UgeW91IGFjY2VwdGVkIHdoZW4gcHVyY2hhc2luZy4AAGgAdAB0AHAAOgAvAC8AdwB3AHcALgBzAHcAaQBzAHMAdAB5AHAAZQBmAGEAYwBlAHMALgBjAG8AbQAvAGwAaQBjAGUAbgBzAGkAbgBnAC8AIwByAGUAdABhAGkAbAAtAGYAbwBuAHQALQBzAG8AZgB0AHcAYQByAGUALQBsAGkAYwBlAG4AYwBlAABodHRwOi8vd3d3LnN3aXNzdHlwZWZhY2VzLmNvbS9saWNlbnNpbmcvI3JldGFpbC1mb250LXNvZnR3YXJlLWxpY2VuY2UAAEUAdQBjAGwAaQBkACAAQwBpAHIAYwB1AGwAYQByACAAQgAARXVjbGlkIENpcmN1bGFyIEIAAEwAaQBnAGgAdAAATGlnaHQAAEUAdQBjAGwAaQBkACAAQwBpAHIAYwB1AGwAYQByACAAQgAgAEwAaQBnAGgAdAAARXVjbGlkIENpcmN1bGFyIEIgTGlnaHQAAAACAAAAAAAA/xAAMgAAAAAAAAAAAAAAAAAAAAAAAAAAAsMAAAABAAIAAwAEAAUABgAHAAgACQAKAAsADAANAA4ADwAQABEAEgATABQAFQAWABcAGAAZABoAGwAcAB0AHgAfACAAIQAiACMAJAAlACYAJwAoACkAKgArACwALQAuAC8AMAAxADIAMwA0ADUANgA3ADgAOQA6ADsAPAA9AD4APwBAAEEAQgBDAEQARQBGAEcASABJAEoASwBMAE0ATgBPAFAAUQBSAFMAVABVAFYAVwBYAFkAWgBbAFwAXQBeAF8AYABhAQIAowCEAIUAlgDoAIYAjgCLAJ0AqQEDAIoA2gCDAPIA8wCNAIgAwwDeAPEAngCqAPUA9AD2AKIArQDJAMcArgBiAGMAkABkAMsAZQDIAMoAzwDMAM0AzgDpAGYA0wDQANEArwBnAPAAkQDWANQA1QBoAOsA7QCJAGoAaQBrAG0AbABuAKAAbwBxAHAAcgBzAHUAdAB2AHcA6gB4AHoAeQB7AH0AfAChAH8AfgCAAIEA7ADuALoBBAEFAQYBBwEIAQkA/QD+AQoBCwEMAQ0A/wEAAQ4BDwEQAQEBEQESARMBFAEVARYBFwEYARkBGgEbARwA+AD5AR0BHgEfASABIQEiASMBJAElASYBJwEoASkBKgErASwA+gDXAS0BLgEvATABMQEyATMBNAE1ATYBNwE4AOIA4wE5AToBOwE8AT0BPgE/AUABQQFCAUMBRAFFAUYAsACxAUcBSAFJAUoBSwFMAU0BTgFPAVAA+wD8AOQA5QFRAVIBUwFUAVUBVgFXAVgBWQFaAVsBXAFdAV4BXwFgAWEBYgFjAWQBZQFmALsBZwFoAWkBagDmAOcBawFsAW0BbgFvAXABcQFyAXMBdAF1ANgA4QDbANwA3QDgANkA3wF2AXcBeAF5AXoBewF8AX0BfgF/AYABgQGCAYMBhAGFAYYBhwGIAYkBigGLAYwBjQGOAY8BkAGRAZIBkwGUAZUBlgGXAZgBmQGaAZsBnAGdAZ4BnwGgAaEBogGjAaQBpQGmAacBqAGpAaoBqwGsAa0BrgGvAbABsQGyAbMBtAG1AbYBtwG4AbkBugG7AbwBvQG+Ab8BwAHBAcIBwwHEAcUBxgHHAcgByQHKAcsBzAHNAc4BzwHQAdEB0gHTAdQB1QHWAdcB2AHZAdoB2wHcAd0B3gHfAeAB4QHiAeMB5AHlAeYB5wHoAekB6gHrAewB7QHuAe8B8AHxAfIB8wH0AfUB9gH3AfgB+QH6AfsB/AH9Af4B/wIAAgECAgIDAgQCBQIGAgcCCACyALMAtgC3AMQAtAC1AMUAggDCAIcAqwDGAL4AvwC8AgkCCgILAgwCDQIOAg8CEAIRAhICEwIUAhUCFgIXAhgCGQIaAhsCHAIdAh4CHwIgAIwCIQIiAiMCJAIlAiYCJwIoAikCKgIrAiwCLQIuAi8CMAIxAjICMwI0AjUCNgI3AjgCOQI6AjsCPADvAj0CPgI/AMAAwQJAAkECQgJDAkQCRQJGAkcCSAJJAkoCSwJMAk0CTgJPAlACUQJSAlMCVAJVAlYCVwJYAlkCWgJbAlwCXQJeAl8CYAJhAmICYwJkAmUCZgJnAmgCaQJqAmsCbAJtAm4CbwJwAnECcgJzAnQCdQJ2AncCeAJ5AnoCewJ8An0CfgJ/AoACgQKCAoMChAKFAoYChwKIAokCigKLAowCjQKOAo8CkAKRApICkwKUApUClgKXApgCmQKaApsCnAKdAp4CnwKgAqECogKjAqQCpQKmAqcCqAKpAqoCqwKsAq0CrgKvArACsQKyArMCtAK1ArYCtwK4ArkCugK7ArwCvQK+Ar8CwALBAsICwwLEAsUCxgLHAsgCyQLKAssCzALNAs4CzwLQAtEC0gLTAtQC1QLWAtcC2ALZB3VuaTAwQTAHdW5pMDBBRAdBbWFjcm9uB2FtYWNyb24GQWJyZXZlBmFicmV2ZQdBb2dvbmVrB2FvZ29uZWsLQ2NpcmN1bWZsZXgLY2NpcmN1bWZsZXgKQ2RvdGFjY2VudApjZG90YWNjZW50BkRjYXJvbgZkY2Fyb24GRGNyb2F0B0VtYWNyb24HZW1hY3JvbgZFYnJldmUGZWJyZXZlCkVkb3RhY2NlbnQKZWRvdGFjY2VudAdFb2dvbmVrB2VvZ29uZWsGRWNhcm9uBmVjYXJvbgtHY2lyY3VtZmxleAtnY2lyY3VtZmxleApHZG90YWNjZW50Cmdkb3RhY2NlbnQHdW5pMDEyMgd1bmkwMTIzC0hjaXJjdW1mbGV4C2hjaXJjdW1mbGV4BEhiYXIEaGJhcgZJdGlsZGUGaXRpbGRlB0ltYWNyb24HaW1hY3JvbgZJYnJldmUGaWJyZXZlB0lvZ29uZWsHaW9nb25lawtKY2lyY3VtZmxleAtqY2lyY3VtZmxleAd1bmkwMTM2B3VuaTAxMzcGTGFjdXRlBmxhY3V0ZQd1bmkwMTNCB3VuaTAxM0MGTGNhcm9uBmxjYXJvbgRMZG90BGxkb3QGTmFjdXRlBm5hY3V0ZQd1bmkwMTQ1B3VuaTAxNDYGTmNhcm9uBm5jYXJvbgNFbmcDZW5nB09tYWNyb24Hb21hY3JvbgZPYnJldmUGb2JyZXZlDU9odW5nYXJ1bWxhdXQNb2h1bmdhcnVtbGF1dAZSYWN1dGUGcmFjdXRlB3VuaTAxNTYHdW5pMDE1NwZSY2Fyb24GcmNhcm9uBlNhY3V0ZQZzYWN1dGULU2NpcmN1bWZsZXgLc2NpcmN1bWZsZXgHdW5pMDE2Mgd1bmkwMTYzBlRjYXJvbgZ0Y2Fyb24EVGJhcgR0YmFyBlV0aWxkZQZ1dGlsZGUHVW1hY3Jvbgd1bWFjcm9uBlVicmV2ZQZ1YnJldmUFVXJpbmcFdXJpbmcNVWh1bmdhcnVtbGF1dA11aHVuZ2FydW1sYXV0B1VvZ29uZWsHdW9nb25lawtXY2lyY3VtZmxleAt3Y2lyY3VtZmxleAtZY2lyY3VtZmxleAt5Y2lyY3VtZmxleAZaYWN1dGUGemFjdXRlClpkb3RhY2NlbnQKemRvdGFjY2VudAd1bmkwMThGB3VuaTAyMTgHdW5pMDIxOQd1bmkwMjFBB3VuaTAyMUIHdW5pMDIzMgd1bmkwMjMzB3VuaTAyMzcHdW5pMDI1OQd1bmkwMkJCB3VuaTAyQkMHdW5pMDQwMQd1bmkwNDAyB3VuaTA0MDMHdW5pMDQwNAd1bmkwNDA1B3VuaTA0MDYHdW5pMDQwNwd1bmkwNDA4B3VuaTA0MDkHdW5pMDQwQQd1bmkwNDBCB3VuaTA0MEMHdW5pMDQwRQd1bmkwNDBGB3VuaTA0MTAHdW5pMDQxMQd1bmkwNDEyB3VuaTA0MTMHdW5pMDQxNAd1bmkwNDE1B3VuaTA0MTYHdW5pMDQxNwd1bmkwNDE4B3VuaTA0MTkHdW5pMDQxQQd1bmkwNDFCB3VuaTA0MUMHdW5pMDQxRAd1bmkwNDFFB3VuaTA0MUYHdW5pMDQyMAd1bmkwNDIxB3VuaTA0MjIHdW5pMDQyMwd1bmkwNDI0B3VuaTA0MjUHdW5pMDQyNgd1bmkwNDI3B3VuaTA0MjgHdW5pMDQyOQd1bmkwNDJBB3VuaTA0MkIHdW5pMDQyQwd1bmkwNDJEB3VuaTA0MkUHdW5pMDQyRgd1bmkwNDMwB3VuaTA0MzEHdW5pMDQzMgd1bmkwNDMzB3VuaTA0MzQHdW5pMDQzNQd1bmkwNDM2B3VuaTA0MzcHdW5pMDQzOAd1bmkwNDM5B3VuaTA0M0EHdW5pMDQzQgd1bmkwNDNDB3VuaTA0M0QHdW5pMDQzRQd1bmkwNDNGB3VuaTA0NDAHdW5pMDQ0MQd1bmkwNDQyB3VuaTA0NDMHdW5pMDQ0NAd1bmkwNDQ1B3VuaTA0NDYHdW5pMDQ0Nwd1bmkwNDQ4B3VuaTA0NDkHdW5pMDQ0QQd1bmkwNDRCB3VuaTA0NEMHdW5pMDQ0RAd1bmkwNDRFB3VuaTA0NEYHdW5pMDQ1MQd1bmkwNDUyB3VuaTA0NTMHdW5pMDQ1NAd1bmkwNDU1B3VuaTA0NTYHdW5pMDQ1Nwd1bmkwNDU4B3VuaTA0NTkHdW5pMDQ1QQd1bmkwNDVCB3VuaTA0NUMHdW5pMDQ1RQd1bmkwNDVGB3VuaTA0NjIHdW5pMDQ2Mwd1bmkwNDcyB3VuaTA0NzMHdW5pMDQ3NAd1bmkwNDc1B3VuaTA0OTAHdW5pMDQ5MQd1bmkwNDkyB3VuaTA0OTMHdW5pMDQ5Ngd1bmkwNDk3B3VuaTA0OUEHdW5pMDQ5Qgd1bmkwNEEyB3VuaTA0QTMHdW5pMDRBRQd1bmkwNEFGB3VuaTA0QjAHdW5pMDRCMQd1bmkwNEIyB3VuaTA0QjMHdW5pMDRCNgd1bmkwNEI3B3VuaTA0QkEHdW5pMDRCQgd1bmkwNEMwB3VuaTA0Q0YHdW5pMDREOAd1bmkwNEQ5B3VuaTA0RTIHdW5pMDRFMwd1bmkwNEU4B3VuaTA0RTkHdW5pMDRFRQd1bmkwNEVGBldncmF2ZQZ3Z3JhdmUGV2FjdXRlBndhY3V0ZQlXZGllcmVzaXMJd2RpZXJlc2lzB3VuaTFFOUUHdW5pMUVDQQd1bmkxRUNCB3VuaTFFQ0MHdW5pMUVDRAd1bmkxRUU0B3VuaTFFRTUGWWdyYXZlBnlncmF2ZQd1bmkyMDA3B3VuaTIwMDgHdW5pMjAwOQd1bmkyMDBCB3VuaTIwNjAHdW5pMjA3MAd1bmkyMDc0B3VuaTIwNzUHdW5pMjA3Ngd1bmkyMDc3B3VuaTIwNzgHdW5pMjA3OQd1bmkyMDgwB3VuaTIwODEHdW5pMjA4Mgd1bmkyMDgzB3VuaTIwODQHdW5pMjA4NQd1bmkyMDg2B3VuaTIwODcHdW5pMjA4OAd1bmkyMDg5BEV1cm8HdW5pMjBCNAd1bmkyMEI4B3VuaTIwQkQHdW5pMjExNgd1bmkyMTE3B3VuaTIxNTAHdW5pMjE1MQd1bmkyMTUyCG9uZXRoaXJkCXR3b3RoaXJkcwd1bmkyMTU1B3VuaTIxNTYHdW5pMjE1Nwd1bmkyMTU4B3VuaTIxNTkHdW5pMjE1QQlvbmVlaWdodGgMdGhyZWVlaWdodGhzC2ZpdmVlaWdodGhzDHNldmVuZWlnaHRocwd1bmkyMTVGCWFycm93bGVmdAdhcnJvd3VwCmFycm93cmlnaHQJYXJyb3dkb3duB3VuaTIxOTYHdW5pMjE5Nwd1bmkyMTk4B3VuaTIxOTkHdW5pMjFCMAd1bmkyMUIxB3VuaTIxQjIHdW5pMjFCMwd1bmlGNkQxB3VuaUY2RDQDZl9mBWZfZl9pBWZfZl9sB3VuaUZFRkYETlVMTAJDUhBMX3BlcmlvZGNlbnRlcmVkEGxfcGVyaW9kY2VudGVyZWQEXzM1OARfMzY4A2ZfaQRfMzcyA2ZfbARfMzc2A2ZfdAN0X3QEXzM3OQRfMzg0BF8zODUEXzM4NwRfMzkxBF8zOTIEXzM5MwRfMzk0BF8zOTUEXzM5NgRfMzk3BF8zOTgJemVyby56ZXJvCG9uZS5vbnVtCHR3by5vbnVtCnRocmVlLm9udW0JZm91ci5vbnVtCWZpdmUub251bQhzaXgub251bQpzZXZlbi5vbnVtCmVpZ2h0Lm9udW0JbmluZS5vbnVtCXplcm8ub251bQ56ZXJvLm9udW1femVybwhvbmUudG51bQh0d28udG51bQp0aHJlZS50bnVtCWZvdXIudG51bQlmaXZlLnRudW0Ic2l4LnRudW0Kc2V2ZW4udG51bQplaWdodC50bnVtCW5pbmUudG51bQl6ZXJvLnRudW0OemVyby50bnVtX3plcm8MdW5pMjA3MC56ZXJvDHVuaTIwODAuemVybwhvbmUubnVtcgh0d28ubnVtcgp0aHJlZS5udW1yCWZvdXIubnVtcglmaXZlLm51bXIIc2l4Lm51bXIKc2V2ZW4ubnVtcgplaWdodC5udW1yCW5pbmUubnVtcgl6ZXJvLm51bXIOemVyby5udW1yX3plcm8Ib25lLmRub20IdHdvLmRub20KdGhyZWUuZG5vbQlmb3VyLmRub20JZml2ZS5kbm9tCHNpeC5kbm9tCnNldmVuLmRub20KZWlnaHQuZG5vbQluaW5lLmRub20JemVyby5kbm9tDnplcm8uZG5vbV96ZXJvC2h5cGhlbi5jYXNlDHVuaTAwQUQuY2FzZQtlbmRhc2guY2FzZQtlbWRhc2guY2FzZRFxdWVzdGlvbmRvd24uY2FzZQ9leGNsYW1kb3duLmNhc2USZ3VpbHNpbmdsbGVmdC5jYXNlE2d1aWxzaW5nbHJpZ2h0LmNhc2USZ3VpbGxlbW90bGVmdC5jYXNlE2d1aWxsZW1vdHJpZ2h0LmNhc2UOcGFyZW5sZWZ0LmNhc2UPcGFyZW5yaWdodC5jYXNlEGJyYWNrZXRsZWZ0LmNhc2URYnJhY2tldHJpZ2h0LmNhc2UOYnJhY2VsZWZ0LmNhc2UPYnJhY2VyaWdodC5jYXNlCGJhci5jYXNlDmJyb2tlbmJhci5jYXNlE3BlcmlvZGNlbnRlcmVkLmNhc2UJcGx1cy5jYXNlCm1pbnVzLmNhc2UNbXVsdGlwbHkuY2FzZQplcXVhbC5jYXNlCWxlc3MuY2FzZQxncmVhdGVyLmNhc2UKYWN1dGUuY2FzZQpicmV2ZS5jYXNlCmNhcm9uLmNhc2UMY2VkaWxsYS5jYXNlD2NpcmN1bWZsZXguY2FzZQ1kaWVyZXNpcy5jYXNlDmRvdGFjY2VudC5jYXNlBF81MjQEXzUyNQRfNTI2CmdyYXZlLmNhc2URaHVuZ2FydW1sYXV0LmNhc2ULbWFjcm9uLmNhc2ULb2dvbmVrLmNhc2UJcmluZy5jYXNlCnRpbGRlLmNhc2UEXzUzMwRfNTM0BF81MzUEXzUzNgRfNTM3DHVuaTA0MzcubG9jbAx1bmkwNDQ5LmxvY2wMdW5pMDQ0QS5sb2NsBF81NDkMdW5pMDQzMS5sb2NsBF81NTgMdW5pMDQ0Mi5sb2NsDHVuaTA0MUIubG9jbAx1bmkwNDMyLmxvY2wEXzU5OQ91bmkwNDA3X3VuaTA0MDcMdW5pMDQzRi5sb2NsDHVuaTA0MzMubG9jbARfNjA4DHVuaTA0NDgubG9jbARfNjIxDHVuaTA0MzQubG9jbAx1bmkwNDRFLmxvY2wMdW5pMDQzQS5sb2NsDHVuaTA0MzgubG9jbARfNjMzDHVuaTA0NDYubG9jbAx1bmkwNDRDLmxvY2wMdW5pMDQzOS5sb2NsD3VuaTA0NTdfdW5pMDQ1OA91bmkwNDU3X3VuaTA0NTcMdW5pMDQxNC5sb2NsBF82NTMEXzY1Nwx1bmkwNDNCLmxvY2wMdW5pMDQzNi5sb2NsBF82ODMEXzY4NARfNjkzAAAAAAH//wACAAEAAAAMAAAARgAAAAIACQABAi0AAQIuAi8AAgIwAjAAAQIxAjcAAgI4AqoAAQKrAqsAAgKsArgAAQK5AroAAgK7AsIAAQAEAAAAAgAAAAAAAQAAAAoBxALoAARERkxUABpjeXJsAEZncmVrANJsYXRuAP4ABAAAAAD//wARAAAAAQACAAMABAAFAAsADAANAA4ADwAQABEAEgATABQAFQAQAAJCR1IgADhTUkIgAGIAAP//ABEAAAABAAIAAwAEAAUACwAMAA0ADgAPABAAEQASABMAFAAVAAD//wASAAAAAQACAAMABAAFAAYACwAMAA0ADgAPABAAEQASABMAFAAVAAD//wASAAAAAQACAAMABAAFAAcACwAMAA0ADgAPABAAEQASABMAFAAVAAQAAAAA//8AEQAAAAEAAgADAAQABQALAAwADQAOAA8AEAARABIAEwAUABUAFgADQ0FUIAA+TU9MIABoUk9NIACSAAD//wARAAAAAQACAAMABAAFAAsADAANAA4ADwAQABEAEgATABQAFQAA//8AEgAAAAEAAgADAAQABQAIAAsADAANAA4ADwAQABEAEgATABQAFQAA//8AEgAAAAEAAgADAAQABQAJAAsADAANAA4ADwAQABEAEgATABQAFQAA//8AEgAAAAEAAgADAAQABQAKAAsADAANAA4ADwAQABEAEgATABQAFQAWYWFsdACGY2FzZQCOZG5vbQCUZnJhYwCabGlnYQC4bG51bQC+bG9jbADEbG9jbADKbG9jbADQbG9jbADWbG9jbADcbnVtcgDib251bQDob3JkbgDucG51bQD0c2luZgD6c3MxOQEAc3MyMAEGc3VicwEMc3VwcwESdG51bQEYemVybwEeAAAAAgAAAAEAAAABAB4AAAABAAkAAAANAAwADQAOAA8AEAARABIAEwAUABUAFgAXABgAAAABACEAAAABAB0AAAABAAUAAAABAAYAAAABAAIAAAABAAQAAAABAAMAAAABAAgAAAABABoAAAABABkAAAABABwAAAABAAsAAAABAB8AAAABACAAAAABAAoAAAABAAcAAAABABsAAAABACIAJgBOAFYAXgBoAHAAeACAAIgAkACYAKAAqACwAOAA6ADwAPgBAAEIARABGAEgASgBMAE4AUABSgFSAVoBYgFqAXIBegGCAYoBkgGaAaIAAQAAAAEBXAADAAAAAQJ2AAYAAAACA7wD4gABAAAAAQP+AAEAAAABBAQAAQAAAAEECgABAAAAAQRYAAEAAAABBFwAAQAAAAEEeAABAAAAAQSUAAEAAAABBLAAAQAAAAEEuAAGAAAAFQTABVIF5AZqBvAHagfkCFIIwAkiCYQJ2gowCnoKxAsCC0ALcgukC8oL8AAGAAAAAQvuAAYAAAABDAgABgAAAAEMLgAGAAAAAQxgAAYAAAABDJ4ABgAAAAEM6AAGAAAAAQ0+AAYAAAABDaAABgAAAAEODgAGAAAAAQ6IAAYAAAABDw4ABgAAAAEPMgAGAAAAAg9YD3wAAQAAAAEPlgABAAAAAQ+yAAEAAAABD+gAAQAAAAEQBAABAAAAARAgAAEAAAABEMIAAQAAAAEREAAEAAAAAREUAAEAAAABEYIABAAAAAERoAABAAAAARG+AAEAAAABEgAAAgCSAEYCfQJ+AoYCcwKKAokCiwBrAHgCfwKAApYAawB4AoECgwKCAngChAKRAnsCdAKYAowChQKPAnwCdwKIATkBOgKQAo4CjQKSApoCmQKbApcCuwKoAqUCqQKtArECvwKhArQCuAKzAr4CrAKnArYCrwKiAqMCtwKyAnUCdgJ5AnoCWwJcAocClAKVAmcCcgABAEYACwAMAA4AEAAfACAAIQAkADIAPgBAAEMARABSAF4AXwBgAGMAZwBpAGwAbQBvAHMAdQB2AHkAfQCVARcBGAFDAUQBRQFGAUcBSAFJAUoBXQFkAXoBewF8AX0BfwGAAYEBggGDAYQBiAGLAY8BkQGSAZMBlQGXAd4B3wHrAewB7wH2AiMCOgI7AmYCcQABATgAHgBCAFIAYABuAHwAigCYAKYAtADCANAA1gDcAOIA6ADuAPQA+gEAAQYBDgESARYBGgEeASIBJgEqAS4BMgAHAe8CZgJxAfYCTgJZAkQABgB3Al0CaAH3AkUCUAAGAHECXgJpAfgCRgJRAAYAcgJfAmoB+QJHAlIABgHwAmACawH6AkgCUwAGAfECYQJsAfsCSQJUAAYB8gJiAm0B/AJKAlUABgHzAmMCbgH9AksCVgAGAfQCZAJvAf4CTAJXAAYB9QJlAnAB/wJNAlgAAgJQABQAAgJRABUAAgJSABYAAgJTABcAAgJUABgAAgJVABkAAgJWABoAAgJXABsAAgJYABwAAwJZABMCTwABABQAAQAVAAEAFgABABcAAQAYAAEAGQABABoAAQAbAAEAHAACABMCWgACAAMAEwAcAAACRQJOAAoCUAJZABQAAwAAAAIAFAAaAAEAIAABAAAAIwABAAEATwABAAEAdQABAAEATwADAAAAAgAUABoAAQAgAAEAAAAjAAEAAQAvAAEAAQB1AAEAAQAvAAEABgAiAAEAAgEXARgAAQAGACIAAQACARcBGAACACwAEwK7AqgCqQKtArECvwKhArQCuAKzAr4CrAKnArYCrwKiAqMCtwKyAAEAEwFdAWQBewF8AX0BfwGAAYEBggGDAYQBiAGLAY8BkQGSAZMBlQGXAAEABgErAAEAAQF6AAIAGgAKAe8AdwBxAHIB8AHxAfIB8wH0AfUAAgABABMAHAAAAAIAGgAKAmYCXQJeAl8CYAJhAmICYwJkAmUAAgABABMAHAAAAAIAGgAKAnECaAJpAmoCawJsAm0CbgJvAnAAAgABABMAHAAAAAEABgHjAAIAAQATABwAAAABAAYB4wACAAEAEwAcAAAAAwALACgAMgA8AEYAUABaAGQAbgB4AIIAjAABACIAAAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAAAAQAiAAsAKAAyADwARgBQAFoAZABuAHgAggCMAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMACgAmADAAOgBEAE4AWABiAGwAdgCAAAEAIAAAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAAAAEAIAAKACYAMAA6AEQATgBYAGIAbAB2AIAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAkAJAAuADgAQgBMAFYAYABqAHQAAQAeAAAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAAABAB4ACQAkAC4AOABCAEwAVgBgAGoAdAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAIACIALAA2AEAASgBUAF4AaAABABwAAAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAAAAQAcAAgAIgAsADYAQABKAFQAXgBoAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMABwAgACoANAA+AEgAUgBcAAEAGgAAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAAAAEAGgAHACAAKgA0AD4ASABSAFwAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAYAHgAoADIAPABGAFAAAQAYAAAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAAABABgABgAeACgAMgA8AEYAUAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAFABwAJgAwADoARAABABYAAAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAAAAQAWAAUAHAAmADAAOgBEAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMABAAaACQALgA4AAEAFAAAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAAAAEAFAAEABoAJAAuADgAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAMAGAAiACwAAQASAAAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAAABABIAAwAYACIALAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwACABYAIAABABAAAAAAAAEAAQASAAIAAQATABwAAAABAAEAEgADAAAAAQAQAAIAFgAgAAAAAQABABIAAgABABMAHAAAAAEAAQASAAMAAQAaAAEAFAABACQAAQAAACQAAQABABIAAgABABMAHAAAAAIAAQATABwAAAADAAAAAQASAAEAHAABAAAAJAACAAEAEwAcAAAAAQABAe0AAwAAAAEAFAACAB4AKAABAAAAJAACAAEAEwAcAAAAAgABAl0CZgAAAAEAAQHtAAMAAAABABYAAwAgACoANAABAAAAJAACAAEAEwAcAAAAAgABAl0CZgAAAAIAAQJdAmYAAAABAAEB7QADAAAAAQAYAAQAIgAsADYAQAABAAAAJAACAAEAEwAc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/7QCSf/sAkr/1AJLAB8CTP/4Ak3/+AJ3/9gCfv/qAoD/5wKC/+cCof/0Aq3/8AKx/+gCu//EAr7/xAACABr/7gJL/+UAAgEf/8UBuf+7ABoAEv9GABf/3gAZ/90AOQAHAIT/wQCk/+IArv/lAUD/3QFS/8IBef/bAX3/3AGA/+UBlv/jAZj/2QGfADACR//uAkj/xAJJ/+kCSv/TAk3/8AKh/+gCrf/lArH/3AK3/+8Cu//CAr7/vwAEABf/7gAZ//gAdf/oAiP/6QABAAz/8AAMAAz/6wAN/+0AFP/1ABX/+AAa//MAHP/zADn/5wA7//IAa//sAHD/6gB4/+wCfv/vAAEADf/4AAMADf/wABz/9gB4//AAEQAG/+oADQAFAA7/4QAS/7MAF//DABj/9gAZ/8MAG//3ACD/5AA5AAcAZP/ZAHX/xgCV/+YCI//LAoX/2gKG/+gCh//YAAIADP/tADn/8QAMAAz/7AAS/8YAF//qABn/7AA7/+sAQP/tAGD/7QB1/+cCI//rAn7/7AKA/+sCgv/qAAEBH//NAAIBH//NAn7/7wAIAAz/7ABA/+8AYP/vAeL/xgHl/8YCfv/sAoD/7QKC/+wACQA7/+MAhP/aAVL/6wFd/+sBYP/vAXP/7AF9//YCu//QAr7/3gAMAAz/6gAU//cAGv/1ACL/+AA5//EAO//qAED/7gBb//kAYP/tAn7/7wKA/+8Cgv/uAAIArAALAOYADQABAR//5QAIAKv/+ACsAAcArQAcAOYADgDoACQA6gAMAO7/9QE///UAIAAJ/9cADQAIABL/uAAX/9oAGP/2ABn/4QAj//YAQv/DAFn/8ABb/90Adf/hAIT/sgCd//YApP/dAKoAEACr/+sArAAkAK0AOACu/94A5AAPAOYAKgDoAEAA6gApAO7/5QDwAB0A+//6APz/8wE4//QBP//lAUD/2wIGABgChf/rAAEBH//oABUACf/bAAz/8AAS/8EAF//rABn/8AA5//kAO//pAEL/uwB1/+QAhP/EAKT/+gCsAAgArv/yAOYADwD7//kA/P/2AUD/9AHmABICfv/uAoD/7QKC/+0AGgAP/+0AEf/tABL/9QAk//gAO//tAD3/9gBC//gAfv/4AH//+ACA//gAgf/4AIL/+ACD//gAhP/6AL3/+AC///gAwf/4ATL/9gE0//YBNv/2AeL/7QHl/+0B6f/tAn7/8AKA//ICgv/xABEAnf/rAKoAFgCr/9AArAApAK0APgDkABQA5gAwAOgARQDqAC4A7v+iAPAAIgES/9UBFv+6ARr/wAEg/74BN/+6AT//ogAGAKwAAQCtAAEA5gABAOgAAQDqAAEA8AABACIACf/PABL/sgAX/8gAGP/1ABn/xgAb//QAI//oAD8ABwBC/80AWf/1AFv/6wB1/8UAhP+oAJ3/7QCk/84AqgAbAKv/3wCsABgArQAiAK7/ygDkAAEA5gAlAOgAMgDqAC0A7v/TAPAAEQD7//cA/P/mASD/7QE4/+0BP//TAUD/xwIGACIChf/WAAwAnf/4AKoADgCr/+4ArAASAK0AHwDmACgA6AAoAOoAIADu/+4A8AALARL/+QE//+4AEwAJ/+cAF//hABn/8wAj/+MAWf/cAHX/1QCk//sAqgAVAK0AGQCu/98A5gAMAOgALADqACcA/P/sATj/2gFA/+kB5v/sAgYAHQKF/8gADQCd/90AqgAWAKv/1wCsAAgArQAbAOYAEwDoAC0A6gAoAO7/twDwAAEBEv/PARr/ugE//7cACQCr//cArAALAK0ADQDmAAsA6AAoAOoAEQDu//cBIP/iAT//9wAkAAn/4AAN/+oADwAPABf/7AAZ/+kATQAUAFn/6gCMADoAjQApAKoAPgCtAA8Arv/rAOUAPgDoACUA6QANAOoAOQDsAAwA8AAUATj/7AE/ABQBQP/sAVL/6QFt/+YBdv/vAXn/6QF6/+0Bi//sAZP/7QGfAA8BoAAUAcP/7AHE/+wCSv/lAkz/6wKj/+wCt//vABMADwAPABT/5gA5/7IAP/9GAFn/1ACu/+0BOP/mAW3/3AFz/8MBdv/wAXn/7wF6/+oBi//YAZP/3wJF/+kCoQAKAqP/1AKl/+0Cqf/wAA0AOf/NAFn/3QCu//ABOP/kAUD/9AFt/8kBc//jAXn/8QF6/+4Bi//pAZP/7gKj/+ACpf/wAAUAqgAoAK0AIwDmABEA6AA8AOoAMwAQAAn/5AAM/+cAEv/UACIAFwA5//UAO//cAED/6gBC/90AYP/pAHX/7wCk//oArv/3APz/+gFA//kB5gAgAecADwAKAAn/7AA5/+wAdf/dAKT/+gCu//AA/P/2ATj/6wFA/+4B5gANAgb/7QAlAAn/4AAN/+oADwAQABf/6gAZ/+gAG//wAE0AFABZ/+kAjAA7AI0AKgCqAD8ArQAPAK7/6gDlAD8A6AAmAOkADgDqADoA7AAMAPAAFAE4/+oBPwAUAUD/6wFS/+kBbf/kAXb/7wF5/+gBev/tAYv/7AGT/+0BnwAPAaAAFAHD/+oBxP/rAkr/5QJM/+sCo//sArf/7wACADn/5gEf/8sAAQEf/+0ABABAAAYAYAAGAn7/8AKC//AAAgEf/7sBuf++AAcAF/+/ABn/ygJH/+0CSP+mAkn/6wJK/74CSwAUABkAFP/eABX/6AAa/9UAHP/rADn/xQA7/9UAWf/vAFv/3QCE/+IBXf/eAWD/8QFz/7wBdv/0AXj/1gF9/+0BgP/oAYv/0wGT/9oBlv/xAkX/5QJL/84Cof/oAqP/2QK7/9UCvv/qAAYADP/uAED/7wBg/+8Cfv/sAoD/6wKC/+sAAgEf/7IBuf+tAAsADf/KADn/qwBZ/80AhAAZAKT/7wCu/9MA+//mAPz/3AEf/6MBOP/LAUD/2QADAKv/+ACsAAcArQAcAAEArAALAAIAigApAI0AFAAIAAwANABAADoAYAA7AIwAXQCNAEoCfgA3AoAAOAKCADkACAAMACMAQAApAGAAKgCKAAoAjABKAn4ANwKAADgCggA5AAIArAABAK0AAQABAKwAAQADAKv/1wES/88BGv+6ABAACf/oAAz/3wAS/9cAIv/1ADn/5QA7/8MAP//wAED/4wBC/8AAW//yAGD/4QCE/9gCBv/uAn7/4QKA/+MCgv/hAAYADP/sADn/7gA7//MAQv/0AFn/+QBb/+4ADAAFAC0ACgAtAAwAIQANABYAQAA+AGAAPwCqAF0ArAAbAK0ALQFCABoB4QAaAeQAGgANAAUAQAAKAEAADQBdACIAKACqABsArABmAK0AVAFBAEMBQgA1AeAAQwHhADUB4wBDAeQANQAOAAUAQQAKAEEADQBLACIAFQBAAA8AYAAPAKoALQCsAFQBQQAlAUIANgHgACUB4QA2AeMAJQHkADYADwAJ//gADP/nAA3/7gAS/+0AIv/zADn/2AA7/+AAQP/uAEL/8ABZ//gAW//xAGD/7QBr/+4AeP/uAgb/8AAFAA8AHwAeAA0ATQAhAeIAHwHlAB8ACwAEAAcABQAUAAoAFAAMACwADQAeACIADABAAEkAYABKAUIAFwHhABcB5AAXAAIADQAOAOYAQgADAA0ACAAiAAoA5AAHAAcADAASAEAAGABgABkA5QA8An4AKgKAACsCggAsAA8ABAAQAAUATgAKAE4ADAAVAA0AUgAiAAcAQAAnAGAAKADmAF0BQQAbAUIAOgHgABsB4QA6AeMAGwHkADoAAwJ+ADECgAAyAoIAMwANAAUARAAKAEQADAAPAA0AVQAiABAAQAAlAGAAJgFBAB8BQgA5AeAAHwHhADkB4wAfAeQAOQAGAAwABwBAAA0AYAAOAn4AGgKAABsCggAcAAkABQA/AAoAPwAMABwADQA8AEAAOQBgADoBQgAyAeEAMgHkADIABgAMADsAQABCAGAAQgJ+AD8CgABAAoIAQAAKAAUAPwAKAD8ADQBcACIAJwFBAEIBQgA0AeAAQgHhADQB4wBCAeQANAALAAQACAAFABUACgAVAAwALQANAB8AIgANAEAASgBgAEsBQgAYAeEAGAHkABgABQBA//AAYP/wAUL/qwHh/6sB5P+rAAMACf/lAAz/7wD8//UABQAFABUACgAVAAwACQBAACYAYAAmAAkABQAoAAoAKAAMAAYADQAUAEAAIQBgACEBQgAXAeEAFwHkABcAAQAN//8AAQEg//wAAgCr/9AArAApAAQAq//QAKwAKQEa/8ABN/+6AHUAA//jAA0AAQAQ/8UAHf/NAB7/zQAm/+gAKv/oADL/6AA0/+gARP/BAEb/wQBH/8EASP/BAEn/4gBK/8IAUP+6AFH/ugBS/8EAU/+6AFT/wQBV/7oAVv/FAFf/3ABY/7oAWf/IAFr/0gBc/8gAXf+yAGr/7wBs/7IAbf/FAG7/7wB5/7sAhf/oAJD/6ACR/+gAkv/oAJP/6ACU/+gAlv/oAJ7/wQCf/8EAoP/BAKH/wQCi/8EAo//BAKX/wQCm/8EAp//BAKj/wQCp/8EAq//QAKwAKQCw/8EAsf/BALL/wQCz/8EAtP/BALX/wQC+/8EAwP/BAML/wQDD/+gAxP/BAMX/6ADG/8EAx//oAMj/wQDJ/+gAyv/BAMz/wQDO/8EA0P/BANL/wQDU/8EA1v/BANj/wQDZ/+gA2//oAN3/6ADf/+gBBf/oAQb/wQEH/+gBCP/BAQn/6AEK/8EBC//oAQz/wQE3/7IB1P/oAdX/wQHe/8UB3//FAev/sgHs/7sCBf/vAib/4gIn/+ICKP/iAin/4gIq/+ICMf/iAjL/4gIz/+ICNP/iAjX/4gI2/+ICN//cAnP/yAJ0/8gCdf/IAnb/yAJ5/8sCev/ZAnv/ywJ8/9kAAgCr//cA6AAoAAgAqgBNAKwAUQCtAFEA5gBPAOgAZADqAF8A8ABKAZ8AUQALAKoASQCsAGMArQBkAOYAaADoAGcA6gBWAPAAXAESAAQBFv/0ARr/7wGfAGQAAQGfABwADAAM/+sADf/fACL/0QA//94AQP/vAGD/7gFz/9ABi//eAZP/4wHm/+8Cof/xAqP/4gACAZn/jgGfAD0ABwANAAgAdf/0AW3/+AGY//YChf/rAqH/5wK7//gABwAi//gBc//5AYv/3wGT/+UCof/hAqP/5AK+//sABQFRADoCfgAlAoAAJgKCACcCqwBCABEACf/rABL/7QFd//cBef/5AXr/9wF9//UBgP/7AZj/8wGg//sBxP/6AqH/9gKl//oCqf/5Aq3/+gKx//kCt//6Ar7/6wABAbn/2gAKAA3/3AAi/9QAP//aAXP/zgGL/94Bk//hAeb/7gKF//QCof/0AqP/3gABAbn/vQAHAA3/9AAi/+4Bc//2AYv/5QGT/+kCof/vAqP/6QATAAz/6gAi//gAQP/uAGD/7QFd//kBc//sAXj/+wF9//gBi//7AZP/+wGY//oBuf/pAn7/7wKA/+8Cgv/uAqH/7wKj//sCu//0Ar7/+QAEAZn/jgGaABMBnwA9AaMAEwABAZ8AEAAKAAz/7QBg//ABXf/6AXP/9AF9//cBmP/4AoX/8QKh/+8Cu//7Ar7/+AABAbn/3wAVAAn/2wAM//AAEv/BAEL/uwB1/+QBUv/DAV3/6AFg//kBeP/6AXn/8wF9/+MBmP/rAZ3/+wHE//cB5gASAn7/7gKA/+0Cgv/tArH/9AK7/9cCvv+8AAcADQAHAHX/9AFt//gBmP/2AoX/6wKh/+cCu//4ACUACf/MAA0ADgAS/7YAI//QAEL/2gB1/7EBT//7AVL/qAFd/+oBbf/UAXj/7gF5/6sBev/LAX3/pQGA/6oBi/+uAZP/sgGW/7ABmP+2AZoAFAGd/7MBnwA+AaMAFAHD/94BxP+vAeb/3wHn/90Chf+xAqH/oAKj/7ACpf/4Aqn/9QKt/7MCsf+rArf/pQK7/70Cvv+pAAEBnwAuABUACf/rAAz/4gAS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//YCS//0AAEADf/2AAMADP/vAED/8ABg/+8ADQAM/+oADQAkABL/zABA/+8AYP/vAGsAGwBwABkAdf/mAHgAHAIj/+sCSP/MAkn/9wJK/9gABAAM/+oADf/4AED/6wBg/+sABQAM/+IAEv/dAED/5wBg/+UCSP/qAAEB7QAJAAICXf/4AmP/9wAEAe3/yAJg/9oCYf/3AmL/3wACAe3/0QJg//UAAgJo//cCbv/3AAMCa//aAmz/9wJt/98AAQJr//QAAgEf/8gBuf/BAAIADf/cADn/1wABAR//1QACAR//xgG5/7sAEgAJ/+EADf/qAA8ADQAX/+oAGf/qAIwANwCNADcA5QAwAOcAMQDpABoBOP/pAVEAJQFS/+8Bbf/kAcP/6QHiAA0B5QANAnf/7AATAAn/4QAN/+cADwAJABf/6gAZ/+kAjAA3AI0ANwDlADsA5wAxAOkAGgE4/+sBUQAlAVL/6gFt/+UBdv/vAcP/6wHiAAkB5QAJAnf/7AATAAn/4QAN/+cADwAPABf/6gAZ/+kAjAA5AI0AOQDlAD0A5wAzAOkAHAE4/+oBUQAnAVL/6gFt/+QBdv/vAcP/6gHiAAsB5QALAnf/7AANABT/4wAV/+0AGv/dADn/1gA7/8kAhP/MAVL/sgFd/90BYP/jAXP/vAF2/+sBeP/jArv/xwACABT/7wAa/9gAAwAU/+MAFf/sABr/3AAIAAn/7wAN/+oAIv/wAD//3AFz/84Bi//5AZP/+gKj//kAEQAJ//gADP/rAA3/5wAS/+0AIv/wAEL/8QFd//MBc//ZAXj/9AF9//cBgP/6AYv/8AGT//IBmP/6AqH/+gKj//ICvv/4AAkADP/uAXP/8gF9//sBi//3AZP/+AGY//wCof/yAqP/+AK+//wAAQFRAEEABQAM/+sADf/vAD//5AFz/8QCvv/8AAMACf/wAD//7QFz/8EAAwGaABoBnwBNAaMAGgAYAA3/wwAPABUAIv/UACP/6wA//8EAdf/VAU//+gFt/9wBc/+/AXb/+AF5//cBev/sAYv/ygGT/9IBuf+1AcP/8AHiABUB5QAVAeb/2AKF/8cCo//PAqX/9wKp//YCsf/2ABUACf/sAA3/wwAi/9AAI//jAD//vwB1/+oBbf/dAXP/wwF5//cBev/wAYv/3QGT/+cBnf/8AcT/+gHm/+MCof/oAqP/4AKl//gCqf/2ArH/9gK3//oAAQDqAAMABQAJAAoACwANAA4AEAASABUAFgAXABgAGQAaABsAHAAdAB4AIgAjACUAJgAnACgAKQAyADMANAA3ADgAOQA6ADsAPAA9AD4APwBCAEkAWQBbAF4AYwBqAGsAbABtAG4AcAB1AHgAeQB9AIQAhQCGAIcAiACJAIsAjACNAJcAmACZAJoAmwCcAJ0AqwCsAK0ArgDBAMMAxQDHAMkAzADOAM8A0QDTANUA1wDjAOUA5gDnAOgA6QDqAO8A8AD4APkA/AELAQ4BEgEWARkBGwEdAR8BLwExATIBNAE2ATsBPQFBAUIBSwFMAU0BTgFPAVEBUgFTAVQBVQFZAVoBWwFcAV4BXwFgAWcBaQFqAWsBbAFtAW4BcwF1AXYBdwF6AXsBgAGKAYsBmgGbAZwBnQGfAaMBpwGpAa0BrgGvAbEBsgGzAbQBuQG7AbwBvwHCAcMBxwHRAdgB3gHfAeAB4QHjAeQB5gHnAesB7AHtAfAB8wH1AfoB/QH/AgUCIwImAjECRQJHAkgCSQJKAksCTAJNAl0CYAJjAmUCawJuAnACcwJ0AnUCdgJ3AnkCegJ7AnwCfQJ/AoEChQKGAocCoQKlAqgCqQKrAq0CsQK5AroCuwK+AAK3TAAEAACsTLHMAJcAkgAA//b/6f/i//v/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/dAAAAAAAA/+n/sf/1//j/3v/v//n/4P/W/+j/7//i/+r/5f/e/5P/3v/j//n/4v/0//D/3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4QAA//sAAAAA/8MAAAAA//MAAAAA//T/2gAAAAD/5AAA//r/8v+G//v/3wAAAAAAAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+T/tv/R/9QAAP/xAAD/9gAAAAAAAAAAAAAAAP/tAAAAAP/7AAD/vAAAAAAAAAAAAAAAAAAA//v/+v/7//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/IAAAAAAAA/8//tP/u//X/yf/m//j/yP+6/9YAAP/H/9f/0//I/6r/0P/g//f/2v/1//X/4wAAAAD/+f/5//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP++AAD/3//1/+AAAP/0/93/2QAA/+7/0P/H//v/3wAAAAD/7v/p/+b/4//dAAAAAAAAAAAAAP/2/+sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAj/qP+aAAD/7gAA//MAAP/3AAD/+P/2//AAAP/QAAAAAAAA//cAAAAAAAD/9gAA//j/6QAAAAD/wgAAAAAAAAAA/97/wP+9/7YACAAY//P/qP/1AAr/zwAR//f/6QAH//X/mv/rAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/OAAsAAAAA//X/pAAAAAD/5wAAAAD/6P/ZAAAAAP/YAAAAAP/m/4b/7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/87/8QAAAAsAAAAAAAAAAP/mAAAAAAAAAAAAAP/s/+b/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/3v/p/+D/7wAA/+sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/dAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/e/9kAAP/p/+H/4wAAAAAAAAAAAAAAAP/gAAD/7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tf+mAAAAAAAA/+EAAP/uAAD/6gAAAAAAAAAAAAAAAAAA/+4AAAAA/9b/4QAA/+D/5gAAAAD/yAAAAAD/7QAA/+UAAAAAAAAAAAAA/+H/tf/wAAD/uQAA/+7/5QAA/9f/pv/bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6f/nAAD/6AAAAAAAAP/iAAAAAP/VAAAAAP/o/+4AAAAAAAD/7v/nAAAAAAAAAAAAAAAA//D/6QAA/+oAAAALAAAAAP/nAAAAAAAAAAAAAP/oAAAAAP/mAAD/6wAAAAD/6P/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/Z/+r/5wAAAAAAAAAAAAAAAAAA/+UAAP/VAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/w/+kAAP/n/+z/8AAAAAD/5wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8P/v/+8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+n/6QAA/+kAAAAAAAD/4wAAAAD/2QAAAAD/6f/uAAAAAAAA/+7/5wAAAAAAAAAAAAAAAAAA/+oAAP/qAAAACwAAAAD/6AAAAAAAAAAAAAD/6QAAAAD/6AAA/+wAAAAA/+n/7gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2//q/+gAAAAAAAAAAAAAAAAAAP/lAAD/2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8P/pAAD/5//s//AAAAAA/+gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7f/fAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8j/v//tAAAAAAAAAAAAAAAA//kAAAAA//UAAAAAAAAAAAAA//QAAAAA//kAAAAA//j/+AAA/+gAAAAAAAAAAAAA/+z/7P/rAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7/8gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+H/2//1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+cAAAAAAAAAAAAA/+v/6v/qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/t/+v/6QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7P/VAAAAAAAAAAAAAAAAAAD/+QAAAAD/9QAAAAAAAAAAAAAAAAAAAAD/+QAAAAD/+f/6AAAAAAAAAAAAAAAAAAAAAP/0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+AAAAAD/+f/lAAAAAP/wAAAAAP/4/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/xQAA//j/8QAA/7cAAAAAAAAAAAAAAAAAAAAAAAD/5wAAAAAAAP+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/zgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6v/lAAD/4//t/+8AAP/d/+wAAP/SAAD/7v/j/+b/7AAA/+z/6f/k/+wAAAAAAAAAAAAA/+3/5wAA/+j/7AAAAAAAAP/lAAAAAAAAAAAAAP/jAAAAAP/kAAD/6QAAAAD/5//p/+4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/Z/+//5wAAAAAAAAAAAAAAAAAA/+oAAP/VAAAAAP/rAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/w/+gAAP/n/+v/8AAAAAD/5wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/k/7H/pv/jAAAAAAAA//AAAP/q/+oAAAAAAAAAAAAAAAAAAAAA/+gAAAAA/+oAAP/x/+//4wAA/9MAAP/bAAAAAAAAAAAAAAAA/+T/zgAA/7H/s//V/9z/zwAA/+//3QAA/6b/8P/d/+wAAAAAAAD/9P/0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/1f+x/7T/2wAA/7IAAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+cAAAAAAAAAAAAAAAAAAAAAP/eAAAAAAAAAAAAAAAAAAAAAP/V/70AAP+x/73/yf/zAAAAAAAAAAAAAP+0AAD/3QAAAAAAAAAA//T/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7gAAAAAAAAAAAAAAAAAA/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/5z/lQAAAAD/3P/LAAD/0wAA/+H/9f/EAAAAAAAAAAD/9f/TAAD/8QAA/9X/3f/O/9cAAP/0/7j/9P/0AAAAAP/Q/9X/1P/OAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/S/88AAP/lAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/XAAAAAAAAAAD/9//Y/9v/3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/64ACwAAAAAAAP+l/+0AAAAAAAAAAAAAAAAAAAAA/8b/2AAAAAD/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/oAAAAAAAA/74AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8gAAAAAAAAAAP/CAAAAAP/b/+0AAP/cAAAAAAAAAAAAAP/t/9v/rf/k/9YAAP/vAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/yAAAAAAAAAAAAAAAAAAA/9sAAAAAAAAAAAAAAAD/3P/r/+//7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//X/6QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2v/OAAAAAAAA/+AAAP/wAAAAAAAAAAAAAAAAAAAAAAAA//AAAAAAAAD/7gAA/+b/5wAAAAD/3AAAAAAAAAAA/+sAAAAAAAAAAAAA/+D/2v/uAAD/rAAA//D/5gAA/8D/zv/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/fAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9X/2f/JAAAAAAAA/7f/2wAA/+7/7wAA//L/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/fAAAAAAAAAAAAAAAAAAAAAAAAAAD/8f/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+4AAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+P/yAAD/+P/4//UAAP/0AAD/6//0//oAAAAAAAAAAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//IAAAAAAAAAAAAAAAAAAP/zAAAAAAAAAAAAAAAA/+4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//kAAAAAAAAAAAAAAAAAAP/5AAAAAAAAAAAAAP/5//UAAP/5AAAAAAAA//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/S/9X/xgAAAAAAAP+5/+wAAP/nAAAAAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6//v//H/+v/uAAD/9f/0//L/+f/yAAD/7//zAAD/+//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//b/3wAA/+n/4P/q//j/9gAAAAD/+QAA/+IAAP/4//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/CAAAAAAAAAAAAAAAAAAD/2wAA//D/0//JAAAAAAAAAAD/2gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/D/8T/vgAAAAD/6v+8/8kAAP+3AAD/9//cAAD/xf+t/9wAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8wAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/kAAD/8v/q/+0AAP/6AAAAAP/7AAD/7wAA//n/+gAAAAD/+wAAAAD/+//7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/aAAAAAP/kAAAAAAAA/4YAAP/fAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+H/2QAAAAD/9v/qAAAAAP/yAAAAAAAAAAAAAP/n/+cAAAAA//oAAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/eAAAAAAAAAAAAAAAAAAAAAAAAAAD/8f/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/4/+0AAAAA//r/+wAAAAAAAAAAAAAAAP/7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/rwAAAAAAAAAA/74AAAAA/5r/p//P/7L/swAAAAD/sgAA/94AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/wgAA/9oAAAAAAAAAAP+1/6v/tv+7/6sAAP+3/+r/sAAA/6X/ogAAAAD/+f/6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8gAAAAAAAAAA/80AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+n/wAAA/9T/0f/OAAD/7gAAAAD/9wAA/9UAAP/o/+8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/m/+v/6QAA/9sAAP/N/8b/5f/r/+MAAP/3/+8AAAAA//f/9P/5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7v/v/+cAAAAAAAD/rP/CAAD/5f/yAAD/+f/2AAAAAP/5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8wAA//H/1wAAAAD/6gAA//v/8gAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7QAAAAAAAP+z/8QAAP/y//kAAP/7//sAAAAA//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/ov/CAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//L/8//rAAD/9QAA/6n/wP/2/+n/8gAA//z/9wAAAAD//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/t/+7/5QAAAAAAAP+s/8cAAP/nAAAAAP/6AAAAAAAA//kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+IAAAAA/+gAAAAAAAAAAAAA/+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/x//H/8AAAAAA/+n/qf+oAAD/ogAA//f/5AAA/+QAAP/kAAAAAAAA//cAAAAA//YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/xAAAAAP/zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+//8P/mAAAAAAAA/6r/wQAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/1gAAAAD/0AAAAAAAAP/QAAD/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/X/9IAAP+s/8v/2QAAAAD/8QAAAAAAAAAAAAD/7P/yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6v/q/+EAAAAAAAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/xAAAAAP/zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+//8f/nAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7gAAAAAAAAAAAAAAAAAA//oAAP/7//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6v/q/+EAAAAAAAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//QAAAAAAAAAAP/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8//0f+7AAAAAAAA/7H/6wAA/+UAAAAA/+wAAAAA/7T/7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//b/9v/5AAD/9QAAAAAAAAAAAAD/8QAAAAD/+AAAAAAAAP/7AAAAAAAAAAD/8QAA//r/8P/1//sAAP/7//sAAAAAAAD/6//v//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/j/7b/zv/ZAAD/2QAAAAD/9wAAAAD/+P/iAAAAAP/yAAAAAP/3/8//+//qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7/8cAAAAAAAAAAAAA//AAAAAA//D/1gAAAAD/3AAAAAD/8AAA//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/wv+2AAD/zgAA/+7/9P/5AAD/7P/4/+kAAP/4/+L/1wAA//gAAAAA/97/5v/2//P/5AAAAAD/4gAAAAD/9wAA/+7/zf/N/8YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//b/yP/N//D/yf/g//j/8//m/8z/zP/k/9X/2P/P//P/+//jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/4AAD/+wAA/94AAAAAAAAAAAAAAAAAAAAAAAAAAP/x/+kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cABwAAAAAAAAAAAAAAAAAAAAD/9P/rAAAAAAAAAAAAAP/7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7f/W/9X/7QAA//UAAAAAAAAAAAAAAAAAAAAA//cAAAAA//sAAP/ZAAAAAAAAAAAAAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/tAAAAAAAAAAAAAAAA/+4AAAAAAAAAAAAAAAAAAAAAAAD/3P/q/+7/5//m/+j/5//k/+b/4f/g/97/+QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4AAA/+wAAP/wAAD/9P/w/+4AAP/2/+b/6P/1//AAAAAAAAD/9P/t//H/6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//sAAAAA//cAAAAA//D/8QAAAAAAAP/n/+kAAAAA//n/9P/oAAAAAP/rAAAAAAAAAAAAAAAAAAAAAAAAAAD/8f/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/5//X/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//EAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/wAAAAAAAA//gAAAAA//f/8QAAAAAAAAAAAAD/+AAA//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+P/1AAAAAAAA//T/9AAAAAAAAP/4AAAAAAAA/+sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAD/8gAAAAAAAP/5AAAAAP/5//MAAAAAAAAAAAAA//n/7v/6AAAAAP/5AAAAAP/7//sAAP/7//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//n/9gAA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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8YAAP/uAAD/7gAA//P/7f/xAAD/+P/j/9r/9//uAAAAAAAA//D/6//m/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/6AAAAAP/uAAAAAP/u/+sAAAAAAAD/5//cAAAAAP/x//T/3AAAAAD/7wAAAAAAAAAAAAAAAAAAAAAAAAAA/+z/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+i/7f/9QAAAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/TAAAAAP/tAAAAAAAAAAAAAAAAAAAAAAAA/+0AAAAAAAAAAAAA//AAAAAAAAAAAP/tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/q/+U/+0AAAAAAAAAAAAAAAD/+AAAAAD/9AAAAAAAAAAAAAD/9AAAAAD/+AAAAAD/+P/4AAD/5wAAAAAAAAAAAAD/4v/h/9YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/yf/iAAD/2gAAAAAAAAAA/+H/4AAAAAD/7P/iAAAAAP/3/+AAAP/3/+gAAP/pAAD/4gAAAAD/7f/w//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6r/mgAAAAAAAAAAAAAAAAAAAAAAAP/xAAAAAP/zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+sAAAAAAAAAAAAA/+//8P/mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8//7QAA/+MAAAAAAAAAAP/u/+3/8QAAAAD/5gAAAAAAAAAAAAAAAAAAAAAAAAAA/+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP++/8wAAAAAAAAAAAAAAAAAAAAAAAD/7gAAAAD/6wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP++/+EAAAAAAAAAAAAAAAAAAP/MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/mAAAAAP/tAAAAAAAAAAAAAAAA/+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/LAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4v/eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+r/7gAA/+n/6f/q/+r/5v/oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7wAAAAAAAAAAAAAAAAAAAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+v/53/9QAAAAAAAAAAAAAAAP/7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/6AAAAAP/6AAAAAP/lAAAAAAAAAAAAAP/r/+z/4QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/I/+kAAP/eAAAAAAAAAAD/6P/oAAAAAP/0/+YAAAAA//r/7QAA//j/7AAA/+0AAP/nAAAAAAAAAAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/90AFAAAAAAAAP/dAAAAAP/0AAAAAP/2/9sAAAAA/94AAAAA//T/3f/5/+UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOAAAAEgAc//T/8wAAAAsACv/dAAAAEwA6//T/+AAAAAAAAP/vAAwAAAAMAAAAAAAAAAD/3//wAAAAAAAA//MACwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6L/t//1AAAAAAAAAAAAAAAAAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9MAAAAA/+0AAAAAAAAAAAAAAAAAAAAAAAD/7QAAAAAAAAAAAAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+n/7UAAAAAAAAAAAAA//QAAAAA//T/5QAAAAD/7wAAAAD/9AAAAAAAAAAAAAAAAAAAAAAAAP/jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+n/8oAAAAAAAD/9AAAAAAAAP+1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/WAAAAAAAAAAD/9P/zAAAAAAAAAAAAAAAAAAAAAP/4AAAAAAAA/+wAAAAAAAAAAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+3//T/9f/0//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//b/zv/o//b/4wAA//UAAAAAAAAAAAAAAAAAAP/3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9v/b//X/zv/o/+sAAAAAAAAAAAAAAAD/6AAA/+YAAAAAAAAAAAAAAAAAAAAAAAD/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//YAAAAA/+v/7P/sAAD/5QAA/+UAAP/qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2QAAAAAAAAAA/+r/7P/3//H/9P/2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/p/5r/kf/sAAAAAAAA//MAAP/u/+UAAAAA/+UAAAAAAAD/9QAA/+f/9AAA/+X/9//p/+L/3f/1/8f/9f/1AAAAAP/y/9r/2//R/+n/2AAA/5r/q//Z/9H/0AAA/+L/1gAA/5H/5P/i/+cAAP/3//X/8f/x//X/9QAA/7r/2QAAAAAAAAAAAAAAAAAAAAAAAAAA/+MAAAAAAAD/4v/Z/+3/8//iAAD/4wAA/90AAAAAAAAAAP/WAAAAAP/3AAAAAAAAAAAAAAAA/6sAAAAAAAD/2v/h/9sAAAAA/90AAP/M//P/9//2/+P/6P/i/9b/2f/Y//f/8f/s//QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/zv+v/7D/xwAA/9UAAP/hAAAAAAAAAAAAAAAA/+MAAAAAAAAAAP/MAAAAAAAAAAAAAAAAAAAAAP/XAAAAAAAAAAD/8QAAAAAAAP/O/7AAAP+v/7T/vv/wAAAAAAAAAAAAAP+wAAD/0wAAAAAAAAAA/+7/7gAAAAD/9v/P//UAAAAAAAAAAAAAAAAAAAAAAAAAAP/mAAAAAAAAAAD/vv/J/9kAAP/ZAAD/3AAA/9kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+4AAAAAAAAAAD/0//C/8wAAP/bAAAAAP/hAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+7/1f/aAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+L/sv+n/98AAP/XAAD/6wAA/+v/6wAAAAD/7wAAAAAAAAAAAAD/7gAAAAD/6wAA//T/8f/iAAD/1QAAAAAAAAAAAAD/sv+z/6r/4v/HAAD/sv+y/9H/3P/NAAD/8f/cAAD/p//z/97/7gAAAAAAAAAAAAAAAAAAAAD/x//XAAAAAAAAAAAAAP/fAAAAAAAAAAAAAAAAAAAAAP/y/9H/3QAA/9YAAP/ZAAD/0gAA/9MAAAAA/9wAAAAAAAAAAAAAAAD/6wAA/+X/vQAAAAAAAP/p/9//0//sAAD/0gAAAAD/6wAAAAD/7v/n/+j/0//a/9oAAP/zAAAAAAAA/9f/8f/w//D/5//NAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/X/7P/tP/ZAAD/sQAA/+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6YAAAAAAAAAAAAAAAAAAAAA/98AAAAAAAAAAAAAAAAAAAAA/9f/vAAA/7P/u//H//MAAAAAAAAAAAAA/7QAAP/fAAAAAAAAAAAAAAAAAAAAAAAA/9cAAAAAAAAAAAAAAAD/4gAAAAAAAAAAAAAAAAAAAAAAAP/H/80AAAAA/9UAAP/ZAAD/1f/bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/r/74AAAAAAAAAAP/g/8n/4QAA/+QAAAAA/+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+x/+kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tv++AAAAAAAA/+4AAP/fAAAAAP/f/84AAAAA/8YAAAAA/98AAP/5/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4f/r//T/6gAA/9//+QAAAAAAAP/KAAAAAP/h/9n/4wAAAAAAAP/qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7wAAAAAAAAAAAAAAAAAAAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2wAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9AAAAAAAAAAAAAAAAP/GAAD/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAkAAP/z//H/2wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+7/6wAA/+wAAP/mAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/n/+QAAAAAAAAAAAAAAAAAAD/+gAA//cAAAAAAAAAAAAAAAAAAAAAAAD/+gAAAAD/9wAAAAD/7gAAAAAAAAAAAAD/7v/v/+YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/z//rAAD/3wAAAAAAAAAA/+z/6wAAAAD/7v/mAAAAAP/2AAAAAP/xAAAAAAAAAAD/6wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6v/k//sAAAAAAAAAAAAAAAA//gAAAAA//QAAAAAAAAAAAAA//QAAAAA//gAAAAA//f/+AAA/+YAAAAAAAAAAAAA/+b/5//bAAAAAAAAAAAAAAAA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AAAAAAAAAAAAAAAAAAAAAAAA//oAAAAA//oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/r/+z/4QAA/+gAAP+v/7f/7f/q/+QAAP/6//AAAAAA//oAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+kAAP/eAAAAAAAAAAAAAAAAAAAAAP/0AAAAAAAAAAAAAAAA//j/7AAA/+0AAP/nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/NAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/8AAD/+v/4//n/+QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9AAAAAA/80AAAAAAAAAAAAA/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//L/tf/kAAAAAAAA/+QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHAAAAAAAAAAAAAP/PAAAAAAAAAAAAAAAAAAAAAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/vv/k/+P/5P/jAAAAAAAA/+4AAAAAAAAAAAAA//oAAAAAAAAAAAAAAAAAAP/1AAD/+QAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+QAAAAD/4gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6L/wQAA//EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8AAAAAAAAAAA/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/zwAAAAD/ywAAAAAAAAAAAAD/7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9v+5/+kAAAAAAAD/5QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAsAAAAAAAAAAAAA/84AAAAAAAAAAAAAAAAAAAAA/+4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/B/+X/5P/l/+YAAAAAAAD/8gAAAAAAAAAAAAD/+QAA//kAAAAAAAAAAAAA//n/+f/5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/7AAAAAP/mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9AAAAAAAAAAAAAD/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5v/n/9wAAP/cAAD/q/+4/+D/5P/kAAD/+P/wAAAAAP/4//T/+QAAAAAAAAAAAAAAAAAAAAAAAP/mAAD/2wAAAAAAAAAAAAAAAAAAAAD/7wAAAAAAAAAAAAAAAAAA/+gAAP/pAAD/4wAAAAD/7v/wAAAAAAAAAAAAAAAAAAAAAAAAAAD/zQAAAAAAAP/7//MAAAAAAAD/9AAAAAAAAAAAAAD/9//6//f/8v/z//MAAAAA//oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+7/7//mAAAAAAAA/5//vgAA/9sAAAAA//cAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6wAA/98AAAAAAAAAAAAAAAAAAAAA/+4AAAAAAAAAAAAAAAD/8QAAAAAAAAAA/+sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8EAAAAAAAD/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//b/9//2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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) format('truetype');
  font-weight: 300;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: 'Euclid Circular B';
  src: url(data:font/truetype;charset=utf-8;base64,AAEAAAAPAIAAAwBwRkZUTYSLZcIAAihsAAAAHEdERUYJMQupAAEbMAAAADZHUE9TfCc7RQABMhgAAPZUR1NVQjF/R20AARtoAAAWrk9TLzJrCXSsAAABeAAAAGBjbWFwgtKRBgAADOQAAAR2Z2FzcP//AAMAARsoAAAACGdseWbBwx0nAAAW5AAA5bBoZWFkEgWCuwAAAPwAAAA2aGhlYQfoBdUAAAE0AAAAJGhtdHiqZE7FAAAB2AAACwxsb2NhHD9cWgAAEVwAAAWIbWF4cAPIChYAAAFYAAAAIG5hbWVckqwIAAD8lAAACItwb3N08qDPWgABBSAAABYHAAEAAAADAELk3UmNXw889QALA+gAAAAA1z2Z+QAAAADXqaTA/pf+8wVmA+gAAAAIAAIAAAAAAAAAAQAAA+j+9AAABYX+l/6YBWYAAQAAAAAAAAAAAAAAAAAAAsMAAQAAAsMKEwDDAAAAAAACAAAAAQABAAAAQAAAAAAAAAADAlABkAAFAAACvAKKAAAAjAK8AooAAAHdAEkBEwAAAgsFBAAAAAAAAKAAAn9QAAA7AAAAIAAAAABTd1R5AEAAIP7/Atz+9AAAA+gBDCAAAJcAAAAAAfQCxgAAACAADAKqAFsAAAAAAU0AAADxAAABDwA9AZ0AQgLhACECCgAtA98AIALpAEIA0wBCARMALwESAB0BuAAnAfQAJgEAABwBggBBAPwANAH9ABUCbwA8AUUACAIuADACRAAsAmkAEQIrACQCLwAkAf0AHQI7AC8CLwArARIAPwEdACwBqwAgAjAARAGrACEB+gAhAywALwLOAAYCdQBeAvMALQLRAF4CLQBeAhMAXgL9AC4C+wBeARkAXgIRABYCnwBeAiQAXgN2AF4DGgBeAzkALQJKAF4DRwAtAnsAXgIqACQCNwARAtYAVQK9AAgDswAXAp4ABAKiAA8CSwAiATEAXAH9ABUBMQAaAZcANAIUADYAAP+aAnYAKgJ2AFECNQAqAnYAKgJFACoBbwARAnQAKgJNAFEA+QA/AQH/7wIbAFEA+QBRA3UAUQJNAFECXgApAncAUQJ2ACoBbgBRAcIAJAF9ABACQwBKAiIABgL7AAwCEgAGAiMACAHkACgBPAAeAQYAXAE8ABoBnABFAPEAAAECADcCUAAsAjMAMwKhAB4BBgBcAcoANQAA/1UDOAAtAaQAKwHdACsBggBBAzgALQAA/18BWwAsAWEAIAFtAB0AAP+aAnAAHgEOAD0AAP+VAOUACwGOACoB3QAvAxQACwMJAAsDjAAdAe4AJgLOAAYCzgAGAs4ABgLOAAYCzgAGAs4ABgOS/+kC8wAtAi0AXgItAF4CLQBeAi0AXgEZ//QBGQBeARn/5wEZ/+IC2QAcAxoAXgM5AC0DOQAtAzkALQM5AC0DOQAtAfcANQM6AC4C1gBVAtYAVQLWAFUC1gBVAqIADwJTAF4CPQBRAnYAKgJ2ACoCdgAqAnYAKgJ2ACoCdgAqA4UAKAI1ACoCRQAqAkUAKgJFACoCRQAqAPn/0AD5AFEA+f/dAPn/3QJeACoCTQBRAl4AKQJeACkCXgApAl4AKQJeACkCaAAuAkMASgJDAEoCQwBKAkMASgIjAAgCdgBRAiMACALOAAYCdgAqAs4ABgJ2ACoCzgAGAnYAKgLzAC0CNQAqAvMALQI1ACoC8wAtAjUAKgLzAC0CNQAqAtEAXgJ2ACoC2QAcAnYAKgItAF4CRQAqAi0AXgJFACoCLQBeAkUAKgItAF4CRQAqAi0AXgJFACoC/QAuAnQAKgL9AC4CdAAqAv0ALgJ0ACoC/QAuAnQAKgL7AF4CTQBRAwgAHAJNAAsBGf/gAPn/zgEZ/+wA+f/bARn/7gD5/90BGQALAPn//AEZAFIA+QBRAhEAFgEB/+UCnwBeAhsAUQIkAF4A+QBRAiQAXgD5AD4CJABeAPkAUQIpAF4BfwBRAjcAKAE/ACcDGgBeAk0AUQMaAF4CTQBRAxoAXgJNAFEDGgBeAk0AUQM5AC0CXgApAzkALQJeACkDOQAtAl4AKQR9AC0D9wApAnsAXgFuAFECewBeAW4APwJ7AF4BbgA2AioAJAHCACQCKgAkAcIAJAIqACQBwgAkAioAJAHCACQCNwARAX0AEAI3ABEBfQAQAlEAHgGLABgC1gBVAkMASgLWAFUCQwBKAtYAVQJDAEoC1gBVAkMASgLWAFUCQwBKAtYAVQJDAEoDswAXAvsADAKiAA8CIwAIAqIADwJLACIB5AAoAksAIgHkACgCSwAiAeQAKAMuACICKgAkAcIAJAI3ABEBfQAQAqIADwIjAAgBAf/vAkMAJwD7ACkA/gAwAAD/YQAA/2EAAP9hAAD/xQAA/4cAAP+qAAD/UgAA/1gCLQBeAuwAEgIBAF4C8wAtAioAJAEZAF4BGf/tAhEAFgQHABUEFABeAvUAEgKfAF4CugAjAuUAXgLOAAYCcABeAnUAXgIBAF4C9gAhAi0AXgPH//cCPAAVAxoAXgMaAF4CnwBeAtkAFQN2AF4C+wBeAzkALQLrAF4CSgBeAvMALQI3ABECugAjA2QAKgKeAAQC+QBeAq0ALQPbAF4D+gBeAsUAEQNRAF4CUwBeAvMAHQQsAF4Cdv/3AnYAKgJxAD4CIQBRAZsAUQJxACECRQAqAwr//AHcABsCXwBRAl8AUQIMAFECRgAVArMAUQJfAFECXgApAlQAUQJ3AFECNQAqAb0AEQIkAAgC3AAqAhIABgJuAFECHwAoAzMAUQNRAFECPQASAscAUQHwAFECNQAeAyQAUQIM//wCRQAqAk0ABAGbAFECNQAqAcIAJAD5AD8A+f/eAQH/7wMsABUDQQBRAk0ABAIMAFECJAAIAloAUQLIABwCJgASAzkALQJeACkDBwAJAlIABgIBAF4BmwBRAhQAFAGtABMD3v/3Ax///AK2AF4CIABRAxkAXgJ9AFECogAPAiUABwKfAA4CJQAHAsAABAIrAAYCzAAtAj4AKAKuAF4CTQBRARkAXgD5AFEDLgAiAkUAKQMaAF4CXwBRAzkALQJeACkCugAjAiQACAOzABcC+wAMA7MAFwL7AAwDswAXAvsADAJ6AF4BGQBSAPkAPwM5AC0CXgApAtYAVQJDAEoCogAPAiMACAJOAAAA/AAAAH0AAAAAAAACNQBBAnsAQQD7ACkA/gAwAQAAHAG0ACkBuAAwAboAHAH6AB0CGgAtAaMASQLRAC8FhQAgATAAKwEwAC8AtP84APoAAAGGACYBhgATAVwAGAFXABQBTgAbAWkAHwFXABkBhgAmAOUACwFhACABbQAdAYYAEwFcABgBVwAUAU4AGwFpAB8BVwAZA34AIQJVADACWQAiAmcAMwRYAF4DOAAtA0YAIgMMAAsC/wALBBMACwMVAAsDhwAgAwUACwN3ACADfQAdA5cAEwLUAAsDPAAYAxEACwOKAB0DeQAYAzIAGwGoAAsDNQArAsAALgM1ADoCvQAtAtwAZgLcAC0C1gAwAtYAXgNOACsDTgBTA1oALQNaAF4CLgBEAAD/YQAA/2ECzQARAmcAEQJnABEDxgARA8YAEQAAAAAAAAAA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A3wDpAPGA+oD/AQQBCAEWgSuBMoE+AUgBTwFUgVmBY4FpgWyBc4F6AX4BhQGKgZOBm4GngbEBvwHDgcqBz4HWgd2B44HpAe2B8YH2AfqB/YIBAguCFYIfgioCNYI9gksCUoJZgmMCaQJsAngCf4KHgpECm4KiAq+CuALAAsSCzALSAtcC3ILpAuyC+QL+gv6DBgMUAyCDKYMug0MDSwNbA2QDaoNtg32DgQOJA5aDpAOng64DswO8A8ADyAPOg9kD6oP+hA2EFgQehCgENYRChE8EWARphHEEeISAhIyEkYSWhJwEpYSuBLqExQTPhNsE6oT5hQAFCwUThRyFJgUzhTsFQ4VRBV0FaQV2BYcFl4Wnhb4Fz4XchemF9wYIhg2GEoYYBiMGL4Y+BkeGUQZbhmoGeAaChowGlYafhq2GtAa+BskG0YbdhugG94cCBxIHHgcphzYHQodQB12Hagd2h4AHjIeVB6GHqQe2B7+Hz4fYh+cH8ggCiAqIGAgkiDSIQohVCGKIc4iCCJOInAimCK2ItwjBCMsI0AjVCNwI5AjsiPkI/4kCiQuJFAkfCSmJLwk0CTwJQ4lJCU4JVYlcCWIJZwluiXgJggmOCZYJoAmpCbOJvgnHidQJ4QntCfgKBIoWCiEKKYo3CkIKTYpWimYKdYqGCpYKq4rAitCK4IrpCvWK/AsGCwwLFgskCzKLO4tFC1ALXItpC3aLgQuMC5mLpwuwi7oLwgvJi9WL3Qvki+2L9ov+jAaMEgwkDDYMPoxLDFKMWQxfDGmMb4x2DHoMfgyEjImMkQyYDKCMpYyxjL0MwwzOjNyM34zqjPGM/g0IjRENGY0ljSsNMg07jUcNSw1UjVoNZA1xjXcNgA2GjY6NlY2bjaSNqY2xjbuNwA3IDdYN3Q3jDeqN8I34DgCOCo4Sjh4OKQ4zDj2OSg5VDlkOYY5tDnUOgI6GDpAOlY6dDqMOqI6wjrUOvo7Ijs0O1Y7jDukO7w72jvwPAw8LDxSPHA8nDzGPOo9MD1iPXg9pD3aPfY+Ij5IPng+nj7EPuI/Fj8sP1Q/fD+0P9o/+EAWQCxAQkBaQHBAoEDIQOpBCEEoQUZBXkF0QZJBrkHUQfRCGkJAQl5CfEKIQpRCwkLwQwxDKENSQ3hDoEPIQ+pEDkQwRFREiES+ROJE/EUkRVRFgkWsRdhF9kYQRhBGEEYQRhBGHEYoRkBGWkZwRppGxkbsRwJHHkcyR2BHxkfWR+ZH9Ef0SB5IOEhkSIpInEjYSQJJKkk6SXBJpknASepKEEogSlxKhkrKSwpLIktOS4RLwkvmTAhMQkyGTM5NOk12TdhOOk6ATrZPCE9WT8pQMlCAUJhQsFDIUN5Q9lEMUSJROFFOUWhRglGcUbZRwlHYUfJSLlJkUopS2lMcUxxTHFMcUzpTVFOQU9BUGlQmVDRUQFRMVFpUZlSCVJBUnlSsVLphrmHqYiBicGKWYthjFGNQY2RjeGOMY6RjsmPKY/BkAGQOZBxkKmQ4ZGhkeGSwZOplBmUyZWBlcmWwZdxmBGYyZkZmema0ZtBm/mcqZzxnfGekZ85n/mgsaFpoamigaNZo8GkcaUJpVGmQabpp5GoSaiJqWGqOaqhq0mr4awhrRGtua5ZrxGvSa+Br7mv8bDhsVmxmbHZskGyqbLxszmzgbPJtJG1WbWRteG2MbaBtrm3Ibdxt7m3+bgxuIm4yblZuZm6Gbppurm7Cbtpu6G78bwpvJm9Eb2ZvdG+Eb5JvoG+ub+hwHHBEcGJwhHC6cM5xAHEwcWZxnnG+cdxx8nIkckRyeHKicrRy2AAFAFsAAAJPAsYAAwAGAAkADAAPAAAzESERAQMRGwERJyETFQMhWwH0/vvc8d0P/lDY2AGwAsb9OgFjAUf9cgFH/rkCjgn+vx/+wAAAAgA9//gA0QLGAAUADwAANycRMxEHFiImNTQ2MhYVFG0RVxEEPissPCzezAEc/uTM5iwfHi0tHh8AAAAAAgBCAc8BWgLGAAMABwAAEzUzFTM1MxVCTnxOAc/39/f3AAAAAgAhAAACvwLGABsAHwAAITcjByM3IzUzNyM1MzczBzM3MwczFSMHMxUjBwMHMzcBWz61PVA+dIs2eI88Tzy0PU48dIs1eJA9eTW0NcjIyEmrScHBwcFJq0nIAbyrqwAAAwAt/6gB3gMeACAAJwAuAAAXNS4BJzMWFzUnJjU0Njc1MxUeARUjJicVFx4BFRQGBxUTNCYnFT4BARQWFzUOAe1SbAJWDV0immpSNkhjVg1IGVFRZ1RlMjMrOv7/LzcvN1hQCWtcahL5DT6MUF8GTU8LXUpNEeoKIWRLWGIGTwEJLjoW5QU5AZQpNRjYBTYABQAg//gDvwLOAAMADwAZACUALwAAISMBMwMiJjU0NjMyFhUUBicyNjQmIyIGFBYlIiY1NDYzMhYVFAYnMjY0JiMiBhQWAT1dAcJdBVJzc1JRdHRRMEZGMDJERP4dUnNzUlF0dFEwRkYwMkREAsb9MnRRUnNzUlF0TkdgR0ZiRv50UVJzc1JRdE5HYEdGYkYAAwBC//YC6wLSABkAJAAyAAAFIiY1NDY/ASY1NDYyFhUUBxc3MwcXIycOAScyNjcnBw4BFRQWAxQeARc3PgE1NCYjIgYBHGF5UkUFVmiaYomXVGSAuXF6OWk/L0wusQ05OE8NGBoeBTQzMiooOApzWUZdKANQUUZbX0ZpRZRrorR2Qz1OMTesBx5CMDlEAesXLBwcAxswJSo2MAAAAQBCAc8AkALGAAMAABM1MxVCTgHP9/cAAQAv/2AA9QMgAAcAABcjJhA3MwYQ9UaAgEZ5oOkB7unr/hYAAQAd/2AA4wMgAAcAABcjNhAnMxYQY0Z5eUaAoOsB6uvp/hIAAQAnAXQBkQLGAA4AABMnNyc3FzUzFTcXBxcHJ442TX4TgEN/FX9PNk8BdCdrKkAqgIApPyprJ2sAAAAAAQAmAE8BzQH0AAsAADc1MzUzFTMVIxUjNSatTqysTvtNrKxNrKwAAAEAHP9xAMoAjgALAAA3ByM3JjU0NjIWFRS8ZzlDKSw8LBaljxQvHi0tHhYAAQBBAO0BQAFDAAMAADc1IRVBAP/tVlYAAQA0//gAyACOAAkAABYiJjU0NjIWFRSdPissPCwILB8eLS0eHwAAAAEAFf+SAegCxgADAAAXATMBFQGCUf5+bgM0/MwAAAAAAgA8//YCMwLSAAwAGgAABSImPQE0NjIWHQEUBicyNj0BNCYjIgYdARQWATdvjI3cjo5uSlxcSklcXAqVdsZ2lZZ1xnaVVGJVxlViYlXGVWIAAAAAAQAIAAAA5wLGAAUAADMRIzczEZGJRpkCcVX9OgAAAAABADAAAAH9AtIAIwAAJRUhNTQ+BDc+ATU0JiMiBhUjNDYzMhYVFAYHDgQHAf3+NBccPCJQDUc3SDo9VliFZV59SloRPiIpFwVTUyIlQy45GzkJNEc6OENKQmR8bGRMa0EMKxolKRgAAAEALP/2AhEC0gAoAAAFIiY1Mx4BMzI2NTQmKwE1MzI2NzQmIyIGFSM0NjMyFhUOAQceARUUBgEpapNXBF5EPlJTSDU5OUkBSTc/VliIZV17ATUqNj6CCoFhP09EPEBAT0AzMkBKQmZ6a1gzUhYWWzxddAAAAgARAAACQwLGAAoADQAAITUhNQEzETMVIxUBIREBi/6GAYVLYmL+oAEKwUUBwP5MUcEBEgEyAAABACT/9gIDAsYAHAAABSImJzMeATMyNjU0JiMiBycTIRUhBzYzMhYVFAYBEmCMAlgMUjhBWFRBWS1SSQFM/vknNEhjf4oKeFI0QlhAQVhIGAF7VMsli2pegwAAAAIAJP/2AgUCxgAPABkAAAQiJjU0NjcBMwM2MzIWFRQHMjY0JiMiBhQWAXzOiiknAQNt2RIKWYXwQFhYQEFYWAqIYjRTLgEx/v8CiF1jNlp+WlmAWQAAAAABAB0AAAHvAsYABgAAMyMBITUhFZ1gAUv+lQHSAnJUSAAAAAADAC//9gIMAtIAEwAfACsAAAUiJjU0NyY1NDYzMhYVFAcWFRQGJzI2NTQmIyIGFRQWEzI2NTQmIyIGFRQWAR5oh3BJcVdYb0hvhWlGUVFGRFRURDQ+PTUzQEAKfmGCNzRZUGdnUFozN4JhflJQPT5QUT08UQFoPSwuOjstKz4AAAIAKwAAAgwC0gAPABcAADMTBiMiJjU0NjIWFRQGBwESMjY0JiIGFErbCxFZhYnOiikn/vwiglhYglcBAgGIXGSJiGI0Uy7+zQFNWYBZWYAAAgA///gA0wIAAAkAEwAAEiImNTQ2MhYVFAIiJjU0NjIWFRSoPissPCwrPissPCwBaiwfHi0tHh/+YiwfHi0tHh8AAAACACz/cQDaAgAACwAVAAA3ByM3JjU0NjIWFRQCIiY1NDYyFhUUzGc5QyksPCwrPissPCwWpY8ULx4tLR4WAT0sHx4tLR4fAAABACAAJQGKAh8ABQAAAQcXIyc3AYr9/W39/QIf/f39/QAAAAACAEQAjwHsAbUAAwAHAAA3NSEVJTUhFUQBqP5YAaiPTEzZTU0AAAAAAQAhACUBiwIfAAUAAAEnMxcHIwEe/W39/W0BIv39/QACACH/+AHMAtIAHwApAAA3NTQ3PgE1NCYjIgYVIzQ2MzIWFRQGBw4GHQEGIiY1NDYyFhUUvlsxLEM1PEtWfl9bczovBBcKEwgLBA0+Kyw8LOwUQEIkNig0Rkk8W354VDxUJAMSCBALDw8ICPQsHx4tLR4fAAIAL//2AwgC0gAvADsAAAUiJjU0NjMyFhUUBiMiJw4BIyImNTQ2MzIWFzczBwYzMjY1NCYjIgYVFBYzMjcVBicyNjc2JiMiBgcGFgGMnr/nnpPBZ0tQGRNIJUJYdlQrPgoMTDIQNy82mXaCu5d/aU9Vdy9HCQoxMi9GCQoyCsaVp9qujnl+PBohXk9dfSodPu5PXFtwibKOfZ0nRyHuQTE8UUExPFEAAAIABgAAAsgCxgAHAAoAADMBMwEjJyEHAQMhBgE6TQE7YVz+tVoA/4ABAQLG/TrPzwJI/tsAAAAAAwBeAAACSgLGAAwAFQAeAAAzETMyFhUUBxYVFAYjJzMyNjU0JisBNTMyNjU0JisBXulgdEx7g2uhpUZJSUWmjDhBQjeMAsZuTmIvLX1adVRBNzZDUD0xL0AAAAABAC3/9ALWAtIAFwAABSImEDYzMhYXBy4BIyIGFBYzMjY3Fw4BAZyZ1taZZaQxTiZ6THSdnXRMeiZOMaQM1QE01VxQLz1GouqiRj0vUFwAAAIAXgAAAqQCxgAHAA8AADMRMzIWEAYjJzMyNjQmKwFezKPX16Nvb3+dnX9vAsbK/s7KV5fqlwAAAQBeAAAB/ALGAAsAADMRIRUhFSEVIRUhFV4Bnv6/AQX++wFBAsZY11jnWAABAF4AAAH7AsYACQAAMxEhFSEVMxUjEV4Bnf7A/f0CxljXWP7BAAAAAQAu//QCwwLSABkAAAUiJjU0NjMyFwcmIgYVFBYzMjc1IzUhEQ4BAayn19Seo2g+VfCdn4J6Q8kBIy+UDNKdm9RjQ06hdnifNb5X/sIxMwABAF4AAAKdAsYACwAAMxEzESERMxEjESERXl0BhV1d/nsCxv7RAS/9OgFA/sAAAAABAF4AAAC7AsYAAwAAMxEzEV5dAsb9OgABABb/9AG5AsYADwAAFyImNTMUFjMyNjURMxEUBulbeFxFMTNCXHYMa182PkBEAfj9/mlnAAAAAAEAXgAAArYCxgAKAAAhAREjETMRATMJAQIz/odcXAE2ef6uAZ8BUv6uAsb+zAE0/q7+jAABAF4AAAISAsYABQAAMxEzESEVXl0BVwLG/ZJYAAAAAAEAXgAAAxcCxgALAAATMwkBMxEjEQkBESNeVQEHAQlUXP8A/wBdAsb+ngFi/ToCKP6oAVj92AAAAQBeAAACuwLGAAkAACEjAREjETMBETMCu1D+UF1RAbBcAin91wLG/dcCKQACAC3/9AMLAtIACQATAAAlMjY0JiMiBhQWFyImEDYzMhYQBgGcdZ2ddXSdnXSZ1taZmtXVTKLqoqLqoljVATTV1f7M1QAAAAACAF4AAAIrAsYACQARAAAAFAYrAREjETMyEjQmKwERMzICK4dtfF3ZbStRR3x8RwJGxH/+/QLG/uF6Tv7qAAAAAgAt//QDPgLSAA4AHQAABSImEDYzMhYVFAcXIycGJzI3JzcXNjU0JiMiBhQWAZyZ1taZmtVRhH9EYH9aQ3E5dTiddXSdnQzVATTV1ZqDZno+SlgwaUBtS2B1oqLqogAAAgBeAAAChgLGAA0AFQAAMxEzMhYVFAYHASMBIxkBMzI2NCYrAV7yYnJdUwESdf7vRYo+REQ+igLGa1lOZAz+vAFD/r0BljdqOQAAAAEAJP/0Af8C0gAjAAAFIiYnNxYzMjY1NC8BLgE1NDYzMhYXByYjIgYUFh8BHgEVFAYBHVWHHUs/cTlKZl5UTX1hQWwiRDtSNkoyOVZSU38MSDg4YTkxUiYkH11IVmc1LDxGN1YyFSEfYkxZbAAAAAABABEAAAImAsYABwAAMxEjNSEVIxHu3QIV3QJuWFj9kgAAAAABAFX/9AKBAsYADwAABCImNREzERQWMjY1ETMRFAHn+JpdZKpkXQydgwGy/kxfZ2dfAbT+ToMAAAEACAAAArMCxgAGAAAhATMbATMBATf+0Wfv8GX+0gLG/csCNf06AAABABcAAAOcAtIACwAAIQsBIwMzGwMzAwKHrq1TwmGUzc2VYcIB4v4eAsb91gI2/coCKv06AAAAAAEABAAAApoCxgALAAAzIwkBMxsBMwkBIwN2cgES/vlv0dFv/voBEXHaAWcBX/7rARX+of6ZARwAAQAPAAAClALGAAgAACERATMbATMBEQEj/uxv09Rv/usBLQGZ/sQBPP5m/tQAAAAAAQAiAAACKALGAAkAADM1ASE1IRUBIRUiAYH+igHx/n8Biz4CMFg+/dBYAAABAFz/YAEXAyAABwAAFxEzFSMRMxVcu21toAPASPzQSAAAAAABABX/kgHoAsYAAwAAEwEjAWYBglH+fgLG/MwDNAAAAAEAGv9gANUDIAAHAAATESM1MxEjNdW7bW0DIPxASAMwSAAAAAEANAH0AWQCxgAGAAATIzczFyMnfEh+NH5JUAH00tKEAAAAAAEANv+3Ad4AAAADAAAXNSEVNgGoSUlJAAH/mgIwAGYC7gADAAATJzMXIIZuXgIwvr4AAAACACr/9gIlAf4ADwAZAAAFIiY0NjMyFhc1MxEjNQ4BJzI2NCYjIgYUFgEfaI2NaDdfGlZWGl8qSmBgSktgYAqY2JgxJk3+DE0mMU9ommhommgAAAACAFH/9gJMAu4ADwAXAAAFIiYnFSMRMxE+ATMyFhQGJjI2NCYiBhQBVzdfGlZWGl83aI2Nv5RgYJRgCjEmTQLu/rkmMZjYmE9ommhomgAAAAEAKv/2AhcB/gAXAAAFIiY0NjMyFhcHLgEjIgYUFjMyNjcXDgEBMHGVlXFMeSJLFlE1TWJiTTVRFksieQqW3JZIPiosNGiYaDQsKj5IAAAAAgAq//YCJQLuAA8AGQAABSImNDYzMhYXETMRIzUOAScyNjQmIyIGFBYBH2iNjWg3XxpWVhpfKkpgYEpLYGAKmNiYMSYBR/0STSYxT2iaaGiaaAAAAgAq//YCHAH+ABMAGgAABSImNTQ2MzIWFRQHIR4BMzI3FwYBIS4BIyIGAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtdCpRwb5WHdA8LRl5XL3cBOTxHRwAAAAABABEAAAFiAvQAFQAAMxEjNTM1NDYzMhcVJiMiBh0BMxUjEXtqalRFKSUXJysokZEBpU9lS1ANTAomL1xP/lsAAgAq/yUCIwH+AAcAIwAANjI2NCYiBhQTIiYnNxYzMjY9AQ4BIyImNTQ2MzIWFzUzERQG4JZeX5RfpE18IjxCbUZhG1w3aYyNaDdcG1aNUWOYY2OY/nE5LTxUWFU5KDCTbGuTMCdN/il5fwAAAQBRAAACAwLuABIAADMjETMRNjMyFhURIxE0JiMiBhWnVlYzbFVoVUA2PlMC7v65V25c/swBJz9JYlUAAgA/AAAAuQL0AAkADQAAEiImNTQ2MhYVFAMRMxGXNCQkNCJoVgJ6IxoZJCQZGv1jAfT+DAAAAAAC/+//JQDBAvQADAAWAAATERQGIyInNRYzMjURNiImNTQ2MhYVFK9UQxcSEA1NRjQkJDQiAfT9yktOA00CVQIshiMaGSQkGRoAAAAAAQBRAAACKgLuAAoAACElFSMRMxE3MwcBAbb+8VZW2nL2AS36+gLu/kPD3f7pAAAAAQBRAAAApwLuAAMAADMRMxFRVgLu/RIAAQBRAAADKwH+ACAAACERNCYjIgYHESMRNCYjIgYdASMRMxU2MzIXPgEzMhYVEQLVMzA8SwJWMy8+TFZWMGdyKBRYOFFeASY+S15R/wABJj9KY1T4AfRNV2sxOm5d/s0AAQBRAAACAwH+ABIAADMRMxU2MzIWFREjETQmIyIGHQFRVjNsVWhVQDY+UwH0TVduXP7MASc/SWJV+AAAAgAp//YCNAH+AAkAEQAABSImNDYzMhYUBiYyNjQmIgYUAS9xlZVxcJWVvZpgYJphCpfal5fal1BomGhomAAAAAIAUf8vAkwB/gAPABcAABcjETMVPgEzMhYUBiMiJicWMjY0JiIGFKdWVhpfN2iNjWg3XxpZlGBglGDRAsVNJjGY2JgxJghommhomgACACr/LwIlAf4ADwAZAAAFIxEOASMiJjQ2MzIWFzUzAzI2NCYjIgYUFgIlVhpfN2iNjWg3XxpW+UpgYEpLYGDRAR4mMZjYmDEmTf5RaJpoaJpoAAABAFEAAAFaAfkADwAAMxEzFT4BMzIXFSYjIgYdAVFWDlEtFhESHTRQAfRhLjgEWQhaUvgAAQAk//YBlgH+ACMAABciJic3HgEzMjY1NCYvASY1NDYzMhcHJiMiBhUUFh8BFhUUBuhFaBdGDkYrJTInMDJ9Y0lyM0ApPyIxHyg3iGEKOzknJSokHxskDxAkbj5LVyw5IRsZIwwRKmlGUAAAAQAQ//sBYAJ/ABUAAAUiJjURIzUzNTMVMxUjERQWMzI3FQYBE0VUampWkJAoKyYXJAVOSwERT4uLT/76LyYKTQwAAAABAEr/9gHyAfQAEgAABSImNREzERQWMzI2PQEzESM1BgECUmZWPTQ8T1ZWMQpvXAEz/to/SmNU+P4MTVcAAAAAAQAGAAACHAH0AAYAADMDMxsBMwPt52Crq2DnAfT+hQF7/gwAAQAMAAAC7wH0AAwAACELASMDMxsBMxsBMwMB+Xx7TKpaeX1CfXlbqgFn/pkB9P6TAW3+kwFt/gwAAAAAAQAGAAACCwH0AAsAACEnByM3JzMXNzMHFwGhmJhrzbxoiolpvc29vf33tbX3/QAAAQAI/y8CHgH0AAcAABcjNwMzGwEz1mBt21+sq2DR6wHa/oQBfAAAAAEAKAAAAb4B9AAJAAAzNQEhNSEVASEVKAEe/uYBif7iASdEAWFPRf6gTwAAAQAe/2ABIgMgACQAAAUjIiY9ATQmKwE1MzI2PQE0NjsBFSMiBh0BFAYHHgEdARQWOwEBIjxFOhcjDw8jFzlFPTAlGBcfHhgYJTCgRknmJSJIICbnSUZIISjhMDAODjEw4CkgAAEAXP+SAKsCxgADAAAXETMRXE9uAzT8zAAAAAABABr/YAEeAyAAJAAAFyM1MzI2PQE0NjcuAT0BNCYrATUzMhYdARQWOwEVIyIGHQEUBlY8MCUYGB4fFxglMD1FORcjDw8jFzqgSCAp4DAxDg4wMOEoIUhGSecmIEgiJeZJRgAAAQBFAOYBWQFdAAkAAD8BMxc3MwcjJwdFNy5RG0M3LlIa5nc7O3c6OgAAAAACADf/LwDLAgAABQAPAAATFxEjETc2IiY1NDYyFhUUnBBWEDo+Kyw8LAEYzP7jAR3MUiwfHi0tHh8AAAACACz/qAItAkwAGgAhAAAFNS4BNTQ2NzUzFR4BFyMuAScRPgE3Mw4BBxUDFBYXEQ4BARVmg4NmNlV4FVwPRzAwRw9cFXhVx1BBQk9YUAqTZWSUClBPCGRNKzgG/pkHOCtNZQdPAVJFZAoBZQpiAAAAAQAzAAACBQLSACIAABM1MyY1NDYzMhYXIy4BIgYVFBczFSMWFRQHIRUhNTM2NTQnMz4Wdl5ddwJWAkZwRhm/rRglATb+Lj4vHgFQN08vVXh9WjhLRjYoUzdPMUsxVFQyRR9mAAEAHgAAAoMCxgAWAAATNTMDMxsBMwMzFSMVMxUjFSM1IzUzNVau5mfLy2jlrc/Pz1bQ0AEsNgFk/rwBRP6cNks2q6s2SwAAAAIAXP+SAKsCxgADAAcAABcRMxEDETMRXE9PT24Bav6WAcoBav6WAAACADX/JQGXAtIAKwA3AAAXIiYnMxYzMjYnJi8BJjQ3JjU0NjMyFhcjJiMiBhUUHgIfARYVFAcWFxQGAxQfAT4BNTQvAQ4B70JhCFAPTCUxAQRdP29rZ1RHQVkIUA9DIykPHxsXP3BtZQRdsk8HNzdPBzc320RHRS4mTiweNOA0PWRCUERHRSoiFiMbEQweNHBzMT5tRFUB2kQkBBU1LUMlAxQ1AAL/VQJUAKsCyQAJABEAAAMiJjQ2MzIWFAYyIiY0NjIWFHAZIiIZGCIi4TAjIzAiAlQiMCMjMCIiMCMjMAAAAAADAC3/9AMLAtIACQATACkAACUyNjQmIyIGFBYXIiYQNjMyFhAGJyImNDYzMhYXByYjIgYUFjMyNxcOAQGbeq+venmurnmX19eXmNjYlVBxcVA4Whg9JkczR0czSCU9GFo7rvSurvSuR9gBLtjX/tDXr3CgcTQuIkBKZkk/Ii00AAIAKwGUAV8CzAANABUAABMiJjQ2MzIXNTMRIzUGJjI2NCYiBhS6PFNTPEAfRkYfWEwxMUwwAZRcgFwsJv7UJiw/NVA1NVAAAAIAKwAhAa4B0wAFAAsAAD8BMwcXIyU3MwcXI9iNSXR0Sf7GjUl0dEn62dnZ2dnZ2QAAAAABAEEA7QFAAUMAAwAANzUhFUEA/+1WVgAEAC3/9AMLAtIACQATACAAKQAABSImEDYzMhYQBicyNjQmIyIGFBY3ETMyFhUUBxcjJyMVNTMyNjU0JisBAZuX19eXmNjYmHqvr3p5rq4DizQ+T4dVgxY8Fx0cGDwM2AEu2Nf+0NdHrvSurvSubgF1PTBNFqWfn9wYFBUWAAAAAAH/XwKBAKECxgADAAADNSEVoQFCAoFFRQAAAAACACwBxwEvAsoACQARAAATMjY0JiMiBhQeASImNDYyFhSuHCcnHB0nJ1NsTExsSwIFJzgoKDgnPktsTExsAAAAAQAgAZoBPwNRACQAAAEVITU0PgY3PgE1NCYjIgYVIzQ2MzIWFRQGBw4DBwE//uEICRcMIQwoBCYiJR4hKkdUPzlPLDIGLBMYBAHeRBkRIRgcEBoJGwMcKh0cIycgPk5EPjFCJQQeDxsNAAAAAQAdAZQBTANRACUAABIiJjUzHgEzMjY1NCYrATUzMjY3NiYjIgYVIzQ2MzIWFQYHFhUU+4JcRQMxJSEpLCUiIiAkAQEmHCEsRlY9PkoBM0ABlE5AIyciHiAjPCAbGiAnIEBMRDc+HxxJOQAAAf+aAjAAZQLuAAMAAAM3MwdmXW6GAjC+vgAAAAEAHv9IAggCxgAMAAAFESImNDYzIREjESMRAP9dhIRdAQlPa7gBvIS6hPyCAy/80QAAAAABAD0AxQDRAVsACQAANiImNTQ2MhYVFKY+Kyw8LMUsHx4tLR4fAAAAAf+V/yUAawADABcAAAc1FjMyNjU0IyIHJzczBzYzMhYVFAYjImseLh0nLxcVITU2Ig8ZJC1LNzXMNxEVFB4KFVc4BykjKzYAAQALAZoAqANKAAUAABMRIzczEWJXNGkBmgFrRf5QAAACACoBlAFkAswACQARAAATIiY0NjMyFhQGJjI2NCYiBhTHQ1paQ0JbW2hMMTFMMAGUWoRaWoRaQTRONDROAAAAAgAvACEBsgHTAAUACwAAARcHIzcnIxcHIzcnASWNjUl0dGSNjUl0dAHT2dnZ2dnZ2dkAAAQACwAAAv0CxgAFAAkAFAAXAAATESM3MxEDIwEzEzUjNRMzETMVIxUnMzViVzRpK1EB9FEM3eQ/OjrNhwEWAWtF/lD+6gLG/TtrOAEN/vtAa6udAAMACwAAAucCxgAFAAkALgAAExEjNzMRAyMBMxMVITU0PgY3PgE1NCYjIgYVIzQ2MzIWFRQGBw4DB2JXNGkrUQH0UXb+4QgJFwwhDCgEJiIlHiEqR1Q/OU8sMgYsExgEARYBa0X+UP7qAsb9f0QZESEYHBAaCRsDHCodHCMnID5ORD4xQiUEHg8bDQAABAAdAAADdgLNACUAKQA0ADcAABIiJjUzHgEzMjY1NCYrATUzMjY3NiYjIgYVIzQ2MzIWFQYHFhUUAyMBMxM1IzUTMxEzFSMVJzM1+4JcRQMxJSEpLCUiIiAkAQEmHCEsRlY9PkoBM0BWUQH0UQzd5D86Os2HARBOQCMnIh4gIzwgGxogJyBATEQ3Ph8cSTn+qQLG/TtrOAEN/vtAa6udAAIAJv8kAdEB/gAfACkAAAEVFAcOARUUFjMyNjUzFAYjIiY1NDY3PgY9ATYyFhUUBiImNTQBNFsxLEM1PEtWfl9bczovBBcKEwgLBA0+Kyw8LAEKFEBCIzcoNEZJPFt+eFQ8VCQDEggQCw8PCAj0LB8eLS0eHwAAAAMABgAAAsgDnwAHAAoADgAAMwEzASMnIQcBAyEDIyczBgE6TQE7YVz+tVoA/4ABAV5IcmwCxv06z88CSP7bAd+dAAAAAwAGAAACyAOfAAcACgAOAAAzATMBIychBwEDIQM3MwcGATpNATthXP61WgD/gAEBm05scgLG/TrPzwJI/tsB352dAAADAAYAAALIA6QABwAKABAAADMBMwEjJyEHAQMhATU3FxUnBgE6TQE7YVz+tVoA/4ABAf7apqamAsb9Os/PAkj+2wHdTVdXTVcAAAAAAwAGAAACyAODAAcACgAeAAAzATMBIychBwEDIQE3PgEzMhYzMjczBw4BIyImIyIHBgE6TQE7YVz+tVoA/4ABAf7TAwg6KBxYDSALQgQIOSkdVg0gDALG/TrPzwJI/tsB7xIrNCwsEyszLCwABAAGAAACyAOGAAcACgAUABwAADMBMwEjJyEHAQMhAyImNDYzMhYUBjIiJjQ2MhYUBgE6TQE7YVz+tVoA/4ABAfAZIiIZGCIi4TAjIzAiAsb9Os/PAkj+2wHuIjAjIzAiIjAjIzAAAAAEAAYAAALIA+EABwAKABIAGgAAMwEzASMnIQcBAyECIiY0NjIWFAYyNjQmIgYUBgE6TQE7YVz+tVoA/4ABAU5kR0dkSJc6Kio6KALG/TrPzwJI/tsBzkZkRkdiFCg6KSk6AAAAAv/pAAADYQLGAA8AEwAAITUjByMBIRUhFSEVIRUhFQEDMxEBw/h7ZwGpAc/+vwEF/vsBQf5hxcbPzwLGWNdY51gCbv61AUsAAgAt/yUC1gLSABcALwAABSImEDYzMhYXBy4BIyIGFBYzMjY3Fw4BBzUWMzI2NTQjIgcnNzMHNjMyFhUUBiMiAZyZ1taZZaQxTiZ6THSdnXRMeiZOMaTQHi4dJy4YFSA0NyIPGSQsSjc1DNUBNNVcUC89RqLqokY9L1BcwDcRFBUeChVXOAcpIys2AAACAF4AAAH8A58ACwAPAAAzESEVIRUhFSEVIRUDIyczXgGe/r8BBf77AUGuSHJsAsZY11jnWAMCnQAAAAACAF4AAAH8A58ACwAPAAAzESEVIRUhFSEVIRUDNzMHXgGe/r8BBf77AUHrTmxyAsZY11jnWAMCnZ0AAAACAF4AAAH8A6QACwARAAAzESEVIRUhFSEVIRUBNTcXFSdeAZ7+vwEF/vsBQf6LpqamAsZY11jnWAMATVdXTVcAAwBeAAAB/AOGAAsAFQAdAAAzESEVIRUhFSEVIRUBIiY0NjMyFhQGMiImNDYyFhReAZ7+vwEF/vsBQf7BGSIiGRgiIuEwIyMwIgLGWNdY51gDESIwIyMwIiIwIyMwAAAAAv/0AAAAuwOfAAMABwAAMxEzEQMjJzNeXQ1IcmwCxv06AwKdAAAAAAIAXgAAASsDnwADAAcAADMRMxEDNzMHXl1KTmxyAsb9OgMCnZ0AAAAC/+cAAAEzA6QAAwAJAAAzETMRAzU3FxUnXl3UpqamAsb9OgMATVdXTVcAAAP/4gAAATgDhgADAA0AFQAAMxEzEQMiJjQ2MzIWFAYyIiY0NjIWFF5dnhkiIhkYIiLhMCMjMCICxv06AxEiMCMjMCIiMCMjMAAAAAADABwAAAKrAsYABwAPABMAADMRMzIWEAYjJzMyNjQmKwEDNSEVZcyj19ejb29/nZ1/b6YBRgLGyv7OyleX6pf+0FJSAAIAXgAAArsDgwAJAB0AACEjAREjETMBETMlNz4BMzIWMzI3MwcOASMiJiMiBwK7UP5QXVEBsFz+IQMIOigdVg4gC0IECDkpHVYNIAwCKf3XAsb91wIpTBIrNCwsEyszLCwAAAADAC3/9AMLA58ACQATABcAACUyNjQmIyIGFBYXIiYQNjMyFhAGAyMnMwGcdZ2ddXSdnXSZ1taZmtXVeEhybEyi6qKi6qJY1QE01dX+zNUDDp0AAAADAC3/9AMLA58ACQATABcAACUyNjQmIyIGFBYXIiYQNjMyFhAGAzczBwGcdZ2ddXSdnXSZ1taZmtXVtU5sckyi6qKi6qJY1QE01dX+zNUDDp2dAAADAC3/9AMLA6QACQATABkAACUyNjQmIyIGFBYXIiYQNjMyFhAGATU3FxUnAZx1nZ11dJ2ddJnW1pma1dX+wKampkyi6qKi6qJY1QE01dX+zNUDDE1XV01XAAAAAAMALf/0AwsDgwAJABMAJwAAJTI2NCYjIgYUFhciJhA2MzIWEAYBNz4BMzIWMzI3MwcOASMiJiMiBwGcdZ2ddXSdnXSZ1taZmtXV/rkDCDooHFgNIAtCBAg5KR1WDSAMTKLqoqLqoljVATTV1f7M1QMeEis0LCwTKzMsLAAEAC3/9AMLA4YACQATAB0AJQAAJTI2NCYjIgYUFhciJhA2MzIWEAYBIiY0NjMyFhQGMiImNDYyFhQBnHWdnXV0nZ10mdbWmZrV1f72GSIiGRgiIuEwIyMwIkyi6qKi6qJY1QE01dX+zNUDHSIwIyMwIiIwIyMwAAABADUAXgHCAeYACwAANyc3JzcXNxcHFwcnbTiPjziPjjiPjziOXjeNjDiMjDiMjTeMAAAAAwAu/+wDDALaAAkAEwAXAAAlMjY0JiMiBhQWFyImEDYzMhYQBhMBJwEBnXWdnXV0nZ10mdbWmZrV1bn9kjgCb0yi6qKi6qJY1QE01dX+zNUCs/1FNAK6AAIAVf/0AoEDnwAPABMAAAQiJjURMxEUFjI2NREzERQDIyczAef4ml1kqmRd9UhybAydgwGy/kxfZ2dfAbT+ToMCcZ0AAgBV//QCgQOfAA8AEwAABCImNREzERQWMjY1ETMRFAE3MwcB5/iaXWSqZF3+zk5scgydgwGy/kxfZ2dfAbT+ToMCcZ2dAAAAAgBV//QCgQOkAA8AFQAABCImNREzERQWMjY1ETMRFAE1NxcVJwHn+JpdZKpkXf5EpqamDJ2DAbL+TF9nZ18BtP5OgwJvTVdXTVcAAAMAVf/0AoEDhgAPABkAIQAABCImNREzERQWMjY1ETMRFAEiJjQ2MzIWFAYyIiY0NjIWFAHn+JpdZKpkXf56GSIiGRgiIuEwIyMwIgydgwGy/kxfZ2dfAbT+ToMCgCIwIyMwIiIwIyMwAAAAAAIADwAAApQDnwAIAAwAACERATMbATMBEQM3MwcBI/7sb9PUb/7rSk5scgEtAZn+xAE8/mb+1AMCnZ0AAAIAXgAAAisCxgAMABQAAAEUBisBFSMRMxUzMhYGNCYrAREzMgIrh218XV18bYdcUUd8fEcBY2GAggLGgYCfek/+6QAAAQBRAAACFAL0ACYAADMRNDYzMhYVFAYHHgEVFAYrATUzMjY1NCYrATUzMjY1NCYjIgYVEVF3VlR5Lio9RH9nMy9AVFRALRo3R0QyM0UCI1x1cFAxVBoZaDtaf1FOPDtPUUUxMkVJOP3eAAAAAwAq//YCJQLuAA8AGQAdAAAFIiY0NjMyFhc1MxEjNQ4BJzI2NCYjIgYUFhMnMxcBH2iNjWg3XxpWVhpfKkpgYEpLYGA5hm5eCpjYmDEmTf4MTSYxT2iaaGiaaAHrvr4AAwAq//YCJQLuAA8AGQAdAAAFIiY0NjMyFhc1MxEjNQ4BJzI2NCYjIgYUFhM3MwcBH2iNjWg3XxpWVhpfKkpgYEpLYGBBXW6GCpjYmDEmTf4MTSYxT2iaaGiaaAHrvr4AAwAq//YCJQL0AA8AGQAfAAAFIiY0NjMyFhc1MxEjNQ4BJzI2NCYjIgYUFhMXFScHNQEfaI2NaDdfGlZWGl8qSmBgSktgYF+fn58KmNiYMSZN/gxNJjFPaJpoaJpoAq9lT2VlTwAAAAADACr/9gIlAsIADwAZAC0AAAUiJjQ2MzIWFzUzESM1DgEnMjY0JiMiBhQWAzc+ATMyFjMyNzMHDgEjIiYjIgcBH2iNjWg3XxpWVhpfKkpgYEpLYGBPAwg6KB1XDSALQgMIOigdVw0gCwqY2JgxJk3+DE0mMU9ommhommgCDBIrNCwsEis0LCwABAAq//YCJQLJAA8AGQAjACsAAAUiJjQ2MzIWFzUzESM1DgEnMjY0JiMiBhQWAyImNDYzMhYUBjIiJjQ2MhYUAR9ojY1oN18aVlYaXypKYGBKS2BgERkiIhkYIiLhMCMjMCIKmNiYMSZN/gxNJjFPaJpoaJpoAg8iMCMjMCIiMCMjMAAABAAq//YCJQMPAA8AGQAhACkAAAUiJjQ2MzIWFzUzESM1DgEnMjY0JiMiBhQWEiImNDYyFhQGMjY0JiIGFAEfaI2NaDdfGlZWGl8qSmBgSktgYJFkR0dkSJc6Kio6KAqY2JgxJk3+DE0mMU9ommhommgB2kZkRkdiFCg6KSk6AAADACj/9gNcAf4AKQAwADwAABciJjU0NzY3NTQmIyIHJz4BMzIWFz4BMzIWFRQHIR4BMzI3FwYjIiYnBhMhLgEjIgYDMjY9AQYHDgEVFBbbVV7XNzs+MFkzQhtyQzdXFx5qPmSIAf5mAmFJajNESZVDbSI4YAE+ClU6O17qQEpcKzgtNQpWO4UYBgQbKj9RLTM9MS0sMod0DwtHXVcvdzYtYwE5PEdH/tU+PywGCAsmICMnAAACACr/JQIXAf4AFwAvAAAFIiY0NjMyFhcHLgEjIgYUFjMyNjcXDgEHNRYzMjY1NCMiByc3Mwc2MzIWFRQGIyIBMHGVlXFMeSJLFlE1TWJiTTVRFksiebYeLh0nLxcVITU2Ig8ZJC1LNzUKltyWSD4qLDRomGg0LCo+SMI3ERUUHgoVVzgHKSMrNgAAAAMAKv/2AhwC7gATABoAHgAABSImNTQ2MzIWFRQHIR4BMzI3FwYBIS4BIyIGNyczFwEtc5CScmWJAf5mAmFKaTNESf7CAT0KVTo7XXaGbl4KlHBvlYd0DwtGXlcvdwE5PEdHxb6+AAAAAwAq//YCHALuABMAGgAeAAAFIiY1NDYzMhYVFAchHgEzMjcXBgEhLgEjIgY/ATMHAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtdfV1uhgqUcG+Vh3QPC0ZeVy93ATk8R0fFvr4AAAADACr/9gIcAvQAEwAaACAAAAUiJjU0NjMyFhUUByEeATMyNxcGASEuASMiBhMXFScHNQEtc5CScmWJAf5mAmFKaTNESf7CAT0KVTo7XZyfn58KlHBvlYd0DwtGXlcvdwE5PEdHAYllT2VlTwAEACr/9gIcAskAEwAaACQALAAABSImNTQ2MzIWFRQHIR4BMzI3FwYBIS4BIyIGNyImNDYzMhYUBjIiJjQ2MhYUAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtdLBkiIhkYIiLhMCMjMCIKlHBvlYd0DwtGXlcvdwE5PEdH6SIwIyMwIiIwIyMwAAAAAAL/0AAAAKcC7gADAAcAADMRMxEDJzMXUVZRhm5eAfT+DAIwvr4AAAACAFEAAAEpAu4AAwAHAAAzETMRAzczB1FWSV1uhgH0/gwCML6+AAAAAv/dAAABGwL0AAMACQAAMxEzEQMXFScHNVFWK5+fnwH0/gwC9GVPZWVPAAAD/90AAAEbAs0AAwAPABsAADMRMxEDIiY1NDYzMhYVFAYzIiY1NDYzMhYVFAZRVo0aIyMaGSQkqxojIxoZJCQB9P4MAlQjGhkjIxkaIyMaGSMjGRojAAAAAgAq//YCNQLuABcAHwAAASMXFhUUBiMiJjU0NjMyFycjNTMnMxczAjI2NCYiBhQB3k5vNpVxb5aXaxYfL49hSV5JfPyaYWGaYQI+pFJObZeYbG6VBkdEbGz9xGiYaGiYAAAAAAIAUQAAAgMCwgASACYAADMRMxU2MzIWFREjETQmIyIGHQEDNz4BMzIWMzI3MwcOASMiJiMiB1FWM2xVaFVANj5TKwMIOigdVw0gC0IDCDooHVcNIAsB9E1Xblz+zAEnP0liVfgCURIrNCwsEis0LCwAAAAAAwAp//YCNALuAAkAEQAVAAAFIiY0NjMyFhQGJjI2NCYiBhQTJzMXAS9xlZVxcJWVvZpgYJphiIZuXgqX2peX2pdQaJhoaJgBgr6+AAMAKf/2AjQC7gAJABEAFQAABSImNDYzMhYUBiYyNjQmIgYUEzczBwEvcZWVcXCVlb2aYGCaYZBdboYKl9qXl9qXUGiYaGiYAYK+vgADACn/9gI0AvQACQARABcAAAUiJjQ2MzIWFAYmMjY0JiIGFBMXFScHNQEvcZWVcXCVlb2aYGCaYa6fn58Kl9qXl9qXUGiYaGiYAkZlT2VlTwAAAAADACn/9gI0AsIACQARACUAAAUiJjQ2MzIWFAYmMjY0JiIGFBE3PgEzMhYzMjczBw4BIyImIyIHAS9xlZVxcJWVvZpgYJphAwg6KB1XDSALQgMIOigdVw0gCwqX2peX2pdQaJhoaJgBoxIrNCwsEis0LCwAAAQAKf/2AjQCyQAJABEAGwAjAAAFIiY0NjMyFhQGJjI2NCYiBhQTIiY0NjMyFhQGMiImNDYyFhQBL3GVlXFwlZW9mmBgmmE+GSIiGRgiIuEwIyMwIgqX2peX2pdQaJhoaJgBpiIwIyMwIiIwIyMwAAADAC7/9gI5Af4ACQARABUAAAUiJjQ2MzIWFAYmMjY0JiIGFAkBJwEBNHGVlXFwlZW9mmBgmmEBrf4qKAHXCpfal5fal1BomGhomAEp/h8oAeAAAAACAEr/9gHyAu4AEgAWAAAFIiY1ETMRFBYzMjY9ATMRIzUGAyczFwECUmZWPTQ8T1ZWMXSGbl4Kb1wBM/7aP0pjVPj+DE1XAjq+vgAAAgBK//YB8gLuABIAFgAABSImNREzERQWMzI2PQEzESM1BgM3MwcBAlJmVj00PE9WVjFsXW6GCm9cATP+2j9KY1T4/gxNVwI6vr4AAAIASv/2AfIC9AASABgAAAUiJjURMxEUFjMyNj0BMxEjNQYDFxUnBzUBAlJmVj00PE9WVjFOn5+fCm9cATP+2j9KY1T4/gxNVwL+ZU9lZU8AAwBK//YB8gLJABIAHAAkAAAFIiY1ETMRFBYzMjY9ATMRIzUGAyImNDYzMhYUBjIiJjQ2MhYUAQJSZlY9NDxPVlYxvhkiIhkYIiLhMCMjMCIKb1wBM/7aP0pjVPj+DE1XAl4iMCMjMCIiMCMjMAAAAAIACP8vAh4C7gAHAAsAABcjNwMzGwEzJTczB9ZgbdtfrKtg/tddbobR6wHa/oQBfDy+vgACAFH/LwJMAu4ADwAXAAAXIxEzET4BMzIWFAYjIiYnFjI2NCYiBhSnVlYaXzdojY1oN18aWZRgYJRg0QO//rkmMZjYmDEmCGiaaGiaAAAAAAMACP8vAh4CyQAHABEAGQAAFyM3AzMbATMlIiY0NjMyFhQGMiImNDYyFhTWYG3bX6yrYP6FGSIiGRgiIuEwIyMwItHrAdr+hAF8YCIwIyMwIiIwIyMwAAADAAYAAALIA2oABwAKAA4AADMBMwEjJyEHAQMhATUhFQYBOk0BO2Fc/rVaAP+AAQH+3wFCAsb9Os/PAkj+2wICRUUAAAMAKv/2AiUCxgAPABkAHQAABSImNDYzMhYXNTMRIzUOAScyNjQmIyIGFBYDNSEVAR9ojY1oN18aVlYaXypKYGBKS2BgQgFCCpjYmDEmTf4MTSYxT2iaaGiaaAI8RUUAAAMABgAAAsgDlQAHAAoAFgAAMwEzASMnIQcBAyECIiY1MxQWMjY1MxQGATpNATthXP61WgD/gAEBPIhbOjlYOToCxv06z88CSP7bAdRXRy82Ni9HAAMAKv/2AiUC7gAPABkAKQAABSImNDYzMhYXNTMRIzUOAScyNjQmIyIGFBYSIiY9ATMVFBYyNj0BMxUUAR9ojY1oN18aVlYaXypKYGBKS2Bgo4hbOjlYOToKmNiYMSZN/gxNJjFPaJpoaJpoAf1YRw0NMDU1MA0NRwAAAAACAAb/JQLIAsYAFAAXAAAzATMBBhUUMzI3FQYjIiY1NDcnIQcBAyEGATpNATtcJBwcHTQoN09c/rVaAP+AAQECxv06OTchFkYaMidEPs/PAkj+2wADACr/JQIlAf4ADwAZACoAAAUiJjQ2MzIWFzUzESM1DgEnMjY0JiMiBhQWEyImNTQ+ATczBhUUMzI3FQYBH2iNjWg3XxpWVhpfKkpgYEpLYGD2KDYgGxpWXSYZHhwKmNiYMSZN/gxNJjFPaJpoaJpo/uAxJh44GRU6OSUWPxoAAAIALf/0AtYDnwAXABsAAAUiJhA2MzIWFwcuASMiBhQWMzI2NxcOAQM3MwcBnJnW1pllpDFOJnpMdJ2ddEx6Jk4xpIBObHIM1QE01VxQLz1GouqiRj0vUFwDDp2dAAAAAAIAKv/2AhcC7gAXABsAAAUiJjQ2MzIWFwcuASMiBhQWMzI2NxcOAQM3MwcBMHGVlXFMeSJLFlE1TWJiTTVRFksieWtdboYKltyWSD4qLDRomGg0LCo+SAI6vr4AAgAt//QC1gOkABcAHQAABSImEDYzMhYXBy4BIyIGFBYzMjY3Fw4BATU3FxUnAZyZ1taZZaQxTiZ6THSdnXRMeiZOMaT+9aampgzVATTVXFAvPUai6qJGPS9QXAMMTVdXTVcAAAIAKv/2AhcC9AAXAB0AAAUiJjQ2MzIWFwcuASMiBhQWMzI2NxcOAQMXFScHNQEwcZWVcUx5IksWUTVNYmJNNVEWSyJ5TJ+fnwqW3JZIPiosNGiYaDQsKj5IAv5lT2VlTwAAAAACAC3/9ALWA4YAFwAhAAAFIiYQNjMyFhcHLgEjIgYUFjMyNjcXDgEDIiY0NjMyFhQGAZyZ1taZZaQxTiZ6THSdnXRMeiZOMaRlGSIiGRgiIgzVATTVXFAvPUai6qJGPS9QXAMdIjAjIzAiAAACACr/9gIXAskAFwAhAAAFIiY0NjMyFhcHLgEjIgYUFjMyNjcXDgEDIiY0NjMyFhQGATBxlZVxTHkiSxZRNU1iYk01URZLInlMGSIiGRgiIgqW3JZIPiosNGiYaDQsKj5IAl4iMCMjMCIAAAACAC3/9ALWA6QAFwAdAAAFIiYQNjMyFhcHLgEjIgYUFjMyNjcXDgEDJzUXNxUBnJnW1pllpDFOJnpMdJ2ddEx6Jk4xpGWmpqYM1QE01VxQLz1GouqiRj0vUFwDDFdNV1dNAAAAAgAq//YCFwL0ABcAHQAABSImNDYzMhYXBy4BIyIGFBYzMjY3Fw4BAyc1FzcVATBxlZVxTHkiSxZRNU1iYk01URZLInlMn5+fCpbclkg+Kiw0aJhoNCwqPkgCSmVPZWVPAAAAAAMAXgAAAqQDpAAHAA8AFQAAMxEzMhYQBiMnMzI2NCYrATcnNRc3FV7Mo9fXo29vf52df2+apqamAsbK/s7KV5fql5FXTVdXTQAAAAADACr/9gK2Au4ADwAZAB0AAAUiJjQ2MzIWFxEzESM1DgEnMjY0JiMiBhQWATczBwEfaI2NaDdfGlZWGl8qSmBgSktgYAFnGFYyCpjYmDEmAUf9Ek0mMU9ommhommgCBKWlAAAAAwAcAAACqwLGAAcADwATAAAzETMyFhAGIyczMjY0JisBAzUhFWXMo9fXo29vf52df2+mAUYCxsr+zspXl+qX/tBSUgADACr/9gJsAu4ADwAZAB0AAAUiJjQ2MzIWFxEzESM1DgEnMjY0JiMiBhQWASE1IQEfaI2NaDdfGlZWGl8qSmBgSktgYAGL/r0BQwqY2JgxJgFH/RJNJjFPaJpoaJpoAfxEAAAAAgBeAAAB/ANqAAsADwAAMxEhFSEVIRUhFSEVATUhFV4Bnv6/AQX++wFB/pABQgLGWNdY51gDJUVFAAAAAwAq//YCHALGABMAGgAeAAAFIiY1NDYzMhYVFAchHgEzMjcXBgEhLgEjIgYDNSEVAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtdBQFCCpRwb5WHdA8LRl5XL3cBOTxHRwEWRUUAAAACAF4AAAH8A5UACwAXAAAzESEVIRUhFSEVIRUCIiY1MxQWMjY1MxReAZ7+vwEF/vsBQYuIWzo5WDk6AsZY11jnWAL3V0cvNjYvRwAAAwAq//YCHALuABMAGgAqAAAFIiY1NDYzMhYVFAchHgEzMjcXBgEhLgEjIgY2IiY9ATMVFBYyNj0BMxUUAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtd4IhbOjlYOToKlHBvlYd0DwtGXlcvdwE5PEdH11hHDQ0wNTUwDQ1HAAACAF4AAAH8A4YACwAVAAAzESEVIRUhFSEVIRUDIiY0NjMyFhQGXgGe/r8BBf77AUHPGSIiGRgiIgLGWNdY51gDESIwIyMwIgADACr/9gIcAskAEwAaACQAAAUiJjU0NjMyFhUUByEeATMyNxcGASEuASMiBjciJjQ2MzIWFAYBLXOQknJliQH+ZgJhSmkzREn+wgE9ClU6O12cGSIiGRgiIgqUcG+Vh3QPC0ZeVy93ATk8R0fpIjAjIzAiAAIAXv8lAfwCxgALABwAADMRIRUhFSEVIRUhFQciJjU0PgE3MwYVFDMyNxUGXgGe/r8BBf77AUFRKDcdHhhdXCQcHB0CxljXWOdY2zInHDUeEzk3IRZGGgACACr/JQIcAf4AJAArAAAFIiY1NDcGIyImNTQ2MzIWFRQHIR4BMzI3FwYHBhUUFjMyNxUGASEuASMiBgHALj80JDZzkJJyZYkB/mYCYUppM0QXBVEeGBscHf6WAT0KVTo7Xds5LDlADZRwb5WHdA8LRl5XLyAHaz4XHhY/GgIKPEdHAAACAF4AAAH8A6QACwARAAAzESEVIRUhFSEVIRUDJzUXNxVeAZ7+vwEF/vsBQc+mpqYCxljXWOdYAwBXTVdXTQAAAwAq//YCHAL0ABMAGgAgAAAFIiY1NDYzMhYVFAchHgEzMjcXBgEhLgEjIgY3JzUXNxUBLXOQknJliQH+ZgJhSmkzREn+wgE9ClU6O12cn5+fCpRwb5WHdA8LRl5XL3cBOTxHR9VlT2VlTwAAAgAu//QCwwOkABkAHwAABSImNTQ2MzIXByYiBhUUFjMyNzUjNSERDgEBNTcXFScBrKfX1J6jaD5V8J2fgnpDyQEjL5T++6ampgzSnZvUY0NOoXZ4nzW+V/7CMTMDDE1XV01XAAMAKv8lAiMC9AAHACMAKQAANjI2NCYiBhQTIiYnNxYzMjY9AQ4BIyImNTQ2MzIWFzUzERQGAxcVJwc14JZeX5RfpE18IjxCbUZhG1w3aYyNaDdcG1aNU5+fn1FjmGNjmP5xOS08VFhVOSgwk2xrkzAnTf4peX8Dz2VPZWVPAAAAAgAu//QCwwOVABkAJQAABSImNTQ2MzIXByYiBhUUFjMyNzUjNSERDgECIiY1MxQWMjY1MxQBrKfX1J6jaD5V8J2fgnpDyQEjL5QbiFs6OVg5OgzSnZvUY0NOoXZ4nzW+V/7CMTMDA1dHLzY2L0cAAAMAKv8lAiMC7gAHACMAMwAANjI2NCYiBhQTIiYnNxYzMjY9AQ4BIyImNTQ2MzIWFzUzERQGAiImPQEzFRQWMjY9ATMVFOCWXl+UX6RNfCI8Qm1GYRtcN2mMjWg3XBtWjQ+IWzo5WDk6UWOYY2OY/nE5LTxUWFU5KDCTbGuTMCdN/il5fwMdWEcNDTA1NTANDUcAAAACAC7/9ALDA4YAGQAjAAAFIiY1NDYzMhcHJiIGFRQWMzI3NSM1IREOAQMiJjQ2MzIWFAYBrKfX1J6jaD5V8J2fgnpDyQEjL5RfGSIiGRgiIgzSnZvUY0NOoXZ4nzW+V/7CMTMDHSIwIyMwIgADACr/JQIjAskABwAjAC0AADYyNjQmIgYUEyImJzcWMzI2PQEOASMiJjU0NjMyFhc1MxEUBgMiJjQ2MzIWFAbgll5flF+kTXwiPEJtRmEbXDdpjI1oN1wbVo1TGSIiGRgiIlFjmGNjmP5xOS08VFhVOSgwk2xrkzAnTf4peX8DLyIwIyMwIgAAAgAu/vMCwwLSABkAJQAABSImNTQ2MzIXByYiBhUUFjMyNzUjNSERDgEDNyY1NDYyFhUUDwEBrKfX1J6jaD5V8J2fgnpDyQEjL5SdJCAiMCILQAzSnZvUY0NOoXZ4nzW+V/7CMTP+/1UTIRgjIxgSEWYAAAADACr/JQIjAxgABwAjAC8AADYyNjQmIgYUEyImJzcWMzI2PQEOASMiJjU0NjMyFhc1MxEUBgIiJjU0PwEzBxYVFOCWXl+UX6RNfCI8Qm1GYRtcN2mMjWg3XBtWjTswIgtALSQgUWOYY2OY/nE5LTxUWFU5KDCTbGuTMCdN/il5fwMvIxgUDmdVEyEYAAIAXgAAAp0DpAALABEAADMRMxEhETMRIxEhERM1NxcVJ15dAYVdXf57HKampgLG/tEBL/06AUD+wAMATVdXTVcAAAAAAgBRAAACAwOkABIAGAAAMyMRMxE2MzIWFREjETQmIyIGFQM1NxcVJ6dWVjNsVWhVQDY+UyCmpqYC7v65V25c/swBJz9JYlUCCE1XV01XAAACABwAAALtAsYACwAPAAAzETMRIREzESMRIREDNSEVZV0BhV1d/numAtECxv7RAS/9OgFA/sACC0hIAAACAAsAAAIDAu4AEgAWAAAzIxEzETYzMhYVESMRNCYjIgYVEyE1IadWVjNsVWhVQDY+U6f+vQFDAu7+uVduXP7MASc/SWJVAUlEAAAAAv/gAAABOwODAAMAFwAAMxEzEQM3PgEzMhYzMjczBw4BIyImIyIHXl3bAwg6KB1WDiALQgQIOSkdVg0gDALG/ToDEhIrNCwsEyszLCwAAAAC/84AAAEpAsIAAwAXAAAzETMRAzc+ATMyFjMyNzMHDgEjIiYjIgdRVtkDCDooHVcNIAtCAwg6KB1XDSALAfT+DAJREis0LCwSKzQsLAAAAAL/7AAAAS4DagADAAcAADMRMxEDNSEVXl3PAUICxv06AyVFRQAAAAAC/9sAAAEdAsYAAwAHAAAzETMRAzUhFVFWzAFCAfT+DAKBRUUAAAAAAv/uAAABLAOVAAMADwAAMxEzERIiJjUzFBYyNjUzFF5dFohbOjlYOToCxv06AvdXRy82Ni9HAAAC/90AAAEbAu4AAwATAAAzETMREiImPQEzFRQWMjY9ATMVFFFWGYhbOjlYOToB9P4MAkJYRw0NMDU1MA0NRwAAAgAL/yUAuwLGAAMAFAAAMxEzEQciJjU0PgE3MwYVFDMyNxUGXl1RKDcdHhhdXCQcHB0Cxv062zInHDUeEzk3IRZGGgAD//z/JQC5AvQACQANAB4AABIiJjU0NjIWFRQDETMRByImNTQ+ATczBhUUMzI3FQaXNCQkNCJoVk0oNiAbGlZdJhkeHAJ6IxoZJCQZGv1jAfT+DNsxJh44GRU6OSUWPxoAAAAAAgBSAAAAxwOGAAMADQAAMxEzEQMiJjQ2MzIWFAZeXS4ZIiIZGCIiAsb9OgMRIjAjIzAiAAEAUQAAAKcB9AADAAAzETMRUVYB9P4MAAIAFv/0AjEDpAAPABUAABciJjUzFBYzMjY1ETMRFAYDNTcXFSfpW3hcRTEzQlx2XqampgxrXzY+QEQB+P3+aWcDDE1XV01XAAL/5f8lASMC9AAMABIAABMRFAYjIic1FjMyNRETFxUnBzWvVEMXEhANTSufn58B9P3KS04DTQJVAiwBAGVPZWVPAAAAAgBe/vMCtgLGAAoAFgAAIQERIxEzEQEzCQI3JjU0NjIWFRQPAQIz/odcXAE2ef6uAZ/+giQgIjAiC0ABUv6uAsb+zAE0/q7+jP7zVRMhGCMjGBIRZgAAAAIAUf7zAioC7gAKABYAACElFSMRMxE3MwcJATcmNTQ2MhYVFA8BAbb+8VZW2nL2AS3+xSQgIjAiC0D6+gLu/kPD3f7p/vNVEyEYIyMYEhFmAAAAAAIAXgAAAhIDnwAFAAkAADMRMxEhFQE3MwdeXQFX/l9ObHICxv2SWAMCnZ0AAgBRAAABKQPoAAMABwAAMxEzEQM3MwdRVkldboYC7v0SAyq+vgAAAAIAXv7zAhICxgAFABEAADMRMxEhFQE3JjU0NjIWFRQPAV5dAVf+4iQgIjAiC0ACxv2SWP7zVRMhGCMjGBIRZgACAD7+8wC2Au4AAwAPAAAzETMRAzcmNTQ2MhYVFA8BUVZpJCAiMCILQALu/RL+81UTIRgjIxgSEWYAAAACAF4AAAISAu4ABQAJAAAzETMRIRUDNzMHXl0BV/MYVjICxv2SWAJJpaUAAAIAUQAAAToC7gADAAcAADMRMxETNzMHUVYlGFYyAu79EgJJpaUAAAACAF4AAAISAsYABQAPAAAzETMRIRUDIiY0NjMyFhQGXl0BV3EZIiIZGCIiAsb9klgBVSIwIyMwIgAAAAACAFEAAAF3Au4AAwANAAAzETMREyImNDYzMhYUBlFWlhkiIhkYIiIC7v0SAT0iMCMjMCIAAgAoAAACJQLGAAUACQAAMxEzESEVAwU1JXFdAVe4/rsBRQLG/ZJYAafSVNIAAAAAAgAnAAABGwLuAAMABwAAMxEzERMHNTd2Vk/09ALu/RIBnp1OnAAAAAIAXgAAArsDnwAJAA0AACEjAREjETMBETMlNzMHArtQ/lBdUQGwXP6yTmxyAin91wLG/dcCKTydnQAAAAIAUQAAAgMC7gASABYAADMRMxU2MzIWFREjETQmIyIGHQETNzMHUVYzbFVoVUA2PlNlXW6GAfRNV25c/swBJz9JYlX4AjC+vgAAAAACAF7+8wK7AsYACQAVAAAhIwERIxEzAREzATcmNTQ2MhYVFA8BArtQ/lBdUQGwXP6XJCAiMCILQAIp/dcCxv3XAin8LVUTIRgjIxgSEWYAAAIAUf7zAgMB/gASAB4AADMRMxU2MzIWFREjETQmIyIGHQETNyY1NDYyFhUUDwFRVjNsVWhVQDY+U0UkICIwIgtAAfRNV25c/swBJz9JYlX4/vNVEyEYIyMYEhFmAAAAAAIAXgAAArsDpAAJAA8AACEjAREjETMBETMlJzUXNxUCu1D+UF1RAbBc/s6mpqYCKf3XAsb91wIpOldNV1dNAAACAFEAAAIDAvQAEgAYAAAzETMVNjMyFhURIxE0JiMiBh0BEyc1FzcVUVYzbFVoVUA2PlODn5+fAfRNV25c/swBJz9JYlX4AkBlT2VlTwAAAAEAXv8lArsCxgATAAABERQGIyInNRYyNj0BAREjETMBEQK7VEUrIhlMJf5cXVEBsALG/PhLTg1RCycuQgIa/dcCxv3XAikAAAEAUf8qAgMB/gAcAAAzETMVNjMyFhURFAYjIic1FjMyNjURNCYjIgYdAVFWM2xVaFRFHhgQFispQDY+UwH0TVduXP6PS04GTQQmLwFZP0liVfgAAAMALf/0AwsDagAJABMAFwAAJTI2NCYjIgYUFhciJhA2MzIWEAYBNSEVAZx1nZ11dJ2ddJnW1pma1dX+xQFCTKLqoqLqoljVATTV1f7M1QMxRUUAAAMAKf/2AjQCxgAJABEAFQAABSImNDYzMhYUBiYyNjQmIgYUEzUhFQEvcZWVcXCVlb2aYGCaYQ0BQgqX2peX2pdQaJhoaJgB00VFAAADAC3/9AMLA5UACQATAB8AACUyNjQmIyIGFBYXIiYQNjMyFhAGAiImNTMUFjI2NTMUAZx1nZ11dJ2ddJnW1pma1dVWiFs6OVg5Okyi6qKi6qJY1QE01dX+zNUDA1dHLzY2L0cAAwAp//YCNALuAAkAEQAhAAAFIiY0NjMyFhQGJjI2NCYiBhQSIiY9ATMVFBYyNj0BMxUUAS9xlZVxcJWVvZpgYJph8ohbOjlYOToKl9qXl9qXUGiYaGiYAZRYRw0NMDU1MA0NRwAAAAAEAC3/9AMLA58ACQATABcAGwAAJTI2NCYjIgYUFhciJhA2MzIWEAYDNzMHIzczBwGcdZ2ddXSdnXSZ1taZmtXVY0VjbeJFY21MouqiouqiWNUBNNXV/szVAw6dnZ2dAAAEACn/9gI0Au4ACQARABUAGQAABSImNDYzMhYUBiYyNjQmIgYUEzczByM3MwcBL3GVlXFwlZW9mmBgmmHiRWNt4kVjbQqX2peX2pdQaJhoaJgBgr6+vr4AAgAt//QETALSAAkAHwAAJTI2NCYjIgYUFgU1BiMiJhA2MzIXNSEVIRUhFSEVIRUBnHWdnXV0nZ0BhmSumdbWma5kAZ7+vgEG/voBQkyi6qKi6qJMdoLVATTVgnZY11jnWAAAAAMAKf/2A84B/gAcACQAKwAABSImJwYjIiY0NjMyFhc2MzIWFRQHIR4BMzI3FwYkMjY0JiIGFAEiBgchLgEC30dvI02KcZWVcURwJE2MZYkB/mYCYUppM0RJ/WuaYGCaYQJcO10MAT0KVQo7NG+X2pc8NHCHdA8LRl5XL3dQaJhoaJgBBEc8PEcAAAAAAwBeAAAChgOfAA0AFQAZAAAzETMyFhUUBgcBIwEjGQEzMjY0JisBPwEzB17yYnJdUwESdf7vRYo+REQ+ilVObHICxmtZTmQM/rwBQ/69AZY3ajmSnZ0AAAIAUQAAAYIC7gAPABMAADMRMxU+ATMyFxUmIyIGHQETNzMHUVYOUS0WERIdNFAQXW6GAfRhLjgEWQhaUvgCML6+AAAAAwBe/vMChgLGAA0AFQAhAAAzETMyFhUUBgcBIwEjGQEzMjY0JisBEzcmNTQ2MhYVFA8BXvJicl1TARJ1/u9Fij5ERD6KbSQgIjAiC0ACxmtZTmQM/rwBQ/69AZY3ajn8g1UTIRgjIxgSEWYAAgA//vMBWgH5AA8AGwAAMxEzFT4BMzIXFSYjIgYdAQM3JjU0NjIWFRQPAVFWDlEtFhESHTRQaCQgIjAiC0AB9GEuOARZCFpS+P7zVRMhGCMjGBIRZgAAAAMAXgAAAoYDpAANABUAGwAAMxEzMhYVFAYHASMBIxkBMzI2NCYrATcnNRc3FV7yYnJdUwESdf7vRYo+REQ+inCmpqYCxmtZTmQM/rwBQ/69AZY3ajmQV01XV00AAgA2AAABdAL0AA8AFQAAMxEzFT4BMzIXFSYjIgYdARMnNRc3FVFWDlEtFhESHTRQLp+fnwH0YS44BFkIWlL4AkBlT2VlTwAAAgAk//QB/wOfACMAJwAABSImJzcWMzI2NTQvAS4BNTQ2MzIWFwcmIyIGFBYfAR4BFRQGAzczBwEdVYcdSz9xOUpmXlRNfWFBbCJEO1I2SjI5VlJTf4BObHIMSDg4YTkxUiYkH11IVmc1LDxGN1YyFSEfYkxZbAMOnZ0AAAIAJP/2AZYC7gAjACcAABciJic3HgEzMjY1NCYvASY1NDYzMhcHJiMiBhUUFh8BFhUUBgM3MwfoRWgXRg5GKyUyJzAyfWNJcjNAKT8iMR8oN4hha11uhgo7OSclKiQfGyQPECRuPktXLDkhGxkjDBEqaUZQAjq+vgAAAAACACT/9AH/A6QAIwApAAAFIiYnNxYzMjY1NC8BLgE1NDYzMhYXByYjIgYUFh8BHgEVFAYBNTcXFScBHVWHHUs/cTlKZl5UTX1hQWwiRDtSNkoyOVZSU3/+9qampgxIODhhOTFSJiQfXUhWZzUsPEY3VjIVIR9iTFlsAwxNV1dNVwAAAAACACT/9gGWAvQAIwApAAAXIiYnNx4BMzI2NTQmLwEmNTQ2MzIXByYjIgYVFBYfARYVFAYDFxUnBzXoRWgXRg5GKyUyJzAyfWNJcjNAKT8iMR8oN4hhTZ+fnwo7OSclKiQfGyQPECRuPktXLDkhGxkjDBEqaUZQAv5lT2VlTwAAAAIAJP8lAf8C0gAjADsAAAUiJic3FjMyNjU0LwEuATU0NjMyFhcHJiMiBhQWHwEeARUUBgc1FjMyNjU0IyIHJzczBzYzMhYVFAYjIgEdVYcdSz9xOUpmXlRNfWFBbCJEO1I2SjI5VlJTf84eLh0nLhgVIDQ3Ig8ZJCxKNzUMSDg4YTkxUiYkH11IVmc1LDxGN1YyFSEfYkxZbMA3ERQVHgoVVzgHKSMrNgAAAAACACT/JQGWAf4AIwA7AAAXIiYnNx4BMzI2NTQmLwEmNTQ2MzIXByYjIgYVFBYfARYVFAYHNRYzMjY1NCMiByc3Mwc2MzIWFRQGIyLoRWgXRg5GKyUyJzAyfWNJcjNAKT8iMR8oN4hhuR4uHScvFxUhNTYiDxkkLUs3NQo7OSclKiQfGyQPECRuPktXLDkhGxkjDBEqaUZQwjcRFRQeChVXOAcpIys2AAACACT/9AH/A6QAIwApAAAFIiYnNxYzMjY1NC8BLgE1NDYzMhYXByYjIgYUFh8BHgEVFAYDJzUXNxUBHVWHHUs/cTlKZl5UTX1hQWwiRDtSNkoyOVZSU39kpqamDEg4OGE5MVImJB9dSFZnNSw8RjdWMhUhH2JMWWwDDFdNV1dNAAIAJP/2AZYC9AAjACkAABciJic3HgEzMjY1NCYvASY1NDYzMhcHJiMiBhUUFh8BFhUUBgMnNRc3FehFaBdGDkYrJTInMDJ9Y0lyM0ApPyIxHyg3iGFNn5+fCjs5JyUqJB8bJA8QJG4+S1csOSEbGSMMESppRlACSmVPZWVPAAAAAgAR/vMCJgLGAAcAEwAAMxEjNSEVIxEDNyY1NDYyFhUUDwHu3QIV3WwkICIwIgtAAm5YWP2S/vNVEyEYIyMYEhFmAAACABD+8wFgAn8AFQAhAAAFIiY1ESM1MzUzFTMVIxEUFjMyNxUGAzcmNTQ2MhYVFA8BARNFVGpqVpCQKCsmFySKJCAiMCILQAVOSwERT4uLT/76LyYKTQz++FUTIRgjIxgSEWYAAgARAAACJgOkAAcADQAAMxEjNSEVIxEDJzUXNxXu3QIV3S6mpqYCblhY/ZIDAFdNV1dNAAIAEP/7AWECxgAVABkAAAUiJjURIzUzNTMVMxUjERQWMzI3FQYDNzMHARNFVGpqVpCQKCsmFyRJGFYyBU5LARFPi4tP/vovJgpNDAImpaUAAgAeAAACMwLGAAcACwAAMxEjNSEVIxEDNSEV+90CFd34AZUCblhY/ZIBRFFRAAAAAgAY//sBaQJ/ABUAGQAABSImNREjNTM1MxUzFSMRFBYzMjcVBgE1IRUBHEVUampWkJAoKyYXJP7TAVEFTksBEU+Li0/++i8mCk0MAQ9ERAACAFX/9AKBA4MADwAjAAAEIiY1ETMRFBYyNjURMxEUATc+ATMyFjMyNzMHDgEjIiYjIgcB5/iaXWSqZF3+PQMIOigdVg4gC0IECDkpHVYNIAwMnYMBsv5MX2dnXwG0/k6DAoESKzQsLBMrMywsAAAAAgBK//YB8gLCABIAJgAABSImNREzERQWMzI2PQEzESM1BgM3PgEzMhYzMjczBw4BIyImIyIHAQJSZlY9NDxPVlYx/AMIOigdVw0gC0IDCDooHVcNIAsKb1wBM/7aP0pjVPj+DE1XAlsSKzQsLBIrNCwsAAACAFX/9AKBA2oADwATAAAEIiY1ETMRFBYyNjURMxEUATUhFQHn+JpdZKpkXf5JAUIMnYMBsv5MX2dnXwG0/k6DApRFRQAAAAACAEr/9gHyAsYAEgAWAAAFIiY1ETMRFBYzMjY9ATMRIzUGAzUhFQECUmZWPTQ8T1ZWMe8BQgpvXAEz/to/SmNU+P4MTVcCi0VFAAAAAgBV//QCgQOVAA8AGwAABCImNREzERQWMjY1ETMRFAIiJjUzFBYyNjUzFAHn+JpdZKpkXdKIWzo5WDk6DJ2DAbL+TF9nZ18BtP5OgwJmV0cvNjYvRwAAAAIASv/2AfIC7gASACIAAAUiJjURMxEUFjMyNj0BMxEjNQYCIiY9ATMVFBYyNj0BMxUUAQJSZlY9NDxPVlYxCohbOjlYOToKb1wBM/7aP0pjVPj+DE1XAkxYRw0NMDU1MA0NRwADAFX/9AKBA+EADwAXAB8AAAQiJjURMxEUFjI2NREzERQCIiY0NjIWFAYyNjQmIgYUAef4ml1kqmRd5GRHR2RIlzoqKjooDJ2DAbL+TF9nZ18BtP5OgwJgRmRGR2IUKDopKToAAwBK//YB8gMPABIAGgAiAAAFIiY1ETMRFBYzMjY9ATMRIzUGAiImNDYyFhQGMjY0JiIGFAECUmZWPTQ8T1ZWMRxkR0dkSJc6Kio6KApvXAEz/to/SmNU+P4MTVcCKUZkRkdiFCg6KSk6AAAAAwBV//QCgQOfAA8AEwAXAAAEIiY1ETMRFBYyNjURMxEUAzczByM3MwcB5/iaXWSqZF3fRWNt4kVjbQydgwGy/kxfZ2dfAbT+ToMCcZ2dnZ0AAAAAAwBK//YB+QLuABIAFgAaAAAFIiY1ETMRFBYzMjY9ATMRIzUGAzczByM3MwcBAlJmVj00PE9WVjEaRWNt4kVjbQpvXAEz/to/SmNU+P4MTVcCOr6+vr4AAAEAVf8lAoECxgAlAAAFIiY1NDcGIyImNREzERQWMjY1ETMRFAcOBhUUMzI3FQYBoik2RRgEfZpdZKpkXV4IJxIgEBMIJBscHNsyJ0A4ApyEAbL+TF9nZ18BtP5OklAGIQ8dFBkWCyIWRhoAAAIASv8lAfIB9AASACMAAAUiJjURMxEUFjMyNj0BMxEjNQYXIiY1ND4BNzMGFRQzMjcVBgECUmZWPTQ8T1ZWMTkoNiAbGlZdJhkeHApvXAEz/to/SmNU+P4MTVfRMSYeOBkVOjklFj8aAAAAAAIAFwAAA5wDpAALABEAACELASMDMxsDMwMBNTcXFScCh66tU8JhlM3NlWHC/lmmpqYB4v4eAsb91gI2/coCKv06AwBNV1dNVwAAAAACAAwAAALvAvQADAASAAAhCwEjAzMbATMbATMLARcVJwc1Afl8e0yqWnl9Qn15W6rIn5+fAWf+mQH0/pMBbf6TAW3+DAL0ZU9lZU8AAgAPAAAClAOkAAgADgAAIREBMxsBMwERAzU3FxUnASP+7G/T1G/+69SmpqYBLQGZ/sQBPP5m/tQDAE1XV01XAAIACP8vAh4C9AAHAA0AABcjNwMzGwEzARcVJwc11mBt21+sq2D+9Z+fn9HrAdr+hAF8AQBlT2VlTwAAAAMADwAAApQDhgAIABIAGgAAIREBMxsBMwERAyImNDYzMhYUBjIiJjQ2MhYUASP+7G/T1G/+654ZIiIZGCIi4TAjIzAiAS0Bmf7EATz+Zv7UAxEiMCMjMCIiMCMjMAAAAAIAIgAAAigDnwAJAA0AADM1ASE1IRUBIRUBNzMHIgGB/ooB8f5/AYv+6U5scj4CMFg+/dBYAwKdnQAAAAIAKAAAAb4C7gAJAA0AADM1ASE1IRUBIRUDNzMHKAEe/uYBif7iASfsXW6GRAFhT0X+oE8CML6+AAAAAAIAIgAAAigDhgAJABMAADM1ASE1IRUBIRUDIiY0NjMyFhQGIgGB/ooB8f5/AYv7GSIiGRgiIj4CMFg+/dBYAxEiMCMjMCIAAAIAKAAAAb4CyQAJABMAADM1ASE1IRUBIRUDIiY0NjMyFhQGKAEe/uYBif7iASfOGSIiGRgiIkQBYU9F/qBPAlQiMCMjMCIAAAIAIgAAAigDpAAJAA8AADM1ASE1IRUBIRUDJzUXNxUiAYH+igHx/n8Bi/umpqY+AjBYPv3QWAMAV01XV00AAAACACgAAAG+AvQACQAPAAAzNQEhNSEVASEVAyc1FzcVKAEe/uYBif7iASfOn5+fRAFhT0X+oE8CQGVPZWVPAAAAAgAi//QDAALSABMAGgAABCAmPQEhLgEjIgYHJz4BMzIWFRQFMjY3IR4BAiv+zNUCfRCXaDxuJT8zj02a1f6RbJcM/eMKmQzVmjBlgi0mQDI51JuafYtpaYsAAAACACT+8wH/AtIAIwAvAAAFIiYnNxYzMjY1NC8BLgE1NDYzMhYXByYjIgYUFh8BHgEVFAYDNyY1NDYyFhUUDwEBHVWHHUs/cTlKZl5UTX1hQWwiRDtSNkoyOVZSU3+hJCAiMCILQAxIODhhOTFSJiQfXUhWZzUsPEY3VjIVIR9iTFls/v9VEyEYIyMYEhFmAAACACT+8wGWAf4AIwAvAAAXIiYnNx4BMzI2NTQmLwEmNTQ2MzIXByYjIgYVFBYfARYVFAYDNyY1NDYyFhUUDwHoRWgXRg5GKyUyJzAyfWNJcjNAKT8iMR8oN4hhjiQgIjAiC0AKOzknJSokHxskDxAkbj5LVyw5IRsZIwwRKmlGUP79VRMhGCMjGBIRZgAAAAACABH+8wImAsYABwATAAAzESM1IRUjEQM3JjU0NjIWFRQPAe7dAhXdbCQgIjAiC0ACblhY/ZL+81UTIRgjIxgSEWYAAAIAEP7zAWACfwAVACEAAAUiJjURIzUzNTMVMxUjERQWMzI3FQYDNyY1NDYyFhUUDwEBE0VUampWkJAoKyYXJIokICIwIgtABU5LARFPi4tP/vovJgpNDP74VRMhGCMjGBIRZgACAA8AAAKUA2oACAAMAAAhEQEzGwEzAREDNSEVASP+7G/T1G/+688BQgEtAZn+xAE8/mb+1AMlRUUAAAACAAj/LwIeAsYABwALAAAXIzcDMxsBMyU1IRXWYG3bX6yrYP5UAULR6wHa/oQBfI1FRQAAAf/v/yUArwH0AAwAABMRFAYjIic1FjMyNRGvVEMXEhANTQH0/cpLTgNNAlUCLAAAAgAn//YCGAH+ABEAGAAABSImPQEhLgEjIgcnNjMyFhQGJzI2NyEeAQEcaYwBmwJiQWUzREqSbY6ObTddC/7DCVcKiHMaRV9XL3eV3pVMRzw9RgAAAQApAakA1wLGAAwAABM3MwcWFRQGIyImNTQ2aDlDKSweICoCIaWPFS4eLSwfGQAAAQAwAbUA3wLSAA0AABMHIzcuATU0NjMyFhUU0Wc6QxIXKyAfKwJapY8JJRUfLCwfFgAAAAH/YQJAAJ8C9AAFAAARFxUnBzWfn58C9GVPZWVPAAAAAf9hAkAAnwL0AAUAABEnNRc3FZ+fnwJAZU9lZU8AAAAB/2ECQgCfAu4ADwAAEiImPQEzFRQWMjY9ATMVFESIWzo5WDk6AkJYRw0NMDU1MA0NRwAAAf/FAlQAOgLJAAkAABEiJjQ2MzIWFAYZIiIZGCIiAlQiMCMjMCIAAAL/hwIfAHoDDwAHAA8AABIiJjQ2MhYUBjI2NCYiBhQyZEdHZEiXOioqOigCH0ZkRkdiFCg6KSk6AAAAAAH/qv8lAFUAAAAQAAAXIiY1ND4BNzMGFRQzMjcVBggoNiAbGlZdJhkeHNsxJh44GRU6OSUWPxoAAf9SAlEArQLCABMAAAM3PgEzMhYzMjczBw4BIyImIyIHrgMIOigdVw0gC0IDCDooHVcNIAsCURIrNCwsEis0LCwAAAAC/1gCMACnAu4AAwAHAAADNzMHIzczBwFFY23iRWNtAjC+vr6+AAAAAwBeAAAB/AOGAAsAFQAdAAAzESEVIRUhFSEVIRUBIiY0NjMyFhQGMiImNDYyFhReAZ7+vwEF/vsBQf7AGSIiGRgiIuEwIyMwIgLGWNdY51gDESIwIyMwIiIwIyMwAAAAAQAS//QCywLGAB4AAAEyFhUUBiMiJzUWMzI2NTQmIyIGHQEjESM1IRUjETYB5mx5g2IvJC0lOVFSR09qXa4B6+BDAbqHXmh5BlUFSkFATWtfmAJuWFj+6WMAAAACAF4AAAHvA58ABQAJAAABFSERIxE/ATMHAe/+zF2tTmxyAsZY/ZICxjydnQAAAAABAC3/9ALWAtIAGwAABSImEDYzMhYXBy4BIyIGByEVIR4BMzI2NxcOAQGcmdbWmWOnME4mekxnlhABbP6SDphpTHomTjGlDNUBNNVdTy89RYNkVmiIRT0vT1wAAAEAJP/0Af8C0gAjAAAFIiYnNxYzMjY1NC8BLgE1NDYzMhYXByYjIgYUFh8BHgEVFAYBHVWHHUs/cTlKZl5UTX1hQWwiRDtSNkoyOVZSU38MSDg4YTkxUiYkH11IVmc1LDxGN1YyFSEfYkxZbAAAAAABAF4AAAC7AsYAAwAAMxEzEV5dAsb9OgAD/+0AAAErA58AAwAPABsAADMRMxEDIiY1NDYzMhYVFAYzIiY1NDYzMhYVFAZeXZEaIyMaGSQkqxojIxoZJCQCxv06AyYjGhkjIxkaIyMaGSMjGRojAAAAAQAW//QBuQLGAA8AABciJjUzFBYzMjY1ETMRFAbpW3hcRTEzQlx2DGtfNj5ARAH4/f5pZwAAAAACABX/9APnAsYABwAgAAAlNCYrARUzMgEhETMyFhUUBisBESERFAYjIic1FjMyNjUDi05Je3uX/QAB7n1vgoNu2f7LVEchFw0gJyLPND3pAm/+0W9XXXQCbv5QamAEVQM4SgAAAgBeAAAD9ALGABIAGgAAMxEzESERMxEzMhYVFAYrAREhEQEjFTMyNTQmXl0BcVx7b4KDbtf+jwJHenqWTQLG/tEBL/7Rb1dddAFA/sABQOl4ND0AAQASAAACyQLGABYAABMjNSEVIxE2MzIWHQEjNTQmIyIGHQEjwK4B6+A+j2R7XFFGS25dAm5YWP7pY4ZuxrdTWGhjlwACAF4AAAK2A58ACgAOAAAhAREjETMRATMJAjczBwIz/odcXAE2ef6uAZ/+hU5scgFS/q4Cxv7MATT+rv6MAwKdnQAAAAIAI//0ArwDlQAQABwAABc1FjMyPwEBMxsBMwEOASMiACImNTMUFjI2NTMUhhcmRSgJ/upp4ull/tUuVkAfAQeIW0IzVDNCBlUETRECHf5HAbn9yldFAwNXRy02Ni1HAAEAXv9sAocCxgALAAAhFSM1IxEzESERMxEBn1jpXQFvXZSUAsb9kgJu/ToAAgAGAAACyALGAAcACgAAMwEzASMnIQcBAyEGATpNATthXP61WgD/gAEBAsb9Os/PAkj+2wAAAAACAF4AAAJPAsYADAAVAAATMzIWFRQGIyERIRUhATQmKwEVMzI2u6RrhYVr/v8Br/6uATdMR6SkR0wBoG5iYW8Cxlj+Yjs/9EAAAAAAAwBeAAACSgLGAAwAFQAeAAAzETMyFhUUBxYVFAYjJzMyNjU0JisBNTMyNjU0JisBXulgdEx7g2uhpUZJSUWmjDhBQjeMAsZuTmIvLX1adVRBNzZDUD0xL0AAAAABAF4AAAHvAsYABQAAARUhESMRAe/+zF0Cxlj9kgLGAAIAIf9sAtICxgAPABUAAAU1IRUjNTMyPgE1ESERMxUBERQHIRECfP37Vg0cJRsB8Fj+FS0BY5SUlOwkcmEBd/2S7AMC/tKgSAIWAAABAF4AAAH8AsYACwAAMxEhFSEVIRUhFSEVXgGe/r8BBf77AUECxljXWOdYAAH/9wAAA9ACxgARAAAhAREjEQEjCQEzAREzEQEzCQEDVf69Xf69ewFm/rdyAS9dAS9y/rcBZgE9/sMBPf7DAWEBZf63AUn+twFJ/pv+nwAAAQAV//QCCgLSACQAABMnNjMyFhUUBxYVFAYjIiYnNx4BMzI2NTQmKwE1MzI2NTQmJyZuOVmEYntbdpBoUIQpRB5jOEhVTEheXzlARkNaAj0/VmpWbjAuf2JxOzg7KS5IOTdET0IxND4BAgAAAQBeAAACuwLGAAkAADMjETMRATMRIxGvUV0BsFBcAsb92AIo/ToCKQAAAAACAF4AAAK7A5UACQAVAAAzIxEzEQEzESMRJiImNTMUFjI2NTMUr1FdAbBQXIWIW0IzVDNCAsb92AIo/ToCKc5XRy02Ni1HAAABAF4AAAK2AsYACgAAIQERIxEzEQEzCQECM/6HXFwBNnn+rgGfAVL+rgLG/swBNP6u/owAAQAV//QCewLGABEAADcRIREjESERFAYjIic1FjMyNosB8Fz+yVRHIxUNICcizAH6/ToCbv5QamAEVQM4AAAAAAEAXgAAAxcCxgALAAATMwkBMxEjEQkBESNeVQEHAQlUXP8A/wBdAsb+ngFi/ToCKP6oAVj92AAAAQBeAAACnQLGAAsAADMRMxEhETMRIxEhEV5dAYVdXf57Asb+0QEv/ToBQP7AAAAAAgAt//QDCwLSAAkAEwAAJTI2NCYjIgYUFhciJhA2MzIWEAYBnHWdnXV0nZ10mdbWmZrV1Uyi6qKi6qJY1QE01dX+zNUAAAAAAQBeAAACjALGAAcAACERIREjESERAjH+h1oCLgJu/ZICxv06AAAAAAIAXgAAAisCxgAJABEAAAAUBisBESMRMzISNCYrAREzMgIrh218XdltK1FHfHxHAkbEf/79Asb+4XpO/uoAAAABAC3/9ALWAtIAFwAABSImEDYzMhYXBy4BIyIGFBYzMjY3Fw4BAZyZ1taZZaQxTiZ6THSdnXRMeiZOMaQM1QE01VxQLz1GouqiRj0vUFwAAAEAEQAAAiYCxgAHAAAzESM1IRUjEe7dAhXdAm5YWP2SAAAAAAEAI//0ArwCxgAQAAAXNRYzMj8BATMbATMBDgEjIoYXJkUoCf7qaeLpZf7VLlZAHwZVBE0RAh3+RwG5/cpXRQADACr/4gM6AuQACAAcACUAACURIyYGFRQWMxcjNSMiJhA2OwE1MxUzMhYQBisBNTMyNjU0JgcjAYQGeX18emJcBZ63tp8FXAaftbedBgZ6fX55BpQBpAFvY2Rvsl2eARScV1ec/uyeVW9kY28BAAAAAQAEAAACmgLGAAsAADMjCQEzGwEzCQEjA3ZyARL++W/R0W/++gERcdoBZwFf/usBFf6h/pkBHAABAF7/bALVAsYACwAAJTMVIzUhETMRIREzAnxZV/3gXQFlXFjslALG/ZICbgAAAAABAC0AAAJPAsYAEgAAISMRBiMiJj0BMxUUFjMyNj0BMwJPXEGXbIJcVk9RdFwBa2OEcMq8VVZpZJoAAAABAF4AAAN9AsYACwAAMxEzESERMxEhETMRXl0BBF0BBF0Cxv2SAm79kgJu/ToAAAABAF7/bAPWAsYADwAABTUhETMRIREzESERMxEzFQN+/OBdAQRdAQRdWZSUAsb9kgJu/ZICbv2S7AAAAAACABEAAAKkAsYACwAUAAABMzIWFAYrAREjNSERMzI2NTQmKwEBLYRvhIRv4b8BHIJJT09JggGpdMB1Am5Y/ZBBPjxCAAMAXgAAAvMCxgAJABIAFgAAEzMyFhQGKwERMxEzMjY1NCYrAQERMxG7hG6EhG7hXYFKT09KgQHbXQGpdMB1Asb9kEE+PEL+rQLG/ToAAAAAAgBeAAACMQLGAAkAEgAAEzMyFhQGKwERMxEzMjY1NCYrAbuEboSEbuFdgUpPT0qBAal0wHUCxv2QQT48QgAAAAEAHf/0AsYC0gAbAAAFIiYnNx4BMzI2NyE1IS4BIyIGByc+ATMyFhAGAVdkpTFOJnpMaZgO/pIBbBCWZ0x6Jk4wp2OZ1tYMXE8vPUWIaFZkg0U9L09d1f7M1QAAAgBe//QD/gLSABEAGwAAMxEzETM+ATMyFhAGIyImJyMRJDQmIyIGFBYzMl5dfhLGiZbOzpaMywx8AuaXcG+Xl29wAsb+0Imz0/7I072O/sHt7KGh7KEAAAL/9wAAAhcCxgANABYAACERIwMjAS4BNTQ2OwERARQWOwE1IyIGAbtZ93QBBE9Zgm7U/phPSHV1SE8BIf7fAS4Ra0tddP06AfU6RPlCAAAAAgAq//YCJQH+AA8AGQAABSImNDYzMhYXNTMRIzUOAScyNjQmIyIGFBYBH2iNjWg3XxpWVhpfKkpgYEpLYGAKmNiYMSZN/gxNJjFPaJpoaJpoAAAAAgA+//YCRwLyABQAHwAABSImPQE0Nj8BFQcOAQc2MzIWFRQGJjI2NTQmIyIGFRQBQXaNhJa6p2tfDEF3cYmVvZhiYUtNYQqcfzO4tx0iUh8TamdXkGhumFBmUEtfYUlQAAAAAAMAUQAAAfcB9AAMABQAHAAAMxEzMhYVFAcWFRQGIyczMjY0JisBNTMyNTQmKwFR2lNYMVJaWpyhKC8vKKGLTSwhiwH0Sj47JihSP1JLKEYnRUMjHwAAAAABAFEAAAGKAfQABQAAMxEhFSMRUQE54wH0T/5bAAAAAAIAIf+CAk0B9AANABMAADczMjURIREzFSM1IRUjExUUByERIQxIAY1LUf52UaofAQBPogED/lvNfn4CI8JeNgFWAAAAAgAq//YCHAH+ABMAGgAABSImNTQ2MzIWFRQHIR4BMzI3FwYBIS4BIyIGAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtdCpRwb5WHdA8LRl5XL3cBOTxHRwAAAAAB//wAAAMOAfQAEQAAIScVIzUHIwEnMxc1MxU3MwcFApzsVuxyAQzpa9BW0WrpAQze3t7eAP/13t7e3vX/AAAAAQAb//YBrQH+AB8AABciJzcWMzI1NCsBNTMyNTQmIyIHJzYzMhYVFAcWFRQG54VHQDNWcmtLSlwzLkwwPUR5VFw+UmgKZitHUk9GRyMlPSxZTzxIJCVXQFUAAAABAFEAAAINAfQACQAAMyMRMxEBMxEjEZ5NVgEaTFUB9P6RAW/+DAFvAAAAAAIAUQAAAg0C7gAJABkAADMjETMRATMRIxEmIiY9ATMVFBYyNj0BMxUUnk1WARpMVT2IW0QzUDNEAfT+kQFv/gwBb9NYRw0NMDU1MA0NRwAAAQBRAAACFwH0AAoAACEnFSMRMxU3MwcFAaD5VlbebfUBGt/fAfTe3vX/AAABABX/+QH0AfQAEQAAFyInNRYzMjY1ESERIxEjERQGQiILBxkfHgGCVtZKBwNNAis3AUv+DAGl/vJNUQABAFEAAAJiAfQACwAAEzMXNzMRIxEHJxEjUU+5uk9Ws7JWAfT29v4MAWns7P6XAAABAFEAAAIOAfQACwAAMxEzFSE1MxEjNSEVUVYBEVZW/u8B9M7O/gzY2AAAAAIAKf/2AjQB/gAJABEAAAUiJjQ2MzIWFAYmMjY0JiIGFAEvcZWVcXCVlb2aYGCaYQqX2peX2pdQaJhoaJgAAAABAFEAAAIDAfQABwAAMxEhESMRIRFRAbJW/voB9P4MAaX+WwACAFH/LwJMAf4ADwAXAAAXIxEzFT4BMzIWFAYjIiYnFjI2NCYiBhSnVlYaXzdojY1oN18aWZRgYJRg0QLFTSYxmNiYMSYIaJpoaJoAAQAq//YCFwH+ABcAAAUiJjQ2MzIWFwcuASMiBhQWMzI2NxcOAQEwcZWVcUx5IksWUTVNYmJNNVEWSyJ5Cpbclkg+Kiw0aJhoNCwqPkgAAAABABEAAAGsAfQABwAAMxEjNSEVIxGwnwGbpgGlT0/+WwAAAAABAAj/JQIeAfQAEAAACQEOASMiJzUWMzI/AQMzGwECHv7xH006JRMPIjgiKd1fraoB9P2zRT0FTANMWAHd/ocBeQAAAAMAKv8vArIC7wATABsAIwAABSM1IyImNDY7ATUzFTMyFhQGKwETIxEzMjY0JgMRIyIGFBYzAZlWBn6VlX4GVgZ+lZV+BgYGBldlZrIGVmZlV9HHl9qX8fGX2pcBuf6WZ5xn/pYBamecZwAAAAEABgAAAgsB9AALAAAhJwcjNyczFzczBxcBoZiYa828aIqJab3Nvb3997W19/0AAAEAUf+CAkwB9AALAAAlFSM1IREzESERMxECTFH+VlYBAlZPzX4B9P5bAaX+WwAAAAEAKAAAAc4B9AASAAAhIzUOASMiJj0BMxUUMzI2PQEzAc5WFFIzVGNWdTNSVukfJGBXl45yR0F4AAAAAAEAUQAAAuEB9AALAAAzETMRMxEzETMRMxFRVsdWx1YB9P5bAaX+WwGl/gwAAQBR/4IDLgH0AA8AACUVIzUhETMRMxEzETMRMxEDLlH9dFbHVsdWT81+AfT+WwGl/lsBpf5bAAACABIAAAIeAfQADAAUAAAzESM1MxUzMhYVFAYjJxUzMjY0JiOejOJzWl1dW3JvMTU1MAGnTbReQUJf8qQsTioAAwBRAAACdQH0AAMADgAWAAAhETMRIREzFTMyFhUUBiMnFTMyNjQmIwIfVv3cVnRaXV5ac3AwNTQwAfT+DAH0tF5BQl/ypCxOKgAAAAIAUQAAAdIB9AAKABIAADMRMxUzMhYVFAYjJxUzMjY0JiNRVnRaXV5ac3AwNTQwAfS0XkFCX/KkLE4qAAEAHv/2AgsB/gAbAAAFIiYnNx4BMzI2NyM1My4BIyIGByc+ATMyFhQGAQVMeSJLFlE1RV4K6ecMXUI1URZLInlMcZWVCkg+Kiw0U0FIPU80LCo+SJbclgACAFH/9gL6Af4AEQAaAAAFIiYnIxUjETMVMz4BMzIWFAYmMjY0JiIGFRQB/2OJDGBWVmEPh2Ftjo60jlxcjlsKgGLYAfTPX3qW3JZRZ5hnZk1MAAAC//wAAAG6AfQADQAVAAAjNy4BNTQ2OwERIzUjBxMzNSMiFRQWBMo7QF9XuVZAvJ5eXmU1xA5NNkVa/gy2tgEDpFMnKgAAAAAEACr/9gIcAskAEwAaACQALAAABSImNTQ2MzIWFRQHIR4BMzI3FwYBIS4BIyIGNyImNDYzMhYUBjIiJjQ2MhYUAS1zkJJyZYkB/mYCYUppM0RJ/sIBPQpVOjtdKhkiIhkYIiLhMCMjMCIKlHBvlYd0DwtGXlcvdwE5PEdH6SIwIyMwIiIwIyMwAAAAAAEABP8lAgMC7gAjAAAFIic1FjMyNRE0JiMiBh0BIxEjNTM1MxUzFSMVNjMyFhURFAYBbBgQDg5OQDY+U1ZNTVaurjNsVWhU2wNNAlUBXz9JYlX4AkpGXl5Go1duXP6KS04AAAACAFEAAAGZAu4ABQAJAAAzESEVIxETNzMHUQE54yddboYB9E/+WwIwvr4AAAEAKv/2AhcB/gAbAAAFIiY0NjMyFhcHLgEjIgYHMxUjHgEzMjY3Fw4BATBxlZVxTHkiSxZRNUJdDOfpCl5FNVEWSyJ5Cpbclkg+Kiw0Tz1IQVM0LCo+SAABACT/9gGWAf4AIwAAFyImJzceATMyNjU0Ji8BJjc0NjMyFwcmIyIGFRQWHwEWFRQG6UdnF0YORislMicwMn4CYUtyMkAlQyEyHyg3iGEKOjonJSokHxskDxAkbj5LVyw5IRsZIwwRKmlGUAACAD8AAAC5AvQACQANAAASIiY1NDYyFhUUAxEzEZc0JCQ0ImhWAnojGhkkJBka/WMB9P4MAAAAAAP/3gAAARsCzQADAA8AGwAAMxEzEQMiJjU0NjMyFhUUBjMiJjU0NjMyFhUUBlFWjRkjIxkaIyOqGSMjGRojIwH0/gwCVCMaGSMjGRojIxoZIyMZGiMAAAAC/+//JQDBAvQADAAWAAATERQGIyInNRYzMjURNiImNTQ2MhYVFK9UQxcSEA1NRjQkJDQiAfT9yktOA00CVQIshiMaGSQkGRoAAAAAAgAV//kDDwH0AAcAHwAAJRUzMjY0JiMBIRUzMhYUBisBESMRFAYjIic1FjMyNjUB7nMqLi4q/hEBfHZSWVlSzNBKPCILBxkfHtmLJEIlARvOV3ZZAaX+8k1RA00CKzcAAgBRAAADJAH0AAcAGQAAJDQmKwEVMzI2FAYrATUhFSMRMxUhNTMVMzICzi4qcnIqhFlSy/75VlYBB1Z1UnJCJYuBdlnY2AH0zs7OAAEABAAAAgMC7gAaAAATIzUzNTMVMxUjFTYzMhYVESMRNCYjIgYdASNRTU1Wrq4zbFVoVUA2PlNWAkpGXl5Go1duXP7MASc/SWJV+AACAFEAAAIXAu4ACgAOAAAhJxUjETMVNzMHBQE3MwcBoPlWVt5t9QEa/uRdbobf3wH03t71/wIwvr4AAAACAAj/JQIeAu4AEAAgAAAJAQ4BIyInNRYzMj8BAzMbASYiJj0BMxUUFjI2PQEzFRQCHv7xH006JRMPIjgiKd1frapniFtEM1AzRAH0/bNFPQVMA0xYAd3+hwF5TlhHDQ0wNTUwDQ1HAAEAUf+CAggB9AALAAAhIxUjNSMRMxEhETMCCLJRtFYBC1Z+fgH0/lsBpQAAAgAcAAACpQLGABEAGQAAATMyFhQGKwERIzUzNTMVMxUjETMyNjQmKwEBLoVvg4Ru4ba2XOLigkpPT0qCAaVzvnQCFU9iYk/+QUF4QAAAAAACABIAAAIEAu4AEgAaAAATNTM1MxUzFSMVMzIWFRQGKwERFyMVMzI2NCYSclbIyHNbXF1byMZwbzE1NQGuRvr6Rm5eQUJfAa68pCxOKgAAAAMALf/0AwsC0gAJABMAIwAAJTI2NCYjIgYUFhciJhA2MzIWEAYDMjcVBiMiJiMiBzU2MzIWAZx1nZ11dJ2ddJnW1pma1dUcWUFBWS+jKVlBQVk1mkyi6qKi6qJY1QE01dX+zNUBgi9ULy8vVC8vAAADACn/9gI0Af4ACQARABUAAAUiJjQ2MzIWFAYmMjY0JiIGFCcVITUBL3GVlXFwlZW9mmBgmmEbAZIKl9qXl9qXUGiYaGiYbkREAAAAAQAJAAAC9QLSAA4AABsCPgEzMhcVJgYHAyMBb/C5IUc6Ixg4MxnrTv7RAsb9zAGxUj0IVQkdPP3bAsYAAQAGAAACRgH+AA4AABMzGwE+ATMyFxUmBgcDIwZgqnoePS8gEiknFK1IAfT+hQEKQzgGTAYVKf6MAAAAAgBeAAAB7wNaAAUACQAAARUhESMRISM1MwHv/sxdAZFYWALGWP2SAsaUAAACAFEAAAGKAnIABQAJAAAzESEVIxETIzUzUQE54+NRUQH0T/5bAfR+AAAAAAIAFAAAAf8CxgAFAAkAAAEVIREjEQM1IRUB//7MXVoBawLGWP2SAsb+dlVVAAAAAAIAEwAAAZwB9AAFAAkAADMRIRUjETchNSFjATnjgv7YASgB9E/+W+JGAAAAAv/3/2wD2wLGABEAFwAAIQERIxEBIwkBMwERMxEBMwkBBzUjNTMVA1X+vV3+vXsBZv63cgEvXQEvcv63AWZNG3MBPf7DAT3+wwFhAWX+twFJ/rcBSf6b/p+UlFjsAAAAAv/8/4IDFwH0ABEAFwAAIScVIzUHIwEnMxc1MxU3MwcFBzUjNTMVApzsVuxyAQzpa9BW0WrpAQxIHG3e3t7eAP/13t7e3vX/fn5PzQAAAAACAF7/bAK6AsYACgAQAAAhAREjETMRATMJAQc1IzUzFQIz/odcXAE2ef6uAZ9UG3MBUv6uAsb+zAE0/q7+jJSUWOwAAAIAUf+CAh0B9AAKABAAACEnFSMRMxU3MwcFBzUjNTMVAaD5VlbebfUBGkscbd/fAfTe3vX/fn5PzQAAAAIAXv9sAvYCxgALABEAADMRMxEhETMRIxEhEQU1IzUzFV5dAYVdXf57AeMbcwLG/tEBL/06AUD+wJSUWOwAAAACAFH/ggJaAfQACwARAAAzETMVITUzESM1IRUFNSM1MxVRVgERVlb+7wFiHG0B9M7O/gzY2H5+T80AAAABAA8AAAKUAsYACAAAIREBMxsBMwERASP+7G/T1G/+6wEtAZn+xAE8/mb+1AAAAAABAAf/LwIeAfQACAAAFzUDMxsBMwMV6OFgq6th4NHPAfb+eQGH/g7TAAAAAAIADgAAApMCxgAIAAwAACERATMbATMBERMVITUBIv7sb9PUb/7rm/5sAS0Bmf7EATz+Zv7UAS1VVQAAAAIAB/8vAh4B9AAIAAwAABc1AzMbATMDFSc1IRXo4WCrq2Hg3gFn0c8B9v55AYf+DtOLRkYAAAAAAgAE/2wCugLGAAsAEQAAMyMJATMbATMJASMDATUjNTMVdnIBEv75b9HRb/76ARFx2gETG3MBZwFf/usBFf6h/pkBHP5QlFjsAAAAAAIABv+CAh8B9AALABEAACEnByM3JzMXNzMHFwc1IzUzFQGhmJhrzbxoiolpvc09HG29vf33tbX3/X5+T80AAAACAC3/bAKpAsYAEgAYAAAhIxEGIyImPQEzFRQWMzI2PQEzEzUjNTMVAk9cQZdsglxWT1F0XAIbcwFrY4RwyrxVVmlkmvymlFjsAAAAAgAo/4ICGwH0ABIAGAAAISM1DgEjIiY9ATMVFDMyNj0BMwM1IzUzFQHOVhRSM1RjVnUzUlYEHG3pHyRgV5eOckdBeP2Ofk/NAAAAAAEAXgAAAoACxgASAAATMxE2MzIWHQEjNTQmIyIGHQEjXlxBl2yCXFZPUXRcAsb+lWOEcMq8VVZpZJoAAAEAUQAAAgMC7gASAAAzIxEzETYzMhYVESMRNCYjIgYVp1ZWM2xVaFVANj5TAu7+uVduXP7MASc/SWJVAAEAXgAAALsCxgADAAAzETMRXl0Cxv06AAEAUQAAAKcC7gADAAAzETMRUVYC7v0SAAIAIv/0AwAC0gATABoAABM1IS4BIyIGByc+ATMyFhUUBiAmBTI2NyEeASICfRGbYzxuJT8zj02a1dX+zNUBb2edDP3iCpkBYzBqfS0mQDI51Jua1dV9h21piwAAAgAp//YCGwH+ABMAGgAAATIWFRQGIyImNTQ3IS4BIyIHJzYTMjY3IR4BARhzkJNxZogBAZoCYUppM0RJmjtdDP7DCFcB/pRwb5WHdA8LRl5XL3f+REc8PEcAAAACAF4AAAK7A2oACQANAAAzIxEzEQEzESMRJTUhFa9RXQGwUFz+lgFCAsb92AIo/ToCKfxFRQAAAAIAUQAAAg0CxgAJAA0AADMjETMRATMRIxEBNSEVnk1WARpMVf7eAUIB9P6RAW/+DAFvARJFRQAAAwAt//QDCwLSAAkAEwAXAAAlMjY0JiMiBhQWFyImEDYzMhYQBgEVITUBnHWdnXV0nZ10mdbWmZrV1f4mAoBMouqiouqiWNUBNNXV/szVAZpVVQAAAwAp//YCNAH+AAkAEQAVAAAFIiY0NjMyFhQGJjI2NCYiBhQnFSE1AS9xlZVxcJWVvZpgYJphGwGSCpfal5fal1BomGhomG5ERAAAAAIAI//0ArwDagAQABQAABc1FjMyPwEBMxsBMwEOASMiEzUhFYYXJkUoCf7qaeLpZf7VLlZAHyIBQgZVBE0RAh3+RwG5/cpXRQMxRUUAAAAAAgAI/yUCHgLGABAAFAAACQEOASMiJzUWMzI/AQMzGwElNSEVAh7+8R9NOiUTDyI4IindX62q/rQBQgH0/bNFPQVMA0xYAd3+hwF5jUVFAAACABcAAAOcA58ACwAPAAAhCwEjAzMbAzMLASMnMwKHrq1TwmGUzc2VYcLfSHJsAeL+HgLG/dYCNv3KAir9OgMCnQAAAAIADAAAAu8C7gAMABAAACELASMDMxsBMxsBMwsBJzMXAfl8e0yqWnl9Qn15W6ruhm5eAWf+mQH0/pMBbf6TAW3+DAIwvr4AAAIAFwAAA5wDnwALAA8AACELASMDMxsDMwMBNzMHAoeurVPCYZTNzZVhwv7kTmxyAeL+HgLG/dYCNv3KAir9OgMCnZ0AAgAMAAAC7wLuAAwAEAAAIQsBIwMzGwEzGwEzCwE3MwcB+Xx7TKpaeX1CfXlbquZdboYBZ/6ZAfT+kwFt/pMBbf4MAjC+vgAAAwAXAAADnAOGAAsAFQAdAAAhCwEjAzMbAzMDASImNDYzMhYUBjIiJjQ2MhYUAoeurVPCYZTNzZVhwv6PGSIiGRgiIuEwIyMwIgHi/h4Cxv3WAjb9ygIq/ToDESIwIyMwIiIwIyMwAAADAAwAAALvAskADAAWAB4AACELASMDMxsBMxsBMwMBIiY0NjMyFhQGMiImNDYyFhQB+Xx7TKpaeX1CfXlbqv7IGSIiGRgiIuEwIyMwIgFn/pkB9P6TAW3+kwFt/gwCVCIwIyMwIiIwIyMwAAABAF4AAAJMAsYAFgAAMxEhFQcWFRQGKwE1MzI2NCYrATU3IxFeAbmFuoxzJSxGVlZGLHvoAsY9zCG4bnZYSYZJRrz9jgAAAAACAFL/QgDHAsYAAwANAAAzETMRByImNDYzMhYUBl5dLhkiIhkYIiICxv06viIwIyMwIgAAAwA//0IAuQL0AAkADQAXAAASIiY1NDYyFhUUAxEzEQciJjQ2MzIWFAaXNCQkNCJoVioZIiIZGCIiAnojGhkkJBka/WMB9P4MviIwIyMwIgADAC3/QgMLAtIACQATAB0AACUyNjQmIyIGFBYXIiYQNjMyFhAGByImNDYzMhYUBgGcdZ2ddXSdnXSZ1taZmtXVmhkiIhkYIiJMouqiouqiWNUBNNXV/szVsiIwIyMwIgADACn/QgI0Af4ACQARABsAAAUiJjQ2MzIWFAYmMjY0JiIGFBMiJjQ2MzIWFAYBL3GVlXFwlZW9mmBgmmGuGSIiGRgiIgqX2peX2pdQaJhoaJj+lCIwIyMwIgAAAAIAVf9CAoECxgAPABkAAAQiJjURMxEUFjI2NREzERQBIiY0NjMyFhQGAef4ml1kqmRd/uoZIiIZGCIiDJ2DAbL+TF9nZ18BtP5Og/6xIjAjIzAiAAIASv9CAfIB9AASABwAAAUiJjURMxEUFjMyNj0BMxEjNQYHIiY0NjMyFhQGAQJSZlY9NDxPVlYxTRkiIhkYIiIKb1wBM/7aP0pjVPj+DE1XtCIwIyMwIgACAA8AAAKUA58ACAAMAAAhEQEzGwEzAREDIyczASP+7G/T1G/+6w1IcmwBLQGZ/sQBPP5m/tQDAp0AAAACAAj/LwIeAu4ABwALAAAXIzcDMxsBMyUnMxfWYG3bX6yrYP7Phm5e0esB2v6EAXw8vr4AAQBBAO0B8wFDAAMAADc1IRVBAbLtVlYAAQBBAO0COgFDAAMAADc1IRVBAfntVlYAAQApAakA1wLGAAwAABM3MwcWFRQGIyImNTQ2aDlDKSweICoCIaWPFS4eLSwfGQAAAQAwAbUA3wLSAA0AABMHIzcuATU0NjMyFhUU0Wc6QxIXKyAfKwJapY8JJRUfLCwfFgAAAAEAHP9xAMoAjgALAAA3ByM3JjU0NjIWFRS8ZzlDKSw8LBaljxQvHi0tHhYAAgApAakBkQLGAAwAGQAAEzczBxYVFAYjIiY1ND8BMwcWFRQGIyImNTQ2aDlDKSweICrHaDlDKSweICoCIaWPFS4eLSwfGRSljxUuHi0sHxkAAAAAAgAwAbUBmQLSAA0AGwAAEwcjNy4BNTQ2MzIWFRQXByM3LgE1NDYzMhYVFNFnOkMSFysgHyusZzpDEhcrIB8rAlqljwklFR8sLB8WF6WPCSUVHywsHxYAAAIAHP9xAYQAjgALABcAADcHIzcmNTQ2MhYVFBcHIzcmNTQ2MhYVFLxnOUMpLDwsrGc5QyksPCwWpY8ULx4tLR4WF6WPFC8eLS0eFgABAB3/ngHdAsYACwAAFxEjNTM1MxUzFSMR1rm5Trm5YgILS9LSS/31AAAAAAEALf+eAe0CxgATAAAlIxUjNSM1MzUjNTM1MxUzFSMVMwHtuE+5ubm5T7i4uHDS0kvuS9LSS+4AAQBJAKYBWgG2AAkAADciJjQ2MzIWFAbROFBQODlQUKZPck9Pck8AAAMAL//4AqMAjgAJABMAHQAABCImNTQ2MhYVFBYiJjU0NjIWFRQEIiY1NDYyFhUUAYc+Kyw8LMY+Kyw8LP31PissPCwILB8eLS0eHywsHx4tLR4fLCwfHi0tHh8ABwAg//gFZgLOAAsAFQAZACUALwA7AEUAAAUiJjU0NjMyFhUUBicyNjQmIyIGFBYFIwEzAyImNTQ2MzIWFRQGJzI2NCYjIgYUFiUiJjU0NjMyFhUUBicyNjQmIyIGFBYEoVJzc1JRdHRRMEZGMDFGRvzNXQHCXQVSc3NSUXR0UTBGRjAyRET+HVJzc1JRdHRRMEZGMDJERAh0UVJzc1JRdE5HYEdHYEdGAsb9MnRRUnNzUlF0TkdgR0ZiRv50UVJzc1JRdE5HYEdGYkYAAQArACEBAQHTAAUAAD8BMwcXIyuNSXR0SfrZ2dkAAAABAC8AIQEFAdMABQAAExcHIzcneI2NSXR0AdPZ2dnZAAH/OAAAAX0CxgADAAArAQEzd1EB9FECxgAAAAACACYBlAFhA1EADAAaAAAAIiY9ATQ2MzIWHQEUBzI2PQE0JiMiBh0BFBYBCYpZWEZFWJ0nMDAnKDExAZReSHBKXV5JcEgaNS1wLjQ0LnAtNQAAAAACABMBmgFwA0oACgANAAATNSM1EzMRMxUjFSczNfDd5D86Os2HAZprOAEN/vtAa6udAAAAAQAYAZQBQgNKABsAABMiJiczHgEzMjY0JiMiByc3MxUjBzYzMhYVFAavPFkCRwcrHyErKyE1FT8t0JgUGSo8S1EBlEk2GiEtQi0sE+9EYxFRPkFQAAAAAAIAFAGUAT4DSgAOABYAABIiJjU0Nj8BMwczMhYVFAYyNjQmIgYU6oJUFxuNV3gFNVK2Qi0tQi0BlFQ8IDAitJlPPD4RLUIuLkIAAAABABsBmgFAA0oABgAAEyMTIzUhFXZPxtIBJQGaAWxEPAAAAAADAB8BlAFKA1EAEwAeACgAABMiJjU0NyY1NDYzMhYVFAcWFRQGJzI2NCYjIgYVFBY3MjY0JiMiBhQWtEBVPShIODlHKD5UQiUpKiMkKysjHCIjGxoiIgGUTTtJJB83MUFBMTcfJUg8TEArPisrHx4sziAwICAwIAACABkBmgFDA1EADgAZAAATNyMiJjU0NjIWFRQGDwE3MjY1NCYjIgYUFix4BDVSUoRUGBqOKiMsLCMhLCwBmppPPD9TVDwhMSG01i4hIi0uQi4AAAACACb/iAFhAUUADAAaAAAEIiY9ATQ2MzIWHQEUBzI2PQE0JiMiBh0BFBYBCYpZWEZFWJ0nMDAnKDExeF5IcEpdXklwSBo1LXAuNDQucC01AAEAC/+OAKgBPgAFAAAXESM3MxFiVzRpcgFrRf5QAAAAAQAg/44BPwFFACQAAAUVITU0PgY3PgE1NCYjIgYVIzQ2MzIWFRQGBw4DBwE//uEICRcMIQwoBCYiJR4hKkdUPzlPLDIGLBMYBC5EGREhGBwQGgkbAxwqHRwjJyA+TkQ+MUIlBB4PGw0AAAAAAQAd/4gBTAFFACUAABYiJjUzHgEzMjY1NCYrATUzMjY3NiYjIgYVIzQ2MzIWFQYHFhUU+4JcRQMxJSEpLCUiIiAkAQEmHCEsRlY9PkoBM0B4TkAjJyIeICM8IBsaICcgQExENz4fHEk5AAAAAgAT/44BcAE+AAoADQAAFzUjNRMzETMVIxUnMzXw3eQ/OjrNh3JrOAEN/vtAa6udAAAAAAEAGP+IAUIBPgAbAAAXIiYnMx4BMzI2NCYjIgcnNzMVIwc2MzIWFRQGrzxZAkcHKx8hKyshNRU/LdCYFBkqPEtReEk2GiEtQi0sE+9EYxFRPkFQAAIAFP+IAT4BPgAOABYAABYiJjU0Nj8BMwczMhYVFAYyNjQmIgYU6oJUFxuNV3gFNVK2Qi0tQi14VDwgMCK0mU88PhEtQi4uQgAAAAABABv/jgFAAT4ABgAAFyMTIzUhFXZPxtIBJXIBbEQ8AAMAH/+IAUoBRQATAB4AKAAAFyImNTQ3JjU0NjMyFhUUBxYVFAYnMjY0JiMiBhUUFjcyNjQmIyIGFBa0QFU9KEg4OUcoPlRCJSkqIyQrKyMcIiMbGiIieE07SSQfNzFBQTE3HyVIPExAKz4rKx8eLM4gMCAgMCAAAAIAGf+OAUMBRQAOABkAABc3IyImNTQ2MhYVFAYPATcyNjU0JiMiBhQWLHgENVJShFQYGo4qIywsIyEsLHKaTzw/U1Q8ITEhtNYuISItLkIuAAAAAAEAIf/0A1IC0gAtAAATIzczPgEzMhYXIy4BIyIGByEHIQYVFBchByEeATMyNjczDgEjIiYnIzczJjU0lHMaZCDCgHO0Kl8kflBeix8BpBn+ZwQDAWwY/rkejV9QfiRfKrRzf8QgfRpYAgGUN3aRd2dBSWFSNxUcGRY2U2NJQWd3k3c2CiUZAAACADD/9AIhAtIAFQArAAATNSEVIQYVFBYzMjY3Mw4BIyImNTQ3JzUhNjU0JiMiBgcjPgEzMhYVFAczFTAB8f6mJU88PUYGVgZ7XmJ/GzcBWSY/OzNHClYKdltdchs3AQw3Nx41M0NEP2ZsaVQ2JXw3HjYzPTkuT2dkUjsiNwAAAAIAIgAAAjcCxgAHAAsAACERIzUhFSMRATUhFQEC4AIV3/7KAhUB9VVV/gsCjzc3AAIAMwAAAkYCxgAVAB4AABM1MxEzMhYUBisBFTMVIxUjNSM1MzU3MzI2NTQmKwEzV81ugYFud8/PVldXVnVITU1IdQEXVAFbdcJ4UDeQkDdQVEc+PUUAAAAEAF4AAAQvAssACQARABsAHwAAISMBESMRMwERMwAiJjQ2MhYUBzI2NCYjIgYUFgc1IRUCu1D+UF1RAbBcARh+W1t+XJslNDQlJDMzcQErAin91wLG/dcCKf7PXH5cXH4aNEo0NEo0skJCAAAEAC3/9AMLAtIACQATAB4AJwAABSImEDYzMhYQBicyNjQmIyIGFBYBFAYrARUjETMyFgc0JisBFTMyNgGbl9fXl5jY2Jh6r696ea6uARJJODNHejhJRCMbMjIbIwzYAS7Y1/7Q10eu9K6u9K4BZjRHfQF1SDUZIXMhAAAAAgAiAUUC9gLGAAsAEwAAAREzFzczESMRBycRIREjNSEVIxEBi0RxckRGb3D+wXABKHABRQGBoaH+fwEJnp7+9wE7Rkb+xQAAAwALAAAC/wLGAAUACQAQAAATESM3MxEDIwEzAyMTIzUhFWJXNGkrUQH0UTxPxtIBJQEWAWtF/lD+6gLG/TsBbEQ8AAAEAAsAAALrAsYABQAJABgAIwAAExEjNzMRAyMBMwM3IyImNTQ2MhYVFAYPATcyNjU0JiMiBhQWYlc0aStRAfRRnXgENVJShFQYGo4qIywsIyEsLAEWAWtF/lD+6gLG/TuaTzw/U1Q8ITEhtNYuISItLkIuAAUAC//7A+4CxgAFAAkADwAcACoAABMRIzczEQMjATMDESM3MxEEIiY9ATQ2MzIWHQEUBzI2PQE0JiMiBh0BFBZiVzRpK1EB9FFmVzRpAUWKWVhGRVidJzAwJygxMQEWAWtF/lD+6gLG/TsBa0X+UAZeSHBKXV5JcEgaNS1wLjQ0LnAtNQAAAAADAAv/+wL0AsYABQAJAC8AABMRIzczEQMjATMSIiY1Mx4BMzI2NTQmKwE1MzI2NzYmIyIGFSM0NjMyFhUGBxYVFGJXNGkrUQH0UTKCXEUDMSUhKSwlIiIgJAEBJhwhLEZWPT5KATNAARYBa0X+UP7qAsb9NU5AIyciHiAjPCAbGiAnIEBMRDc+HxxJOQAAAAADACD/+wNmAs0AJAAoAE4AAAEVITU0PgY3PgE1NCYjIgYVIzQ2MzIWFRQGBw4DBxMjATMSIiY1Mx4BMzI2NTQmKwE1MzI2NzYmIyIGFSM0NjMyFhUGBxYVFAE//uEICRcMIQwoBCYiJR4hKkdUPzlPLDIGLBMYBHNRAfRRMoJcRQMxJSEpLCUiIiAkAQEmHCEsRlY9PkoBM0ABWkQZESEYHBAaCRsDHCodHCMnID5ORD4xQiUEHg8bDf6mAsb9NU5AIyciHiAjPCAbGiAnIEBMRDc+HxxJOQADAAv/+wLqAsYABQAJACUAABMRIzczEQMjATMDIiYnMx4BMzI2NCYjIgcnNzMVIwc2MzIWFRQGYlc0aStRAfRRGjxZAkcHKx8hKyshNRU/LdCYFBkqPEtRARYBa0X+UP7qAsb9NUk2GiEtQi0sE+9EYxFRPkFQAAADACD/+wNcAs0AJAAoAEQAAAEVITU0PgY3PgE1NCYjIgYVIzQ2MzIWFRQGBw4DBxMjATMDIiYnMx4BMzI2NCYjIgcnNzMVIwc2MzIWFRQGAT/+4QgJFwwhDCgEJiIlHiEqR1Q/OU8sMgYsExgEc1EB9FEaPFkCRwcrHyErKyE1FT8t0JgUGSo8S1EBWkQZESEYHBAaCRsDHCodHCMnID5ORD4xQiUEHg8bDf6mAsb9NUk2GiEtQi0sE+9EYxFRPkFQAAAAAwAd//sDYwLNACUAKQBFAAASIiY1Mx4BMzI2NTQmKwE1MzI2NzYmIyIGFSM0NjMyFhUGBxYVFAMjATMDIiYnMx4BMzI2NCYjIgcnNzMVIwc2MzIWFRQG+4JcRQMxJSEpLCUiIiAkAQEmHCEsRlY9PkoBM0BWUQH0URo8WQJHBysfISsrITUVPy3QmBQZKjxLUQEQTkAjJyIeICM8IBsaICcgQExENz4fHEk5/qkCxv01STYaIS1CLSwT70RjEVE+QVAAAAQAE//7A3wCxgAKAA0AEQAtAAATNSM1EzMRMxUjFSczNRMjATMDIiYnMx4BMzI2NCYjIgcnNzMVIwc2MzIWFRQG8N3kPzo6zYcfUQH0URo8WQJHBysfISsrITUVPy3QmBQZKjxLUQEWazgBDf77QGurnf2iAsb9NUk2GiEtQi0sE+9EYxFRPkFQAAAABAAL//sCuwLGAAUACQAYACAAABMRIzczEQMjATMCIiY1NDY/ATMHMzIWFRQGMjY0JiIGFGJXNGkrUQH0UQqCVBcbjVd4BTVStkItLUItARYBa0X+UP7qAsb9NVQ8IDAitJlPPD4RLUIuLkIABAAY//sDIwLGABsAHwAuADYAABMiJiczHgEzMjY0JiMiByc3MxUjBzYzMhYVFAYDIwEzAiImNTQ2PwEzBzMyFhUUBjI2NCYiBhSvPFkCRwcrHyErKyE1FT8t0JgUGSo8S1EMUQH0UQqCVBcbjVd4BTVStkItLUItARBJNhohLUItLBPvRGMRUT5BUP7wAsb9NVQ8IDAitJlPPD4RLUIuLkIAAAAFAAv/+wLyAsYABQAJAB0AKAAyAAATESM3MxEDIwEzAyImNTQ3JjU0NjMyFhUUBxYVFAYnMjY0JiMiBhUUFjcyNjQmIyIGFBZiVzRpK1EB9FEVQFU9KEg4OUcoPlRCJSkqIyQrKyMcIiMbGiIiARYBa0X+UP7qAsb9NU07SSQfNzFBQTE3HyVIPExAKz4rKx8eLM4gMCAgMCAAAAAFAB3/+wNrAs0AJQApAD0ASABSAAASIiY1Mx4BMzI2NTQmKwE1MzI2NzYmIyIGFSM0NjMyFhUGBxYVFAMjATMDIiY1NDcmNTQ2MzIWFRQHFhUUBicyNjQmIyIGFRQWNzI2NCYjIgYUFvuCXEUDMSUhKSwlIiIgJAEBJhwhLEZWPT5KATNAVlEB9FEVQFU9KEg4OUcoPlRCJSkqIyQrKyMcIiMbGiIiARBOQCMnIh4gIzwgGxogJyBATEQ3Ph8cSTn+qQLG/TVNO0kkHzcxQUExNx8lSDxMQCs+KysfHizOIDAgIDAgAAAABQAY//sDWgLGABsAHwAzAD4ASAAAEyImJzMeATMyNjQmIyIHJzczFSMHNjMyFhUUBgMjATMDIiY1NDcmNTQ2MzIWFRQHFhUUBicyNjQmIyIGFRQWNzI2NCYjIgYUFq88WQJHBysfISsrITUVPy3QmBQZKjxLUQxRAfRRFUBVPShIODlHKD5UQiUpKiMkKysjHCIjGxoiIgEQSTYaIS1CLSwT70RjEVE+QVD+8ALG/TVNO0kkHzcxQUExNx8lSDxMQCs+KysfHizOIDAgIDAgAAUAG//7AxMCxgAGAAoAHgApADMAABMjEyM1IRUDIwEzAyImNTQ3JjU0NjMyFhUUBxYVFAYnMjY0JiMiBhUUFjcyNjQmIyIGFBZ2T8bSASWiUQH0URVAVT0oSDg5Ryg+VEIlKSojJCsrIxwiIxsaIiIBFgFsRDz9dgLG/TVNO0kkHzcxQUExNx8lSDxMQCs+KysfHizOIDAgIDAgAAIACwAAAnECxgAFAAkAABMRIzczEQMjATNiVzRpK1EB9FEBFgFrRf5Q/uoCxgAAAAEAK//IAvsCLAAIAAAFCQEXByEVIRcBXf7OATIw2wJJ/bfbOAEyATIz20jcAAAAAAEALgAAApIC0gAIAAAhEQcnCQEHJxEBPNwyATIBMjPbAkvcMQEy/s4x3P21AAAAAAEAOv/IAwoCLAAIAAAFJzchNSEnNwEB2DHc/bcCSdwxATI4MtxI3DL+zgAAAQAt//QCkQLGAAgAAAkCNxcRMxE3ApH+zv7OMd1I2wEm/s4BMjHcAkv9tdwAAAAAAQBm//QCrgI8AAgAACUHAREjESEVIQKuMv4wRgGx/scmMgHQ/sgBsEYAAAABAC3/9AJ2AjwACAAAFycBITUhESMRYDMB0f7HAbFGDDIB0Eb+UAE4AAAAAAEAMAAAAngCSAAIAAAzNSEBNwERMxHHATn+MDIB0UVGAdAy/jABOP5QAAAAAQBeAAACpgJIAAgAADcBFwEhFSERM6MB0TL+MAE5/k9FeAHQMv4wRgGwAAABACv/LwL7AiwACgAABSMRIRcHCQEXByEC+0f9/tsw/s4BMjDbAknRAafcMgEyATIy3AAAAQBT/y8DIwIsAAoAABcRISc3CQEnNyERUwJJ3DEBMv7OMdz9/tEB79wy/s7+zjLc/lkAAAEALf/GAv0CxgAKAAAFCQEXByERMxEhFwFf/s4BMjDbAgFI/bfbOgEyATIy3AGq/g7cAAABAF7/xgMuAsYACgAAJQEnNyERMxEhJzcDLv7OMdz9t0cCAtwx+P7OMtwB8v5W3DIAAAAAAQBEAPsB6wFIAAMAADc1IRVEAaf7TU0AAf9hAvcAnwOVAAsAABIiJjUzFBYyNjUzFESIW0IzVDNCAvdXRy02Ni1HAAAB/2ECQgCfAu4ADwAAEiImPQEzFRQWMjY9ATMVFESIW0QzUDNEAkJYRw0NMDU1MA0NRwAAAgARAAACwAL0ABUAKwAAMxEjNTM1NDYzMhcVJiMiBh0BMxUjESERIzUzNTQ2MzIXFSYjIgYdATMVIxF7ampURSklFSkrKHt7AQhWVlRFKSUXKCsnkZEBpU9nS04NTAomL1xP/lsBpU9nS04NTAomL1xP/lsAAAAAAwARAAACKAL0ABUAHwAjAAAzESM1MzU0NjMyFxUmIyIGHQEzFSMRACImNTQ2MhYVFAMRMxF7ampURSklFycrKJGRATU0JCQ0ImhWAaVPZUtQDUwKJi9cT/5bAnojGhkkJBka/WMB9P4MAAAAAgARAAACFgL0ABUAGQAAMxEjNTM1NDYzMhcVJiMiBh0BMxUjETMRMxF7ampURSklFycrKJGR71YBpU9lS1ANTAomL1xP/lsC7v0SAAQAEQAAA4YC9AAJAA0AIwA5AAAAIiY1NDYyFhUUAxEzESERIzUzNTQ2MzIXFSYjIgYdATMVIxEhESM1MzU0NjMyFxUmIyIGHQEzFSMRA2Q0JCQ0ImhW/QdqalRFKSUVKSsoe3sBCFZWVEUpJRcoKyeRkQJ6IxoZJCQZGv1jAfT+DAGlT2dLTg1MCiYvXE/+WwGlT2dLTg1MCiYvXE/+WwADABEAAAN0AvQAAwAZAC8AACERMxEhESM1MzU0NjMyFxUmIyIGHQEzFSMRIREjNTM1NDYzMhcVJiMiBh0BMxUjEQMeVv0HampURSklFSkrKHt7AQhWVlRFKSUXKCsnkZEC7v0SAaVPZ0tODUwKJi9cT/5bAaVPZ0tODUwKJi9cT/5bAAACAF4AAAISAsYABQAPAAAzETMRIRUDIiY0NjMyFhQGXl0BV3EZIiIZGCIiAsb9klgBVSIwIyMwIgAAAAACAFEAAAF3Au4AAwANAAAzETMREyImNDYzMhYUBlFWlhkiIhkYIiIC7v0SAT0iMCMjMCIABf/eAAACUQOGAAMABwARABsAJQAAMxEzETMRMxEBIiY0NjMyFhQGMyImNDYzMhYUBjMiJjQ2MzIWFAZeXbxd/kUZIiIZGCIi5xkiIhkYIiLnGSIiGRgiIgLG/ToCxv06AxEiMCMjMCIiMCMjMCIiMCMjMCIAAAAABf/tAAACAwLNAAMABwATAB8AKwAAMyMRMxMjETMlIiY1NDYzMhYVFAYzIiY1NDYzMhYVFAYzIiY1NDYzMhYVFAanVlb5Vlb+ihojIxoZIyO1GiMjGhkjI7UaIyMaGSQkAfT+DAH0YCMaGSMjGRojIxoZIyMZGiMjGhkjIxkaIwAF/+3/JQIDAs0AAwAPABsAJwA0AAAzIxEzJyImNTQ2MzIWFRQGMyImNTQ2MzIWFRQGMyImNTQ2MzIWFRQGBxEUBiMiJzUWMzI1EadWVn0aIyMaGSMjtRojIxoZIyO1GiMjGhkkJD9VQxgQEAxOAfRgIxoZIyMZGiMjGhkjIxkaIyMaGSMjGRojYP3KS04DTQJVAiwAAf/YAfQAKQJyAAMAABMjNTMpUVEB9H4AAf9sAOIAlAEoAAMAADchNSGU/tgBKOJGAAAAAAH/NwDaAMkBHgADAAAnNSEVyQGS2kREAAH/Tf+6ALQAAAADAAAHNSEVswFnRkZGAAH/3f+CAEoATwAFAAAHNSM1MxUHHG1+fk/NAAAB/9UCxgAtA1oAAwAAEyM1My1YWALGlAAB/ukBHgEYAaEADwAAEzI3FQYjIiYjIgc1NjMyFn5ZQUFZL6MpWUFBWTWaAXIvVC8vL1QvLwAAAAH/SwE8ALYBkQADAAADNSEVtQFrATxVVQAAAAAB/sABLgFAAYMAAwAAATUhFf7AAoABLlVVAAAAAf82ANgAygEtAAMAABMVITXK/mwBLVVVAAAAAAH/yv9sAD0AWAAFAAAHNSM1MxUbG3OUlFjsAADDADL/5wHqAtMABgJvA3wEGgQiBCoEMgQ6BEIESgRSBFoEYgRqBHIEegSCBIoEkgSaBKIEqgSyBLoEwgTKBNIE2gTiBOoE8gT6BQIFCgUSBRoFIgUqBTIFOgVCBUoFUgVaBWIFagVyBXoFggWKBZIFmgWiBaoFsgW6BcIFygXSBdoF4gXqBfIF+gYCBgoGEgYaBiIGKgYyBjoGQgZKBlIGWgZiBmoGcgZ6BoIGigaSBpoGogaqBrIGugbCBsoG0gbaBuIG6gbyBvoHAgcKBxIHGgciByoHMgc6B0IHSgdSB1oHYgdqB3IHegeCB4oHkgeaB6IHqgeyB7oHwgfKB9IH2gfiB+oH8gf6CAIICggSCBoIIggqCDIIOghCCEoIUghaCGIIaghyCHoIggiKCJIImgiiCKoIsgi6CMIIygjSCNoI4gjqCPII+gkCCQoJEgkaCSIJKgkyCToJQglKCVIJWgliCWoJcgl6CYIJigmSCZoJogmqCbIJugnCCcoJ0gnaCeIJ6gnyCfoKAgoKChIAABM3BzcBEwckMhU0NyI0MhQjFhc0MhQjFhUUIxYXNDIUIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYjFhUUIjUGIxYVFCI1BiMWFRQiNQYHMhQiNQYHMhQiNDMmNTQyFTQzJjQ3IjQyFTQ3IjQzMhc0NyI0MzIXNDciNDMyFzQ3IjQyFTQ3IjQyFTQ3IjU0NyI0MhU0NyI0MzIXNDciNDMyFzQ3IjQyFTQ3IjQyFTQ3IjU0NyI0MzIXNDciNDIVNDciNDIVNDciNDIVNDciNDIVNDciNTQ3IjQyFTQ3IjQzMhc0NyI0MhU0NyI0MhU0NyI0MhU0NyI0MhU0NyI1NDciNDIVNDciNDMyFzQ3IjQyFTQ3IjQzMhc0NyI0MzIXNDciNTQ3IjQyFTQ3IjQyFTQ3IjQyFTQ3IjQyFTQ3IjQyFTQ3IjU0NyI0MhU0NyI0MzIXNDciNDMyFzQ3IjQzMhc0NyI0MhU0NyI0MzIXNDciNTQ3IicyFzQ3IjU0NyI0MhQjFhc0MhQjFhc0MhQjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCMWFRQiNQYjFhUUIxYVFCI1BiMWFRQjFhUUIjUGIxYVFCMWFRQiNQYjIjUGIyI1BiMiNDMyFzQ3IjU0NyI0MzIXNDciNTQ3IjQyFTQ3IjU0NyI0MzIXNDciNTQ3IjQyFTQ3IjU0NyI0MzIXNDciNTQ3IjQyFTQ3IjQzMhc0NyI1NDciNDMyFzQ3IjU0NyI0MzIXNDciNTQ3IjQyFTQ3IjU0NyI0AjIUIjUGIxYVFCMWFRQiNQYjIjUGIyI1BiMiNQYjIjUGIyI1BiMiNQYjIjUGIxYVFCI1BiMiNQYjIjUGIyI1BiMiNQYjIjUGIyI1BiMiNQYjIjU0NyI1BiMiNTQ3IjQyFTQyFTQzMhc0MhU0MzIXNDIVNDIVNDIVNDIVNDIVNDciNDMyFzQyFTQzMhc0MhU0MhU0MzIXNDMyFzQzMhcDBiMWFTQ3IjcGIxYVNDciNwYjFhU0NyI3BiMWFzQ3IjUGIxYXNDciMyI1BiMWFzQ3BiMWFzQ3IiMiNQYjFhc0NwYjFhU0NyInBiMWFzQ3IjcGIxYVNDciNwYjFhU0NyI3BiMWFzQ3IjcGIxYXNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciJwYjFhU0NyI3BiMWFzQ3IicGIxYXNDciJwYjFhU0NyInBiMWFzQ3IicGIxYXNDciBwYjFhc0NyInBiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFzQ3IicGIxYVNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciNwYjFhU0NyInBiMWFzQ3IgcGIxYVNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYVNDciJwYjFhU0NyInBiMWFTQ3IicGIxYVNDciJwYjFhU0NyIlBiMWFTQ3IgcGIxYVNDciIyI1BiMWFTQ3BiMWFTQ3IicGIxYXNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYVNDciNwYjFhU0NyI1BiMWFTQ3IhciNQYjFhc0NwYjFhU0NyIjIjUGIxYVNDcGIxYVNDciJwYjFhU0NyIjIjUGIxYVNDcGIxYXNDciJwYjFhU0NyInBiMWFzQ3IjcGIxYVNDciJwYjFhc0NyI3BiMWFzQ3IicGIxYVNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciNQYjFhc0NyIXIjUGIxYVNDcGIxYVNDciIyI1BiMWFTQ3BiMWFzQ3IicGIxYXNDciIyI1BiMWFzQ3BiMWFTQ3IicGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYXNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYXNDciJwYjFhU0NyInBiMWFzQ3IicGIxYXNDciNwYjFhU0NyInBiMWFzQ3IjcGIxYXNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYVNDciNwYjFhU0NyI1BiMWFTQ3IhcGIxYVNDciJwYjFhc0NyI3BiMWFTQ3IicGIxYVNDciNwYjFhc0NyIXIjUGIxYXNDcGIxYXNDciIyI1BiMWFTQ3BiMWFTQ3IicGIxYVNDciIyI1BiMWFzQ3BiMWFTQ3IicGIxYXNDciJwYjFhU0NyIjIjUGIxYVNDcGIxYVNDciJwYjFhc0NyInBiMWFzQ3IicGIxYXNDciJwYjFhc0NyIXBiMWFTQ3IicGIxYXNDciNwYjFhc0NyInBiMWFzQ3IicGIxYVNDciNwYjFhU0NyInBiMWFTQ3IicGIxYXNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYVNDciFyI1BiMWFTQ3BiMWFTQ3IiMiNQYjFhc0NwYjFhU0NyInBiMWFzQ3IiMiNQYjFhU0NwYjFhU0NyInBiMWFzQ3IicGIxYVNDciIyI1BiMWFzQ3BiMWFzQ3IicGIxYVNDciJwYjFhc0NyInBiMWFzQ3IjcGIxYXNDciJwYjFhc0NyInBiMWFTQ3IicGIxYXNDciNwYjFhc0NyInBiMWFzQ3IjcGIxYVNDciJwYjFhU0NyInBiMWFzQ3IgciNQYjFhU0NyI1BiMWFTQ3BiMWFzQ3IgciNQYjFhU0NwYjFhc0NyIjIjUGIxYVNDcGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYXNDciNwYjFhU0NyInBiMWFTQ3IjcGIxYXNDciJwYjFhU0NyInBiMWFTQ3IjcGIxYXNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYVNDciNyI1BiMWFTQ3BiMWFTQ3IgcGIxYXNDciNQYjFhU0NyIXIjUGIxYXNDciNQYjFhU0NwYjFhc0NyIjIjUGIxYVNDcGIxYXNDciJwYjFhU0NyIBBiMWFTQ3IgEGIxYVNDciJwYjFhU0NyI3BiMWFTQ3IicGIxYXNDciASI1BiMWFTQBBiMWFTQ3IgEGIxYVNDci6oGD6f5h8s0BawoEBAoEAwEKBAQEAwEKBAQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMEBAQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMEBAQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAQECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKAQMECgEDBAoBAwQKBAQKBAQEBAoEBAUEAQQEBQQBBAQFBAEEBAoEBAoEBAQECgQEBQQBBAQFBAEEBAoEBAoEBAQEBQQBBAQKBAQKBAQKBAQKBAQEBAoEBAUEAQQECgQECgQECgQECgQEBAQKBAQFBAEEBAoEBAUEAQQEBQQBBAQEBAoEBAoEBAoEBAoEBAoEBAQECgQEBQQBBAQFBAEEBAUEAQQECgQEBQQBBAQEBF8EAQQEBAQKBAMBCgQDAQoEBAoBAwQEBAoBAwQKAQMEBAQKAQMEBAQKAQMEBAQKAQMECgEDBAQECgEDBAQECgEDBAQECgEDBAQECgEDBAQECgEEBQEEBQEEBQUEAQQEBAQFBAEEBAQECgQEBAQFBAEEBAQECgQEBAQFBAEEBAQECgQEBQQBBAQEBAUEAQQEBAQFBAEEBAQECgQEBARQCgoBAwQEBAoBBAUBBAUBBAUBBAUBBAUBBAUBBAUBAwQKAQQFAQQFAQQFAQQFAQQFAQQFAQQFAQQFBAQBBAUEBAoKBQQBCgUEAQoKCgoKBAQFBAEKBQQBCgoFBAEFBAEFBAGgAQMEBAQKAQMEBAQKAQMEBAQKAQMDAQQEAQMDAQQEDgQBAwMBCgEDAwEEBAYEAQMDARQBAwQEBAoBAwMBBAQKAQMEBAQKAQMEBAQKAQMDAQQERgEDAwEEBAoBAwQEBAoBAwQEBAoBAwQEBAoBAwQEBCgBAwMBBAQKAQMDAQQECgEDBAQECgEDAwEEBAoBAwMBBAQoAQMDAQQECgEDBAQECgEDBAQEMgEDBAQECgEDAwEEBAoBAwQEBAoBAwQEBAoBAwQEBAoBAwQEBDIBAwQEBAoBAwMBBAQyAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQoAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQKAQMEBAQBNgEDBAQE0gEDBAQEBgQBAwQUAQMEBAQKAQMDAQQEFAEDBAQECgEDBAQEFAEDBAQECgEDBAQEFAEDBAQECgEDBAQECgEDBAQEAQMEBAQOBAEDAwEKAQMEBAQGBAEDBBQBAwQEBAoBAwQEBAYEAQMEHgEDAwEEBAoBAwQEBAoBAwMBBAQUAQMEBAQKAQMDAQQEFAEDAwEEBAoBAwQEBBQBAwQEBAoBAwQEBAoBAwQEBAEDAwEEBA4EAQMECgEDBAQEBgQBAwQUAQMDAQQECgEDAwEEBAYEAQMDAR4BAwQEBAoBAwQEBAoBAwQEBB4BAwQEBAoBAwMBBAQKAQMEBAQeAQMEBAQKAQMDAQQECgEDBAQERgEDAwEEBAoBAwMBBAQKAQMEBAQKAQMDAQQEFAEDAwEEBAoBAwQEBAoBAwQEBAoBAwQEBAoBAwQEBAEDBAQEUAEDBAQECgEDAwEEBAoBAwQEBAoBAwQEBAoBAwMBBAQOBAEDAwEKAQMDAQQEBgQBAwQUAQMEBAQKAQMEBAQGBAEDAwEeAQMEBAQKAQMDAQQECgEDBAQEBgQBAwQoAQMEBAQKAQMDAQQECgEDAwEEBAoBAwMBBARQAQMDAQQEZAEDBAQECgEDAwEEBB4BAwMBBAQKAQMDAQQECgEDBAQEFAEDBAQECgEDBAQECgEDAwEEBBQBAwQEBAoBAwQEBAoBAwQEBA4EAQMECgEDBAQEBgQBAwMBFAEDBAQECgEDAwEEBAYEAQMEHgEDBAQECgEDAwEEBAoBAwQEBAYEAQMDASgBAwMBBAQKAQMEBAQKAQMDAQQECgEDAwEEBCgBAwMBBAQKAQMDAQQECgEDBAQECgEDAwEEBBQBAwMBBAQKAQMDAQQECgEDBAQECgEDBAQEeAEDAwEEBC4EAQMEBAQBAwQoAQMDAQQEJAQBAwQKAQMDAQQEBgQBAwQUAQMEBAQKAQMEBAQKAQMEBAQKAQMDAQQEFAEDBAQECgEDBAQEFAEDAwEEBAoBAwQEBAoBAwQEBBQBAwMBBAQKAQMEBAQUAQMEBAQKAQMEBAQYBAEDBAoBAwQEBBQBAwMBBAQBAwQEBA4EAQMDAQQEAQMECgEDAwEEBAYEAQMEFAEDAwEEBAoBAwQEBP7oAQMEBAQBIgEDBAQECgEDBAQEFAEDBAQECgEDAwEEBP7sBAEDBAEYAQMEBAT+8gEDBAQEAqMw/Ar+FAGSDFYFBAEKCgEDBAoBBAUBAwQKAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEBAEEBQQEAQQFBAQBBAUEAwEKBAMBCgoBBAUFBQEIAQoFBAEKBAMBCgQDAQoEAwEKBQQBCgUEAQUEAQoFBAEKBAMBCgQDAQoFBAEKBQQBBQQBCgQDAQoFBAEKBQQBCgUEAQoFBAEFBAEKBQQBCgQDAQoFBAEKBQQBCgUEAQoFBAEFBAEKBQQBCgQDAQoFBAEKBAMBCgQDAQUEAQoFBAEKBQQBCgUEAQoFBAEKBQQBBQQBCgUEAQoEAwEKBAMBCgQDAQoFBAEKBAMBBQQB8AQDAQUEAQoKAQMECgEDBAoBBAUEBAEEBQEEBQQEAQQFBAQBBAUBBAUEBAEEBQEEBQQEAQQFAQQFBAQBBAUEBAEEBQEEBQQEAQQFAQQFBAQBBAUBBAUEBAEEBQEEBQQEAQQFAQQFBAQEBAQECgQDAQUEAQoEAwEFBAEKBQQBBQQBCgQDAQUEAQoFBAEFBAEKBAMBBQQBCgUEAQoEAwEFBAEKBAMBBQQBCgQDAQUEAQoFBAEFBAEK/soKBAQBBAUBBAUEBAQEBAQEBAQEBAQEBAQEAQQFBAQEBAQEBAQEBAQEBAQEBAUEAQQEBQQBCgUFBQUEBAUFBAQFBQUFBQUFBQUEAQoEBAUFBAQFBQUFBAQEBAT+qgQBBAQBDgQBBAQBDgQBBAQBDgQBAwMBDgQBAwMBBAQBAwMPBAEDAwEEBAEDAw8EAQQEAQQEAQMDAQ4EAQQEAQ4EAQQEAQ4EAQMDAfQEAQMDAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQ4EAQMDAQQEAQMDAQQEAQQEAQQEAQMDAQQEAQMDARAEAQMDAQQEAQQEAQQEAQQEAQ4EAQQEAQQEAQMDAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQ4EAQQEAQQEAQMDARAEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQ4EAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAQQEAeIEAQQEAQQEAQQEDwQBBAQBBAQBAwMBDgQBBAQBBAQBBAQBDgQBBAQBBAQBBAQBDgQBBAQBBAQBBAQBDgQBBAQBDgQBBAQBCgQEAQMDDwQBBAQBBAQBBAQPBAEEBAEEBAEEBAEEBAEEBA8EAQMDAQQEAQQEAQQEAQMDAQ4EAQQEAQQEAQMDAQ4EAQMDAQQEAQQEAQ4EAQQEAQQEAQQEAQ4EAQQEAQ4EAQMDAQoEBAEEBA8EAQQEAQQEAQQEDwQBAwMBBAQBAwMBBAQBAwMPBAEEBAEEBAEEBAEEBAEEBAEOBAEEBAEEBAEDAwEEBAEEBAEOBAEEBAEEBAEDAwEEBAEEBAG4BAEDAwEEBAEDAwEOBAEEBAEEBAEDAwEOBAEDAwEEBAEEBAEOBAEEBAEEBAEEBAEOBAEEBAEOBAEEBAHYBAEEBAEEBAEDAwEOBAEEBAEEBAEEBAEOBAEDAwEUBAQBAwMPBAEDAwEEBAEEBA8EAQQEAQQEAQQEAQQEAQMDDwQBBAQBBAQBAwMBBAQBBAQBBAQBBAQPBAEEBAEEBAEDAwEEBAEDAwEEBAEDAwHCBAEDAwGwBAEEBAEEBAEDAwEOBAEDAwEEBAEDAwEEBAEEBAEOBAEEBAEEBAEEBAEEBAEDAwEOBAEEBAEEBAEEBAEOBAEEBAEUBAQBBAQPBAEEBAEEBAEDAw8EAQQEAQQEAQMDAQQEAQQEDwQBBAQBBAQBAwMBBAQBBAQBBAQBAwMPBAEDAwEEBAEEBAEEBAEDAwEEBAEDAwEOBAEDAwEEBAEDAwEEBAEEBAEEBAEDAwEOBAEDAwEEBAEDAwEOBAEEBAEEBAEEBAGuBAEDAwFkBAQBBAQLBAQBBARfBAEDAwFQBAQBBAQPBAEDAwEEBAEEBA8EAQQEAQQEAQQEAQ4EAQQEAQQEAQMDAQ4EAQQEAQQEAQQEAQ4EAQMDAQQEAQQEAQQEAQQEAQ4EAQMDAQQEAQQEAQ4EAQQEAQQEAQQEATIEBAEEBBkEAQQEAS4EAQMDAQ4EAQQEAQoEBAEDAwsEBAEEBA8EAQMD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bGFyAABFAHUAYwBsAGkAZAAgACAAaQBzACAAYQAgAHQAcgBhAGQAZQBtAGEAcgBrACAAbwBmACAAUwB3AGkAcwBzACAAVAB5AHAAZQBmAGEAYwBlAHMALgAARXVjbGlkICBpcyBhIHRyYWRlbWFyayBvZiBTd2lzcyBUeXBlZmFjZXMuAABTAHcAaQBzAHMAIABUAHkAcABlAGYAYQBjAGUAcwAAU3dpc3MgVHlwZWZhY2VzAABTAHcAaQBzAHMAIABUAHkAcABlAGYAYQBjAGUAcwAAU3dpc3MgVHlwZWZhY2VzAABDAG8AcAB5AHIAaQBnAGgAdAAgACgAYwApACAAMgAwADEAOAAgAGIAeQAgAFMAdwBpAHMAcwAgAFQAeQBwAGUAZgBhAGMAZQBzAC4AIABBAGwAbAAgAHIAaQBnAGgAdABzACAAcgBlAHMAZQByAHYAZQBkAC4AIAB8AEQAQwBOAFQAAENvcHlyaWdodCAoYykgMjAxOCBieSBTd2lzcyBUeXBlZmFjZXMuIEFsbCByaWdodHMgcmVzZXJ2ZWQuIHxEQ05UAABoAHQAdABwADoALwAvAHcAdwB3AC4AcwB3AGkAcwBzAHQAeQBwAGUAZgBhAGMAZQBzAC4AYwBvAG0AAGh0dHA6Ly93d3cuc3dpc3N0eXBlZmFjZXMuY29tAABoAHQAdABwADoALwAvAHcAdwB3AC4AcwB3AGkAcwBzAHQAeQBwAGUAZgBhAGMAZQBzAC4AYwBvAG0AAGh0dHA6Ly93d3cuc3dpc3N0eXBlZmFjZXMuY29tAABQAGwAZQBhAHMAZQAgAHIAZQBmAGUAcgAgAHQAbwAgAHQAaABlACAAbABpAGMAZQBuAHMAZQAgAHkAbwB1ACAAYQBjAGMAZQBwAHQAZQBkACAAdwBoAGUAbgAgAHAAdQByAGMAaABhAHMAaQBuAGcALgAAUGxlYXNlIHJlZmVyIHRvIHRoZSBsaWNlbnNlIHlvdSBhY2NlcHRlZCB3aGVuIHB1cmNoYXNpbmcuAABoAHQAdABwADoALwAvAHcAdwB3AC4AcwB3AGkAcwBzAHQAeQBwAGUAZgBhAGMAZQBzAC4AYwBvAG0ALwBsAGkAYwBlAG4AcwBpAG4AZwAvACMAcgBlAHQAYQBpAGwALQBmAG8AbgB0AC0AcwBvAGYAdAB3AGEAcgBlAC0AbABpAGMAZQBuAGMAZQAAaHR0cDovL3d3dy5zd2lzc3R5cGVmYWNlcy5jb20vbGljZW5zaW5nLyNyZXRhaWwtZm9udC1zb2Z0d2FyZS1saWNlbmNlAABFAHUAYwBsAGkAZAAgAEMAaQByAGMAdQBsAGEAcgAgAEIAAEV1Y2xpZCBDaXJjdWxhciBCAABSAGUAZwB1AGwAYQByAABSZWd1bGFyAABFAHUAYwBsAGkAZAAgAEMAaQByAGMAdQBsAGEAcgAgAEIAIABSAGUAZwB1AGwAYQByAABFdWNsaWQgQ2lyY3VsYXIgQiBSZWd1bGFyAAAAAgAAAAAAAP7nAEsAAAAAAAAAAAAAAAAAAAAAAAAAAALDAAAAAQACAAMABAAFAAYABwAIAAkACgALAAwADQAOAA8AEAARABIAEwAUABUAFgAXABgAGQAaABsAHAAdAB4AHwAgACEAIgAjACQAJQAmACcAKAApACoAKwAsAC0ALgAvADAAMQAyADMANAA1ADYANwA4ADkAOgA7ADwAPQA+AD8AQABBAEIAQwBEAEUARgBHAEgASQBKAEsATABNAE4ATwBQAFEAUgBTAFQAVQBWAFcAWABZAFoAWwBcAF0AXgBfAGAAYQECAKMAhACFAJYA6ACGAI4AiwCdAKkBAwCKANoAgwDyAPMAjQCIAMMA3gDxAJ4AqgD1APQA9gCiAK0AyQDHAK4AYgBjAJAAZADLAGUAyADKAM8AzADNAM4A6QBmANMA0ADRAK8AZwDwAJEA1gDUANUAaADrAO0AiQBqAGkAawBtAGwAbgCgAG8AcQBwAHIAcwB1AHQAdgB3AOoAeAB6AHkAewB9AHwAoQB/AH4AgACBAOwA7gC6AQQBBQEGAQcBCAEJAP0A/gEKAQsBDAENAP8BAAEOAQ8BEAEBAREBEgETARQBFQEWARcBGAEZARoBGwEcAPgA+QEdAR4BHwEgASEBIgEjASQBJQEmAScBKAEpASoBKwEsAPoA1wEtAS4BLwEwATEBMgEzATQBNQE2ATcBOADiAOMBOQE6ATsBPAE9AT4BPwFAAUEBQgFDAUQBRQFGALAAsQFHAUgBSQFKAUsBTAFNAU4BTwFQAPsA/ADkAOUBUQFSAVMBVAFVAVYBVwFYAVkBWgFbAVwBXQFeAV8BYAFhAWIBYwFkAWUBZgC7AWcBaAFpAWoA5gDnAWsBbAFtAW4BbwFwAXEBcgFzAXQBdQDYAOEA2wDcAN0A4ADZAN8BdgF3AXgBeQF6AXsBfAF9AX4BfwGAAYEBggGDAYQBhQGGAYcBiAGJAYoBiwGMAY0BjgGPAZABkQGSAZMBlAGVAZYBlwGYAZkBmgGbAZwBnQGeAZ8BoAGhAaIBowGkAaUBpgGnAagBqQGqAasBrAGtAa4BrwGwAbEBsgGzAbQBtQG2AbcBuAG5AboBuwG8Ab0BvgG/AcABwQHCAcMBxAHFAcYBxwHIAckBygHLAcwBzQHOAc8B0AHRAdIB0wHUAdUB1gHXAdgB2QHaAdsB3AHdAd4B3wHgAeEB4gHjAeQB5QHmAecB6AHpAeoB6wHsAe0B7gHvAfAB8QHyAfMB9AH1AfYB9wH4AfkB+gH7AfwB/QH+Af8CAAIBAgICAwIEAgUCBgIHAggAsgCzALYAtwDEALQAtQDFAIIAwgCHAKsAxgC+AL8AvAIJAgoCCwIMAg0CDgIPAhACEQISAhMCFAIVAhYCFwIYAhkCGgIbAhwCHQIeAh8CIACMAiECIgIjAiQCJQImAicCKAIpAioCKwIsAi0CLgIvAjACMQIyAjMCNAI1AjYCNwI4AjkCOgI7AjwA7wI9Aj4CPwDAAMECQAJBAkICQwJEAkUCRgJHAkgCSQJKAksCTAJNAk4CTwJQAlECUgJTAlQCVQJWAlcCWAJZAloCWwJcAl0CXgJfAmACYQJiAmMCZAJlAmYCZwJoAmkCagJrAmwCbQJuAm8CcAJxAnICcwJ0AnUCdgJ3AngCeQJ6AnsCfAJ9An4CfwKAAoECggKDAoQChQKGAocCiAKJAooCiwKMAo0CjgKPApACkQKSApMClAKVApYClwKYApkCmgKbApwCnQKeAp8CoAKhAqICowKkAqUCpgKnAqgCqQKqAqsCrAKtAq4CrwKwArECsgKzArQCtQK2ArcCuAK5AroCuwK8Ar0CvgK/AsACwQLCAsMCxALFAsYCxwLIAskCygLLAswCzQLOAs8C0ALRAtIC0wLUAtUC1gLXAtgC2Qd1bmkwMEEwB3VuaTAwQUQHQW1hY3JvbgdhbWFjcm9uBkFicmV2ZQZhYnJldmUHQW9nb25lawdhb2dvbmVrC0NjaXJjdW1mbGV4C2NjaXJjdW1mbGV4CkNkb3RhY2NlbnQKY2RvdGFjY2VudAZEY2Fyb24GZGNhcm9uBkRjcm9hdAdFbWFjcm9uB2VtYWNyb24GRWJyZXZlBmVicmV2ZQpFZG90YWNjZW50CmVkb3RhY2NlbnQHRW9nb25lawdlb2dvbmVrBkVjYXJvbgZlY2Fyb24LR2NpcmN1bWZsZXgLZ2NpcmN1bWZsZXgKR2RvdGFjY2VudApnZG90YWNjZW50B3VuaTAxMjIHdW5pMDEyMwtIY2lyY3VtZmxleAtoY2lyY3VtZmxleARIYmFyBGhiYXIGSXRpbGRlBml0aWxkZQdJbWFjcm9uB2ltYWNyb24GSWJyZXZlBmlicmV2ZQdJb2dvbmVrB2lvZ29uZWsLSmNpcmN1bWZsZXgLamNpcmN1bWZsZXgHdW5pMDEzNgd1bmkwMTM3BkxhY3V0ZQZsYWN1dGUHdW5pMDEzQgd1bmkwMTNDBkxjYXJvbgZsY2Fyb24ETGRvdARsZG90Bk5hY3V0ZQZuYWN1dGUHdW5pMDE0NQd1bmkwMTQ2Bk5jYXJvbgZuY2Fyb24DRW5nA2VuZwdPbWFjcm9uB29tYWNyb24GT2JyZXZlBm9icmV2ZQ1PaHVuZ2FydW1sYXV0DW9odW5nYXJ1bWxhdXQGUmFjdXRlBnJhY3V0ZQd1bmkwMTU2B3VuaTAxNTcGUmNhcm9uBnJjYXJvbgZTYWN1dGUGc2FjdXRlC1NjaXJjdW1mbGV4C3NjaXJjdW1mbGV4B3VuaTAxNjIHdW5pMDE2MwZUY2Fyb24GdGNhcm9uBFRiYXIEdGJhcgZVdGlsZGUGdXRpbGRlB1VtYWNyb24HdW1hY3JvbgZVYnJldmUGdWJyZXZlBVVyaW5nBXVyaW5nDVVodW5nYXJ1bWxhdXQNdWh1bmdhcnVtbGF1dAdVb2dvbmVrB3VvZ29uZWsLV2NpcmN1bWZsZXgLd2NpcmN1bWZsZXgLWWNpcmN1bWZsZXgLeWNpcmN1bWZsZXgGWmFjdXRlBnphY3V0ZQpaZG90YWNjZW50Cnpkb3RhY2NlbnQHdW5pMDE4Rgd1bmkwMjE4B3VuaTAyMTkHdW5pMDIxQQd1bmkwMjFCB3VuaTAyMzIHdW5pMDIzMwd1bmkwMjM3B3VuaTAyNTkHdW5pMDJCQgd1bmkwMkJDB3VuaTA0MDEHdW5pMDQwMgd1bmkwNDAzB3VuaTA0MDQHdW5pMDQwNQd1bmkwNDA2B3VuaTA0MDcHdW5pMDQwOAd1bmkwNDA5B3VuaTA0MEEHdW5pMDQwQgd1bmkwNDBDB3VuaTA0MEUHdW5pMDQwRgd1bmkwNDEwB3VuaTA0MTEHdW5pMDQxMgd1bmkwNDEzB3VuaTA0MTQHdW5pMDQxNQd1bmkwNDE2B3VuaTA0MTcHdW5pMDQxOAd1bmkwNDE5B3VuaTA0MUEHdW5pMDQxQgd1bmkwNDFDB3VuaTA0MUQHdW5pMDQxRQd1bmkwNDFGB3VuaTA0MjAHdW5pMDQyMQd1bmkwNDIyB3VuaTA0MjMHdW5pMDQyNAd1bmkwNDI1B3VuaTA0MjYHdW5pMDQyNwd1bmkwNDI4B3VuaTA0MjkHdW5pMDQyQQd1bmkwNDJCB3VuaTA0MkMHdW5pMDQyRAd1bmkwNDJFB3VuaTA0MkYHdW5pMDQzMAd1bmkwNDMxB3VuaTA0MzIHdW5pMDQzMwd1bmkwNDM0B3VuaTA0MzUHdW5pMDQzNgd1bmkwNDM3B3VuaTA0MzgHdW5pMDQzOQd1bmkwNDNBB3VuaTA0M0IHdW5pMDQzQwd1bmkwNDNEB3VuaTA0M0UHdW5pMDQzRgd1bmkwNDQwB3VuaTA0NDEHdW5pMDQ0Mgd1bmkwNDQzB3VuaTA0NDQHdW5pMDQ0NQd1bmkwNDQ2B3VuaTA0NDcHdW5pMDQ0OAd1bmkwNDQ5B3VuaTA0NEEHdW5pMDQ0Qgd1bmkwNDRDB3VuaTA0NEQHdW5pMDQ0RQd1bmkwNDRGB3VuaTA0NTEHdW5pMDQ1Mgd1bmkwNDUzB3VuaTA0NTQHdW5pMDQ1NQd1bmkwNDU2B3VuaTA0NTcHdW5pMDQ1OAd1bmkwNDU5B3VuaTA0NUEHdW5pMDQ1Qgd1bmkwNDVDB3VuaTA0NUUHdW5pMDQ1Rgd1bmkwNDYyB3VuaTA0NjMHdW5pMDQ3Mgd1bmkwNDczB3VuaTA0NzQHdW5pMDQ3NQd1bmkwNDkwB3VuaTA0OTEHdW5pMDQ5Mgd1bmkwNDkzB3VuaTA0OTYHdW5pMDQ5Nwd1bmkwNDlBB3VuaTA0OUIHdW5pMDRBMgd1bmkwNEEzB3VuaTA0QUUHdW5pMDRBRgd1bmkwNEIwB3VuaTA0QjEHdW5pMDRCMgd1bmkwNEIzB3VuaTA0QjYHdW5pMDRCNwd1bmkwNEJBB3VuaTA0QkIHdW5pMDRDMAd1bmkwNENGB3VuaTA0RDgHdW5pMDREOQd1bmkwNEUyB3VuaTA0RTMHdW5pMDRFOAd1bmkwNEU5B3VuaTA0RUUHdW5pMDRFRgZXZ3JhdmUGd2dyYXZlBldhY3V0ZQZ3YWN1dGUJV2RpZXJlc2lzCXdkaWVyZXNpcwd1bmkxRTlFB3VuaTFFQ0EHdW5pMUVDQgd1bmkxRUNDB3VuaTFFQ0QHdW5pMUVFNAd1bmkxRUU1BllncmF2ZQZ5Z3JhdmUHdW5pMjAwNwd1bmkyMDA4B3VuaTIwMDkHdW5pMjAwQgd1bmkyMDYwB3VuaTIwNzAHdW5pMjA3NAd1bmkyMDc1B3VuaTIwNzYHdW5pMjA3Nwd1bmkyMDc4B3VuaTIwNzkHdW5pMjA4MAd1bmkyMDgxB3VuaTIwODIHdW5pMjA4Mwd1bmkyMDg0B3VuaTIwODUHdW5pMjA4Ngd1bmkyMDg3B3VuaTIwODgHdW5pMjA4OQRFdXJvB3VuaTIwQjQHdW5pMjBCOAd1bmkyMEJEB3VuaTIxMTYHdW5pMjExNwd1bmkyMTUwB3VuaTIxNTEHdW5pMjE1MghvbmV0aGlyZAl0d290aGlyZHMHdW5pMjE1NQd1bmkyMTU2B3VuaTIxNTcHdW5pMjE1OAd1bmkyMTU5B3VuaTIxNUEJb25lZWlnaHRoDHRocmVlZWlnaHRocwtmaXZlZWlnaHRocwxzZXZlbmVpZ2h0aHMHdW5pMjE1RglhcnJvd2xlZnQHYXJyb3d1cAphcnJvd3JpZ2h0CWFycm93ZG93bgd1bmkyMTk2B3VuaTIxOTcHdW5pMjE5OAd1bmkyMTk5B3VuaTIxQjAHdW5pMjFCMQd1bmkyMUIyB3VuaTIxQjMHdW5pRjZEMQd1bmlGNkQ0A2ZfZgVmX2ZfaQVmX2ZfbAd1bmlGRUZGBE5VTEwCQ1IQTF9wZXJpb2RjZW50ZXJlZBBsX3BlcmlvZGNlbnRlcmVkD3VuaTA0MDdfdW5pMDQwNw91bmkwNDU3X3VuaTA0NTcPdW5pMDQ1N191bmkwNDU4BF80NzAEXzQ3MQRfNDcyBF80NzMEXzQ3NARfNDc2BF80NzcEXzQ3OARfNDc5BF80ODAEXzQ4MQRfNTA1BF81MTUDZl9pBF81MTkDZl9sBF81MjMDZl90A3RfdARfNTI2BF81MzEEXzUzMgRfNTM0BF81MzgEXzUzOQRfNTQwBF81NDEEXzU0MgRfNTQzBF81NDQEXzU0NQl6ZXJvLnplcm8Ib25lLm9udW0IdHdvLm9udW0KdGhyZWUub251bQlmb3VyLm9udW0JZml2ZS5vbnVtCHNpeC5vbnVtCnNldmVuLm9udW0KZWlnaHQub251bQluaW5lLm9udW0JemVyby5vbnVtDnplcm8ub251bV96ZXJvCG9uZS50bnVtCHR3by50bnVtCnRocmVlLnRudW0JZm91ci50bnVtCWZpdmUudG51bQhzaXgudG51bQpzZXZlbi50bnVtCmVpZ2h0LnRudW0JbmluZS50bnVtCXplcm8udG51bQ56ZXJvLnRudW1femVybwx1bmkyMDcwLnplcm8MdW5pMjA4MC56ZXJvCG9uZS5udW1yCHR3by5udW1yCnRocmVlLm51bXIJZm91ci5udW1yCWZpdmUubnVtcghzaXgubnVtcgpzZXZlbi5udW1yCmVpZ2h0Lm51bXIJbmluZS5udW1yCXplcm8ubnVtcg56ZXJvLm51bXJfemVybwhvbmUuZG5vbQh0d28uZG5vbQp0aHJlZS5kbm9tCWZvdXIuZG5vbQlmaXZlLmRub20Ic2l4LmRub20Kc2V2ZW4uZG5vbQplaWdodC5kbm9tCW5pbmUuZG5vbQl6ZXJvLmRub20OemVyby5kbm9tX3plcm8LaHlwaGVuLmNhc2UMdW5pMDBBRC5jYXNlC2VuZGFzaC5jYXNlC2VtZGFzaC5jYXNlEXF1ZXN0aW9uZG93bi5jYXNlD2V4Y2xhbWRvd24uY2FzZRJndWlsc2luZ2xsZWZ0LmNhc2UTZ3VpbHNpbmdscmlnaHQuY2FzZRJndWlsbGVtb3RsZWZ0LmNhc2UTZ3VpbGxlbW90cmlnaHQuY2FzZQ5wYXJlbmxlZnQuY2FzZQ9wYXJlbnJpZ2h0LmNhc2UQYnJhY2tldGxlZnQuY2FzZRFicmFja2V0cmlnaHQuY2FzZQ5icmFjZWxlZnQuY2FzZQ9icmFjZXJpZ2h0LmNhc2UIYmFyLmNhc2UOYnJva2VuYmFyLmNhc2UTcGVyaW9kY2VudGVyZWQuY2FzZQlwbHVzLmNhc2UKbWludXMuY2FzZQ1tdWx0aXBseS5jYXNlCmVxdWFsLmNhc2UJbGVzcy5jYXNlDGdyZWF0ZXIuY2FzZQphY3V0ZS5jYXNlCmJyZXZlLmNhc2UKY2Fyb24uY2FzZQxjZWRpbGxhLmNhc2UPY2lyY3VtZmxleC5jYXNlDWRpZXJlc2lzLmNhc2UOZG90YWNjZW50LmNhc2UEXzY3MQRfNjcyBF82NzMKZ3JhdmUuY2FzZRFodW5nYXJ1bWxhdXQuY2FzZQttYWNyb24uY2FzZQtvZ29uZWsuY2FzZQlyaW5nLmNhc2UKdGlsZGUuY2FzZQRfNjgwBF82ODEEXzY4MgRfNjgzBF82ODQMdW5pMDQ0OS5sb2NsDHVuaTA0MzcubG9jbAx1bmkwNDQ2LmxvY2wMdW5pMDQzRi5sb2NsDHVuaTA0NEMubG9jbAx1bmkwNDMyLmxvY2wMdW5pMDQxQi5sb2NsDHVuaTA0NDgubG9jbAx1bmkwNDQyLmxvY2wMdW5pMDQzNC5sb2NsDHVuaTA0MzMubG9jbAx1bmkwNDM4LmxvY2wMdW5pMDQxNC5sb2NsDHVuaTA0M0EubG9jbAx1bmkwNDM5LmxvY2wMdW5pMDQzNi5sb2NsDHVuaTA0MzEubG9jbAx1bmkwNDRFLmxvY2wMdW5pMDQzQi5sb2NsDHVuaTA0NEEubG9jbAAAAAAB//8AAgABAAAADAAAAC4AAAACAAUAAQItAAECLgIyAAICMwI+AAECPwJFAAICRgLCAAEABAAAAAIAAAAAAAEAAAAKAcQC6AAEREZMVAAaY3lybABGZ3JlawDSbGF0bgD+AAQAAAAA//8AEQAAAAEAAgADAAQABQALAAwADQAOAA8AEAARABIAEwAUABUAEAACQkdSIAA4U1JCIABiAAD//wARAAAAAQACAAMABAAFAAsADAANAA4ADwAQABEAEgATABQAFQAA//8AEgAAAAEAAgADAAQABQAGAAsADAANAA4ADwAQABEAEgATABQAFQAA//8AEgAAAAEAAgADAAQABQAHAAsADAANAA4ADwAQABEAEgATABQAFQAEAAAAAP//ABEAAAABAAIAAwAEAAUACwAMAA0ADgAPABAAEQASABMAFAAVABYAA0NBVCAAPk1PTCAAaFJPTSAAkgAA//8AEQAAAAEAAgADAAQABQALAAwADQAOAA8AEAARABIAEwAUABUAAP//ABIAAAABAAIAAwAEAAUACAAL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AFAAWgBkAG4AeACCAIwAAQAiAAAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAAAAEAIgALACgAMgA8AEYAUABaAGQAbgB4AIIAjAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAoAJgAwADoARABOAFgAYgBsAHYAgAABACAAAAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAAABACAACgAmADAAOgBEAE4AWABiAGwAdgCAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAJACQALgA4AEIATABWAGAAagB0AAEAHgAAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAAAAQAeAAkAJAAuADgAQgBMAFYAYABqAHQAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMACAAiACwANgBAAEoAVABeAGgAAQAcAAAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAAAAEAHAAIACIALAA2AEAASgBUAF4AaAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAcAIAAqADQAPgBIAFIAXAABABoAAAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAAABABoABwAgACoANAA+AEgAUgBcAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAGAB4AKAAyADwARgBQAAEAGAAAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAAAAQAYAAYAHgAoADIAPABGAFAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMABQAcACYAMAA6AEQAAQAWAAAAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwAAAAEAFgAFABwAJgAwADoARAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAQAGgAkAC4AOAABABQAAAAAAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAAABABQABAAaACQALgA4AAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAACAAEAEwAcAAAAAQABABIAAwADABgAIgAsAAEAEgAAAAAAAQABABIAAgABABMAHAAAAAIAAQATABwAAAABAAEAEgADAAAAAQASAAMAGAAiACwAAAABAAEAEgACAAEAEwAcAAAAAgABABMAHAAAAAEAAQASAAMAAgAWACAAAQAQAAAAAAABAAEAEgACAAEAEwAcAAAAAQABABIAAwAAAAEAEAACABYAIAAAAAEAAQASAAIAAQATABwAAAABAAEAEgADAAEAGgABABQAAQAkAAEAAAAkAAEAAQASAAIAAQATABwAAAACAAEAEwAcAAAAAwAAAAEAEgABABwAAQAAACQAAgABABMAHAAAAAEAAQHtAAMAAAABABQAAgAeACgAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAABAAEB7QADAAAAAQAWAAMAIAAqADQAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAQABAe0AAwAAAAEAGAAEACIALAA2AEAAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAEAAQHtAAMAAAABABoABQAkAC4AOABCAEwAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAABAAEB7QADAAAAAQAcAAYAJgAwADoARABOAFgAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAQABAe0AAwAAAAEAHgAHACgAMgA8AEYAUABaAGQAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAEAAQHtAAMAAAABACAACAAqADQAPgBIAFIAXABmAHAAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAABAAEB7QADAAAAAQAiAAkALAA2AEAASgBUAF4AaAByAHwAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAQABAe0AAwAAAAEAJAAKAC4AOABCAEwAVgBgAGoAdAB+AIgAAQAAACQAAgABABMAHAAAAAIAAQJrAnQAAAACAAECawJ0AAAAAgABAmsCdAAAAAIAAQJrAnQAAAAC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ABL/wAAX/+0AGf/xADn/9wA7/+UAQP/8AEL/vABg//wAdf/qAIT/wgCk//cArAAMAK7/8ADmABIA8P//APv/+QD8//UBQP/xAeYAEwHnAAICjP/sAo7/6wKQ/+sA4gAEAAYADP/wAA//9gAR//YAEgACABT/8AAVAA4AGv/3ABwACAAdAAMAHgADACL//QAk//8AJv/9ACr//QAy//0ANP/9ADf/2gA4//0AOf/nADr/+wA7//gAPP/OAD3/9wA///sAQP/1AEIADwBE//8ARQAAAEb//gBH//8ASP/+AEr//gBLAAAATAAAAE0AAABOAAAATwAAAFAAAABRAAAAUv/+AFMAAABU//8AVQAAAFYAAABX//8AWf/9AFr//wBbAAIAXP/9AF0AAABfAAkAYP/0AGcACQBq//8Aa//9AG7//wB4//0AeQAKAH7//wB///8AgP//AIH//wCC//8Ag///AIQABgCF//0AkP/9AJH//QCS//0Ak//9AJT//QCWAAAAl//9AJj//QCZ//0Amv/9AJv/zgCdAAAAnv//AJ///wCg//8Aof//AKL//wCj//8ApP//AKX//gCm//4Ap//+AKj//gCp//4AqgAAAKsAAACsAAAArQAAAK7//gCvAAAAsP/+ALH//gCy//4As//+ALT//gC1AAAAuv/9ALsAAAC8//0Avf//AL7//wC///8AwP//AMH//wDC//8Aw//9AMT//gDF//0Axv/+AMf//QDI//4Ayf/9AMr//gDM//8Azv//AND//gDS//4A1P/+ANb//gDY//4A2f/9ANr//gDb//0A3P/+AN3//QDe//4A3//9AOD//gDiAAAA5AAAAOYAAADoAAAA6gAAAOwAAADuAAAA8AAAAPIAAAD0AAAA9gAAAPgAAAD6AAAA+///AP4AAAEAAAABAgAAAQQAAAEF//0BBv/+AQf//QEI//4BCf/9AQr//gEL//0BDP/+AQ4AAAEQAAABEgAAARQAAAEWAAABGAAAARoAAAEb/9oBHP//AR3/2gEe//8BIP//ASH//QEj//0BJf/9ASf//QEp//0BK//9AS3/+wEu//8BL//OATD//QEx/84BMv/3ATMAAAE0//cBNQAAATb/9wE3AAABOP/9AToAAAE7/9oBPP//AT3/zgE+//0BPwAAAcv/+wHM//8Bzf/7Ac7//wHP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AAIAIv/WACP/7AA//8EAQgABAHX/2QFP//sBbf/eAXP/vgF2//YBeAADAXn/+AF6/+4Bi//JAZP/0AGgAAkBuf+3AcP/7wHiABUB5QAVAeb/2AKT/8gCsAACArT/9wK4//cCv//5AsL/zQABArsAAgAVAAn/9wAM/+oADf/pABL/6wAi//AAQP/8AEL/8ABg//wBXf/2AWD//QFz/9UBeP/xAX3/9wGA//kBi//xAZP/8gGY//gBnf//ArD/9wLB//YCwv/yABkACf/rAA3/xgAi/9EAI//jAD//vQBCAAUAdf/qAW3/2QFz/74Bdv/9AXn/9gF6/+4Bi//bAZP/5AGW//4Bnf/7AcT/+AHm/+MCsP/oArP/+QK0//QCuP/0Arn//gK///YCwv/dAAEBVAADAAUACQAKAAsADAANAA4ADwAQABEAEgAVABYAFwAYABkAGgAbABwAHQAeACAAIgAjACUAJgAnACgAKQAqACsALAAtAC4AMAAxADIAMwA0ADYANwA4ADkAOgA7ADwAPQA+AD8AQgBHAEkATABNAE8AWQBbAF4AXwBjAGcAagBrAGwAbQBuAHAAdQB4AHkAfQCEAIUAhgCHAIgAiQCKAIsAjACNAI8AlQCXAJgAmQCaAJsAnACdAJ8ApwCqAKsArACtAK4AsQC3AMEAwwDEAMUAxwDJAMwAzgDPANEA0wDVANYA1wDhAOMA5QDmAOcA6ADpAOoA6wDtAO8A8ADxAPYA9wD4APkA/AD9AP8BAQEDAQoBCwEOARIBEwEUARUBFgEXARkBGgEbAR0BHgEfASEBIwElAScBKQErAS8BMQEyATMBNAE2ATkBOwE9AUEBQgFLAUwBTQFOAU8BUAFRAVIBUwFUAVUBVwFZAVoBWwFcAV0BXgFfAWABYQFiAWMBZAFlAWYBZwFoAWkBagFrAWwBbQFuAW8BcAFxAXIBcwF0AXUBdgF3AXgBegF7AX0BgAGKAYsBjAGPAZIBmQGaAZsBnAGdAZ4BnwGgAaMBpwGpAa0BrgGvAbEBsgGzAbQBtQG2AbcBuQG6AbsBvAG9Ab4BvwHCAcMBxwHJAdEB0gHWAdgB3gHfAeAB4QHiAeMB5AHlAeYB5wHpAesB7AHtAfAB8gHzAfUB+gH8Af0B/wIFAgYCIwImAicCKAIpAioCMAIxAjICPwJAAkECQgJDAlMCVAJVAlYCVwJYAlkCWgJbAmsCbAJuAnACcQJzAnkCewJ8An4CgQKCAoMChAKFAocCiAKJAooCiwKNAo8CkwKUApUCrwKwArECtAK1ArgCuQK7ArwCvwLBAAK9LAAEAACyILemAJoAlAAA//T/6f/9/93/+//+//f///////////////7///////7//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2AAAAAAAAAAA//f/6f/+/////v/h/9r/9//f//P/8P/b/7H/9P/3/9r/7//c/9j/6f/y/+L/6v/a/5b/5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/eAAD////3AAAAAAAA//7/+v/+//n/+QAA//4AAAAAAAD/wQAAAAD/8QAA//L/2wAAAAD/5wAA//D/if/gAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+H/vP/4/8z/1wAAAAD/+v/6//r/+v//AAD//wAAAAD////wAAD/9gAAAAAAAAAAAAD/7gAAAAAAAP/CAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/wgAAAAAAAAAA//T/z//5AAD/+f/P/8n/9P/V//P/8//e/7H/6//z/8T/5P/D/7r/1v/9/8f/1//C/6r/4f/8AAP/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7v+/AAAAAAAA//z//v/j/+T/3//XAAD////c//P/3QAA/9r/2gAA/+7/0f/H/9wAAP/u/+oAAv/1//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAv/q//I/5wAAP/3//AAAAAAAAAAAAAA//UAAP/6/+oAAP/+//b//v/5AAD/+P/wAAD/0QAAAAD/+QAA//sAAP+4AAD/xf/l/8oACwAc//b/q//pAA7/1gAU//n/6gAJ//f/nP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/zgALAAD//QAAAAX/9wAAAAAAAAAA//IABQAAAAgACAAA/6UAAAAA/+kAAP/q/9sABQAA/90AAP/o/4UAAAAAAAAAAAAAAAAAAP/O/+8AAAALAAD//AABAAX/6AAIAAgAAv/9AAj/6v/m//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/c/+wAAP/e//EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6QAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/3gAAAAAAAAAAAAAAAAAA/9z/2QAA/+z/4P/iAAAAAAAAAAAAAAAA/94AAP/q//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tv/K/6YAAP/oAAAAAAAAAAAAAAAA/97//P/f/+YAAAAA/98AAP/tAAAAAAAAAAAAAAAAAAD/7AAA/9YAAAAA/+sAAP/jAAAAAAAA/9//tv/qAAD/uAAA/+z/6gAA/9X/pv/ZAAAAAP/8//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//wAAAAAAAAAAAAAAAD/+//t/+b/+wAA/+f/5v/9/+f//QAA/+EAAAAA/9MAAP/n/+4AAP/nAAv/7v/pAAAAAAAAAAD/5gAAAAAAAAAAAAD/5wAAAAD/5AAA/+oAAAAA/+b/7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/XAAAAAAAAAAAAAAAAAAAAAAAAAAD/6f/l//wAAAAAAAAAAAAA/+QAAP/TAAAAAAAA/+f/+P/u/+UAAP/rAAAAA//lAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/qAAAAAv/yAAD/8wAA//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+kAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//AAAAAAAAAAAAAAAAP/7/+3/5v/7AAD/5//o//3/6P/8AAD/4gAAAAD/1wAA/+j/7gAA/+gAC//7/+gAAAAAAAAAAP/nAAAAAAAAAAAAAP/oAAAAAP/mAAD/6gAAAAD/5//tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9oAAAAAAAAAAAAAAAAAAAAAAAAAAP/p/+f//AAAAAAAAAAAAAD/5AAA/9YAAAAAAAD/5//4/+7/5QAA/+sAAAAD/+cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//3/8f/y/94AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//f/F/+X/uP/r//gAAAAAAAAAAAAA////+AAA//7/9v/4AAAAAP/9AAAAAAAAAAD/9QAAAAAAAAAA//YAAAAA/+sAAP/w//3/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/77/7v/HAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//7//v/+//sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/9/+H/5//Z//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6QAA/+sAAP/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/yAAAAAAAAAAAAAP/oAAD/7QAA/+oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//f/t//7/1AAA//kAAAAAAAAAAAAA////+AAA////+P/6AAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAA//7/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//wAAAAAAAAAAAAAAAAAAAAD/9wAA//j/5QAAAAD/8QAA//b/7QAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8QAAAAA//T/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+6AAAAAAAAAAAAAAAAAAAAAP/oAAAAAP+uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/tAAAAAAAAAAD/7f/r/+r/5//j/+v//P/o/+T//P/i/+sAAP/c/+sAAP/RAAD/4f/lAAD/5gAA/+v/5v/9/+sAAAAA/+QAAAAAAAAAAAAA/+EAAAAA/+IAAP/oAAD//P/l/+cAAP/tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2AAAAAAAAAAAAAAAAAAAAAAAAAAA/+3/5v/9AAD/+wAAAAAAAP/pAAD/1AAA/+oAAP/n//D/7v/m//3/6gAAAAD/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+X/s//W/6f/5f/uAAAAAAAA/9sAAAAA/+4AAP/0//L/6QAAAAD/8AAA/+4AAAAAAAAAAAAAAAAAAP/qAAAAAAAAAAAAAAAAAAD/5f/PAAD/s/+1/9X/3v/RAAD/8v/eAAD/p//z/97/6wAAAAD/9gAA//YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/1v+z/+H/tf/eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7YAAP/wAAAAAAAAAAAAAAAAAAAAAAAA/6UAAAAAAAAAAAAAAAAAAP/W/78AAP+z/77/yf/2AAAAAAAAAAAAAP+1AAD/2wAAAAAAAP/2AAD/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/vAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/1QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/of+7/5YAAP/iAAD/9v/2//b/9//y/9b/3v/P/9cAAP/c/83//v/UAAD/9P/GAAAAAAAAAAD/1AAAAAAAAP/PAAD/1//R/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/U/9r/zgAAAAD/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/90AAP/Z//n/3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+vAAkAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/pv/uAAAAAAAAAAAAAAAAAAD/x//aAAD/pAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/tAAAAAP+/AAAAAAADAAAACQAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//f/+//7//QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8cAAAABAAMAAAAAAAAAAAAAAAD/7P/iAAD/7gAAAAD/+//A//0AAP/Z/+v/2gAAAAAAAAAAAAD/2P+s/9YAAAAAAAAAAAAAAAD/xwAC//0AAAABAAMAAP/8/9gAAAAA//wAAwAA//z/2P/p/+4AAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//v/3//7/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAX/2//e/84AAAAAAAAAAAAAAAAAAAAA/+v//f/m/+gAAP/+/94AAP/vAAAAAAAAAAAAAAAAAAD/7wAAAAAAAAAAAAAAAP/pAAAABQAI/97/2//uAAf/rgAH/+//6wAE/8H/zv/gAAEAAAAA//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5gAA/84AAP/aAAD/4f/9//0AAP+4/9f//P/t/+wAAP/v/+///wAAAAAAAP//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/hAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9P/nAAAAAAAAAAAAAAAAAAAAAAAA//z/6////////v/3AAD//f//AAD////+AAAAAAAA//4AAP//AAD//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//YAAAAAAAAAAAAAAAAAAAAAAAD/9f/wAAD/+P/6//IAAP/vAAD/6P/v//kAAAAAAAD//wAA//4AAP/6AAD//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//QAAAAAAAAAAAAA//IAAAAAAAAAAAAAAAAAAP/3AAAAAAAAAAAAAAAA//7/+AAAAAD//gAAAAD/+f/zAAD/9wAA//0AAP/6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/hAAD/ywAA/9cAAP/dAAAAAP///7n/5wAA/+cAAAAA/+gAAP/+AAAAAAAAAAAAAP//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/0AAD/7wAA//L/+P/vAAD/9P/1//P/+f/wAAD/7//yAAD/+P/wAAD//wAAAAAAAP//AAD/////AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/0/98AAP/p/97/6P/3//QAAP/+//f////d//7/+P/7AAD//wAA//8AAP////8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/FAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4AAA//P/1f/JAAAAAP/cAAD/vgAA/8MAAP/FAAAAAv/q/7v/yQAA/7UAAP/4/9sAAP/E/6r/2QAAAAAAAP/5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//YAAAAAAAAAAAAAAAAAAAAAAAD//f/kAAD/8v/q/+v////4AAAAAP/6////7AAA//j/+QAA//8AAP/7AAD/+//7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9wAAAAA/+cAAAAA/4n/4AAAAAAAAAAAAAAAAP/e/9YAAAAA//b/5gAAAAD/8AAAAAAAAP/7AAD/4v/iAAD//gAA//kAAP/+//oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/hAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9P/uAAAAAAAAAAAAAAAAAAEAAAAA//b/6wAAAAD/+//4AAD//gAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8EAAP+e/6z/2f+z/7QAAP+z/98AAAAAAAAAAAAAAAD/wAAA/9wAAAAAAAAAAP+0/6n/tv+6/6oAAP+3/+j/rgAA/6kAAP+mAAD/+f/6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/zAAAAAAAA/9EAAAAAAAAAAAAAAAAAAP/m/8AAAP/X/9D/zAAA/+wAAAAA//YAAP/RAAD/5//qAAD//wAA//8AAP////8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/0AAAAAAAAAAAAAAAAAAD/6gAA/+kAAP/v//3/2QAA/8v/xP/i/+f/4QAA//X/7AAAAAD/9f/0//gAAAAAAAAAAP/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/6AAAAAAAAAAAAAAAAAAAAAP/oAAD/8gAA//IAAP/8AAD/qv+///z/4f/wAAD/9//z//4AAP/3AAAAAAAAAAAAAAAA//4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+//AAAP/v/9b/+//7/+oAAP/6//H//wAA//oAAP/+AAAAAAAAAAD//QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAA/7H/wQAA/+//9/////r/+f//AAD/+gAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/pv/AAAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//gAAAAAAAAAAAAAAAAAAAAA/+0AAP/1AAD/9gAA//MAAP+p/77/9P/n//AAAP/6//T//wAA//oAAP//AAAAAAAAAAD//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9AAAAAAAAAAAAAAAAAAAAAD/5gAA//EAAP/yAAAAAP/9/6r/xAAA/+IAAP/+//gAAP/+AAD/9gAAAAAAAP//AAAAAP/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/iAAAAAP/oAAAAAAAA/+oAAP/DAAD/ygAA/8oAAAAA/+T/p/+oAAD/oQAA//X/4AAA/+AAAP/gAAAAAAAA//YAAAAA//YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//IAAAAA//YAAAAAAAAAAAAA/+kAAP/yAAD/8wAA//wAAP+r/7///P/9//MAAP////0AAAAA//8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2QAAAAD/2QAAAAD/0P/nAAAAAAAAAAQAAAAA/9T/zgAA/6z/yP/UAAAAAP/xAAAAAAAAAAAAAP/m/+8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/5AAAAAAAAAAAAAAAAAAAAAP/jAAD/7gAA/+4AAAAAAAAAAAAAAAAAAAAAAAD/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//IAAAAA//YAAAAAAAAAAAAA/+wAAP/yAAD/9AAAAAAAAAAAAAAAAAAA//IAAP/+//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+AAAAAAAAAAAAAAAAAAAAAD/8gAAAAAAAP/9AAAAAAAAAAAAAAAAAAD/9wAA//r/+P//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/5AAAAAAAAAAAAAAAAAAAAAP/jAAD/7gAA/+4AAAAAAAAAAAAAAAAAAAAAAAD/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9gAAAAD/4QAA/8IAAP/VAAD/2gAAAAD///+w/+QAAP/lAAAAAP/pAAD//v+y/+oAAAAAAAD//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//T/9f/+//f////y//f/+v/6//r/+v/+//L////5/+//9f//AAAAAAAAAAAAAAAA//oAAAAAAAAAAAAAAAAAAP/zAAD/7wAA//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9//0//n/8wAAAAAAAP//////////AAAAAP//AAD//gAA//8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/vAAD//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/6AAAAAAAA//0AAAAA//4AAP/z//3//f/9//0AAP/8//0AAAAA//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD////y//7//v/+//7/+v////0AAP////4AAAAAAAD/9wAA//b/8gAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+v/sAAAAAAAAAAAAAP/3AAAAAP/0AAAAAAAAAAD/9v/2AAAAAAAAAAAAAAAA//f//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//YAAAAAAAAAAP////X/+v/6//r//f/4////9wAAAAD/+v/+AAAAAP/4AAD/+P/0AAAAAAAAAAD/+P/yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/5/+wAAAAAAAAAAAAA//gAAAAA//UAAAAAAAAAAAAAAAAAAAAAAAAAAP/8AAD/+QAA//gAAAAAAAAAAAAAAAAAAAAA/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+//yv//AAD////2////7P/r/+X/3P//AAD/7gAA/+8AAP/t//QAAP/6/+b/3P/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/+QAAAAD/8AAA//AAAAAAAAD/7gAA//D/6gAAAAAAAAAA/+z/3wAA//oAAAAAAAD/8f/0/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6b/6/+z//QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//4AAAAAAAAAAAAA/88AAP/wAAAAAP/sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//3/qf/j/4//7P/4AAAAAAAAAAAAAP////cAAP/+//b/+AAAAAD//gAAAAAAAAAA//UAAAAAAAAAAP/2AAAAAP/aAAD/5v/9/+cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//QAAAAAAAAAAAAD/xAAA//b/5QAA/9gAAAAAAAAAAAAAAAAAAAAA/+H/4AAAAAD/7AAAAAD/4v/vAAAAAP/2AAD/3f/nAAD/6AAAAAD/4QAA/+wAAP/tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+r/+r/mQAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//wAAAAAAAAAAAAAAAAAA//IAAAAA//YAAAAAAAAAAAAC/+kAAP/yAAD/8wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/KAAAAAP/uAAD/4QAFAAAAAAAAAAAAAAAAAAD/7v/s//QAAAAAAAAAAP/m//0AAAAA//8AAP/8//wAAP/8AAAAAv/pAAAAAAAA//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8H/7f/KAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8gAAAAD/7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8H/4AAAAAAAAAAAAAAAAAAA/8oAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+QAAAAAAAAAAP/rAAAAAAAAAAAAAAAAAAAAAAAAAAD/7gAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//QAA//wAAAAA/+v/+wAAAAAAAAAA/8wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//v/5AAA/9wAAAADAAAAAAAAAAAAAAAAAAMAAAABAAIAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAP/kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAC/+3/6f/n/+f/6P/oAAD/5f/nAAAAAAAAAAAAAAACAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+/63/4v+X//T/+gAAAAAAAAAAAAAAAP/5AAD////4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5AAA/+///f/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//4AAAAAAAAAAAAA/8IAAP/3/+sAAP/cAAAAAAAAAAAAAAAAAAAAAP/o/+cAAAAA//QAAAAA/+b//QAAAAD/+AAA/+v/6wAA/+wAAAAA/+YAAP/8AAD/7gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9kAEgAAAAAAAAAAAAAAAAAAAAAAAP/5AAAAAAAAAAAAAP/UAAAAAP/zAAD/9f/dAAAAAP/lAAD/8//b/+YAAwAUAAAABAAAAAYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf/y//AAEwAAABIAGwAA//MAAAAA//QAAAAAABEAEf/kAAAAEQAAAAAAOf/v//b/9wAAAAAAAAALAAAACgAAAAsAAAAA/90AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+m/+v/s//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAP/PAAD/8AAAAAD/7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6z/5v+2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//gAAAAD/9QAA//T/5QAAAAD/8gAA//QAAAAAAAAAAQAAAAcAAAAAAAAAAAAA/6z/zAAAAAAAAP/0AAAAAAAA/7YAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9YAAP/sAAUAAAAAAAAAAP/0AAAAAP/0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//oAAAACAAAAAAAAAAAAAAAA/+sAAAAAAAAAAAAA/7kAAAAA//7/9f/2//T/+gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//X/2AAA/+f/+AAA/+QAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//UAAAAAAAAAAAAAAAD/+QAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9f/d//X/2P/p/+sAAAAAAAAAAAAAAAD/5wAA/+sAAAAAAAAAAAAAAAAAAAAAAAD/9wAA/+0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//YAAAAA/+3/6wAA/+QAAP/kAAAAAP/pAAAAAAAAAAD/4QAAAAAAAAAAAAAAAAAA/+7/8P/5//H/8//2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6f+f/8r/k//t/+cAAP/3//f/9//3//X/5//5/+r/4v/gAAAAAP/yAAD/8gAAAAD/5QAAAAAAAAAA/+wAAAAA/9IAAP/c//P/3v/p/9kAAP+f/67/2v/S/9EAAP/i/9cAAP+T/+T/5P/nAAD/+f/y//f/8v/3//cAAP+6//n/8//bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/jAAAAAAAAAAAAAAAA/+L/7f/a/+EAAP/iAAAAAP/cAAAAAAAA/9cAAP+tAAAAAAAAAAAAAAAA/9r/5P/g//0AAP/dAAD/zf/y//n/+P/k/+j/4v/Z/9v/3P/5//L/7P/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/O/7X/2v+w/8oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/1QAA/+MAAAAAAAAAAAAA/+QAAAAAAAD/0QAAAAAAAAAAAAD/9AAA/87/sgAA/7X/tv+///EAAAAAAAAAAAAA/7AAAP/TAAAAAAAA//AAAP/wAAAAAP/4/88AAP/a//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+cAAAAAAAAAAAAAAAAAAP/K/78AAP/XAAD/2gAAAAD/2AAAAAAAAAAA/7wAAAAA/9UAAAAAAAAAAP/V/8X/zQAA/9wAAAAA/+MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+P/s//Y/6f/4f/vAAAAAAAAAAAAAAAA/+8AAP/2//T/6P/fAAD/7AAA/+8AAAAA//IAAAAAAAAAAP/yAAAAAP+2AAD/wQAA/8L/4//JAAD/s/+z/9L/3v/QAAD/9P/dAAD/p//2/93/7AAAAAAAAAAAAAAAAAAAAAD/xwAAAAD/3AAAAAAAAAAAAAAAAAAAAAD/7P/dAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/1/97/0v/UAAD/1wAAAAD/0QAAAAD/1P/d/+f/vQAAAAD/3wAAAAAAAP/p/+H/1f/tAAD/1AAAAAD/7AAAAAD/7v/o/+j/3P/h/+EAAP/2AAAAAAAA//T/8//z/+n/0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/1/+0/+L/tf/bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7MAAP/uAAAAAAAAAAAAAAAAAAAAAAAA/6wAAAAAAAAAAAACAAAAAP/X/70AAP+0/7z/x//2AAAAAAAAAAAAAP+1AAD/3AAAAAAAAAAAAAAAAAAAAAAAAP/XAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/zf/HAAD/0wAA/9cAAAAA/9QAAP/dAAD/7/++AAAAAP+zAAAAAAAAAAD/3//K/+EAAP/kAAAAAP/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAIAAAAAAAAAAAAAAAUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tQAA/7oAAAAAAAAAAAAAAAAAAP/4AAAAAAAAAAAAAAAA/+wAAP/gAAD/4P/QAAAAAP/KAAD/4AAA/+wAAAAAAAAAAf/+//0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/3//3/+r/8//z/+oAAwAA/98AAAAA//gAAAAAAAAAAf/NAAAAAAAAAAD/4gAI/9j/4gAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAAAAAAD/8QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9gAAAAAAAAAAAAD/xf/nABD/4gAA//0AAP/5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6QAA/+oAAAAA/+QAAAAAAAD/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/n//q/4v//f/6AAAAAAAAAAAAAAAA//oAAP////YAAAAAAAAAAAAAAAAAAP/5AAAAAAAAAAAAAAAAAAAAAP/oAAD/8v/7//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//QAAAAAAAAAAAAD/yQAA//H/7AAA/90AAAAAAAAAAAAAAAAAAAAA/+v/6gAAAAD/7gAAAAD/5gAAAAAAAP/1AAAAAP/9AAD//QAAAAD/6gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//f+p/+L/jf/r//gAAAAAAAAAAAAA////9wAA//7/9f/4AAAAAP/9AAAAAAAAAAD/9AAAAAAAAAAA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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAP/NAAD//v/wAAD/4gAAAAAAAAAAAAD/+gAAAAD//f/zAAAAAAAAAAAAAP/mAAAAAAAA//oAAP/8//wAAP/8AAAAAP/pAAAAAAAA//gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/f/9//6f/eAAD/8wAAAAAAAAAAAAAAAP/vAAD/7v/pAAD/4QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9//6AAA/9//5f/u/+H/7QAA/+kAAP/q/97/6//8AAAAAAAAAAAAAAAAAAAAAAAA/+EAAAAAAAAAAP/WAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6v/U/+4AAAAAAAAAAAAAAAAAAP/WAAAAAAAA/94AAAAA/+EAAAAAAAD/6AAA/9wAAAAA//AAAAAAAAAAAAAAAAAAAP/q/+f/5//mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tv/+/8IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/5AAD/+f/tAAAAAP/0AAD/+QAAAAAAAAAAAAAAAP/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5wAA//4AAgAA//0ACwAA//kAAAAA//gAAAAAAAAAAP/vAAAAAAAAAAD/8gAAAAD/+gAAAAAAAAAAAAAAAAAAAAD//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/zgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+kAAP/3/+P/1wAAAAD/3wAA/8UAAP/NAAD/zgAAAAD/6//A/9EAAP+8AAD/9//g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AAAAAAAAAAAAAAAA/+4AAP/uAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/AAAAAAAAA//f/9//2AAAAAAAAAAD/6wABAAAAAAAA//4AAAAAAAAAAP/y//P/8v//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/4AAAAAP/6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/5AAA/+8AAP/w//7/5wAA/63/tf/r/+f/4wAA//j/7gAAAAD/+AAA//4AAAAAAAAAAP/+AAAAAAAAAAAAAP/3/+sAAP/cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//QAAAAAAAD//QAAAAAAAAAAAAD/6wAA/+wAAAAA/+YAAP/8AAAAAAAA/8cAAAAAAAAAAAAAAAD//gAAAAD//gAA//4AAAAAAAAAAAAA//wAAP/5//f/+P/4AAAAAP/+AAAAAP/9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/RAAAAAP/QAAAAAAAA/+0AAAAAAAAAAgAAAAAAAAAA/+//tP/hAAAAAAAA/+MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+wABf/+//wACgAAAAAAAAAAAAAAAAAAAAAAAP/RAAAAAAAAAAAAAAAHAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAD/vAAAAAAAAP/j/+P/4//mAAAAAP/+/+wAAAAAAAAAAAAA//cAAP//AAAAAAAAAAAAAP/yAAD/9wAA//0AAAAAAAAAAAAAAAD/+AAAAAD/4QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+m/78AAP/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//gAAAAAAAAAAAAD/8AAAAAD/7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/sAAAAAAAAAAAAAP/AAAAAAAAAAAAAAAAAAAAAAAAA//4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/0AAAAAD/zgAAAAAAAP/tAAAAAAAAAAMAAAAAAAAAAP/0/7n/5wAAAAAAAP/kAAAAAAAAAAAAAAACAAIAAAAAAAAAAAAAAAAAAAAAAAAAAP/uAAb//v/8AA4AAAAAAAAAAAAAAAAAAAAAAAD/0AAAAAIAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAAAAAAA/8AAAAAAAAD/5f/l/+T/6gAAAAAAAP/wAAAAAAAAAAAAAP/3AAD/+QAAAAAAAAAAAAD/9//5//gAAP/+AAAAAAAAAAAAAAAA//sAAAAA/+UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//QAAAAAAAAAAP/2AAAAAP/fAAD/6wAA/+z//f/ZAAD/qf+2/9z/4f/jAAD/9v/tAAAAAP/2//T/+AAAAAAAAAAA//0AAAAAAAAAAAAA//7/6AAA/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/7wAAAAAAAP/vAAAAAAAAAAAAAP/nAAD/6AAAAAD/4QAA/+wAAAAAAAD/xgAAAAAAAAAAAAAAAP/5//QAAP/9AAD/8QAAAAAAAAAAAAD/9//5//X/8v/z//MAAAAA//j//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//kAAAAAAAAAAAAAAAAAAAAA/+gAAP/yAAD/8gAAAAAAAP+f/7wAAP/ZAAAAAP/2AAAAAAAA//YAAAAAAAAAAAAAAAD//QAAAAAAAAAAAAD/8f/sAAD/3QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/uAAAAAAAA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) format('truetype');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}


    /*
! tailwindcss v3.3.2 | MIT License | https://tailwindcss.com
*/

/*
1. Prevent padding and border from affecting element width. (https://github.com/mozdevs/cssremedy/issues/4)
2. Allow adding a border to an element by just adding a border-width. (https://github.com/tailwindcss/tailwindcss/pull/116)
*/

*,
::before,
::after {
  box-sizing: border-box;
  /* 1 */
  border-width: 0;
  /* 2 */
  border-style: solid;
  /* 2 */
  border-color: #e5e7eb;
  /* 2 */
}

::before,
::after {
  --tw-content: '';
}

/*
1. Use a consistent sensible line-height in all browsers.
2. Prevent adjustments of font size after orientation changes in iOS.
3. Use a more readable tab size.
4. Use the user's configured 'sans' font-family by default.
5. Use the user's configured 'sans' font-feature-settings by default.
6. Use the user's configured 'sans' font-variation-settings by default.
*/

html {
  line-height: 1.5;
  /* 1 */
  -webkit-text-size-adjust: 100%;
  /* 2 */
  /* 3 */
  tab-size: 4;
  /* 3 */
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji";
  /* 4 */
  -webkit-font-feature-settings: normal;
          font-feature-settings: normal;
  /* 5 */
  font-variation-settings: normal;
  /* 6 */
}

/*
1. Remove the margin in all browsers.
2. Inherit line-height from 'html' so users can set them as a class directly on the 'html' element.
*/

body {
  margin: 0;
  /* 1 */
  line-height: inherit;
  /* 2 */
}

/*
1. Add the correct height in Firefox.
2. Correct the inheritance of border color in Firefox. (https://bugzilla.mozilla.org/show_bug.cgi?id=190655)
3. Ensure horizontal rules are visible by default.
*/

/*
Add the correct text decoration in Chrome, Edge, and Safari.
*/

abbr:where([title]) {
  -webkit-text-decoration: underline dotted;
          text-decoration: underline dotted;
}

/*
Remove the default font size and weight for headings.
*/

/*
Add the correct font weight in Edge and Safari.
*/

b,
strong {
  font-weight: bolder;
}

/*
1. Use the user's configured 'mono' font family by default.
2. Correct the odd 'em' font sizing in all browsers.
*/

code,
kbd,
samp,
pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  /* 1 */
  font-size: 1em;
  /* 2 */
}

/*
Add the correct font size in all browsers.
*/

small {
  font-size: 80%;
}

/*
Prevent 'sub' and 'sup' elements from affecting the line height in all browsers.
*/

sub,
sup {
  font-size: 75%;
  line-height: 0;
  position: relative;
  vertical-align: baseline;
}

sub {
  bottom: -0.25em;
}

sup {
  top: -0.5em;
}

/*
1. Remove text indentation from table contents in Chrome and Safari. (https://bugs.chromium.org/p/chromium/issues/detail?id=999088, https://bugs.webkit.org/show_bug.cgi?id=201297)
2. Correct table border color inheritance in all Chrome and Safari. (https://bugs.chromium.org/p/chromium/issues/detail?id=935729, https://bugs.webkit.org/show_bug.cgi?id=195016)
3. Remove gaps between table borders by default.
*/



/*
1. Change the font styles in all browsers.
2. Remove the margin in Firefox and Safari.
3. Remove default padding in all browsers.
*/

button,
input,
optgroup,
select,
textarea {
  font-family: inherit;
  /* 1 */
  font-size: 100%;
  /* 1 */
  font-weight: inherit;
  /* 1 */
  line-height: inherit;
  /* 1 */
  color: inherit;
  /* 1 */
  margin: 0;
  /* 2 */
  padding: 0;
  /* 3 */
}

/*
Remove the inheritance of text transform in Edge and Firefox.
*/

button,
select {
  text-transform: none;
}

/*
1. Correct the inability to style clickable types in iOS and Safari.
2. Remove default button styles.
*/

button,
[type='button'],
[type='reset'],
[type='submit'] {
  -webkit-appearance: button;
  /* 1 */
  background-color: transparent;
  /* 2 */
  background-image: none;
  /* 2 */
}

/*
Use the modern Firefox focus style for all focusable elements.
*/

:-moz-focusring {
  outline: auto;
}

/*
Remove the additional ':invalid' styles in Firefox. (https://github.com/mozilla/gecko-dev/blob/2f9eacd9d3d995c937b4251a5557d95d494c9be1/layout/style/res/forms.css#L728-L737)
*/

:-moz-ui-invalid {
  box-shadow: none;
}

/*
Add the correct vertical alignment in Chrome and Firefox.
*/

progress {
  vertical-align: baseline;
}

/*
Correct the cursor style of increment and decrement buttons in Safari.
*/

::-webkit-inner-spin-button,
::-webkit-outer-spin-button {
  height: auto;
}

/*
1. Correct the odd appearance in Chrome and Safari.
2. Correct the outline style in Safari.
*/

[type='search'] {
  -webkit-appearance: textfield;
  /* 1 */
  outline-offset: -2px;
  /* 2 */
}

/*
Remove the inner padding in Chrome and Safari on macOS.
*/

::-webkit-search-decoration {
  -webkit-appearance: none;
}

/*
1. Correct the inability to style clickable types in iOS and Safari.
2. Change font properties to 'inherit' in Safari.
*/

::-webkit-file-upload-button {
  -webkit-appearance: button;
  /* 1 */
  font: inherit;
  /* 2 */
}

/*
Add the correct display in Chrome and Safari.
*/

summary {
  display: list-item;
}

/*
Removes the default spacing and border for appropriate elements.
*/

fieldset {
  margin: 0;
  padding: 0;
}

legend {
  padding: 0;
}


/*
Prevent resizing textareas horizontally by default.
*/

textarea {
  resize: vertical;
}

/*
1. Reset the default placeholder opacity in Firefox. (https://github.com/tailwindlabs/tailwindcss/issues/3300)
2. Set the default placeholder color to the user's configured gray 400 color.
*/

input::-webkit-input-placeholder, textarea::-webkit-input-placeholder {
  opacity: 1;
  /* 1 */
  color: #9ca3af;
  /* 2 */
}

input::placeholder,
textarea::placeholder {
  opacity: 1;
  /* 1 */
  color: #9ca3af;
  /* 2 */
}

/*
Set the default cursor for buttons.
*/

button,
[role="button"] {
  cursor: pointer;
}

/*
Make sure disabled buttons don't get the pointer cursor.
*/

:disabled {
  cursor: default;
}

/*
1. Make replaced elements 'display: block' by default. (https://github.com/mozdevs/cssremedy/issues/14)
2. Add 'vertical-align: middle' to align replaced elements more sensibly by default. (https://github.com/jensimmons/cssremedy/issues/14#issuecomment-634934210)
   This can trigger a poorly considered lint error in some tools but is included by design.
*/

img,
svg,
video,
canvas,
audio,
iframe,
embed,
object {
  display: block;
  /* 1 */
  vertical-align: middle;
  /* 2 */
}

/*
Constrain images and videos to the parent width and preserve their intrinsic aspect ratio. (https://github.com/mozdevs/cssremedy/issues/14)
*/

img,
video {
  max-width: 100%;
  height: auto;
}

/* Make elements with the HTML hidden attribute stay hidden by default */

[hidden] {
  display: none;
}

/* Size every length as max(designed px, rem), never as a bare rem.
   rem resolves against the host page's <html> font-size, also inside the
   shadow root. Hosts with html { font-size: 10px } (or 62.5%) shrank every
   rem length to 62.5%: the trigger rendered at 30px instead of 48px. The px
   floor keeps the designed size; hosts with a larger root keep their larger
   widget, as before. */
:host {
  font-size: 16px;
  line-height: 1.5;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
}

.cl-widget-root,
.cl-chat-window,
.cl-window {
  font-size: 16px;
  line-height: 1.5;
}

/* The safe areas of the screen: the notch, the rounded corners and the home
   indicator. They are 0 unless the host page sets viewport-fit=cover. The
   widget reads them through these variables (safeAreaInset in utils.ts). */
.cl-widget-root {
  --cl-safe-area-top: env(safe-area-inset-top, 0px);
  --cl-safe-area-right: env(safe-area-inset-right, 0px);
  --cl-safe-area-bottom: env(safe-area-inset-bottom, 0px);
  --cl-safe-area-left: env(safe-area-inset-left, 0px);
}

*, ::before, ::after {
  --tw-border-spacing-x: 0;
  --tw-border-spacing-y: 0;
  --tw-translate-x: 0;
  --tw-translate-y: 0;
  --tw-rotate: 0;
  --tw-skew-x: 0;
  --tw-skew-y: 0;
  --tw-scale-x: 1;
  --tw-scale-y: 1;
  --tw-pan-x:  ;
  --tw-pan-y:  ;
  --tw-pinch-zoom:  ;
  --tw-scroll-snap-strictness: proximity;
  --tw-gradient-from-position:  ;
  --tw-gradient-via-position:  ;
  --tw-gradient-to-position:  ;
  --tw-ordinal:  ;
  --tw-slashed-zero:  ;
  --tw-numeric-figure:  ;
  --tw-numeric-spacing:  ;
  --tw-numeric-fraction:  ;
  --tw-ring-inset:  ;
  --tw-ring-offset-width: 0px;
  --tw-ring-offset-color: #fff;
  --tw-ring-color: rgb(59 130 246 / 0.5);
  --tw-ring-offset-shadow: 0 0 #0000;
  --tw-ring-shadow: 0 0 #0000;
  --tw-shadow: 0 0 #0000;
  --tw-shadow-colored: 0 0 #0000;
  --tw-blur:  ;
  --tw-brightness:  ;
  --tw-contrast:  ;
  --tw-grayscale:  ;
  --tw-hue-rotate:  ;
  --tw-invert:  ;
  --tw-saturate:  ;
  --tw-sepia:  ;
  --tw-drop-shadow:  ;
  --tw-backdrop-blur:  ;
  --tw-backdrop-brightness:  ;
  --tw-backdrop-contrast:  ;
  --tw-backdrop-grayscale:  ;
  --tw-backdrop-hue-rotate:  ;
  --tw-backdrop-invert:  ;
  --tw-backdrop-opacity:  ;
  --tw-backdrop-saturate:  ;
  --tw-backdrop-sepia:  ;
}

::-webkit-backdrop {
  --tw-border-spacing-x: 0;
  --tw-border-spacing-y: 0;
  --tw-translate-x: 0;
  --tw-translate-y: 0;
  --tw-rotate: 0;
  --tw-skew-x: 0;
  --tw-skew-y: 0;
  --tw-scale-x: 1;
  --tw-scale-y: 1;
  --tw-pan-x:  ;
  --tw-pan-y:  ;
  --tw-pinch-zoom:  ;
  --tw-scroll-snap-strictness: proximity;
  --tw-gradient-from-position:  ;
  --tw-gradient-via-position:  ;
  --tw-gradient-to-position:  ;
  --tw-ordinal:  ;
  --tw-slashed-zero:  ;
  --tw-numeric-figure:  ;
  --tw-numeric-spacing:  ;
  --tw-numeric-fraction:  ;
  --tw-ring-inset:  ;
  --tw-ring-offset-width: 0px;
  --tw-ring-offset-color: #fff;
  --tw-ring-color: rgb(59 130 246 / 0.5);
  --tw-ring-offset-shadow: 0 0 #0000;
  --tw-ring-shadow: 0 0 #0000;
  --tw-shadow: 0 0 #0000;
  --tw-shadow-colored: 0 0 #0000;
  --tw-blur:  ;
  --tw-brightness:  ;
  --tw-contrast:  ;
  --tw-grayscale:  ;
  --tw-hue-rotate:  ;
  --tw-invert:  ;
  --tw-saturate:  ;
  --tw-sepia:  ;
  --tw-drop-shadow:  ;
  --tw-backdrop-blur:  ;
  --tw-backdrop-brightness:  ;
  --tw-backdrop-contrast:  ;
  --tw-backdrop-grayscale:  ;
  --tw-backdrop-hue-rotate:  ;
  --tw-backdrop-invert:  ;
  --tw-backdrop-opacity:  ;
  --tw-backdrop-saturate:  ;
  --tw-backdrop-sepia:  ;
}

::backdrop {
  --tw-border-spacing-x: 0;
  --tw-border-spacing-y: 0;
  --tw-translate-x: 0;
  --tw-translate-y: 0;
  --tw-rotate: 0;
  --tw-skew-x: 0;
  --tw-skew-y: 0;
  --tw-scale-x: 1;
  --tw-scale-y: 1;
  --tw-pan-x:  ;
  --tw-pan-y:  ;
  --tw-pinch-zoom:  ;
  --tw-scroll-snap-strictness: proximity;
  --tw-gradient-from-position:  ;
  --tw-gradient-via-position:  ;
  --tw-gradient-to-position:  ;
  --tw-ordinal:  ;
  --tw-slashed-zero:  ;
  --tw-numeric-figure:  ;
  --tw-numeric-spacing:  ;
  --tw-numeric-fraction:  ;
  --tw-ring-inset:  ;
  --tw-ring-offset-width: 0px;
  --tw-ring-offset-color: #fff;
  --tw-ring-color: rgb(59 130 246 / 0.5);
  --tw-ring-offset-shadow: 0 0 #0000;
  --tw-ring-shadow: 0 0 #0000;
  --tw-shadow: 0 0 #0000;
  --tw-shadow-colored: 0 0 #0000;
  --tw-blur:  ;
  --tw-brightness:  ;
  --tw-contrast:  ;
  --tw-grayscale:  ;
  --tw-hue-rotate:  ;
  --tw-invert:  ;
  --tw-saturate:  ;
  --tw-sepia:  ;
  --tw-drop-shadow:  ;
  --tw-backdrop-blur:  ;
  --tw-backdrop-brightness:  ;
  --tw-backdrop-contrast:  ;
  --tw-backdrop-grayscale:  ;
  --tw-backdrop-hue-rotate:  ;
  --tw-backdrop-invert:  ;
  --tw-backdrop-opacity:  ;
  --tw-backdrop-saturate:  ;
  --tw-backdrop-sepia:  ;
}

.cl-trigger {
  display: flex;
  height: max(48px, 3rem);
  width: max(48px, 3rem);
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  --tw-bg-opacity: 1;
  background-color: rgb(59 130 246 / var(--tw-bg-opacity));
  font-weight: 700;
  --tw-text-opacity: 1;
  color: rgb(255 255 255 / var(--tw-text-opacity));
  transition-property: all;
  transition-timing-function: cubic-bezier(0.4, 0, 0.2, 1);
  transition-duration: 150ms;
}

.cl-send-button {
  background-color: rgb(59 130 246 / var(--tw-bg-opacity));
  color: rgb(255 255 255 / var(--tw-text-opacity));
  border-radius: 50%;
  width: 40px;
  height: 40px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  margin: 8px 8px 12px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.cl-trigger:hover {
  --tw-bg-opacity: 1;
  background-color: rgb(29 78 216 / var(--tw-bg-opacity));
}

.cl-closed-widget-hint {
  --cl-closed-hint-bg: #ffffff;
  position: absolute;
  z-index: 1;
  width: max-content;
  max-width: min(320px, calc(100vw - 96px));
  box-sizing: border-box;
  border-radius: 10px;
  background: var(--cl-closed-hint-bg);
  color: #111827;
  padding: 10px 12px;
  font-size: 14px;
  line-height: 1.3;
  box-shadow: 0 8px 24px rgba(17, 24, 39, 0.2);
  white-space: pre-wrap;
  overflow-wrap: break-word;
  opacity: 0;
  transition: opacity 220ms ease;
  pointer-events: none;
}

.cl-closed-widget-hint.cl-visible {
  opacity: 1;
}

.cl-closed-widget-hint-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  max-height: 2.6em;
  overflow: hidden;
}

.cl-closed-widget-hint.cl-hint-left {
  right: calc(100% + 12px);
  top: 50%;
  transform: translateY(-50%);
}

.cl-closed-widget-hint.cl-hint-top {
  bottom: calc(100% + 12px);
  right: 0;
}

.cl-closed-widget-hint.cl-hint-bottom {
  top: calc(100% + 12px);
  right: 0;
}

.cl-closed-widget-hint.cl-hint-right {
  left: calc(100% + 12px);
  top: 50%;
  transform: translateY(-50%);
}

.cl-closed-widget-hint.cl-hint-top-left {
  bottom: calc(100% + 12px);
  left: 0;
}

.cl-closed-widget-hint.cl-hint-bottom-left {
  top: calc(100% + 12px);
  left: 0;
}

.cl-closed-widget-hint-arrow {
  position: absolute;
  width: 0;
  height: 0;
}

.cl-closed-widget-hint.cl-hint-left .cl-closed-widget-hint-arrow {
  top: var(--cl-closed-hint-arrow-y, 50%);
  right: -7px;
  transform: translateY(-50%);
  border-top: 7px solid transparent;
  border-bottom: 7px solid transparent;
  border-left: 7px solid var(--cl-closed-hint-bg);
}

.cl-closed-widget-hint.cl-hint-top .cl-closed-widget-hint-arrow {
  bottom: -7px;
  right: 18px;
  border-left: 7px solid transparent;
  border-right: 7px solid transparent;
  border-top: 7px solid var(--cl-closed-hint-bg);
}

.cl-closed-widget-hint.cl-hint-right .cl-closed-widget-hint-arrow {
  top: var(--cl-closed-hint-arrow-y, 50%);
  left: -7px;
  transform: translateY(-50%);
  border-top: 7px solid transparent;
  border-bottom: 7px solid transparent;
  border-right: 7px solid var(--cl-closed-hint-bg);
}

.cl-closed-widget-hint.cl-hint-bottom .cl-closed-widget-hint-arrow {
  top: -7px;
  right: 18px;
  border-left: 7px solid transparent;
  border-right: 7px solid transparent;
  border-bottom: 7px solid var(--cl-closed-hint-bg);
}

.cl-closed-widget-hint.cl-hint-top-left .cl-closed-widget-hint-arrow {
  bottom: -7px;
  left: 18px;
  border-left: 7px solid transparent;
  border-right: 7px solid transparent;
  border-top: 7px solid var(--cl-closed-hint-bg);
}

.cl-closed-widget-hint.cl-hint-bottom-left .cl-closed-widget-hint-arrow {
  top: -7px;
  left: 18px;
  border-left: 7px solid transparent;
  border-right: 7px solid transparent;
  border-bottom: 7px solid var(--cl-closed-hint-bg);
}

.cl-window {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: max(16px, 1rem);
  --tw-shadow: 0 0 10px rgba(0, 0, 0, 0.1);
  --tw-shadow-colored: 0 0 10px var(--tw-shadow-color);
  box-shadow: var(--tw-ring-offset-shadow, 0 0 #0000), var(--tw-ring-shadow, 0 0 #0000), var(--tw-shadow);
}

.cl-scale-100 {
  --tw-scale-x: 1;
  --tw-scale-y: 1;
  -webkit-transform: translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y));
          transform: translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y));
}

.cl-scale-0 {
  --tw-scale-x: 0;
  --tw-scale-y: 0;
  -webkit-transform: translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y));
          transform: translate(var(--tw-translate-x), var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y));
}

.cl-trigger-icon {
  position: absolute;
  height: 50%;
  width: 50%;
  transition-property: all;
  transition-timing-function: cubic-bezier(0.4, 0, 0.2, 1);
  transition-duration: 500ms;
}

.cl-trigger-img {
  height: 65%;
  width: 65%;
  object-fit: contain;
}

/* The open window's layer in the browser's top layer (a popover, see
   ChatWidget): undo the browser's popover box. :where() keeps the
   specificity at 0, so the inline position and every other rule win. */
:where(.cl-window-layer[popover]) {
  inset: auto;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  overflow: visible;
}

.cl-chat-window {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Roboto", "Oxygen",
  "Ubuntu", "Cantarell", "Fira Sans", "Droid Sans", "Helvetica Neue",
  sans-serif;
  /* Animate only opening and closing: a fade and a 12px rise. A moving screen
     box (#77) or a relocated trigger moves the window at once. */
  transition: opacity 0.22s ease-out, transform 0.22s ease-out, visibility 0s;
}

/* Closed: invisible. When the fade ends, visibility: hidden also takes the
   window's controls out of the tab order and the accessibility tree. */
.cl-chat-window.cl-scale-0 {
  opacity: 0;
  transform: translateY(12px) scale(0.98);
  visibility: hidden;
  pointer-events: none;
  transition: opacity 0.16s ease-in, transform 0.16s ease-in, visibility 0s linear 0.16s;
}

/* Open. A transform that is not "none" keeps the window the containing
   block of its fixed parts, as the scale did before. */
.cl-chat-window.cl-scale-100 {
  opacity: 1;
  transform: translateY(0) scale(1);
  visibility: visible;
}

/* New messages fade in. Only the opacity changes, so the layout never moves. */
@keyframes cl-message-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.cl-chat-window .cl-chat-message {
  animation: cl-message-in 0.18s ease-out both;
}

@media (prefers-reduced-motion: reduce) {
  .cl-chat-window,
  .cl-chat-window.cl-scale-0,
  .cl-chat-window.cl-scale-100 {
    transition: none;
  }

  .cl-chat-window.cl-scale-0 {
    transform: none;
  }

  .cl-chat-window .cl-chat-message {
    animation: none;
  }
}

.cl-online-message {
  width: 8px;
  height: 8px;
  background-color: #4CAF50;
  border-radius: 50%;
  margin-right: 5px;
}

.cl-offline-message {
  width: 8px;
  height: 8px;
  background-color: #F44336;
  border-radius: 50%;
  margin-right: 5px;
}

.cl-send-icon {
  margin: 0;
  height: max(24px, 1.5rem);
  width: max(24px, 1.5rem);
}

.cl-notsending-message {
  stroke: #3b82f6;
}

.cl-notsending-message:hover {
  stroke: #60a5fa;
}

.cl-sending-message {
  stroke: #9ca3af;
}

.cl-send-button .cl-send-icon {
  stroke: white;
}

.cl-send-button:hover {
  opacity: 0.9;
}

.cl-header-subtitle {
  display: flex;
  align-items: center;
  font-size: 12px;
  opacity: 0.85;
  margin-top: 2px;
}

.cl-header {
  z-index: 10;
  display: flex;
  flex-direction: column;
  --tw-bg-opacity: 1;
  background-color: rgb(255 255 255 / var(--tw-bg-opacity));
  padding-top: max(16px, 1rem);
  padding-bottom: max(16px, 1rem);
  padding-left: max(24px, 1.5rem);
  padding-right: max(24px, 1.5rem);
  font-size: 18px;
  line-height: 28px;
  font-weight: 400;
  color: rgb(17 24 39);
  --tw-shadow: 0 0 10px rgba(0, 0, 0, 0.1);
  --tw-shadow-colored: 0 0 10px var(--tw-shadow-color);
  box-shadow: var(--tw-ring-offset-shadow, 0 0 #0000), var(--tw-ring-shadow, 0 0 #0000), var(--tw-shadow);
}

.cl-header-logo {
  width: 36px;
  height: 36px;
  margin-right: 12px;
}

.cl-header-content {
  display: flex;
  align-items: center;
  margin-bottom: 4px;
}

.cl-messages_container {
  z-index: 0;
  display: flex;
  height: 100%;
  width: 100%;
  flex-direction: column;
  overflow: scroll;
  overflow-x: clip;
  --tw-bg-opacity: 1;
  background-color: rgb(249 250 251 / var(--tw-bg-opacity));
  /* The list cannot shrink below its padding: keep 8px at the top and bottom,
     so the input still fits in a short landscape window. */
  padding: max(8px, 0.5rem) max(14px, 0.875rem);
  -ms-overflow-style: none;
  scrollbar-width: none;
}

.cl-messages_container::-webkit-scrollbar {
  display: none;
}

.cl-input_container {
  display: flex;
  width: 100%;
  align-items: flex-end;
  flex-shrink: 0;
  border-top-width: 1px;
  --tw-border-opacity: 1;
  border-color: rgb(229 231 235 / var(--tw-border-opacity));
  --tw-bg-opacity: 1;
  background-color: rgb(255 255 255 / var(--tw-bg-opacity));
}

.cl-chat-message {
  display: flex;
  width: 100%;
  padding: 3px 0;
  /* Holds its screen-reader sender label (.cl-sr-only) inside the list. */
  position: relative;
}

/* Messages from one sender sit close; a change of sender gets more room. */
.cl-chat-message.cl-justify-start + .cl-chat-message.cl-justify-end,
.cl-chat-message.cl-justify-end + .cl-chat-message.cl-justify-start {
  margin-top: 12px;
}

/* Typing indicator: a thinking phrase in the assistant's bubble, with dots
   that grow after it: . then .. then ... (400 ms each). A hidden dot keeps its
   width, so the bubble and the phrase never move. */
.cl-typing > span {
  font-size: 15px;
  opacity: 0.85;
}

.cl-typing-dots {
  white-space: nowrap;
}

.cl-typing-dots span:nth-child(2) {
  animation: cl-typing-dot-2 1.2s step-end infinite;
}

.cl-typing-dots span:nth-child(3) {
  animation: cl-typing-dot-3 1.2s step-end infinite;
}

@keyframes cl-typing-dot-2 {
  0% { opacity: 0; }
  33.333% { opacity: 1; }
}

@keyframes cl-typing-dot-3 {
  0% { opacity: 0; }
  66.667% { opacity: 1; }
}

/* Reduced motion: a still ellipsis. */
@media (prefers-reduced-motion: reduce) {
  .cl-typing-dots span {
    display: none;
  }

  .cl-typing-dots::after {
    content: "\\2026";
  }
}

/* Read by screen readers only. */
.cl-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Crystal Loader for Swarovski Theme */
.cl-crystal-loader {
  width: 24px;
  height: 24px;
  animation: rotateVertical 3s linear infinite;
  perspective: 1000px;
}

.cl-crystal-loader img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  filter: brightness(1.2) drop-shadow(0 0 10px rgba(74, 144, 226, 0.6));
}

@keyframes rotateVertical {
  0% { transform: rotateY(0deg); }
  100% { transform: rotateY(360deg); }
}

.cl-thinking-message {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  margin: 8px 16px;
  background: #f5f5f5;
  border-radius: 12px;
  color: #666666;
  font-style: italic;
  font-size: 14px;
  line-height: 1.5;
}

.cl-justify-start {
  justify-content: flex-start;
}

.cl-justify-end {
  justify-content: flex-end;
}

/* The composer is a textarea. Its height comes from the text (chatInput.tsx):
   one line at first, at most six lines, then it scrolls inside itself. A fixed
   height (input_container_style) caps it, so it never leaves the field. */
.cl-input-element {
  display: block;
  width: 100%;
  min-width: 0;
  max-height: 100%;
  margin: 0;
  padding-left: max(20px, 1.25rem);
  padding-right: max(20px, 1.25rem);
  padding-top: max(20px, 1.25rem);
  padding-bottom: max(20px, 1.25rem);
  border: 0;
  border-radius: 0;
  font-weight: 300;
  font-size: 16px;
  line-height: 1.5;
  background-color: rgb(255 255 255);
  color: rgb(17 24 39);
  resize: none;
  overflow-y: hidden;
  overscroll-behavior: contain;
  -webkit-appearance: none;
  appearance: none;
}

.cl-input-element:focus {
  outline: 2px solid transparent;
  outline-offset: 2px;
}

/* Visitor text reads left to right inside a right-aligned bubble with its
   tail at the bottom right. */
.cl-user_message {
  width: -webkit-fit-content;
  width: -moz-fit-content;
  width: fit-content;
  max-width: 85%;
  -webkit-column-break-before: all;
          break-before: all;
  border-radius: 18px;
  border-bottom-right-radius: 6px;
  --tw-bg-opacity: 1;
  background-color: rgb(59 130 246 / var(--tw-bg-opacity));
  padding: 9px 14px;
  text-align: left;
  font-size: 16px;
  line-height: 1.5;
  /* Visitor text is plain text: keep the line breaks typed with Shift+Enter. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  --tw-text-opacity: 1;
  color: rgb(255 255 255 / var(--tw-text-opacity));
}

/* Errors: a plain sentence in a soft red box, and a Try again button. */
.cl-error_message {
  --cl-error-bg: #fef2f2;
  --cl-error-ink: #991b1b;
  --cl-error-line: #fecaca;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  max-width: 100%;
  -webkit-column-break-before: all;
          break-before: all;
  border-radius: 14px;
  padding: 10px 12px;
  background: var(--cl-error-bg);
  color: var(--cl-error-ink);
  border: 1px solid var(--cl-error-line);
  text-align: left;
  font-size: 16px;
  line-height: 1.5;
}

.theme-dark .cl-error_message,
.theme-ocean .cl-error_message {
  --cl-error-bg: rgba(127, 29, 29, 0.32);
  --cl-error-ink: #fecaca;
  --cl-error-line: rgba(248, 113, 113, 0.35);
}

.theme-aurora .cl-error_message {
  --cl-error-bg: rgba(127, 29, 29, 0.35);
  --cl-error-ink: #fecaca;
  --cl-error-line: rgba(248, 113, 113, 0.4);
}

/* With error_message_style, start from the classic red box with white text.
   The site's values apply on top (inline), so a partial style stays readable.
   Keep this rule after the theme rules: it must win over them. */
.cl-error_message.cl-error_message--custom {
  --cl-error-bg: #f87171;
  --cl-error-ink: #ffffff;
  --cl-error-line: transparent;
}

.cl-error-icon {
  flex: 0 0 auto;
  margin-top: 3px;
}

/* In a narrow window, the button moves under the sentence instead of
   squeezing it into a thin column. */
.cl-error-text {
  flex: 1 1 190px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.cl-retry-btn {
  flex: 0 0 auto;
  align-self: center;
  margin-left: auto;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.2;
  /* --cl-retry-ink is set only where the error text colour would not reach
     4.5:1 on the error box (controlColors.ts). */
  color: var(--cl-retry-ink, inherit);
  background: transparent;
  border: 1px solid currentColor;
  border-radius: 9px;
  padding: 5px 10px;
  cursor: pointer;
}

.cl-retry-btn:hover {
  background: rgba(127, 29, 29, 0.08);
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.cl-retry-btn:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

/* The assistant's quiet bubble: a thin border, no shadow, the tail at the
   bottom left. Each theme sets the border colour in --cl-bot-line. */
.cl-bot_message {
  width: -webkit-fit-content;
  width: -moz-fit-content;
  width: fit-content;
  max-width: 85%;
  -webkit-column-break-before: all;
          break-before: all;
  border: 1px solid var(--cl-bot-line, transparent);
  border-radius: 18px;
  border-bottom-left-radius: 6px;
  --tw-bg-opacity: 1;
  background-color: rgb(229 231 235 / var(--tw-bg-opacity));
  padding: 9px 14px;
  text-align: left;
  font-size: 16px;
  line-height: 1.5;
  --tw-text-opacity: 1;
  color: rgb(31 41 55 / var(--tw-text-opacity));
}

.origin-bottom {
  -webkit-transform-origin: bottom;
          transform-origin: bottom;
}

.origin-bottom-left {
  -webkit-transform-origin: bottom left;
          transform-origin: bottom left;
}

.origin-bottom-right {
  -webkit-transform-origin: bottom right;
          transform-origin: bottom right;
}

.origin-center {
  -webkit-transform-origin: center;
          transform-origin: center;
}

.origin-top {
  -webkit-transform-origin: top;
          transform-origin: top;
}

.origin-top-left {
  -webkit-transform-origin: top left;
          transform-origin: top left;
}

.origin-top-right {
  -webkit-transform-origin: top right;
          transform-origin: top right;
}

.shadow {
  --tw-shadow: 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1);
  --tw-shadow-colored: 0 1px 3px 0 var(--tw-shadow-color), 0 1px 2px -1px var(--tw-shadow-color);
  box-shadow: var(--tw-ring-offset-shadow, 0 0 #0000), var(--tw-ring-shadow, 0 0 #0000), var(--tw-shadow);
} 
input::placeholder { /* Chrome, Firefox, Opera, Safari 10.1+ */
  color: rgb(156 163 175);
  opacity: 1; /* Firefox */
}

input:-ms-input-placeholder { /* Internet Explorer 10-11 */
  color: rgb(156 163 175);
}

input::-ms-input-placeholder { /* Microsoft Edge */
  color: rgb(156 163 175);
}

/* Theme: Default (Light - Soft & Clean) */
.theme-default .cl-window {
  background: #ffffff;
  color: #1e293b;
  border: 1px solid #e2e8f0;
  box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);
}

.theme-default .cl-header {
  background: #ffffff;
  color: #0f172a;
  border-bottom: 1px solid #f1f5f9;
}

.theme-default .cl-header-subtitle {
  color: #64748b;
}

.theme-default .cl-messages_container {
  background: #f8fafc;
}

.theme-default .cl-input_container {
  background: #ffffff;
  border-top: 1px solid #f1f5f9;
}

.theme-default .cl-input-element {
  background-color: #f8fafc;
  color: #334155;
}

/* The default theme uses one blue, #0969da (5.2:1 with white text), for the
   visitor bubbles, the launcher, the send button and the accent (--cl-accent).
   The hover is #085cc0. */
.theme-default .cl-input-element:focus-visible {
  border-color: #0969da;
  background-color: #ffffff;
  outline: none;
  box-shadow: 0 0 0 2px rgba(9, 105, 218, 0.12);
}

/* Placeholders read at 4.5:1 on the input field (WCAG 1.4.3). */
.theme-default .cl-input-element::placeholder {
  color: #64748b;
}

.theme-default .cl-user_message {
  background: #0969da;
  color: #ffffff;
}

.theme-default .cl-bot_message {
  background: #ffffff;
  color: #1e293b;
}

.theme-default.cl-trigger,
.theme-default .cl-trigger,
.theme-default .cl-send-button {
  background: #0969da;
  transition: background-color 0.2s;
}

.theme-default.cl-trigger:hover,
.theme-default .cl-trigger:hover,
.theme-default .cl-send-button:hover {
  background: #085cc0;
}

/* Theme: Ocean (Deep & Vibrant) */
.theme-ocean .cl-window {
  background: #0f172a;
  color: #f1f5f9;
  border: 1px solid #1e293b;
  box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.3);
}

.theme-ocean .cl-header {
  background: linear-gradient(135deg, #0c4a6e 0%, #075985 100%);
  color: #f0f9ff;
  border-bottom: 1px solid #0c4a6e;
}

.theme-ocean .cl-header-subtitle {
  color: #bae6fd;
}

.theme-ocean .cl-messages_container {
  background: linear-gradient(180deg, #0b1121 0%, #0f172a 100%);
}

.theme-ocean .cl-input_container {
  background: #0f172a;
  border-top: 1px solid #1e293b;
}

.theme-ocean .cl-input-element {
  background: #1e293b;
  color: #f1f5f9;
}

.theme-ocean .cl-input-element:focus-visible {
  border-color: #0ea5e9;
  box-shadow: 0 0 0 2px rgba(14, 165, 233, 0.2);
}

.theme-ocean .cl-input-element::placeholder {
  color: #94a3b8;
}

/* White text reads at 4.5:1 on both ends of the gradient. */
.theme-ocean .cl-user_message {
  background: linear-gradient(135deg, #0369a1 0%, #0277b6 100%);
  color: #ffffff;
}

.theme-ocean .cl-bot_message {
  background: #1e293b;
  color: #f1f5f9;
}

/* #0277b6: the white icon reaches 4.9:1 on it, and the send button 3.5:1
   on the input field. Hover turns lighter: a darker blue would vanish in
   the dark field. */
.theme-ocean.cl-trigger,
.theme-ocean .cl-trigger,
.theme-ocean .cl-send-button {
  background: #0277b6;
}

.theme-ocean.cl-trigger:hover,
.theme-ocean .cl-trigger:hover,
.theme-ocean .cl-send-button:hover {
  background: #0284c7;
}

/* Theme: Dark (Sleek Midnight) */
.theme-dark .cl-window {
  background: #030712;
  color: #e2e8f0;
  border: 1px solid #1f293b;
  box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.5);
}

.theme-dark .cl-header {
  background: #0f172a;
  color: #f8fafc;
  border-bottom: 1px solid #1e293b;
}

.theme-dark .cl-header-subtitle {
  color: #94a3b8;
}

.theme-dark .cl-messages_container {
  background: #030712;
}

.theme-dark .cl-input_container {
  background: #0f172a;
  border-top: 1px solid #1e293b;
}

.theme-dark .cl-input-element {
  background: #1e293b;
  color: #f8fafc;
}

.theme-dark .cl-input-element:focus-visible {
  border-color: #6366f1;
  background: #1e293b;
  box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.2);
}

.theme-dark .cl-input-element::placeholder {
  color: #94a3b8;
}

/* #5558e8: white text reads at 5.3:1 on it (#6366f1 gave 4.47:1). */
.theme-dark .cl-user_message {
  background: #5558e8;
  color: #ffffff;
}

.theme-dark .cl-bot_message {
  background: #1e293b;
  color: #e2e8f0;
}

/* Hover turns lighter: a darker indigo would vanish in the dark field. */
.theme-dark.cl-trigger,
.theme-dark .cl-trigger,
.theme-dark .cl-send-button {
  background: #5558e8;
}

.theme-dark.cl-trigger:hover,
.theme-dark .cl-trigger:hover,
.theme-dark .cl-send-button:hover {
  background: #6366f1;
}

/* Theme: Aurora (Magical Gradient) */
.theme-aurora .cl-window {
  background: #2e1065;
  color: #f8fafc;
  border: 1px solid #5b21b6;
  box-shadow: 0 10px 15px -3px rgba(88, 28, 135, 0.3);
}

.theme-aurora .cl-header {
  background: linear-gradient(135deg, #4c1d95 0%, #7c3aed 50%, #db2777 100%);
  color: #ffffff;
  border-bottom: 1px solid #5b21b6;
}

/* White reads at 4.5:1 on every stop of the header gradient. */
.theme-aurora .cl-header-subtitle {
  color: #ffffff;
}

.theme-aurora .cl-messages_container {
  background: linear-gradient(180deg, #2e1065 0%, #170e2e 100%);
}

.theme-aurora .cl-user_message {
  background: linear-gradient(135deg, #7c3aed 0%, #db2777 100%);
  color: #ffffff;
}

.theme-aurora .cl-bot_message {
  background: rgba(76, 29, 149, 0.5);
  color: #ede9fe;
  backdrop-filter: blur(4px);
}

.theme-aurora .cl-input_container {
  background: #1e1b4b;
  border-top: 1px solid #4c1d95;
}

.theme-aurora .cl-input-element {
  background-color: rgba(46, 16, 101, 0.5);
  color: #f3e8ff;
}

.theme-aurora .cl-input-element:focus-visible {
  border-color: #d8b4fe;
  background-color: rgba(46, 16, 101, 0.8);
  box-shadow: 0 0 0 2px rgba(216, 180, 254, 0.2);
}

.theme-aurora .cl-input-element::placeholder {
  color: #a78bfa;
}

/* Both ends of the gradient reach 3:1 on the input field, and the white
   icon 3:1 on them. Hover turns brighter: a darker violet would vanish in
   the field. */
.theme-aurora.cl-trigger,
.theme-aurora .cl-trigger,
.theme-aurora .cl-send-button {
  background: linear-gradient(135deg, #8b5cf6 0%, #db2777 100%);
}

.theme-aurora.cl-trigger:hover,
.theme-aurora .cl-trigger:hover,
.theme-aurora .cl-send-button:hover {
  background: linear-gradient(135deg, #a855f7 0%, #ec4899 100%);
  transform: scale(1.05);
}

/* Theme: punku-ai-bookingkit. The base look (dark header, grey answers) in
   the base blue #2563eb: white text reads at 5.2:1 on it (#3b82f6 gave
   3.7:1). The swarovski theme keeps the base colours. */
.theme-punku-ai-bookingkit .cl-input-element::placeholder {
  color: #6b7280;
}

.theme-punku-ai-bookingkit .cl-user_message {
  background: #2563eb;
}

.theme-punku-ai-bookingkit.cl-trigger,
.theme-punku-ai-bookingkit .cl-trigger,
.theme-punku-ai-bookingkit .cl-send-button {
  background: #2563eb;
}

.theme-punku-ai-bookingkit.cl-trigger:hover,
.theme-punku-ai-bookingkit .cl-trigger:hover,
.theme-punku-ai-bookingkit .cl-send-button:hover {
  background: #1d4ed8;
}


/* Logo colors for themes */
.theme-dark .cl-header-logo path,
.theme-ocean .cl-header-logo path,
.theme-aurora .cl-header-logo path,
.theme-default .cl-header-logo path {
  fill: #ffffff;
}

/* Welcome message styles */
.cl-welcome-message {
  padding: 16px 0 0 0;
  position: relative;
  z-index: 1;
}

/* Remove any remaining custom welcome text styling */
.cl-welcome-text {
  display: none;
}

/* Hide the unnecessary pointer triangles */
.cl-welcome-text::before,
.theme-dark .cl-welcome-text::before,
.theme-ocean .cl-welcome-text::before,
.theme-aurora .cl-welcome-text::before {
  display: none;
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

/* ---------- Suggested questions, feedback and scrolling ----------
   Chip colours per theme (a site's button_color replaces the chip line),
   and the colours of the button back to the newest message. The chip line
   reaches 3:1 on the list (WCAG 1.4.11); keep THEME_COLORS in
   controlColors.ts in step with these values. */
.cl-window {
  --cl-chip-ink: #1d4ed8;
  --cl-chip-line: #1d4ed8;
  --cl-chip-bg: #ffffff;
  --cl-chip-hover: #eff4ff;
  --cl-jump-bg: #ffffff;
  --cl-jump-ink: #334155;
  --cl-jump-line: rgba(15, 23, 42, 0.12);
}

.cl-window.theme-dark {
  --cl-chip-ink: #c7d2fe;
  --cl-chip-line: #818cf8;
  --cl-chip-bg: transparent;
  --cl-chip-hover: rgba(129, 140, 248, 0.12);
  --cl-jump-bg: #1e293b;
  --cl-jump-ink: #e2e8f0;
  --cl-jump-line: rgba(255, 255, 255, 0.14);
}

.cl-window.theme-ocean {
  --cl-chip-ink: #bae6fd;
  --cl-chip-line: #38bdf8;
  --cl-chip-bg: transparent;
  --cl-chip-hover: rgba(56, 189, 248, 0.12);
  --cl-jump-bg: #1e293b;
  --cl-jump-ink: #f1f5f9;
  --cl-jump-line: rgba(255, 255, 255, 0.14);
}

.cl-window.theme-aurora {
  --cl-chip-ink: #f5d0fe;
  --cl-chip-line: #e879f9;
  --cl-chip-bg: transparent;
  --cl-chip-hover: rgba(232, 121, 249, 0.12);
  --cl-jump-bg: #3b0764;
  --cl-jump-ink: #ede9fe;
  --cl-jump-line: rgba(255, 255, 255, 0.16);
}

.cl-window .cl-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 0 4px;
}

.cl-window .cl-suggestion {
  font: inherit;
  font-size: 14px;
  line-height: 1.3;
  padding: 8px 13px;
  border-radius: 999px;
  border: 1px solid var(--cl-chip-line);
  background: var(--cl-chip-bg);
  color: var(--cl-chip-ink);
  cursor: pointer;
  text-align: left;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}

.cl-window .cl-suggestion:hover {
  background: var(--cl-chip-hover);
  border-color: var(--cl-chip-ink);
}

.cl-window .cl-suggestion:focus-visible {
  outline: 2px solid var(--cl-chip-ink);
  outline-offset: 2px;
}

.cl-window .cl-suggestion:disabled {
  opacity: 0.5;
  cursor: default;
}

/* The answer and, under it, its feedback buttons. */
.cl-window .cl-message-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  max-width: 85%;
  min-width: 0;
}

.cl-window .cl-message-stack > .cl-bot_message {
  max-width: 100%;
}

.cl-window .cl-message-stack .feedback-container {
  justify-content: flex-start;
  margin: 2px 0 0;
  transition: opacity 0.15s ease;
}

.cl-window .cl-message-stack .feedback-buttons {
  gap: 2px;
}

.cl-window .cl-message-stack .feedback-button {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 8px;
  opacity: 1;
}

/* The feedback icons and a chosen thumbs up reach 3:1 on the light lists
   (WCAG 1.4.11). The dark themes keep the light grey of the message. */
.cl-window.theme-default {
  --cl-feedback-ink: #64748b;
  --cl-feedback-up: #059669;
}

.cl-window.theme-punku-ai-bookingkit {
  --cl-feedback-ink: #6b7280;
  --cl-feedback-up: #059669;
}

.cl-window .cl-message-stack .feedback-button:hover,
.cl-window .cl-message-stack .feedback-button.selected {
  background: rgba(127, 127, 127, 0.12);
  outline: none;
}

/* A keyboard user keeps the focus ring, also on the button just voted. */
.cl-window .cl-message-stack .feedback-button:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

/* The newest answer, a voted answer, and a hovered or focused answer show
   their feedback buttons. A device with a touch screen always shows them,
   also a laptop with a touch screen and a trackpad: a finger cannot hover. */
.cl-window .cl-message-stack .feedback-container {
  opacity: 0;
}

.cl-window .cl-latest .feedback-container,
.cl-window .cl-chat-message:hover .feedback-container,
.cl-window .cl-chat-message:focus-within .feedback-container {
  opacity: 1;
}

/* A rule of its own: a browser without :has() drops the whole rule, and
   keyboard focus would then land on invisible buttons. */
.cl-window .feedback-container:has(.selected) {
  opacity: 1;
}

@media (hover: none), (any-pointer: coarse) {
  .cl-window .cl-chat-message .feedback-container {
    opacity: 1;
  }
}

/* The feedback row already separates an answer from the next question. */
.cl-window .cl-chat-message.cl-justify-start:has(.feedback-container) + .cl-chat-message.cl-justify-end {
  margin-top: 2px;
}

/* A thin scrollbar on computers, so the visitor sees that the list scrolls. */
.cl-window .cl-messages_container {
  scrollbar-width: thin;
  scrollbar-color: rgba(127, 127, 127, 0.35) transparent;
}

.cl-window .cl-messages_container::-webkit-scrollbar {
  display: block;
  width: 6px;
}

.cl-window .cl-messages_container::-webkit-scrollbar-thumb {
  background: rgba(127, 127, 127, 0.35);
  border-radius: 3px;
}

.cl-window .cl-messages_container::-webkit-scrollbar-track {
  background: transparent;
}

/* The button back to the newest message floats over the end of the list. */
.cl-window .cl-jump-latest-anchor {
  position: sticky;
  bottom: 0;
  height: 0;
  align-self: stretch;
  display: flex;
  justify-content: center;
  z-index: 1;
}

.cl-window .cl-jump-latest {
  position: absolute;
  bottom: 10px;
  width: 36px;
  height: 36px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 1px solid var(--cl-jump-line);
  background: var(--cl-jump-bg);
  color: var(--cl-jump-ink);
  box-shadow: 0 6px 16px -6px rgba(15, 23, 42, 0.35);
  cursor: pointer;
}

.cl-window .cl-jump-latest:focus-visible {
  outline: 2px solid var(--cl-chip-ink);
  outline-offset: 2px;
}

/* Add these styles at an appropriate location in the CSS */

.cl-header {
  display: flex;
  flex-direction: column;
  padding: 12px 16px;
  border-top-left-radius: 6px;
  border-top-right-radius: 6px;
  background-color: #1a1a1a;
  color: white;
}

.cl-header-content {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
  font-weight: 600;
  font-size: 15px;
}

.cl-header-logo {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
}

.cl-header-subtitle {
  display: flex;
  align-items: center;
  font-size: 12px;
  gap: 6px;
  color: rgba(255, 255, 255, 0.7);
}

.cl-online-message {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: #10b981;
}

.cl-offline-message {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: #f43f5e;
}

/* Theme-specific header styles */
.theme-dark .cl-header,
.theme-ocean .cl-header,
.theme-aurora .cl-header {
  border-top-left-radius: 12px;
  border-top-right-radius: 12px;
}

/* ---------- Header and composer colours, per theme ----------
   --cl-line separates the header and the composer from the list, --cl-field
   and --cl-field-line draw the composer field, --cl-ring is its focus ring,
   --cl-muted colours the AI notice. --cl-accent (in the answer colours
   below) marks the focused field. */
.cl-window {
  --cl-line: #e6ebf1;
  --cl-muted: #64748b;
  --cl-field: #ffffff;
  --cl-field-line: #d5dde7;
  --cl-ring: rgba(37, 99, 235, 0.18);
}

.cl-window.theme-dark {
  --cl-line: #1e293b;
  --cl-muted: #94a3b8;
  --cl-field: #111a2e;
  --cl-field-line: #2b3850;
  --cl-ring: rgba(129, 140, 248, 0.28);
}

.cl-window.theme-ocean {
  --cl-line: #1e293b;
  --cl-muted: #94a3b8;
  --cl-field: #111c30;
  --cl-field-line: #2a3a52;
  --cl-ring: rgba(56, 189, 248, 0.25);
}

.cl-window.theme-aurora {
  --cl-line: rgba(139, 92, 246, 0.35);
  --cl-muted: #c4b5fd;
  --cl-field: rgba(46, 16, 101, 0.55);
  --cl-field-line: rgba(167, 139, 250, 0.4);
  --cl-ring: rgba(216, 180, 254, 0.25);
}

/* ---------- Header: one row. The avatar, the title with the status or
   "Powered by" under it, and the actions on the right. ---------- */
.cl-window .cl-header {
  display: block;
  padding: max(12px, 0.75rem) max(10px, 0.625rem) max(12px, 0.75rem) max(14px, 0.875rem);
  border-radius: 0;
  box-shadow: none;
  border-bottom: 1px solid var(--cl-line);
  font-size: 16px;
  line-height: 1.3;
}

/* Coloured headers need no line under them. */
.cl-window.theme-ocean .cl-header,
.cl-window.theme-aurora .cl-header,
.cl-window.theme-punku-ai-bookingkit .cl-header,
.cl-window.theme-swarovski .cl-header,
.cl-window .cl-header.cl-header--colored {
  border-bottom-color: transparent;
}

.cl-window .cl-header-content {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0;
  min-width: 0;
  font-size: 16px;
  font-weight: 600;
}

/* The header icon sits on the header, in the colour of the title. */
.cl-window .cl-header-avatar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
}

.cl-window .cl-header-avatar .cl-header-logo {
  width: 24px;
  height: 24px;
  margin: 0;
}

/* A plate only where the icon colour would vanish on the header, for example
   white on a white header (controlColors.ts sets its colour). */
.cl-window .cl-header-avatar--plate {
  width: 38px;
  height: 38px;
  border-radius: 50%;
}

.cl-window .cl-header-avatar--plate .cl-header-logo {
  width: 20px;
  height: 20px;
}

.cl-window .cl-header-avatar .cl-header-logo path,
.cl-window .cl-header-avatar .cl-header-logo rect,
.cl-window .cl-header-avatar .cl-header-logo circle {
  fill: none;
}

.cl-window img.cl-header-logo-image {
  flex: 0 0 auto;
  width: 38px;
  height: 38px;
  margin: 0;
  object-fit: contain;
  border-radius: 10px;
}

.cl-window .cl-header-titles {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

/* An h2 without the browser's heading margins. */
.cl-window .cl-header-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cl-window .cl-header-subtitle {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.3;
}

/* A theme subtitle shows in its own colour, without the old 85% opacity, so
   it reads at 4.5:1 on the header. A site's button_text_color keeps 85%
   unless that falls below 4.5:1 (controlColors.ts, then inline opacity 1). */
.cl-window .cl-header:not(.cl-header--colored) .cl-header-subtitle {
  opacity: 1;
}

/* "Powered by PUNKU.AI & bookingkit", or the site's online_message, wraps
   to a second line on a narrow phone instead of losing its end. A host page
   can set hyphens: auto, and it inherits into the widget: brand names must
   never break ("booking-kit"). */
.cl-window .cl-header-status {
  min-width: 0;
  overflow: hidden;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-hyphens: manual;
  hyphens: manual;
}

.cl-window .cl-header-status a {
  white-space: nowrap;
}

/* The status dot stays centred on the first line. */
.cl-window .cl-online-message,
.cl-window .cl-offline-message {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  margin: calc((1.3em - 7px) / 2) 0 0;
}

.cl-window .cl-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  flex: 0 0 auto;
}

.cl-window .cl-header-btn {
  width: 36px;
  height: 36px;
  padding: 0;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition: background-color 0.15s ease;
}

.cl-window .cl-header-btn:hover {
  background: rgba(127, 127, 127, 0.14);
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.cl-window .cl-header-btn:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 0;
}

/* ---------- Composer: a bordered field with the send button inside, and
   the AI notice under it. ---------- */
.cl-window .cl-input_container {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  /* Fixed side padding: a larger host root font must not narrow the field. */
  padding: max(10px, 0.625rem) 12px max(8px, 0.5rem);
  border-top: 1px solid var(--cl-line);
}

.cl-window .cl-composer-field {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  padding: 4px;
  border: 1px solid var(--cl-field-line);
  border-radius: 22px;
  background: var(--cl-field);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.cl-window .cl-composer-field:focus-within {
  border-color: var(--cl-accent);
  box-shadow: 0 0 0 3px var(--cl-ring);
  /* Invisible here. Forced colours (Windows High Contrast) remove the shadow
     and paint this outline: the focus stays visible. */
  outline: 2px solid transparent;
  outline-offset: 2px;
}

.cl-window .cl-composer-field .cl-input-element {
  flex: 1 1 auto;
  padding: max(8px, 0.5rem) max(6px, 0.375rem) max(8px, 0.5rem) max(12px, 0.75rem);
  border: 0;
  background: transparent;
  font-weight: 400;
  box-shadow: none;
}

.cl-window .cl-composer-field .cl-input-element:focus,
.cl-window .cl-composer-field .cl-input-element:focus-visible {
  outline: none;
  box-shadow: none;
  background: transparent;
}

.cl-window .cl-send-button:disabled {
  opacity: 0.4;
  cursor: default;
}

.cl-window .cl-send-button:focus-visible {
  outline: 2px solid var(--cl-accent);
  outline-offset: 2px;
}

/* EU AI Act, Article 50: visitors see that an AI system answers.
   --cl-notice-ink: a readable colour on a site's input bar (controlColors.ts). */
.cl-window .cl-ai-notice {
  text-align: center;
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--cl-notice-ink, var(--cl-muted));
  padding: 0 6px;
}

/* Message styles */
.cl-messages {
  padding: 8px 16px;
  display: flex;
  flex-direction: column;
}

.cl-message {
  display: flex;
  margin-bottom: 12px;
  max-width: 100%;
}

.cl-message-content {
  max-width: 100%;
}

.cl-message-text {
  word-wrap: break-word;
  white-space: pre-wrap;
}

.cl-bot-message {
  width: fit-content;
  max-width: 90%;
  border-radius: max(12px, 0.75rem);
  border-top-left-radius: max(2px, 0.125rem);
  background-color: rgb(229 231 235);
  padding: max(8px, 0.5rem) max(16px, 1rem);
  text-align: left;
  font-size: 16px;
  line-height: 1.5;
  color: rgb(31 41 55);
}

/* Theme-specific message styling overrides */
.theme-ocean .cl-bot-message {
  background-color: #1f2937;
  color: #f8fafc;
  border-radius: 14px;
}

.theme-dark .cl-bot-message {
  background-color: #1f2937;
  color: #e5e7eb;
  border-radius: 14px;
}

.theme-aurora .cl-bot-message {
  background-color: #1f2937;
  color: #f8fafc;
  border-radius: 14px;
}

/* Theme-specific message classes */
.theme-ocean-message {
  background-color: #1f2937 !important;
  color: white !important;
  border-radius: 14px !important;
}

.theme-dark-message {
  background-color: #1f2937 !important;
  color: #e5e7eb !important;
  border-radius: 14px !important;
}

.theme-aurora-message {
  background-color: #1f2937 !important;
  color: white !important;
  border-radius: 14px !important;
}

.theme-default-message {
  background-color: #e2e8f0 !important;
  color: rgb(31 41 55) !important;
  border-radius: 14px !important;
}

/* ---------- Answers: colours for links and link buttons, per theme ----------
   --cl-accent fills a link button (a site's button_color replaces it inline)
   and marks focus, --cl-on-accent is the text on it, --cl-link colours links
   in answers, --cl-bot-line is the bubble border. The contrast guard
   (THEME_COLORS in controlColors.ts) repeats these values: change both
   together. The dark themes fill link buttons in their light link colour
   with dark text: their mid accents do not reach 3:1 on the dark answer
   bubble. --cl-accent-on-light keeps the mid accent (white text reads on
   it) for light surfaces. */
.cl-window {
  --cl-accent: #2563eb;
  --cl-accent-hover: #1d4ed8;
  --cl-on-accent: #ffffff;
  /* The accent on light surfaces, for example the session refresh card. */
  --cl-accent-on-light: var(--cl-accent);
  --cl-link: #1d4ed8;
  --cl-hover: rgba(15, 23, 42, 0.06);
  --cl-bot-line: transparent;
}

.cl-window.theme-default {
  --cl-accent: #0969da;
  --cl-accent-hover: #085cc0;
  --cl-ring: rgba(9, 105, 218, 0.18);
  --cl-bot-line: #e2e8f0;
}

.cl-window.theme-dark {
  --cl-accent: #a5b4fc;
  --cl-accent-hover: #c7d2fe;
  --cl-on-accent: #1e1b4b;
  --cl-accent-on-light: #5558e8;
  --cl-link: #a5b4fc;
  --cl-hover: rgba(255, 255, 255, 0.08);
  --cl-bot-line: #2d3a4d;
}

.cl-window.theme-ocean {
  --cl-accent: #7dd3fc;
  --cl-accent-hover: #bae6fd;
  --cl-on-accent: #082f49;
  --cl-accent-on-light: #0369a1;
  --cl-link: #7dd3fc;
  --cl-hover: rgba(255, 255, 255, 0.08);
  --cl-bot-line: #2a3a52;
}

.cl-window.theme-aurora {
  --cl-accent: #f0abfc;
  --cl-accent-hover: #f5d0fe;
  --cl-on-accent: #3b0764;
  --cl-accent-on-light: #7c3aed;
  --cl-link: #f0abfc;
  --cl-hover: rgba(255, 255, 255, 0.1);
  --cl-bot-line: rgba(109, 40, 217, 0.6);
}

/* Compact spacing between paragraphs and list items in an answer. */
.cl-window .cl-bot_message .markdown-body > * {
  margin-top: 0;
  margin-bottom: 8px;
}

.cl-window .cl-bot_message .markdown-body > *:last-child {
  margin-bottom: 0;
}

.cl-window .cl-bot_message .markdown-body ul,
.cl-window .cl-bot_message .markdown-body ol {
  padding-left: 1.25em;
}

.cl-window .cl-bot_message .markdown-body li + li {
  margin-top: 2px;
}

/* A code line wider than the bubble wraps: the code needs no sideways
   scroll. A table keeps whole words and scrolls; a table that scrolls takes
   the keyboard focus (AnswerTable in chatMessage), as Safari does not reach
   a scroll box with the keyboard by itself (WCAG 2.1.1). */
.cl-window .cl-bot_message .markdown-body pre,
.cl-window .cl-bot_message .markdown-body pre > code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* The answer text colour, as the focus ring of links in answers. */
.cl-window .cl-bot_message .markdown-body table:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

/* Links in answers: the link colour and a light underline that firms up on
   hover. A site's link_color still wins (inline !important rule). */
.cl-window .cl-bot_message .markdown-body a {
  color: var(--cl-link);
  font-weight: 500;
  text-decoration-thickness: 1px !important;
  text-underline-offset: 3px;
  text-decoration-color: rgba(127, 127, 127, 0.5) !important;
  text-decoration-color: color-mix(in srgb, currentColor 45%, transparent) !important;
}

.cl-window .cl-bot_message .markdown-body a:hover {
  text-decoration-color: currentColor !important;
}

/* The focus ring of a link takes the link colour, which reads at 4.5:1 on
   the answer bubble (the theme's colour, or a site colour the contrast guard
   checked). The markdown default follows the system colour scheme, not the
   widget theme. Link buttons have their own ring below. */
.cl-window .cl-bot_message .markdown-body a:focus-visible {
  outline-color: currentColor;
}

/* A link on its own line is an action, so it renders as a button: filled
   when it stands alone in a top-level paragraph, outlined when it is a list
   item. In a loose list (blank lines between the items) the link sits in a
   paragraph inside the item: li > p > a. A checkout link can also sit in a
   strong or em, as in the agent's **[Book now](url)** (isCheckoutLinkOnly),
   so the rules select the link at any depth. */
.cl-window .cl-bot_message .markdown-body > p.cl-link-only a,
.cl-window .cl-bot_message .markdown-body li.cl-link-only a {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 8px 14px;
  border-radius: 10px;
  font-weight: 600;
  line-height: 1.3;
  text-decoration: none !important;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}

/* An arrow shows that the button opens a page. */
.cl-window .cl-bot_message .markdown-body > p.cl-link-only a::after,
.cl-window .cl-bot_message .markdown-body li.cl-link-only a::after {
  content: "";
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  background-color: currentColor;
  -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17 17 7'/%3E%3C/svg%3E") center / contain no-repeat;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17 17 7'/%3E%3C/svg%3E") center / contain no-repeat;
}

/* --cl-link-button-fill and --cl-link-button-label are set where the button
   takes a site colour or the accent would vanish on the answer bubble
   (controlColors.ts). Without button_color, --cl-link-button-hover is the
   hover shade of that fill. */
.cl-window .cl-bot_message .markdown-body > p.cl-link-only a,
.cl-window .cl-bot_message .markdown-body > p.cl-link-only a:hover,
.cl-window .cl-bot_message .markdown-body > p.cl-link-only a:visited {
  background: var(--cl-link-button-fill, var(--cl-accent));
  color: var(--cl-link-button-label, var(--cl-on-accent)) !important;
}

.cl-window .cl-bot_message .markdown-body > p.cl-link-only a:hover {
  background: var(--cl-link-button-hover, var(--cl-link-button-fill, var(--cl-accent-hover)));
  opacity: 1 !important;
}

/* The outline takes the full link colour: a lighter outline would not reach
   3:1 against the bubble (WCAG 1.4.11). */
.cl-window .cl-bot_message .markdown-body li.cl-link-only a {
  border: 1px solid currentColor;
}

.cl-window .cl-bot_message .markdown-body li.cl-link-only a:hover {
  background: var(--cl-hover);
}

/* A list of only link buttons drops its bullets and stacks the buttons. In a
   mixed list (ChatMessage isLinkList), the buttons keep the bullets and the
   indent of the other items. */
.cl-window .cl-bot_message .markdown-body .cl-link-list > li.cl-link-only {
  list-style: none;
  margin-left: -1.25em;
}

.cl-window .cl-bot_message .markdown-body li.cl-link-only > p {
  margin: 0;
}

.cl-window .cl-bot_message .markdown-body li.cl-link-only + li.cl-link-only {
  margin-top: 6px;
}

/* The focus ring takes the colour of the button, which the contrast guard
   checks at 3:1 on the bubble (controlColors.ts): the fill of a filled
   button, the outline (link) colour of an outlined one. */
.cl-window .cl-bot_message .markdown-body > p.cl-link-only a:focus-visible {
  outline: 2px solid var(--cl-link-button-fill, var(--cl-accent));
  outline-offset: 2px;
}

.cl-window .cl-bot_message .markdown-body li.cl-link-only a:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

/* ---------- Answers: the checkout card ----------
   A checkout link that the server sent card facts for renders as a card in
   the answer (CheckoutCard.tsx): the bold title, the venue line and the link
   as a full-width button with the widget's label. The card is a lighter
   panel on the bubble. The button takes the fill of the filled link button,
   so it follows each theme and a site's button_color. The contrast guard
   repeats these colours (THEME_COLORS card and cardMeta in controlColors.ts):
   change both together. On a site's own answer colour, the guard sets
   --cl-card-bg and --cl-card-meta inline, and --cl-card-button-fill,
   --cl-card-button-label and --cl-card-button-hover where the link button
   fill would vanish on the card. Text sizes are in em, so they follow the
   answer size. */
.cl-window {
  --cl-card-bg: #ffffff;
  --cl-card-line: rgba(15, 23, 42, 0.08);
  --cl-card-meta: #4b5563;
  --cl-card-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
  --cl-card-button-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.cl-window.theme-default {
  --cl-card-bg: #f8fafc;
  --cl-card-line: #e2e8f0;
  --cl-card-meta: #475569;
  --cl-card-shadow: none;
}

.cl-window.theme-dark {
  --cl-card-bg: #273449;
  --cl-card-line: #334155;
  --cl-card-meta: #94a3b8;
  --cl-card-shadow: none;
  --cl-card-button-shadow: none;
}

.cl-window.theme-ocean {
  --cl-card-bg: #1f3550;
  --cl-card-line: #2c4a6e;
  --cl-card-meta: #9fb4cc;
  --cl-card-shadow: none;
  --cl-card-button-shadow: none;
}

.cl-window.theme-aurora {
  --cl-card-bg: rgba(255, 255, 255, 0.07);
  --cl-card-line: rgba(216, 180, 254, 0.28);
  --cl-card-meta: #c4b5fd;
  --cl-card-shadow: none;
  --cl-card-button-shadow: none;
}

/* The card fills the bubble; a short answer widens to at least 240 px. */
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: min(240px, 100%);
  margin: 10px 0;
  padding: 12px;
  border: 1px solid var(--cl-card-line);
  border-radius: 12px;
  background: var(--cl-card-bg);
  box-shadow: var(--cl-card-shadow, none);
}

.cl-window .cl-bot_message .markdown-body > div.cl-checkout-card:first-child {
  margin-top: 0;
}

.cl-window .cl-bot_message .markdown-body > div.cl-checkout-card:last-child {
  margin-bottom: 0;
}

/* A site's own answer colour: the border takes the answer text colour. */
.cl-window.cl-card-custom .cl-bot_message .markdown-body div.cl-checkout-card {
  border-color: rgba(127, 127, 127, 0.3);
  border-color: color-mix(in srgb, currentColor 22%, transparent);
  box-shadow: none;
}

/* A gradient or an image behind the answer: a clear card, and the venue
   line in the answer text colour. */
.cl-window.cl-card-image .cl-bot_message .markdown-body div.cl-checkout-card {
  background: transparent;
  border-color: rgba(127, 127, 127, 0.3);
  border-color: color-mix(in srgb, currentColor 25%, transparent);
  box-shadow: none;
}

.cl-window.cl-card-image .cl-bot_message .markdown-body .cl-checkout-card-meta {
  color: inherit;
}

/* The title takes the answer text colour. A long name wraps; no single word
   stays alone on the last line. */
.cl-window .cl-bot_message .markdown-body .cl-checkout-card-title {
  font-size: 0.9375em;
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: anywhere;
  text-wrap: pretty;
}

/* The full venue, wrapped: a long word breaks rather than widen the card. */
.cl-window .cl-bot_message .markdown-body .cl-checkout-card-meta {
  margin-top: 2px;
  font-size: 0.8125em;
  font-weight: 400;
  line-height: 1.35;
  color: var(--cl-card-meta);
  overflow-wrap: anywhere;
}

/* !important on the colour and the underline: a site's link_color and the
   underline rule of ChatWindow are !important too. */
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button,
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:hover,
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:visited,
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:focus-visible {
  color: var(--cl-card-button-label, var(--cl-link-button-label, var(--cl-on-accent))) !important;
  text-decoration: none !important;
}

.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-height: 44px;
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--cl-card-button-fill, var(--cl-link-button-fill, var(--cl-accent)));
  box-shadow: var(--cl-card-button-shadow, none);
  font-size: 0.9375em;
  font-weight: 600;
  line-height: 1.3;
  text-align: center;
  text-wrap: balance;
  transition: background-color 0.15s ease, transform 0.1s ease;
}

/* An arrow shows that the button opens a page. */
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button::after {
  content: "";
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  background-color: currentColor;
  -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17 17 7'/%3E%3C/svg%3E") center / contain no-repeat;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17 17 7'/%3E%3C/svg%3E") center / contain no-repeat;
}

.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:hover {
  background: var(--cl-card-button-hover, var(--cl-card-button-fill, var(--cl-link-button-hover, var(--cl-link-button-fill, var(--cl-accent-hover)))));
  opacity: 1 !important;
}

.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:active {
  transform: translateY(1px);
}

/* The ring takes the fill, which the contrast guard checks at 3:1 on the card. */
.cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:focus-visible {
  outline: 2px solid var(--cl-card-button-fill, var(--cl-link-button-fill, var(--cl-accent)));
  outline-offset: 2px;
}

/* Forced colours remove the fill: a border keeps the button's shape. The
   arrows are masks painted in the background colour, which forced colours
   also replace: paint them in the link colour of the system. */
@media (forced-colors: active) {
  .cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button {
    border: 1px solid LinkText;
  }

  .cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button::after,
  .cl-window .cl-bot_message .markdown-body > p.cl-link-only a::after,
  .cl-window .cl-bot_message .markdown-body li.cl-link-only a::after {
    forced-color-adjust: none;
    background-color: LinkText;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button {
    transition: none;
  }

  .cl-window .cl-bot_message .markdown-body div.cl-checkout-card a.cl-checkout-card-button:active {
    transform: none;
  }
}

/* ---------- Swarovski: the look of the swarovski-widget branch ----------
   Links in a sentence are text links in the branch blue and in the weight of
   the answer (300; bold where the answer makes them bold). The light
   underline stays: the blue is below 3:1 against the answer text (WCAG
   1.4.1). Link buttons and the checkout card button are black with white
   text, in the colour of the header (17:1); outlined link buttons in a list
   take the link blue, as in the other themes. Focus is dark instead of blue.
   The guard knows the link and accent colours (controlColors.ts
   THEME_COLORS.swarovski): change both together. */
.cl-window.theme-swarovski {
  --cl-accent: #1a1a1a;
  --cl-accent-hover: #333333;
  --cl-link: #0969da;
  --cl-ring: rgba(26, 26, 26, 0.14);
}

.cl-window.theme-swarovski .cl-bot_message .markdown-body a {
  font-weight: inherit;
}

/* The header subtitle keeps the branch's 85% opacity. */
.cl-window.theme-swarovski .cl-header .cl-header-subtitle {
  opacity: 0.85;
}

.cl-window.theme-swarovski .cl-composer-field:focus-within {
  border-color: #1a1a1a;
}

.cl-window.theme-swarovski .cl-send-button:focus-visible,
.cl-window.theme-swarovski .markdown-body a:focus-visible {
  outline: 2px solid #1a1a1a;
  outline-offset: 2px;
}
    `;

  const markdownBody = `

    .markdown-body {
  --base-size-4: max(4px, 0.25rem);
  --base-size-8: max(8px, 0.5rem);
  --base-size-16: max(16px, 1rem);
  --base-text-weight-normal: 400;
  --base-text-weight-medium: 500;
  --base-text-weight-semibold: 600;
  --fontStack-monospace: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace;
}

@media (prefers-color-scheme: dark) {
  .markdown-body,
  [data-theme="dark"] {
    /*dark*/
    color-scheme: dark;
    --focus-outlineColor: #1f6feb;
    --fgColor-default: #e6edf3;
    --fgColor-muted: #8d96a0;
    --fgColor-accent: #4493f8;
    --fgColor-success: #3fb950;
    --fgColor-attention: #d29922;
    --fgColor-danger: #f85149;
    --fgColor-done: #ab7df8;
    --bgColor-default: #0d1117;
    --bgColor-muted: #161b22;
    --bgColor-neutral-muted: #6e768166;
    --bgColor-attention-muted: #bb800926;
    --borderColor-default: #30363d;
    --borderColor-muted: #30363db3;
    --borderColor-neutral-muted: #6e768166;
    --borderColor-accent-emphasis: #1f6feb;
    --borderColor-success-emphasis: #238636;
    --borderColor-attention-emphasis: #9e6a03;
    --borderColor-danger-emphasis: #da3633;
    --borderColor-done-emphasis: #8957e5;
    --color-prettylights-syntax-comment: #8b949e;
    --color-prettylights-syntax-constant: #79c0ff;
    --color-prettylights-syntax-constant-other-reference-link: #a5d6ff;
    --color-prettylights-syntax-entity: #d2a8ff;
    --color-prettylights-syntax-storage-modifier-import: #c9d1d9;
    --color-prettylights-syntax-entity-tag: #7ee787;
    --color-prettylights-syntax-keyword: #ff7b72;
    --color-prettylights-syntax-string: #a5d6ff;
    --color-prettylights-syntax-variable: #ffa657;
    --color-prettylights-syntax-brackethighlighter-unmatched: #f85149;
    --color-prettylights-syntax-brackethighlighter-angle: #8b949e;
    --color-prettylights-syntax-invalid-illegal-text: #f0f6fc;
    --color-prettylights-syntax-invalid-illegal-bg: #8e1519;
    --color-prettylights-syntax-carriage-return-text: #f0f6fc;
    --color-prettylights-syntax-carriage-return-bg: #b62324;
    --color-prettylights-syntax-string-regexp: #7ee787;
    --color-prettylights-syntax-markup-list: #f2cc60;
    --color-prettylights-syntax-markup-heading: #1f6feb;
    --color-prettylights-syntax-markup-italic: #c9d1d9;
    --color-prettylights-syntax-markup-bold: #c9d1d9;
    --color-prettylights-syntax-markup-deleted-text: #ffdcd7;
    --color-prettylights-syntax-markup-deleted-bg: #67060c;
    --color-prettylights-syntax-markup-inserted-text: #aff5b4;
    --color-prettylights-syntax-markup-inserted-bg: #033a16;
    --color-prettylights-syntax-markup-changed-text: #ffdfb6;
    --color-prettylights-syntax-markup-changed-bg: #5a1e02;
    --color-prettylights-syntax-markup-ignored-text: #c9d1d9;
    --color-prettylights-syntax-markup-ignored-bg: #1158c7;
    --color-prettylights-syntax-meta-diff-range: #d2a8ff;
    --color-prettylights-syntax-sublimelinter-gutter-mark: #484f58;
  }
}

@media (prefers-color-scheme: light) {
  .markdown-body,
  [data-theme="light"] {
    /*light*/
    color-scheme: light;
    --focus-outlineColor: #0969da;
    --fgColor-default: #1f2328;
    --fgColor-muted: #636c76;
    --fgColor-accent: #0969da;
    --fgColor-success: #1a7f37;
    --fgColor-attention: #9a6700;
    --fgColor-danger: #d1242f;
    --fgColor-done: #8250df;
    --bgColor-default: #ffffff;
    --bgColor-muted: #f6f8fa;
    --bgColor-neutral-muted: #afb8c133;
    --bgColor-attention-muted: #fff8c5;
    --borderColor-default: #d0d7de;
    --borderColor-muted: #d0d7deb3;
    --borderColor-neutral-muted: #afb8c133;
    --borderColor-accent-emphasis: #0969da;
    --borderColor-success-emphasis: #1a7f37;
    --borderColor-attention-emphasis: #bf8700;
    --borderColor-danger-emphasis: #cf222e;
    --borderColor-done-emphasis: #8250df;
    --color-prettylights-syntax-comment: #57606a;
    --color-prettylights-syntax-constant: #0550ae;
    --color-prettylights-syntax-constant-other-reference-link: #0a3069;
    --color-prettylights-syntax-entity: #6639ba;
    --color-prettylights-syntax-storage-modifier-import: #24292f;
    --color-prettylights-syntax-entity-tag: #0550ae;
    --color-prettylights-syntax-keyword: #cf222e;
    --color-prettylights-syntax-string: #0a3069;
    --color-prettylights-syntax-variable: #953800;
    --color-prettylights-syntax-brackethighlighter-unmatched: #82071e;
    --color-prettylights-syntax-brackethighlighter-angle: #57606a;
    --color-prettylights-syntax-invalid-illegal-text: #f6f8fa;
    --color-prettylights-syntax-invalid-illegal-bg: #82071e;
    --color-prettylights-syntax-carriage-return-text: #f6f8fa;
    --color-prettylights-syntax-carriage-return-bg: #cf222e;
    --color-prettylights-syntax-string-regexp: #116329;
    --color-prettylights-syntax-markup-list: #3b2300;
    --color-prettylights-syntax-markup-heading: #0550ae;
    --color-prettylights-syntax-markup-italic: #24292f;
    --color-prettylights-syntax-markup-bold: #24292f;
    --color-prettylights-syntax-markup-deleted-text: #82071e;
    --color-prettylights-syntax-markup-deleted-bg: #ffebe9;
    --color-prettylights-syntax-markup-inserted-text: #116329;
    --color-prettylights-syntax-markup-inserted-bg: #dafbe1;
    --color-prettylights-syntax-markup-changed-text: #953800;
    --color-prettylights-syntax-markup-changed-bg: #ffd8b5;
    --color-prettylights-syntax-markup-ignored-text: #eaeef2;
    --color-prettylights-syntax-markup-ignored-bg: #0550ae;
    --color-prettylights-syntax-meta-diff-range: #8250df;
    --color-prettylights-syntax-sublimelinter-gutter-mark: #8c959f;
  }
}

.markdown-body {
  -ms-text-size-adjust: 100%;
  -webkit-text-size-adjust: 100%;
  margin: 0;
  font-family: inherit;
  font-size: 16px;
  line-height: 1.5;
  word-wrap: break-word;
  scroll-behavior: auto;
}

/* Swarovski theme uses Euclid Circular B font */
.theme-swarovski .markdown-body,
.theme-swarovski .cl-bot_message,
.theme-swarovski .cl-user_message {
  font-family: 'Euclid Circular B', Arial, sans-serif;
  font-weight: 300;
}

.markdown-body .octicon {
  display: inline-block;
  fill: currentColor;
  vertical-align: text-bottom;
}

.markdown-body h1:hover .anchor .octicon-link:before,
.markdown-body h2:hover .anchor .octicon-link:before,
.markdown-body h3:hover .anchor .octicon-link:before,
.markdown-body h4:hover .anchor .octicon-link:before,
.markdown-body h5:hover .anchor .octicon-link:before,
.markdown-body h6:hover .anchor .octicon-link:before {
  width: 16px;
  height: 16px;
  content: ' ';
  display: inline-block;
  background-color: currentColor;
  -webkit-mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' version='1.1' aria-hidden='true'><path fill-rule='evenodd' d='M7.775 3.275a.75.75 0 001.06 1.06l1.25-1.25a2 2 0 112.83 2.83l-2.5 2.5a2 2 0 01-2.83 0 .75.75 0 00-1.06 1.06 3.5 3.5 0 004.95 0l2.5-2.5a3.5 3.5 0 00-4.95-4.95l-1.25 1.25zm-4.69 9.64a2 2 0 010-2.83l2.5-2.5a2 2 0 012.83 0 .75.75 0 001.06-1.06 3.5 3.5 0 00-4.95 0l-2.5 2.5a3.5 3.5 0 004.95 4.95l1.25-1.25a.75.75 0 00-1.06-1.06l-1.25 1.25a2 2 0 01-2.83 0z'></path></svg>");
  mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' version='1.1' aria-hidden='true'><path fill-rule='evenodd' d='M7.775 3.275a.75.75 0 001.06 1.06l1.25-1.25a2 2 0 112.83 2.83l-2.5 2.5a2 2 0 01-2.83 0 .75.75 0 00-1.06 1.06 3.5 3.5 0 004.95 0l2.5-2.5a3.5 3.5 0 00-4.95-4.95l-1.25 1.25zm-4.69 9.64a2 2 0 010-2.83l2.5-2.5a2 2 0 012.83 0 .75.75 0 001.06-1.06 3.5 3.5 0 00-4.95 0l-2.5 2.5a3.5 3.5 0 004.95 4.95l1.25-1.25a.75.75 0 00-1.06-1.06l-1.25 1.25a2 2 0 01-2.83 0z'></path></svg>");
}

.markdown-body details,
.markdown-body figcaption,
.markdown-body figure {
  display: block;
}

.markdown-body summary {
  display: list-item;
}

.markdown-body [hidden] {
  display: none !important;
}

.markdown-body a {
  background-color: transparent;
  color: var(--fgColor-accent);
  text-decoration: none;
}

.markdown-body abbr[title] {
  border-bottom: none;
  -webkit-text-decoration: underline dotted;
  text-decoration: underline dotted;
}

.markdown-body b,
.markdown-body strong {
  font-weight: var(--base-text-weight-semibold, 600);
}

.markdown-body dfn {
  font-style: italic;
}

.markdown-body h1 {
  margin: .67em 0;
  font-weight: var(--base-text-weight-semibold, 600);
  padding-bottom: .3em;
  font-size: 2em;
  border-bottom: 1px solid var(--borderColor-muted);
}

.markdown-body mark {
  background-color: var(--bgColor-attention-muted);
  color: var(--fgColor-default);
}

.markdown-body small {
  font-size: 90%;
}

.markdown-body sub,
.markdown-body sup {
  font-size: 75%;
  line-height: 0;
  position: relative;
  vertical-align: baseline;
}

.markdown-body sub {
  bottom: -0.25em;
}

.markdown-body sup {
  top: -0.5em;
}

.markdown-body img {
  border-style: none;
  max-width: 100%;
  box-sizing: content-box;
}

.markdown-body code,
.markdown-body kbd,
.markdown-body pre,
.markdown-body samp {
  font-family: monospace;
  font-size: 1em;
}

.markdown-body figure {
  margin: 1em 40px;
}

.markdown-body hr {
  box-sizing: content-box;
  overflow: hidden;
  background: transparent;
  border-bottom: 1px solid var(--borderColor-muted);
  height: .25em;
  padding: 0;
  margin: 24px 0;
  background-color: var(--borderColor-default);
  border: 0;
}

.markdown-body input {
  font: inherit;
  margin: 0;
  overflow: visible;
  font-family: inherit;
  font-size: inherit;
  line-height: inherit;
}

.markdown-body [type=button],
.markdown-body [type=reset],
.markdown-body [type=submit] {
  -webkit-appearance: button;
  appearance: button;
}

.markdown-body [type=checkbox],
.markdown-body [type=radio] {
  box-sizing: border-box;
  padding: 0;
}

.markdown-body [type=number]::-webkit-inner-spin-button,
.markdown-body [type=number]::-webkit-outer-spin-button {
  height: auto;
}

.markdown-body [type=search]::-webkit-search-cancel-button,
.markdown-body [type=search]::-webkit-search-decoration {
  -webkit-appearance: none;
  appearance: none;
}

.markdown-body ::-webkit-input-placeholder {
  color: inherit;
  opacity: .54;
}

.markdown-body ::-webkit-file-upload-button {
  -webkit-appearance: button;
  appearance: button;
  font: inherit;
}

.markdown-body a:hover {
  text-decoration: underline;
}

.markdown-body ::placeholder {
  color: var(--fgColor-muted);
  opacity: 1;
}

.markdown-body hr::before {
  display: table;
  content: "";
}

.markdown-body hr::after {
  display: table;
  clear: both;
  content: "";
}

.markdown-body table {
  border-spacing: 0;
  border-collapse: collapse;
  display: block;
  width: max-content;
  max-width: 100%;
  overflow: auto;
}

.markdown-body td,
.markdown-body th {
  padding: 0;
}

.markdown-body details summary {
  cursor: pointer;
}

.markdown-body details:not([open])>*:not(summary) {
  display: none;
}

.markdown-body a:focus,
.markdown-body [role=button]:focus,
.markdown-body input[type=radio]:focus,
.markdown-body input[type=checkbox]:focus {
  outline: 2px solid var(--focus-outlineColor);
  outline-offset: -2px;
  box-shadow: none;
}

.markdown-body a:focus:not(:focus-visible),
.markdown-body [role=button]:focus:not(:focus-visible),
.markdown-body input[type=radio]:focus:not(:focus-visible),
.markdown-body input[type=checkbox]:focus:not(:focus-visible) {
  outline: solid 1px transparent;
}

.markdown-body a:focus-visible,
.markdown-body [role=button]:focus-visible,
.markdown-body input[type=radio]:focus-visible,
.markdown-body input[type=checkbox]:focus-visible {
  outline: 2px solid var(--focus-outlineColor);
  outline-offset: -2px;
  box-shadow: none;
}

.markdown-body a:not([class]):focus,
.markdown-body a:not([class]):focus-visible,
.markdown-body input[type=radio]:focus,
.markdown-body input[type=radio]:focus-visible,
.markdown-body input[type=checkbox]:focus,
.markdown-body input[type=checkbox]:focus-visible {
  outline-offset: 0;
}

.markdown-body kbd {
  display: inline-block;
  padding: 3px 5px;
  font: 11px var(--fontStack-monospace, ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace);
  line-height: 10px;
  color: var(--fgColor-default);
  vertical-align: middle;
  background-color: var(--bgColor-muted);
  border: solid 1px var(--borderColor-neutral-muted);
  border-bottom-color: var(--borderColor-neutral-muted);
  border-radius: 6px;
  box-shadow: inset 0 -1px 0 var(--borderColor-neutral-muted);
}

.markdown-body h1,
.markdown-body h2,
.markdown-body h3,
.markdown-body h4,
.markdown-body h5,
.markdown-body h6 {
  margin-top: 24px;
  margin-bottom: 16px;
  font-weight: var(--base-text-weight-semibold, 600);
  line-height: 1.25;
}

.markdown-body h2 {
  font-weight: var(--base-text-weight-semibold, 600);
  padding-bottom: .3em;
  font-size: 1.5em;
  border-bottom: 1px solid var(--borderColor-muted);
}

.markdown-body h3 {
  font-weight: var(--base-text-weight-semibold, 600);
  font-size: 1.25em;
}

.markdown-body h4 {
  font-weight: var(--base-text-weight-semibold, 600);
  font-size: 1em;
}

.markdown-body h5 {
  font-weight: var(--base-text-weight-semibold, 600);
  font-size: .875em;
}

.markdown-body h6 {
  font-weight: var(--base-text-weight-semibold, 600);
  font-size: .85em;
  color: var(--fgColor-muted);
}

.markdown-body p {
  margin-top: 0;
  margin-bottom: 10px;
}

.markdown-body blockquote {
  margin: 0;
  padding: 0 1em;
  color: var(--fgColor-muted);
}

.markdown-body ul,
.markdown-body ol {
  margin-top: 0;
  margin-bottom: 0;
  padding-left: 2em;
}

.markdown-body ol ol,
.markdown-body ul ol {
  list-style-type: lower-roman;
}

.markdown-body ul ul ol,
.markdown-body ul ol ol,
.markdown-body ol ul ol,
.markdown-body ol ol ol {
  list-style-type: lower-alpha;
}

.markdown-body dd {
  margin-left: 0;
}

.markdown-body tt,
.markdown-body code,
.markdown-body samp {
  font-family: var(--fontStack-monospace, ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace);
  font-size: 12px;
}

.markdown-body pre {
  margin-top: 0;
  margin-bottom: 0;
  font-family: var(--fontStack-monospace, ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace);
  font-size: 12px;
  word-wrap: normal;
}

.markdown-body .octicon {
  display: inline-block;
  overflow: visible !important;
  vertical-align: text-bottom;
  fill: currentColor;
}

.markdown-body input::-webkit-outer-spin-button,
.markdown-body input::-webkit-inner-spin-button {
  margin: 0;
  -webkit-appearance: none;
  appearance: none;
}

.markdown-body .mr-2 {
  margin-right: var(--base-size-8, 8px) !important;
}

.markdown-body::before {
  display: table;
  content: "";
}

.markdown-body::after {
  display: table;
  clear: both;
  content: "";
}

.markdown-body>*:first-child {
  margin-top: 0 !important;
}

.markdown-body>*:last-child {
  margin-bottom: 0 !important;
}

.markdown-body a:not([href]) {
  color: inherit;
  text-decoration: none;
}

.markdown-body .absent {
  color: var(--fgColor-danger);
}

.markdown-body .anchor {
  float: left;
  padding-right: 4px;
  margin-left: -20px;
  line-height: 1;
}

.markdown-body .anchor:focus {
  outline: none;
}

.markdown-body p,
.markdown-body blockquote,
.markdown-body ul,
.markdown-body ol,
.markdown-body dl,
.markdown-body table,
.markdown-body pre,
.markdown-body details {
  margin-top: 0;
  margin-bottom: 16px;
}

.markdown-body blockquote>:first-child {
  margin-top: 0;
}

.markdown-body blockquote>:last-child {
  margin-bottom: 0;
}

.markdown-body h1 .octicon-link,
.markdown-body h2 .octicon-link,
.markdown-body h3 .octicon-link,
.markdown-body h4 .octicon-link,
.markdown-body h5 .octicon-link,
.markdown-body h6 .octicon-link {
  color: var(--fgColor-default);
  vertical-align: middle;
  visibility: hidden;
}

.markdown-body h1:hover .anchor,
.markdown-body h2:hover .anchor,
.markdown-body h3:hover .anchor,
.markdown-body h4:hover .anchor,
.markdown-body h5:hover .anchor,
.markdown-body h6:hover .anchor {
  text-decoration: none;
}

.markdown-body h1:hover .anchor .octicon-link,
.markdown-body h2:hover .anchor .octicon-link,
.markdown-body h3:hover .anchor .octicon-link,
.markdown-body h4:hover .anchor .octicon-link,
.markdown-body h5:hover .anchor .octicon-link,
.markdown-body h6:hover .anchor .octicon-link {
  visibility: visible;
}

.markdown-body h1 tt,
.markdown-body h1 code,
.markdown-body h2 tt,
.markdown-body h2 code,
.markdown-body h3 tt,
.markdown-body h3 code,
.markdown-body h4 tt,
.markdown-body h4 code,
.markdown-body h5 tt,
.markdown-body h5 code,
.markdown-body h6 tt,
.markdown-body h6 code {
  padding: 0 .2em;
  font-size: inherit;
}

.markdown-body summary h1,
.markdown-body summary h2,
.markdown-body summary h3,
.markdown-body summary h4,
.markdown-body summary h5,
.markdown-body summary h6 {
  display: inline-block;
}

.markdown-body summary h1 .anchor,
.markdown-body summary h2 .anchor,
.markdown-body summary h3 .anchor,
.markdown-body summary h4 .anchor,
.markdown-body summary h5 .anchor,
.markdown-body summary h6 .anchor {
  margin-left: -40px;
}

.markdown-body summary h1,
.markdown-body summary h2 {
  padding-bottom: 0;
  border-bottom: 0;
}

.markdown-body ul.no-list,
.markdown-body ol.no-list {
  padding: 0;
  list-style-type: none;
}

.markdown-body ol[type="a s"] {
  list-style-type: lower-alpha;
}

.markdown-body ol[type="A s"] {
  list-style-type: upper-alpha;
}

.markdown-body ol[type="i s"] {
  list-style-type: lower-roman;
}

.markdown-body ol[type="I s"] {
  list-style-type: upper-roman;
}

.markdown-body ol[type="1"] {
  list-style-type: decimal;
}

.markdown-body div>ol:not([type]) {
  list-style-type: decimal;
}

.markdown-body ul ul,
.markdown-body ul ol,
.markdown-body ol ol,
.markdown-body ol ul {
  margin-top: 0;
  margin-bottom: 0;
}

.markdown-body li>p {
  margin-top: 16px;
}

.markdown-body li+li {
  margin-top: .25em;
}

.markdown-body dl {
  padding: 0;
}

.markdown-body dl dt {
  padding: 0;
  margin-top: 16px;
  font-size: 1em;
  font-style: italic;
  font-weight: var(--base-text-weight-semibold, 600);
}

.markdown-body dl dd {
  padding: 0 16px;
  margin-bottom: 16px;
}

.markdown-body table th {
  font-weight: var(--base-text-weight-semibold, 600);
}

.markdown-body table th,
.markdown-body table td {
  padding: 6px 13px;
  border: 1px solid var(--borderColor-default);
}

.markdown-body table td>:last-child {
  margin-bottom: 0;
}

.markdown-body table tr {
  border-top: 1px solid var(--borderColor-muted);
}

.markdown-body table img {
  background-color: transparent;
}

.markdown-body img[align=right] {
  padding-left: 20px;
}

.markdown-body img[align=left] {
  padding-right: 20px;
}

.markdown-body .emoji {
  max-width: none;
  vertical-align: text-top;
  background-color: transparent;
}

.markdown-body span.frame {
  display: block;
  overflow: hidden;
}

.markdown-body span.frame>span {
  display: block;
  float: left;
  width: auto;
  padding: 7px;
  margin: 13px 0 0;
  overflow: hidden;
  border: 1px solid var(--borderColor-default);
}

.markdown-body span.frame span img {
  display: block;
  float: left;
}

.markdown-body span.frame span span {
  display: block;
  padding: 5px 0 0;
  clear: both;
  color: var(--fgColor-default);
}

.markdown-body span.align-center {
  display: block;
  overflow: hidden;
  clear: both;
}

.markdown-body span.align-center>span {
  display: block;
  margin: 13px auto 0;
  overflow: hidden;
  text-align: center;
}

.markdown-body span.align-center span img {
  margin: 0 auto;
  text-align: center;
}

.markdown-body span.align-right {
  display: block;
  overflow: hidden;
  clear: both;
}

.markdown-body span.align-right>span {
  display: block;
  margin: 13px 0 0;
  overflow: hidden;
  text-align: right;
}

.markdown-body span.align-right span img {
  margin: 0;
  text-align: right;
}

.markdown-body span.float-left {
  display: block;
  float: left;
  margin-right: 13px;
  overflow: hidden;
}

.markdown-body span.float-left span {
  margin: 13px 0 0;
}

.markdown-body span.float-right {
  display: block;
  float: right;
  margin-left: 13px;
  overflow: hidden;
}

.markdown-body span.float-right>span {
  display: block;
  margin: 13px auto 0;
  overflow: hidden;
  text-align: right;
}

.markdown-body code,
.markdown-body tt {
  padding: .2em .4em;
  margin: 0;
  font-size: 85%;
  white-space: break-spaces;
  background-color: var(--bgColor-neutral-muted);
  border-radius: 6px;
}

.markdown-body code br,
.markdown-body tt br {
  display: none;
}

.markdown-body del code {
  text-decoration: inherit;
}

.markdown-body samp {
  font-size: 85%;
}

.markdown-body pre code {
  font-size: 100%;
}

.markdown-body pre>code {
  padding: 0;
  margin: 0;
  word-break: normal;
  white-space: pre;
  background: transparent;
  border: 0;
}

.markdown-body .highlight {
  margin-bottom: 16px;
}

.markdown-body .highlight pre {
  margin-bottom: 0;
  word-break: normal;
}

.markdown-body .highlight pre,
.markdown-body pre {
  padding: 16px;
  overflow: auto;
  font-size: 85%;
  line-height: 1.45;
  color: var(--fgColor-default);
  background-color: var(--bgColor-muted);
  border-radius: 6px;
}

.markdown-body pre code,
.markdown-body pre tt {
  display: inline;
  max-width: auto;
  padding: 0;
  margin: 0;
  overflow: visible;
  line-height: inherit;
  word-wrap: normal;
  background-color: transparent;
  border: 0;
}

.markdown-body .csv-data td,
.markdown-body .csv-data th {
  padding: 5px;
  overflow: hidden;
  font-size: 12px;
  line-height: 1;
  text-align: left;
  white-space: nowrap;
}

.markdown-body .csv-data .blob-num {
  padding: 10px 8px 9px;
  text-align: right;
  border: 0;
}

.markdown-body .csv-data tr {
  border-top: 0;
}

.markdown-body .csv-data th {
  font-weight: var(--base-text-weight-semibold, 600);
  background: var(--bgColor-muted);
  border-top: 0;
}

.markdown-body [data-footnote-ref]::before {
  content: "[";
}

.markdown-body [data-footnote-ref]::after {
  content: "]";
}

.markdown-body .footnotes {
  font-size: 12px;
  color: var(--fgColor-muted);
  border-top: 1px solid var(--borderColor-default);
}

.markdown-body .footnotes ol {
  padding-left: 16px;
}

.markdown-body .footnotes ol ul {
  display: inline-block;
  padding-left: 16px;
  margin-top: 16px;
}

.markdown-body .footnotes li {
  position: relative;
}

.markdown-body .footnotes li:target::before {
  position: absolute;
  top: -8px;
  right: -8px;
  bottom: -8px;
  left: -24px;
  pointer-events: none;
  content: "";
  border: 2px solid var(--borderColor-accent-emphasis);
  border-radius: 6px;
}

.markdown-body .footnotes li:target {
  color: var(--fgColor-default);
}

.markdown-body .footnotes .data-footnote-backref g-emoji {
  font-family: monospace;
}

.markdown-body .pl-c {
  color: var(--color-prettylights-syntax-comment);
}

.markdown-body .pl-c1,
.markdown-body .pl-s .pl-v {
  color: var(--color-prettylights-syntax-constant);
}

.markdown-body .pl-e,
.markdown-body .pl-en {
  color: var(--color-prettylights-syntax-entity);
}

.markdown-body .pl-smi,
.markdown-body .pl-s .pl-s1 {
  color: var(--color-prettylights-syntax-storage-modifier-import);
}

.markdown-body .pl-ent {
  color: var(--color-prettylights-syntax-entity-tag);
}

.markdown-body .pl-k {
  color: var(--color-prettylights-syntax-keyword);
}

.markdown-body .pl-s,
.markdown-body .pl-pds,
.markdown-body .pl-s .pl-pse .pl-s1,
.markdown-body .pl-sr,
.markdown-body .pl-sr .pl-cce,
.markdown-body .pl-sr .pl-sre,
.markdown-body .pl-sr .pl-sra {
  color: var(--color-prettylights-syntax-string);
}

.markdown-body .pl-v,
.markdown-body .pl-smw {
  color: var(--color-prettylights-syntax-variable);
}

.markdown-body .pl-bu {
  color: var(--color-prettylights-syntax-brackethighlighter-unmatched);
}

.markdown-body .pl-ii {
  color: var(--color-prettylights-syntax-invalid-illegal-text);
  background-color: var(--color-prettylights-syntax-invalid-illegal-bg);
}

.markdown-body .pl-c2 {
  color: var(--color-prettylights-syntax-carriage-return-text);
  background-color: var(--color-prettylights-syntax-carriage-return-bg);
}

.markdown-body .pl-sr .pl-cce {
  font-weight: bold;
  color: var(--color-prettylights-syntax-string-regexp);
}

.markdown-body .pl-ml {
  color: var(--color-prettylights-syntax-markup-list);
}

.markdown-body .pl-mh,
.markdown-body .pl-mh .pl-en,
.markdown-body .pl-ms {
  font-weight: bold;
  color: var(--color-prettylights-syntax-markup-heading);
}

.markdown-body .pl-mi {
  font-style: italic;
  color: var(--color-prettylights-syntax-markup-italic);
}

.markdown-body .pl-mb {
  font-weight: bold;
  color: var(--color-prettylights-syntax-markup-bold);
}

.markdown-body .pl-md {
  color: var(--color-prettylights-syntax-markup-deleted-text);
  background-color: var(--color-prettylights-syntax-markup-deleted-bg);
}

.markdown-body .pl-mi1 {
  color: var(--color-prettylights-syntax-markup-inserted-text);
  background-color: var(--color-prettylights-syntax-markup-inserted-bg);
}

.markdown-body .pl-mc {
  color: var(--color-prettylights-syntax-markup-changed-text);
  background-color: var(--color-prettylights-syntax-markup-changed-bg);
}

.markdown-body .pl-mi2 {
  color: var(--color-prettylights-syntax-markup-ignored-text);
  background-color: var(--color-prettylights-syntax-markup-ignored-bg);
}

.markdown-body .pl-mdr {
  font-weight: bold;
  color: var(--color-prettylights-syntax-meta-diff-range);
}

.markdown-body .pl-ba {
  color: var(--color-prettylights-syntax-brackethighlighter-angle);
}

.markdown-body .pl-sg {
  color: var(--color-prettylights-syntax-sublimelinter-gutter-mark);
}

.markdown-body .pl-corl {
  text-decoration: underline;
  color: var(--color-prettylights-syntax-constant-other-reference-link);
}

.markdown-body [role=button]:focus:not(:focus-visible),
.markdown-body [role=tabpanel][tabindex="0"]:focus:not(:focus-visible),
.markdown-body button:focus:not(:focus-visible),
.markdown-body summary:focus:not(:focus-visible),
.markdown-body a:focus:not(:focus-visible) {
  outline: none;
  box-shadow: none;
}

.markdown-body [tabindex="0"]:focus:not(:focus-visible),
.markdown-body details-dialog:focus:not(:focus-visible) {
  outline: none;
}

.markdown-body g-emoji {
  display: inline-block;
  min-width: 1ch;
  font-family: "Apple Color Emoji","Segoe UI Emoji","Segoe UI Symbol";
  font-size: 1em;
  font-style: normal !important;
  font-weight: var(--base-text-weight-normal, 400);
  line-height: 1;
  vertical-align: -0.075em;
}

.markdown-body g-emoji img {
  width: 1em;
  height: 1em;
}

.markdown-body .task-list-item {
  list-style-type: none;
}

.markdown-body .task-list-item label {
  font-weight: var(--base-text-weight-normal, 400);
}

.markdown-body .task-list-item.enabled label {
  cursor: pointer;
}

.markdown-body .task-list-item+.task-list-item {
  margin-top: var(--base-size-4);
}

.markdown-body .task-list-item .handle {
  display: none;
}

.markdown-body .task-list-item-checkbox {
  margin: 0 .2em .25em -1.4em;
  vertical-align: middle;
}

.markdown-body .contains-task-list:dir(rtl) .task-list-item-checkbox {
  margin: 0 -1.6em .25em .2em;
}

.markdown-body .contains-task-list {
  position: relative;
}

.markdown-body .contains-task-list:hover .task-list-item-convert-container,
.markdown-body .contains-task-list:focus-within .task-list-item-convert-container {
  display: block;
  width: auto;
  height: 24px;
  overflow: visible;
  clip: auto;
}

.markdown-body ::-webkit-calendar-picker-indicator {
  filter: invert(50%);
}

.markdown-body .markdown-alert {
  padding: var(--base-size-8) var(--base-size-16);
  margin-bottom: var(--base-size-16);
  color: inherit;
  border-left: .25em solid var(--borderColor-default);
}

.markdown-body .markdown-alert>:first-child {
  margin-top: 0;
}

.markdown-body .markdown-alert>:last-child {
  margin-bottom: 0;
}

.markdown-body .markdown-alert .markdown-alert-title {
  display: flex;
  font-weight: var(--base-text-weight-medium, 500);
  align-items: center;
  line-height: 1;
}

.markdown-body .markdown-alert.markdown-alert-note {
  border-left-color: var(--borderColor-accent-emphasis);
}

.markdown-body .markdown-alert.markdown-alert-note .markdown-alert-title {
  color: var(--fgColor-accent);
}

.markdown-body .markdown-alert.markdown-alert-important {
  border-left-color: var(--borderColor-done-emphasis);
}

.markdown-body .markdown-alert.markdown-alert-important .markdown-alert-title {
  color: var(--fgColor-done);
}

.markdown-body .markdown-alert.markdown-alert-warning {
  border-left-color: var(--borderColor-attention-emphasis);
}

.markdown-body .markdown-alert.markdown-alert-warning .markdown-alert-title {
  color: var(--fgColor-attention);
}

.markdown-body .markdown-alert.markdown-alert-tip {
  border-left-color: var(--borderColor-success-emphasis);
}

.markdown-body .markdown-alert.markdown-alert-tip .markdown-alert-title {
  color: var(--fgColor-success);
}

.markdown-body .markdown-alert.markdown-alert-caution {
  border-left-color: var(--borderColor-danger-emphasis);
}

.markdown-body .markdown-alert.markdown-alert-caution .markdown-alert-title {
  color: var(--fgColor-danger);
}

.markdown-body>*:first-child>.heading-element:first-child {
  margin-top: 0 !important;
}


.cl-header-logo {
  width: 36px;
  height: 36px;
  object-fit: contain;
  border-radius: 4px;
}`
  const activeTriggerPosition = enable_trigger_relocation ? triggerPositionOverride : null;
  /*
   * A page with a small fixed layout width (Wix: width=320) is scaled up to
   * the screen. The root then becomes a frame over the visible screen that
   * undoes the scale (scaledPage.ts). A relocated trigger keeps its page
   * coordinates, so it keeps the unscaled layout.
   */
  const scaledPage = useScaledPage(!activeTriggerPosition);
  /*
   * The offsets stay in px of the page, also in the frame. Site owners set
   * them to clear host elements, such as a booking button, and those scale
   * with the page. Only the widget itself lays out at the screen size.
   */
  const pagePx = (value: number) => (scaledPage ? Math.round(value * scaledPage.scale * 100) / 100 : value);

  // Get position styles for the chat trigger based on chat_position prop
  const effectiveBottomOffset = pagePx(bottom_offset ?? 20);
  const effectiveTopOffset = pagePx(top_offset ?? 60);
  const effectiveLeftOffset = pagePx(left_offset ?? 20);
  const effectiveRightOffset = pagePx(right_offset ?? 20);
  const cornerTopOffset = pagePx(CORNER_TOP_OFFSET);

  // The trigger also clears the safe areas: the notch, the rounded corners
  // and the home indicator. They are 0 unless the page sets viewport-fit=cover.
  const cornerGap = (edge: ViewportEdge, offset: number) => safeAreaGap(edge, `${offset}px`);
  const getCornerStyle = (position = "bottom-right") => {
    switch(position) {
      case "top-left":
        return { top: cornerGap("top", cornerTopOffset), left: cornerGap("left", effectiveLeftOffset), bottom: "", right: "" };
      case "top-right":
        return { top: cornerGap("top", cornerTopOffset), right: cornerGap("right", effectiveRightOffset), bottom: "", left: "" };
      case "bottom-left":
        return { bottom: cornerGap("bottom", effectiveBottomOffset), left: cornerGap("left", effectiveLeftOffset), top: "", right: "" };
      case "bottom-right":
      default:
        return { bottom: cornerGap("bottom", effectiveBottomOffset), right: cornerGap("right", effectiveRightOffset), top: "", left: "" };
    }
  };

  // Get chat window offset based on position
  const getChatWindowOffset = (position = "bottom-right") => {
    switch(position) {
      case "top-left":
        return { top: "70px", left: `${effectiveLeftOffset}px`, bottom: "auto", right: "auto" };
      case "top-right":
        return { top: "70px", right: `${effectiveRightOffset}px`, bottom: "auto", left: "auto" };
      case "bottom-left":
        return { bottom: `${effectiveBottomOffset + 50}px`, left: `${effectiveLeftOffset}px`, top: "auto", right: "auto" };
      case "bottom-right":
      default:
        return { bottom: `${effectiveBottomOffset + 50}px`, right: `${effectiveRightOffset}px`, top: "auto", left: "auto" };
    }
  };
  
  const cornerPosition = chat_position || "bottom-right";
  const defaultTriggerStyle = getCornerStyle(cornerPosition);
  const triggerStyle = activeTriggerPosition
    ? {
        top: `${activeTriggerPosition.y}px`,
        left: `${activeTriggerPosition.x}px`,
        bottom: "",
        right: "",
      }
    : defaultTriggerStyle;
  const chatWindowStyle = getChatWindowOffset(cornerPosition);
  const anchorMetrics = useAnchorMetrics(Boolean(activeTriggerPosition), triggerRef);
  const anchoredChatWindowStyle = activeTriggerPosition
    ? getAnchoredChatWindowStyle(activeTriggerPosition, anchorMetrics, width, height)
    : undefined;
  const isLeftEdgePosition = activeTriggerPosition
    ? isTriggerOnLeftSide({ ...activeTriggerPosition, ...anchorMetrics.triggerSize }, anchorMetrics.viewport)
    : cornerPosition.endsWith("-left");
  const isTopEdgePosition = activeTriggerPosition
    ? activeTriggerPosition.y <= CLOSED_HINT_TOP_EDGE_THRESHOLD
    : cornerPosition.startsWith("top-");
  const shouldRenderClosedWidgetHint = !open && show_closed_widget_hint && Boolean(closed_widget_hint_text.trim());
  // The hint text must read on the hint's colour, for example white on a
  // light green (3.5:1). The guard keeps colours that read (controlColors.ts).
  const hintColors = useMemo(() => guardHintColors(closed_widget_hint_background_color, closed_widget_hint_text_color),
    [closed_widget_hint_background_color, closed_widget_hint_text_color]);
  const hintBackground = hintColors.background || closed_widget_hint_background_color;
  const hintText = hintColors.text || closed_widget_hint_text_color;
  // A consent dialog or another modal dialog of the page stays above the
  // widget, so a visitor can answer it (pageDialogs.ts). While one covers the
  // whole trigger, the trigger leaves the tab order: Tab would reach a
  // launcher that the visitor cannot see (WCAG 2.4.11).
  const { zIndex: blockingDialogZIndex, covers: dialogCoversTrigger } = usePageDialogs(triggerRef);
  // The open window goes to the browser's top layer (a manual popover), above
  // every z-index of the page. An accessibility button at 2147483647 that the
  // page adds after the widget (Eyeable on Swarovski) covered the window. Not
  // while a consent dialog is visible: it stays above the widget. Not in a
  // scaled page frame: the top layer would leave the frame's scale. Browsers
  // without popovers keep the widget's z-index.
  const windowLayerRef = useRef<HTMLDivElement>(null);
  const windowOnTopLayer = open && blockingDialogZIndex === null && !scaledPage;
  useLayoutEffect(() => {
    const layer = windowLayerRef.current;
    // The popover attribute is set exactly while the layer is shown.
    if (!layer || typeof layer.showPopover !== "function" || windowOnTopLayer === layer.hasAttribute("popover")) return;
    try {
      if (windowOnTopLayer) {
        layer.setAttribute("popover", "manual");
        layer.showPopover();
      } else {
        layer.hidePopover();
        layer.removeAttribute("popover");
      }
    } catch {
      // Not shown, for example a detached element: the window keeps the
      // widget's z-index. A popover that is not shown would be hidden.
      layer.removeAttribute("popover");
    }
  }, [windowOnTopLayer]);
  const isRelocated = Boolean(activeTriggerPosition);

  /*
   * On a host page wider than the screen, Chrome on Android makes the layout
   * viewport larger than the screen, so the corner of the root can be
   * outside the screen (#77). Move the trigger and its hint to the same
   * corner of the visible part of the page. Do this only on such pages and
   * while the window is open. On other pages, the closed trigger stays behind
   * the on-screen keyboard, as before, and cannot cover a host form field.
   * A translate on the anchor restyles only the anchor. Relocated triggers
   * keep their x and y. A hidden root (for example a phone-only embed on a
   * desktop) has no box to measure, so it gets no translate until host CSS
   * shows it. This runs before the closed hint layout effect, so the hint
   * measures the moved trigger.
   */
  useLayoutEffect(() => {
    const root = widgetRootRef.current;
    const anchor = triggerAnchorRef.current;
    // The scaled page frame is already on the visible screen.
    if (!root || !anchor || isRelocated || scaledPage) return;

    const propOffsets = {
      top: CORNER_TOP_OFFSET,
      right: effectiveRightOffset,
      bottom: effectiveBottomOffset,
      left: effectiveLeftOffset,
    };
    let screen: VisualViewportBox | null = null;
    const update = () => {
      let transform = "";
      const box = root.getBoundingClientRect();
      const shown = box.width > 0 || box.height > 0;
      if (screen && shown && (open || document.documentElement.scrollWidth > screen.width + 1)) {
        // The resolved insets include the safe areas (getCornerStyle).
        const offsets = readCornerOffsets(root, propOffsets);
        const { x, y } = getVisibleCornerShift(box, screen, cornerPosition, offsets);
        if (Math.abs(x) >= 0.5 || Math.abs(y) >= 0.5) transform = `translate(${x}px, ${y}px)`;
      }
      if (anchor.style.transform !== transform) anchor.style.transform = transform;
    };
    const stop = subscribeVisualViewport((box) => {
      screen = box;
      update();
    });
    // The root gets a box when host CSS shows a hidden embed. No viewport event fires then.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(root);
    return () => {
      stop();
      observer?.disconnect();
      anchor.style.transform = "";
    };
  }, [open, isRelocated, scaledPage, cornerPosition, effectiveRightOffset, effectiveBottomOffset, effectiveLeftOffset]);

  // Keep the scaled page frame on the visible screen, also above the on-screen keyboard.
  const pageScale = scaledPage?.scale;
  useLayoutEffect(() => {
    const root = widgetRootRef.current;
    if (!root || !pageScale) return;
    return trackScaledFrame(root, pageScale, open);
  }, [pageScale, open]);

  /*
   * The open window can cover the whole trigger: a short screen (a desktop
   * at 400 % zoom), the on-screen keyboard on a phone, or a trigger that the
   * site raised above the window (windowCover.ts). The trigger then leaves
   * the tab order, as under a page dialog: Tab would reach a launcher that
   * the visitor cannot see (WCAG 2.4.11). The window header shows its close
   * button instead. A site can move the trigger without a resize
   * (setTriggerPosition), so its insets go into the check. This runs after
   * the layout effects above, so the check sees the moved trigger.
   */
  const windowCoversTrigger = useWindowCoversTrigger(
    open,
    windowLayerRef,
    triggerRef,
    `${triggerStyle.top} ${triggerStyle.left} ${triggerStyle.bottom} ${triggerStyle.right}`,
  );
  // In the render that closes the chat, the trigger is back in the tab
  // order: the window gives the focus back to it in that render's effects.
  const triggerOutOfTabOrder = dialogCoversTrigger || (open && windowCoversTrigger);

  const getClosedHintPositionClass = () => {
    switch (closed_widget_hint_position) {
      case "top":
        if (isTopEdgePosition) {
          return isLeftEdgePosition ? "cl-hint-bottom-left" : "cl-hint-bottom";
        }
        return isLeftEdgePosition ? "cl-hint-top-left" : "cl-hint-top";
      case "bottom":
        return isLeftEdgePosition ? "cl-hint-bottom-left" : "cl-hint-bottom";
      case "left":
      default:
        return isLeftEdgePosition ? "cl-hint-right" : "cl-hint-left";
    }
  };
  const preferredClosedHintPositionClass = getClosedHintPositionClass();

  useLayoutEffect(() => {
    const hint = closedWidgetHintRef.current;
    const trigger = triggerRef.current;
    if (!shouldRenderClosedWidgetHint || !hint || !trigger) return;

    let frame: number | undefined;
    const updateLayout = () => {
      frame = undefined;
      const next = layoutClosedWidgetHint(hint, trigger, preferredClosedHintPositionClass);
      if (next) {
        setClosedHintLayout((previous) =>
          previous?.positionClass === next.positionClass
            ? previous
            : next
        );
      }
    };
    const scheduleLayout = () => {
      if (frame === undefined) frame = window.requestAnimationFrame(updateLayout);
    };
    updateLayout();

    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(scheduleLayout);
    observer?.observe(hint);
    observer?.observe(trigger);
    if (hint.parentElement) observer?.observe(hint.parentElement);
    window.addEventListener("resize", scheduleLayout);
    window.visualViewport?.addEventListener("resize", scheduleLayout);
    window.visualViewport?.addEventListener("scroll", scheduleLayout);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", scheduleLayout);
      window.visualViewport?.removeEventListener("resize", scheduleLayout);
      window.visualViewport?.removeEventListener("scroll", scheduleLayout);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [
    shouldRenderClosedWidgetHint,
    showClosedWidgetHint,
    closed_widget_hint_text,
    preferredClosedHintPositionClass,
    triggerStyle.top,
    triggerStyle.left,
    triggerStyle.bottom,
    triggerStyle.right,
    scaledPage,
  ]);

  // Create style objects from simple color props if provided
  const chatTriggerStyleFromProps = button_color || button_text_color ? {
    ...(chat_trigger_style || {}),
    ...(button_color ? { backgroundColor: `${button_color}` } : {}),
    ...(button_text_color ? { color: `${button_text_color}` } : {})
  } : chat_trigger_style;

  const chatWindowStyleFromProps = background_color ? {
    ...(chat_window_style || {}),
    backgroundColor: `${background_color}`
  } : chat_window_style;

  const botMessageStyleFromProps = bot_message_color || bot_message_text_color ? {
    ...(bot_message_style || {}),
    ...(bot_message_color ? { backgroundColor: `${bot_message_color}` } : {}),
    ...(bot_message_text_color ? { color: `${bot_message_text_color}` } : {})
  } : bot_message_style;

  const userMessageStyleFromProps = user_message_color || user_message_text_color ? {
    ...(user_message_style || {}),
    ...(user_message_color ? { backgroundColor: `${user_message_color}` } : {}),
    ...(user_message_text_color ? { color: `${user_message_text_color}` } : {})
  } : user_message_style;

  // Always use the specified theme - custom colors will be applied as inline style overrides
  const effectiveTheme: "default" | "dark" | "ocean" | "aurora" | "punku-ai-bookingkit" | "swarovski" = theme || "default";

  return (
    <div
      ref={widgetRootRef}
      className="cl-widget-root"
      style={{
        ...(scaledPage
          ? getScaledFrameStyle(scaledPage)
          : { position: "fixed", ...triggerStyle, transform: "none" }),
        // The root is a stacking context. This one value places the whole
        // widget against the host page. Inner layers stack only inside it.
        zIndex: belowBlockingDialog(activeTriggerPosition?.zIndex ?? getZIndex(z_index), blockingDialogZIndex)
      }}
    >
      <style dangerouslySetInnerHTML={{ __html: styles + markdownBody }}></style>
      <div
        ref={triggerAnchorRef}
        // In the scaled page frame, the trigger takes the corner of the frame.
        style={scaledPage ? { position: "absolute", ...triggerStyle, pointerEvents: "auto" } : { position: "relative" }}
      >
        {shouldRenderClosedWidgetHint && (
          <div
            ref={closedWidgetHintRef}
            className={`cl-closed-widget-hint ${closedHintLayout?.positionClass ?? preferredClosedHintPositionClass} ${showClosedWidgetHint ? "cl-visible" : ""}`}
            aria-hidden={!showClosedWidgetHint}
            style={{
              ...(hintBackground ? { ["--cl-closed-hint-bg" as any]: hintBackground } : {}),
              ...(hintBackground ? { backgroundColor: hintBackground } : {}),
              ...(hintText ? { color: hintText } : {}),
            }}
          >
            <div className="cl-closed-widget-hint-text">{closed_widget_hint_text}</div>
            <span className="cl-closed-widget-hint-arrow" />
          </div>
        )}
        <ChatTrigger
          style={chatTriggerStyleFromProps}
          open={open}
          setOpen={toggleFromLauncher}
          triggerRef={triggerRef}
          buttonColor={button_color}
          buttonTextColor={button_text_color}
          theme={effectiveTheme}
          triggerIcon={trigger_icon}
          openLabel={(translations[currentLanguage] || translations.en).triggerOpen}
          closeLabel={(translations[currentLanguage] || translations.en).triggerClose}
          lang={currentLanguage}
          // Under a page dialog or the open window, Tab skips the launcher. A
          // tap still reaches it: inert blocked the taps too, and the dialog
          // check runs once a second, so a launcher whose dialog had just
          // gone took no taps for up to a second.
          tabIndex={triggerOutOfTabOrder ? -1 : undefined}
        />
      </div>
      <div
        ref={windowLayerRef}
        className="cl-window-layer"
        style={{
          position: "fixed",
          ...(anchoredChatWindowStyle || chatWindowStyle),
          zIndex: anchoredChatWindowStyle?.zIndex ?? 9999,
          ...(scaledPage ? { pointerEvents: "auto" } : {}),
        }}
      >
        <ChatWindow
          api_key={api_key}
          publishable_key={publishable_key}
          cookieless={cookieless}
          hostUrl={host_url}
          flowId={flow_id}
          messages={messages}
          updateLastMessage={updateLastMessage}
          open={open}
          onClose={() => setOpen(false)}
          onCheckout={openCheckout}
          triggerRef={triggerRef}
          addMessage={addMessage}
          removeLastMessage={removeLastMessage}
          output_type={output_type}
          input_type={input_type}
          output_component={output_component}
          bot_message_style={botMessageStyleFromProps}
          user_message_style={userMessageStyleFromProps}
          chat_window_style={chatWindowStyleFromProps}
          mobile_chat_window_style={mobile_chat_window_style}
          send_icon_style={send_icon_style}
          error_message_style={error_message_style}
          placeholder_sending={placeholder_sending}
          loading_messages={loading_messages}
          ai_notice_text={ai_notice_text}
          unavailable_contact_email={unavailable_contact_email}
          show_ai_notice={show_ai_notice}
          checkout_card_venue={checkout_card_venue}
          send_button_style={send_button_style}
          online={online}
          online_message={online_message}
          branding={branding}
          offline_message={offline_message}
          window_title={window_title}
          placeholder={placeholder}
          input_style={input_style}
          input_container_style={input_container_style}
          position={cornerPosition}
          width={width}
          height={height}
          tweaks={tweaks}
          sessionId={sessionId}
          additional_headers={additional_headers}
          theme={effectiveTheme}
          welcome_message={welcome_message}
          suggestions={suggestions}
          show_feedback={show_feedback}
          header_icon={headerIcon}
          onHeaderIconError={onHeaderIconError}
          header_icon_name={header_icon_name}
          button_color={button_color}
          button_text_color={button_text_color}
          background_color={background_color}
          bot_message_color={bot_message_color}
          user_message_color={user_message_color}
          bot_message_text_color={bot_message_text_color}
          user_message_text_color={user_message_text_color}
          enable_streaming={true}
          onStartNewSession={startNewSession}
          onSessionValidate={validateSession}
          isRefreshingSession={isRefreshingSession}
          language={currentLanguage}
          link_color={link_color}
          show_close_button_on_desktop={show_close_button_on_desktop}
          bottom_offset={effectiveBottomOffset}
          top_offset={effectiveTopOffset}
          left_offset={effectiveLeftOffset}
          right_offset={effectiveRightOffset}
          positionOverrideStyle={anchoredChatWindowStyle}
          scaledPage={scaledPage}
          programmaticMessage={programmaticMessage}
          onProgrammaticMessageHandled={handleProgrammaticMessageHandled}
          widget_id={widget_id}
          on_client_error={on_client_error}
          client_error_report_url={client_error_report_url}
          enable_client_error_reporting={enable_client_error_reporting}
          dismissDialogRef={dismissWindowDialogRef}
          openerRef={openerRef}
          openedByVisitorRef={openedByVisitorRef}
          coversTrigger={windowCoversTrigger}
        />
      </div>
      <BookingkitCheckoutModal url={checkoutUrl} returnFocusTo={checkout?.opener} onClose={closeCheckout} language={currentLanguage} scaledPage={scaledPage} />
    </div>
  );
}
