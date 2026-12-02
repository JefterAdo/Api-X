import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDataDir, SeenTweetsStore } from './deduplication/seenStore.js';
import { fetchMockXTweets } from './extractors/mockExtractor.js';
import { fetchTargetViaPlaywrightX } from './extractors/playwrightExtractor.js';
import { buildXExtractionTargets } from './extractors/queryBuilder.js';
import { xSessionPool } from './extractors/sessionPool.js';
import { fetchTweetViaSyndication } from './extractors/syndicationExtractor.js';
import { filterAndScoreTweets, sortTweets } from './filters/tweetFilter.js';
import type {
    ExtractionDiagnostics,
    ExtractorMode,
    MonitoringInput,
    MonitoringRunSummary,
    NormalizedXTweet,
    RawXTweet,
} from './types.js';
import { logger as log } from './utils/logger.js';

export interface RunMonitoringOptions {
    now?: Date;
    saveRunReport?: boolean;
    tenantPrefix?: string;
    dataDir?: string;
}

function cleanList(values?: string[]): string[] {
    if (!Array.isArray(values)) {
        return [];
    }
    return values.map((v) => String(v).trim()).filter(Boolean);
}

export function normalizeInput(raw: Partial<MonitoringInput> | null | undefined): MonitoringInput {
    const keywords = cleanList(raw?.keywords);
    const profiles = cleanList(raw?.profiles).map((p) => p.replace(/^@+/, ''));
    const tweetUrls = cleanList(raw?.tweetUrls);

    if (keywords.length === 0 && profiles.length === 0 && tweetUrls.length === 0) {
        keywords.push('veille technologique');
        log.warning(
            'Aucune cible fournie (keywords/profiles/tweetUrls) : utilisation du mot-cle par defaut "veille technologique".',
        );
    }

    return {
        keywords,
        profiles,
        tweetUrls,
        searchTab: raw?.searchTab === 'top' ? 'top' : 'live',
        excludeRetweets: raw?.excludeRetweets ?? true,
        excludeReplies: raw?.excludeReplies ?? false,
        language: raw?.language?.trim() || undefined,
        sortBy: raw?.sortBy ?? 'recent',
        maxAgeHours: raw?.maxAgeHours ?? 48,
        startDate: raw?.startDate?.trim() || undefined,
        endDate: raw?.endDate?.trim() || undefined,
        mustIncludeAll: cleanList(raw?.mustIncludeAll),
        excludeWords: cleanList(raw?.excludeWords),
        maxHashtags: raw?.maxHashtags ?? 10,
        minViews: raw?.minViews ?? 0,
        minLikes: raw?.minLikes ?? 0,
        minReplies: raw?.minReplies ?? 0,
        minRetweets: raw?.minRetweets ?? 0,
        minQuotes: raw?.minQuotes ?? 0,
        minViralityScore: raw?.minViralityScore ?? 0,
        minControversyRatio: raw?.minControversyRatio ?? 0,
        deduplicateAcrossRuns: raw?.deduplicateAcrossRuns ?? true,
        workspaceId: raw?.workspaceId?.trim() || 'default',
        maxTweetsPerTarget: Math.min(Math.max(raw?.maxTweetsPerTarget ?? 25, 1), 200),
        extractorMode: raw?.extractorMode ?? 'auto-hybrid',
        proxyUrl: raw?.proxyUrl?.trim() || undefined,
        cookiesJson: raw?.cookiesJson?.trim() || undefined,
        webhookUrl: raw?.webhookUrl?.trim() || undefined,
    };
}

function resolveDefaultProxy(input: MonitoringInput): string | undefined {
    if (input.proxyUrl) {
        return input.proxyUrl;
    }
    if (process.env.PROXY_URL && process.env.PROXY_URL.trim().length > 0) {
        return process.env.PROXY_URL.trim();
    }
    return undefined;
}

