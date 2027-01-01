import { describe, expect, it } from 'vitest';
import {
  CHAT_PER_SECOND, CHAT_TEXT_MAX, ChatRateWindow,
  chatAudienceOf, chatDeliveredTo, sanitizeChatText, type ChatSeatInfo,
} from './chat';

describe('chat audience parsing (#318)', () => {
  it('accepts exactly the two known audiences', () => {
    expect(chatAudienceOf('all')).toBe('all');
    expect(chatAudienceOf('team')).toBe('team');
  });

  it('refuses everything else without echoing it back', () => {
    for (const value of [undefined, null, '', 'ALL', 'Team', 'everyone', 'spectators', 0, 1, true,
      {}, { audience: 'all' }, ['all'], NaN]) {
      expect(chatAudienceOf(value)).toBeUndefined();
    }
  });
});

describe('chat text sanitization (#318)', () => {
  it('refuses non-strings and empty results', () => {
    for (const value of [undefined, null, 42, true, {}, [], Symbol, { text: 'hi' }]) {
      expect(sanitizeChatText(value)).toBeUndefined();
    }
    expect(sanitizeChatText('')).toBeUndefined();
    expect(sanitizeChatText('   \t\n  ')).toBeUndefined();
  });

  it('trims surrounding whitespace but keeps the words between it', () => {
    expect(sanitizeChatText('  hello world  ')).toBe('hello world');
    expect(sanitizeChatText('\u00a0gl hf\u00a0')).toBe('gl hf'); // trimmed covers nbsp too
  });

  it('strips every control character: chat is plain text, never markup', () => {
    expect(sanitizeChatText('line\u0000zero')).toBe('linezero');
    expect(sanitizeChatText('tab\tseparated')).toBe('tabseparated');
    expect(sanitizeChatText('new\nline')).toBe('newline');
    expect(sanitizeChatText('escape\u001b[31m')).toBe('escape[31m');
    expect(sanitizeChatText('c1\u0085control')).toBe('c1control');
    expect(sanitizeChatText('del\u007fchar')).toBe('delchar');
    // What survives: ordinary text, punctuation, emoji, non-Latin writing.
    expect(sanitizeChatText('GG! — 武田信玄 🏹')).toBe('GG! — 武田信玄 🏹');
  });

  it('caps length in code points, not UTF-16 units', () => {
    expect(CHAT_TEXT_MAX).toBe(200);
    const ascii = 'a'.repeat(250);
    expect(sanitizeChatText(ascii)).toHaveLength(CHAT_TEXT_MAX);
    expect(sanitizeChatText('b'.repeat(CHAT_TEXT_MAX))).toBe('b'.repeat(CHAT_TEXT_MAX));
    // One emoji is two UTF-16 units; the cap keeps 200 whole emoji (400 units).
    const emoji = '🏹'.repeat(CHAT_TEXT_MAX + 10);
    const capped = sanitizeChatText(emoji)!;
    expect(capped).toHaveLength(CHAT_TEXT_MAX * 2);
    expect(Array.from(capped)).toHaveLength(CHAT_TEXT_MAX);
    expect(capped).not.toContain('�'); // never cuts a surrogate pair in half
  });

  it('applies the cap after trimming, so trailing space never eats the budget', () => {
    const padded = `${'c'.repeat(CHAT_TEXT_MAX)}   `;
    expect(sanitizeChatText(padded)).toHaveLength(CHAT_TEXT_MAX);
  });
});

describe('chat delivery routing (#318)', () => {
  const player = (seat: number, team?: number): ChatSeatInfo => ({ seat, ...(team !== undefined ? { team } : {}) });
  const spectator = (seat: number): ChatSeatInfo => ({ seat, spectator: true });

  it('delivers all chat to every seat: players, opponents and spectators', () => {
    const sender = player(1, 1);
    expect(chatDeliveredTo(sender, 'all', player(2, 2))).toBe(true);
    expect(chatDeliveredTo(sender, 'all', player(3, 1))).toBe(true);
    expect(chatDeliveredTo(sender, 'all', spectator(4))).toBe(true);
    expect(chatDeliveredTo(sender, 'all', player(5))).toBe(true); // teamless legacy seat
    expect(chatDeliveredTo(sender, 'all', sender)).toBe(true); // the sender hears itself
  });

  it('keeps team chat inside the sender\'s team', () => {
    const sender = player(1, 1);
    expect(chatDeliveredTo(sender, 'team', player(2, 1))).toBe(true);
    expect(chatDeliveredTo(sender, 'team', player(3, 2))).toBe(false);
    expect(chatDeliveredTo(sender, 'team', player(4))).toBe(false); // no team to hear it
    expect(chatDeliveredTo(sender, 'team', sender)).toBe(true); // own echo
  });

  it('never shows a team line to a spectator', () => {
    const sender = player(1, 1);
    expect(chatDeliveredTo(sender, 'team', spectator(5))).toBe(false);
    // Even a spectator that somehow carries a team stays a spectator here.
    expect(chatDeliveredTo(sender, 'team', { seat: 5, team: 1, spectator: true })).toBe(false);
  });

  it('delivers nothing from a teamless sender: a legacy 1v1 has no allies', () => {
    const sender = player(1); // no team: no army marker in this match
    expect(chatDeliveredTo(sender, 'team', player(2, 1))).toBe(false);
    expect(chatDeliveredTo(sender, 'team', player(1, 1))).toBe(false);
    expect(chatDeliveredTo(sender, 'team', sender)).toBe(false);
    expect(chatDeliveredTo(sender, 'all', player(2, 1))).toBe(true); // all chat still works
  });

  it('delivers nothing team-side from a spectator, who has no team', () => {
    const sender = spectator(4);
    expect(chatDeliveredTo(sender, 'team', player(1, 1))).toBe(false);
    expect(chatDeliveredTo(sender, 'team', spectator(4))).toBe(false);
    expect(chatDeliveredTo(sender, 'all', player(1, 1))).toBe(true);
  });
});

describe('chat send window (#318)', () => {
  it('allows its per-second budget inside one second window', () => {
    expect(CHAT_PER_SECOND).toBeGreaterThan(0);
    const window = new ChatRateWindow(CHAT_PER_SECOND);
    for (let i = 0; i < CHAT_PER_SECOND; i++) expect(window.allows(1_000)).toBe(true);
    expect(window.allows(1_000)).toBe(false); // over budget inside the window
    expect(window.allows(1_000)).toBe(false);
  });

  it('rolls the window over every second', () => {
    const window = new ChatRateWindow(2);
    expect(window.allows(0)).toBe(true);
    expect(window.allows(999)).toBe(true);
    expect(window.allows(999)).toBe(false);
    expect(window.allows(1_000)).toBe(true); // new window
    expect(window.allows(1_000)).toBe(true);
    expect(window.allows(1_000)).toBe(false);
    expect(window.allows(1_999)).toBe(false);
    expect(window.allows(2_000)).toBe(true);
  });
});
