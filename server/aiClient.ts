import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { nowMs } from './clock.ts';

/**
 * عميل Gemini لمُجيب.
 *
 * - مفاتيح متعددة من متغيرات بيئة: GEMINI_API_KEYS (مفصولة بفاصلة أو سطر جديد)،
 *   ولو مش موجودة بيرجع لـ GEMINI_API_KEY.
 * - كل مفتاح ليه حالة مستقلة (وقت إعادة المحاولة). الاختيار round-robin بالترتيب،
 *   ولو مفتاح وصل حده أو فشل بندور على اللي بعده، وبنرجع للأول لما يفضى.
 * - مفيش أي مفتاح مكتوب في الكود.
 * - إعادة محاولة بتباعد أسي مع jitter، ومهلة واضحة لكل نداء.
 */

export type AiErrorKind =
  | 'rate_limit'
  | 'auth'
  | 'timeout'
  | 'server'
  | 'request'
  | 'empty_response'
  | 'not_configured';

export interface AiCallErrorOptions {
  retryAfterMs?: number;
  keyLabel?: string;
  status?: number;
}

export class AiCallError extends Error {
  kind: AiErrorKind;
  retryAfterMs?: number;
  keyLabel?: string;
  status?: number;

  constructor(kind: AiErrorKind, message: string, options: AiCallErrorOptions = {}) {
    super(message);
    this.name = 'AiCallError';
    this.kind = kind;
    this.retryAfterMs = options.retryAfterMs;
    this.keyLabel = options.keyLabel;
    this.status = options.status;
  }
}

/* ------------------------------------------------------------------ */
/* ساعة قابلة للاستبدال، عشان التشغيل التجريبي يشتغل من غير انتظار حقيقي */
/* ------------------------------------------------------------------ */

