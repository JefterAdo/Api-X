import type { RawXTweet, XExtractionTarget } from '../types.js';
import { logger as log } from '../utils/logger.js';
import { xSessionPool, type XSessionAccount } from './sessionPool.js';
import { parseXGraphQlPayloadIntoMap } from './xParser.js';

const GRAPHQL_ENDPOINTS = [
    '/SearchTimeline',
    '/UserTweets',
    '/UserTweetsAndReplies',
    '/TweetDetail',
];

function isRelevantXGraphQl(url: string): boolean {
    if (!url.includes('/i/api/graphql/')) {
        return false;
    }
    return GRAPHQL_ENDPOINTS.some((op) => url.includes(op));
}

function jitterMs(min = 900, max = 1_650): number {
    return Math.floor(min + Math.random() * (max - min));
}

export interface PlaywrightXResult {
    tweets: RawXTweet[];
    sessionLabel: string;
    authWallDetected: boolean;
    challengeDetected: boolean;
    rateLimitHit: boolean;
}

export async function fetchTargetViaPlaywrightX(
    target: XExtractionTarget,
    session: XSessionAccount,
    maxTweets: number,
): Promise<PlaywrightXResult> {
    const mergedTweets = new Map<string, RawXTweet>();
    const capturedPayloads: string[] = [];
    const pendingReads: Promise<void>[] = [];
    let authWallDetected = false;
    let challengeDetected = false;
    let rateLimitHit = false;

    await xSessionPool.withSessionContext(session, async (context) => {
        const page = await context.newPage();

        try {
            await page.route('**/*', (route) => {
                const type = route.request().resourceType();
                if (type === 'media' || type === 'image' || type === 'font') {
                    return route.abort();
                }
                return route.continue();
            });

            page.on('response', (response) => {
                const url = response.url();
                if (!isRelevantXGraphQl(url)) {
                    return;
                }

                const headers = response.headers();
                const remainingRaw = headers['x-rate-limit-remaining'];
                const resetRaw = headers['x-rate-limit-reset'];
                const remaining = remainingRaw !== undefined ? Number(remainingRaw) : undefined;
                const resetSec = resetRaw !== undefined ? Number(resetRaw) : undefined;

                if (response.status() === 429) {
                    rateLimitHit = true;
                    xSessionPool.recordRateLimit(session.label, 0, resetSec, true);
                    return;
                }

                if (remaining !== undefined && Number.isFinite(remaining)) {
                    xSessionPool.recordRateLimit(session.label, remaining, resetSec, false);
                }

                if (response.status() >= 400) {
                    return;
                }

                const task = response
                    .text()
                    .then((body) => {
                        if (body && body.length > 2) {
                            capturedPayloads.push(body);
                        }
                    })
                    .catch(() => undefined);
                pendingReads.push(task);
            });

            log.info(`Playwright ouverture cible X (${session.label}) : ${target.url}`);
            const firstGraphQl = page
                .waitForResponse(
                    (res) => isRelevantXGraphQl(res.url()) && (res.status() === 200 || res.status() === 429),
                    { timeout: 16_000 },
                )
                .catch(() => null);

            await page
                .goto(target.url, { waitUntil: 'domcontentloaded', timeout: 28_000 })
                .catch((err) => {
                    log.debug(`Navigation partielle sur ${target.url}: ${String(err)}`);
                });

            await firstGraphQl;
            await page.waitForTimeout(jitterMs(700, 1_200));

            const currentUrl = page.url();
            if (currentUrl.includes('/i/flow/login') || currentUrl.includes('/login')) {
                authWallDetected = true;
                xSessionPool.markSessionDisabled(
                    session.label,
                    'Session expiree (redirection /i/flow/login). Rafraichissez auth_token et ct0.',
                );
                return;
            }

            if (currentUrl.includes('/account/access') || currentUrl.includes('/i/flow/consent')) {
                challengeDetected = true;
                xSessionPool.markSessionDisabled(
                    session.label,
                    `Verification de compte demandee par X (${currentUrl}).`,
                );
                return;
            }

            await Promise.allSettled(pendingReads.splice(0));

            const scrollRounds = maxTweets > 20 ? 3 : 1;
            for (let round = 0; round < scrollRounds; round++) {
                for (const payload of capturedPayloads.splice(0)) {
                    parseXGraphQlPayloadIntoMap(
                        payload,
                        { targetMatched: target.label, sourceType: target.sourceType },
                        mergedTweets,
                    );
                }

                if (mergedTweets.size >= maxTweets || rateLimitHit) {
                    break;
                }

                await page
                    .evaluate(() => {
                        window.scrollBy(0, window.innerHeight * 2);
                    })
                    .catch(() => undefined);
                await page.waitForTimeout(jitterMs(1_100, 1_800));
                await Promise.allSettled(pendingReads.splice(0));
            }

            for (const payload of capturedPayloads.splice(0)) {
                parseXGraphQlPayloadIntoMap(
                    payload,
                    { targetMatched: target.label, sourceType: target.sourceType },
                    mergedTweets,
                );
            }
        } finally {
            await page.close().catch(() => undefined);
        }
    });

    return {
        tweets: Array.from(mergedTweets.values()).slice(0, maxTweets),
        sessionLabel: session.label,
        authWallDetected,
        challengeDetected,
        rateLimitHit,
    };
}
