import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { buildNativeXSearchQuery } from './extractors/queryBuilder.js';
import { parseXSessionAccounts, xSessionPool } from './extractors/sessionPool.js';
import {
    parseSyndicationTweetPayload,
    parseXGraphQlPayloads,
} from './extractors/xParser.js';
import { filterAndScoreTweets, sortTweets } from './filters/tweetFilter.js';
import { runMonitoring } from './main.js';
import { createXWatchdogServer } from './server.js';
import type { MonitoringRunSummary, NormalizedXTweet } from './types.js';

async function main(): Promise<void> {
    const testDataDir = path.resolve('data/test-state');
    await rm(testDataDir, { recursive: true, force: true });

    try {
        const now = new Date();

        console.log('\n--- TEST 1 : Pipeline X + Match sur Quote Tweet + Anti-retweet & Anti-spam ---');
        const run1 = await runMonitoring(
            {
                keywords: ['Mamadou Touré'],
                sortBy: 'recent',
                maxAgeHours: 48,
                excludeRetweets: true,
                mustIncludeAll: ['Mamadou Touré'],
                excludeWords: ['wa.me', 'concours'],
                deduplicateAcrossRuns: true,
                workspaceId: 'n8n-prod',
                extractorMode: 'mock-demo',
            },
            { now, dataDir: testDataDir },
        );

        assert.equal(run1.summary.activeMode, 'mock-demo');
        assert.equal(run1.summary.totalRawFetched, 6);
        assert.equal(run1.summary.rejectedByDate, 1, 'Le tweet de 96h doit etre rejete');
        assert.equal(run1.summary.rejectionBreakdown.excluded_retweet, 1, 'Le RT brut doit etre rejete');
        assert.equal(run1.summary.rejectionBreakdown.excluded_word, 1, 'Le spam wa.me doit etre rejete');
        assert.equal(run1.summary.duplicatesSkipped, 1, 'Le doublon intra-batch doit etre ignore');
        assert.equal(run1.summary.totalAccepted, 2, 'Le tweet original + le Quote Tweet doivent passer');

        const quoteMatch = run1.tweets.find((t) => t.tweetType === 'quote');
        assert.ok(quoteMatch, 'Le Quote Tweet contenant le mot-cle dans quotedText doit etre retenu');
        assert.ok(quoteMatch.controversyRatio > 2, 'Le ratio de controverse (190/85) doit depasser 2');

        console.log('\n--- TEST 2 : Isolation Multi-Clients (n8n-prod vs hermes-agent) ---');
        const run2SameTenant = await runMonitoring(
            {
                keywords: ['Mamadou Touré'],
                maxAgeHours: 48,
                excludeWords: ['wa.me', 'concours'],
                deduplicateAcrossRuns: true,
                workspaceId: 'n8n-prod',
                extractorMode: 'mock-demo',
            },
            { now, dataDir: testDataDir },
        );
        assert.equal(run2SameTenant.summary.totalAccepted, 0, 'Aucun doublon au 2e run pour n8n-prod');

        const run1OtherTenant = await runMonitoring(
            {
                keywords: ['Mamadou Touré'],
                maxAgeHours: 48,
                excludeWords: ['wa.me', 'concours'],
                deduplicateAcrossRuns: true,
                workspaceId: 'hermes-agent',
                extractorMode: 'mock-demo',
            },
            { now, dataDir: testDataDir },
        );
        assert.equal(run1OtherTenant.summary.totalAccepted, 2, 'hermes-agent doit recevoir ses 2 tweets neufs');

        console.log('\n--- TEST 3 : Tri par controverse ("controversy") pour detection de bad buzz ---');
        const crisisRun = await runMonitoring(
            {
                keywords: ['Mamadou Touré'],
                sortBy: 'controversy',
                maxAgeHours: 48,
                excludeWords: ['wa.me', 'concours'],
                deduplicateAcrossRuns: false,
                extractorMode: 'mock-demo',
            },
            { now, dataDir: testDataDir },
        );
        assert.equal(crisisRun.tweets[0].tweetType, 'quote', 'Le tweet le plus controverse doit sortir en #1');

        console.log('\n--- TEST 4 : Query Builder X + Parseur GraphQL (note_tweet + Quote + user.core) + Syndication ---');
        const nativeQuery = buildNativeXSearchQuery('Mamadou Touré', {
            excludeRetweets: true,
            language: 'fr',
            startDate: '2026-12-01',
        });
        assert.equal(nativeQuery, '"Mamadou Touré" -is:retweet lang:fr since:2026-12-01');

        const twoHoursAgoDate = new Date(now.getTime() - 2 * 3600 * 1000).toUTCString();
        const fakeSearchTimeline = JSON.stringify({
            data: {
                search_by_raw_query: {
                    search_timeline: {
                        timeline: {
                            instructions: [
                                {
                                    entries: [
                                        {
                                            content: {
                                                itemContent: {
                                                    tweet_results: {
                                                        result: {
                                                            __typename: 'TweetWithVisibilityResults',
                                                            tweet: {
                                                                rest_id: '1900112233445566778',
                                                                core: {
                                                                    user_results: {
                                                                        result: {
                                                                            rest_id: '42001',
                                                                            is_blue_verified: true,
                                                                            core: {
                                                                                screen_name: 'abidjan_desk',
                                                                                name: 'Abidjan Desk',
                                                                            },
                                                                            legacy: {
                                                                                followers_count: 89000,
                                                                            },
                                                                        },
                                                                    },
                                                                },
                                                                views: { count: '32400' },
                                                                note_tweet: {
                                                                    note_tweet_results: {
                                                                        result: {
                                                                            text: 'Analyse longue X Premium sur le 𝘔𝘪𝘯𝘪𝘴𝘵𝘳𝘦 𝐌𝐚𝐦𝐚𝐝𝐨𝐮 𝐓𝐎𝐔𝐑𝐄́ et le PJGouv 2026-2030.',
                                                                        },
                                                                    },
                                                                },
                                                                legacy: {
                                                                    created_at: twoHoursAgoDate,
                                                                    conversation_id_str: '1900112233445566778',
                                                                    full_text: 'Analyse longue tronquee...',
                                                                    favorite_count: 410,
                                                                    reply_count: 55,
                                                                    retweet_count: 90,
                                                                    quote_count: 18,
                                                                    bookmark_count: 72,
                                                                    lang: 'fr',
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                },
            },
        });

        const parsedGql = parseXGraphQlPayloads([fakeSearchTimeline], {
            targetMatched: 'Mamadou Touré',
            sourceType: 'keyword_search',
        });
        assert.equal(parsedGql.length, 1);
        assert.equal(parsedGql[0].authorHandle, 'abidjan_desk');
        assert.equal(parsedGql[0].views, 32_400);
        assert.ok(parsedGql[0].text.includes('PJGouv 2026-2030'), 'Le texte long note_tweet doit etre prefere');

        const filteredUnicode = filterAndScoreTweets(
            parsedGql,
            { mustIncludeAll: ['Ministre Mamadou Touré', 'PJGouv'], maxAgeHours: 24 },
            now,
        );
        const sortedUnicode = sortTweets(filteredUnicode.accepted, 'virality');
        assert.equal(sortedUnicode.length, 1, 'La normalisation NFKD doit matcher les polices Unicode');

        const syndicationSample = parseSyndicationTweetPayload(
            JSON.stringify({
                id_str: '1900112233445566999',
                created_at: twoHoursAgoDate,
                text: 'Tweet recupere via syndication sans cookies.',
                user: { screen_name: 'info_ci', name: 'Info CI', followers_count: 12000 },
                favorite_count: 120,
                conversation_count: 15,
            }),
            { targetMatched: 'url', sourceType: 'tweet_detail' },
        );
        assert.ok(syndicationSample);
        assert.equal(syndicationSample.authorHandle, 'info_ci');

        console.log('\n--- TEST 5 : Parseur de Pool Cookies (compte unique Cookie-Editor + multi-comptes) ---');
        const singleAccounts = parseXSessionAccounts(
            JSON.stringify([
                { name: 'auth_token', value: 'token_demo_1', domain: '.twitter.com' },
                { name: 'ct0', value: 'ct0_demo_1', domain: '.twitter.com' },
            ]),
        );
        assert.equal(singleAccounts.length, 1);
        assert.equal(singleAccounts[0].cookies[0].domain, '.x.com', 'Normalisation .twitter.com -> .x.com');

        const multiAccounts = parseXSessionAccounts(
            JSON.stringify([
                { label: 'bot-a', cookies: [{ name: 'auth_token', value: 'a1' }, { name: 'ct0', value: 'c1' }] },
                { label: 'bot-b', cookies: [{ name: 'auth_token', value: 'a2' }, { name: 'ct0', value: 'c2' }] },
            ]),
        );
        assert.equal(multiAccounts.length, 2);

        console.log('\n--- TEST 6 : Serveur REST Auto-Heberge (Auth + Concurrence n8n / Hermes) ---');
        const server = createXWatchdogServer({
            apiSecretKey: 'x_secret_key_2026',
            maxConcurrentJobs: 3,
            maxQueuedJobs: 8,
            dataDir: testDataDir,
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const baseUrl = `http://127.0.0.1:${port}`;

        try {
            const healthResp = await fetch(`${baseUrl}/health`);
            assert.equal(healthResp.status, 200);

            const unauthResp = await fetch(`${baseUrl}/v1/search/tweets?q=IA&mode=mock-demo`);
            assert.equal(unauthResp.status, 401);

            const [n8nResp, hermesResp] = await Promise.all([
                fetch(`${baseUrl}/v1/monitor`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-API-Key': 'x_secret_key_2026',
                        'X-Workspace-Id': 'n8n_veille',
                    },
                    body: JSON.stringify({
                        keywords: ['Mamadou Touré'],
                        excludeWords: ['wa.me', 'concours'],
                        extractorMode: 'mock-demo',
                    }),
                }),
                fetch(`${baseUrl}/v1/monitor`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: 'Bearer x_secret_key_2026',
                        'X-Workspace-Id': 'hermes_live',
                    },
                    body: JSON.stringify({
                        keywords: ['Mamadou Touré'],
                        excludeWords: ['wa.me', 'concours'],
                        extractorMode: 'mock-demo',
                    }),
                }),
            ]);

            assert.equal(n8nResp.status, 200);
            assert.equal(hermesResp.status, 200);

            const n8nData = (await n8nResp.json()) as {
                summary: MonitoringRunSummary;
                tweets: NormalizedXTweet[];
            };
            const hermesData = (await hermesResp.json()) as {
                summary: MonitoringRunSummary;
                tweets: NormalizedXTweet[];
            };

            assert.equal(n8nData.summary.workspaceId, 'ws_n8n_veille:default');
            assert.equal(hermesData.summary.workspaceId, 'ws_hermes_live:default');
            assert.equal(n8nData.tweets.length, 2);
            assert.equal(hermesData.tweets.length, 2);
        } finally {
            server.close();
        }

        console.log('\nSUCCES TOTAL : Toutes les 6 suites de tests Api-X (Pipeline, Multi-Clients, Crise/Ratio, GraphQL/Syndication, Pool Cookies et Serveur n8n/Hermes) sont validees !');
    } finally {
        await xSessionPool.close();
        await rm(testDataDir, { recursive: true, force: true });
    }
}

await main();
