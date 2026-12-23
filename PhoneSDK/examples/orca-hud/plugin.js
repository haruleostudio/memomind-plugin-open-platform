import { createGMPlugin, opusRecordingToOgg } from './vendor/gm-plugin-web-sdk.esm.js';

const gm = createGMPlugin();

const DEFAULT_BRIDGE_URL = '';
const HUD_WIDTH = 600;
const HUD_HEIGHT = 350;
const HUD_MAX_TILE_BYTES = 81901;
const RECORD_MAX_DURATION_MS = 60000;
// Studio emits string gesture names; the native host may deliver the raw
// GM_PLUGIN_IMU_GESTURE_* codes. Accept both.
const GESTURE_CODES = Object.freeze({
  1: 'nod', 2: 'headRaise', 3: 'headLower', 4: 'shake', 7: 'left', 8: 'right',
});

function gestureName(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return GESTURE_CODES[value] ?? null;
  return null;
}
// Studio emits string actions; the native host may deliver the raw
// GM_PLUGIN_BUTTON_ACTION_* codes. Accept both.
const BUTTON_ACTIONS = Object.freeze({
  1: 'single', 2: 'double', 3: 'long', 4: 'veryLong',
  5: 'release', 6: 'trigger', 7: 'triple',
});

function buttonAction(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return BUTTON_ACTIONS[value] ?? null;
  return null;
}
const STORAGE_KEYS = Object.freeze({
  bridgeUrl: 'com.memomind.demo.orca-hud.bridge-url',
  bridgeToken: 'com.memomind.demo.orca-hud.bridge-token',
  sessionId: 'com.memomind.demo.orca-hud.session-id',
  tts: 'com.memomind.demo.orca-hud.tts',
  hudTextMode: 'com.memomind.demo.orca-hud.hud-text-mode',
  fastMode: 'com.memomind.demo.orca-hud.fast-mode',
  autoTurn: 'com.memomind.demo.orca-hud.auto-turn',
  history: 'com.memomind.demo.orca-hud.history',
});
const HISTORY_LIMIT = 10;

const element = (id) => document.getElementById(id);
const ui = {
  status: element('status'),
  bridgeUrl: element('bridge-url'),
  bridgeToken: element('bridge-token'),
  saveSettings: element('save-settings'),
  chatLog: element('chat-log'),
  chatForm: element('chat-form'),
  chatInput: element('chat-input'),
  send: element('send'),
  record: element('record'),
  recordStatus: element('record-status'),
  ttsToggle: element('tts-toggle'),
  ttsAutoturn: element('tts-autoturn'),
  hudTextMode: element('hud-text-mode'),
  fastMode: element('fast-mode'),
  quickBriefing: element('quick-briefing'),
  quickMemo: element('quick-memo'),
  hudClear: element('hud-clear'),
  replayTts: element('replay-tts'),
  resetSession: element('reset-session'),
  hudCanvas: element('hud-canvas'),
  hudPageLabel: element('hud-page-label'),
  prevPage: element('prev-page'),
  nextPage: element('next-page'),
  audio: element('tts-audio'),
};

let singleTapTimer = 0;

const state = {
  bridgeUrl: DEFAULT_BRIDGE_URL,
  bridgeToken: '',
  sessionId: null,
  ttsEnabled: false,
  hudTextMode: false,
  hudPages: [''],
  hudPageIndex: 0,
  hudSourceText: null,
  hudQuestion: '',
  hudElapsedLabel: '',
  hudModeLabel: '',
  hudStatusCard: null,
  fastMode: false,
  autoTurn: true,
  autoTurnSuspended: false,
  pendingQuickAction: null,
  history: [],
  frameId: 0,
  recording: null,
  recordingStartedAt: 0,
  recordingTimer: 0,
  lastProgressRender: 0,
  asking: false,
  audioAvailable: false,
  deviceConnected: false,
  browserPreview: false,
  closed: false,
  lastTtsUrl: null,
};

// ---------------------------------------------------------------------------
// Status and controls
// ---------------------------------------------------------------------------

function setNotice(message, tone = '') {
  ui.status.textContent = message;
  ui.status.className = tone ? `status ${tone}` : 'status';
}

