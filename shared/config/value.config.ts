/** The union of a constant object's values. Every enum type in the project derives from its constant with this. */
export type ValueOf<T> = T[keyof T]
