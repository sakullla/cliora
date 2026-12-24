export type ProfileGroupId = 'current' | 'subscription' | 'other' | 'added';
type Placed = { id: string; group: ProfileGroupId };

export type ProfilePlacement = {
  /** The configuration that led the list when this visit began. */
  pinned: string | undefined;
  rows: Placed[];
  labelled: boolean;
  /** The list was long enough for a search when the visit began. */
  long: boolean;
  /** The state of the scope, or why nothing can be written, had to be told above the rows then. */
  strip: boolean;
  locked: boolean;
};

const order: ProfileGroupId[] = ['current', 'subscription', 'other'];

/**
 * Where each configuration stands for one visit to the list. The one in use leads when the visit
 * begins; using another only moves the mark. Until the list is touched, late readings may still sort
 * the rest into groups. After that no row changes place: a deleted one leaves, a new one goes last.
 * What stands above the rows is decided once as well, whatever becomes of it later.
 */
export function placeProfiles(previous: ProfilePlacement | null, { ids, pinned, subscribed, touched, longFrom, strip, locked }: {
  ids: string[];
  pinned: string | undefined;
  subscribed: (id: string) => boolean;
  touched: boolean;
  longFrom: number;
  strip: boolean;
  locked: boolean;
}): ProfilePlacement {
  const present = new Set(ids);
  const kept = previous?.rows.filter(row => present.has(row.id)) ?? [];
  if (previous && touched && kept.length) {
    const known = new Set(kept.map(row => row.id));
    return { ...previous, rows: [...kept, ...ids.filter(id => !known.has(id)).map((id): Placed => ({ id, group: 'added' }))] };
  }
  const lead = kept.length ? previous!.pinned : pinned;
  const rows = ids.map((id): Placed => ({ id, group: id === lead ? 'current' : subscribed(id) ? 'subscription' : 'other' }))
    .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
  return { pinned: lead, rows, labelled: new Set(rows.map(row => row.group)).size > 1, long: previous?.long ?? ids.length > longFrom, strip: previous?.strip ?? strip, locked: previous?.locked ?? locked };
}
