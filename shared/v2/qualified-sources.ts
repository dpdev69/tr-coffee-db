/** Reviewed complete snapshots and pagination/SKU coverage, 2026-09-26 UTC.
 * Evidence: docs/free-catalog-refresh.md; caffe-di-toee reviewed 2026-10-05, coffee-sapiens, lot-coffee and mayard
 * after the 2026-10-05 attribute fixes, see docs/data-quality.md; vitus, clean-cup, fam-coffee, ultra-coffee and
 * zumrut-karaca reviewed 2026-12-02.
 * A configured adapter alone does not qualify a source for scheduled ingestion.
 */
export const QUALIFIED_SOURCE_SLUGS = Object.freeze([
  'petra', 'montag', 'aroasting-lab', 'coach-coffee', 'coffeenutz',
  'nok-coffee', 'boxx', 'kimma', 'cup-of-joy', 'baristocrat',
  'daphne', 'parsa', 'poka', 'molecule',
  'homestead', 'null-coffee', 'old-java', 'coffee-friendzone', 'coffeemamma', 'sezy', 'williams',
  'paper', 'story', 'spada', 'gourme', 'hound', 'kernel', 'orkun-ustel', 'calibre', 'a4-kahve', 'tetra-n',
  'probador', 'coffee-department', 'coffeerem', 'kronotrop', 'milestones', 'kafeinkultur', 'ordinarius',
  'caffe-di-toee', 'coffee-sapiens', 'lot-coffee', 'mayard', 'vitus',
  'clean-cup', 'fam-coffee', 'ultra-coffee', 'zumrut-karaca',
] as const);

export function isQualifiedSource(slug: string): boolean {
  return QUALIFIED_SOURCE_SLUGS.some(qualified => qualified === slug);
}
