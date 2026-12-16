// Money is always integer cents inside the engine. Convert only at the edges.

export const toCents = (dollars: number | string): number => Math.round(Number(dollars) * 100);
export const toDollars = (cents: number): number => Math.round(cents) / 100;
export const fmt = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

/** Round half away from zero to whole cents. */
export const roundCents = (x: number): number => Math.sign(x) * Math.round(Math.abs(x));

/** cents * pct / 100, rounded to cents. */
export const pctOf = (cents: number, pct: number): number => roundCents((cents * pct) / 100);
