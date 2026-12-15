import { requireSession } from '../lib/server/session.js';
import { applySecurityLimit, auditRejectedSession } from '../lib/server/security-gate.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rinCalendarForPrompt } from '../lib/cognition/temporal-grounding.js';
import { guardUnsupportedSharedCompletion } from '../public/lib/event-evidence.js';
import { inspectExpressionNovelty } from '../lib/cognition/expression-novelty.js';
import { inspectGameSession, enforceGameReply, guardImmediateContradictions, reduceStaleMotif, repeatedMotifCandidates } from '../lib/cognition/game-session.js';
import { disallowedBoundaryUse, integrateRinRepairChoice } from '../lib/cognition/relational-integrity.js';
import { analyzeConversation } from '../lib/conversation-brain.js';
import { buildAffectiveTurn } from '../lib/cognition/emotional-state.js';
import { buildKernelState, compactKernelState } from '../lib/cognition/kernel-state.js';
import { buildDecisionStateTransition, guardUnsupportedRepairDecision, normalizeTurnDecision } from '../lib/cognition/turn-decision.js';
import { validateRealization, validateTurnDecisionConstraints } from '../lib/cognition/turn-validator.js';
import { buildRealityBoundary } from '../lib/cognition/reality-boundary.js';
import { isStickerIntentResolvable, selectStickerForIntent } from '../lib/cognition/sticker-selector.js';
import { buildStickerState } from '../lib/cognition/sticker-state.js';
import { buildStickerCandidates } from '../lib/cognition/sticker-candidates.js';
import { buildBehaviorState, extractVocativeAddresses, inspectMotifNovelty, inspectSceneClosure } from '../lib/cognition/behavior-state.js';
import { inspectSharedSymbols } from '../lib/cognition/shared-symbols.js';
import { buildDriveState } from '../lib/cognition/drive-state.js';
import { inspectLifeNovelty } from '../lib/cognition/life-texture.js';
import { stabilizeTurn } from '../lib/cognition/turn-stabilizer.js';
import { recentAnsweredDayCheckIn, guardAnsweredDayCheckIn } from '../lib/cognition/day-check-in.js';
import { inspectIntentLifecycle } from '../lib/cognition/intent-policy.js';
import {
  buildDeterministicConversationFallback,
  buildRinMindPrompt,
  guardKitsuneHandoff,
  parseRinMind
} from '../lib/cognition/rin-mind.js';
import {
  cleanMessageText,
  currentUserTurn,
  isExplicitFarewell,
  normalizeReplySnapshot,
  pruneModelHistory,
  replySnapshotFromMessage,
  selectModelHistory
} from '../lib/chat-contract.js';
import { fetchWithTimeout, publicError, readJsonBody, requireMethod } from '../lib/server/http.js';
import { buildResponsesRequest, readResponsesResult } from '../lib/cognition/rin-responses-transport.js';
import { buildServerProfile } from '../lib/server/canonical-profile.js';
import { retrieveCanonicalLore } from '../lib/server/canon-retrieval.js';
import { retrieveAutobiographicalMemory, recallIntent } from '../lib/memory-foundation/retrieval.js';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const MIND_MODEL = process.env.OPENAI_MIND_MODEL || process.env.OPENAI_DECISION_MODEL || 'gpt-6-luna';
const MIND_REASONING_EFFORT = process.env.OPENAI_MIND_REASONING_EFFORT
  || (MIND_MODEL === 'gpt-6-luna' ? 'none' : null);
const MIND_PARAMS = { temperature: 0.58, max_tokens: 1200 };
const LONG_MIND_PARAMS = { temperature: 0.58, max_tokens: 2200 };
// Share the same weekly schedule as the PWA and cron worker; read once per deployment.
const RIN_WEEKLY_RHYTHM = (() => {
  try { return JSON.parse(readFileSync(new URL('../public/data/rin_schedule.json', import.meta.url), 'utf8')).weekly_rhythm || null; }
  catch { return null; }
})();

const normalize = (value, max = 500) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function detectLongMode(userText) {
  const text = normalize(userText, 16000).toLowerCase();
  return /(подробно|очень подробно|развернуто|развёрнуто|во всех деталях|полный разбор|объясни пошагово|расскажи подробнее|продолжай|расскажи ещё|можешь продолжить|сравни|проанализируй|составь план|пошаговая инструкция|технически объясни|разбери по пунктам)/iu.test(text);
}

export function detectConversationState(history = []) {
  const last = [...history].reverse().find(item => item?.role === 'user');
  if (!last) return 'new';
  if (isExplicitFarewell(last?.content)) return 'ending';
  return inspectSceneClosure(history, last?.content || '').strong ? 'ending' : 'ongoing';
}

const PROACTIVE_TYPES = new Set(['greeting', 'scheduled', 'manual']);
export function normalizeProactiveTrigger(input = null) {
  if (!input || typeof input !== 'object') return null;
  const type = normalize(input.type, 40);
  if (!PROACTIVE_TYPES.has(type)) return null;
  return {
    type,
    reason: normalize(input.reason, 300) || (type === 'greeting' ? 'новый контакт' : 'самостоятельная инициатива Рин')
  };
}

export function buildProactiveBrain({ trigger = null, memory = null } = {}) {
  const prior = memory?.conversationState?.dialogueState || null;
  const canContinue = Boolean(prior && prior.scene && prior.scene !== 'farewell');
  const scene = canContinue ? prior.scene : 'everyday';
  const topic = canContinue ? normalize(prior.topic, 500) : 'самостоятельный контакт Рин';
  return {
    version: 'rin-perception-proactive-v2',
    literalIntent: 'proactive_trigger',
    hiddenIntent: { type: 'proactive_contact_opportunity', confidence: 100, evidence: [normalize(trigger?.reason, 300)].filter(Boolean) },
    relation: { type: 'proactive', confidence: 100 },
    referents: [],
    ambiguity: { level: 0 },
    activeScene: {
      type: scene, topic, confidence: canContinue ? 82 : 74, source: 'proactive_state',
      anchor: null, openHook: canContinue ? prior?.openHook || null : null,
      turnsInScene: canContinue ? Number(prior?.turnsInScene || 1) : 1,
      continuityStrength: canContinue ? Number(prior?.continuityStrength || 0.7) : 0.55,
      reactiveStreak: 0, questionStreak: 0, topicDrift: false, emotionalDirection: 'steady'
    },
    summary: `proactive trigger=${trigger?.type || 'manual'}; priorScene=${scene}; hasOpenHook=${Boolean(prior?.openHook)}`
  };
}

function currentUserGroup(history = [], requestId = '') {
  const wanted = normalize(requestId, 100);
  if (!wanted) return [];
  return (Array.isArray(history) ? history : []).filter(item => item?.role === 'user' && item?.requestId === wanted);
}

function groupUserText(group = []) {
  return cleanMessageText(group.map(item => cleanMessageText(item?.content, 8000)).filter(Boolean).join('\n'), 16000);
}

function explicitReplyFromGroup(group = [], history = []) {
  const turn = [...group].reverse().find(item => item?.inReplyTo && item?.replySnapshot) || null;
  if (!turn) return null;
  const source = (Array.isArray(history) ? history : []).find(item => item?.id === turn.inReplyTo) || null;
  const snapshot = normalizeReplySnapshot(turn.replySnapshot) || replySnapshotFromMessage(source);
  if (!snapshot) return null;
  return {
    messageId: normalize(turn.inReplyTo, 120),
    role: source?.role || snapshot.role,
    kind: source?.kind || snapshot.kind,
    excerpt: source?.kind === 'sticker'
      ? normalize(source?.sticker?.meaning || source?.sticker?.emotion || snapshot.excerpt, 360)
      : normalize(source?.content || snapshot.excerpt, 360),
    stickerSrc: snapshot.stickerSrc || source?.sticker?.src || null,
    stickerId: snapshot.stickerId || source?.sticker?.id || null,
    reason: 'пользователь вручную выбрал это сообщение для ответа',
    confidence: 1
  };
}

