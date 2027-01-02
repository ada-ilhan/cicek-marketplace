/** The category display order: a whole number from 0 to 10000 (the bounds the form fields already advertise). */
export function parseSortOrder(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return parsed <= 10_000 ? parsed : null;
}