function renderControls() {
  const busy = state.asking || Boolean(state.recording);
  ui.send.disabled = busy || state.closed;
  ui.chatInput.disabled = busy || state.closed;
  // The record button toggles: it must stay tappable while recording so the
  // same control can stop and submit. Only asking/absence/closed lock it.
  ui.record.disabled = state.asking || !state.audioAvailable || state.closed;
  ui.record.textContent = state.recording ? '■ 정지 & 전송' : '🎤 음성 질문';
  ui.record.classList.toggle('recording', Boolean(state.recording));
  ui.resetSession.disabled = busy || state.closed;
  ui.prevPage.disabled = state.hudPageIndex <= 0 || state.closed;
  ui.nextPage.disabled = state.hudPageIndex >= state.hudPages.length - 1 || state.closed;
}

function renderConnection() {
  if (state.closed) return;
  if (state.deviceConnected || state.browserPreview) {
    setNotice(state.audioAvailable
      ? '연결됨. 질문을 입력하거나 음성 녹음을 시작하세요.'
      : '연결됨. 이 호스트에서는 음성 녹음을 사용할 수 없습니다 (안경 오디오 미지원).',
    state.audioAvailable ? 'success' : '');
  } else {
    setNotice('안경이 연결되지 않았습니다. 텍스트 질문은 계속 사용할 수 있습니다.', 'error');
  }
}

// ---------------------------------------------------------------------------
// Bridge API
// ---------------------------------------------------------------------------

function requireBridgeUrl() {
  const baseUrl = state.bridgeUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('브리지 URL을 먼저 설정하세요.');
  }
  return baseUrl;
}

async function apiFetch(path, options = {}) {
  const baseUrl = requireBridgeUrl();
  const headers = new Headers(options.headers);
  if (state.bridgeToken) headers.set('Authorization', `Bearer ${state.bridgeToken}`);
  let response;
  try {
    response = await fetch(baseUrl + path, { ...options, headers });
  } catch (error) {
    throw new Error(`브리지 연결 실패: ${error.message}`);
  }
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      message = body.detail?.message || body.detail || message;
    } catch { /* keep the status message */ }
    throw new Error(message);
  }
  return response;
}

