import type { RawXTweet, TweetKind, XSourceType } from '../types.js';

export interface XParseContext {
    targetMatched: string;
    sourceType: XSourceType;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function asNumber(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number(value.trim().replace(/,/g, ''));
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return 0;
}

function firstString(...values: unknown[]): string | undefined {
    for (const v of values) {
        if (typeof v === 'string' && v.trim().length > 0) {
            return v.trim();
        }
    }
    return undefined;
}

function parseXDateToIso(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) {
        return '';
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
}

function unwrapTweetResult(node: unknown): Record<string, unknown> | null {
    const rec = asRecord(node);
    if (!rec) {
        return null;
    }
    if (rec.__typename === 'TweetWithVisibilityResults' && asRecord(rec.tweet)) {
        return asRecord(rec.tweet);
    }
    if (rec.__typename === 'Tweet' || (typeof rec.rest_id === 'string' && asRecord(rec.legacy))) {
        return rec;
    }
    return null;
}

function extractTweetText(tweetObj: Record<string, unknown>, legacy: Record<string, unknown>): string {
    // Supporte les tweets longs X Premium (note_tweet > 280 caracteres)
    const noteText = firstString(
        asRecord(asRecord(asRecord(tweetObj.note_tweet)?.note_tweet_results)?.result)?.text,
    );
    if (noteText) {
        return noteText;
    }
    return firstString(legacy.full_text, legacy.text) ?? '';
}

function extractMediaUrls(legacy: Record<string, unknown>): string[] {
    const extended = asRecord(legacy.extended_entities);
    const entities = asRecord(legacy.entities);
    const mediaList = asArray(extended?.media ?? entities?.media);
    const urls = new Set<string>();

    for (const entry of mediaList) {
        const m = asRecord(entry);
        const mediaUrl = firstString(m?.media_url_https, m?.media_url);
        if (mediaUrl) {
            urls.add(mediaUrl);
        }
    }

    return Array.from(urls);
}

function mapGraphQlTweetNode(
    tweetObj: Record<string, unknown>,
    context: XParseContext,
): RawXTweet | null {
    const tweetId = firstString(tweetObj.rest_id);
    const legacy = asRecord(tweetObj.legacy);
    if (!tweetId || !legacy) {
        return null;
    }

    const publishedAt = parseXDateToIso(legacy.created_at);
    if (!publishedAt) {
        return null;
    }

    const userResult = asRecord(asRecord(asRecord(tweetObj.core)?.user_results)?.result);
    const userCore = asRecord(userResult?.core);
    const userLegacy = asRecord(userResult?.legacy);

    const authorHandle =
        firstString(userCore?.screen_name, userLegacy?.screen_name) ?? 'x_user';
    const authorName =
        firstString(userCore?.name, userLegacy?.name, authorHandle) ?? authorHandle;
    const authorId = firstString(userResult?.rest_id, legacy.user_id_str);
    const authorFollowers = asNumber(userLegacy?.followers_count);
    const authorIsBlueVerified = Boolean(
        userResult?.is_blue_verified ?? userLegacy?.verified,
    );

    const quotedResult = unwrapTweetResult(asRecord(tweetObj.quoted_status_result)?.result);
    const quotedLegacy = asRecord(quotedResult?.legacy);
    const quotedUserResult = asRecord(
        asRecord(asRecord(quotedResult?.core)?.user_results)?.result,
    );
    const quotedText =
        quotedResult && quotedLegacy
            ? extractTweetText(quotedResult, quotedLegacy)
            : undefined;
    const quotedAuthorHandle = firstString(
        asRecord(quotedUserResult?.core)?.screen_name,
        asRecord(quotedUserResult?.legacy)?.screen_name,
    );
    const quotedTweetId = firstString(quotedResult?.rest_id, legacy.quoted_status_id_str);

    const isRetweet = Boolean(
        asRecord(legacy.retweeted_status_result) ||
            (typeof legacy.full_text === 'string' && legacy.full_text.startsWith('RT @')),
    );
    const inReplyToTweetId = firstString(legacy.in_reply_to_status_id_str);

    const tweetType: TweetKind = isRetweet
        ? 'retweet'
        : quotedText || legacy.is_quote_status
          ? 'quote'
          : inReplyToTweetId
            ? 'reply'
            : 'original';

    const viewsObj = asRecord(tweetObj.views);
    const views = asNumber(viewsObj?.count);

    return {
        tweetId,
        tweetUrl: `https://x.com/${authorHandle}/status/${tweetId}`,
        conversationId: firstString(legacy.conversation_id_str, tweetId) ?? tweetId,
        targetMatched: context.targetMatched,
        sourceType: context.sourceType,
        tweetType,
        publishedAt,
        authorId,
        authorHandle,
        authorName,
        authorUrl: `https://x.com/${authorHandle}`,
        authorIsBlueVerified,
        authorFollowers,
        text: extractTweetText(tweetObj, legacy),
        quotedText,
        quotedAuthorHandle,
        quotedTweetId,
        inReplyToTweetId,
        language: firstString(legacy.lang),
        mediaUrls: extractMediaUrls(legacy),
        views,
        likes: asNumber(legacy.favorite_count),
        replies: asNumber(legacy.reply_count),
        retweets: asNumber(legacy.retweet_count),
        quotes: asNumber(legacy.quote_count),
        bookmarks: asNumber(legacy.bookmark_count),
    };
}

function mergeTweetRecords(existing: RawXTweet, incoming: RawXTweet): RawXTweet {
    return {
        ...existing,
        text: incoming.text.length > existing.text.length ? incoming.text : existing.text,
        quotedText: existing.quotedText ?? incoming.quotedText,
        views: Math.max(existing.views, incoming.views),
        likes: Math.max(existing.likes, incoming.likes),
        replies: Math.max(existing.replies, incoming.replies),
        retweets: Math.max(existing.retweets, incoming.retweets),
        quotes: Math.max(existing.quotes, incoming.quotes),
        bookmarks: Math.max(existing.bookmarks, incoming.bookmarks),
        authorFollowers: Math.max(existing.authorFollowers, incoming.authorFollowers),
    };
}

export function parseXGraphQlPayloadIntoMap(
    rawPayload: string,
    context: XParseContext,
    targetMap: Map<string, RawXTweet>,
): number {
    const trimmed = rawPayload.trim();
    if (!trimmed) {
        return 0;
    }

    let root: unknown;
    try {
        root = JSON.parse(trimmed);
    } catch {
        return 0;
    }

    const visited = new Set<unknown>();
    let count = 0;

    function walk(node: unknown, depth: number): void {
        if (!node || typeof node !== 'object' || depth > 22 || visited.has(node)) {
            return;
        }
        visited.add(node);

        if (Array.isArray(node)) {
            for (const item of node) {
                walk(item, depth + 1);
            }
            return;
        }

        const record = node as Record<string, unknown>;
        const unwrapped = unwrapTweetResult(record);
        if (unwrapped) {
            const candidate = mapGraphQlTweetNode(unwrapped, context);
            if (candidate) {
                const previous = targetMap.get(candidate.tweetId);
                targetMap.set(
                    candidate.tweetId,
                    previous ? mergeTweetRecords(previous, candidate) : candidate,
                );
                count += 1;
            }
            // Ne pas descendre dans quoted_status_result / retweeted_status_result comme tweet independant
            return;
        }

        for (const [key, child] of Object.entries(record)) {
            if (key === 'quoted_status_result' || key === 'retweeted_status_result') {
                continue;
            }
            walk(child, depth + 1);
        }
    }

    walk(root, 0);
    return count;
}

export function parseXGraphQlPayloads(
    payloads: string[],
    context: XParseContext,
): RawXTweet[] {
    const map = new Map<string, RawXTweet>();
    for (const payload of payloads) {
        parseXGraphQlPayloadIntoMap(payload, context, map);
    }
    return Array.from(map.values());
}

export function parseSyndicationTweetPayload(
    rawPayload: string,
    context: XParseContext,
): RawXTweet | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawPayload);
    } catch {
        return null;
    }

    const obj = asRecord(parsed);
    if (!obj) {
        return null;
    }

    const tweetId = firstString(obj.id_str, obj.id);
    const publishedAt = parseXDateToIso(obj.created_at);
    if (!tweetId || !publishedAt) {
        return null;
    }

    const user = asRecord(obj.user);
    const authorHandle = firstString(user?.screen_name) ?? 'x_user';
    const authorName = firstString(user?.name, authorHandle) ?? authorHandle;
    const quoted = asRecord(obj.quoted_tweet);
    const quotedUser = asRecord(quoted?.user);

    const mediaUrls: string[] = [];
    for (const photo of asArray(obj.photos)) {
        const u = firstString(asRecord(photo)?.url);
        if (u) {
            mediaUrls.push(u);
        }
    }

    return {
        tweetId,
        tweetUrl: `https://x.com/${authorHandle}/status/${tweetId}`,
        conversationId: firstString(obj.conversation_id_str, tweetId) ?? tweetId,
        targetMatched: context.targetMatched,
        sourceType: context.sourceType,
        tweetType: quoted ? 'quote' : obj.in_reply_to_status_id_str ? 'reply' : 'original',
        publishedAt,
        authorId: firstString(user?.id_str),
        authorHandle,
        authorName,
        authorUrl: `https://x.com/${authorHandle}`,
        authorIsBlueVerified: Boolean(user?.is_blue_verified ?? user?.verified),
        authorFollowers: asNumber(user?.followers_count),
        text: firstString(obj.text) ?? '',
        quotedText: firstString(quoted?.text),
        quotedAuthorHandle: firstString(quotedUser?.screen_name),
        quotedTweetId: firstString(quoted?.id_str),
        inReplyToTweetId: firstString(obj.in_reply_to_status_id_str),
        language: firstString(obj.lang),
        mediaUrls,
        views: asNumber(asRecord(obj.views)?.count),
        likes: asNumber(obj.favorite_count),
        replies: asNumber(obj.conversation_count),
        retweets: asNumber(obj.retweet_count),
        quotes: asNumber(obj.quote_count),
        bookmarks: asNumber(obj.bookmark_count),
    };
}
