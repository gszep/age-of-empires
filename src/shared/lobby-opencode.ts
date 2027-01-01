/**
 * Server-only multi-seat OpenCode adapter for the private live lobby (#374).
 *
 * For each army seat the process owner authorizes explicitly, this builds one
 * `AuthorizedModelSeat` for `startPrivateLobbyHost({ models })`: the exact
 * model ref, the exact lobby slot limits, and a strategy factory bound to
 * that one seat. Nothing here trusts a browser grant — the lobby host
 * re-matches ref and limits against its own draft before a seat is granted —
 * and this module re-runs the same household route verification as the live
 * P2 host (through `prepareLiveRoute`) before every send, cold retries
 * included. There is no second, more permissive path.
 *
 * Fail-closed boundaries:
 * - Admission refuses an empty seat list, non-army seat ids, duplicate seats,
 *   slot limits outside the lobby's published sets, malformed model refs,
 *   disallowed providers and API-key environments — before discovery and
 *   before any prompt.
 * - Every seat gets its own `prepareOpenCodeLive` budget and its own route
 *   verification closure; no budget, grant or closure is shared between seats.
 * - Every strategy refuses, before any prompt or route read, a stopped or
 *   ended grant and an observation for any seat other than its own
 *   (mis-bound seat / wrong actor).
 * - The per-minute ceiling counts every physical send including cold retries;
 *   a seat at its ceiling idles (empty batch) without failing or affecting
 *   any other seat. A cold retry refused by the ceiling fails only its seat.
 * - A revoked route, exhausted budget or failed verification fails only its
 *   own seat; there is no builtin fallback policy for any seat.
 * - This module writes no logs and puts no token, credential or prompt text
 *   in any error; it never reads browser input.
 */
import { isSeat } from '../sim/army-teams';
import type { StrategyInputMessage } from '../protocol/types';
import { OpenCodeError, type OpenCodeModelRef } from '../headless/opencode-client';
import { opencodeStrategy } from '../headless/opencode-strategy';
import { IN_FLIGHT, PER_MINUTE } from './lobby';
import { prepareLiveRoute, type Discover } from './live-host';
import { prepareOpenCodeLive } from './opencode-live';
import type { AuthorizedModelSeat } from './lobby-live';

/** One seat the process owner authorizes explicitly, before the room opens. */
export interface LobbyModelSeat {
  /** Army seat id (1..5) this grant is bound to; the strategy refuses any
   * observation for another seat before any prompt. */
  readonly seat: number;
  /** Exact model identity; the lobby draft must show exactly this ref. */
  readonly ref: OpenCodeModelRef;
  /** Exact lobby slot limits; `startPrivateLobbyHost` matches these exactly. */
  readonly inFlight: number;
  readonly perMinute: number;
  /** Independent lifetime request cap for this seat only. Defaults to 4096. */
  readonly lifetimeRequestCap?: number;
}

export interface LobbyOpenCodeSeatsOptions {
  /** Explicit process-owner authorization for every seat; nothing is granted
   * without it. */
  readonly authorize: true;
  readonly env: NodeJS.ProcessEnv;
  /** Non-empty: every model seat must be authorized here explicitly. */
  readonly seats: readonly LobbyModelSeat[];
  /** Injectable discovery for tests; defaults to the household service. */
  readonly discover?: Discover;
  /** Host admission deadline, checked once per seat at admission. */
  readonly admissionSignal?: AbortSignal;
  /** Per-call generation timeout in ms. Defaults to the strategy default. */
  readonly timeoutMs?: number;
  /** Per-seat request telemetry, called with (seat, requestsUsed) on every
   * claimed send, cold retries included. */
  readonly onRequest?: (seat: number, used: number) => void;
}

// Same id and variant grammar as MATCH_LIVE_MODEL. Do not coerce, trim,
// split a composite string or silently drop extra fields on a model ref.
function snapshotRef(ref: OpenCodeModelRef): OpenCodeModelRef {
  const validPart = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
  const invalid = () => new Error('Each model seat needs an exact model ref');
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)
    || !Object.hasOwn(ref, 'id') || !Object.hasOwn(ref, 'providerID')
    || Reflect.ownKeys(ref).some(key => key !== 'id' && key !== 'providerID' && key !== 'variant')) throw invalid();
  const { id, providerID, variant } = ref;
  if (!validPart(id) || typeof providerID !== 'string' || !providerID
    || (variant !== undefined && (!Object.hasOwn(ref, 'variant') || !validPart(variant)))) throw invalid();
  return Object.freeze({ id, providerID, ...(variant !== undefined ? { variant } : {}) });
}

