import { ProviderId } from '../models';

/**
 * The user's order of services. The saved list may be partial or contain services that are not
 * connected right now; those keep their slot so relinking puts them back where they were.
 */
export const ProviderOrder = {
  /** The default order: Claude, ChatGPT, Cursor, Google AI. */
  defaultOrder: [
    ProviderId.Claude,
    ProviderId.ChatGpt,
    ProviderId.Cursor,
    ProviderId.Google,
  ] as readonly ProviderId[],

  /**
   * known ordered by saved: saved entries first (unknown or duplicate ones dropped),
   * then any services the saved list doesn't mention, in default order.
   */
  resolve(saved: readonly ProviderId[], known: readonly ProviderId[]): ProviderId[] {
    const knownSet = new Set(known);
    const seen = new Set<ProviderId>();
    const order: ProviderId[] = [];

    for (const id of saved) {
      if (knownSet.has(id) && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
    for (const id of [...ProviderOrder.defaultOrder, ...known]) {
      if (knownSet.has(id) && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
    return order;
  },

  /**
   * Moves id to position visibleIndex among the visible services (the connected ones on screen),
   * leaving hidden services in their slots. Returns the new full order.
   */
  move(
    order: readonly ProviderId[],
    visible: readonly ProviderId[],
    id: ProviderId,
    visibleIndex: number,
  ): ProviderId[] {
    const result = order.filter((p) => p !== id);
    const others = visible.filter((p) => p !== id);
    const clamped = Math.min(others.length, Math.max(0, visibleIndex));

    if (clamped < others.length) {
      result.splice(result.indexOf(others[clamped]), 0, id);
    } else if (others.length > 0) {
      result.splice(result.indexOf(others[others.length - 1]) + 1, 0, id);
    } else {
      result.push(id);
    }

    return result;
  },
};