export interface AiRuntime {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realRuntime: AiRuntime = {
  now: () => nowMs(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

let runtime: AiRuntime = realRuntime;

export function setAiRuntime(partial: Partial<AiRuntime>): void {
  runtime = { ...runtime, ...partial };
}

export function resetAiRuntime(): void {
  runtime = realRuntime;
}

/* ------------------------------------------------------------------ */
/* المفاتيح                                                            */
/* ------------------------------------------------------------------ */

interface KeyState {
  index: number;
  label: string;
  apiKey: string;
  cooldownUntil: number;
  disabledUntil: number;
  lastError?: string;
  failures: number;
  successCount: number;
}

let keys: KeyState[] = [];
let keysSignature = '';
let cursor = 0;
const clients = new Map<string, GoogleGenAI>();

const PLACEHOLDER_KEYS = new Set(['MY_GEMINI_API_KEY', 'YOUR_API_KEY', 'GEMINI_API_KEY']);

function readKeyList(): string[] {
  const raw = [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n');

  const parts = raw
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter((value) => value.length >= 10 && !PLACEHOLDER_KEYS.has(value));

  return Array.from(new Set(parts));
}

function loadKeys(): KeyState[] {
  const list = readKeyList();
  const signature = list.join('|');
  if (signature !== keysSignature) {
    keysSignature = signature;
    cursor = 0;
    clients.clear();
    keys = list.map((apiKey, index) => ({
      index,
      label: `مفتاح ${index + 1}`,
      apiKey,
      cooldownUntil: 0,
      disabledUntil: 0,
      failures: 0,
      successCount: 0,
    }));
  }
  return keys;
}

export function isAiConfigured(): boolean {
  return loadKeys().length > 0;
}

export function getAiModel(): string {
  return process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
}

export function getAiFallbackModels(): string[] {
  return (process.env.GEMINI_MODEL_FALLBACK || '')
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

export function getAiTimeoutMs(): number {
  const raw = Number(process.env.AI_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 3000) return Math.min(raw, 120000);
  return 20000;
}

export function getAiMaxAttempts(): number {
  const raw = Number(process.env.AI_MAX_ATTEMPTS);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(Math.round(raw), 6);
  return 3;
}

/* ------------------------------------------------------------------ */
/* حد طول الرد وعدّاد الاستهلاك                                        */
/* ------------------------------------------------------------------ */

export function getAiMaxOutputTokens(): number {
  const raw = Number(process.env.AI_MAX_OUTPUT_TOKENS);
  if (Number.isFinite(raw) && raw >= 64 && raw <= 8192) return Math.round(raw);
  return 400;
}

export interface AiUsageTotals {
  requests: number;
  promptTokens: number;
  outputTokens: number;
}

const usageTotals: AiUsageTotals = { requests: 0, promptTokens: 0, outputTokens: 0 };

export function getAiUsageTotals(): AiUsageTotals {
  return { ...usageTotals };
}

export function resetAiUsageTotals(): void {
  usageTotals.requests = 0;
  usageTotals.promptTokens = 0;
  usageTotals.outputTokens = 0;
}

function getThinkingLevel(): ThinkingLevel {
  const raw = (process.env.GEMINI_THINKING_LEVEL || 'low').trim().toLowerCase();
  if (raw === 'medium') return ThinkingLevel.MEDIUM;
  if (raw === 'high') return ThinkingLevel.HIGH;
  if (raw === 'minimal') return ThinkingLevel.MINIMAL;
  return ThinkingLevel.LOW;
}

function getClient(key: KeyState): GoogleGenAI {
  const cached = clients.get(key.apiKey);
  if (cached) return cached;

  const client = new GoogleGenAI({
    apiKey: key.apiKey,
    httpOptions: {
      timeout: getAiTimeoutMs(),
      // إعادة المحاولة عندنا، مش عند الـSDK، عشان نقدر نلف بين المفاتيح
      retryOptions: { attempts: 1 },
      headers: { 'User-Agent': 'aijeb-reply-engine' },
    },
  });
  clients.set(key.apiKey, client);
  return client;
}

function isAvailable(key: KeyState, nowMs: number): boolean {
  return key.disabledUntil <= nowMs && key.cooldownUntil <= nowMs;
}

function nextAvailableAt(nowMs: number): number {
  const times = keys
    .map((key) => Math.max(key.disabledUntil, key.cooldownUntil))
    .filter((time) => time > nowMs);
  if (times.length === 0) return nowMs;
  return Math.min(...times);
}

function pickKey(exclude: Set<number>): KeyState | null {
  const list = loadKeys();
  const nowMs = runtime.now();
  if (list.length === 0) return null;

  for (let step = 0; step < list.length; step += 1) {
    const index = (cursor + step) % list.length;
    const key = list[index];
    if (exclude.has(key.index)) continue;
    if (!isAvailable(key, nowMs)) continue;
    cursor = (index + 1) % list.length;
    return key;
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* تصنيف الأخطاء                                                       */
/* ------------------------------------------------------------------ */

function msUntilNextMidnightPacific(nowMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));

  const pick = (type: string): number => Number(parts.find((part) => part.type === type)?.value || 0);
  const hour = pick('hour') % 24;
  const elapsedMs = ((hour * 60 + pick('minute')) * 60 + pick('second')) * 1000;
  return Math.max(60_000, 24 * 60 * 60 * 1000 - elapsedMs);
}

function extractStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as { status?: unknown; code?: unknown; statusCode?: unknown };
  for (const value of [candidate.status, candidate.statusCode, candidate.code]) {
    const num = typeof value === 'string' ? Number(value) : value;
    if (typeof num === 'number' && Number.isFinite(num) && num >= 100 && num < 600) return num;
  }
  return undefined;
}

function extractRetryAfterMs(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as { retryAfterMs?: unknown; retryDelay?: unknown };
  if (typeof candidate.retryAfterMs === 'number' && candidate.retryAfterMs > 0) {
    return candidate.retryAfterMs;
  }
  if (typeof candidate.retryDelay === 'string') {
    const seconds = Number(candidate.retryDelay.replace(/[^\d.]/g, ''));
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  }
  return undefined;
}

export function classifyAiError(err: unknown, keyLabel?: string): AiCallError {
  if (err instanceof AiCallError) return err;

  const message = err instanceof Error ? err.message : String(err ?? 'خطأ غير معروف');
  const status = extractStatus(err);
  const retryAfter = extractRetryAfterMs(err);
  const lower = message.toLowerCase();

  const looksDailyQuota =
    /per\s*day|per_day|daily|rpd|requests per day|quota.*day|day.*quota/.test(lower);
  const looksRateLimit =
    status === 429 ||
    /429|resource_exhausted|rate limit|rate-limit|too many requests|quota exceeded|exceeded your current quota/.test(
      lower
    );
  const looksAuth =
    status === 401 ||
    status === 403 ||
    /401|403|api[_ ]?key|permission_denied|unauthenticated|invalid api key|api key not valid/.test(
      lower
    );
  const looksTimeout =
    /timeout|timed out|etimedout|deadline_exceeded|aborted|انتهت مهلة/.test(lower);
  const looksServer =
    (typeof status === 'number' && status >= 500) ||
    /500|502|503|504|unavailable|internal error|overloaded|fetch failed|econnreset|socket hang up/.test(
      lower
    );

  if (looksRateLimit) {
    const waitMs = looksDailyQuota
      ? msUntilNextMidnightPacific(runtime.now())
      : retryAfter ?? 60_000;
    return new AiCallError('rate_limit', message, {
      retryAfterMs: Math.max(5_000, waitMs),
      keyLabel,
      status,
    });
  }

  if (looksAuth) {
    return new AiCallError('auth', message, { keyLabel, status, retryAfterMs: 24 * 60 * 60 * 1000 });
  }

  if (looksTimeout) {
    return new AiCallError('timeout', message, { keyLabel, status, retryAfterMs: 20_000 });
  }

  if (looksServer) {
    return new AiCallError('server', message, { keyLabel, status, retryAfterMs: 30_000 });
  }

  return new AiCallError('request', message, { keyLabel, status });
}

/* ------------------------------------------------------------------ */
/* النداء                                                              */
/* ------------------------------------------------------------------ */

export interface ModelPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
}

export interface ModelRequest {
  systemInstruction: string;
  parts: ModelPart[];
  responseSchema: unknown;
  /** حد أقصى لتوكنز الرد. الافتراضي من AI_MAX_OUTPUT_TOKENS */
  maxOutputTokens?: number;
}

export interface ModelTransportContext {
  model: string;
  keyLabel: string;
  timeoutMs: number;
  thinkingLevel: ThinkingLevel;
}

export type ModelTransport = (request: ModelRequest, context: ModelTransportContext) => Promise<string>;

export interface ModelResult {
  text: string;
  model: string;
  keyLabel: string;
  attempts: number;
}

let overrideTransport: ModelTransport | null = null;

/** للتشغيل التجريبي: استبدال النداء الحقيقي بدالة وهمية. */
export function setModelTransport(transport: ModelTransport | null): void {
  overrideTransport = transport;
}

async function realGenerate(
  request: ModelRequest,
  context: ModelTransportContext,
  key: KeyState
): Promise<string> {
  const client = getClient(key);
  const response = await client.models.generateContent({
    model: context.model,
    contents: { parts: request.parts as never },
    config: {
      systemInstruction: request.systemInstruction,
      thinkingConfig: { thinkingLevel: context.thinkingLevel },
      responseMimeType: 'application/json',
      responseSchema: request.responseSchema as never,
      maxOutputTokens: request.maxOutputTokens ?? getAiMaxOutputTokens(),
    },
  });

  const usage = response.usageMetadata;
  usageTotals.requests += 1;
  usageTotals.promptTokens += Number(usage?.promptTokenCount || 0);
  usageTotals.outputTokens +=
    Number(usage?.candidatesTokenCount || 0) + Number(usage?.thoughtsTokenCount || 0);

  return response.text ?? '';
}

function backoffMs(round: number): number {
  // ٢ ث → ٨ ث → ٣٢ ث (مع jitter عشان مفيش تصادم)
  const base = 2000 * 4 ** (round - 1);
  const capped = Math.min(Math.max(base, 1000), 60_000);
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(capped * jitter);
}

async function callOnce(
  request: ModelRequest,
  model: string,
  key: KeyState
): Promise<string> {
  const context: ModelTransportContext = {
    model,
    keyLabel: key.label,
    timeoutMs: getAiTimeoutMs(),
    thinkingLevel: getThinkingLevel(),
  };

  if (overrideTransport) {
    return overrideTransport(request, context);
  }
  return realGenerate(request, context, key);
}

/**
 * نداء الموديل مع لف بين المفاتيح وإعادة محاولة.
 * بيرمي AiCallError لو فشل كله — والمتصل بيعمل تأجيل للتعليق، مش رد ثابت.
 */
export async function callModel(request: ModelRequest): Promise<ModelResult> {
  const list = loadKeys();
  if (list.length === 0) {
    throw new AiCallError('not_configured', 'مفيش مفتاح Gemini متظبط على الخادم (GEMINI_API_KEYS)');
  }

  const models = [getAiModel(), ...getAiFallbackModels()];
  const maxAttempts = getAiMaxAttempts();
  let lastError: AiCallError | null = null;
  let totalAttempts = 0;

  for (let round = 1; round <= maxAttempts; round += 1) {
    const triedThisRound = new Set<number>();
    let roundStop = false;
    let hardStop = false;

    for (let keyTurn = 0; keyTurn < list.length; keyTurn += 1) {
      if (roundStop || hardStop) break;
      const key = pickKey(triedThisRound);
      if (!key) break;
      triedThisRound.add(key.index);
      totalAttempts += 1;

      let brokeOutOfModels = false;
      for (const model of models) {
        try {
          const text = await callOnce(request, model, key);
          if (!text || !text.trim()) {
            throw new AiCallError('empty_response', 'الموديل رجع نص فاضي', {
              keyLabel: key.label,
              retryAfterMs: 15_000,
            });
          }
          key.failures = 0;
          key.cooldownUntil = 0;
          key.successCount += 1;
          key.lastError = undefined;
          return { text, model, keyLabel: key.label, attempts: totalAttempts };
        } catch (err) {
          const error = classifyAiError(err, key.label);
          key.failures += 1;
          key.lastError = error.message.slice(0, 200);
          lastError = error;

          if (error.kind === 'rate_limit') {
            key.cooldownUntil = runtime.now() + (error.retryAfterMs ?? 60_000);
          } else if (error.kind === 'auth') {
            key.disabledUntil = runtime.now() + (error.retryAfterMs ?? 24 * 60 * 60 * 1000);
          }

          if (error.kind === 'request') {
            // موديل مش متاح للمفتاح ده: جرّب الموديل اللي بعده
            continue;
          }

          brokeOutOfModels = true;

          // مشكلة في الموديل نفسه: مفيش فايدة نلف على كل المفاتيح، نستنى ونعيد
          if (error.kind === 'server' || error.kind === 'timeout' || error.kind === 'empty_response') {
            roundStop = true;
          }
          break;
        }
      }

      // كل الموديلات رجّعت خطأ طلب (404/400) — مش هنحلّه بإعادة المحاولة
      if (!brokeOutOfModels) {
        hardStop = true;
      }
    }

    if (hardStop) break;

    const nowMs = runtime.now();
    const anyAvailable = keys.some((key) => isAvailable(key, nowMs));
    if (!anyAvailable) {
      const waitMs = Math.max(5_000, nextAvailableAt(nowMs) - nowMs);
      throw new AiCallError(
        lastError?.kind ?? 'rate_limit',
        lastError?.message || 'كل المفاتيح وصلت حدها',
        { retryAfterMs: waitMs, keyLabel: lastError?.keyLabel }
      );
    }

    if (round < maxAttempts) {
      await runtime.sleep(backoffMs(round));
    }
  }

  throw (
    lastError ??
    new AiCallError('server', 'فشل نداء الذكاء الاصطناعي من غير رسالة واضحة', {
      retryAfterMs: 60_000,
    })
  );
}

/* ------------------------------------------------------------------ */
/* حالة المفاتيح للواجهة (من غير أي مفتاح نفسه)                        */
/* ------------------------------------------------------------------ */

export interface AiKeyStatus {
  configured: boolean;
  model: string;
  total: number;
  active: number;
  cooling: number;
  nextAvailableAt?: string;
  lastError?: string;
  keys: Array<{
    label: string;
    state: 'ready' | 'cooling' | 'disabled';
    retryAt?: string;
    failures: number;
    successCount: number;
  }>;
}

export function getAiKeyStatus(): AiKeyStatus {
  const list = loadKeys();
  const nowMs = runtime.now();
  const keysStatus = list.map((key) => {
    const readyAt = Math.max(key.cooldownUntil, key.disabledUntil);
    const state: 'ready' | 'cooling' | 'disabled' =
      key.disabledUntil > nowMs ? 'disabled' : key.cooldownUntil > nowMs ? 'cooling' : 'ready';
    return {
      label: key.label,
      state,
      retryAt: readyAt > nowMs ? new Date(readyAt).toISOString() : undefined,
      failures: key.failures,
      successCount: key.successCount,
    };
  });

  const nextMs = nextAvailableAt(nowMs);
  const lastError = list.map((key) => key.lastError).filter(Boolean).pop();

  return {
    configured: list.length > 0,
    model: getAiModel(),
    total: list.length,
    active: keysStatus.filter((key) => key.state === 'ready').length,
    cooling: keysStatus.filter((key) => key.state !== 'ready').length,
    nextAvailableAt: nextMs > nowMs ? new Date(nextMs).toISOString() : undefined,
    lastError,
    keys: keysStatus,
  };
}

export function resetAiKeyCooldowns(): void {
  const list = loadKeys();
  for (const key of list) {
    key.cooldownUntil = 0;
    key.disabledUntil = 0;
    key.failures = 0;
    key.lastError = undefined;
  }
  cursor = 0;
}
