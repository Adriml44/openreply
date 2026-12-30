/** The few Redis commands the caps and the waiting room use, in memory and on the test's clock. */
type Entry = { value: unknown; expiresAt?: number };
const store = new Map<string, Entry>();

function read<T>(key: string): T | undefined {
  const entry = store.get(key);
  if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry?.value as T | undefined;
}
function open<T>(key: string, empty: () => T): T {
  const found = read<T>(key);
  if (found !== undefined) return found;
  const value = empty();
  store.set(key, { value });
  return value;
}
const zset = (key: string) => open(key, () => new Map<string, number>());
const hash = (key: string) => open(key, () => new Map<string, string>());
const ordered = (key: string) =>
  [...zset(key)].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));

function inRange(score: number, min: string | number, max: string | number): boolean {
  const limit = (raw: string | number) => {
    const text = String(raw);
    const open = text.startsWith("(");
    const body = open ? text.slice(1) : text;
    return { open, value: body === "-inf" ? -Infinity : body === "+inf" ? Infinity : Number(body) };
  };
  const low = limit(min);
  const high = limit(max);
  return (low.open ? score > low.value : score >= low.value) && (high.open ? score < high.value : score <= high.value);
}

export function clearFakeRedis(): void {
  store.clear();
}

export class FakeRedis {
  async get(key: string) {
    return read<string>(key) ?? null;
  }
  async set(key: string, value: string, ...options: (string | number)[]) {
    if (options.includes("NX") && read(key) !== undefined) return null;
    const px = options.indexOf("PX");
    store.set(key, { value, expiresAt: px >= 0 ? Date.now() + Number(options[px + 1]) : undefined });
    return "OK";
  }
  async del(key: string) {
    return store.delete(key) ? 1 : 0;
  }
  async incr(key: string) {
    const next = Number(read<string>(key) ?? 0) + 1;
    store.set(key, { value: String(next) });
    return next;
  }
  async pexpire(key: string, ms: number) {
    const entry = store.get(key);
    if (entry) entry.expiresAt = Date.now() + ms;
    return entry ? 1 : 0;
  }
  async zadd(key: string, score: number, member: string) {
    zset(key).set(member, score);
    return 1;
  }
  async zrem(key: string, member: string) {
    return zset(key).delete(member) ? 1 : 0;
  }
  async zcard(key: string) {
    return zset(key).size;
  }
  async zcount(key: string, min: string | number, max: string | number) {
    return ordered(key).filter(([, score]) => inRange(score, min, max)).length;
  }
  async zrangebyscore(key: string, min: string | number, max: string | number) {
    return ordered(key).filter(([, score]) => inRange(score, min, max)).map(([member]) => member);
  }
  async zremrangebyscore(key: string, min: string | number, max: string | number) {
    const out = await this.zrangebyscore(key, min, max);
    for (const member of out) zset(key).delete(member);
    return out.length;
  }
  async zrevrange(key: string) {
    return ordered(key).reverse().map(([member]) => member);
  }
  async hset(key: string, field: string, value: string) {
    hash(key).set(field, value);
    return 1;
  }
  async hget(key: string, field: string) {
    return hash(key).get(field) ?? null;
  }
  async hmget(key: string, ...fields: string[]) {
    return fields.map((field) => hash(key).get(field) ?? null);
  }
  async hdel(key: string, field: string) {
    return hash(key).delete(field) ? 1 : 0;
  }
  async sadd(key: string, member: string) {
    open(key, () => new Set<string>()).add(member);
    return 1;
  }
  async smembers(key: string) {
    return [...open(key, () => new Set<string>())];
  }
  multi() {
    const steps: (() => Promise<unknown>)[] = [];
    const chain = {
      hset: (k: string, f: string, v: string) => (steps.push(() => this.hset(k, f, v)), chain),
      zadd: (k: string, s: number, m: string) => (steps.push(() => this.zadd(k, s, m)), chain),
      sadd: (k: string, m: string) => (steps.push(() => this.sadd(k, m)), chain),
      exec: async () => {
        for (const step of steps) await step();
      },
    };
    return chain;
  }
}
