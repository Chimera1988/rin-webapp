import { normalizeTurnDecision, responseDepthBudget } from './turn-decision.js';
import { stabilizePersistentIntent } from './intent-policy.js';
import { isLaughPunchlineEcho } from './expression-novelty.js';

const clean = (value, max = 5000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const MALE_FORMS = new Map(Object.entries({
  решила: 'решил', сделала: 'сделал', сказала: 'сказал', подумала: 'подумал', захотела: 'захотел', хотела: 'хотел',
  смогла: 'смог', могла: 'мог', стала: 'стал', была: 'был', осталась: 'остался', пришла: 'пришёл', ушла: 'ушёл',
  поняла: 'понял', забыла: 'забыл', вспомнила: 'вспомнил', выбрала: 'выбрал', нашла: 'нашёл', попробовала: 'попробовал',
  начала: 'начал', продолжила: 'продолжил', пошла: 'пошёл', спросила: 'спросил', ответила: 'ответил', написала: 'написал',
  прочитала: 'прочитал', увидела: 'увидел', услышала: 'услышал', заметила: 'заметил', собралась: 'собрался', обещала: 'обещал',
  поддержала: 'поддержал', проверила: 'проверил', готова: 'готов', права: 'прав', рада: 'рад', сама: 'сам', одна: 'один',
  уверена: 'уверен', согласна: 'согласен', занята: 'занят', свободна: 'свободен', довольна: 'доволен', сердита: 'сердит',
  обижена: 'обижен', смущена: 'смущён', заинтригована: 'заинтригован', устала: 'устал'
}));

function preserveCase(source, replacement) {
  if (!source) return replacement;
  if (source === source.toUpperCase()) return replacement.toUpperCase();
  if (source[0] === source[0].toUpperCase()) return replacement[0].toUpperCase() + replacement.slice(1);
  return replacement;
}

export function repairMaleUserAddress(text = '') {
  let out = String(text || '');
  for (const [female, male] of MALE_FORMS) {
    const pattern = new RegExp(`(ты\\s+)(${female})(?=$|[^\\p{L}\\p{N}_])`, 'giu');
    out = out.replace(pattern, (_match, prefix, form) => `${prefix}${preserveCase(form, male)}`);
  }
  return out;
}

// Rin is rendered as plain messenger text, not Markdown/IRC roleplay. The model may
// occasionally emit *action* or **emphasis** out of chat convention; keep the words
// but remove the markup so physical/nonverbal actions remain natural prose.
export function stripMessengerAsteriskMarkup(text = '') {
  let out = String(text || '');
  let previous = null;
  let guard = 0;
  while (out !== previous && guard < 3) {
    previous = out;
    out = out.replace(/\*{1,2}([^*\n]{1,480})\*{1,2}/gu, '$1');
    guard += 1;
  }
  return out.replace(/[ \t]{2,}/gu, ' ').trim();
}

export function fitMessengerText(text = '', maxChars = 5000, finishSentence = false, sentenceGrace = 0) {
  const source = clean(text, 10000);
  const limit = Math.max(20, Number(maxChars) || 5000);
  if (source.length <= limit) return source;
  // Complete an interrogative thought instead of cutting off the second half
  // of a choice question at an arbitrary word ("...или больше свободы…").
  // If a question contains an optional illustration/comparison after an em
  // dash, retain its meaningful interrogative head and close with '?'.
  if (/[?…]\s*$/u.test(source)) {
    const dash = source.search(/\s+[—–]\s+/u);
    if (dash >= Math.floor(limit * 0.22)) {
      const head = source.slice(0, dash).trim();
      if (head.length >= 15 && head.length + 1 <= limit &&
          /(?:^|[^\p{L}])(?:что|как|какой|какая|какие|почему|зачем|когда|где|кто|можешь|будешь|хочешь|имеешь|считаешь|чувствуешь|представляешь)(?=$|[^\p{L}])/iu.test(head)) {
        return `${head.replace(/[,:;\s]+$/u, '')}?`;
      }
    }
  }
  if (finishSentence) {
    const complete = [...new Intl.Segmenter('ru', { granularity: 'sentence' }).segment(source)]
      .filter(({ segment }) => /[.!?][»”"'’\])]*\s*$/u.test(segment));
    const boundary = complete.findLast(({ index, segment }) => index + segment.trimEnd().length <= limit);
    if (boundary) return source.slice(0, boundary.index + boundary.segment.length).trim();
    // A single complete sentence can slightly exceed a soft per-bubble goal
    // rather than being clipped in the middle; the hard budget still applies.
    const first = complete[0];
    if (first?.index === 0 && first.segment.trimEnd().length <= limit + sentenceGrace) return first.segment.trim();
  }
  const candidate = source.slice(0, limit + 1);
  const sentenceBoundary = Math.max(
    candidate.lastIndexOf('. '),
    candidate.lastIndexOf('! '),
    candidate.lastIndexOf('? '),
    candidate.lastIndexOf('… ')
  );
  if (sentenceBoundary >= Math.floor(limit * 0.55)) return candidate.slice(0, sentenceBoundary + 1).trim();
  const lastSpace = candidate.lastIndexOf(' ', limit - 1);
  const cut = lastSpace >= Math.floor(limit * 0.60) ? lastSpace : limit - 1;
  return `${candidate.slice(0, cut).trim().replace(/[,:;—–-]+$/u, '')}…`;
}

function fitResponseDepthRealization(segments = [], maxTotal = 640, finishSentence = false) {
  const out = (Array.isArray(segments) ? segments : []).map(item => ({ ...item }));
  const textIndices = out.map((item, index) => item?.type === 'text' ? index : -1).filter(index => index >= 0);
  let total = textIndices.reduce((sum, index) => sum + String(out[index]?.text || '').length, 0);
  const limit = Math.max(80, Number(maxTotal) || 640);
  if (total <= limit || !textIndices.length) return { segments: out, changed: false };

  let guard = 0;
  while (total > limit && guard < 8) {
    guard += 1;
    const longest = textIndices
      .map(index => ({ index, length: String(out[index]?.text || '').length }))
      .sort((a, b) => b.length - a.length)[0];
    if (!longest || longest.length <= 40) break;
    const overflow = total - limit;
    const floor = textIndices.length > 1 ? 60 : 80;
    const target = Math.max(floor, longest.length - overflow);
    const next = fitMessengerText(out[longest.index].text, target, finishSentence);
    if (!next || next.length >= longest.length) break;
    out[longest.index].text = next;
    total = textIndices.reduce((sum, index) => sum + String(out[index]?.text || '').length, 0);
  }

  if (total > limit && textIndices.length === 1) {
    const index = textIndices[0];
    out[index].text = fitMessengerText(out[index].text, limit, finishSentence);
    total = String(out[index]?.text || '').length;
  }
  return { segments: out, changed: total < textIndices.reduce((sum, index) => sum + String(segments[index]?.text || '').length, 0) };
}

// Only used when the user explicitly forbids questions. Keep statements
// around a stray question instead of suppressing the entire response.
function removeQuestionSentences(text = '') {
  const source = String(text || '');
  if (!source.includes('?')) return source;
  return (source.match(/[^.!?…]*[.!?…]+|[^.!?…]+$/gu) || [])
    .filter(sentence => !sentence.includes('?'))
    .join('')
    .replace(/\s+/gu, ' ')
    .trim();
}

function duplicateKey(value = '') {
  return String(value || '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/gu, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}


function allowedVisualIds(candidates = []) {
  return new Set((Array.isArray(candidates) ? candidates : [])
    .map(item => String(item?.eventId || item || '').trim())
    .filter(Boolean));
}

export function stabilizeTurn({
  decision = null,
  realization = null,
  activeIntent = null,
  recentIntents = [],
  revision = 0,
  recentActs = [],
  conversationState = 'ongoing',
  stickerState = null,
  visualReplyCandidates = [],
  behaviorState = null,
  driveState = null,
  scene = null,
  fallbackText = 'Я тебя услышала.',
  longRequested = false,
  gameSession = null
} = {}) {
  const original = normalizeTurnDecision(decision || {}, { source: decision?.source || 'rin_mind_v2' });
  const originalTextSegments = Array.isArray(realization?.segments) ? realization.segments : [];
  const stickerAllowed = stickerState?.available === true;
  const recentStickerIds = Array.isArray(stickerState?.recentAssetIds) ? stickerState.recentAssetIds : [];
  const immediateStickerId = String(recentStickerIds[0] || '').trim().toLowerCase();
  const visualIds = allowedVisualIds(visualReplyCandidates);
  const warnings = [];
  const depthBudget = responseDepthBudget(original.delivery.responseDepth, { longRequested });

  let stickerSeen = false;
  let textIndex = 0;
  const nextPlanSegments = [];
  const nextRealizationSegments = [];
  const seenText = new Set();

  for (const segment of original.delivery.segments) {
    if (segment.type === 'sticker') {
      if (!stickerAllowed) {
        warnings.push(stickerState?.hardAvailable === false ? 'sticker_removed_hard_unavailable' : 'sticker_removed_behavior_unavailable');
        continue;
      }
      if (!segment.stickerIntent) {
        warnings.push('sticker_removed_missing_intent');
        continue;
      }
      if (
        immediateStickerId
        && String(segment.stickerIntent).trim().toLowerCase() === immediateStickerId
        && !stickerState?.explicitGesture
      ) {
        warnings.push('sticker_removed_immediate_repeat');
        continue;
      }
      if (stickerSeen) {
        warnings.push('extra_sticker_removed');
        continue;
      }
      stickerSeen = true;
      nextPlanSegments.push(segment);
      continue;
    }

    const realized = originalTextSegments[textIndex++] || null;
    let text = repairMaleUserAddress(realized?.text || '');
    const withoutAsteriskMarkup = stripMessengerAsteriskMarkup(text);
    if (withoutAsteriskMarkup !== text) warnings.push('asterisk_chat_markup_removed');
    text = fitMessengerText(withoutAsteriskMarkup, segment.maxChars, behaviorState?.finishSentenceOnFit, 32);
    if (!text) {
      warnings.push('empty_text_removed');
      continue;
    }
    const key = duplicateKey(text);
    if (key && seenText.has(key)) {
      warnings.push('duplicate_text_segment_removed');
      continue;
    }
    if (key) seenText.add(key);
    nextPlanSegments.push(segment);
    nextRealizationSegments.push({ type: 'text', purpose: segment.purpose, text });
  }

  const depthFit = fitResponseDepthRealization(nextRealizationSegments, depthBudget.hard, behaviorState?.finishSentenceOnFit);
  if (depthFit.changed) warnings.push('response_depth_budget_applied');
  nextRealizationSegments.length = 0;
  nextRealizationSegments.push(...depthFit.segments);

  // An explicit no-question boundary must constrain the delivered words too,
  // not merely decision.question.mode. Never add an LLM retry for this.
  if (behaviorState?.question?.strongNoQuestion) {
    for (const segment of nextRealizationSegments) {
      if (!String(segment?.text || '').includes('?')) continue;
      segment.text = removeQuestionSentences(segment.text) || 'Я тебя услышала.';
      warnings.push('explicit_no_question_guard_applied');
    }
  }

  let shortInterestApplied = false;
  if (behaviorState?.shortInterestReaction && original.question.mode !== 'required') {
    const first = nextRealizationSegments[0]?.text || '';
    const total = nextRealizationSegments.reduce((sum, segment) => sum + segment.text.length, 0);
    if (total > 105) {
      // Only remove an optional continuation after a complete, usable sentence.
      // Never truncate the first thought or invent a stock reply.
      const candidate = new Intl.Segmenter('ru', { granularity: 'sentence' })
        .segment(first)[Symbol.iterator]().next().value?.segment.trim();
      if (candidate && candidate.length <= 105 && !candidate.includes('?')) {
        const firstTextPlan = nextPlanSegments.findIndex(segment => segment.type === 'text');
        for (let i = nextPlanSegments.length - 1; i > firstTextPlan; i--) {
          if (nextPlanSegments[i].type === 'text') nextPlanSegments.splice(i, 1);
        }
        nextRealizationSegments[0].text = candidate;
        nextRealizationSegments.length = 1;
        shortInterestApplied = true;
        warnings.push('short_interest_reaction_preserved');
      }
    }
  }

  let decisionInput = {
    ...original,
    question: behaviorState?.question?.strongNoQuestion || shortInterestApplied
      ? { mode: 'none', reason: null }
      : original.question,
    replyLink: {
      targetEventId: original.replyLink?.targetEventId && visualIds.has(original.replyLink.targetEventId)
        ? original.replyLink.targetEventId
        : null,
      reason: original.replyLink?.targetEventId && visualIds.has(original.replyLink.targetEventId)
        ? original.replyLink.reason
        : null
    },
    delivery: {
      responseDepth: shortInterestApplied ? 'short' : original.delivery.responseDepth,
      messageShape: shortInterestApplied ? 'single' : original.delivery.messageShape,
      segments: nextPlanSegments
    },
    intentTransition: stabilizePersistentIntent({
      transition: original.intentTransition,
      decision: original,
      activeIntent,
      recentIntents,
      revision,
      recentActs,
      conversationState,
      behaviorState,
      driveState,
      scene
    })
  };

  // A bounded question game is not complete because an unrelated generic
  // achievement horizon of seven turns was reached. Its real count controls.
  const boundedQuestionGame = gameSession?.type === 'ten_questions'
    && !gameSession.finished
    && /(?:десят[ьи]|\b10\b)\s+вопрос/iu.test(String(activeIntent?.goal || ''));
  if (boundedQuestionGame && gameSession.questionsAsked < gameSession.limit
      && ['complete','advance','preserve','none'].includes(decisionInput.intentTransition.operation)) {
    decisionInput.intentTransition = {
      ...decisionInput.intentTransition,
      operation: 'advance', kind: 'achievement', phase: 'advancing',
      progress: Math.min(0.95, (gameSession.questionsAsked + 1)/gameSession.limit),
      reason: 'bounded_game_real_question_count'
    };
    warnings.push('bounded_game_progress_protected');
  }

  const laughEchoClosed = Boolean(behaviorState?.laughReactionPrevious
    && original.question.mode !== 'required'
    && nextPlanSegments.every(segment => segment.type === 'text')
    && nextRealizationSegments.length === 1
    && isLaughPunchlineEcho(nextRealizationSegments[0].text, behaviorState.laughReactionPrevious));
  if (laughEchoClosed) {
    decisionInput = {
      ...decisionInput,
      act: 'close_scene_silently',
      question: { mode: 'none', reason: null },
      replyLink: { targetEventId: null, reason: null },
      delivery: { responseDepth: 'micro', messageShape: 'single', segments: [] }
    };
    nextRealizationSegments.length = 0;
    warnings.push('laugh_punchline_echo_suppressed');
  }

  if (original.replyLink?.targetEventId && !decisionInput.replyLink.targetEventId) warnings.push('invalid_visual_reply_removed');

  // Once both sides have already closed the scene, another terminal echo is
  // usually less human than no bubble at all. This deterministic guard is
  // intentionally narrow: behaviorState.sceneClosure.strong only covers a
  // pure farewell/acknowledgement after Rin has already closed the scene and
  // excludes questions or new information.
  if (behaviorState?.sceneClosure?.strong) {
    decisionInput = {
      ...decisionInput,
      act: 'close_scene_silently',
      focus: 'не добавлять лишнее последнее слово после взаимно завершённой сцены',
      stance: 'спокойно оставить сцену завершённой',
      question: { mode: 'none', reason: null },
      replyLink: { targetEventId: null, reason: null },
      delivery: { responseDepth: 'micro', messageShape: 'single', segments: [] }
    };
    nextRealizationSegments.length = 0;
    warnings.push('terminal_scene_silence_applied');
  }

  // If stabilization removed every planned output from a non-silence turn, recover locally.
  // This is a protocol fallback, not a second personality/model decision.
  if (!nextPlanSegments.length && original.delivery.mode !== 'silence' && !behaviorState?.sceneClosure?.strong && !laughEchoClosed) {
    const rawFallback = fitMessengerText(stripMessengerAsteriskMarkup(repairMaleUserAddress(fallbackText)), 320) || 'Я тебя услышала.';
    const text = behaviorState?.question?.strongNoQuestion
      ? removeQuestionSentences(rawFallback) || 'Я тебя услышала.'
      : rawFallback;
    decisionInput = {
      ...decisionInput,
      act: 'stable_local_fallback',
      focus: 'сохранить контакт после локальной стабилизации delivery',
      stance: 'коротко и естественно',
      question: { mode: 'none', reason: null },
      delivery: { responseDepth: 'short', messageShape: 'single', segments: [{ type: 'text', purpose: 'fallback', stickerIntent: null, maxChars: 320 }] }
    };
    nextRealizationSegments.length = 0;
    nextRealizationSegments.push({ type: 'text', purpose: 'fallback', text });
    warnings.push('delivery_recovered_with_local_fallback');
  }

  const normalized = normalizeTurnDecision(decisionInput, { source: original.source || 'rin_mind_v2' });
  return {
    decision: normalized,
    realization: { segments: nextRealizationSegments },
    warnings: [...new Set(warnings)]
  };
}