async function collectRawTweets(
    input: MonitoringInput,
    now: Date,
): Promise<{
    rawTweets: RawXTweet[];
    activeMode: ExtractorMode;
    diagnostics: ExtractionDiagnostics;
}> {
    const diagnostics: ExtractionDiagnostics = {
        playwrightTargetsAttempted: 0,
        syndicationTargetsAttempted: 0,
        sessionsUsed: [],
        rateLimitsHit: 0,
        authWallDetected: 0,
        challengesDetected: 0,
    };

    const mode = input.extractorMode ?? 'auto-hybrid';
    if (mode === 'mock-demo') {
        return {
            rawTweets: fetchMockXTweets(input, now),
            activeMode: 'mock-demo',
            diagnostics,
        };
    }

    const proxyUrl = resolveDefaultProxy(input);
    const targets = buildXExtractionTargets(input);
    const maxTweets = input.maxTweetsPerTarget ?? 25;
    const collected: RawXTweet[] = [];
    const sessionsUsedSet = new Set<string>();

    for (const target of targets) {
        // Pour un tweet unitaire en mode syndication ou auto-hybrid sans session, essai rapide sans cookies
        if (target.sourceType === 'tweet_detail' && mode === 'syndication') {
            diagnostics.syndicationTargetsAttempted += 1;
            const single = await fetchTweetViaSyndication(target, proxyUrl);
            if (single) {
                collected.push(single);
            }
            continue;
        }

        const session = xSessionPool.selectAvailableSession(input.cookiesJson, proxyUrl);
        if (!session) {
            if (target.sourceType === 'tweet_detail') {
                diagnostics.syndicationTargetsAttempted += 1;
                const single = await fetchTweetViaSyndication(target, proxyUrl);
                if (single) {
                    collected.push(single);
                }
                continue;
            }

            diagnostics.authWallDetected += 1;
            log.warning(
                `Aucune session X active disponible pour "${target.label}". Renseignez cookies.json (auth_token + ct0) ou X_COOKIES_JSON.`,
            );
            continue;
        }

        diagnostics.playwrightTargetsAttempted += 1;
        sessionsUsedSet.add(session.label);

        const res = await fetchTargetViaPlaywrightX(target, session, maxTweets);
        if (res.rateLimitHit) {
            diagnostics.rateLimitsHit += 1;
        }
        if (res.authWallDetected) {
            diagnostics.authWallDetected += 1;
        }
        if (res.challengeDetected) {
            diagnostics.challengesDetected += 1;
        }

        if (res.tweets.length > 0) {
            collected.push(...res.tweets);
        } else if (target.sourceType === 'tweet_detail') {
            diagnostics.syndicationTargetsAttempted += 1;
            const fallbackSingle = await fetchTweetViaSyndication(target, proxyUrl);
            if (fallbackSingle) {
                collected.push(fallbackSingle);
            }
        }
    }

    diagnostics.sessionsUsed = Array.from(sessionsUsedSet);
    return {
        rawTweets: collected,
        activeMode: mode,
        diagnostics,
    };
}

async function dispatchWebhook(
    webhookUrl: string | undefined,
    summary: MonitoringRunSummary,
    tweets: NormalizedXTweet[],
): Promise<boolean> {
    if (!webhookUrl) {
        return false;
    }

    try {
        const resp = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ summary, tweets }),
        });
        if (!resp.ok) {
            log.warning(`Webhook X HTTP ${resp.status}`);
            return false;
        }
        log.info(`Webhook X livre (${tweets.length} tweets).`);
        return true;
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log.warning(`Echec envoi webhook X : ${msg}`);
        return false;
    }
}

