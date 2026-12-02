import { gotScraping } from 'got-scraping';
import type { RawXTweet, XExtractionTarget } from '../types.js';
import { logger as log } from '../utils/logger.js';
import { extractTweetIdFromUrl } from './queryBuilder.js';
import { parseSyndicationTweetPayload } from './xParser.js';

function computeSyndicationToken(tweetId: string): string {
    return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

export async function fetchTweetViaSyndication(
    target: XExtractionTarget,
    proxyUrl?: string,
): Promise<RawXTweet | null> {
    const tweetId = target.tweetId ?? extractTweetIdFromUrl(target.url);
    if (!tweetId) {
        return null;
    }

    const token = computeSyndicationToken(tweetId);
    const endpoint = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(tweetId)}&lang=fr&token=${encodeURIComponent(token)}`;

    try {
        const resp = await gotScraping({
            url: endpoint,
            proxyUrl,
            timeout: { request: 10_000 },
            retry: { limit: 1 },
            headers: {
                Accept: 'application/json',
                Referer: 'https://platform.twitter.com/',
            },
        });

        if (resp.statusCode >= 400 || !resp.body) {
            return null;
        }

        return parseSyndicationTweetPayload(resp.body, {
            targetMatched: target.label,
            sourceType: 'tweet_detail',
        });
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log.debug(`Syndication X indisponible pour ${tweetId}: ${msg}`);
        return null;
    }
}
