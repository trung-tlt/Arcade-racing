import { describe, expect, it } from 'vitest';
import { dataHash } from '../src/shared/dataHash';
import {
  MAX_MESSAGE_CHARS,
  PROTOCOL_VERSION,
  decodeCorrection,
  encodeCorrection,
  parseClientMessage,
  parseServerMessage,
  sanitizeName,
} from '../src/shared/protocol';

const join = { t: 'join', v: PROTOCOL_VERSION, hash: 'abc', name: 'Linh', car: 'kestrel_gt', room: 'abc12' };
const ok = (m: unknown): ReturnType<typeof parseClientMessage> => parseClientMessage(JSON.stringify(m));

describe('client message validation', () => {
  it('accepts a join and normalises the room code and name', () => {
    const r = ok({ ...join, name: '  <b>Linh</b>\n', room: 'ab-c12!' });
    expect(r.ok).toBe(true);
    if (r.ok && r.msg.t === 'join') {
      expect(r.msg.room).toBe('ABC12');
      expect(r.msg.name).toBe('bLinh/b');
    }
  });

  it('clamps input ranges and rejects non-numbers', () => {
    const r = ok({ t: 'input', tick: 7, throttle: 5, brake: -2, steer: 9, drift: 1, nitro: true, fire: 'yes' });
    expect(r).toEqual({
      ok: true,
      msg: {
        t: 'input',
        tick: 7,
        throttle: 1,
        brake: 0,
        steer: 1,
        drift: false,
        nitro: true,
        fire: false,
        fireSecondary: false,
      },
    });
    expect(ok({ t: 'input', tick: 1, throttle: 'a', brake: 0, steer: 0 }).ok).toBe(false);
    expect(parseClientMessage('{"t":"input","tick":1,"throttle":1e999,"brake":0,"steer":0}').ok).toBe(false);
    expect(ok({ t: 'input', tick: -1, throttle: 0, brake: 0, steer: 0 }).ok).toBe(false);
    expect(ok({ t: 'input', tick: 1.5, throttle: 0, brake: 0, steer: 0 }).ok).toBe(false);
  });

  it('rejects junk, oversize and unknown types', () => {
    expect(parseClientMessage('not json').ok).toBe(false);
    expect(parseClientMessage('42').ok).toBe(false);
    expect(parseClientMessage('null').ok).toBe(false);
    expect(ok({ t: 'nope' }).ok).toBe(false);
    expect(parseClientMessage('x'.repeat(MAX_MESSAGE_CHARS + 1)).ok).toBe(false);
    expect(ok({ ...join, room: '!!!' }).ok).toBe(false);
    expect(ok({ ...join, laps: 'many' }).ok).toBe(false);
  });

  it('caps laps and sanitises names', () => {
    const r = ok({ ...join, laps: 99 });
    if (r.ok && r.msg.t === 'join') expect(r.msg.laps).toBe(9);
    expect(sanitizeName('', 16, 'Player')).toBe('Player');
    expect(sanitizeName('x'.repeat(40), 16, 'P')).toHaveLength(16);
  });

  it('a ping carries the client stats, clamped; a malformed block is dropped but the ping stays', () => {
    const cs = {
      sec: 2,
      frames: 120,
      hitches: 1,
      over50: 3,
      snaps: 0,
      maxErrM: 0.9,
      nearOver50: 2,
      holds: 0,
      catchUps: 1,
      interpMs: 120,
      deep: 0,
    };
    const good = ok({ t: 'ping', c: 5, rtt: 50, cs });
    expect(good.ok && good.msg).toEqual({ t: 'ping', c: 5, rtt: 50, cs });
    const huge = ok({ t: 'ping', c: 5, cs: { ...cs, frames: 1e12 } });
    expect(huge.ok && huge.msg.t === 'ping' && huge.msg.cs?.frames).toBe(1e6);
    const partial = ok({ t: 'ping', c: 5, cs: { sec: 2 } });
    expect(partial.ok && partial.msg).toEqual({ t: 'ping', c: 5 });
  });

  it('a ping carries at most 4 well-formed correction records; malformed ones are dropped', () => {
    const f = {
      tick: 900,
      kind: 2,
      errM: 4.1,
      errDeg: 3.2,
      fwd: -3.9,
      lat: 1.1,
      up: 0.2,
      dvFwd: -2,
      dvLat: 0.5,
      dvUp: 0,
      spd: 78,
      sfl: 32,
      lfl: 0,
      lead: 9,
      since: 40,
      near: 0,
    };
    const a = encodeCorrection(f);
    const bad = [...a];
    bad[2] = Number.NaN;
    const good = ok({ t: 'ping', c: 5, fix: [a, bad, a.slice(1), a, a, a, a] });
    // The first 4 are read; the NaN one and the short one are dropped.
    expect(good.ok && good.msg.t === 'ping' && good.msg.fix?.length).toBe(2);
    expect(good.ok && good.msg.t === 'ping' && good.msg.fix?.map(decodeCorrection)[0]).toEqual(f);
    const none = ok({ t: 'ping', c: 5, fix: 'nope' });
    expect(none.ok && none.msg).toEqual({ t: 'ping', c: 5 });
    // Four records next to a full stats block still fit in one message.
    const cs = { sec: 2.03, frames: 121, hitches: 0, over50: 30, snaps: 9, maxErrM: 22.41, nearOver50: 3, holds: 2 };
    const full = {
      t: 'ping',
      c: 123456.789,
      rtt: 95,
      cs: { ...cs, catchUps: 4, interpMs: 250, deep: 1 },
      fix: Array(4).fill(a),
    };
    expect(JSON.stringify(full).length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });

  it('a settings message carries the bots toggle as a boolean only', () => {
    const on = ok({ t: 'settings', bots: true });
    expect(on.ok && on.msg.t === 'settings' && on.msg.bots).toBe(true);
    const none = ok({ t: 'settings', laps: 2 });
    expect(none.ok && none.msg.t === 'settings' && 'bots' in none.msg).toBe(false);
    expect(ok({ t: 'settings', bots: 'yes' }).ok).toBe(false);
  });

  it('parses a server message and survives garbage', () => {
    expect(parseServerMessage('{"t":"pong","c":1,"s":2}')).toEqual({ t: 'pong', c: 1, s: 2 });
    expect(parseServerMessage('garbage')).toBeNull();
    expect(parseServerMessage('{"x":1}')).toBeNull();
  });

  it('data hash is stable', () => {
    expect(dataHash()).toBe(dataHash());
    expect(dataHash()).toMatch(/^[0-9a-f]{8}$/);
  });
});