function visualReplyFromDecision(decision = null, group = []) {
  const targetEventId = normalize(decision?.replyLink?.targetEventId, 120);
  if (!targetEventId) return null;
  const source = (Array.isArray(group) ? group : []).find(item => item?.role === 'user' && item?.id === targetEventId) || null;
  if (!source) return null;
  const snapshot = replySnapshotFromMessage(source);
  if (!snapshot) return null;
  return {
    messageId: targetEventId,
    role: 'user',
    kind: source.kind === 'voice' ? 'voice' : 'text',
    excerpt: normalize(source.content, 360),
    reason: normalize(decision?.replyLink?.reason, 260) || 'смысловая привязка к более ранней реплике текущего user turn',
    confidence: 1
  };
}

const RETRYABLE_OPENAI_STATUSES = new Set([429, 500, 502, 503, 504]);
const OPENAI_RETRY_DELAY_MS = 180;

function upstreamCodeForStatus(status = 0) {
  if (Number(status) === 429) return 'UPSTREAM_RATE_LIMITED';
  if (Number(status) >= 500) return 'UPSTREAM_UNAVAILABLE';
  return 'UPSTREAM_REJECTED';
}

function upstreamError(message, code, status = null) {
  return Object.assign(new Error(message), { code, upstreamStatus: status });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function supportsExplicitPromptCache(model = '') {
  const value = String(model || '').trim().toLowerCase();
  if (/^gpt-6(?:[.-]|$)/u.test(value)) return true;
  const match = value.match(/^gpt-5\.(\d+)(?:[.-]|$)/u);
  return Boolean(match && Number(match[1]) >= 6);
}

export function buildMindCacheKey(stableSystem = '', model = '', responseFormat = null) {
  const stable = String(stableSystem || '').trim();
  if (!stable || !supportsExplicitPromptCache(model)) return null;
  // Structured-output instructions are rendered before developer content and are
  // therefore part of the reusable prefix. Include the static schema in the
  // accounting key so the debug key tracks the complete stable cache contract.
  const format = responseFormat && typeof responseFormat === 'object' ? JSON.stringify(responseFormat) : '';
  const digest = createHash('sha256').update(`${String(model || '').toLowerCase()}\n${format}\n${stable}`, 'utf8').digest('hex').slice(0, 40);
  return `rin-mind-${digest}`;
}

export function buildMindMessages(prompt = null, model = '') {
  const system = String(prompt?.system || '').trim();
  const stable = String(prompt?.stableSystem || '').trim();
  const dynamic = String(prompt?.dynamicSystem || '').trim();
  if (!supportsExplicitPromptCache(model) || !stable || !dynamic) {
    return [{ role: 'system', content: system }];
  }
  // GPT-5.6+ explicit caching is most predictable when the reusable developer
  // prefix is its own message and the volatile turn state is appended as a new
  // message. Do not extend the cached message with dynamic content.
  return [
    {
      role: 'developer',
      content: [{ type: 'text', text: stable, prompt_cache_breakpoint: { mode: 'explicit' } }]
    },
    { role: 'developer', content: dynamic }
  ];
}

// Transport permits one retry. A hard factual/delivery violation may also trigger
// one bounded realization repair below; conversational style never does.

// Experimental Responses transport. Original Chat Completions remains available via RIN_CHAT_TRANSPORT=chat.
export async function openaiResponsesChat({ model, prompt, history = [], requestId = '', userTurn = '', trigger = null,
  temperature, max_tokens, reasoning_effort, extraInput = [] }) {
  const payload = buildResponsesRequest({ model, prompt, history, requestId, userTurn, trigger,
    temperature, max_tokens, reasoning_effort, extraInput });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetchWithTimeout('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }, 45_000);
    } catch (error) {
      if (error?.name === 'AbortError' || String(error?.message || '').toLowerCase().includes('timeout')) throw error;
      if (attempt === 0) { await wait(OPENAI_RETRY_DELAY_MS); continue; }
      throw upstreamError('OpenAI Responses network request failed', 'UPSTREAM_NETWORK_ERROR');
    }
    const raw = await response.text();
    if (!response.ok) {
      const status = Number(response.status) || 0;
      if (attempt === 0 && RETRYABLE_OPENAI_STATUSES.has(status)) {
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        await wait(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(1000, retryAfter * 1000) : OPENAI_RETRY_DELAY_MS);
        continue;
      }
      throw upstreamError(`OpenAI Responses ${status}`, upstreamCodeForStatus(status), status);
    }
    let data;
    try { data = JSON.parse(raw); }
    catch { throw upstreamError('OpenAI Responses invalid JSON', 'UPSTREAM_UNAVAILABLE', 502); }
    const result = readResponsesResult(data, model);
    result.requestAttempts = attempt + 1;
    return result;
  }
}

export async function openaiChat({ model, messages, temperature, max_tokens, response_format = null, reasoning_effort = null, prompt_cache_options = null, prompt_cache_key = null }) {
  const body = { model, messages };
  const isGpt6 = /^gpt-6(?:[.-]|$)/iu.test(String(model || ''));
  const reasoningEffort = reasoning_effort ? String(reasoning_effort).trim().toLowerCase() : null;

  // GPT-6 Chat Completions uses max_completion_tokens. Keep legacy max_tokens for older models
  // so OPENAI_MIND_MODEL can still be used as a rollback switch during the Luna evaluation.
  if (max_tokens != null) {
    if (isGpt6) body.max_completion_tokens = max_tokens;
    else body.max_tokens = max_tokens;
  }
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  // GPT-6 accepts sampling controls only when reasoning effort is none.
  if (temperature != null && (!isGpt6 || !reasoningEffort || reasoningEffort === 'none')) body.temperature = temperature;
  if (response_format) body.response_format = response_format;
  if (prompt_cache_options && supportsExplicitPromptCache(model)) body.prompt_cache_options = prompt_cache_options;
  if (prompt_cache_key && supportsExplicitPromptCache(model)) body.prompt_cache_key = String(prompt_cache_key).slice(0, 64);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }, 45_000);
    } catch (error) {
      if (error?.name === 'AbortError' || String(error?.message || '').toLowerCase().includes('timeout')) throw error;
      if (attempt === 0) {
        await wait(OPENAI_RETRY_DELAY_MS);
        continue;
      }
      throw upstreamError('OpenAI network request failed', 'UPSTREAM_NETWORK_ERROR');
    }

    const raw = await response.text();
    if (!response.ok) {
      const status = Number(response.status) || 0;
      if (attempt === 0 && RETRYABLE_OPENAI_STATUSES.has(status)) {
        const retryAfterSeconds = Number(response.headers?.get?.('retry-after'));
        const retryDelay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? Math.min(1000, retryAfterSeconds * 1000)
          : OPENAI_RETRY_DELAY_MS;
        await wait(retryDelay);
        continue;
      }
      throw upstreamError(`OpenAI ${status}`, upstreamCodeForStatus(status), status);
    }

    let data;
    try { data = JSON.parse(raw); }
    catch { throw upstreamError('OpenAI returned invalid JSON', 'UPSTREAM_UNAVAILABLE', Number(response.status) || 502); }
    const choice = data?.choices?.[0] || {};
    return {
      content: choice?.message?.content?.trim() || '',
      finishReason: choice?.finish_reason || null,
      usage: data?.usage || null,
      model: data?.model || model,
      requestAttempts: attempt + 1
    };
  }
  throw upstreamError('OpenAI request failed', 'UPSTREAM_UNAVAILABLE');
}

