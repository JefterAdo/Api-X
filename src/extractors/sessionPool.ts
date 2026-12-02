import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { logger as log } from '../utils/logger.js';

export interface XCookieInput {
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface XSessionAccount {
    label: string;
    cookies: XCookieInput[];
    proxyUrl?: string;
    cooldownUntilMs: number;
    lastRemaining?: number;
    disabledReason?: string;
}

const DEFAULT_COOKIES_FILE = 'cookies.json';
const RATE_LIMIT_SAFETY_MARGIN = 5;
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;

function normalizeCookieEntry(raw: Record<string, unknown>): XCookieInput | null {
    const name = String(raw.name ?? '').trim();
    const value = String(raw.value ?? '').trim();
    if (!name || !value || value.startsWith('REMPLACER_PAR_')) {
        return null;
    }

    const rawSameSite = String(raw.sameSite ?? '').toLowerCase();
    const sameSite: 'Strict' | 'Lax' | 'None' | undefined =
        rawSameSite === 'strict'
            ? 'Strict'
            : rawSameSite === 'lax'
              ? 'Lax'
              : rawSameSite === 'none' || rawSameSite === 'no_restriction'
                ? 'None'
                : undefined;

    const rawExpires =
        typeof raw.expires === 'number'
            ? raw.expires
            : typeof raw.expirationDate === 'number'
              ? raw.expirationDate
              : undefined;

    const rawDomain = String(raw.domain ?? '.x.com').trim();
    const domain = rawDomain.includes('twitter.com') ? '.x.com' : rawDomain || '.x.com';

    return {
        name,
        value,
        domain,
        path: String(raw.path ?? '/'),
        expires: rawExpires !== undefined && rawExpires > 0 ? Math.floor(rawExpires) : undefined,
        httpOnly: typeof raw.httpOnly === 'boolean' ? raw.httpOnly : undefined,
        secure: typeof raw.secure === 'boolean' ? raw.secure : true,
        sameSite,
    };
}

function resolveCookieSource(rawJson?: string): string | null {
    if (rawJson && rawJson.trim().length > 0) {
        return rawJson.trim();
    }
    if (process.env.X_COOKIES_JSON && process.env.X_COOKIES_JSON.trim().length > 0) {
        return process.env.X_COOKIES_JSON.trim();
    }
    const localPath = path.resolve(DEFAULT_COOKIES_FILE);
    if (existsSync(localPath)) {
        const content = readFileSync(localPath, 'utf-8').trim();
        if (content.length > 0) {
            return content;
        }
    }
    return null;
}

export function parseXSessionAccounts(rawJson?: string, fallbackProxyUrl?: string): XSessionAccount[] {
    const source = resolveCookieSource(rawJson);
    if (!source) {
        return [];
    }

    try {
        const parsed = JSON.parse(source) as unknown;
        if (!Array.isArray(parsed) || parsed.length === 0) {
            return [];
        }

        const first = parsed[0] as Record<string, unknown>;
        // Format 1 : Pool multi-comptes [{ label, proxyUrl?, cookies: [...] }]
        if (first && typeof first === 'object' && Array.isArray(first.cookies)) {
            const accounts: XSessionAccount[] = [];
            for (const [idx, entry] of parsed.entries()) {
                const obj = entry as Record<string, unknown>;
                const cookies = Array.isArray(obj.cookies)
                    ? obj.cookies
                          .map((c) => normalizeCookieEntry(c as Record<string, unknown>))
                          .filter((c): c is XCookieInput => c !== null)
                    : [];
                if (cookies.some((c) => c.name === 'auth_token')) {
                    accounts.push({
                        label: String(obj.label ?? `x-account-${idx + 1}`),
                        cookies,
                        proxyUrl:
                            typeof obj.proxyUrl === 'string' && obj.proxyUrl.trim()
                                ? obj.proxyUrl.trim()
                                : fallbackProxyUrl,
                        cooldownUntilMs: 0,
                    });
                }
            }
            return accounts;
        }

        // Format 2 : Export standard Cookie-Editor d'un compte unique [{ name, value, ... }]
        const singleCookies = parsed
            .map((c) => normalizeCookieEntry(c as Record<string, unknown>))
            .filter((c): c is XCookieInput => c !== null);

        if (singleCookies.some((c) => c.name === 'auth_token')) {
            return [
                {
                    label: 'x-account-1',
                    cookies: singleCookies,
                    proxyUrl: fallbackProxyUrl,
                    cooldownUntilMs: 0,
                },
            ];
        }

        return [];
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log.warning(`Cookies X invalides ignores : ${msg}`);
        return [];
    }
}

export function hasConfiguredXSessions(rawJson?: string): boolean {
    return parseXSessionAccounts(rawJson).length > 0;
}

function parsePlaywrightProxy(
    proxyUrl?: string,
): { server: string; username?: string; password?: string } | undefined {
    if (!proxyUrl || !proxyUrl.trim()) {
        return undefined;
    }
    try {
        const parsed = new URL(proxyUrl.trim());
        const server = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
        return {
            server,
            username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
            password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
        };
    } catch {
        return { server: proxyUrl.trim() };
    }
}

class XSessionPool {
    private browserPromise: Promise<Browser> | null = null;
    private alignedUserAgent: string | null = null;
    private sessions: XSessionAccount[] = [];
    private loadedSignature = '';
    private roundRobinIndex = 0;
    private readonly warmContexts = new Map<string, BrowserContext>();
    private activeLeases = 0;

