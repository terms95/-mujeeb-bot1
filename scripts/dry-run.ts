/**
 * تشغيل تجريبي كامل من غير مفتاح حقيقي ومن غير أي اتصال بجوجل أو فيسبوك.
 *
 * بيشتغل بـ:  npm run dry-run
 *
 * اللي بيختبره:
 *  - مطابقة التعليقات للقواعد.
 *  - بناء البرومبت (وقواعد مهاب جواه).
 *  - نداء الموديل بسيناريوهات: نجاح، 429، مفتاح بيرجع حدّه، انقطاع، تعليق مستنفد.
 *  - إن الرد الثابت مش موجود خالص: أي فشل = تأجيل أو تسجيل فشل، ومفيش نص بيتبعت.
 *  - لف المفاتيح: كل مفتاح ليه حالة، ولو كله وقع التعليق يستنى.
 */

import { setClock } from '../server/clock.ts';
import {
  getAiKeyStatus,
  getAiMaxOutputTokens,
  resetAiKeyCooldowns,
  setAiRuntime,
  setModelTransport,
  type ModelRequest,
  type ModelTransportContext,
} from '../server/aiClient.ts';
import { buildCommentPrompt, buildSystemPrompt } from '../server/prompt.ts';
import { parseAiJsonPayload, shouldSendPostImage } from '../server/aiEngine.ts';
import { matchCommentAgainstRules, processIncomingComment } from '../server/replyEngine.ts';
import type { StoreData } from '../server/store.ts';
import type { AutoReplyRule } from '../src/types/facebook.ts';

/* ------------------------------------------------------------------ */
/* ساعة وهمية: بنقدّم الوقت بدل ما نستنى دقايق حقيقية                   */
/* ------------------------------------------------------------------ */

let virtualNow = Date.parse('2026-12-11T16:00:00+02:00');
const timeline: string[] = [];

function clockLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString('ar-EG', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Africa/Cairo',
  });
}

setClock({ now: () => virtualNow });
setAiRuntime({
  now: () => virtualNow,
  sleep: async (ms: number) => {
    virtualNow += ms;
    timeline.push(`انتظار ${Math.round(ms / 1000)} ث (بقى ${clockLabel(virtualNow)})`);
  },
});

function advance(ms: number): void {
  virtualNow += ms;
}

/* ------------------------------------------------------------------ */
/* موديل وهمي                                                          */
/* ------------------------------------------------------------------ */

type Behaviour = 'ok' | 'quota' | 'quota_daily' | 'overloaded' | 'timeout';

const plan = new Map<string, Behaviour[]>();
const alwaysFailing = new Set<string>();
const callLog: Array<{ comment: string; key: string; model: string; result: string }> = [];

function behavioursFor(comment: string): Behaviour[] {
  return plan.get(comment) ?? [];
}

function isAlwaysFailing(comment: string): boolean {
  return alwaysFailing.has(comment);
}

function extractComment(request: ModelRequest): string {
  const text = request.parts.map((part) => part.text || '').join('\n');
  const match = text.match(/نص التعليق:\s*"([\s\S]*?)"/);
  return (match?.[1] || '').trim();
}

