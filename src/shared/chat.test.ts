import { describe, expect, it } from 'vitest';
import {
  CHAT_PER_SECOND, CHAT_TEXT_MAX, ChatRateWindow,
  buildMentionTargets, chatAudienceOf, chatDeliveredTo, chatTargetSeatOf,
  matchMentionTargets, mentionHandleFromName, parseChatMention, previewChatScope,
  sanitizeChatText, type ChatSeatInfo,
} from './chat';

describe('chat audience parsing (#318, #462)', () => {
  it('accepts the known audiences (all, team, whisper)', () => {
    expect(chatAudienceOf('all')).toBe('all');
    expect(chatAudienceOf('team')).toBe('team');
    expect(chatAudienceOf('whisper')).toBe('whisper');
  });

  it('validates whisper target seats strictly to 1..5', () => {
    for (const seat of [1, 2, 3, 4, 5]) expect(chatTargetSeatOf(seat)).toBe(seat);
    for (const bad of [0, 6, -1, 1.5, '1', null, undefined, NaN, Infinity]) {
      expect(chatTargetSeatOf(bad)).toBeUndefined();
    }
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

  it('delivers whispers ONLY to the sender and addressed seat, never third seats or spectators (#462)', () => {
    const sender = player(1, 1);
    expect(chatDeliveredTo(sender, 'whisper', sender, 3)).toBe(true);
    expect(chatDeliveredTo(sender, 'whisper', player(3, 1), 3)).toBe(true);
    expect(chatDeliveredTo(sender, 'whisper', player(2, 1), 3)).toBe(false); // ally not addressed
    expect(chatDeliveredTo(sender, 'whisper', player(5, 2), 3)).toBe(false); // enemy not addressed
    expect(chatDeliveredTo(sender, 'whisper', spectator(3), 3)).toBe(false); // spectator never sees whisper
    expect(chatDeliveredTo(sender, 'whisper', player(3, 1))).toBe(false); // missing `to`
    expect(chatDeliveredTo(spectator(1), 'whisper', player(3, 1), 3)).toBe(false); // spectator cannot whisper
    // Enemy whisper still reaches only sender + enemy target
    expect(chatDeliveredTo(sender, 'whisper', player(5, 2), 5)).toBe(true);
    expect(chatDeliveredTo(sender, 'whisper', player(4, 2), 5)).toBe(false);
  });
});

describe('unified @mention scoping and Tab-complete targets (#462)', () => {
  const targets = buildMentionTargets([
    { seat: 1, name: 'Ysgramor', color: '#4488ff' },
    { seat: 2, name: 'Artemis', color: '#ff4444' },
    { seat: 3, name: 'P3 · gpt-5', color: '#44cc66' },
    { seat: 4, name: 'Player 4', color: '#dddd44' },
    { seat: 5, name: 'P5 · claude-4', color: '#22cccc' },
  ], true);

  it('derives clean handles for household names and live model labels', () => {
    expect(mentionHandleFromName(1, 'Ysgramor')).toBe('Ysgramor');
    expect(mentionHandleFromName(3, 'P3 · gpt-5')).toBe('Player3');
    expect(mentionHandleFromName(2, 'openai/gpt-5')).toBe('Player2');
    expect(mentionHandleFromName(4, 'Player 4')).toBe('Player4');
    expect(targets.map(t => t.handle)).toEqual([
      'allies', 'Ysgramor', 'Artemis', 'Player3', 'Player4', 'Player5',
    ]);
  });

  it('omits @allies in non-team matches', () => {
    const soloTargets = buildMentionTargets([
      { seat: 1, name: 'Ysgramor' },
      { seat: 2, name: 'Artemis' },
    ], false);
    expect(soloTargets.map(t => t.handle)).toEqual(['Ysgramor', 'Artemis']);
  });

  it('filters and ranks Tab-complete matches case-insensitively by handle, alias, and model', () => {
    expect(matchMentionTargets('', targets).map(t => t.handle)).toEqual([
      'allies', 'Ysgramor', 'Artemis', 'Player3', 'Player4', 'Player5',
    ]);
    expect(matchMentionTargets('a', targets).map(t => t.handle)).toEqual(['allies', 'Artemis']);
    expect(matchMentionTargets('ys', targets).map(t => t.handle)).toEqual(['Ysgramor']);
    expect(matchMentionTargets('p3', targets).map(t => t.handle)).toEqual(['Player3']);
    expect(matchMentionTargets('gpt', targets).map(t => t.handle)).toEqual(['Player3']);
    expect(matchMentionTargets('team', targets).map(t => t.handle)).toEqual(['allies']);
  });

  it('parses @allies, @team, @<player>, short aliases, and plain public messages cleanly', () => {
    expect(parseChatMention('gl hf!', targets)).toEqual({ audience: 'all', text: 'gl hf!' });
    expect(parseChatMention('@allies push west', targets)).toMatchObject({ audience: 'team', text: 'push west' });
    expect(parseChatMention('@TEAM: hold gold', targets)).toMatchObject({ audience: 'team', text: 'hold gold' });
    expect(parseChatMention('@all nice game', targets, 'team')).toEqual({ audience: 'all', text: 'nice game' });
    expect(parseChatMention('@Ysgramor ready?', targets)).toMatchObject({ audience: 'whisper', to: 1, text: 'ready?' });
    expect(parseChatMention('@artemis, send wood', targets)).toMatchObject({ audience: 'whisper', to: 2, text: 'send wood' });
    expect(parseChatMention('@Player3 guard my gold', targets)).toMatchObject({ audience: 'whisper', to: 3, text: 'guard my gold' });
    expect(parseChatMention('@Player 4 watch flank', targets)).toMatchObject({ audience: 'whisper', to: 4, text: 'watch flank' });
    expect(parseChatMention('@p5 nice trebs', targets)).toMatchObject({ audience: 'whisper', to: 5, text: 'nice trebs' });
    expect(parseChatMention('@seat3: defend TC', targets)).toMatchObject({ audience: 'whisper', to: 3, text: 'defend TC' });
    expect(parseChatMention('@5 truce?', targets)).toMatchObject({ audience: 'whisper', to: 5, text: 'truce?' });
    // Bare mention with no body refuses to send an empty message
    expect(parseChatMention('@allies', targets)).toBeUndefined();
    expect(parseChatMention('@Player3   ', targets)).toBeUndefined();
    // Unrecognized @token stays literal text on fallback audience
    expect(parseChatMention('@unknown hello there', targets)).toEqual({ audience: 'all', text: '@unknown hello there' });
  });

  it('previews live scope while typing @mention before the body is written', () => {
    expect(previewChatScope('', targets, 'all')).toEqual({ audience: 'all' });
    expect(previewChatScope('@allies ', targets, 'all')).toMatchObject({ audience: 'team' });
    expect(previewChatScope('@team', targets, 'all')).toMatchObject({ audience: 'team' });
    expect(previewChatScope('@Player3 ', targets, 'all')).toMatchObject({ audience: 'whisper', to: 3 });
    expect(previewChatScope('@Ysgramor hi', targets, 'all')).toMatchObject({ audience: 'whisper', to: 1 });
    expect(previewChatScope('@all hello', targets, 'team')).toEqual({ audience: 'all' });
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
