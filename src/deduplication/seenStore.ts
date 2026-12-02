import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { NormalizedXTweet } from '../types.js';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

type SeenIdsMap = Record<string, string>;

const tenantLocks = new Map<string, Promise<void>>();

export function resolveDataDir(overrideDir?: string): string {
    return path.resolve(overrideDir || process.env.DATA_DIR || 'data');
}

export function sanitizeWorkspaceId(workspaceId?: string): string {
    const raw = (workspaceId ?? 'default').trim().toLowerCase();
    const cleaned = raw.replace(/[^a-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    return cleaned.slice(0, 120) || 'default';
}

async function withTenantLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const previous = tenantLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    tenantLocks.set(
        lockKey,
        previous.then(() => current),
    );

    await previous;
    try {
        return await task();
    } finally {
        release();
        if (tenantLocks.get(lockKey) === current) {
            tenantLocks.delete(lockKey);
        }
    }
}

export class SeenTweetsStore {
    private readonly stateFilePath: string;
    private seenIds: SeenIdsMap = {};
    private loaded = false;

    constructor(workspaceId = 'default', dataDir?: string) {
        const safeWorkspace = sanitizeWorkspaceId(workspaceId);
        const baseDir = path.join(resolveDataDir(dataDir), 'seen-workspaces');
        this.stateFilePath = path.join(baseDir, `${safeWorkspace}.json`);
    }

    async load(now: Date = new Date()): Promise<void> {
        const cutoffMs = now.getTime() - RETENTION_MS;
        const cleaned: SeenIdsMap = {};

        try {
            const raw = await readFile(this.stateFilePath, 'utf-8');
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [tweetId, seenAt] of Object.entries(parsed as SeenIdsMap)) {
                    const seenMs = new Date(seenAt).getTime();
                    if (!Number.isNaN(seenMs) && seenMs >= cutoffMs) {
                        cleaned[tweetId] = seenAt;
                    }
                }
            }
        } catch {
            // Fichier inexistant lors du premier run de ce workspace
        }

        this.seenIds = cleaned;
        this.loaded = true;
    }

    filterNewTweets(
        tweets: NormalizedXTweet[],
        deduplicateAcrossRuns = true,
    ): { newTweets: NormalizedXTweet[]; duplicatesSkipped: number } {
        const seenInBatch = new Set<string>();
        const newTweets: NormalizedXTweet[] = [];
        let duplicatesSkipped = 0;

        for (const tweet of tweets) {
            if (seenInBatch.has(tweet.tweetId)) {
                duplicatesSkipped += 1;
                continue;
            }

            if (deduplicateAcrossRuns && this.loaded && this.seenIds[tweet.tweetId]) {
                duplicatesSkipped += 1;
                continue;
            }

            seenInBatch.add(tweet.tweetId);
            newTweets.push(tweet);
        }

        return { newTweets, duplicatesSkipped };
    }

    async applyAndPersist(
        tweets: NormalizedXTweet[],
        deduplicateAcrossRuns = true,
        now: Date = new Date(),
    ): Promise<{ newTweets: NormalizedXTweet[]; duplicatesSkipped: number }> {
        if (!deduplicateAcrossRuns) {
            return this.filterNewTweets(tweets, false);
        }

        return withTenantLock(this.stateFilePath, async () => {
            await this.load(now);
            const result = this.filterNewTweets(tweets, true);
            if (result.newTweets.length > 0) {
                const timestamp = now.toISOString();
                for (const t of result.newTweets) {
                    this.seenIds[t.tweetId] = timestamp;
                }
                await mkdir(path.dirname(this.stateFilePath), { recursive: true });
                const tempPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
                await writeFile(tempPath, JSON.stringify(this.seenIds, null, 2), 'utf-8');
                await rename(tempPath, this.stateFilePath);
            }
            return result;
        });
    }
}
