/**
 * Private-message caps: how many can go out, how far apart, and when to stop.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("ioredis", async () => ({ default: (await import("./helpers/fake-redis")).FakeRedis }));

import { clearFakeRedis } from "./helpers/fake-redis";
import {
  clearDMFailures,
  dmCaps,
  DM_PAUSE_MS,
  freeDMSlots,
  noteDMFailure,
  pauseDMs,
  reserveDMSlot,
} from "../lib/utils/rate-limiter";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => {
  clearFakeRedis();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-10T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Ask every 20 seconds, like the worker, and note when each message went out. */
async function insist(account: string, forMs: number): Promise<number[]> {
  const sent: number[] = [];
  const end = Date.now() + forMs;
  while (Date.now() < end) {
    if (await reserveDMSlot(account)) sent.push(Date.now());
    vi.setSystemTime(Date.now() + 20_000);
  }
  return sent;
}
const mostWithin = (sent: number[], window: number) =>
  Math.max(...sent.map((start) => sent.filter((at) => at >= start && at < start + window).length));

describe("dmCaps", () => {
  it("is 30 an hour and 200 a day on Instagram unless the environment says otherwise", () => {
    expect(dmCaps("ig1")).toEqual({ hour: 30, day: 200, spread: true });
    vi.stubEnv("IG_DM_MAX_PER_HOUR", "10");
    vi.stubEnv("IG_DM_MAX_PER_DAY", "50");
    expect(dmCaps("ig1")).toEqual({ hour: 10, day: 50, spread: true });
  });

  it("never goes over Meta's ceiling and ignores values that make no sense", () => {
    vi.stubEnv("IG_DM_MAX_PER_HOUR", "5000");
    expect(dmCaps("ig1").hour).toBe(750);
    for (const wrong of ["", "0", "-3", "muchos"]) {
      vi.stubEnv("IG_DM_MAX_PER_HOUR", wrong);
      expect(dmCaps("ig1").hour).toBe(30);
    }
  });

  it("leaves Facebook with Meta's own ceiling", () => {
    expect(dmCaps("fb:1")).toMatchObject({ hour: 750, spread: false });
  });
});

describe("reserveDMSlot", () => {
  it("never passes 30 in any hour nor 200 in any 24 hours", async () => {
    const sent = await insist("ig1", 48 * HOUR);
    expect(mostWithin(sent, HOUR)).toBe(30);
    expect(mostWithin(sent, 24 * HOUR)).toBe(200);
    expect(sent.length).toBeGreaterThanOrEqual(390);
  });

  it("leaves at least a minute between two messages", async () => {
    const sent = await insist("ig1", 3 * HOUR);
    const gaps = sent.slice(1).map((at, i) => at - sent[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MINUTE);
    expect(new Set(gaps).size).toBeGreaterThan(1);
  });

  it("gives one slot when several comments ask at the same time", async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => reserveDMSlot("ig1")));
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it("counts each account on its own", async () => {
    expect(await reserveDMSlot("ig1")).toBe(true);
    expect(await reserveDMSlot("ig2")).toBe(true);
  });

  it("does not space out Facebook", async () => {
    expect(await reserveDMSlot("fb:1")).toBe(true);
    expect(await reserveDMSlot("fb:1")).toBe(true);
    expect(await freeDMSlots("fb:1")).toBe(748);
  });
});

describe("when Instagram refuses messages", () => {
  it("stays quiet for 12 hours and then allows one", async () => {
    await pauseDMs("ig1");
    vi.setSystemTime(Date.now() + DM_PAUSE_MS - 1000);
    expect(await reserveDMSlot("ig1")).toBe(false);
    vi.setSystemTime(Date.now() + 2000);
    expect(await freeDMSlots("ig1")).toBe(1);
    expect(await reserveDMSlot("ig1")).toBe(true);
  });

  it("calls it a block at the fifth refusal in a row, and starts over after a delivery", async () => {
    for (let i = 0; i < 4; i++) expect(await noteDMFailure("ig1")).toBe(false);
    expect(await noteDMFailure("ig1")).toBe(true);
    expect(await noteDMFailure("ig1")).toBe(true);
    await clearDMFailures("ig1");
    expect(await noteDMFailure("ig1")).toBe(false);
  });
});
