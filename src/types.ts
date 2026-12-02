export type SortByOption = 'recent' | 'velocity' | 'virality' | 'controversy' | 'views';

export type SearchTabOption = 'live' | 'top';

export type ExtractorMode = 'auto-hybrid' | 'playwright-session' | 'syndication' | 'mock-demo';

export type XSourceType = 'keyword_search' | 'profile_feed' | 'tweet_detail' | 'mock';

export type TweetKind = 'original' | 'quote' | 'reply' | 'retweet';

export interface MonitoringInput {
    keywords?: string[];
    profiles?: string[];
    tweetUrls?: string[];
    searchTab?: SearchTabOption;
    excludeRetweets?: boolean;
    excludeReplies?: boolean;
    language?: string;
    sortBy?: SortByOption;
    maxAgeHours?: number;
    startDate?: string;
    endDate?: string;
    mustIncludeAll?: string[];
    excludeWords?: string[];
    maxHashtags?: number;
    minViews?: number;
    minLikes?: number;
    minReplies?: number;
    minRetweets?: number;
    minQuotes?: number;
    minViralityScore?: number;
    minControversyRatio?: number;
    deduplicateAcrossRuns?: boolean;
    workspaceId?: string;
    maxTweetsPerTarget?: number;
    extractorMode?: ExtractorMode;
    proxyUrl?: string;
    cookiesJson?: string;
    webhookUrl?: string;
}

export interface RawXTweet {
    tweetId: string;
    tweetUrl: string;
    conversationId: string;
    targetMatched: string;
    sourceType: XSourceType;
    tweetType: TweetKind;
    publishedAt: string;
    authorId?: string;
    authorHandle: string;
    authorName: string;
    authorUrl: string;
    authorIsBlueVerified: boolean;
    authorFollowers: number;
    text: string;
    quotedText?: string;
    quotedAuthorHandle?: string;
    quotedTweetId?: string;
    inReplyToTweetId?: string;
    language?: string;
    mediaUrls: string[];
    views: number;
    likes: number;
    replies: number;
    retweets: number;
    quotes: number;
    bookmarks: number;
}

export interface NormalizedXTweet extends RawXTweet {
    viralityScore: number;
    velocityPerHour: number;
    viewsPerHour: number;
    engagementRate: number;
    controversyRatio: number;
    ageInHours: number;
    hashtagsCount: number;
    collectedAt: string;
}

export type FilterRejectionReason =
    | 'invalid_date'
    | 'too_old'
    | 'before_start_date'
    | 'after_end_date'
    | 'excluded_retweet'
    | 'excluded_reply'
    | 'missing_required_word'
    | 'excluded_word'
    | 'too_many_hashtags'
    | 'below_min_views'
    | 'below_min_likes'
    | 'below_min_replies'
    | 'below_min_retweets'
    | 'below_min_quotes'
    | 'below_min_virality'
    | 'below_min_controversy';

export interface FilterResult {
    accepted: NormalizedXTweet[];
    rejectedCount: number;
    rejectedByDate: number;
    rejectedBySpamOrKeywords: number;
    rejectedByEngagement: number;
    rejectionBreakdown: Record<FilterRejectionReason, number>;
}

export interface XExtractionTarget {
    url: string;
    label: string;
    sourceType: XSourceType;
    tweetId?: string;
}

export interface ExtractionDiagnostics {
    playwrightTargetsAttempted: number;
    syndicationTargetsAttempted: number;
    sessionsUsed: string[];
    rateLimitsHit: number;
    authWallDetected: number;
    challengesDetected: number;
}

export interface MonitoringRunSummary {
    startedAt: string;
    finishedAt: string;
    workspaceId: string;
    requestedMode: ExtractorMode;
    activeMode: ExtractorMode;
    sortBy: SortByOption;
    keywordsProcessed: string[];
    profilesProcessed: string[];
    totalRawFetched: number;
    rejectedByDate: number;
    rejectedBySpamOrKeywords: number;
    rejectedByEngagement: number;
    duplicatesSkipped: number;
    totalAccepted: number;
    authWallDetected: boolean;
    challengeDetected: boolean;
    diagnostics: ExtractionDiagnostics;
    rejectionBreakdown: Record<FilterRejectionReason, number>;
    webhookDelivered: boolean;
}
