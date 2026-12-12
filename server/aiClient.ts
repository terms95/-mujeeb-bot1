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

export type ProviderKind = 'gemini' | 'openai';

interface KeyState {
  index: number;
  label: string;
  apiKey: string;
  provider: string;
  cooldownUntil: number;
  disabledUntil: number;
  lastError?: string;
  failures: number;
  successCount: number;
}

interface ProviderState {
  name: string;
  label: string;
  kind: ProviderKind;
  baseUrl?: string;
  models: string[];
  rpm: number;
  rpd: number;
  keys: KeyState[];
  cursor: number;
  minuteStart: number;
  minuteCount: number;
  dayKey: string;
  dayCount: number;
  requests: number;
  successCount: number;
  lastError?: string;
}

let pool: ProviderState[] = [];
let poolSignature = '';
const clients = new Map<string, GoogleGenAI>();

const PLACEHOLDER_KEYS = new Set(['MY_GEMINI_API_KEY', 'YOUR_API_KEY', 'GEMINI_API_KEY']);

interface KnownProvider {
  kind: ProviderKind;
  label: string;
  baseUrl?: string;
  models: string[];
  rpm: number;
  rpd: number;
}

/**
 * المزودين المعروفين وأرقامهم الافتراضية.
 * الأرقام دي تقديرية من صفحات المزودين الرسمية، وبتتظبط من متغيرات البيئة
 * (<NAME>_RPM و <NAME>_RPD) عشان تتطابق مع حسابك الحقيقي.
 */
const KNOWN_PROVIDERS: Record<string, KnownProvider> = {
  gemini: { kind: 'gemini', label: 'Gemini', models: [], rpm: 0, rpd: 0 },
  groq: {
    kind: 'openai',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'],
    rpm: 30,
    rpd: 1000,
  },
  openrouter: {
    kind: 'openai',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [],
    rpm: 20,
    rpd: 50,
  },
  cerebras: {
    kind: 'openai',
    label: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    models: ['qwen-3.8-27b'],
    rpm: 5,
    rpd: 0,
  },
  mistral: {
    kind: 'openai',
    label: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    models: ['mistral-small-latest'],
    rpm: 0,
    rpd: 0,
  },
};

function envValue(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

function splitList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,;]+/)
        .map((value) => value.trim())
        .filter((value) => value.length > 0 && !PLACEHOLDER_KEYS.has(value))
    )
  );
}

function readProviderKeys(name: string): string[] {
  const upper = name.toUpperCase();
  const raw = [envValue(`${upper}_API_KEYS`, `${upper}_API_KEY`)];
  if (name === 'gemini') {
    raw.push(envValue('GEMINI_API_KEYS', 'GEMINI_API_KEY'));
  }
  return splitList(raw.filter(Boolean).join('\n')).filter((value) => value.length >= 8);
}

function readProviderModels(name: string, known: KnownProvider | undefined): string[] {
  const upper = name.toUpperCase();
  const fromEnv = splitList(envValue(`${upper}_MODELS`, `${upper}_MODEL`).replace(/[\s,;]+/g, ','));
  if (name === 'gemini') {
    const fallback = splitList(envValue('GEMINI_MODEL_FALLBACK').replace(/[\s,;]+/g, ','));
    const primary = envValue('GEMINI_MODEL') || 'gemini-4-hydrogen';
    const merged = Array.from(new Set([primary, ...fallback, ...fromEnv]));
    return merged.filter(Boolean);
  }
  if (fromEnv.length > 0) return fromEnv;
  return known?.models ? [...known.models] : [];
}

function numericEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  if (Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  return fallback;
}

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function buildPool(): ProviderState[] {
  const order = splitList(envValue('AI_PROVIDERS').replace(/[\s,;]+/g, ',')) as string[];
  const names = order.length > 0 ? order : ['gemini'];
  const built: ProviderState[] = [];

  for (const name of names) {
    const upper = name.toUpperCase();
    const known = KNOWN_PROVIDERS[name];
    if (envValue(`${upper}_ENABLED`).toLowerCase() === 'false') continue;

    const keys = readProviderKeys(name);
    const baseUrl = envValue(`${upper}_BASE_URL`) || known?.baseUrl || '';
    const kindRaw = envValue(`${upper}_KIND`).toLowerCase();
    const kind: ProviderKind =
      kindRaw === 'gemini' || kindRaw === 'openai'
        ? (kindRaw as ProviderKind)
        : known?.kind || (name === 'gemini' ? 'gemini' : 'openai');
    const models = readProviderModels(name, known);
    if (keys.length === 0 || models.length === 0) continue;
    if (kind === 'openai' && !baseUrl) continue;

    const label = known?.label || name;
    built.push({
      name,
      label,
      kind,
      baseUrl: baseUrl || undefined,
      models,
      rpm: numericEnv(`${upper}_RPM`, known?.rpm ?? 0),
      rpd: numericEnv(`${upper}_RPD`, known?.rpd ?? 0),
      keys: keys.map((apiKey, index) => ({
        index,
        label: `${label} مفتاح ${index + 1}`,
        apiKey,
        provider: name,
        cooldownUntil: 0,
        disabledUntil: 0,
        failures: 0,
        successCount: 0,
      })),
      cursor: 0,
      minuteStart: 0,
      minuteCount: 0,
      dayKey: utcDayKey(runtime.now()),
      dayCount: 0,
      requests: 0,
      successCount: 0,
    });
  }

  return built;
}

function getPool(): ProviderState[] {
  const signature = JSON.stringify(
    (envValue('AI_PROVIDERS') || 'gemini') +
      '|' +
      Object.keys(process.env)
        .filter((key) => /_API_KEYS?$|_MODELS?$|_RPM$|_RPD$|_BASE_URL$|_KIND$|_ENABLED$/.test(key))
        .sort()
        .map((key) => `${key}=${process.env[key]}`)
        .join('&')
  );

  if (signature !== poolSignature) {
    const previous = new Map(pool.map((entry) => [entry.name, entry]));
    poolSignature = signature;
    clients.clear();
    pool = buildPool();
    // نحافظ على عدّادات اليوم لما البناء يتكرر
    for (const entry of pool) {
      const old = previous.get(entry.name);
      if (!old) continue;
      if (old.dayKey === entry.dayKey) {
        entry.dayCount = old.dayCount;
        entry.requests = old.requests;
        entry.successCount = old.successCount;
        entry.minuteStart = old.minuteStart;
        entry.minuteCount = old.minuteCount;
        entry.lastError = old.lastError;
        entry.keys.forEach((key, index) => {
          const oldKey = old.keys[index];
          if (!oldKey || oldKey.apiKey !== key.apiKey) return;
          key.cooldownUntil = oldKey.cooldownUntil;
          key.disabledUntil = oldKey.disabledUntil;
          key.failures = oldKey.failures;
          key.successCount = oldKey.successCount;
          key.lastError = oldKey.lastError;
        });
      }
    }
  }
  return pool;
}

function allKeys(): KeyState[] {
  return getPool().flatMap((provider) => provider.keys);
}

export function isAiConfigured(): boolean {
  return getPool().some((provider) => provider.keys.length > 0);
}

export function getAiModel(): string {
  const first = getPool()[0];
  if (first && first.models.length > 0) return first.models[0];
  return process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
}

