import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { xSessionPool } from './extractors/sessionPool.js';
import { fetchTweetDetail, runMonitoring } from './main.js';
import type { ExtractorMode, MonitoringInput, SearchTabOption, SortByOption } from './types.js';
import { logger as log } from './utils/logger.js';

export interface ServerRuntimeConfig {
    port?: number;
    apiSecretKey?: string;
    maxConcurrentJobs?: number;
    maxQueuedJobs?: number;
    dataDir?: string;
}

class JobSemaphore {
    private active = 0;
    private readonly queue: Array<{
        resolve: (release: () => void) => void;
        reject: (err: Error) => void;
    }> = [];

    constructor(
        private readonly maxConcurrent: number,
        private readonly maxQueued: number,
    ) {}

    async acquire(): Promise<() => void> {
        if (this.active < this.maxConcurrent) {
            this.active += 1;
            return () => this.release();
        }

        if (this.queue.length >= this.maxQueued) {
            throw new Error('QUEUE_FULL');
        }

        return new Promise<() => void>((resolve, reject) => {
            this.queue.push({ resolve, reject });
        });
    }

    private release(): void {
        const next = this.queue.shift();
        if (next) {
            next.resolve(() => this.release());
            return;
        }
        this.active = Math.max(0, this.active - 1);
    }

    getStats(): { activeJobs: number; queuedJobs: number; maxConcurrent: number } {
        return {
            activeJobs: this.active,
            queuedJobs: this.queue.length,
            maxConcurrent: this.maxConcurrent,
        };
    }
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Workspace-Id',
    });
    res.end(JSON.stringify(payload, null, 2));
}

function headerString(headers: http.IncomingHttpHeaders, name: string): string | undefined {
    const raw = headers[name.toLowerCase()];
    if (Array.isArray(raw)) {
        return raw[0]?.trim();
    }
    return typeof raw === 'string' ? raw.trim() : undefined;
}

function authenticateRequest(
    req: http.IncomingMessage,
    apiSecretKey: string,
): { authorized: boolean; tenantPrefix?: string } {
    const workspaceHeader = headerString(req.headers, 'x-workspace-id');
    const tenantPrefix = workspaceHeader ? `ws_${workspaceHeader}` : undefined;

    if (!apiSecretKey) {
        return { authorized: true, tenantPrefix };
    }

    const xApiKey = headerString(req.headers, 'x-api-key');
    const authHeader = headerString(req.headers, 'authorization');
    const bearer =
        authHeader && authHeader.toLowerCase().startsWith('bearer ')
            ? authHeader.slice(7).trim()
            : '';

    if (xApiKey === apiSecretKey || bearer === apiSecretKey) {
        return { authorized: true, tenantPrefix };
    }

    return { authorized: false };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Partial<MonitoringInput>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) {
        return {};
    }
    return JSON.parse(raw) as Partial<MonitoringInput>;
}

function parseModeParam(val: string | null): ExtractorMode {
    if (
        val === 'auto-hybrid' ||
        val === 'playwright-session' ||
        val === 'syndication' ||
        val === 'mock-demo'
    ) {
        return val;
    }
    return 'auto-hybrid';
}

function parseSortParam(val: string | null): SortByOption {
    if (
        val === 'recent' ||
        val === 'velocity' ||
        val === 'virality' ||
        val === 'controversy' ||
        val === 'views'
    ) {
        return val;
    }
    return 'recent';
}

function parseTabParam(val: string | null): SearchTabOption {
    return val === 'top' ? 'top' : 'live';
}