setModelTransport(async (request: ModelRequest, context: ModelTransportContext) => {
  const comment = extractComment(request);
  const queue = behavioursFor(comment);
  const behaviour: Behaviour = isAlwaysFailing(comment)
    ? 'overloaded'
    : queue.length > 0
    ? queue.shift()!
    : 'ok';

  if (behaviour === 'quota') {
    callLog.push({ comment, key: context.keyLabel, model: context.model, result: '429' });
    throw Object.assign(new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric'), {
      status: 429,
    });
  }
  if (behaviour === 'quota_daily') {
    callLog.push({ comment, key: context.keyLabel, model: context.model, result: '429 (يومي)' });
    throw Object.assign(
      new Error('429 RESOURCE_EXHAUSTED: Quota exceeded, requests per day (RPD) limit reached'),
      { status: 429 }
    );
  }
  if (behaviour === 'overloaded') {
    callLog.push({ comment, key: context.keyLabel, model: context.model, result: '503' });
    throw Object.assign(new Error('503 The model is overloaded. Please try again later.'), {
      status: 503,
    });
  }
  if (behaviour === 'timeout') {
    callLog.push({ comment, key: context.keyLabel, model: context.model, result: 'timeout' });
    throw new Error('Deadline exceeded before the model responded');
  }

  callLog.push({ comment, key: context.keyLabel, model: context.model, result: 'ok' });
  const reply = `رد مولّد للتعليق: "${comment.slice(0, 40)}" — جملة مكتوبة مخصوص للتعليق ده.`;
  return JSON.stringify({ publicReply: reply, privateReply: '' });
});

/* ------------------------------------------------------------------ */
/* بيانات تجريبية                                                      */
/* ------------------------------------------------------------------ */