export function getAiFallbackModels(): string[] {
  const first = getPool()[0];
  return first ? first.models.slice(1) : [];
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
  // ٩٠٠ كفاية لرد قصير + توكنز التفكير، ومن غير ما يقطع الـJSON في النص
  return 900;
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

function isKeyAvailable(key: KeyState, nowMs: number): boolean {
  return key.disabledUntil <= nowMs && key.cooldownUntil <= nowMs;
}

function rollProviderWindows(provider: ProviderState, nowMs: number): void {
  if (nowMs - provider.minuteStart >= 60_000) {
    provider.minuteStart = nowMs;
    provider.minuteCount = 0;
  }
  const today = utcDayKey(nowMs);
  if (today !== provider.dayKey) {
    provider.dayKey = today;
    provider.dayCount = 0;
  }
}

/** نسبة السعة المتبقية عند المزود (١ = فاضي تمامًا، ٠ = خلص). */
function providerRemaining(provider: ProviderState, nowMs: number): number {
  rollProviderWindows(provider, nowMs);
  const parts: number[] = [];
  if (provider.rpd > 0) parts.push(1 - provider.dayCount / provider.rpd);
  if (provider.rpm > 0) parts.push(1 - provider.minuteCount / provider.rpm);
  if (parts.length === 0) return 1;
  return Math.max(0, Math.min(...parts));
}

interface Candidate {
  provider: ProviderState;
  key: KeyState;
}

/** لف المفاتيح جوه المزود الواحد (round-robin) قبل ما نروح لمزود تاني. */
function pickKeyRoundRobin(
  provider: ProviderState,
  exclude: Set<string>,
  nowMs: number
): KeyState | null {
  const list = provider.keys;
  if (list.length === 0) return null;
  for (let step = 0; step < list.length; step += 1) {
    const index = (provider.cursor + step) % list.length;
    const key = list[index];
    if (!isKeyAvailable(key, nowMs)) continue;
    if (exclude.has(`${provider.name}#${key.index}`)) continue;
    provider.cursor = (index + 1) % list.length;
    return key;
  }
  return null;
}

/**
 * اختيار المزود.
 * AI_ROUTING=priority (الافتراضي): أول مزود في AI_PROVIDERS عنده مفتاح متاح — يعني
 *   المفاتيح بتلف جوه المزود الأول، ولو كله وقع أو قرب يخلص بنروح للي بعده.
 * AI_ROUTING=balanced: المزود اللي سعته المتبقية أعلى (توزيع أحمال).
 */
function pickCandidate(exclude: Set<string>, nowMs: number): Candidate | null {
  const rawSwitch = Number(process.env.AI_PROVIDER_SWITCH_AT);
  const switchAt =
    Number.isFinite(rawSwitch) && rawSwitch >= 0 && rawSwitch <= 1 ? rawSwitch : 0.1;
  const routing = (process.env.AI_ROUTING || 'priority').trim().toLowerCase();
  const balanced = routing === 'balanced';

  const ready: Array<{ provider: ProviderState; key: KeyState; remaining: number }> = [];

  for (const provider of getPool()) {
    const key = pickKeyRoundRobin(provider, exclude, nowMs);
    if (!key) continue;
    const remaining = providerRemaining(provider, nowMs);
    if (remaining <= switchAt) continue;
    ready.push({ provider, key, remaining });
  }

  if (ready.length === 0) return null;
  if (balanced) ready.sort((a, b) => b.remaining - a.remaining);
  return { provider: ready[0].provider, key: ready[0].key };
}

function nextAvailability(nowMs: number): number {
  const times = allKeys()
    .map((key) => Math.max(key.disabledUntil, key.cooldownUntil))
    .filter((time) => time > nowMs);
  if (times.length === 0) return nowMs;
  return Math.min(...times);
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
  /** اسم المزود: gemini | groq | openrouter | ... */
  provider?: string;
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

/**
 * نداء أي مزود متوافق مع OpenAI (Groq، OpenRouter، Cerebras، Mistral...).
 * نفس شكل الطلب، والفرق بس في العنوان والمفتاح.
 */
async function openAiGenerate(
  request: ModelRequest,
  context: ModelTransportContext,
  key: KeyState,
  provider: ProviderState
): Promise<string> {
  const base = (provider.baseUrl || '').replace(/\/+$/, '');
  if (!base) {
    throw new AiCallError('request', `مفيش عنوان API متظبط للمزود ${provider.name}`, {
      keyLabel: key.label,
    });
  }

  const userContent: Array<Record<string, unknown>> = [];
  for (const part of request.parts) {
    if (part.text) {
      userContent.push({ type: 'text', text: part.text });
    } else if (part.inlineData) {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` },
      });
    }
  }

  const systemInstruction =
    `${request.systemInstruction}\n\n` +
    'أرجع JSON صالح بس، فيه المفتاحين publicReply و privateReply، من غير أي كلام برّاهم.';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.apiKey}`,
        ...(provider.name === 'openrouter'
          ? { 'HTTP-Referer': 'https://mujeeb-bot1.ethiodeploy.app', 'X-Title': 'Mujeeb' }
          : {}),
      },
      body: JSON.stringify({
        model: context.model,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userContent },
        ],
        temperature: 0.7,
        max_tokens: request.maxOutputTokens ?? getAiMaxOutputTokens(),
        response_format: { type: 'json_object' },
      }),
      signal: controller.signal,
    });

    const raw = await res.text();
    if (!res.ok) {
      const retryAfterHeader = Number(res.headers.get('retry-after'));
      const retryAfterMs =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader * 1000
          : undefined;
      const kind =
        res.status === 429
          ? 'rate_limit'
          : res.status === 401 || res.status === 403
            ? 'auth'
            : res.status >= 500
              ? 'server'
              : 'request';
      throw new AiCallError(kind, `${provider.label} ${res.status}: ${raw.slice(0, 200)}`, {
        status: res.status,
        keyLabel: key.label,
        retryAfterMs,
      });
    }

    const parsed = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    usageTotals.requests += 1;
    usageTotals.promptTokens += Number(parsed.usage?.prompt_tokens || 0);
    usageTotals.outputTokens += Number(parsed.usage?.completion_tokens || 0);
    return parsed.choices?.[0]?.message?.content ?? '';
  } finally {
    clearTimeout(timer);
  }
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
  key: KeyState,
  provider: ProviderState
): Promise<string> {
  const context: ModelTransportContext = {
    model,
    keyLabel: key.label,
    timeoutMs: getAiTimeoutMs(),
    thinkingLevel: getThinkingLevel(),
    provider: provider.name,
  };

  if (overrideTransport) {
    return overrideTransport(request, context);
  }
  if (provider.kind === 'gemini') {
    return realGenerate(request, context, key);
  }
  return openAiGenerate(request, context, key, provider);
}

