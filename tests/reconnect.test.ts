import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LobbyClient } from '../src/net/LobbyClient';
import { Reconciler } from '../src/net/Reconciler';
import { NetServer } from '../src/server/NetServer';
import { Room, type Conn } from '../src/server/Room';
import { dataHash } from '../src/shared/dataHash';
import { PROTOCOL_VERSION, parseClientMessage, type SnapCar } from '../src/shared/protocol';
import { initSim } from '../src/sim/RaceSim';

beforeAll(async () => {
  await initSim();
});

const conn: Conn = { send: () => undefined, close: () => undefined };

function racingRoom() {
  let ms = 0;
  const room = new Room({ code: 'ABCDEF', trackId: 'cat_lai', laps: 1, hash: dataHash(), now: () => ms, bots: false });
  const [a, b] = ['A', 'B'].map((name) => {
    const p = room.join(conn, {
      t: 'join',
      v: PROTOCOL_VERSION,
      hash: dataHash(),
      name,
      car: 'raijin_rx',
      room: 'ABCDEF',
    });
    if (typeof p === 'string') throw new Error(p);
    p.ready = true;
    return p;
  });
  room.startRace();
  a.loaded = b.loaded = true;
  const run = (sec: number): void => {
    for (let i = 0; i < sec * 60; i++) {
      ms += 1000 / 60;
      room.tick();
    }
  };
  run(6);
  return { room, a, b, run };
}

describe('a dropped player', () => {
  it('keeps the seat, with the AI driving, and gets the car back on resume', () => {
    const { room, a, run } = racingRoom();
    room.disconnect(a);
    expect(room.sim?.entry(a.id)?.kind).toBe('ai');
    expect(room.hasAway).toBe(true);
    run(5);
    expect(room.seatOf(a.token)).toBe(a);
    room.resume(a, conn);
    expect(room.sim?.entry(a.id)?.kind).toBe('human');
    expect(room.humanCount).toBe(2);
    expect(room.hasAway).toBe(false);
  });

  it('loses the seat after the grace period, or at once when leaving on purpose', () => {
    const { room, a, b, run } = racingRoom();
    room.disconnect(a);
    run(21);
    expect(room.seatOf(a.token)).toBeNull();
    room.leave(b);
    expect(room.seatOf(b.token)).toBeNull();
  });

  it('does not end the race while everyone may still come back', () => {
    const { room, a, b, run } = racingRoom();
    room.disconnect(a);
    room.disconnect(b);
    run(5);
    expect(room.phase).toBe('racing');
  });

  it('validates the resume message', () => {
    const msg = { t: 'resume', v: 1, hash: 'h', room: 'ABCDEF', token: 'x' };
    expect(parseClientMessage(JSON.stringify(msg)).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ ...msg, token: '' })).ok).toBe(false);
  });
});

describe('over a real socket', () => {
  let server: NetServer | null = null;
  let lobbies: LobbyClient[] = [];
  afterEach(async () => {
    lobbies.forEach((l) => l.leave());
    lobbies = [];
    await server?.close();
    server = null;
  });

  const until = async (ok: () => boolean, ms = 6000): Promise<void> => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it('reconnects by itself and takes the same seat back', async () => {
    const events: string[] = [];
    server = new NetServer({ port: 0, host: '127.0.0.1', log: (line) => events.push(line), logLevel: 'info' });
    const url = `ws://127.0.0.1:${await server.listen()}`;
    const seen: boolean[] = [];
    let closed = false;
    const host = await LobbyClient.enter(url, 'create', { name: 'Host', car: 'raijin_rx' });
    if (!('lobby' in host)) throw new Error('no host');
    lobbies.push(host.lobby);
    const code = host.lobby.view?.code ?? '';
    const guest = await LobbyClient.enter(
      url,
      'join',
      { name: 'Guest', car: 'raijin_rx', room: code },
      { onReconnecting: (on) => seen.push(on), onClosed: () => (closed = true) },
    );
    if (!('lobby' in guest)) throw new Error('no guest');
    lobbies.push(guest.lobby);
    const id = guest.lobby.client.id;
    host.lobby.ready(true);
    guest.lobby.ready(true);
    await until(() => !!host.lobby.view?.roster.every((r) => r.ready) && host.lobby.view.roster.length === 2);
    host.lobby.start();
    await until(() => guest.lobby.view?.phase === 'loading');
    // Cut the guest's connection from the server side, as a bad network would.
    const sessions = (server as unknown as { sessions: Set<{ player: { id: string }; ws: { terminate(): void } }> })
      .sessions;
    for (const s of sessions) if (s.player?.id === id) s.ws.terminate();
    await until(() => seen.length === 2);
    expect(seen).toEqual([true, false]);
    expect(closed).toBe(false);
    expect(guest.lobby.client.id).toBe(id);
    await until(() => host.lobby.view?.roster.length === 2);
    await until(() => events.some((e) => e.includes('"player_resume"')));
    expect(events.some((e) => e.includes('"disconnect"'))).toBe(true);
  }, 20_000);
});

describe('hard snap dead reckoning', () => {
  it('follows how far the server car really travels, not just its velocity', () => {
    const r = new Reconciler();
    const body = { read: () => undefined, nudge: () => undefined, set: () => undefined };
    const srv = (z: number): SnapCar => ({
      id: 'x',
      p: [0, 0, z],
      q: [0, 0, 0, 1],
      v: [0, 0, 60],
      w: [0, 0, 0],
      hp: 100,
      nb: 0,
      lap: 1,
      t: 0,
      fl: 0,
      st: 0,
      rs: 0,
      am: 0,
      ht: 0,
    });
    // 60 m/s says 3 m per snapshot; the car only covers 2.4 m.
    for (let i = 0; i < 40; i++) r.onSnapshot(i * 3, srv(i * 2.4), body);
    expect(r.advanced(srv(0), 60).p[2]).toBeCloseTo(48, 0);
  });
});