// SSE client: consumes status frames into the HUD and resolves with the
// final event. Callers fall back to the plain JSON endpoints on failure.
async function streamRequest(path, body, contentType) {
  const baseUrl = requireBridgeUrl();
  const headers = new Headers();
  if (state.bridgeToken) headers.set('Authorization', `Bearer ${state.bridgeToken}`);
  if (contentType) headers.set('Content-Type', contentType);
  const response = await fetch(baseUrl + path, { method: 'POST', headers, body });
  if (!response.ok || !response.body) {
    let message = `HTTP ${response.status}`;
    try {
      const data = await response.json();
      message = data.detail?.message || data.detail || message;
    } catch { /* keep the status message */ }
    throw new Error(message);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalData = null;
  let errorMessage = null;
  const handleFrame = (frame) => {
    const eventMatch = frame.match(/^event: (.+)$/m);
    const dataMatch = frame.match(/^data: (.+)$/m);
    if (!eventMatch || !dataMatch) return; // keepalive comments
    try {
      if (eventMatch[1] === 'final') {
        finalData = JSON.parse(dataMatch[1]);
      } else if (eventMatch[1] === 'error') {
        errorMessage = JSON.parse(dataMatch[1]);
      } else if (eventMatch[1] === 'status') {
        const status = JSON.parse(dataMatch[1]);
        if (status.label) showHudStatus(status.label);
      }
    } catch { /* malformed frame: skip it */ }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let separator;
      while ((separator = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        handleFrame(frame);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleFrame(buffer);
  } finally {
    reader.cancel().catch(() => {});
  }
  if (finalData) return finalData;
  if (errorMessage) {
    const error = new Error(errorMessage.message);
    error.serverError = true; // deterministic: callers must not retry on the plain endpoint
    throw error;
  }
  throw new Error('stream ended without final event');
}

function appendChat(question, { pending = false } = {}) {
  const item = document.createElement('div');
  item.className = 'chat-item';
  const questionElement = document.createElement('p');
  questionElement.className = 'chat-question';
  questionElement.textContent = question;
  const answerElement = document.createElement('p');
  answerElement.className = pending ? 'chat-answer pending' : 'chat-answer';
  answerElement.textContent = pending ? 'Orca 응답 중...' : '';
  item.append(questionElement, answerElement);
  ui.chatLog.append(item);
  ui.chatLog.scrollTop = ui.chatLog.scrollHeight;
  return { questionElement, answerElement };
}

function applyAnswer(data, answerElement) {
  if (data.session_id) {
    state.sessionId = data.session_id;
    void gm.storage.set(STORAGE_KEYS.sessionId, state.sessionId).catch(() => {});
  }
  answerElement.className = 'chat-answer';
  answerElement.textContent = data.full_markdown || '';
  state.hudQuestion = data.question ?? data.transcript ?? '';
  state.hudSourceText = typeof data.full_markdown === 'string' ? data.full_markdown : null;
  if (state.hudSourceText === null) {
    state.hudPages = Array.isArray(data.hud_pages) && data.hud_pages.length
      ? data.hud_pages : [''];
  }
  state.hudElapsedLabel = `${Math.round((data.elapsed_ms ?? 0) / 100) / 10}s`;
  state.hudModeLabel = modeLabel();
  state.hudStatusCard = null;
  state.hudPages = computeHudPages();
  state.hudPageIndex = 0;
  state.autoTurnSuspended = false;
  renderHud();
  pushHistory(data);
  state.lastTtsUrl = data.tts_url ?? null;
  ui.replayTts.hidden = !state.lastTtsUrl;
  if (state.lastTtsUrl && state.ttsEnabled) playTts(state.lastTtsUrl);
  if (state.pendingQuickAction === 'memo') {
    state.pendingQuickAction = null;
    showHudStatus('✅ 저장됨');
    window.setTimeout(() => {
      if (!state.recording) restoreHud();
    }, 2500);
  }
  const seconds = Math.round((data.elapsed_ms ?? 0) / 100) / 10;
  setNotice(`완료 (${seconds}초)`, 'success');
}

function pushHistory(data) {
  state.history.unshift({
    question: data.question ?? data.transcript ?? '',
    answer: data.full_markdown ?? '',
    elapsed_ms: data.elapsed_ms ?? 0,
  });
  state.history = state.history.slice(0, HISTORY_LIMIT);
  void gm.storage.set(STORAGE_KEYS.history, state.history).catch(() => {});
}

function renderHistory() {
  ui.chatLog.replaceChildren();
  for (const item of state.history) {
    const { answerElement } = appendChat(item.question);
    answerElement.className = 'chat-answer';
    answerElement.textContent = item.answer;
  }
}

function modeLabel() {
  const parts = [];
  if (state.fastMode) parts.push('⚡fast');
  if (state.hudTextMode) parts.push('경량');
  if (state.ttsEnabled) parts.push('TTS');
  return parts.join(' · ');
}

async function askQuestion(text) {
  if (state.asking || state.closed || !text) return;
  state.asking = true;
  stopAudio();
  const { answerElement } = appendChat(text, { pending: true });
  showHudStatus('🧠 Orca 생각 중...');
  renderControls();
  try {
    const payload = JSON.stringify({
      text,
      session_id: state.sessionId,
      tts: state.ttsEnabled,
      hud_friendly: true,
      mode: state.fastMode ? 'fast' : 'agent',
    });
    let data;
    try {
      data = await streamRequest('/api/chat/stream', payload, 'application/json');
    } catch (streamError) {
      if (streamError.serverError) throw streamError;
      const response = await apiFetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
      data = await response.json();
    }
    applyAnswer(data, answerElement);
  } catch (error) {
    answerElement.className = 'chat-answer';
    answerElement.textContent = `오류: ${error.message}`;
    showHudStatus(`❌ ${error.message}`);
    setNotice(error.message, 'error');
  } finally {
    state.asking = false;
    renderControls();
  }
}

// ---------------------------------------------------------------------------
// Glasses microphone recording
// ---------------------------------------------------------------------------

async function toggleRecording() {
  if (state.recording) {
    const session = state.recording;
    state.recording = null;
    window.clearInterval(state.recordingTimer);
    ui.recordStatus.textContent = '';
    renderControls();
    try {
      const result = await session.stop();
      const ogg = opusRecordingToOgg(result);
      const form = new FormData();
      form.append('file', ogg, 'voice.ogg');
      if (state.sessionId) form.append('session_id', state.sessionId);
      form.append('tts', String(state.ttsEnabled));
      form.append('hud_friendly', 'true');
      form.append('mode', state.fastMode ? 'fast' : 'agent');
      if (state.pendingQuickAction === 'memo') form.append('memo', 'true');
      const { questionElement, answerElement } = appendChat(
        `🎤 녹음 ${Math.round(result.durationMs / 100) / 10}초 — 인식 중...`,
        { pending: true },
      );
      showHudStatus('📝 음성 인식 중...');
      try {
        let data;
        try {
          data = await streamRequest('/api/voice/stream', form);
        } catch (streamError) {
          if (streamError.serverError) throw streamError;
          const response = await apiFetch('/api/voice', { method: 'POST', body: form });
          data = await response.json();
        }
        questionElement.textContent = `🎤 ${data.transcript ?? ''}`;
        applyAnswer(data, answerElement);
      } catch (error) {
        answerElement.className = 'chat-answer';
        answerElement.textContent = `오류: ${error.message}`;
        showHudStatus(`❌ ${error.message}`);
        setNotice(error.message, 'error');
      }
    } catch (error) {
      setNotice(`녹음 정지 실패: ${error.message}`, 'error');
    }
    renderControls();
    return;
  }
  if (!state.audioAvailable) {
    showHudStatus('🎤 이 호스트에서는 녹음을 사용할 수 없습니다');
    window.setTimeout(() => {
      if (!state.recording && !state.hudStatusCard) return;
      if (!state.recording) restoreHud();
    }, 2500);
    return;
  }
  try {
    const session = await gm.audio.openRecording({
      pickupMode: 'frontFixed',
      noiseReduction: true,
      codec: 'opus',
      sampleRate: 16000,
      channels: 1,
      maxDurationMs: RECORD_MAX_DURATION_MS,
      onProgress(progress) {
        const now = Date.now();
        if (now - state.lastProgressRender < 500) return;
        state.lastProgressRender = now;
        ui.recordStatus.textContent = `녹음 중 ${(progress.durationMs / 1000).toFixed(0)}초`;
      },
      onEnded() {
        if (state.recording === session) void toggleRecording();
      },
    });
    state.recording = session;
    state.recordingStartedAt = Date.now();
    showHudStatus('🎤 듣는 중 (0s)');
    state.recordingTimer = window.setInterval(() => {
      const seconds = Math.round((Date.now() - state.recordingStartedAt) / 1000);
      showHudStatus(`🎤 듣는 중 (${seconds}s)`);
    }, 1000);
    setNotice('녹음 중... 다시 눌러 전송합니다.', '');
  } catch (error) {
    setNotice(`녹음 시작 실패: ${error.message}`, 'error');
  }
  renderControls();
}

// ---------------------------------------------------------------------------
// TTS playback
// ---------------------------------------------------------------------------

function playTts(ttsUrl) {
  const baseUrl = state.bridgeUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    setNotice('브리지 URL을 먼저 설정하세요.', 'error');
    return;
  }
  ui.audio.src = baseUrl + ttsUrl;
  ui.audio.play().catch(() => {
    setNotice('TTS 자동 재생이 차단되었습니다. "다시 재생"을 누르세요.', '');
  });
}

// ---------------------------------------------------------------------------
// HUD rendering (600x350 GRAY_4)
// ---------------------------------------------------------------------------

const HUD_FONT = '26px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
const HUD_HEADER_FONT = '20px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
const HUD_STATUS_FONT = '18px sans-serif';

function hudContext() {
  return ui.hudCanvas.getContext('2d', { alpha: false });
}

function truncateToWidth(context, text, maxWidth) {
  if (context.measureText(text).width <= maxWidth) return text;
  let truncated = text;
  while (truncated.length > 1 && context.measureText(`${truncated}…`).width > maxWidth) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}…`;
}

function wrapParagraph(context, paragraph, maxWidth) {
  const lines = [];
  let current = '';
  for (const token of paragraph.split(' ')) {
    const candidate = current ? `${current} ${token}` : token;
    if (context.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    // Hard-split tokens wider than the card by character.
    let piece = '';
    for (const char of token) {
      if (piece && context.measureText(piece + char).width > maxWidth) {
        lines.push(piece);
        piece = char;
      } else {
        piece += char;
      }
    }
    current = piece;
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

// Client owns wrapping: raw answer text is the single source of truth so the
// pixel-accurate measureText breaks replace the server's char-count pages.
function computeHudPages() {
  if (state.hudSourceText === null) return state.hudPages;
  const context = hudContext();
  context.font = HUD_FONT;
  const lines = [];
  for (const paragraph of state.hudSourceText.split('\n')) {
    const trimmed = paragraph.trim();
    if (trimmed) lines.push(...wrapParagraph(context, trimmed, HUD_WIDTH - 48));
  }
  if (!lines.length) return [''];
  const pages = [];
  for (let index = 0; index < lines.length; index += 5) {
    pages.push(lines.slice(index, index + 5).join('\n'));
  }
  return pages;
}

function drawHudCard() {
  const context = hudContext();
  context.fillStyle = '#000';
  context.fillRect(0, 0, HUD_WIDTH, HUD_HEIGHT);
  context.strokeStyle = '#fff';
  context.lineWidth = 2;
  context.strokeRect(4, 4, HUD_WIDTH - 8, HUD_HEIGHT - 8);
  context.textBaseline = 'top';
  if (state.hudQuestion) {
    context.fillStyle = '#9aa7b4';
    context.font = HUD_HEADER_FONT;
    context.fillText(
      truncateToWidth(context, `Q: ${state.hudQuestion}`, HUD_WIDTH - 48),
      24, 14,
    );
  }
  context.fillStyle = '#fff';
  context.font = HUD_FONT;
  const lines = (state.hudPages[state.hudPageIndex] || '').split('\n').slice(0, 5);
  lines.forEach((line, index) => context.fillText(line, 24, 52 + index * 44));
  context.font = HUD_STATUS_FONT;
  context.fillStyle = '#9aa7b4';
  context.fillText(`${state.hudPageIndex + 1}/${state.hudPages.length}`, 24, HUD_HEIGHT - 30);
  if (state.hudElapsedLabel) context.fillText(state.hudElapsedLabel, 110, HUD_HEIGHT - 30);
  if (state.hudModeLabel) {
    context.textAlign = 'right';
    context.fillText(state.hudModeLabel, HUD_WIDTH - 24, HUD_HEIGHT - 30);
    context.textAlign = 'left';
  }
}

function showHudStatus(text) {
  state.hudStatusCard = text;
  state.hudPages = [text];
  state.hudPageIndex = 0;
  renderHud();
}

function restoreHud() {
  state.hudStatusCard = null;
  state.hudPages = computeHudPages();
  state.hudPageIndex = 0;
  renderHud();
}

function stopAudio() {
  ui.audio.pause();
  ui.audio.currentTime = 0;
}

function packGray4(rgba) {
  const stride = Math.ceil(HUD_WIDTH / 2);
  const bytes = new Uint8Array(stride * HUD_HEIGHT);
  for (let y = 0; y < HUD_HEIGHT; y += 1) {
    for (let x = 0; x < HUD_WIDTH; x += 1) {
      const offset = (y * HUD_WIDTH + x) * 4;
      const luminance = rgba[offset] * 0.299
        + rgba[offset + 1] * 0.587
        + rgba[offset + 2] * 0.114;
      const value = Math.max(0, Math.min(15, Math.round(luminance / 17)));
      const index = y * stride + (x >> 1);
      bytes[index] = (x & 1) === 0
        ? (bytes[index] | (value << 4))
        : (bytes[index] | value);
    }
  }
  return { bytes, stride };
}

function toBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

function compressLz4(input) {
  const output = [];
  const dictionary = new Int32Array(65536);
  dictionary.fill(-1);
  let anchor = 0;
  let position = 0;
  const hash = (offset) => {
    const value = (
      input[offset]
      | input[offset + 1] << 8
      | input[offset + 2] << 16
      | input[offset + 3] << 24
    ) >>> 0;
    return (Math.imul(value, 2654435761) >>> 16) & 65535;
  };
  const writeLength = (length) => {
    while (length >= 255) {
      output.push(255);
      length -= 255;
    }
    output.push(length);
  };

  while (position + 12 <= input.length) {
    const slot = hash(position);
    const match = dictionary[slot];
    dictionary[slot] = position;
    if (
      match < 0
      || position - match > 65535
      || input[match] !== input[position]
      || input[match + 1] !== input[position + 1]
      || input[match + 2] !== input[position + 2]
      || input[match + 3] !== input[position + 3]
    ) {
      position += 1;
      continue;
    }
    let matchLength = 4;
    while (
      position + matchLength < input.length - 5
      && input[match + matchLength] === input[position + matchLength]
    ) {
      matchLength += 1;
    }
    const literalLength = position - anchor;
    const encodedMatchLength = matchLength - 4;
    output.push(
      Math.min(literalLength, 15) << 4
      | Math.min(encodedMatchLength, 15),
    );
    if (literalLength >= 15) writeLength(literalLength - 15);
    output.push(...input.subarray(anchor, position));
    const distance = position - match;
    output.push(distance & 255, distance >>> 8);
    if (encodedMatchLength >= 15) writeLength(encodedMatchLength - 15);
    position += matchLength;
    anchor = position;
  }
  const remaining = input.length - anchor;
  output.push(Math.min(remaining, 15) << 4);
  if (remaining >= 15) writeLength(remaining - 15);
  output.push(...input.subarray(anchor));
  return Uint8Array.from(output);
}

async function sendHudFrame() {
  if (state.hudTextMode) {
    // Lightweight mode: let firmware LVGL render the text. Saves the 105 KB
    // bitmap transfer but depends on firmware fonts covering Korean.
    const page = state.hudPages[state.hudPageIndex] || '';
    const text = `${page}\n\n${state.hudPageIndex + 1}/${state.hudPages.length}`;
    try {
      await gm.display.updateText({
        id: 1,
        x: 8,
        y: 8,
        width: HUD_WIDTH - 16,
        height: HUD_HEIGHT - 16,
        border: 1,
        radius: 8,
        text,
      });
    } catch (error) {
      setNotice(`HUD 전송 실패: ${error.message}`, 'error');
    }
    return;
  }
  const context = ui.hudCanvas.getContext('2d', { alpha: false });
  const { data } = context.getImageData(0, 0, HUD_WIDTH, HUD_HEIGHT);
  const { bytes, stride } = packGray4(data);
  const tileRows = Math.max(1, Math.floor(HUD_MAX_TILE_BYTES / stride));
  const tiles = [];
  for (let y = 0; y < HUD_HEIGHT; y += tileRows) {
    const height = Math.min(tileRows, HUD_HEIGHT - y);
    const slice = bytes.slice(y * stride, (y + height) * stride);
    tiles.push({ y, height, bytes: slice, compressed: compressLz4(slice) });
  }
  const compressedTotal = tiles.reduce((sum, tile) => sum + tile.compressed.length, 0);
  try {
    if (compressedTotal + 14 * tiles.length < bytes.length + 10) {
      const frameId = (state.frameId += 1);
      await gm.display.beginFrame({ frameId, tileCount: tiles.length });
      for (let index = 0; index < tiles.length; index += 1) {
        await gm.display.updateFrameImageLz4({
          frameId,
          tileIndex: index,
          x: 0,
          y: tiles[index].y,
          width: HUD_WIDTH,
          height: tiles[index].height,
          stride,
          decodedSize: tiles[index].bytes.length,
          dataBase64: toBase64(tiles[index].compressed),
        });
      }
    } else {
      await gm.display.updateImage({
        x: 0,
        y: 0,
        width: HUD_WIDTH,
        height: HUD_HEIGHT,
        stride,
        dataBase64: toBase64(bytes),
      });
    }
  } catch (error) {
    setNotice(`HUD 전송 실패: ${error.message}`, 'error');
  }
}

function renderHud() {
  ui.hudPageLabel.textContent = `${state.hudPageIndex + 1}/${state.hudPages.length}`;
  drawHudCard();
  void sendHudFrame();
  renderControls();
}

function showNextPage() {
  state.autoTurnSuspended = true;
  if (state.hudPageIndex >= state.hudPages.length - 1) return;
  state.hudPageIndex += 1;
  renderHud();
}

function showPrevPage() {
  state.autoTurnSuspended = true;
  if (state.hudPageIndex <= 0) return;
  state.hudPageIndex -= 1;
  renderHud();
}

// ---------------------------------------------------------------------------
// Settings and session
// ---------------------------------------------------------------------------

async function loadSettings() {
  try {
    const [url, token, session, tts, hudText, fast, autoTurn, history] = await Promise.all([
      gm.storage.get(STORAGE_KEYS.bridgeUrl),
      gm.storage.get(STORAGE_KEYS.bridgeToken),
      gm.storage.get(STORAGE_KEYS.sessionId),
      gm.storage.get(STORAGE_KEYS.tts),
      gm.storage.get(STORAGE_KEYS.hudTextMode),
      gm.storage.get(STORAGE_KEYS.fastMode),
      gm.storage.get(STORAGE_KEYS.autoTurn),
      gm.storage.get(STORAGE_KEYS.history),
    ]);
    if (typeof url.value === 'string' && url.value.trim()) state.bridgeUrl = url.value.trim();
    if (typeof token.value === 'string') state.bridgeToken = token.value;
    if (typeof session.value === 'string' && session.value.trim()) state.sessionId = session.value.trim();
    state.ttsEnabled = tts.value === true;
    state.hudTextMode = hudText.value === true;
    state.fastMode = fast.value === true;
    state.autoTurn = autoTurn.value !== false;
    if (Array.isArray(history.value)) state.history = history.value.slice(0, HISTORY_LIMIT);
  } catch { /* storage is optional; defaults stay */ }
  ui.bridgeUrl.value = state.bridgeUrl;
  ui.bridgeToken.value = state.bridgeToken;
  ui.ttsToggle.checked = state.ttsEnabled;
  ui.hudTextMode.checked = state.hudTextMode;
  ui.fastMode.checked = state.fastMode;
  ui.ttsAutoturn.checked = state.autoTurn;
}

async function saveSettings() {
  state.bridgeUrl = ui.bridgeUrl.value.trim().replace(/\/+$/, '') || DEFAULT_BRIDGE_URL;
  state.bridgeToken = ui.bridgeToken.value.trim();
  ui.bridgeUrl.value = state.bridgeUrl;
  try {
    await Promise.all([
      gm.storage.set(STORAGE_KEYS.bridgeUrl, state.bridgeUrl),
      gm.storage.set(STORAGE_KEYS.bridgeToken, state.bridgeToken),
    ]);
    setNotice('브리지 설정을 저장했습니다.', 'success');
  } catch (error) {
    setNotice(`설정 저장 실패: ${error.message}`, 'error');
  }
}

async function resetSession() {
  try {
    await apiFetch('/api/session/reset', { method: 'POST' });
    state.sessionId = null;
    state.history = [];
    void gm.storage.remove(STORAGE_KEYS.sessionId).catch(() => {});
    void gm.storage.remove(STORAGE_KEYS.history).catch(() => {});
    ui.chatLog.replaceChildren();
    setNotice('세션을 리셋했습니다. 다음 질문부터 새 세션이 시작됩니다.', 'success');
  } catch (error) {
    setNotice(error.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

function bindEvents() {
  ui.chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = ui.chatInput.value.trim();
    if (!text) return;
    ui.chatInput.value = '';
    void askQuestion(text);
  });
  ui.record.addEventListener('click', () => void toggleRecording());
  ui.saveSettings.addEventListener('click', () => void saveSettings());
  ui.resetSession.addEventListener('click', () => void resetSession());
  ui.replayTts.addEventListener('click', () => {
    if (state.lastTtsUrl) playTts(state.lastTtsUrl);
  });
  ui.ttsToggle.addEventListener('change', () => {
    state.ttsEnabled = ui.ttsToggle.checked;
    void gm.storage.set(STORAGE_KEYS.tts, state.ttsEnabled).catch(() => {});
  });
  ui.hudTextMode.addEventListener('change', () => {
    state.hudTextMode = ui.hudTextMode.checked;
    void gm.storage.set(STORAGE_KEYS.hudTextMode, state.hudTextMode).catch(() => {});
    renderHud();
  });
  ui.prevPage.addEventListener('click', showPrevPage);
  ui.nextPage.addEventListener('click', showNextPage);

  // TTS auto page-turn: follow audio progress across HUD pages.
  ui.audio.addEventListener('timeupdate', () => {
    if (!state.autoTurn || state.autoTurnSuspended) return;
    const { currentTime, duration } = ui.audio;
    if (!Number.isFinite(duration) || duration <= 0 || state.hudPages.length <= 1) return;
    const target = Math.min(
      state.hudPages.length - 1,
      Math.floor((currentTime / duration) * state.hudPages.length),
    );
    if (target !== state.hudPageIndex) {
      state.hudPageIndex = target;
      renderHud();
    }
  });

  ui.quickBriefing.addEventListener('click', () => {
    void askQuestion('오늘 브리핑: Omi 최근 액션아이템, 오늘 핵심 할 일, 주요 메모를 안경 HUD 1~2장 분량으로 요약해줘.');
  });
  ui.quickMemo.addEventListener('click', () => {
    if (state.recording) {
      state.pendingQuickAction = 'memo';
      void toggleRecording();
      return;
    }
    const text = ui.chatInput.value.trim();
    if (!text) {
      setNotice('메모 내용을 입력한 뒤 누르세요.', 'error');
      return;
    }
    ui.chatInput.value = '';
    state.pendingQuickAction = 'memo';
    void askQuestion(`빠른 메모 저장: ${text}를 Hindsight/Obsidian 인박스 메모로 저장해줘.`);
  });
  ui.hudClear.addEventListener('click', () => {
    state.hudPages = [''];
    state.hudQuestion = '';
    state.hudSourceText = null;
    state.hudStatusCard = null;
    state.hudPageIndex = 0;
    renderHud();
  });

  ui.fastMode.addEventListener('change', () => {
    state.fastMode = ui.fastMode.checked;
    void gm.storage.set(STORAGE_KEYS.fastMode, state.fastMode).catch(() => {});
  });
  ui.ttsAutoturn.addEventListener('change', () => {
    state.autoTurn = ui.ttsAutoturn.checked;
    void gm.storage.set(STORAGE_KEYS.autoTurn, state.autoTurn).catch(() => {});
  });

  gm.device.onButton((event) => {
    const action = buttonAction(event.action);
    if (action === 'single') {
      // Debounce: wait briefly so a following double/long tap can cancel it.
      // Suspend auto-turn now so a timeupdate cannot turn the page mid-debounce.
      state.autoTurnSuspended = true;
      window.clearTimeout(singleTapTimer);
      singleTapTimer = window.setTimeout(showNextPage, 260);
    } else if (action === 'double' || action === 'long' || action === 'veryLong') {
      window.clearTimeout(singleTapTimer);
      void toggleRecording();
    }
  });
  gm.device.onGesture((event) => {
    if (!event.active) return;
    const name = gestureName(event.gesture);
    if (name === 'right' || name === 'headRaise') showNextPage();
    else if (name === 'left' || name === 'headLower') showPrevPage();
  });
  gm.device.onConnection((event) => {
    const wasConnected = state.deviceConnected;
    state.deviceConnected = event.connected === true;
    // Reconnect: resend the last HUD card so the glasses never stay blank.
    if (event.connected && !wasConnected) renderHud();
    renderConnection();
  });

  window.addEventListener('pagehide', () => {
    state.closed = true;
    if (state.recording) void state.recording.stop().catch(() => {});
    gm.close();
  });
}

async function initialize() {
  bindEvents();
  try {
    await gm.ready();
    const capabilities = await gm.runtime.getCapabilities();
    state.audioAvailable = Boolean(
      capabilities.audio?.transport === 'message-port',
    );
    await loadSettings();
    renderHistory();
    try {
      const info = await gm.device.getInfo();
      state.deviceConnected = Boolean(info.connected);
      if (String(info.transport ?? '').toLowerCase() === 'studio') {
        state.browserPreview = true;
        state.deviceConnected = true;
      }
    } catch { /* device.info is optional */ }
    try {
      await gm.device.subscribeEvents(['button', 'imuGesture', 'connection']);
    } catch { /* device.events is optional; phone buttons still work */ }
    renderHud();
    renderConnection();
  } catch (error) {
    setNotice(`${error.code || 'ERROR'}: ${error.message}. 호스트와 권한을 확인한 뒤 새로고침하세요.`, 'error');
  }
  renderControls();
}

void initialize();