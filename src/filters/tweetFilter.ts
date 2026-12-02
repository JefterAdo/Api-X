import type {
    FilterRejectionReason,
    FilterResult,
    MonitoringInput,
    NormalizedXTweet,
    RawXTweet,
    SortByOption,
} from '../types.js';

const HASHTAG_REGEX = /#[\p{L}\p{N}_-]+/gu;

export function normalizeForSearch(value: string): string {
    return value
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

export function countHashtags(text: string): number {
    const matches = text.match(HASHTAG_REGEX);
    return matches ? matches.length : 0;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function containsTerm(normalizedCorpus: string, rawTerm: string): boolean {
    const normalizedTerm = normalizeForSearch(rawTerm);
    if (!normalizedTerm) {
        return false;
    }

    const pattern = new RegExp(
        `(?:^|[^\\p{L}\\p{N}])${escapeRegExp(normalizedTerm)}(?:$|[^\\p{L}\\p{N}])`,
        'u',
    );
    return pattern.test(normalizedCorpus);
}

function createEmptyBreakdown(): Record<FilterRejectionReason, number> {
    return {
        invalid_date: 0,
        too_old: 0,
        before_start_date: 0,
        after_end_date: 0,
        excluded_retweet: 0,
        excluded_reply: 0,
        missing_required_word: 0,
        excluded_word: 0,
        too_many_hashtags: 0,
        below_min_views: 0,
        below_min_likes: 0,
        below_min_replies: 0,
        below_min_retweets: 0,
        below_min_quotes: 0,
        below_min_virality: 0,
        below_min_controversy: 0,
    };
}

function validateFreshness(
    publishedAt: string,
    input: MonitoringInput,
    nowMs: number,
): { ok: true; ageInHours: number; isoDate: string } | { ok: false; reason: FilterRejectionReason } {
    const parsed = new Date(publishedAt);
    const publishedMs = parsed.getTime();
    if (Number.isNaN(publishedMs)) {
        return { ok: false, reason: 'invalid_date' };
    }

    const ageInHours = Math.max(0, (nowMs - publishedMs) / (1000 * 60 * 60));

    if (input.maxAgeHours && input.maxAgeHours > 0 && ageInHours > input.maxAgeHours) {
        return { ok: false, reason: 'too_old' };
    }

    if (input.startDate) {
        const startMs = new Date(`${input.startDate}T00:00:00.000Z`).getTime();
        if (!Number.isNaN(startMs) && publishedMs < startMs) {
            return { ok: false, reason: 'before_start_date' };
        }
    }

    if (input.endDate) {
        const endMs = new Date(`${input.endDate}T23:59:59.999Z`).getTime();
        if (!Number.isNaN(endMs) && publishedMs > endMs) {
            return { ok: false, reason: 'after_end_date' };
        }
    }

    return {
        ok: true,
        ageInHours: Number(ageInHours.toFixed(2)),
        isoDate: parsed.toISOString(),
    };
}

function validateLexicalAndType(
    tweet: RawXTweet,
    hashtagsCount: number,
    input: MonitoringInput,
): FilterRejectionReason | null {
    if (input.excludeRetweets !== false && tweet.tweetType === 'retweet') {
        return 'excluded_retweet';
    }
    if (input.excludeReplies === true && tweet.tweetType === 'reply') {
        return 'excluded_reply';
    }

    // Recherche sur le texte du tweet ET sur le texte cite (Quote Tweet)
    const contentCorpus = normalizeForSearch(`${tweet.text}\n${tweet.quotedText ?? ''}`);
    const fullCorpus = normalizeForSearch(
        `${tweet.authorHandle}\n${tweet.authorName}\n${tweet.text}\n${tweet.quotedText ?? ''}`,
    );

    const requiredTerms = (input.mustIncludeAll ?? []).filter((t) => t.trim().length > 0);
    for (const term of requiredTerms) {
        if (!containsTerm(contentCorpus, term)) {
            return 'missing_required_word';
        }
    }

    const excludedTerms = (input.excludeWords ?? []).filter((t) => t.trim().length > 0);
    for (const term of excludedTerms) {
        if (containsTerm(fullCorpus, term)) {
            return 'excluded_word';
        }
    }

    if (input.maxHashtags && input.maxHashtags > 0 && hashtagsCount > input.maxHashtags) {
        return 'too_many_hashtags';
    }

    return null;
}

export function computeXViralityScore(tweet: {
    views: number;
    likes: number;
    replies: number;
    retweets: number;
    quotes: number;
    bookmarks: number;
}): number {
    const weighted =
        tweet.likes * 1 +
        tweet.replies * 3 +
        tweet.bookmarks * 3 +
        tweet.retweets * 5 +
        tweet.quotes * 7 +
        tweet.views * 0.01;
    return Math.round(weighted);
}

export function computeControversyRatio(replies: number, likes: number): number {
    if (replies <= 0) {
        return 0;
    }
    return Number((replies / Math.max(likes, 1)).toFixed(2));
}

export function computeVelocityPerHour(metric: number, ageInHours: number): number {
    return Number((metric / Math.max(ageInHours, 0.5)).toFixed(2));
}

export function computeEngagementRate(tweet: {
    views: number;
    likes: number;
    replies: number;
    retweets: number;
    quotes: number;
    bookmarks: number;
}): number {
    if (tweet.views <= 0) {
        return 0;
    }
    const interactions =
        tweet.likes + tweet.replies + tweet.retweets + tweet.quotes + tweet.bookmarks;
    return Number(((interactions / tweet.views) * 100).toFixed(2));
}

function validateEngagement(
    tweet: RawXTweet,
    viralityScore: number,
    controversyRatio: number,
    input: MonitoringInput,
): FilterRejectionReason | null {
    if (input.minViews && tweet.views < input.minViews) {
        return 'below_min_views';
    }
    if (input.minLikes && tweet.likes < input.minLikes) {
        return 'below_min_likes';
    }
    if (input.minReplies && tweet.replies < input.minReplies) {
        return 'below_min_replies';
    }
    if (input.minRetweets && tweet.retweets < input.minRetweets) {
        return 'below_min_retweets';
    }
    if (input.minQuotes && tweet.quotes < input.minQuotes) {
        return 'below_min_quotes';
    }
    if (input.minViralityScore && viralityScore < input.minViralityScore) {
        return 'below_min_virality';
    }
    if (input.minControversyRatio && controversyRatio < input.minControversyRatio) {
        return 'below_min_controversy';
    }
    return null;
}

export function filterAndScoreTweets(
    rawTweets: RawXTweet[],
    input: MonitoringInput,
    now: Date = new Date(),
): FilterResult {
    const nowMs = now.getTime();
    const collectedAt = now.toISOString();
    const breakdown = createEmptyBreakdown();
    const accepted: NormalizedXTweet[] = [];

    let rejectedByDate = 0;
    let rejectedBySpamOrKeywords = 0;
    let rejectedByEngagement = 0;

    for (const tweet of rawTweets) {
        const freshness = validateFreshness(tweet.publishedAt, input, nowMs);
        if (!freshness.ok) {
            breakdown[freshness.reason] += 1;
            rejectedByDate += 1;
            continue;
        }

        const hashtagsCount = countHashtags(tweet.text);
        const lexicalError = validateLexicalAndType(tweet, hashtagsCount, input);
        if (lexicalError) {
            breakdown[lexicalError] += 1;
            rejectedBySpamOrKeywords += 1;
            continue;
        }

        const viralityScore = computeXViralityScore(tweet);
        const controversyRatio = computeControversyRatio(tweet.replies, tweet.likes);
        const engagementError = validateEngagement(
            tweet,
            viralityScore,
            controversyRatio,
            input,
        );
        if (engagementError) {
            breakdown[engagementError] += 1;
            rejectedByEngagement += 1;
            continue;
        }

        accepted.push({
            ...tweet,
            publishedAt: freshness.isoDate,
            viralityScore,
            velocityPerHour: computeVelocityPerHour(viralityScore, freshness.ageInHours),
            viewsPerHour: computeVelocityPerHour(tweet.views, freshness.ageInHours),
            engagementRate: computeEngagementRate(tweet),
            controversyRatio,
            ageInHours: freshness.ageInHours,
            hashtagsCount,
            collectedAt,
        });
    }

    return {
        accepted,
        rejectedCount: rejectedByDate + rejectedBySpamOrKeywords + rejectedByEngagement,
        rejectedByDate,
        rejectedBySpamOrKeywords,
        rejectedByEngagement,
        rejectionBreakdown: breakdown,
    };
}

export function sortTweets(
    tweets: NormalizedXTweet[],
    sortBy: SortByOption = 'recent',
): NormalizedXTweet[] {
    return [...tweets].sort((a, b) => {
        if (sortBy === 'virality') {
            if (b.viralityScore !== a.viralityScore) {
                return b.viralityScore - a.viralityScore;
            }
            return new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
        }

        if (sortBy === 'velocity') {
            if (b.velocityPerHour !== a.velocityPerHour) {
                return b.velocityPerHour - a.velocityPerHour;
            }
            return new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
        }

        if (sortBy === 'controversy') {
            if (b.controversyRatio !== a.controversyRatio) {
                return b.controversyRatio - a.controversyRatio;
            }
            return b.replies - a.replies;
        }

        if (sortBy === 'views') {
            if (b.views !== a.views) {
                return b.views - a.views;
            }
            return new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
        }

        const timeDiff = new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
        if (timeDiff !== 0) {
            return timeDiff;
        }
        return b.viralityScore - a.viralityScore;
    });
}