/**
 * Build the pre-authorized model seats for `startPrivateLobbyHost`. Throws
 * before any provider request when a seat, ref, limit, provider or the
 * environment is not explicitly authorized. Each returned grant carries its
 * seat's exact ref and limits, and a `createStrategy` bound to that seat only.
 */
export async function opencodeLobbySeats(
  options: LobbyOpenCodeSeatsOptions,
): Promise<Readonly<Partial<Record<number, AuthorizedModelSeat>>>> {
  const { env, seats, admissionSignal, timeoutMs, discover, onRequest } = options;
  if (options.authorize !== true) {
    throw new Error('Lobby model seats require explicit authorization (set authorize: true)');
  }
  if (!Array.isArray(seats) || !seats.length) {
    throw new Error('No model seat to authorize: pass at least one explicit seat');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) {
    throw new OpenCodeError('invalid-request', 'Invalid generation timeout');
  }
  // Copy and validate every field before the first await. Only env and the
  // cancellation signal intentionally remain live for subsequent revocation.
  const seen = new Set<number>();
  const requests = [];
  for (const request of seats) {
    const seat = request?.seat;
    if (!isSeat(seat) || seen.has(seat)) {
      throw new Error('Each model seat needs one distinct army seat id from 1 to 5');
    }
    seen.add(seat);
    const ref = snapshotRef(request.ref);
    const { inFlight, perMinute, lifetimeRequestCap = 4096 } = request;
    if (!IN_FLIGHT.includes(inFlight) || !PER_MINUTE.includes(perMinute)) {
      throw new Error('Each model seat needs exact lobby slot limits');
    }
    if (!Number.isInteger(lifetimeRequestCap) || lifetimeRequestCap < 1 || lifetimeRequestCap > 1_000_000) {
      throw new OpenCodeError('invalid-request', 'Invalid lifetime request cap');
    }
    requests.push({ seat, ref, inFlight, perMinute, lifetimeRequestCap, connect: prepareLiveRoute(env, ref, discover) });
  }
  const grants: Partial<Record<number, AuthorizedModelSeat>> = {};
  for (const { seat, ref, inFlight, perMinute, lifetimeRequestCap, connect } of requests) {
    admissionSignal?.throwIfAborted();
    const { client, checkRoute, reverify } = await connect();
    // This seat's rolling per-minute window. Every claimed send — a decision
    // or a cold retry — occupies one slot; a full window refuses new sends.
    const stamps: number[] = [];
    const full = () => {
      const now = Date.now();
      while (stamps.length && now - stamps[0] >= 60_000) stamps.shift();
      return stamps.length >= perMinute;
    };
    // This seat's own budget and its own verification closure: never shared.
    const open = await prepareOpenCodeLive({
      client, model: ref, authorize: true, admissionSignal, timeoutMs, lifetimeRequestCap,
      reverify: async signal => {
        // A cold retry is another physical send: refuse it while this seat's
        // per-minute window is full, before the grant claims anything.
        if (full()) throw new OpenCodeError('request-cap', 'per-minute ceiling reached');
        await reverify(signal);
      },
      onRequest: used => { stamps.push(Date.now()); onRequest?.(seat, used); },
    });
    grants[seat] = Object.freeze({
      ref, inFlight, perMinute,
      createStrategy: () => {
        const holder = open();
        const strategy = opencodeStrategy({
          player: seat, match: holder.match, model: holder.model, client: holder.client,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}), maxRequests: holder.remaining, army: true,
        });
        const { signal } = holder.match;
        return {
          async decide(input: StrategyInputMessage) {
            signal.throwIfAborted();
            const snapshot = structuredClone(input);
            if (snapshot.observation.player !== seat) {
              throw new OpenCodeError('wrong-player', 'refusing to prompt for another seat');
            }
            await checkRoute(signal);
            signal.throwIfAborted();
            if (full()) return [];
            holder.claimRequest();
            const commands = await strategy.decide(snapshot);
            signal.throwIfAborted();
            return commands;
          },
          stop() {
            holder.end();
            return strategy.stop?.();
          },
          // Cancellation is not raw settlement. Retirement owns the drain.
          drain: strategy.drain,
        };
      },
    });
  }
  return Object.freeze(grants);
}
