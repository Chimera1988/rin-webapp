import { normalizeTurnDecision } from './turn-decision.js';

const RECENT_MS = 30 * 60_000;
// Match only casual present-day check-ins, not plans, specific events or feelings in general.
const DAY = /(?:^|[^\p{L}])(?:день|выходн\p{L}*)(?=$|[^\p{L}])/iu;
const USER_DAY = /(?:у тебя|тво(?:й|я|[её]|и))/iu;
const DAY_CHECK = /(?:как[^.!?]{0,40}(?:день|выходн|проходит)|(?:день|выходн)[^.!?]{0,40}(?:как|проходит|держит|спокойн))/iu;
const CONTINUED_CALM = /(?:у тебя|тво[её])[^.!?]{0,45}спокойств[^.!?]{0,40}(?:держится|сохраняется|осталось)/iu;
const DAY_STATE = /(?:тихо|спокойно|хорошо|нормально|тяжело|суетно|без спешки|занят|на работе|отдыхаю|выходной)/iu;
const SELF = /(?:^|[^\p{L}])(?:у меня|мой|мне|я)(?=$|[^\p{L}])/iu;
const REOPEN = /(?:вс[её]|день|планы|обстановка|ситуация)\s+(?:вдруг\s+|теперь\s+)?(?:изменил\p{L}*|поменял\p{L}*)|(?:срочно|внезапно)\s+вызвали|(?:больше\s+не|уже\s+не)\s+(?:так\s+)?(?:спокойно|тихо)/iu;
const OTHER_TIME_OR_TOPIC = /(?:вчера|завтра|на прошл|на следующ|будет|план\p{L}*|(?:что|чем)\s+дела\p{L}*)/iu;
const sentences = text => String(text || '').match(/[^.!?…]+(?:[.!?…]+|$)|[.!?…]+/gu) || [];

function isDayCheckIn(sentence) {
  return sentence.includes('?') && !OTHER_TIME_OR_TOPIC.test(sentence)
    && (CONTINUED_CALM.test(sentence) || (DAY.test(sentence) && USER_DAY.test(sentence) && DAY_CHECK.test(sentence)));
}

export function recentAnsweredDayCheckIn(history = [], now = Date.now()) {
  let awaiting = false;
  let answered = false;
  for (const row of history.slice(-24)) {
    const ts = Number(row.ts);
    if (!Number.isFinite(ts) || ts <= 0 || ts > now || now - ts > RECENT_MS) continue;
    if (row.role === 'assistant' && ['text', 'voice'].includes(row.kind || 'text')
        && sentences(row.content).some(isDayCheckIn)) {
      awaiting = !answered;
    } else if (row.role === 'user') {
      const content = String(row.content || '');
      if (REOPEN.test(content)) { awaiting = false; answered = false; }
      else if (awaiting && !content.includes('?') && DAY_STATE.test(content)
        && (SELF.test(content) || DAY.test(content) || /^(?:тихо|спокойно|нормально|хорошо|тяжело|отдыхаю|занят)[^\p{L}]*$/iu.test(content.trim()))) {
        answered = true;
        awaiting = false;
      } else if (awaiting) awaiting = false;
    }
  }
  return answered;
}

// Keep decision/delivery/realization aligned so a dropped question-only beat
// doesn't shift another bubble, end the turn, or get voiced later on.
export function guardAnsweredDayCheckIn(turn, fallbackTurn) {
  const planned = [];
  const realized = [];
  let index = 0;
  let removed = false;
  for (const segment of turn.decision.delivery.segments) {
    if (segment.type !== 'text') { planned.push(segment); continue; }
    const original = turn.realization.segments[index++];
    if (!original) continue;
    const pieces = sentences(original.text);
    const kept = pieces.filter(piece => !isDayCheckIn(piece));
    if (kept.length === pieces.length) {
      planned.push(segment);
      realized.push(original);
      continue;
    }
    removed = true;
    const text = kept.join('').trim();
    if (text) { planned.push(segment); realized.push({ ...original, text }); }
  }
  if (!removed) return turn;
  if (!planned.length) return fallbackTurn();
  const decision = normalizeTurnDecision({
    ...turn.decision,
    question: realized.some(segment => segment.text.includes('?')) ? turn.decision.question : { mode: 'none', reason: null },
    delivery: {
      ...turn.decision.delivery,
      messageShape: realized.length > 1 ? 'split' : 'single',
      segments: planned
    }
  }, { source: turn.decision.source });
  return { ...turn, decision, realization: { ...turn.realization, segments: realized } };
}