function usageOrZero(usage = null) {
  return {
    prompt_tokens: Number(usage?.prompt_tokens) || 0,
    completion_tokens: Number(usage?.completion_tokens) || 0,
    total_tokens: Number(usage?.total_tokens) || 0,
    cached_tokens: Number(usage?.prompt_tokens_details?.cached_tokens) || 0,
    cache_write_tokens: Number(usage?.prompt_tokens_details?.cache_write_tokens) || 0,
    reasoning_tokens: Number(usage?.completion_tokens_details?.reasoning_tokens) || 0
  };
}

function makeFallbackMindTurn({ userText = '', behaviorState = null } = {}) {
  const text = buildDeterministicConversationFallback({ behaviorState, userText });
  const decision = normalizeTurnDecision({
    act: behaviorState?.question?.strongNoQuestion ? 'respect_user_boundary' : 'minimal_acknowledgment',
    focus: behaviorState?.question?.strongNoQuestion
      ? 'уважить просьбу пользователя не задавать вопросы'
      : 'сохранить устойчивый контакт без технической ошибки',
    stance: 'короткая, спокойная, личная',
    question: { mode: 'none', reason: null },
    replyLink: { targetEventId: null, reason: null },
    delivery: { responseDepth: 'short', messageShape: 'single', segments: [{ type: 'text', purpose: 'fallback', stickerIntent: null, maxChars: 320 }] },
    intentTransition: { operation: 'none', goal: null, motive: null, target: null, nextMove: null, progress: null, commitment: null, reason: null },
    openLoops: { open: [], resolveIds: [] },
    realityMode: 'grounded'
  }, { source: 'deterministic_fallback' });
  return {
    mind: {
      felt: 'сохраняет контакт после технически неиспользуемого model output',
      wants: 'ответить без повторного платного inference',
      restraint: 'честно обозначить сбой без выдуманного содержательного ответа',
      socialIntent: 'stable_fallback',
      sceneMotif: 'direct_exchange',
      closenessMode: 'everyday',
      closenessFocus: 'none',
      closenessMove: 'none',
      lifeDomain: 'none',
      lifeMotif: null,
      frameAlignment: 'aligned',
      literalCorrection: behaviorState?.literalCorrection?.explicit ? 'explicit' : 'none',
      referenceAnchor: null,
      sharedSymbolId: null,
      sharedSymbolExpression: 'none',
      sharedSymbolReason: null,
      contactStance: 'open',
      selfStateDisclosure: 'none',
      selfStateDisclosureReason: null,
      commitmentAction: 'none',
      commitmentConflict: 'none',
      commitmentTargetId: null,
      commitmentSubject: null,
      commitmentOwner: 'none',
      commitmentStrength: 0,
      commitmentReason: null,
      confidence: 100
    },
    decision,
    realization: { segments: [{ type: 'text', purpose: 'fallback', text }] },
    fallback: true
  };
}

async function decisionResourceWarnings(decision = null) {
  const warnings = [];
  for (const segment of Array.isArray(decision?.delivery?.segments) ? decision.delivery.segments : []) {
    if (segment?.type !== 'sticker') continue;
    if (!segment?.stickerIntent || !await isStickerIntentResolvable(segment.stickerIntent)) {
      warnings.push(`unresolved_sticker_intent:${normalize(segment?.stickerIntent, 80) || 'empty'}`);
    }
  }
  return warnings;
}

function advisoryDecisionValidation(decision = null, context = {}, resourceWarnings = []) {
  const base = validateTurnDecisionConstraints(decision, context);
  const warnings = [...new Set([...(base?.warnings || []), ...(resourceWarnings || [])])];
  const hardPrefixes = [
    'unresolved_sticker_intent:',
    'visual_reply_target_not_allowed',
    'sticker_segment_requires_intent',
    'sticker_disabled_by_user',
    'sticker_unavailable_by_state'
  ];
  const hardWarnings = warnings.filter(warning => hardPrefixes.some(prefix => warning === prefix || warning.startsWith(prefix)));
  const softWarnings = warnings.filter(warning => !hardWarnings.includes(warning));
  return {
    version: 'rin-turn-decision-validator-v3-advisory',
    passed: hardWarnings.length === 0,
    accepted: true,
    warnings,
    hardWarnings,
    softWarnings
  };
}

function fallbackOnHardDecision({ mindTurn, validation, userText, behaviorState }) {
  if (!validation?.hardWarnings?.length) return mindTurn;
  // Hard delivery/resource mismatch is recovered locally instead of making another LLM call.
  return makeFallbackMindTurn({ userText, behaviorState });
}

function advisoryRealizationValidation(realization = null, context = {}) {
  const base = validateRealization(realization, context);
  // Identity wording is advisory: truthful self-description must never trigger a rewrite.
  const effectiveHardWarnings = base.hardWarnings || [];
  return {
    ...base,
    hardWarnings: effectiveHardWarnings,
    version: 'rin-turn-validator-v4-human-truthful',
    // Soft conversational/style warnings never fail the turn.
    passed: !effectiveHardWarnings.length,
    accepted: !effectiveHardWarnings.length,
    softWarnings: Array.isArray(base?.rewriteableWarnings) ? base.rewriteableWarnings : [],
    attempts: 1,
    rewrites: 0,
    trace: [{
      attempt: 1,
      passed: base?.warnings?.length === 0,
      warnings: base?.warnings || [],
      hardWarnings: base?.hardWarnings || [],
      rewriteableWarnings: base?.rewriteableWarnings || []
    }]
  };
}

export async function buildDeliveryPlan({ requestId, decision, realization, scene = null, stickerState = null, mind = null } = {}) {
  const turnId = `rin-turn-${normalize(requestId, 80) || Date.now()}`;
  const realizedTexts = Array.isArray(realization?.segments) ? realization.segments : [];
  let textIndex = 0;
  const segments = [];
  const firstTextPlanIndex = decision.delivery.segments.findIndex(item => item?.type === 'text');
  for (let index = 0; index < decision.delivery.segments.length; index += 1) {
    const plan = decision.delivery.segments[index];
    const base = { id: `${turnId}-seg-${index + 1}`, segmentIndex: index, purpose: plan.purpose, type: plan.type };
    if (plan.type === 'text') {
      const text = String(realizedTexts[textIndex++]?.text || '').trim();
      if (text) segments.push({ ...base, text });
      continue;
    }
    const stickerDelivery = firstTextPlanIndex < 0
      ? 'sticker_only'
      : index < firstTextPlanIndex ? 'before_text' : 'after_text';
    const selected = await selectStickerForIntent(plan.stickerIntent, {
      delivery: stickerDelivery,
      scene: scene?.type || '',
      cause: mind?.wants || decision.focus,
      intensity: decision.delivery.mode === 'sticker_only' ? 62 : 48
    });
    if (!selected) continue;
    segments.push({ ...base, stickerIntent: plan.stickerIntent, sticker: selected.sticker, semantic: selected });
  }
  return {
    schema: 'rin-delivery-plan-v2',
    turnId,
    mode: decision.delivery.mode,
    segments,
    fallbackText: segments.find(item => item.type === 'text')?.text || 'Мм.'
  };
}

