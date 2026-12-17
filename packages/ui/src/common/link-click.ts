type ClickModifiers = Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "button">;

/** False for a click the browser should handle itself: new tab, new window, or a non-primary button. */
export const isPlainLeftClick = (e: ClickModifiers): boolean => !(e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0);