export async function runMonitoring(
    overrideInput?: Partial<MonitoringInput>,
    options: RunMonitoringOptions = {},
): Promise<{ summary: MonitoringRunSummary; tweets: NormalizedXTweet[] }> {
    const now = options.now ?? new Date();
    const startedAt = new Date().toISOString();
    const input = normalizeInput(overrideInput);

    const effectiveWorkspaceId = options.tenantPrefix
        ? `${options.tenantPrefix}:${input.workspaceId ?? 'default'}`
        : (input.workspaceId ?? 'default');

    const requestedMode = input.extractorMode ?? 'auto-hybrid';
    const { rawTweets, activeMode, diagnostics } = await collectRawTweets(input, now);

    const filterResult = filterAndScoreTweets(rawTweets, input, now);

    const seenStore = new SeenTweetsStore(effectiveWorkspaceId, options.dataDir);
    const { newTweets, duplicatesSkipped } = await seenStore.applyAndPersist(
        filterResult.accepted,
        input.deduplicateAcrossRuns ?? true,
        now,
    );

    const sortBy = input.sortBy ?? 'recent';
    const sortedTweets = sortTweets(newTweets, sortBy);

    const finishedAt = new Date().toISOString();
    const summary: MonitoringRunSummary = {
        startedAt,
        finishedAt,
        workspaceId: effectiveWorkspaceId,
        requestedMode,
        activeMode,
        sortBy,
        keywordsProcessed: input.keywords ?? [],
        profilesProcessed: input.profiles ?? [],
        totalRawFetched: rawTweets.length,
        rejectedByDate: filterResult.rejectedByDate,
        rejectedBySpamOrKeywords: filterResult.rejectedBySpamOrKeywords,
        rejectedByEngagement: filterResult.rejectedByEngagement,
        duplicatesSkipped,
        totalAccepted: sortedTweets.length,
        authWallDetected: diagnostics.authWallDetected > 0,
        challengeDetected: diagnostics.challengesDetected > 0,
        diagnostics,
        rejectionBreakdown: filterResult.rejectionBreakdown,
        webhookDelivered: false,
    };

    summary.webhookDelivered = await dispatchWebhook(input.webhookUrl, summary, sortedTweets);

    if (options.saveRunReport) {
        const runsDir = path.join(resolveDataDir(options.dataDir), 'runs');
        await mkdir(runsDir, { recursive: true });
        await writeFile(
            path.join(runsDir, 'latest-run.json'),
            JSON.stringify({ summary, tweets: sortedTweets }, null, 2),
            'utf-8',
        );
    }

    log.info('Veille X terminee', {
        workspaceId: summary.workspaceId,
        activeMode: summary.activeMode,
        totalRawFetched: summary.totalRawFetched,
        totalAccepted: summary.totalAccepted,
        duplicatesSkipped: summary.duplicatesSkipped,
        authWallDetected: summary.authWallDetected,
    });

    return { summary, tweets: sortedTweets };
}

export async function fetchTweetDetail(
    tweetUrl: string,
    mode: ExtractorMode = 'auto-hybrid',
    options: RunMonitoringOptions = {},
): Promise<{
    found: boolean;
    tweets: NormalizedXTweet[];
    authWallDetected: boolean;
}> {
    const { summary, tweets } = await runMonitoring(
        {
            tweetUrls: [tweetUrl],
            maxAgeHours: 0,
            maxHashtags: 0,
            excludeRetweets: false,
            excludeReplies: false,
            deduplicateAcrossRuns: false,
            maxTweetsPerTarget: 25,
            extractorMode: mode,
        },
        options,
    );

    return {
        found: tweets.length > 0,
        tweets,
        authWallDetected: summary.authWallDetected,
    };
}

async function loadCliConfig(): Promise<Partial<MonitoringInput>> {
    const configFlagIdx = process.argv.indexOf('--config');
    const configPath =
        configFlagIdx >= 0 && process.argv[configFlagIdx + 1]
            ? path.resolve(process.argv[configFlagIdx + 1])
            : path.resolve('configs/exemple-veille-x.json');

    try {
        const content = await readFile(configPath, 'utf-8');
        return JSON.parse(content) as Partial<MonitoringInput>;
    } catch {
        return {};
    }
}

const isEntrypoint =
    Boolean(process.argv[1]) &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
    try {
        const cliInput = await loadCliConfig();
        const result = await runMonitoring(cliInput, { saveRunReport: true });
        console.log(JSON.stringify(result.summary, null, 2));
    } finally {
        await xSessionPool.close();
    }
}
