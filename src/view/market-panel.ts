/**
 * AoE2:DE Market Buy/Sell command-card descriptors, live price badges,
 * Shift-500 sequential batch quotes, and selection-panel rate summary.
 */
import type { Cost } from '../sim/data';
import { COMMODITIES, marketQuote, tributeFee, type Commodity } from '../sim/market';
import { playerAttributeFor } from '../sim/rules';
import { playerFor } from '../sim/army-teams';
import type { GameState, PlayerId } from '../sim/types';
import { costEntriesFor, parseHelpMarkup, resourceShortfallLines, type CommandHelp } from './command-help';
import type { CommandButton } from './hud';
import { plainHelp } from './names';

export interface MarketPriceBadge {
  side: 'buy' | 'sell';
  gold: number;
}

const COMMODITY_LABELS: Record<Commodity, string> = {
  wood: 'Wood',
  food: 'Food',
  stone: 'Stone',
};

const COMMODITY_FILLS: Record<Commodity, { fill: string; stroke: string }> = {
  wood: { fill: '#4f9e59', stroke: '#a8e4af' },
  food: { fill: '#d95d74', stroke: '#f7b2bf' },
  stone: { fill: '#8e99a4', stroke: '#d7dfe6' },
};

/** Distinct inline SVG art for Market Buy/Sell buttons when imported textures are absent. */
export function marketExchangeIcon(resource: Commodity, side: 'buy' | 'sell'): string {
  const { fill, stroke } = COMMODITY_FILLS[resource];
  const arrow = side === 'buy'
    ? "<path d='M16 9l6 6h-4v8h-4v-8h-4z' fill='#7fff9e'/>"
    : "<path d='M16 23l-6-6h4V9h4v8h4z' fill='#ffd966'/>";
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#2a2115' stroke='#9b804a' stroke-width='2'/>"
    + `<circle cx='11' cy='16' r='6' fill='${fill}' stroke='${stroke}' stroke-width='1.5'/>`
    + "<circle cx='22' cy='21' r='4.5' fill='#e4bd47' stroke='#fff1b8' stroke-width='1.2'/>"
    + arrow
    + '</svg>';
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function marketTributeIcon(): string {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#2a2115' stroke='#9b804a' stroke-width='2'/>"
    + "<circle cx='13' cy='17' r='6' fill='#e4bd47' stroke='#fff1b8' stroke-width='1.5'/>"
    + "<path d='M17 11h8m-3-3l3 3-3 3' fill='none' stroke='#f3ead2' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/>"
    + '</svg>';
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** Current market exchange fee percentage from DAT `tradeVigRate` (30% base -> 15% Guilds). */
export function marketFeePercent(state: GameState, owner: PlayerId): number {
  const rate = playerAttributeFor(state, owner, 'tradeVigRate') ?? 0.3;
  return Math.max(0, Math.round(rate * 100));
}

/** Live dynamic Buy/Sell 100-unit summary line for a selected completed Market. */
export function formatMarketRatesSummary(state: GameState, owner: PlayerId): string {
  const order: readonly Commodity[] = ['food', 'wood', 'stone'];
  const parts = order.map(resource => {
    const buy = marketQuote(state, owner, resource, 'buy', 100).gold;
    const sell = marketQuote(state, owner, resource, 'sell', 100).gold;
    return `${COMMODITY_LABELS[resource]} ${buy}/${sell}`;
  });
  return `Buy/Sell: ${parts.join(' · ')}`;
}

function spendCostFor(resource: Commodity, side: 'buy' | 'sell', goldAmount: number, lotAmount: number): Cost {
  if (side === 'buy') return { food: 0, wood: 0, gold: goldAmount, stone: 0 };
  return {
    food: resource === 'food' ? lotAmount : 0,
    wood: resource === 'wood' ? lotAmount : 0,
    gold: 0,
    stone: resource === 'stone' ? lotAmount : 0,
  };
}

export interface BuildMarketButtonsOptions {
  messages?: Record<string, string>;
  resourceIcon?: (resource: Commodity) => string | undefined;
  tributeIcon?: string;
}

/**
 * Construct the 6 dynamic Market Buy/Sell buttons (slots 7–9 Sell, 12–14 Buy)
 * plus the slot-5 Pay Tribute button, complete with live dynamic price badges,
 * affordability dimming, and 100 / Shift-500 structured tooltips.
 */
export function buildMarketCommandButtons(
  state: GameState,
  owner: PlayerId,
  options: BuildMarketButtonsOptions = {},
): CommandButton[] {
  const messages = options.messages ?? {};
  const player = playerFor(state, owner);
  const feePct = marketFeePercent(state, owner);
  const buttons: CommandButton[] = [];

  for (const [i, resource] of COMMODITIES.entries()) {
    const cap = COMMODITY_LABELS[resource];
    const iconBase = options.resourceIcon?.(resource);
    for (const side of ['sell', 'buy'] as const) {
      const gold100 = marketQuote(state, owner, resource, side, 100).gold;
      const gold500 = marketQuote(state, owner, resource, side, 500).gold;
      const cost100 = spendCostFor(resource, side, gold100, 100);
      const affordable100 = side === 'buy' ? player.gold >= gold100 : player[resource] >= 100;
      const affordable500 = side === 'buy' ? player.gold >= gold500 : player[resource] >= 500;

      const msgKey = `${side}${cap}`;
      const baseHeading = (messages[msgKey] ?? `${side === 'buy' ? 'Buy' : 'Sell'} 100 ${cap}`)
        .replace(/\s*\([^)]*\)\s*$/, '')
        .trim();
      const label = `${baseHeading} (100: ${gold100} gold)`;
      const rawHelp = messages[`${msgKey}Help`]?.replace('%d', String(gold100));

      const line100 = side === 'buy'
        ? `Click: Spend ${gold100} gold to receive 100 ${resource} (${feePct}% fee).`
        : `Click: Spend 100 ${resource} to receive ${gold100} gold (${feePct}% fee).`;
      const shortfall500 = side === 'buy'
        ? ` (need ${Math.max(1, gold500 - Math.floor(player.gold))} more gold)`
        : ` (need ${Math.max(1, 500 - Math.floor(player[resource]))} more ${resource})`;
      const line500 = side === 'buy'
        ? `Shift+click: Spend ${gold500} gold to receive 500 ${resource}${affordable500 ? '.' : `${shortfall500}.`}`
        : `Shift+click: Spend 500 ${resource} to receive ${gold500} gold${affordable500 ? '.' : `${shortfall500}.`}`;

      const parsed = parseHelpMarkup(rawHelp, baseHeading);
      const body = [line100, line500];
      if (parsed.body.length && !rawHelp) body.push(...parsed.body);

      const shortfalls = affordable100 ? [] : resourceShortfallLines(cost100, player);
      const tooltip: CommandHelp = {
        title: baseHeading,
        costs: costEntriesFor(cost100, player),
        ...(shortfalls.length ? { statusTone: 'locked', statusLines: shortfalls } : {}),
        body,
      };

      buttons.push({
        id: `exchange-${side}-${resource}`,
        slot: (side === 'sell' ? 7 : 12) + i,
        enabled: affordable100,
        ...(affordable100 ? {} : { statusKind: 'locked' }),
        label,
        help: rawHelp ? plainHelp(rawHelp) : `${line100} ${line500}`,
        icon: iconBase ?? marketExchangeIcon(resource, side),
        marketBadge: { side, gold: gold100 },
        tooltip,
      });
    }
  }

  const tributeTax = tributeFee(state, owner, 100);
  const tributeLabel = (messages.payTribute ?? 'Pay Tribute (cost %d%%)')
    .replace('%d', String(tributeTax))
    .replace('%%', '%');
  buttons.push({
    id: 'market-tribute',
    slot: 5,
    enabled: true,
    label: tributeLabel,
    icon: options.tributeIcon ?? marketTributeIcon(),
    tooltip: {
      title: tributeLabel,
      body: ['Open Diplomacy to send Food, Wood, Gold, or Stone to other players.'],
    },
  });

  return buttons;
}
