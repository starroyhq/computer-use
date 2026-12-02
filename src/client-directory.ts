import { join } from 'node:path';
import { z } from 'zod';
import type { Client } from './contracts.js';
import { profileNames, readCredential } from './local-profiles.js';
import { atomicJson, matchesHash, readJson } from './storage.js';

// Settings metadata is advisory. Authorization always comes from ClientStore.
export class ClientDirectory {
  private profiles: Map<string, string[]> | undefined;
  private readonly activity = new Map<string, number>();
  private dirty = false;
  private lastActiveId?: string;
  private tail: Promise<void> = Promise.resolve();
  private readonly activityPath: string;

  constructor(
    dataDir: string,
    private readonly credentials: string,
    private readonly clients: ReadonlyMap<string, Client>,
  ) {
    this.activityPath = join(dataDir, 'client-activity.json');
  }
  async load(): Promise<void> {
    try {
      const saved = z.record(z.string(), z.number().int().nonnegative()).parse((await readJson(this.activityPath)) ?? {});
      for (const [id, time] of Object.entries(saved)) if (this.clients.has(id)) this.activity.set(id, time);
    } catch {
      // A missing or damaged activity history must never block access to an authorized client.
    }
    await this.refreshProfiles();
  }
  async refreshProfiles(): Promise<boolean> {
    let next: Map<string, string[]> | undefined;
    try {
      const matched = new Map<string, string[]>();
      for (const profile of await profileNames(this.credentials)) {
        const { credential } = await readCredential(this.credentials, profile);
        if (!credential) continue;
        const client = this.clients.get(credential.clientId);
        if (!client || !matchesHash(credential.token, client.tokenHash)) continue;
        const names = matched.get(client.id) ?? [];
        names.push(profile);
        matched.set(client.id, names);
      }
      next = matched;
    } catch {
      // Unknown directory contents should not label every client as having no local profile.
    }
    const before = this.profiles;
    this.profiles = next;
    if (!before || !next) return before !== next;
    return before.size !== next.size || [...next].some(([id, names]) => names.join(',') !== before.get(id)?.join(','));
  }
  metadata(id: string): { profiles?: string[]; lastUsedAt?: number } {
    const time = this.activity.get(id);
    return {
      ...(this.profiles ? { profiles: [...(this.profiles.get(id) ?? [])] } : {}),
      ...(time === undefined ? {} : { lastUsedAt: time }),
    };
  }
  markUsed(id: string, now: number): boolean {
    const last = this.activity.get(id);
    if (this.lastActiveId === id && last !== undefined && now >= last && now - last < 60_000) return false;
    this.lastActiveId = id;
    this.activity.set(id, now);
    this.dirty = true;
    return true;
  }
  forget(id: string): void {
    this.profiles?.delete(id);
    if (this.activity.delete(id)) this.dirty = true;
  }
  flush(): Promise<void> {
    this.tail = this.tail.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await atomicJson(this.activityPath, Object.fromEntries(this.activity));
      } catch {
        this.dirty = true;
      }
    });
    return this.tail;
  }
}
