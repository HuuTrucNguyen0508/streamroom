// What this device can do, for the few places where a phone needs a different control.

/** Phones and tablets have no screen capture in the browser, so there's nothing to share from them. */
export function canShareScreen(): boolean {
  return typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

/**
 * Touch devices hand an invite to the system share sheet (Messages, WhatsApp...). A desktop copies it
 * instead: the Windows and macOS share dialogs are a detour from pasting into a chat that's already open.
 */
export function usesShareSheet(): boolean {
  return typeof navigator.share === "function" && typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

/** Open the share sheet. False when it isn't available or failed, so the caller copies the link instead. */
export async function shareLink(url: string): Promise<"shared" | "cancelled" | "failed"> {
  try {
    await navigator.share({ title: "Streamroom", url });
    return "shared";
  } catch (err) {
    return err instanceof DOMException && err.name === "AbortError" ? "cancelled" : "failed";
  }
}
