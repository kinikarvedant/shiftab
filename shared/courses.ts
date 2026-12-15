// Courses: when a menu category's dishes start cooking. Later courses wait on hold until front of house tells the
// kitchen the table is ready, so mains and desserts go out fresh instead of sitting under the lamps.

/** Indexed by Category.course (1-3). */
export const COURSE_WHEN = ['', 'Straight away', 'When the table is ready for mains', 'When the table is ready for dessert'];
export const COURSE_CALL = ['', 'Send now', 'Ready for mains', 'Ready for dessert'];
export const COURSE_NAME = ['', 'now', 'mains', 'dessert'];

/**
 * What Send does with each unsent line: a later course is held while an earlier course on the order is still to
 * come from the kitchen (unsent, cooking or held). So starters + mains sent together hold the mains, but a dessert
 * ordered after the mains came out goes straight to the kitchen.
 */
export function planSend<L extends { status: string; voided: boolean }>(lines: L[], course: (l: L) => number, kitchen: (l: L) => boolean) {
  const coming = lines.filter((l) => !l.voided && kitchen(l) && (l.status === 'new' || l.status === 'sent' || l.status === 'held')).map(course);
  return lines.filter((l) => l.status === 'new' && !l.voided).map((line) => ({ line, hold: kitchen(line) && coming.some((c) => c < course(line)) }));
}
