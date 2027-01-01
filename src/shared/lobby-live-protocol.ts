/**
 * Wire contract of the opt-in private live lobby host (#380). Types and
 * constants only, so the browser page and the Node host share one definition
 * without the page importing any server code.
 *
 * Nothing here carries the authoritative `GameState`, a command stream, the
 * resolved map seed or another seat's credential: a browser receives the
 * sanitized lobby broadcast, after launch only its own seat's fog-scoped
 * observation, and — out of band — the chat lines its seat may see (#318).
 */
import type { SimulationObservation } from '../sim/observe';
import type { PlayerObservation } from '../protocol/types';
import type { Command } from '../sim/types';
import type { RosterRules } from './army-roster';
import type { LobbyControlAction } from './lobby';
import type { LobbyRoomSnapshot } from './lobby-room';
import type { ChatAudience, ChatWire } from './chat';

/** The only upgrade path. It takes no query string: credentials travel in the
 * first message, never in a URL a proxy or log could keep. */
export const LOBBY_LIVE_PATH = '/__lobby-live/socket';
/** Close code: the same credential opened this seat on another socket. */
export const LOBBY_LIVE_REPLACED = 4001;
/** Close code: the socket broke the contract or presented nothing valid. */
export const LOBBY_LIVE_REFUSED = 4003;

export type LiveClientMessage =
  /** Host session, or a guest reclaiming their seat with a reconnect token. */
  | { type: 'hello'; room: string; as: 'host' | 'guest'; token: string }
  /** Fresh guest admission with the room invitation. Lobby phase only. */
  | { type: 'hello'; room: string; as: 'guest'; invite: string }
  | { type: 'lobby'; action: LobbyControlAction }
  | { type: 'command'; command: Command }
  | { type: 'flare'; x: number; y: number }
  /** Out-of-band chat (#318): the seat comes from the socket, never the message. */
  | { type: 'chat'; audience: ChatAudience; text: string }
  /** A tactical flare at a board spot (#316). The host shares it with the
   * sender's allies only, the sender included; coordinates are board tiles. */
  | { type: 'flare'; x: number; y: number };

/** Public roster line: no model credential, limit or grant. */
export interface LiveSeatInfo {
  id: number;
  team: number;
  color: number;
  civ: string;
  controller: 'human' | 'live-model';
}

/** What every seat may know about the launch. The resolved seed is withheld:
 * with the generator it would reveal the whole board through the fog. */
export interface LiveLaunchInfo {
  map: string;
  populationLimit: number;
  seats: LiveSeatInfo[];
}

/** One seat's own observation. Terrain and explored rows are omitted while
 * unchanged; the page keeps the last ones it received. The army relations an
 * army match's observation really carries (#374) are typed as the optional
 * fields they are: `allies`, `enemies`, `defeated` and `teamVictory`. */
export type LiveView = Omit<PlayerObservation, 'terrain' | 'explored'>
  & Partial<Pick<PlayerObservation, 'terrain' | 'explored'>>
  & Partial<Pick<SimulationObservation, 'allies' | 'enemies' | 'defeated' | 'teamVictory'>>;

/** The authoritative terminal result. `stopped` is a fatal internal error on
 * the host; like every other result it is final and the match never resumes. */
export type LiveResult =
  | { outcome: 'team-victory'; team: number; seats: number[] }
  | { outcome: 'victory'; winner: number }
  | { outcome: 'draw' }
  | { outcome: 'stopped' };

export type LiveServerMessage =
  | { type: 'welcome'; room: string; role: 'host' | 'guest'; seat: number;
      /** Only in the answer to a fresh admission, only on that socket. */
      reconnectToken?: string;
      policy: RosterRules; speed: number; maps: string[] }
  | { type: 'lobby'; snapshot: LobbyRoomSnapshot; blockers: string[] }
  | { type: 'refused'; reason: string }
  | { type: 'launched'; launch: LiveLaunchInfo }
  | { type: 'view'; tick: number; view: LiveView }
  /** Relayed chat as this seat may see it (#318): never part of any view,
   * tick or recording. */
  | { type: 'chat'; chat: ChatWire }
  /** One ally's flare (#316): who signalled (`player`), and the board spot.
   * Delivered only to the sender's team; matches `server.ts` flare wire shape. */
  | { type: 'flare'; player: number; x: number; y: number }
  /** Sent once when the match ends, and again to a seat that reconnects. */
  | { type: 'ended'; tick: number; result: LiveResult }
  | { type: 'flare'; player: number; x: number; y: number }
  | { type: 'rejected'; reason: string };
