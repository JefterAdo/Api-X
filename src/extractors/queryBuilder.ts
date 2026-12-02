import type { MonitoringInput, XExtractionTarget } from '../types.js';

function hasExplicitOperators(query: string): boolean {
    return /\b(?:OR|from:|to:|since:|until:|lang:|-is:|is:|filter:|min_faves:|min_retweets:)\b/i.test(
        query,
    );
}

export function extractTweetIdFromUrl(url: string): string | undefined {
    const match = url.match(/(?:x\.com|twitter\.com)\/[^/]+\/status\/(\d+)/i);
    return match?.[1];
}

export function buildNativeXSearchQuery(keyword: string, input: MonitoringInput): string {
    const trimmed = keyword.trim();
    const parts: string[] = [];

    if (hasExplicitOperators(trimmed) || trimmed.startsWith('"') || !trimmed.includes(' ')) {
        parts.push(trimmed);
    } else {
        parts.push(`"${trimmed}"`);
    }

    if (input.excludeRetweets !== false && !/-is:retweet/i.test(trimmed)) {
        parts.push('-is:retweet');
    }

    if (input.excludeReplies === true && !/-is:reply/i.test(trimmed)) {
        parts.push('-is:reply');
    }

    if (input.language && input.language.trim().length > 0 && !/\blang:/i.test(trimmed)) {
        parts.push(`lang:${input.language.trim().toLowerCase()}`);
    }

    if (input.startDate && !/\bsince:/i.test(trimmed)) {
        parts.push(`since:${input.startDate}`);
    }

    if (input.endDate && !/\buntil:/i.test(trimmed)) {
        parts.push(`until:${input.endDate}`);
    }

    return parts.join(' ');
}

export function buildXExtractionTargets(input: MonitoringInput): XExtractionTarget[] {
    const targets: XExtractionTarget[] = [];
    const tab = input.searchTab === 'top' ? 'top' : 'live';

    for (const rawUrl of input.tweetUrls ?? []) {
        const cleanUrl = rawUrl.trim().replace(/^https?:\/\/twitter\.com/i, 'https://x.com');
        targets.push({
            url: cleanUrl,
            label: cleanUrl,
            sourceType: 'tweet_detail',
            tweetId: extractTweetIdFromUrl(cleanUrl),
        });
    }

    for (const profile of input.profiles ?? []) {
        const handle = profile.trim().replace(/^@+/, '');
        if (!handle) {
            continue;
        }
        targets.push({
            url: `https://x.com/${encodeURIComponent(handle)}`,
            label: `@${handle}`,
            sourceType: 'profile_feed',
        });
    }

    for (const keyword of input.keywords ?? []) {
        const trimmed = keyword.trim();
        if (!trimmed) {
            continue;
        }
        const nativeQuery = buildNativeXSearchQuery(trimmed, input);
        const searchUrl = `https://x.com/search?q=${encodeURIComponent(nativeQuery)}&src=typed_query&f=${tab}`;
        targets.push({
            url: searchUrl,
            label: trimmed,
            sourceType: 'keyword_search',
        });
    }

    return targets;
}