/**
 * نداء الموديل عبر مجموعة المزودين: توزيع بالأحمال + لف بين المفاتيح + إعادة محاولة.
 * بيرمي AiCallError لو فشل كله — والمتصل بيعمل تأجيل للتعليق، مش رد ثابت.
 */
export async function callModel(request: ModelRequest): Promise<ModelResult> {
  const pool = getPool();
  if (pool.length === 0) {
    throw new AiCallError(
      'not_configured',
      'مفيش أي مزود ذكاء اصطناعي متظبط على الخادم (GEMINI_API_KEYS أو <PROVIDER>_API_KEYS)'
    );
  }

  const maxAttempts = getAiMaxAttempts();
  let lastError: AiCallError | null = null;
  let totalAttempts = 0;

  for (let round = 1; round <= maxAttempts; round += 1) {
    const tried = new Set<string>();
    let attemptedThisRound = 0;

    while (true) {
      const candidate = pickCandidate(tried, runtime.now());
      if (!candidate) break;
      const { provider, key } = candidate;
      tried.add(`${provider.name}#${key.index}`);
      attemptedThisRound += 1;
      totalAttempts += 1;
      provider.requests += 1;

      let providerBlocked = false;
      for (const model of provider.models) {
        try {
          const text = await callOnce(request, model, key, provider);
          if (!text || !text.trim()) {
            throw new AiCallError('empty_response', 'الموديل رجع نص فاضي', {
              keyLabel: key.label,
              retryAfterMs: 15_000,
            });
          }
          const nowMs = runtime.now();
          key.failures = 0;
          key.cooldownUntil = 0;
          key.lastError = undefined;
          key.successCount += 1;
          provider.successCount += 1;
          provider.lastError = undefined;
          rollProviderWindows(provider, nowMs);
          provider.minuteCount += 1;
          provider.dayCount += 1;
          return { text, model, keyLabel: key.label, attempts: totalAttempts };
        } catch (err) {
          const error = classifyAiError(err, key.label);
          const nowMs = runtime.now();
          key.failures += 1;
          key.lastError = error.message.slice(0, 200);
          provider.lastError = `${provider.label}: ${error.message.slice(0, 160)}`;
          lastError = error;

          if (error.kind === 'rate_limit') {
            const waitMs = error.retryAfterMs ?? 60_000;
            if (waitMs >= 5 * 60_000) {
              // الحصة اليومية خلصت: المزود كله يستريح لحد ما ترجع
              rollProviderWindows(provider, nowMs);
              provider.dayCount = provider.rpd > 0 ? provider.rpd : provider.dayCount + 1;
            } else {
              key.cooldownUntil = nowMs + waitMs;
            }
          } else if (error.kind === 'auth') {
            key.disabledUntil = nowMs + (error.retryAfterMs ?? 24 * 60 * 60 * 1000);
          } else if (
            error.kind === 'server' ||
            error.kind === 'timeout' ||
            error.kind === 'empty_response'
          ) {
            key.cooldownUntil = nowMs + (error.retryAfterMs ?? 30_000);
          }

          if (error.kind === 'request') {
            // موديل مش متاح للمزود ده: جرّب الموديل اللي بعده
            continue;
          }

          // المزود نفسه تعبان: نروح لمزود تاني في نفس الجولة
          providerBlocked = true;
          break;
        }
      }

      if (providerBlocked) continue;
    }

    const nowMs = runtime.now();
    const anyKeyReady = allKeys().some((key) => isKeyAvailable(key, nowMs));

    // مفيش ولا مفتاح متاح دلوقتي: منستناش جوه الطلب — التعليق يتأجل ويترجع لوحده
    if (!anyKeyReady || attemptedThisRound === 0) {
      const waitMs = Math.max(5_000, nextAvailability(nowMs) - nowMs);
      throw new AiCallError(
        lastError?.kind ?? 'rate_limit',
        lastError?.message || 'كل المزودين وصلوا حدهم',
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
    provider: string;
    state: 'ready' | 'cooling' | 'disabled';
    retryAt?: string;
    failures: number;
    successCount: number;
  }>;
  providers: AiProviderStatus[];
}

export interface AiProviderStatus {
  name: string;
  label: string;
  kind: ProviderKind;
  models: string[];
  keysTotal: number;
  keysActive: number;
  usedToday: number;
  dailyLimit: number;
  minuteLimit: number;
  remainingPct: number;
  lastError?: string;
}

export function getAiKeyStatus(): AiKeyStatus {
  const pool = getPool();
  const nowMs = runtime.now();
  const list = pool.flatMap((provider) => provider.keys);

  const keysStatus = list.map((key) => {
    const readyAt = Math.max(key.cooldownUntil, key.disabledUntil);
    const state: 'ready' | 'cooling' | 'disabled' =
      key.disabledUntil > nowMs ? 'disabled' : key.cooldownUntil > nowMs ? 'cooling' : 'ready';
    return {
      label: key.label,
      provider: key.provider,
      state,
      retryAt: readyAt > nowMs ? new Date(readyAt).toISOString() : undefined,
      failures: key.failures,
      successCount: key.successCount,
    };
  });

  const providers: AiProviderStatus[] = pool.map((provider) => {
    rollProviderWindows(provider, nowMs);
    return {
      name: provider.name,
      label: provider.label,
      kind: provider.kind,
      models: [...provider.models],
      keysTotal: provider.keys.length,
      keysActive: provider.keys.filter((key) => isKeyAvailable(key, nowMs)).length,
      usedToday: provider.dayCount,
      dailyLimit: provider.rpd,
      minuteLimit: provider.rpm,
      remainingPct: Math.round(providerRemaining(provider, nowMs) * 100),
      lastError: provider.lastError,
    };
  });

  const nextMs = nextAvailability(nowMs);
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
    providers,
  };
}

export function resetAiKeyCooldowns(): void {
  for (const provider of getPool()) {
    provider.lastError = undefined;
    for (const key of provider.keys) {
      key.cooldownUntil = 0;
      key.disabledUntil = 0;
      key.failures = 0;
      key.lastError = undefined;
    }
  }
}
