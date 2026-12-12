import { Type } from '@google/genai';
import type { AutoReplyRule } from '../src/types/facebook.ts';
import {
  AiCallError,
  callModel,
  getAiModel,
  isAiConfigured,
  type AiErrorKind,
  type ModelPart,
} from './aiClient.ts';
import { buildCommentPrompt, buildSystemPrompt } from './prompt.ts';

export { isAiConfigured };

/**
 * محرك الرد الذكي.
 *
 * مفيش هنا أي رد ثابت ولا رد مخزّن: يا إما الموديل بيرد، يا إما النداء بيرجع
 * فشل للمتصل. المتصل (replyEngine) هو اللي بيأجّل التعليق ويعيد المحاولة بعدين.
 */

const postImageCache = new Map<string, { mimeType: string; data: string; cachedAt: number }>();
const IMAGE_TIMEOUT_MS = 5000;
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;

async function fetchImagePart(imageUrl?: string): Promise<ModelPart | null> {
  if (!imageUrl || !/^https?:\/\//i.test(imageUrl)) return null;

  const existing = postImageCache.get(imageUrl);
  if (existing && Date.now() - existing.cachedAt < 15 * 60 * 1000) {
    return { inlineData: { mimeType: existing.mimeType, data: existing.data } };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
    const res = await fetch(imageUrl, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return null;

    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) return null;

    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > IMAGE_MAX_BYTES) {
      return null;
    }

    const base64 = Buffer.from(arrayBuf).toString('base64');
    if (postImageCache.size >= 30) {
      const oldestKey = postImageCache.keys().next().value;
      if (oldestKey) postImageCache.delete(oldestKey);
    }
    postImageCache.set(imageUrl, { mimeType: contentType, data: base64, cachedAt: Date.now() });
    return { inlineData: { mimeType: contentType, data: base64 } };
  } catch {
    return null;
  }
}

export function parseAiJsonPayload(
  rawText: string,
  wantPrivateReply: boolean
): { publicReply: string; privateReply: string } | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) return null;

  const tryParse = (candidate: string): { publicReply: string; privateReply: string } | null => {
    try {
      const parsed = JSON.parse(candidate) as { publicReply?: unknown; privateReply?: unknown };
      if (parsed && typeof parsed === 'object') {
        const pub = typeof parsed.publicReply === 'string' ? parsed.publicReply.trim() : '';
        const priv =
          wantPrivateReply && typeof parsed.privateReply === 'string'
            ? parsed.privateReply.trim()
            : '';
        if (pub || priv) {
          return { publicReply: pub, privateReply: priv };
        }
      }
    } catch {
      // ignore parse failure
    }
    return null;
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParse(cleaned.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  // لو الموديل رجع نص عربي صريح بدل JSON: نقبله بشرطين — إنه عربي فعلًا،
  // وإنه مش جزء من JSON مقطوع. أي نص إنجليزي أو مقطوع بيترفض، والتعليق يتأجل.
  const arabicLetters = (cleaned.match(/[\u0621-\u064A]/g) || []).length;
  const looksLikeBrokenJson = /"publicReply"|"privateReply"/.test(cleaned);
  if (!cleaned.startsWith('{') && !looksLikeBrokenJson && arabicLetters >= 2) {
    return { publicReply: cleaned.slice(0, 600), privateReply: '' };
  }

  return null;
}

const REPLY_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    publicReply: {
      type: Type.STRING,
      description: 'الرد العام المختصر على تعليق فيسبوك، من غير ذكر الإجابة الصحيحة',
    },
    privateReply: {
      type: Type.STRING,
      description: 'الرسالة الخاصة في ماسنجر، أو نص فارغ إذا لم تُطلب',
    },
  },
  required: ['publicReply', 'privateReply'],
};

export interface AiReplyParams {
  rule: AutoReplyRule;
  pageId: string;
  pageName: string;
  postId?: string;
  postMessage?: string;
  postImageUrl?: string;
  commenterName: string;
  commentText: string;
  wantPrivateReply: boolean;
}

