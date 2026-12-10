/** A key pressed while typing belongs to the text field, not to the call's shortcuts. */
export const typingIn = (t: EventTarget | null): boolean =>
  typeof HTMLElement !== "undefined" &&
  (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || (t instanceof HTMLElement && t.isContentEditable));

/** Ctrl+Z, or Cmd+Z on a Mac, outside a text field. With Shift or Alt it's another shortcut (redo). */
export function isUndoKey(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "isComposing">, typing: boolean): boolean {
  return e.key.toLowerCase() === "z" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && !e.isComposing && !typing;
}
