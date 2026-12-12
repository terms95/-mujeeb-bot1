/**
 * ساعة واحدة للخادم، عشان التشغيل التجريبي يقدر يقدّم الوقت من غير انتظار حقيقي.
 */
export interface Clock {
  now(): number;
}

let clock: Clock = { now: () => Date.now() };

export function nowMs(): number {
  return clock.now();
}

export function setClock(next: Clock): void {
  clock = next;
}

export function resetClock(): void {
  clock = { now: () => Date.now() };
}