export type AiReplyResult =
  | {
      ok: true;
      publicReplyText: string;
      privateReplyText: string;
      model: string;
      keyLabel: string;
      attempts: number;
    }
  | {
      ok: false;
      kind: AiErrorKind;
      error: string;
      retryAfterMs: number;
    };

/* ------------------------------------------------------------------ */
/* هل نبعت صورة المنشور للموديل؟                                       */
/* ------------------------------------------------------------------ */

export type ImagePolicy = 'auto' | 'always' | 'never';

export function getImagePolicy(): ImagePolicy {
  const raw = (process.env.AI_SEND_POST_IMAGE || 'auto').trim().toLowerCase();
  if (raw === 'always' || raw === 'never') return raw;
  return 'auto';
}

const IMAGE_HINT_RE =
  /(صورة|الصوره|شكل|الشكل|رسم|مرسوم|مرسومة|مرسومه|فوق|تحت|قدامك|أمامك|امامك|اللي في|photo|image|picture)/i;

/**
 * سياسة auto: الصورة تتبعت بس لو المنشور مش فيه نص كفاية (يعني الصورة هي السؤال)،
 * أو التعليق/القاعدة بيتكلموا عن حاجة في الصورة. غير كده بنوفّر توكنز الصورة.
 */
export function shouldSendPostImage(
  policy: ImagePolicy,
  params: { postMessage?: string; commentText: string; rulePrompt?: string }
): boolean {
  if (policy === 'never') return false;
  if (policy === 'always') return true;
  const postText = (params.postMessage || '').trim();
  if (postText.length < 40) return true;
  if (IMAGE_HINT_RE.test(params.commentText || '')) return true;
  if (params.rulePrompt && IMAGE_HINT_RE.test(params.rulePrompt)) return true;
  return false;
}

export async function generateAiReply(params: AiReplyParams): Promise<AiReplyResult> {
  const {
    rule,
    pageName,
    postId,
    postMessage,
    postImageUrl,
    commenterName,
    commentText,
    wantPrivateReply,
  } = params;

  const imagePolicy = getImagePolicy();
  const sendImage = shouldSendPostImage(imagePolicy, {
    postMessage,
    commentText,
    rulePrompt: rule.aiPrompt,
  });
  const imagePart = sendImage ? await fetchImagePart(postImageUrl) : null;

  const promptText = buildCommentPrompt({
    postId,
    postMessage,
    hasImage: Boolean(imagePart),
    commenterName,
    commentText,
    rulePrompt: rule.aiPrompt,
    wantPrivateReply,
  });

  const parts: ModelPart[] = imagePart ? [imagePart, { text: promptText }] : [{ text: promptText }];

  try {
    const result = await callModel({
      systemInstruction: buildSystemPrompt(pageName),
      parts,
      responseSchema: REPLY_SCHEMA,
    });

    const parsed = parseAiJsonPayload(result.text, wantPrivateReply);
    if (!parsed || (!parsed.publicReply && !parsed.privateReply)) {
      return {
        ok: false,
        kind: 'empty_response',
        error: 'رد الموديل مش قابل للاستخدام (مفيش نص رد)',
        retryAfterMs: 20_000,
      };
    }

    return {
      ok: true,
      publicReplyText: parsed.publicReply.slice(0, 600),
      privateReplyText: wantPrivateReply ? parsed.privateReply.slice(0, 900) : '',
      model: result.model,
      keyLabel: result.keyLabel,
      attempts: result.attempts,
    };
  } catch (err) {
    const error = err instanceof AiCallError ? err : new AiCallError('server', String(err));
    return {
      ok: false,
      kind: error.kind,
      error: error.message.slice(0, 200),
      retryAfterMs: error.retryAfterMs ?? 60_000,
    };
  }
}

export function describeAiModel(): string {
  return getAiModel();
}
