import { DurableObject } from "cloudflare:workers";
import {
  CALLBACK_VERIFICATION_MS, MAX_SUBSCRIPTIONS, eventFor, matches,
  type DiscordMessageEnvelope, type RelaySubscription, type RelayVerification,
} from "./state";

type StoredSubscription = RelaySubscription & { verifiedChallenge: string };

export class McpEventsRelay extends DurableObject<Env> {
  private readonly waiting = new Set<() => void>();
  private get store() {
    return this.ctx.storage.kv;
  }

  private prune(now: number) {
    for (const [key, active] of this.store.list<StoredSubscription>({ prefix: "active:" })) {
      if (active.expires <= now) this.store.delete(key);
    }
    for (const [key, pending] of this.store.list<RelayVerification>({ prefix: "verify:" })) {
      if (pending.deadline <= now) this.store.delete(key);
    }
    for (const [key, error] of this.store.list<{ until: number }>({ prefix: "error:" })) {
      if (error.until <= now) this.store.delete(key);
    }
  }

  begin(candidate: RelaySubscription): { challenge: string; deadline: number } | null {
    const now = Date.now();
    this.prune(now);
    const key = "verify:" + candidate.id;
    const existing = this.store.get<RelayVerification>(key);
    if (existing && existing.candidate.secret === candidate.secret) {
      return { challenge: existing.challenge, deadline: existing.deadline };
    }
    const keys = new Set([
      ...Array.from(this.store.list({ prefix: "active:" }), ([k]) => k.slice(7)),
      ...Array.from(this.store.list({ prefix: "verify:" }), ([k]) => k.slice(7)),
    ]);
    if (keys.size >= MAX_SUBSCRIPTIONS && !keys.has(candidate.id)) return null;
    const pending = {
      candidate,
      challenge: crypto.randomUUID(),
      deadline: now + CALLBACK_VERIFICATION_MS,
    };
    this.store.put(key, pending);
    for (const wake of this.waiting) wake();
    return { challenge: pending.challenge, deadline: pending.deadline };
  }

  async pending(): Promise<RelayVerification[]> {
    this.prune(Date.now());
    const read = () => Array.from(this.store.list<RelayVerification>({ prefix: "verify:" }), ([, value]) => value);
    const entries = read();
    if (entries.length || this.waiting.size >= 3) return entries;
    await new Promise<void>((resolve) => {
      const wake = () => {
        this.waiting.delete(wake);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(wake, 20_000);
      this.waiting.add(wake);
    });
    this.prune(Date.now());
    return read();
  }

  verify(id: string, challenge: string, ok: boolean): boolean {
    const key = "verify:" + id;
    const item = this.store.get<RelayVerification>(key);
    if (!item || item.deadline <= Date.now() || item.challenge !== challenge) return false;
    this.ctx.storage.transactionSync(() => {
      if (ok) this.store.put("active:" + id, { ...item.candidate, verifiedChallenge: challenge });
      else this.store.put("error:" + id, { challenge, until: item.deadline });
      this.store.delete(key);
    });
    return true;
  }

  result(id: string, challenge: string): { status: "verified"; expires: number } | { status: "rejected" | "waiting" } {
    const active = this.store.get<StoredSubscription>("active:" + id);
    if (active?.verifiedChallenge === challenge) return { status: "verified", expires: active.expires };
    const errorKey = "error:" + id;
    const error = this.store.get<{ challenge: string; until: number }>(errorKey);
    if (error && error.until <= Date.now()) this.store.delete(errorKey);
    return { status: error?.challenge === challenge ? "rejected" : "waiting" };
  }

  remove(id: string): void {
    this.ctx.storage.transactionSync(() => {
      this.store.delete("verify:" + id);
      this.store.delete("active:" + id);
      this.store.delete("error:" + id);
    });
  }

  deliver(message: DiscordMessageEnvelope, guilds: string[]) {
    const now = Date.now();
    this.prune(now);
    const guildSet = new Set(guilds);
    const data = eventFor(message);
    const jobs: { url: string; secret: string; id: string; event: ReturnType<typeof eventFor> }[] = [];
    for (const [, sub] of this.store.list<StoredSubscription>({ prefix: "active:" })) {
      if (matches(sub, message.data, guildSet, now)) jobs.push({ url: sub.url, secret: sub.secret, id: sub.id, event: data });
    }
    return jobs;
  }
}
