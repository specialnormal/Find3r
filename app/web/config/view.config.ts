/**
 * Marks a drag that started in this very window, as opposed to files from the desktop. Another window of Find3r has
 * another mark, because only the window where a drag started knows what is dragged.
 */
export const DragType = `application/x-find3r-${Math.random().toString(36).slice(2)}`

/** What a drag may do. The browser shows it at the pointer: Option turns a move into a copy. */
export const DragEffect = "copyMove"