    private async getBrowser(): Promise<Browser> {
        if (this.browserPromise) {
            try {
                const existing = await this.browserPromise;
                if (existing.isConnected()) {
                    return existing;
                }
            } catch {
                this.browserPromise = null;
                this.alignedUserAgent = null;
                this.warmContexts.clear();
            }
        }

        const launchArgs = [
            '--disable-blink-features=AutomationControlled',
            '--disable-dev-shm-usage',
            '--no-sandbox',
        ];

        this.browserPromise = chromium
            .launch({ channel: 'chrome', headless: true, args: launchArgs })
            .catch(() => chromium.launch({ headless: true, args: launchArgs }));

        const browser = await this.browserPromise;
        browser.on('disconnected', () => {
            this.browserPromise = null;
            this.alignedUserAgent = null;
            this.warmContexts.clear();
        });

        if (!this.alignedUserAgent) {
            const probe = await browser.newPage();
            try {
                const nativeUa = await probe.evaluate(() => navigator.userAgent);
                this.alignedUserAgent = nativeUa.replace(/HeadlessChrome\//g, 'Chrome/');
            } finally {
                await probe.close().catch(() => undefined);
            }
        }

        return browser;
    }

    private ensureSessionsLoaded(cookiesJson?: string, fallbackProxyUrl?: string): void {
        const sig = `${cookiesJson ?? 'default'}|${fallbackProxyUrl ?? ''}`;
        if (this.sessions.length > 0 && this.loadedSignature === sig) {
            return;
        }
        const parsed = parseXSessionAccounts(cookiesJson, fallbackProxyUrl);
        if (parsed.length > 0) {
            this.sessions = parsed;
            this.loadedSignature = sig;
        }
    }

    selectAvailableSession(
        cookiesJson?: string,
        fallbackProxyUrl?: string,
        nowMs: number = Date.now(),
    ): XSessionAccount | null {
        this.ensureSessionsLoaded(cookiesJson, fallbackProxyUrl);
        if (this.sessions.length === 0) {
            return null;
        }

        for (let i = 0; i < this.sessions.length; i++) {
            const idx = (this.roundRobinIndex + i) % this.sessions.length;
            const candidate = this.sessions[idx];
            if (!candidate.disabledReason && candidate.cooldownUntilMs <= nowMs) {
                this.roundRobinIndex = (idx + 1) % this.sessions.length;
                return candidate;
            }
        }

        return null;
    }

    recordRateLimit(
        label: string,
        remaining: number | undefined,
        resetEpochSec: number | undefined,
        was429 = false,
    ): void {
        const session = this.sessions.find((s) => s.label === label);
        if (!session) {
            return;
        }

        if (remaining !== undefined) {
            session.lastRemaining = remaining;
        }

        if (was429 || (remaining !== undefined && remaining < RATE_LIMIT_SAFETY_MARGIN)) {
            const resetMs =
                resetEpochSec && resetEpochSec > 0
                    ? resetEpochSec * 1000 + 5_000
                    : Date.now() + DEFAULT_COOLDOWN_MS;
            session.cooldownUntilMs = Math.max(session.cooldownUntilMs, resetMs);
            log.warning(
                `Session X "${label}" mise en pause preventive (remaining=${remaining ?? 0}, 429=${was429}) jusqu'a ${new Date(session.cooldownUntilMs).toISOString()}.`,
            );
        }
    }

    markSessionDisabled(label: string, reason: string): void {
        const session = this.sessions.find((s) => s.label === label);
        if (session) {
            session.disabledReason = reason;
            log.warning(`Session X "${label}" desactivee : ${reason}`);
        }
        const ctx = this.warmContexts.get(label);
        if (ctx) {
            this.warmContexts.delete(label);
            void ctx.close().catch(() => undefined);
        }
    }

    async withSessionContext<T>(
        session: XSessionAccount,
        fn: (context: BrowserContext) => Promise<T>,
    ): Promise<T> {
        const browser = await this.getBrowser();
        let context = this.warmContexts.get(session.label);

        if (!context) {
            context = await browser.newContext({
                userAgent:
                    this.alignedUserAgent ??
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                locale: 'fr-FR',
                viewport: { width: 1366, height: 860 },
                proxy: parsePlaywrightProxy(session.proxyUrl),
            });
            await context.addCookies(session.cookies);
            this.warmContexts.set(session.label, context);
        }

        this.activeLeases += 1;
        try {
            return await fn(context);
        } finally {
            this.activeLeases = Math.max(0, this.activeLeases - 1);
        }
    }

    getStatus(): {
        browserWarm: boolean;
        activeLeases: number;
        totalSessions: number;
        healthySessions: number;
        coolingSessions: number;
    } {
        if (this.sessions.length === 0) {
            this.ensureSessionsLoaded();
        }
        const now = Date.now();
        const healthySessions = this.sessions.filter(
            (s) => !s.disabledReason && s.cooldownUntilMs <= now,
        ).length;
        const coolingSessions = this.sessions.filter(
            (s) => !s.disabledReason && s.cooldownUntilMs > now,
        ).length;

        return {
            browserWarm: Boolean(this.browserPromise),
            activeLeases: this.activeLeases,
            totalSessions: this.sessions.length,
            healthySessions,
            coolingSessions,
        };
    }

    async close(): Promise<void> {
        for (const ctx of this.warmContexts.values()) {
            await ctx.close().catch(() => undefined);
        }
        this.warmContexts.clear();

        if (this.browserPromise) {
            try {
                const browser = await this.browserPromise;
                await browser.close();
            } catch {
                // Ignore erreur de fermeture
            } finally {
                this.browserPromise = null;
                this.alignedUserAgent = null;
                this.activeLeases = 0;
            }
        }
    }
}

export const xSessionPool = new XSessionPool();
