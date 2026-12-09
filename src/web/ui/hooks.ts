import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Call, CallView } from "../rtc/call.ts";

export function useCallView(call: Call): CallView {
  const [view, setView] = useState(call.view);
  useEffect(() => {
    setView(call.view);
    return call.subscribe(setView);
  }, [call]);
  return view;
}

/** Drive a CSS custom property from a per-frame reading, without re-rendering. */
export function useLevel<T extends HTMLElement>(read: () => number, property = "--level") {
  const ref = useRef<T>(null);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      ref.current?.style.setProperty(property, readRef.current().toFixed(3));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [property]);
  return ref;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0]!, parts[parts.length - 1]!].map((p) => Array.from(p)[0]) : Array.from(parts[0] ?? "?").slice(0, 2);
  return letters.join("").toUpperCase();
}

/**
 * A side panel (chat or board) covers the screen on a phone. It follows the visual viewport there, so
 * the on-screen keyboard doesn't hide its bottom. Returns whether it's in phone layout.
 */
export function useSidePanelFit(panelRef: RefObject<HTMLElement | null>): boolean {
  const [mobile, setMobile] = useState(() => matchMedia("(max-width: 900px)").matches);
  useEffect(() => {
    const viewport = window.visualViewport;
    const update = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const narrow = matchMedia("(max-width: 900px)").matches;
      setMobile(narrow);
      if (narrow && viewport) {
        if (Math.abs(viewport.scale - 1) > 0.01) return;
        panel.style.height = `${viewport.height}px`;
        panel.style.top = `${viewport.offsetTop}px`;
      } else { panel.style.height = ""; panel.style.top = ""; }
    };
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  return mobile;
}

/**
 * Keep the screen on for the whole call: a phone that dims and locks mid-call cuts friends' sound and
 * freezes the share. The browser drops the lock whenever the tab is hidden, so it's taken again on return.
 * Refusals (battery saver, an unsupported browser) leave the screen to its usual timeout.
 */
export function useWakeLock(): void {
  useEffect(() => {
    if (!("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let asking = false;
    /** The tab came back while a request was out: if that one fails, ask again for this return. */
    let again = false;
    let alive = true;
    const take = () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      if (asking) { again = true; return; }
      asking = true;
      again = false;
      navigator.wakeLock.request("screen").then((l) => {
        if (alive) lock = l;
        else void l.release().catch(() => undefined);
      }, () => undefined).finally(() => {
        asking = false;
        if (alive && again) take();
      });
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", take);
      void lock?.release().catch(() => undefined);
    };
  }, []);
}