export function createXWatchdogServer(config: ServerRuntimeConfig = {}): http.Server {
    const apiSecretKey = (config.apiSecretKey ?? process.env.API_SECRET_KEY ?? '').trim();
    const maxConcurrent = Math.max(
        1,
        config.maxConcurrentJobs ?? Number(process.env.MAX_CONCURRENT_JOBS ?? 3),
    );
    const maxQueued = Math.max(
        0,
        config.maxQueuedJobs ?? Number(process.env.MAX_QUEUED_JOBS ?? 12),
    );

    const semaphore = new JobSemaphore(maxConcurrent, maxQueued);

    return http.createServer(async (req, res) => {
        const method = req.method ?? 'GET';
        const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
        const pathname = parsedUrl.pathname;

        if (method === 'OPTIONS') {
            sendJson(res, 200, { ok: true });
            return;
        }

        if (method === 'GET' && pathname === '/health') {
            sendJson(res, 200, {
                status: 'ok',
                service: 'x-keyword-watchdog',
                hosting: 'self-hosted',
                concurrency: semaphore.getStats(),
                sessionPool: xSessionPool.getStatus(),
                timestamp: new Date().toISOString(),
            });
            return;
        }

        const auth = authenticateRequest(req, apiSecretKey);
        if (!auth.authorized) {
            sendJson(res, 401, {
                error: 'Acces refuse. Fournissez X-API-Key ou Authorization: Bearer.',
            });
            return;
        }

        const runProtected = async <T>(work: () => Promise<T>): Promise<void> => {
            let release: (() => void) | undefined;
            try {
                release = await semaphore.acquire();
            } catch {
                sendJson(res, 429, {
                    error: 'Capacite maximale temporairement atteinte. Reessayez dans quelques secondes.',
                });
                return;
            }

            try {
                const payload = await work();
                sendJson(res, 200, payload);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                log.error(`Erreur API X (${pathname}) : ${message}`);
                sendJson(res, 500, { error: message });
            } finally {
                release();
            }
        };

        // 1. POST /v1/monitor (ou alias /monitor)
        if (method === 'POST' && (pathname === '/v1/monitor' || pathname === '/monitor')) {
            let body: Partial<MonitoringInput>;
            try {
                body = await readJsonBody(req);
            } catch {
                sendJson(res, 400, { error: 'Corps JSON invalide.' });
                return;
            }

            await runProtected(() =>
                runMonitoring(body, {
                    tenantPrefix: auth.tenantPrefix,
                    dataDir: config.dataDir,
                }),
            );
            return;
        }

        // 2. GET /v1/search/tweets
        if (method === 'GET' && pathname === '/v1/search/tweets') {
            const q = parsedUrl.searchParams.get('q')?.trim();
            if (!q) {
                sendJson(res, 400, { error: 'Parametre requis manquant : ?q=<mot-cle>' });
                return;
            }
            const limit = Number(parsedUrl.searchParams.get('limit') ?? 25);
            const maxAgeHours = Number(parsedUrl.searchParams.get('maxAgeHours') ?? 48);
            const tab = parseTabParam(parsedUrl.searchParams.get('tab'));
            const sortBy = parseSortParam(parsedUrl.searchParams.get('sortBy'));
            const extractorMode = parseModeParam(parsedUrl.searchParams.get('mode'));

            await runProtected(() =>
                runMonitoring(
                    {
                        keywords: [q],
                        searchTab: tab,
                        sortBy,
                        maxAgeHours,
                        maxTweetsPerTarget: limit,
                        deduplicateAcrossRuns: false,
                        extractorMode,
                    },
                    { tenantPrefix: auth.tenantPrefix, dataDir: config.dataDir },
                ),
            );
            return;
        }

        // 3. GET /v1/profile/tweets
        if (method === 'GET' && pathname === '/v1/profile/tweets') {
            const username = parsedUrl.searchParams.get('username')?.trim();
            if (!username) {
                sendJson(res, 400, { error: 'Parametre requis manquant : ?username=<handle>' });
                return;
            }
            const limit = Number(parsedUrl.searchParams.get('limit') ?? 25);
            const extractorMode = parseModeParam(parsedUrl.searchParams.get('mode'));

            await runProtected(() =>
                runMonitoring(
                    {
                        profiles: [username],
                        maxAgeHours: 0,
                        maxHashtags: 0,
                        maxTweetsPerTarget: limit,
                        deduplicateAcrossRuns: false,
                        extractorMode,
                    },
                    { tenantPrefix: auth.tenantPrefix, dataDir: config.dataDir },
                ),
            );
            return;
        }

        // 4. GET /v1/tweet/detail
        if (method === 'GET' && pathname === '/v1/tweet/detail') {
            const tweetUrl = parsedUrl.searchParams.get('url')?.trim();
            if (!tweetUrl) {
                sendJson(res, 400, { error: 'Parametre requis manquant : ?url=<url_tweet>' });
                return;
            }
            const extractorMode = parseModeParam(parsedUrl.searchParams.get('mode'));

            await runProtected(() =>
                fetchTweetDetail(tweetUrl, extractorMode, {
                    tenantPrefix: auth.tenantPrefix,
                    dataDir: config.dataDir,
                }),
            );
            return;
        }

        sendJson(res, 404, {
            error: 'Route introuvable. Consultez openapi.yaml (/health, POST /v1/monitor, GET /v1/search/tweets, GET /v1/profile/tweets, GET /v1/tweet/detail).',
        });
    });
}

async function startStandaloneServer(): Promise<void> {
    const port = Number(process.env.PORT ?? 3002);
    const server = createXWatchdogServer({ port });

    server.listen(port, '0.0.0.0', () => {
        log.info(`API Auto-Hebergee X Watchdog demarree sur http://0.0.0.0:${port}`);
        if (!process.env.API_SECRET_KEY) {
            log.warning('API_SECRET_KEY non definie : mode developpement local ouvert.');
        }
    });

    const shutdown = async () => {
        server.close();
        await xSessionPool.close();
        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

const isEntrypoint =
    Boolean(process.argv[1]) &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
    await startStandaloneServer();
}