const pageId = 'page_dry_run';
const rule: AutoReplyRule = {
  id: 'rule_dry_run',
  pageId,
  postId: 'all',
  name: 'قاعدة تجريبية',
  enabled: true,
  matchMode: 'any',
  keywords: [],
  excludeKeywords: [],
  replyType: 'ai',
  aiPrompt: 'صفحة ألغاز: اللغز في المنشور، والحل ممنوع يتكتب في الكومنت.',
  publicReplies: ['رد ثابت قديم — المفروض ميتستخدمش أبدًا'],
  likeComment: true,
  sendPrivateReply: false,
  privateReplyText: '',
  priority: 10,
  triggeredCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function buildStore(): StoreData {
  return {
    pages: [
      {
        id: pageId,
        name: 'صفحة تجريبية',
        mode: 'sandbox',
        autoPolling: false,
        webhookSubscribed: false,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    rules: [rule],
    logs: [],
    repliedCommentIds: [],
    skippedCommentIds: [],
    webhookVerifyToken: 'dry_run',
    autoReplyEnabled: true,
    autoReplyDelaySeconds: 15,
    spintaxHistory: {},
    aiReplyCache: [],
    aiRetry: {},
    aiStatus: { consecutiveQuotaHits: 0, totalAiGenerated: 0, totalCacheServed: 0 },
    totalRepliesSent: 0,
    totalFailedReplies: 0,
  };
}

/* ------------------------------------------------------------------ */
/* مساعدات الطباعة                                                     */
/* ------------------------------------------------------------------ */

function line(text = ''): void {
  console.log(text);
}

function head(text: string): void {
  line();
  line('─'.repeat(72));
  line(text);
  line('─'.repeat(72));
}

function describe(log: Awaited<ReturnType<typeof processIncomingComment>>): string {
  if (!log) return 'من غير نتيجة (اتخطى قبل الإرسال)';
  const parts: string[] = [log.status];
  if (log.replySource) parts.push(`المصدر: ${log.replySource}`);
  if (log.publicReplySent) parts.push(`النص: "${log.publicReplySent.slice(0, 60)}"`);
  else parts.push('مفيش نص اتبعت');
  if (log.errorMessage) parts.push(`السبب: ${log.errorMessage.slice(0, 90)}`);
  return parts.join(' | ');
}

const results: Array<{ title: string; log: Awaited<ReturnType<typeof processIncomingComment>> }> = [];

async function runComment(params: {
  title: string;
  commentId: string;
  commentText: string;
  store: StoreData;
}): Promise<Awaited<ReturnType<typeof processIncomingComment>>> {
  const log = await processIncomingComment({
    page: params.store.pages[0],
    postId: 'post_dry_run',
    postMessage: 'لغز: حاجة لو شيلت منها حاجة كبرت. إيه هي؟',
    commentId: params.commentId,
    commenterName: 'أحمد محمود',
    commentText: params.commentText,
    source: 'sync',
    store: params.store,
  });
  results.push({ title: params.title, log });
  return log;
}

/* ------------------------------------------------------------------ */
/* التنفيذ                                                             */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  process.env.GEMINI_API_KEYS = 'dry_run_key_aaaaaaaaaaaa,dry_run_key_bbbbbbbbbbbb';
  delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';
  process.env.AI_MAX_ATTEMPTS = '3';
  process.env.AI_MAX_COMMENT_ATTEMPTS = '5';
  process.env.GEMINI_THINKING_LEVEL = 'low';

  head('١) المطابقة والبرومبت');
  const store = buildStore();
  const matched = matchCommentAgainstRules('الإجابة ٢٥', pageId, 'post_dry_run', store.rules);
  line(`قاعدة متطابقة: ${matched?.name ?? 'مفيش'} (النوع: ${matched?.replyType})`);
  line(`نموذج الموديل: ${getAiKeyStatus().model}`);
  line(`المفاتيح المحمّلة: ${getAiKeyStatus().total}`);
  line();
  line('— برومبت النظام (أول ٦ سطور) —');
  buildSystemPrompt('ألغاز العباقرة')
    .split('\n')
    .slice(0, 6)
    .forEach((text) => line(text));
  line();
  line('— برومبت التعليق —');
  line(
    buildCommentPrompt({
      postId: 'post_dry_run',
      postMessage: 'لغز: حاجة لو شيلت منها حاجة كبرت. إيه هي؟',
      hasImage: false,
      commenterName: 'أحمد محمود',
      commentText: 'الإجابة ٢٥',
      rulePrompt: rule.aiPrompt,
      wantPrivateReply: false,
    })
  );

  head('٢) سيناريوهات الرد');

  // ١: رد عادي
  const okLog = await runComment({
    title: 'إجابة صح — رد مولّد',
    commentId: 'c_ok_1',
    commentText: 'الإجابة ٢٥',
    store,
  });
  line(`[١] ${describe(okLog)}`);

  // ٢: تعليق تاني، مفتاح تاني (round-robin)
  const okLog2 = await runComment({
    title: 'إجابة غلط — رد مولّد بمفتاح تاني',
    commentId: 'c_ok_2',
    commentText: 'أظن ٣٠',
    store,
  });
  line(`[٢] ${describe(okLog2)}`);

  // ٣: إيموجي
  const okLog3 = await runComment({
    title: 'إيموجي — رد مولّد',
    commentId: 'c_ok_3',
    commentText: '❤️',
    store,
  });
  line(`[٣] ${describe(okLog3)}`);

  // ٤: كل المفاتيح 429 ثم ترجع
  plan.set('٧', ['quota', 'quota']);
  const quotaLog = await runComment({
    title: '429 على كل المفاتيح — تأجيل',
    commentId: 'c_quota',
    commentText: '٧',
    store,
  });
  line(`[٤] ${describe(quotaLog)}`);
  const retryEntry = store.aiRetry['c_quota'];
  line(
    `     المفتاح الأول: ${getAiKeyStatus().keys[0]?.state} · الثاني: ${
      getAiKeyStatus().keys[1]?.state
    } · التعليق هيتعاد بعد: ${retryEntry ? clockLabel(Date.parse(retryEntry.nextAttemptAt)) : '—'}`
  );

  advance(61_000);
  const quotaRetry = await runComment({
    title: 'بعد رجوع المفتاح — رد مولّد',
    commentId: 'c_quota',
    commentText: '٧',
    store,
  });
  line(`[٥] بعد ما الوقت عدّى: ${describe(quotaRetry)}`);

  // ٦: فشل متكرر لحد الاستنفاد
  alwaysFailing.add('مش عارف');
  let hardLog = await runComment({
    title: 'انقطاع مستمر — محاولة ١',
    commentId: 'c_hard',
    commentText: 'مش عارف',
    store,
  });
  line(`[٦] ${describe(hardLog)}`);

  for (let pass = 2; pass <= 5; pass += 1) {
    const entry = store.aiRetry['c_hard'];
    if (entry) advance(new Date(entry.nextAttemptAt).getTime() - virtualNow + 1000);
    hardLog = await runComment({
      title: `انقطاع مستمر — محاولة ${pass}`,
      commentId: 'c_hard',
      commentText: 'مش عارف',
      store,
    });
    line(`[٧-${pass}] ${describe(hardLog)}`);
  }

  // ٧: توزيع بين أكتر من مزود (pooling)
  process.env.AI_PROVIDERS = 'gemini,groq';
  process.env.GEMINI_RPD = '2';
  process.env.GROQ_API_KEYS = 'dry_run_groq_key_aaaaaaaaaaaa';
  process.env.GROQ_MODELS = 'qwen/qwen3.8-27b';
  process.env.GROQ_RPD = '100';
  const poolStatus = getAiKeyStatus();
  const poolLog = await runComment({
    title: 'توزيع المزودين — جيميني قرب يخلص',
    commentId: 'c_pool',
    commentText: '٨٨',
    store,
  });
  line(
    `[٨] توزيع المزودين: ${describe(poolLog)} · ${poolStatus.providers
      .map((provider) => `${provider.name} (${provider.remainingPct}%)`)
      .join(' · ')}`
  );
  const poolUsedSecondProvider = (callLog[callLog.length - 1]?.key || '').includes('Groq');

  // ٨: لف المفاتيح جوه المزود الواحد
  process.env.AI_PROVIDERS = 'groq';
  process.env.GROQ_API_KEYS = 'dry_run_groq_key_aaaaaaaaaaaa,dry_run_groq_key_bbbbbbbbbbbb';
  process.env.GROQ_RPD = '1000';
  const beforeRotation = callLog.length;
  await runComment({ title: 'لف المفاتيح ١', commentId: 'c_rot1', commentText: '١١', store });
  await runComment({ title: 'لف المفاتيح ٢', commentId: 'c_rot2', commentText: '١٢', store });
  const rotationKeys = new Set(callLog.slice(beforeRotation).map((entry) => entry.key));
  const keysRotateInsideProvider = rotationKeys.size > 1;
  delete process.env.AI_PROVIDERS;
  delete process.env.GROQ_API_KEYS;
  delete process.env.GROQ_RPD;
  resetAiKeyCooldowns();

  delete process.env.AI_PROVIDERS;
  delete process.env.GEMINI_RPD;
  delete process.env.GROQ_API_KEYS;
  delete process.env.GROQ_MODELS;
  delete process.env.GROQ_RPD;
  resetAiKeyCooldowns();

  // ٧: من غير أي مفتاح
  delete process.env.GEMINI_API_KEYS;
  delete process.env.GEMINI_API_KEY;
  resetAiKeyCooldowns();
  const noKeyLog = await runComment({
    title: 'من غير مفتاح — تأجيل',
    commentId: 'c_nokey',
    commentText: '٤٠',
    store,
  });
  line(`[٩] من غير مفاتيح: ${describe(noKeyLog)}`);

  head('٣) سجل نداءات الموديل');
  callLog.forEach((entry, index) => {
    line(
      `${String(index + 1).padStart(2, '0')}. "${entry.comment.slice(0, 20)}" → ${entry.result} · ${
        entry.key
      } · ${entry.model}`
    );
  });

  head('٤) التلخيص');
  const replied = results.filter((item) => item.log?.status === 'replied');
  const deferred = results.filter((item) => item.log?.status === 'skipped');
  const failed = results.filter((item) => item.log?.status === 'failed');
  const canned = results.filter(
    (item) => item.log?.replySource === 'fallback' || item.log?.replySource === 'ai-cache'
  );
  const emptyReply = replied.filter((item) => !item.log?.publicReplySent?.trim());

  line(`ردود مولّدة بالذكاء الاصطناعي: ${replied.length}`);
  line(`تعليقات مؤجلة: ${deferred.length}`);
  line(`تعليقات فشلت نهائيًا: ${failed.length}`);
  line(`ردود ثابتة اتبعتت: ${canned.length}`);
  line(`ردود فاضية اتبعتت: ${emptyReply.length}`);
  line(`إجمالي نداءات الموديل: ${callLog.length}`);
  line(`الوقت الوهمي النهائي: ${clockLabel(virtualNow)}`);

  head('٥) التحققات');
  const checks: Array<[string, boolean]> = [
    ['كل الردود اللي اتبعتت مصدرها ai', replied.every((item) => item.log?.replySource === 'ai')],
    ['مفيش أي رد ثابت أو من كاش', canned.length === 0],
    ['مفيش رد فاضي اتبعت', emptyReply.length === 0],
    ['التعليقات المؤجلة مبعتش عنها أي نص', deferred.every((item) => !item.log?.publicReplySent)],
    ['التعليقات الفاشلة مبعتش عنها أي نص', failed.every((item) => !item.log?.publicReplySent)],
    ['تعليق الـ429 اترد عليه بعد رجوع المفتاح', quotaRetry?.status === 'replied'],
    ['التعليق المستنفد اتسجل failed', hardLog?.status === 'failed'],
    ['من غير مفتاح: مفيش رد ثابت', noKeyLog?.status === 'skipped'],
    [
      'المفاتيح بتلف (أكتر من مفتاح استخدم)',
      new Set(callLog.map((entry) => entry.key)).size > 1,
    ],
    [
      'صورة المنشور مش بتتبعت لما مش محتاجة',
      !shouldSendPostImage('auto', {
        postMessage: 'لغز: حاجة بتطير ومش عندها جناح، إيه هي؟ اكتبوا توقعاتكم في الكومنتات',
        commentText: 'تمام يا معلم',
      }),
    ],
    [
      'صورة المنشور بتتبعت لما التعليق بيشاور عليها',
      shouldSendPostImage('auto', { postMessage: 'شوف الصورة دي وحل اللغز', commentText: 'الصورة دي صعبة' }),
    ],
    ['حد الرد الافتراضي ٩٠٠ توكن', getAiMaxOutputTokens() === 900],
    ['نص إنجليزي مقطوع مش بيتقبل كرد', parseAiJsonPayload('Here is the', false) === null],
    ['JSON مقطوع مش بيتقبل كرد', parseAiJsonPayload('{"publicReply":"تم', false) === null],
    ['رد عربي صريح من غير JSON بيتقبل', (parseAiJsonPayload('رد عربي جميل', false)?.publicReply || '') === 'رد عربي جميل'],
    ['JSON سليم بيتقبل', (parseAiJsonPayload('{"publicReply":"تمام يا صاحبي"}', false)?.publicReply || '') === 'تمام يا صاحبي'],
    ['لما مزود يقرب يخلص الطلبات تتحول للمزود التاني', poolUsedSecondProvider],
    ['المفاتيح بتلف جوه المزود الواحد', keysRotateInsideProvider],
  ];

  let allPassed = true;
  for (const [label, pass] of checks) {
    line(`${pass ? '✔' : '✘'} ${label}`);
    if (!pass) allPassed = false;
  }

  if (timeline.length > 0) {
    head('٦) الانتظار الوهمي (backoff)');
    timeline.forEach((entry) => line(`· ${entry}`));
  }

  line();
  if (!allPassed) {
    line('النتيجة: فشل — فيه تحقق واحد أو أكتر مش عدّى.');
    process.exitCode = 1;
    return;
  }
  line('النتيجة: كله عدّى. المنطق سليم من غير مفتاح حقيقي.');
}

main().catch((err) => {
  console.error('التشغيل التجريبي وقع:', err);
  process.exitCode = 1;
});
