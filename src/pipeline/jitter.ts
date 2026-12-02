/**
 * Two callers told the same wait act at the same instant. A little of this on
 * each wait puts them in a line instead.
 */
export interface Jitter {
  msUpTo(ceilingMs: number): number;
}

export const systemJitter: Jitter = {
  msUpTo: (ceilingMs) => Math.floor(Math.random() * ceilingMs),
};
