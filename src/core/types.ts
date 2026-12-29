export type StatId = 'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe';
export const STATS: StatId[] = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
export type Spread = Record<StatId, number>;

/** One registered Pokémon. Names are Showdown's canonical names. */
export interface PSet {
  species: string;
  item: string;
  ability: string;
  moves: string[];
  nature: string;
  /** Stat Points in Champions formats, EVs elsewhere. */
  points: Spread;
  ivs?: Spread;
  level: number;
  name?: string;
  gender?: string;
  tera?: string;
}
export type Team = PSet[];

export type LockField = 'species' | 'item' | 'ability' | 'moves' | 'nature' | 'points';

/** Locks live beside the set, never inside it. */
export interface SetLock {
  species: boolean;
  item: boolean;
  ability: boolean;
  nature: boolean;
  points: boolean;
  /** Move names that must stay in the set. */
  moves: string[];
}

export interface Constraints {
  /** One per slot of the original team. */
  locks: SetLock[];
  /** Species that must be on the team somewhere (besides locked slots). */
  mustInclude: string[];
  /** At least one of these must be on the team, for every group. */
  anyOf: string[][];
  mustNotInclude: string[];
  bannedItems: string[];
  /** Most slots a candidate may replace relative to the original; null = no limit. */
  maxReplaced: number | null;
}

export type OpponentCategory = 'meta' | 'tournament' | 'ai' | 'adversarial' | 'offmeta' | 'random';
export const CATEGORIES: OpponentCategory[] = ['meta', 'tournament', 'ai', 'adversarial', 'offmeta', 'random'];
