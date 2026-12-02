/** A test gives an array and reads it back, so nothing captures stdout. */
export type LineSink = (line: string) => void;

/** Both words, because English does not build the plural from the singular. */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
