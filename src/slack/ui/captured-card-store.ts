import { cardSetSettled, cardSettlementsOf } from './card-set.ts';
import type { CardSettlements, UiSurfaceRecord } from './surface.ts';
import type { UiSurfaceRpcRequest, UiSurfaceRpcResponse } from './surface-store.ts';

/**
 * A practice run's card sets, held in memory for its one turn: what
 * update_card finds and settles there, in place of the Slack state store a
 * real run writes. Every change is written to the run's data
 * (captured-surfaces.ts), so settlement carries the sets, with their
 * outcomes, to the next turn. Loaded at update_card's first call.
 */

export class CapturedCardStore {
  private surfaces: UiSurfaceRecord[];

  constructor(
    captured: readonly UiSurfaceRecord[],
    /** Receives the whole list after each change. */
    private readonly write: (surfaces: UiSurfaceRecord[]) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.surfaces = [...captured];
  }

  hasCards(): boolean {
    return this.surfaces.some(({ spec }) => spec.kind === 'cards');
  }

  async executeUiSurface(request: UiSurfaceRpcRequest): Promise<UiSurfaceRpcResponse> {
    switch (request.kind) {
      case 'get_surface':
        return { kind: 'surface', surface: this.surfaces.find(({ id }) => id === request.id) ?? null };
      case 'find_card_set':
        return {
          kind: 'surface',
          surface: this.surfaces.find(({ id, spec, agentId }) => spec.kind === 'cards' && id.startsWith(request.ref) && agentId === request.scope.agentId) ?? null,
        };
      case 'set_card_outcome':
        return { kind: 'surface', surface: this.setCardOutcome(request.id, request.card, request.outcome) };
      case 'bind_surface_message':
        // A practice run's answer is no Slack message: nothing to bind, nothing to keep.
        return { kind: 'surface', surface: this.surfaces.find(({ id }) => id === request.id) ?? null };
      default:
        return { kind: 'surface', surface: null };
    }
  }

  /** As the store's setCardOutcome: an outcome settles the card, and a later one replaces it. */
  private setCardOutcome(id: string, card: number, outcome: NonNullable<CardSettlements[number]>['outcome']): UiSurfaceRecord | null {
    const at = this.surfaces.findIndex((surface) => surface.id === id);
    const record = this.surfaces[at];
    const spec = record?.spec;
    if (!record || spec?.kind !== 'cards' || !outcome || (record.status !== 'open' && record.status !== 'resolved') ||
        !Number.isInteger(card) || card < 0 || card >= spec.cards.cards.length) {
      return null;
    }
    const settlements = cardSettlementsOf(record);
    const next: CardSettlements = { ...settlements, [card]: { ...settlements[card], outcome } };
    const updated: UiSurfaceRecord = {
      ...record,
      cardSettlements: next,
      status: record.status === 'resolved' || cardSetSettled(spec.cards, next) ? 'resolved' : 'open',
      updatedAt: this.now(),
    };
    this.surfaces = this.surfaces.map((surface, index) => (index === at ? updated : surface));
    this.write(this.surfaces);
    return updated;
  }
}
