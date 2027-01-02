import { describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { ALERT_INTERVAL, createCueWatcher, pollCues } from './cues';
import {
  ATTACK_ALERT_COOLDOWN_MS,
  ATTACK_ALERT_MS,
  ATTACK_ALERT_ZONE_RADIUS,
  Minimap,
} from './minimap';

function fakeMinimapCanvas(width = 240, height = 120) {
  const strokes: { strokeStyle: string; lineWidth: number; arc?: [number, number, number] }[] = [];
  let lastArc: [number, number, number] | undefined;
  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    clearRect() {},
    save() {},
    restore() {},
    setTransform() {},
    drawImage() {},
    fillRect() {},
    beginPath() { lastArc = undefined; },
    moveTo() {},
    lineTo() {},
    closePath() {},
    arc(x: number, y: number, r: number) { lastArc = [x, y, r]; },
    stroke() {
      strokes.push({ strokeStyle: ctx.strokeStyle, lineWidth: ctx.lineWidth, arc: lastArc });
    },
    createImageData(w: number, h: number) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData() {},
  };
  const canvas = { width, height, getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { canvas, strokes };
}

describe('minimap under-attack alerts and last-notification tracking', () => {
  it('records unit and town under-attack locations with town priority and cooldown', () => {
    const state = createGame(31);
    const watcher = createCueWatcher();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    // First poll establishes baseline without firing alerts.
    expect(pollCues(watcher, state, 1, 0)).toEqual([]);
    expect(watcher.pendingAlerts).toEqual([]);
    expect(watcher.lastAlert).toBeUndefined();

    // Unit takes damage -> under_attack alert recorded.
    villager.hp -= 5;
    expect(pollCues(watcher, state, 1, 1)).toEqual(['under_attack']);
    expect(watcher.pendingAlerts).toEqual([
      { x: villager.position.x, y: villager.position.y, kind: 'under_attack' },
    ]);
    expect(watcher.lastAlert).toEqual({ x: villager.position.x, y: villager.position.y, kind: 'under_attack' });

    // Immediate follow-up hit on same villager is suppressed by ALERT_INTERVAL,
    // while lastAlert remains available for Space jump.
    villager.hp -= 5;
    expect(pollCues(watcher, state, 1, 2)).toEqual([]);
    expect(watcher.pendingAlerts).toEqual([]);
    expect(watcher.lastAlert?.x).toBe(villager.position.x);

    // Building hit + villager hit after cooldown -> town alert takes lastAlert priority.
    villager.hp -= 5;
    tc.hp -= 20;
    const cues = pollCues(watcher, state, 1, 2 + ALERT_INTERVAL + 1);
    expect(cues).toContain('under_attack_town');
    expect(watcher.pendingAlerts.some(a => a.kind === 'under_attack_town')).toBe(true);
    expect(watcher.lastAlert).toEqual({ x: tc.position.x, y: tc.position.y, kind: 'under_attack_town' });
  });

  it('coalesces nearby minimap attack pings, expires after ATTACK_ALERT_MS, and clears on reset', () => {
    const { canvas } = fakeMinimapCanvas();
    const minimap = new Minimap(canvas, 1);

    minimap.alert(20, 20, false, 1000);
    minimap.alert(21, 21, true, 1200); // within 3 tiles & 500ms -> coalesces and upgrades to town
    expect(minimap.activeAlerts(1200)).toHaveLength(1);
    expect(minimap.activeAlerts(1200)[0].town).toBe(true);

    minimap.alert(80, 80, false, 1300); // distinct location -> second ring
    expect(minimap.activeAlerts(1300)).toHaveLength(2);

    // After ATTACK_ALERT_MS from first coalesced ping (1200 + 5000 = 6200), first expires
    expect(minimap.activeAlerts(6250)).toHaveLength(1);
    expect(minimap.activeAlerts(6250)[0].x).toBe(80);

    minimap.clearAlerts();
    expect(minimap.activeAlerts(6250)).toHaveLength(0);
  });

  it('throttles repeat minimap pings within an active battle zone while alerting new distant zones and renewed battles (#464)', () => {
    const { canvas } = fakeMinimapCanvas();
    const minimap = new Minimap(canvas, 1);

    // Initial skirmish at (20, 20) spawns one pulsing ring.
    minimap.alert(20, 20, false, 1000);
    expect(minimap.activeAlerts(1000)).toHaveLength(1);

    // Continuous hits within ATTACK_ALERT_ZONE_RADIUS during the battle do NOT spam
    // extra rings or re-spawn the ring after ATTACK_ALERT_MS expires.
    minimap.alert(28, 24, false, 3000);
    expect(minimap.activeAlerts(3000)).toHaveLength(1);
    expect(minimap.activeAlerts(3000)[0].at).toBe(1000);

    // Visible ring fades after ATTACK_ALERT_MS (6000), and ongoing hits in the same
    // battle zone stay suppressed through the battle cooldown window.
    minimap.alert(25, 22, false, 7000);
    expect(minimap.activeAlerts(7000)).toHaveLength(0);

    // First building hit in that unit-only zone upgrades it to a town ping once;
    // subsequent building hits in the same zone stay suppressed.
    minimap.alert(22, 21, true, 9000);
    expect(minimap.activeAlerts(9000)).toHaveLength(1);
    expect(minimap.activeAlerts(9000)[0].town).toBe(true);
    minimap.alert(23, 21, true, 15_000);
    expect(minimap.activeAlerts(15_000)).toHaveLength(0);

    // Meanwhile a brand-new attack across the map (> ATTACK_ALERT_ZONE_RADIUS) pings immediately.
    minimap.alert(20 + ATTACK_ALERT_ZONE_RADIUS + 8, 20, false, 15_500);
    expect(minimap.activeAlerts(15_500)).toHaveLength(1);
    expect(minimap.activeAlerts(15_500)[0].x).toBe(20 + ATTACK_ALERT_ZONE_RADIUS + 8);

    // Once the first zone goes quiet past ATTACK_ALERT_COOLDOWN_MS (last hit was at 15_000),
    // a renewed attack at (20, 20) triggers a fresh minimap ring again.
    const renewedAt = 15_000 + ATTACK_ALERT_COOLDOWN_MS;
    minimap.alert(20, 20, false, renewedAt);
    expect(minimap.activeAlerts(renewedAt)).toHaveLength(1);
    expect(minimap.activeAlerts(renewedAt)[0]).toMatchObject({ x: 20, y: 20, town: false });

    // clearAlerts resets both visible rings and battle-zone cooldown memory.
    minimap.clearAlerts();
    minimap.alert(20, 20, false, renewedAt + 100);
    expect(minimap.activeAlerts(renewedAt + 100)).toHaveLength(1);
  });

  it('draws pulsing red outer and white inner alert rings during Minimap.draw()', () => {
    const state = createGame(32);
    const { canvas, strokes } = fakeMinimapCanvas();
    const origCreate = globalThis.document;
    // Provide minimal offscreen terrain canvas factory for Node test environment.
    vi.stubGlobal('document', {
      createElement: () => fakeMinimapCanvas(state.width, state.height).canvas,
    });
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(2000);
    try {
      const minimap = new Minimap(canvas, 1);
      minimap.alert(50, 50, true, 1500);
      minimap.draw(state, { x: 50, y: 50 }, { w: 20, h: 15 });

      const alertArcs = strokes.filter(s => s.arc !== undefined);
      expect(alertArcs.length).toBe(2);
      expect(alertArcs[0].strokeStyle).toMatch(/^rgba\(255, 48, 48,/);
      expect(alertArcs[0].lineWidth).toBe(2.5);
      expect(alertArcs[1].strokeStyle).toMatch(/^rgba\(255, 255, 255,/);
      expect(alertArcs[1].arc![2]).toBeLessThan(alertArcs[0].arc![2]);
    } finally {
      nowSpy.mockRestore();
      vi.stubGlobal('document', origCreate);
    }
  });
});