// A repair intent is an interaction, not a counter. It cannot claim success
// while the user is still actively contesting the explanation. A suspended
// intent does not force romance, an apology, or another reply.
export function stabilizeRepairCompletion({ activeIntent = null, transition = null,
  userText = '', conversationState = 'ongoing', contactStance = 'open' } = {}) {
  if (!transition || transition.operation !== 'complete' || conversationState === 'ending') return transition;
  if (!['relationship_repair', 'relationship_safety'].includes(activeIntent?.target)) return transition;
  const explicitResolution = /(?:помирились|разобрались|мы\s+(?:снова\s+)?в\s+порядке|всё\s+хорошо|все\s+хорошо|конфликт\s+исчерпан)/iu.test(userText);
  if (explicitResolution && contactStance !== 'strained_presence') return transition;
  return { ...transition, operation: 'suspend', phase: 'suspended', progress: null,
    reason: 'repair_unconfirmed_by_user' };
}

export default async function handler(req, res) {
  const handlerStartedAt = Date.now();
  let modelStartedAt = 0;
  let modelDurationMs = null;
  try {
    if (!requireMethod(req, res, 'POST')) return;
    const body = await readJsonBody(req);
    if (!await applySecurityLimit(req, res, 'api')) return;
    if (!await requireSession(req, res)) { auditRejectedSession('chat'); return; }
    if (!OPENAI_API_KEY) return res.status(503).json({ error: 'Chat service is not configured', code: 'CHAT_NOT_CONFIGURED' });

    const requestId = normalize(body.requestId, 100);
    if (!requestId) return res.status(400).json({ error: 'A request id is required', code: 'INVALID_REQUEST_ID' });

    // User-selected session mode; background jobs and requests without a valid choice remain original.
    const requestedMode = String(body?.client?.experimentMode || '').trim();
    const experimentMode = !body.trigger && ['original', 'dialogue', 'freedom'].includes(requestedMode) ? requestedMode : 'original';
    const useResponses = experimentMode !== 'original';
    const trigger = normalizeProactiveTrigger(body.trigger);
    const fullHistory = selectModelHistory(body.history || [], trigger ? {} : { includeRequestId: requestId });
    // Deterministic cognition may inspect fullHistory, but the model receives a much smaller compact state.
    const history = pruneModelHistory(fullHistory, 28, 10_000);
    const group = trigger ? [] : currentUserGroup(fullHistory, requestId);
    const fallbackCurrent = trigger ? null : currentUserTurn(fullHistory, requestId);
    if (!trigger && !group.length && fallbackCurrent) group.push(fallbackCurrent);
    const userTurn = trigger ? '' : groupUserText(group);
    const gameSession = trigger ? null : inspectGameSession(fullHistory, userTurn);
    if (!trigger && !userTurn) return res.status(400).json({ error: 'A user message is required', code: 'INVALID_HISTORY' });

    if (!await applySecurityLimit(req, res, 'chat')) return;
    const profile = await buildServerProfile(body.profile);
    const memory = body.memory && typeof body.memory === 'object' ? body.memory : null;
    const env = body.env && typeof body.env === 'object' ? body.env : null;
    const conversationState = trigger ? (fullHistory.length ? 'ongoing' : 'new') : detectConversationState(fullHistory);
    const explicitReply = trigger ? null : explicitReplyFromGroup(group, fullHistory);
    const isLong = trigger ? false : Boolean(body?.client?.forceLong) || detectLongMode(userTurn);
    const brain = trigger ? buildProactiveBrain({ trigger, memory }) : analyzeConversation({ userText: userTurn, history: fullHistory, conversationState });
    const canonCue = trigger ? [trigger.type, trigger.reason].filter(Boolean).join(' ') : userTurn;
    const lore = await retrieveCanonicalLore(canonCue);
    const affectiveTurn = buildAffectiveTurn({ userText: userTurn, history: fullHistory, memory, brain });
    const stickerState = await buildStickerState({
      history: fullHistory,
      preference: body?.client?.sticker || null,
      scene: brain?.activeScene?.type || 'everyday',
      userText: userTurn
    });
    const priorRecentActs = memory?.conversationState?.dialogueState?.recentActs || [];
    const priorRecentMotifs = memory?.conversationState?.dialogueState?.recentMotifs || [];
    const priorRecentLifeBeats = memory?.conversationState?.dialogueState?.recentLifeBeats || [];
    const priorRecentResponseDepths = memory?.conversationState?.dialogueState?.recentResponseDepths || [];
    const priorRecentMessageShapes = memory?.conversationState?.dialogueState?.recentMessageShapes || [];
    const behaviorState = buildBehaviorState({
      userText: userTurn,
      history: fullHistory,
      brain,
      recentActs: priorRecentActs,
      recentMotifs: priorRecentMotifs,
      recentLifeBeats: priorRecentLifeBeats,
      recentResponseDepths: priorRecentResponseDepths,
      recentMessageShapes: priorRecentMessageShapes
    });
    // A standalone expression of interest is not the same as a follow-up request.
    const previousRinText = fullHistory.findLast(item => item.role === 'assistant'
      && ['text', 'voice'].includes(item.kind))?.content || '';
    behaviorState.shortInterestReaction = !useResponses && !trigger && !gameSession && !isLong
      && group.length === 1 && Boolean(previousRinText) && !previousRinText.includes('?')
      && /^(?:(?:о|ну)[,!\s]+)?(?:(?:вот\s+это|это)\s+)?(?:интересно|любопытно)[\s.!…)]*$/iu.test(userTurn.trim());

    behaviorState.finishSentenceOnFit = !useResponses && !trigger && !gameSession;
    behaviorState.laughReactionPrevious = behaviorState.finishSentenceOnFit && group.length === 1
      && previousRinText && !previousRinText.includes('?')
      && /^(?:[😁😂😄🤣][\uFE0F\s]*){1,3}$/u.test(userTurn.trim()) ? previousRinText : '';
    const kernelState = buildKernelState({
      requestId,
      userText: userTurn,
      history: fullHistory,
      memory,
      brain,
      affectiveTurn,
      explicitReply,
      env,
      lore,
      conversationState,
      stickerState
    });
    const answeredDayCheckIn = !trigger && !gameSession && recentAnsweredDayCheckIn(fullHistory, Date.now(), !useResponses);
    if (answeredDayCheckIn && kernelState.reciprocity.reciprocalQuestionExpected) {
      kernelState.reciprocity = { ...kernelState.reciprocity,
        reciprocalQuestionExpected: false, reciprocalQuestionReason: null, questionAnchor: null };
    }
    // Source-qualified cloud recall supplies evidence, never a personality decision.
    // A bounded timeout is explicit in diagnostics; it is NOT equivalent to a search miss.
    // No recalls on proactive/sleep turns. The local diary is untouched on failure.
    const recallDiagnostics = { status: 'skipped', ms: 0, count: 0, sourceIds: [] };
    let cloudRecallTimeout;
    if (!trigger && recallIntent(userTurn, fullHistory).eligible) {
      const recallStartedAt = Date.now();
      try {
        const result = await Promise.race([
          retrieveAutobiographicalMemory({ userText: userTurn, history: fullHistory, nowMs: Date.now() })
            .then(records => ({ status: 'complete', records })),
          new Promise(resolve => { cloudRecallTimeout = setTimeout(() => resolve({ status: 'timeout', records: [] }), 2500); })
        ]);
        recallDiagnostics.status = result.status === 'timeout' ? 'timeout' : result.records.length ? 'hit' : 'miss';
        if (result.status === 'complete' && result.records.length) {
          const recalled = result.records;
          recallDiagnostics.count = recalled.length;
          recallDiagnostics.sourceIds = recalled.map(item => item.sourceMessageId).filter(Boolean).slice(0, 3);
          const previous = kernelState.relevantMemory || {};
          kernelState.relevantMemory = { ...previous,
            cloud: recalled,
            suppressed: false,
            reason: 'source_qualified_cloud_autobiography'
          };
        }
      } catch (error) {
        recallDiagnostics.status = 'error';
        console.error('Cloud autobiography recall unavailable:', error?.message || error);
      } finally {
        recallDiagnostics.ms = Date.now() - recallStartedAt;
        if (cloudRecallTimeout) clearTimeout(cloudRecallTimeout);
      }
    }
    const sourcedLifeChoices = (kernelState.relevantMemory?.cloud || [])
      .filter(x => x?.scope === 'life_choice' && ['rin_reflection','rin_action_planned'].includes(x?.kind))
      .map(x => ({text: x?.text || ''})).slice(0, 3);
    const realityBoundary = buildRealityBoundary({ profile,
      memory: {...memory, establishedLifeChoices: sourcedLifeChoices},
      lore, userText: userTurn, history: fullHistory });
    const driveState = buildDriveState({ state: kernelState, affectiveTurn, behaviorState, brain });
    const sharedSymbolState = inspectSharedSymbols({
      profile,
      memory,
      userText: userTurn,
      history: fullHistory,
      brain,
      affectiveTurn,
      dialogueState: kernelState.dialogueState,
      activeIntent: kernelState.activeIntent
    });
    const stickerCandidates = stickerState.available === true
      ? buildStickerCandidates({ userText: userTurn, state: kernelState, brain, affectiveTurn, limit: 12 })
      : [];
    const calendarGrounding = rinCalendarForPrompt({
      environment: kernelState.environment,
      weeklyRhythm: RIN_WEEKLY_RHYTHM,
      currentWorkMode: kernelState.innerLife?.workMode
    });
    const expressionNovelty = inspectExpressionNovelty(fullHistory);
    const staleJokeMotifs = trigger ? [] : repeatedMotifCandidates(fullHistory, userTurn);
    const mindState = { ...kernelState, gameSession, answeredDayCheckIn, ordinaryConversation: !useResponses, staleJokeMotifs, behaviorState, driveState, sharedSymbolState, realityBoundary, stickerCandidates, calendarGrounding, expressionNovelty, proactiveHandoff: brain.proactiveHandoff };
    const prompt = buildRinMindPrompt({
      profile,
      state: mindState,
      client: { ...(body.client || {}), longRequested: isLong },
      trigger,
      dialogueInMessages: useResponses,
      experimentStyle: experimentMode === 'freedom' ? 'lean' : 'full'
    });

    const explicitPromptCache = !useResponses && supportsExplicitPromptCache(MIND_MODEL);
    const promptCacheKey = explicitPromptCache ? buildMindCacheKey(prompt.stableSystem, MIND_MODEL, prompt.responseFormat) : null;
    modelStartedAt = Date.now();
    const completion = useResponses ? await openaiResponsesChat({
      model: MIND_MODEL,
      prompt,
      history: fullHistory,
      requestId,
      userTurn,
      trigger,
      reasoning_effort: MIND_REASONING_EFFORT,
      ...(isLong ? LONG_MIND_PARAMS : MIND_PARAMS)
    }) : await openaiChat({
      model: MIND_MODEL,
      messages: buildMindMessages(prompt, MIND_MODEL),
      response_format: prompt.responseFormat,
      reasoning_effort: MIND_REASONING_EFFORT,
      prompt_cache_options: explicitPromptCache ? { mode: 'explicit', ttl: '30m' } : null,
      prompt_cache_key: promptCacheKey,
      ...(isLong ? LONG_MIND_PARAMS : MIND_PARAMS)
    });
    modelDurationMs = Date.now() - modelStartedAt;

    let mindTurn;
    let modelFallback = false;
    let fallbackReason = null;
    let semanticRetries = 0;
    let retryUsage = null;
    let validationHardReasons = [];
    if (completion.finishReason === 'length' || !completion.content) {
      mindTurn = makeFallbackMindTurn({ userText: userTurn, behaviorState });
      modelFallback = true;
      fallbackReason = completion.finishReason === 'length' ? 'model_length' : 'model_empty';
    } else {
      try {
        mindTurn = parseRinMind(completion.content, { behaviorState, sharedSymbolState });
      } catch (error) {
        console.warn('Rin Mind structured output unusable; deterministic fallback used', {
          requestId,
          error: error?.message || String(error)
        });
        mindTurn = makeFallbackMindTurn({ userText: userTurn, behaviorState });
        modelFallback = true;
        fallbackReason = 'parse_error';
      }
    }

    behaviorState.frameAlignment = mindTurn.mind?.frameAlignment || 'aligned';
    behaviorState.sceneMotif = mindTurn.mind?.sceneMotif || 'direct_exchange';
    behaviorState.literalCorrection = {
      ...(behaviorState.literalCorrection || {}),
      model: behaviorState?.literalCorrection?.explicit ? 'explicit' : (mindTurn.mind?.literalCorrection || 'none')
    };

    const stabilized = stabilizeTurn({
      decision: mindTurn.decision,
      realization: mindTurn.realization,
      activeIntent: kernelState.activeIntent,
      recentIntents: kernelState.recentIntents,
      revision: kernelState.revision,
      recentActs: kernelState.dialogueState?.recentActs || [],
      conversationState,
      stickerState: kernelState.stickerState,
      visualReplyCandidates: kernelState.visualReplyCandidates,
      behaviorState,
      driveState,
      scene: kernelState.scene,
      fallbackText: buildDeterministicConversationFallback({ behaviorState, userText: userTurn }),
      longRequested: isLong, gameSession
    });
    mindTurn.decision = guardUnsupportedRepairDecision(stabilized.decision, {
      userText:userTurn, literalCorrection:Boolean(behaviorState.literalCorrection?.explicit),
      relationalIntegrity:kernelState.relationalIntegrity
    });
    mindTurn.realization = stabilized.realization;

    // In both relationship_safety and relationship_repair a fixed horizon is
    // not proof that the misunderstanding has been repaired.
    if (mindTurn.decision?.intentTransition) mindTurn.decision.intentTransition =
      stabilizeRepairCompletion({ activeIntent: kernelState.activeIntent,
        transition: mindTurn.decision.intentTransition, userText: userTurn,
        conversationState, contactStance: mindTurn.mind?.contactStance });


    let resourceWarnings = await decisionResourceWarnings(mindTurn.decision);
    let decisionValidation = advisoryDecisionValidation(mindTurn.decision, {
      conversationState,
      client: body.client || {},
      activeIntent: kernelState.activeIntent,
      stickerState: kernelState.stickerState,
      visualReplyCandidates: kernelState.visualReplyCandidates,
      reciprocity: kernelState.reciprocity
    }, resourceWarnings);

    mindTurn = fallbackOnHardDecision({
      mindTurn,
      validation: decisionValidation,
      userText: userTurn,
      behaviorState
    });
    if (decisionValidation.hardWarnings.length) {
      modelFallback = true;
      fallbackReason ||= 'decision_hard_warning';
      resourceWarnings = [];
      decisionValidation = advisoryDecisionValidation(mindTurn.decision, {
        conversationState,
        client: body.client || {},
        activeIntent: kernelState.activeIntent,
        stickerState: kernelState.stickerState,
        visualReplyCandidates: kernelState.visualReplyCandidates,
        reciprocity: kernelState.reciprocity
      }, []);
    }

    let realizationValidation = advisoryRealizationValidation(mindTurn.realization, {
      decision: mindTurn.decision,
      realityBoundary,
      recentHistory: kernelState?.recentHistory || [],
      currentUserText: kernelState?.userText || ''
    });

    // Keep the precise original reasons even if a last-resort deterministic
    // reply is substituted. Network failures never masquerade as hard warnings.
    validationHardReasons = [...new Set(realizationValidation.hardWarnings || [])].slice(0, 8);
    if (validationHardReasons.length && !modelFallback) {
      // One bounded semantic rewrite on hard warnings only. Preserve Rin Mind's
      // first decision/mind — this second pass may correct wording/delivery,
      // but never take ownership of her choices. No automatic retry on network.
      semanticRetries = 1;
      try {
        const retryStartedAt = Date.now();
        const repaired = useResponses ? await openaiResponsesChat({
          model: MIND_MODEL,
          prompt,
          history: fullHistory,
          requestId,
          userTurn,
          trigger,
          reasoning_effort: MIND_REASONING_EFFORT,
          extraInput: [
            { role: 'assistant', content: completion.content },
            { role: 'developer', content: `Исправь только realization.segments прежнего JSON, не меняя mind и decision. Reasons: ${validationHardReasons.join(', ').slice(0, 260)}` }
          ],
          ...(isLong ? LONG_MIND_PARAMS : MIND_PARAMS)
        }) : await openaiChat({
          model: MIND_MODEL,
          messages: [...buildMindMessages(prompt, MIND_MODEL),
            { role: 'assistant', content: completion.content },
            { role: 'developer', content: `Только исправление реализации текущего хода. Сохрани прежние mind и decision без изменений, изменяй только realization.segments. Предыдущая реализация не прошла контроль: ${validationHardReasons.join(', ').slice(0, 260)}. Дай целиком корректный JSON указанной схемы. Не добавляй биографических фактов, не меняй количество текстовых сегментов плана и не воспроизводи технические сведения.` }],
          response_format: prompt.responseFormat,
          reasoning_effort: MIND_REASONING_EFFORT,
          ...(isLong ? LONG_MIND_PARAMS : MIND_PARAMS)
        });
        modelDurationMs += Date.now() - retryStartedAt;
        retryUsage = repaired.usage;
        if (repaired.content && repaired.finishReason !== 'length') {
          const rewritten = parseRinMind(repaired.content, { behaviorState, sharedSymbolState });
          // The original decision is authoritative. Stabilization may remove
          // a purely invalid delivery beat, as on the first pass.
          const cleaned = stabilizeTurn({
            decision: mindTurn.decision, realization: rewritten.realization,
            activeIntent: kernelState.activeIntent, recentIntents: kernelState.recentIntents,
            revision: kernelState.revision, recentActs: kernelState.dialogueState?.recentActs || [],
            conversationState, stickerState: kernelState.stickerState,
            visualReplyCandidates: kernelState.visualReplyCandidates,
            behaviorState, driveState, scene: kernelState.scene,
            fallbackText: buildDeterministicConversationFallback({ behaviorState, userText: userTurn }),
            longRequested: isLong, gameSession
          });
          // Never import a second model decision.
          const revisedValidation = advisoryRealizationValidation(cleaned.realization, {
            decision: mindTurn.decision, realityBoundary,
            recentHistory: kernelState?.recentHistory || [], currentUserText: kernelState?.userText || ''
          });
          if (!revisedValidation.hardWarnings?.length &&
              cleaned.realization?.segments?.length === mindTurn.realization?.segments?.length) {
            mindTurn.realization = cleaned.realization;
            realizationValidation = { ...revisedValidation, attempts: 2, rewrites: 1,
              trace: [...(realizationValidation.trace || []), ...(revisedValidation.trace || [])] };
            validationHardReasons = [];
          }
        }
      } catch (error) {
        console.warn('Rin realization rewrite did not recover', { requestId,
          reason: String(error?.code || error?.message || 'unknown').slice(0, 110) });
      }
    }
    if (realizationValidation.hardWarnings?.length) {
      mindTurn = makeFallbackMindTurn({ userText: userTurn, behaviorState });
      modelFallback = true;
      fallbackReason ||= 'realization_hard_warning';
      decisionValidation = advisoryDecisionValidation(mindTurn.decision, {
        conversationState,
        client: body.client || {},
        activeIntent: kernelState.activeIntent,
        stickerState: kernelState.stickerState,
        visualReplyCandidates: kernelState.visualReplyCandidates,
        reciprocity: kernelState.reciprocity
      }, []);
      realizationValidation = advisoryRealizationValidation(mindTurn.realization, {
        decision: mindTurn.decision,
        realityBoundary,
        recentHistory: kernelState?.recentHistory || [],
        currentUserText: kernelState?.userText || ''
      });
    }

    if (conversationState !== 'ending') mindTurn = guardKitsuneHandoff(mindTurn, {
      state: mindState, trigger, dialogueInMessages: useResponses, history: fullHistory
    });

    // The language model owns Rin's choices; local game constraints own explicit
    // counters/turn-taking. Keep these guards after any semantic rewrite, before
    // delivery and memory/state commit, so replay/retry stays deterministic.
    if (gameSession) mindTurn = enforceGameReply(gameSession, mindTurn);
    if (!trigger) for (const segment of mindTurn.realization?.segments || []) {
      if (segment.type !== 'text') continue;
      segment.text = guardImmediateContradictions(segment.text, userTurn);
      if (!gameSession || gameSession.type !== 'word_chain')
        segment.text = reduceStaleMotif(segment.text, fullHistory, userTurn);
    }

    // Enforce a clearly rejected user-directed nickname even if the model repeats it.
    // Only rewrite the offending generated beat; explanations/apologies can quote the term.
    for (const segment of mindTurn.realization?.segments || []) {
      if (segment.type !== 'text') continue;
      const forbidden = disallowedBoundaryUse(segment.text, kernelState.relationalIntegrity);
      if (forbidden) segment.text = 'Я помню, что это обращение тебе неприятно. Не буду повторять его. Мне важнее говорить с тобой бережно.';
    }

    // Do not send a completed shared activity contradicted by the evidence ledger.
    // The model remains the sole owner of intention and style; this only blocks
    // one ungrounded factual assertion from being promoted to shared memory.
    mindTurn.realization.segments = guardUnsupportedSharedCompletion(mindTurn.realization.segments, kernelState.innerLife?.eventEvidence);
    if (answeredDayCheckIn) mindTurn = guardAnsweredDayCheckIn(mindTurn,
      () => makeFallbackMindTurn({ userText: userTurn, behaviorState }), !useResponses);
    const deliveryPlan = await buildDeliveryPlan({
      requestId,
      decision: mindTurn.decision,
      realization: mindTurn.realization,
      scene: kernelState.scene,
      stickerState: kernelState.stickerState,
      mind: mindTurn.mind
    });

    // A sticker-only render may theoretically disappear if a catalog asset changed between
    // schema construction and delivery. Recover as text rather than returning a 502.
    if (!deliveryPlan.segments.length && mindTurn.decision.delivery.mode !== 'silence') {
      mindTurn = makeFallbackMindTurn({ userText: userTurn, behaviorState });
      modelFallback = true;
      fallbackReason ||= 'empty_delivery';
      deliveryPlan.segments = [{
        id: `rin-turn-${normalize(requestId, 80)}-fallback`,
        segmentIndex: 0,
        purpose: 'fallback',
        type: 'text',
        text: mindTurn.realization.segments[0].text
      }];
      deliveryPlan.mode = 'single_text';
      deliveryPlan.fallbackText = mindTurn.realization.segments[0].text;
    }

    const stateTransition = buildDecisionStateTransition({
      kernelState,
      affectiveTurn,
      decision: mindTurn.decision,
      mind: mindTurn.mind,
      userText: userTurn,
      assistantText: (deliveryPlan.segments || []).filter(item=>item.type==='text').map(item=>item.text).join(' ')
    });
    const plannedReply = (deliveryPlan.segments || []).filter(item=>item.type==='text').map(item=>item.text).join(' ');
    stateTransition.relationalIntegrity = integrateRinRepairChoice(kernelState.relationalIntegrity, plannedReply);
    if (stateTransition.relationalIntegrity?.rupture?.phase === 'resolved'
        && stateTransition.relationalIntegrity.rupture.affected === 'rin'
        && stateTransition.relationshipState?.recentDynamic) {
      stateTransition.relationshipState.recentDynamic.repairPending = false;
    }
    const visualReply = visualReplyFromDecision(mindTurn.decision, group);
    const reply = deliveryPlan.segments.filter(item => item.type === 'text').map(item => item.text).join('\n\n');
    const realizedVocatives = extractVocativeAddresses(reply);
    const primaryVocative = realizedVocatives[0] || null;
    const usage = usageOrZero(completion.usage);
    if (retryUsage) {
      const added = usageOrZero(retryUsage);
      for (const key of Object.keys(usage)) usage[key] += added[key] || 0;
    }
    const intentTelemetry = inspectIntentLifecycle({
      activeIntent: kernelState.activeIntent,
      recentIntents: kernelState.recentIntents,
      decision: mindTurn.decision,
      revision: kernelState.revision,
      recentActs: kernelState.dialogueState?.recentActs || []
    });
    const motifTelemetry = inspectMotifNovelty(stateTransition?.dialogueState?.recentMotifs || []);
    const lifeTelemetry = inspectLifeNovelty(stateTransition?.dialogueState?.recentLifeBeats || []);
    const currentLifeMotif = mindTurn.mind?.lifeMotif || null;
    const currentLifeAppearances = currentLifeMotif
      ? (lifeTelemetry.recentBeats || []).filter(item => item?.motif === currentLifeMotif).length
      : 0;
    const appliedCommitment = [...(stateTransition?.dialogueState?.sceneCommitments || [])]
      .reverse()
      .find(item => Number(item?.updatedAtTurn) === Number(kernelState.revision || 0) + 1) || null;
    const resolvedLoopIds = new Set(Array.isArray(stateTransition?.resolvedLoopIds) ? stateTransition.resolvedLoopIds : []);
    const callbackLoopMap = new Map();
    for (const loop of Array.isArray(kernelState?.openLoops) ? kernelState.openLoops : []) {
      if (loop?.id && !resolvedLoopIds.has(loop.id)) callbackLoopMap.set(loop.id, loop);
    }
    for (const loop of Array.isArray(stateTransition?.openLoopUpdates) ? stateTransition.openLoopUpdates : []) {
      if (loop?.id && !resolvedLoopIds.has(loop.id)) callbackLoopMap.set(loop.id, loop);
    }
    const activeFutureCallbacks = [...callbackLoopMap.values()].filter(item => item?.type === 'future_callback');
    const detectedFutureCallback = (stateTransition?.openLoopUpdates || []).find(item => item?.type === 'future_callback' && item?.source === 'user_future_callback') || null;
    const resolvedFutureCallback = [...resolvedLoopIds].find(id => (kernelState?.openLoops || []).some(item => item?.id === id && item?.type === 'future_callback')) || null;
    const sharedSymbolCandidate = (sharedSymbolState?.candidates || [])[0] || null;
    const appliedSharedSymbol = (sharedSymbolState?.candidates || [])
      .find(item => item?.id === mindTurn.mind?.sharedSymbolId) || null;
    const sceneControl = {
      sceneMotif: mindTurn.mind?.sceneMotif || 'direct_exchange',
      closenessMode: stateTransition?.dialogueState?.privateCloseness?.mode || 'everyday',
      closenessFocus: stateTransition?.dialogueState?.privateCloseness?.focus || 'none',
      closenessMove: stateTransition?.dialogueState?.privateCloseness?.move || 'none',
      closenessTurns: Number(stateTransition?.dialogueState?.privateCloseness?.turnsInMode || 0),
      closenessThreadChars: String(stateTransition?.dialogueState?.privateCloseness?.thread || '').length,
      frameAlignment: mindTurn.mind?.frameAlignment || 'aligned',
      proactiveHandoff: brain.proactiveHandoff ? `${brain.proactiveHandoff.source}:${brain.proactiveHandoff.type}:${brain.proactiveHandoff.mode}` : '-',
      motifRepeat: motifTelemetry.streak || 0,
      motifAppearances: motifTelemetry.appearances || 0,
      motifPressure: motifTelemetry.pressure || 0,
      literalCorrection: behaviorState?.literalCorrection?.explicit ? 'explicit' : (mindTurn.mind?.literalCorrection || 'none'),
      referenceAnchor: mindTurn.mind?.referenceAnchor || null,
      temporalGapMinutes: kernelState.temporalContinuity?.gapMinutes ?? null,
      relationalRupturePhase: kernelState.relationalIntegrity?.rupture?.phase || 'none',
      relationalRuptureAffected: kernelState.relationalIntegrity?.rupture?.affected || 'none',
      relationalPressure: kernelState.relationalIntegrity?.pressure?.signal || 'none',
      relationalBoundaries: (kernelState.relationalIntegrity?.boundaries || []).filter(x=>x.status==='active').length,
      temporalResumed: Boolean(kernelState.temporalContinuity?.resumed),
      temporalPeriodShift: kernelState.temporalContinuity?.periodShift || 'none',
      lifeDomain: mindTurn.mind?.lifeDomain || 'none',
      lifeMotif: currentLifeMotif,
      lifeMotifAppearances: currentLifeAppearances,
      lifeNoveltyPressure: Number(lifeTelemetry.pressure || 0),
      lifeEnergy: Number(kernelState?.innerLife?.energy ?? 0),
      mentalLoad: Number(kernelState?.innerLife?.mentalLoad ?? 0),
      needForQuiet: Number(kernelState?.innerLife?.needForQuiet ?? 0),
      desireToShare: Number(kernelState?.innerLife?.desireToShare ?? 0),
      dayType: kernelState?.innerLife?.dayType || 'weekday',
      workMode: kernelState?.innerLife?.workMode || 'normal',
      sleepPhase: kernelState?.innerLife?.sleepPhase || 'awake',
      sleepDebtMinutes: Number(kernelState?.innerLife?.sleepDebtMinutes ?? 0),
      sleepInterruptions: Number(kernelState?.innerLife?.sleepInterruptions ?? 0),
      lateConversationMinutes: Number(kernelState?.innerLife?.lateConversationMinutes ?? 0),
      wakeReason: kernelState?.innerLife?.wakeReason || 'unknown',
      activitySetting: kernelState?.innerLife?.activitySetting || 'unknown',
      weatherGrounded: Boolean(kernelState?.innerLife?.weatherGrounded),
      contactStance: mindTurn.mind?.contactStance || 'open',
      selfStateDisclosure: mindTurn.mind?.selfStateDisclosure || 'none',
      selfStateDisclosureReason: mindTurn.mind?.selfStateDisclosureReason || null,
      relationalSafety: Number(kernelState?.relationalConstancy?.relationalSafety || 0),
      relationalStatePressure: Number(kernelState?.relationalConstancy?.statePressure || 0),
      quietPresencePreferred: Boolean(kernelState?.relationalConstancy?.quietPresencePreferred),
      disclosureOpportunity: Boolean(kernelState?.relationalConstancy?.disclosureOpportunity),
      responseDepth: mindTurn.decision?.delivery?.responseDepth || 'normal',
      responseShortLock: Number(behaviorState?.responseRhythm?.shortLockPressure || 0),
      responseSingleLock: Number(behaviorState?.responseRhythm?.singleLockPressure || 0),
      vocativePressure: Number(behaviorState?.vocative?.pressure || 0),
      vocativeRawPressure: Number(behaviorState?.vocative?.rawPressure || 0),
      vocativeRecentTurns: Number(behaviorState?.vocative?.recentVocativeTurns || 0),
      vocativeRecent6: Number(behaviorState?.vocative?.recent6 || 0),
      vocativeStreak: Number(behaviorState?.vocative?.streak || 0),
      vocativeTurnsSinceAny: Number(behaviorState?.vocative?.turnsSinceAny || 0),
      vocativeLastExact: behaviorState?.vocative?.lastExact || null,
      vocativeLastClass: behaviorState?.vocative?.lastClass || null,
      vocativeExactGapRemaining: Number(behaviorState?.vocative?.exactGapRemaining || 0),
      vocativeClassGapRemaining: Number(behaviorState?.vocative?.classGapRemaining || 0),
      vocativeAnyGapRemaining: Number(behaviorState?.vocative?.anyGapRemaining || 0),
      vocativeStrongAvoid: Boolean(behaviorState?.vocative?.strongAvoid),
      vocativeDirectRequest: Boolean(behaviorState?.vocative?.directRequest),
      vocativeUsed: primaryVocative?.exact || null,
      vocativeUsedClass: primaryVocative?.semanticClass || null,
      vocativeUsedCount: realizedVocatives.length,
      vocativeOverride: Boolean(behaviorState?.vocative?.strongAvoid && realizedVocatives.length > 0),
      commitmentAction: appliedCommitment?.lastAction || mindTurn.mind?.commitmentAction || 'none',
      commitmentRequestedAction: mindTurn.mind?.commitmentAction || 'none',
      commitmentConflict: mindTurn.mind?.commitmentConflict || 'none',
      commitmentTargetId: appliedCommitment?.id || mindTurn.mind?.commitmentTargetId || null,
      commitmentSubject: appliedCommitment?.subject || mindTurn.mind?.commitmentSubject || null,
      commitmentHorizon: appliedCommitment?.horizon || null,
      activeCommitments: (stateTransition?.dialogueState?.sceneCommitments || []).filter(item => ['active', 'contested'].includes(item?.status)).length,
      futureCallbackDetected: Boolean(detectedFutureCallback),
      futureCallbackId: detectedFutureCallback?.id || activeFutureCallbacks[0]?.id || null,
      futureCallbackSubject: detectedFutureCallback?.subject || activeFutureCallbacks[0]?.subject || null,
      futureCallbackCue: detectedFutureCallback?.temporalCue || activeFutureCallbacks[0]?.temporalCue || null,
      futureCallbackActive: activeFutureCallbacks.length,
      futureCallbackResolvedId: resolvedFutureCallback || null,
      sceneClosureStrong: Boolean(behaviorState?.sceneClosure?.strong),
      sceneClosureSoft: Boolean(behaviorState?.sceneClosure?.soft),
      sceneClosureKind: behaviorState?.sceneClosure?.kind || 'none',
      sharedSymbolCandidateId: sharedSymbolCandidate?.id || null,
      sharedSymbolCandidateActivation: Number(sharedSymbolCandidate?.activation || 0),
      sharedSymbolCandidateDirectRecall: Boolean(sharedSymbolCandidate?.directRecall),
      sharedSymbolId: mindTurn.mind?.sharedSymbolId || null,
      sharedSymbolExpression: mindTurn.mind?.sharedSymbolExpression || 'none',
      sharedSymbolActivation: Number(appliedSharedSymbol?.activation || 0),
      sharedSymbolRepetitionPressure: Number((appliedSharedSymbol || sharedSymbolCandidate)?.repetitionPressure || 0)
    };

    return res.status(200).json({
      requestId,
      turnId: deliveryPlan.turnId,
      reply,
      finishReason: 'stop',
      model: {
        mind: completion.model || MIND_MODEL,
        kernel: 'integrated-in-rin-mind-v2',
        realization: 'integrated-in-rin-mind-v2'
      },
      long: isLong,
      promptMetrics: {
        promptVersion: 'rin-mind-v2.5.0-conversation-presence-natural-closure-latency',
        transport: useResponses ? 'responses-roles-stateless' : 'chat-completions',
        expressionProfile: experimentMode,
        inputTokens: usage.prompt_tokens,
        cachedInputTokens: usage.cached_tokens,
        cacheWriteTokens: usage.cache_write_tokens,
        outputTokens: usage.completion_tokens,
        reasoningTokens: usage.reasoning_tokens,
        totalTokens: usage.total_tokens,
        reasoningEffort: MIND_REASONING_EFFORT || 'default',
        cacheMode: explicitPromptCache ? 'explicit' : 'implicit_or_legacy',
        cacheKey: promptCacheKey || null,
        cachePrefixChars: explicitPromptCache ? String(prompt.stableSystem || '').length : 0,
        contextStableChars: Number(prompt?.contextMetrics?.stableChars || 0),
        contextDynamicChars: Number(prompt?.contextMetrics?.dynamicChars || 0),
        contextStateChars: Number(prompt?.contextMetrics?.compactStateChars || 0),
        contextStateSourceChars: Number(prompt?.contextMetrics?.compactSourceChars || 0),
        contextStateBudgetChars: Number(prompt?.contextMetrics?.compactBudgetChars || 0),
        contextTrimmedFields: prompt?.contextMetrics?.compactTrimmedFields || [],
        contextOmittedFields: prompt?.contextMetrics?.compactOmittedFields || [],
        serverMs: Date.now() - handlerStartedAt,
        modelMs: Number(modelDurationMs || 0),
        shortTermExchanges: Number(prompt?.shortTermMetrics?.exchanges || 0),
        shortTermSpeakerTurns: Number(prompt?.shortTermMetrics?.speakerTurns || 0),
        shortTermChars: Number(prompt?.shortTermMetrics?.chars || 0),
        expressionPressure: Number(expressionNovelty?.pressure || 0),
        expressionRepeatedMoves: (expressionNovelty?.repeatedMoves || []).map(item => `${item.move}:${item.count}`).join(',').slice(0, 120),
        sceneActionCount: Number(kernelState.dialogueState?.sceneActions?.length || 0),
        calls: { mind: 1 + semanticRetries, kernel: 0, realization: semanticRetries, transportAttempts: completion.requestAttempts || 1 },
        historyItems: history.length,
        modelFallback,
        fallbackReason,
        validationHardReasons,
        recallStatus: recallDiagnostics.status,
        recallMs: recallDiagnostics.ms,
        recallCount: recallDiagnostics.count,
        recallSourceIds: recallDiagnostics.sourceIds,
        semanticRetries
      },
      perception: brain,
      cognition: { ...compactKernelState(kernelState), behaviorState, driveState, intentTelemetry, sceneControl },
      mind: mindTurn.mind,
      turnDecision: mindTurn.decision,
      visualReply,
      affectiveTurn,
      validation: {
        decision: decisionValidation,
        realization: realizationValidation,
        stabilization: stabilized.warnings,
        policy: 'hard-block-only; soft warnings are advisory; no semantic LLM retries'
      },
      fastPath: false,
      deliveryPlan,
      stateTransition,
      trigger
    });
  } catch (error) {
    console.error('Chat error', error);
    const mapped = publicError(error, 'Chat internal error');
    const elapsed = Date.now() - handlerStartedAt;
    mapped.body.diagnostics = {
      serverMs: elapsed,
      modelMs: modelDurationMs != null ? Number(modelDurationMs) : (modelStartedAt ? Math.max(0, Date.now() - modelStartedAt) : null),
      stage: modelStartedAt ? 'model_or_post_model' : 'pre_model'
    };
    return res.status(mapped.status).json(mapped.body);
  }
}
