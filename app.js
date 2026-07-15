/* =====================================================================
   Relay — real-time voice assistant
   Pipeline: VAD-ish speech capture -> STT -> reasoning engine -> TTS
   Fallback: natural filler lines fill any gap over ~600ms so the user
   is never left with dead air, and a hard cap always resolves with an
   in-voice, in-character answer instead of an error.
   ===================================================================== */

AOS.init({ once: true, duration: 600, easing: 'ease-out-cubic' });

/* ---------------------------------------------------------------------
   1. DOM refs
   --------------------------------------------------------------------- */
const el = {
  micBtn: document.getElementById('micBtn'),
  micIcon: document.getElementById('micIcon'),
  orb: document.getElementById('micBtn'),
  orbCanvas: document.getElementById('orbCanvas'),
  orbHint: document.getElementById('orbHint'),
  statusDot: document.getElementById('statusDot'),
  statusLabel: document.getElementById('statusLabel'),
  latencyReadout: document.getElementById('latencyReadout'),
  transcript: document.getElementById('transcript'),
  transcriptEmpty: document.getElementById('transcriptEmpty'),
  liveCaption: document.getElementById('liveCaption'),
  engineBadge: document.getElementById('engineBadge'),

  settingsBtn: document.getElementById('settingsBtn'),
  settingsClose: document.getElementById('settingsClose'),
  settingsDrawer: document.getElementById('settingsDrawer'),
  settingsOverlay: document.getElementById('settingsOverlay'),
  engineToggles: document.querySelectorAll('[data-engine]'),
  onlineFields: document.getElementById('onlineFields'),
  apiEndpoint: document.getElementById('apiEndpoint'),
  apiKey: document.getElementById('apiKey'),
  voiceSelect: document.getElementById('voiceSelect'),
  rateSlider: document.getElementById('rateSlider'),
  rateValue: document.getElementById('rateValue'),
  clearChat: document.getElementById('clearChat'),

  unsupportedBanner: document.getElementById('unsupportedBanner'),
  unsupportedClose: document.getElementById('unsupportedClose'),
};

/* ---------------------------------------------------------------------
   2. App state (in-memory only — never persisted to disk/localStorage)
   --------------------------------------------------------------------- */
const state = {
  engine: 'offline',        // 'offline' | 'online'
  apiEndpoint: '',
  apiKey: '',
  rate: 1.0,
  voice: null,
  listening: false,
  speaking: false,
  lastUserTurnCount: 0,
};

/* =====================================================================
   3. Orb visualizer — real mic energy drawn as radial bars
   ===================================================================== */
class OrbVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.bars = 40;
    this.energy = new Array(this.bars).fill(0.08);
    this.mode = 'idle'; // idle | listening | thinking | speaking
    this._raf = null;
    this._tick = this._tick.bind(this);
    this._tick();
  }

  setMode(mode) { this.mode = mode; }

  feed(freqData) {
    // downsample analyser data into `bars` smoothed values
    const step = Math.floor(freqData.length / this.bars) || 1;
    for (let i = 0; i < this.bars; i++) {
      const v = freqData[i * step] / 255;
      this.energy[i] = this.energy[i] * 0.6 + v * 0.4;
    }
  }

  _tick() {
    const { ctx, canvas, bars } = this;
    const w = canvas.width, h = canvas.height;
    const cx = w / 2, cy = h / 2;
    const baseR = 58;
    ctx.clearRect(0, 0, w, h);

    let color = '#E8A33D';
    if (this.mode === 'thinking') color = '#4FD1C5';
    if (this.mode === 'speaking') color = '#E2725B';

    for (let i = 0; i < bars; i++) {
      const angle = (i / bars) * Math.PI * 2;
      let amp = this.energy[i];

      // idle/thinking get a gentle synthetic breathing motion so the
      // orb never looks dead even with no mic energy
      if (this.mode === 'idle') amp = 0.06 + 0.02 * Math.sin(Date.now() / 900 + i);
      if (this.mode === 'thinking') amp = 0.12 + 0.10 * Math.sin(Date.now() / 220 + i * 0.6);
      if (this.mode === 'speaking' && amp < 0.1) amp = 0.1 + 0.08 * Math.sin(Date.now() / 160 + i);

      const len = 10 + amp * 46;
      const x1 = cx + Math.cos(angle) * baseR;
      const y1 = cy + Math.sin(angle) * baseR;
      const x2 = cx + Math.cos(angle) * (baseR + len);
      const y2 = cy + Math.sin(angle) * (baseR + len);

      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.35 + amp * 0.65;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    this._raf = requestAnimationFrame(this._tick);
  }
}

const orb = new OrbVisualizer(el.orbCanvas);

/* ---------------------------------------------------------------------
   Mic energy feed (purely for visualization; STT uses the separate
   SpeechRecognition API below, which is the practical browser-native
   path — see README for the offline/online tradeoff this implies).
   --------------------------------------------------------------------- */
let audioCtx = null, analyser = null, micStream = null;

async function connectMicVisualizer() {
  if (micStream) return;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioCtx.createMediaStreamSource(micStream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 128;
    source.connect(analyser);
    pumpAnalyser();
  } catch (err) {
    console.warn('Mic visualizer unavailable:', err.message);
  }
}

function pumpAnalyser() {
  if (!analyser) return;
  const data = new Uint8Array(analyser.frequencyBinCount);
  function loop() {
    if (!analyser) return;
    analyser.getByteFrequencyData(data);
    if (state.listening) orb.feed(data);
    requestAnimationFrame(loop);
  }
  loop();
}

/* =====================================================================
   4. Speech recognition (STT) wrapper
   ===================================================================== */
const SpeechRecognitionImpl = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer = null;
let recognitionSupported = !!SpeechRecognitionImpl;

function buildRecognizer() {
  const r = new SpeechRecognitionImpl();
  r.continuous = false;
  r.interimResults = true;
  r.lang = 'en-US';
  return r;
}

/* =====================================================================
   5. Speech synthesis (TTS) — single queue so fillers and the real
   answer never overlap or clip each other.
   ===================================================================== */
const ttsQueue = [];
let ttsSpeaking = false;

function populateVoices() {
  const voices = speechSynthesis.getVoices().filter(v => v.lang.startsWith('en'));
  el.voiceSelect.innerHTML = '';
  (voices.length ? voices : speechSynthesis.getVoices()).forEach((v, i) => {
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = `${v.name} (${v.lang})`;
    el.voiceSelect.appendChild(opt);
  });
  state.voice = (voices[0] || speechSynthesis.getVoices()[0]) || null;
}
speechSynthesis.onvoiceschanged = populateVoices;
populateVoices();

el.voiceSelect.addEventListener('change', () => {
  const voices = speechSynthesis.getVoices().filter(v => v.lang.startsWith('en'));
  state.voice = voices[el.voiceSelect.value] || null;
});

function speak(text, { tag = 'answer' } = {}) {
  return new Promise((resolve) => {
    ttsQueue.push({ text, tag, resolve });
    pumpTtsQueue();
  });
}

function pumpTtsQueue() {
  if (ttsSpeaking || ttsQueue.length === 0) return;
  ttsSpeaking = true;
  state.speaking = true;
  setStatus('speaking', 'Speaking…');
  orb.setMode('speaking');

  const { text, tag, resolve } = ttsQueue.shift();
  el.liveCaption.textContent = text;

  const utter = new SpeechSynthesisUtterance(text);
  if (state.voice) utter.voice = state.voice;
  utter.rate = state.rate;
  utter.onend = utter.onerror = () => {
    ttsSpeaking = false;
    state.speaking = false;
    if (ttsQueue.length === 0) {
      el.liveCaption.textContent = '';
      setStatus('idle', 'Idle — tap to talk');
      orb.setMode('idle');
    }
    resolve();
    pumpTtsQueue();
  };
  speechSynthesis.speak(utter);
}

function stopAllSpeech() {
  ttsQueue.length = 0;
  speechSynthesis.cancel();
  ttsSpeaking = false;
  state.speaking = false;
}

/* =====================================================================
   6. Reasoning engines
   ===================================================================== */

/* ---- 6a. Offline / local engine — deterministic, zero network ---- */
const LocalBrain = {
  name: 'offline',
  rules: [
    { test: /\b(hi|hello|hey)\b/i, reply: () => pick([
      "Hey there — what can I help with?",
      "Hi! I'm listening.",
      "Hello — go ahead, I'm ready.",
    ])},
    { test: /\b(your name|who are you)\b/i, reply: () =>
      "I'm Relay, a voice assistant built to answer with as little delay as possible." },
    { test: /\bwhat (can|do) you do\b/i, reply: () =>
      "I listen, think, and answer out loud — and if something takes a moment, I'll say so instead of going quiet." },
    { test: /\btime\b/i, reply: () =>
      `Right now it's ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` },
    { test: /\bdate|today\b/i, reply: () =>
      `Today is ${new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}.` },
    { test: /\bjoke\b/i, reply: () => pick([
      "Why did the microphone apply for a job? It really wanted to be heard.",
      "I tried to think of a joke about latency, but it took too long.",
    ])},
    { test: /\bthank/i, reply: () => "Anytime." },
    { test: /\bbye|goodbye|stop\b/i, reply: () => "Talk soon." },
  ],
  async respond(userText, { onFirstToken } = {}) {
    // Local engine is effectively instant — but we still route it
    // through the same timing hooks the online engine uses, so the
    // fallback layer above never has to know which engine is active.
    if (onFirstToken) onFirstToken();
    const rule = this.rules.find(r => r.test.test(userText));
    if (rule) return rule.reply();
    return "I don't have a local answer for that one yet — try switching to the online engine in settings for open-ended questions, or ask me something like the time, a joke, or what I can do.";
  }
};

/* ---- 6b. Online engine — user-supplied endpoint + key ---- */
const RemoteBrain = {
  name: 'online',
  async respond(userText, { onFirstToken, signal } = {}) {
    if (!state.apiEndpoint || !state.apiKey) {
      throw new Error('missing-config');
    }
    const res = await fetch(state.apiEndpoint, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${state.apiKey}`,
      },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: 'You are Relay, a concise, friendly voice assistant. Keep replies to 1-3 short sentences, since they will be read aloud.' },
          { role: 'user', content: userText },
        ],
        max_tokens: 200,
      }),
    });
    if (!res.ok) throw new Error(`http-${res.status}`);
    const data = await res.json();
    if (onFirstToken) onFirstToken();
    // Best-effort extraction across common response shapes
    const text =
      data?.content?.[0]?.text ||
      data?.choices?.[0]?.message?.content ||
      data?.output_text;
    if (!text) throw new Error('unparseable-response');
    return text;
  }
};

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

/* =====================================================================
   7. Fallback engagement layer
   Speaks a natural check-in if the primary answer isn't ready yet,
   and always resolves to an in-character line rather than an error.
   ===================================================================== */
const FIRST_FILLER_MS = 600;
const SECOND_FILLER_MS = 2200;
const HARD_CAP_MS = 6000;

const fillersEarly = [
  "Mm, let me think about that for a sec.",
  "Good question — one moment.",
  "Let me pull that together.",
  "Okay, thinking...",
];
const fillersLate = [
  "Still with you — almost there.",
  "Just double-checking the details.",
  "Nearly got it, hang tight.",
  "A little more to go on this one.",
];

async function getAnswerWithFallback(userText) {
  const engine = state.engine === 'online' ? RemoteBrain : LocalBrain;
  const controller = new AbortController();

  let firstFillerTimer, secondFillerTimer, hardCapTimer;
  let resolved = false;

  const cleanupTimers = () => {
    clearTimeout(firstFillerTimer);
    clearTimeout(secondFillerTimer);
    clearTimeout(hardCapTimer);
  };

  const timedFillers = new Promise((resolveFiller) => {
    firstFillerTimer = setTimeout(() => {
      if (resolved) return;
      setStatus('thinking', 'Thinking…');
      orb.setMode('thinking');
      const line = pick(fillersEarly);
      addMessage('filler', line);
      speak(line, { tag: 'filler' });
    }, FIRST_FILLER_MS);

    secondFillerTimer = setTimeout(() => {
      if (resolved) return;
      const line = pick(fillersLate);
      addMessage('filler', line);
      speak(line, { tag: 'filler' });
    }, SECOND_FILLER_MS);

    hardCapTimer = setTimeout(() => {
      if (resolved) return;
      controller.abort();
      resolveFiller({ timedOut: true });
    }, HARD_CAP_MS);
  });

  const primary = (async () => {
    try {
      const text = await engine.respond(userText, {
        onFirstToken: () => { resolved = true; cleanupTimers(); },
        signal: controller.signal,
      });
      resolved = true;
      cleanupTimers();
      return { text, engineUsed: engine.name };
    } catch (err) {
      resolved = true;
      cleanupTimers();
      // Graceful degrade: never surface the raw error. If the online
      // engine failed for any reason, fall back to the offline brain
      // and keep the reply conversational.
      if (engine.name === 'online') {
        const fallbackText = await LocalBrain.respond(userText);
        return {
          text: `${fallbackText} (I couldn't reach the online engine just now, so that's my best on-device answer.)`,
          engineUsed: 'offline-fallback',
        };
      }
      return { text: "Let's come back to that — could you rephrase what you need?", engineUsed: 'offline' };
    }
  })();

  const winner = await Promise.race([primary, timedFillers]);
  if (winner && winner.timedOut) {
    // hard cap hit before primary resolved — wait for primary's own
    // graceful fallback resolution rather than inventing a new error
    return primary;
  }
  return winner;
}

/* =====================================================================
   8. Conversation controller
   ===================================================================== */
function setStatus(kind, label) {
  el.statusDot.className = 'relay-status-dot ' + (kind === 'idle' ? '' : kind);
  el.statusLabel.textContent = label;
  el.orb.classList.remove('listening', 'thinking', 'speaking');
  if (kind !== 'idle') el.orb.classList.add(kind);
}

function setLatency(ms) {
  el.latencyReadout.textContent = `${ms} ms`;
  el.latencyReadout.classList.remove('good', 'warn');
  el.latencyReadout.classList.add(ms <= 2000 ? 'good' : 'warn');
}

function addMessage(role, text) {
  el.transcriptEmpty.style.display = 'none';
  const bubble = document.createElement('div');
  bubble.className = 'relay-msg relay-msg--' + role;
  const p = document.createElement('span');
  p.textContent = text;
  bubble.appendChild(p);
  const meta = document.createElement('span');
  meta.className = 'relay-msg__meta';
  meta.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  bubble.appendChild(meta);
  el.transcript.appendChild(bubble);
  el.transcript.scrollTop = el.transcript.scrollHeight;
  return bubble;
}

async function handleUserUtterance(userText) {
  addMessage('user', userText);
  const t0 = performance.now();

  const { text: answer } = await getAnswerWithFallback(userText);

  const t1 = performance.now();
  setLatency(Math.round(t1 - t0));

  addMessage('assistant', answer);
  await speak(answer, { tag: 'answer' });
}

/* ---------------------------------------------------------------------
   9. Mic button + recognition lifecycle
   --------------------------------------------------------------------- */
async function startListening() {
  if (!recognitionSupported) {
    el.unsupportedBanner.hidden = false;
    return;
  }
  stopAllSpeech();
  await connectMicVisualizer();

  recognizer = buildRecognizer();
  state.listening = true;
  el.orb.setAttribute('aria-pressed', 'true');
  el.orbHint.textContent = 'Listening — tap again to stop';
  setStatus('listening', 'Listening…');
  orb.setMode('listening');

  recognizer.onresult = (event) => {
    let interim = '';
    let final = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const transcriptChunk = event.results[i][0].transcript;
      if (event.results[i].isFinal) final += transcriptChunk;
      else interim += transcriptChunk;
    }
    el.liveCaption.textContent = interim || final;
    if (final.trim()) {
      stopListening();
      handleUserUtterance(final.trim());
    }
  };

  recognizer.onerror = (e) => {
    if (e.error === 'no-speech' || e.error === 'aborted') { stopListening(); return; }
    stopListening();
    addMessage('filler', "I didn't quite catch that — mind trying again?");
  };

  recognizer.onend = () => { if (state.listening) stopListening(); };

  recognizer.start();
}

function stopListening() {
  state.listening = false;
  el.orb.setAttribute('aria-pressed', 'false');
  el.orbHint.textContent = 'Tap the orb, then just talk';
  if (recognizer) { try { recognizer.stop(); } catch (_) {} }
  if (!state.speaking) { setStatus('idle', 'Idle — tap to talk'); orb.setMode('idle'); }
}

el.micBtn.addEventListener('click', () => {
  if (state.listening) stopListening();
  else startListening();
});

/* =====================================================================
   10. Settings drawer wiring
   ===================================================================== */
function openDrawer() {
  el.settingsDrawer.hidden = false;
  el.settingsOverlay.hidden = false;
}
function closeDrawer() {
  el.settingsDrawer.hidden = true;
  el.settingsOverlay.hidden = true;
}
el.settingsBtn.addEventListener('click', openDrawer);
el.settingsClose.addEventListener('click', closeDrawer);
el.settingsOverlay.addEventListener('click', closeDrawer);

el.engineToggles.forEach(btn => {
  btn.addEventListener('click', () => {
    state.engine = btn.dataset.engine;
    el.engineToggles.forEach(b => b.classList.toggle('relay-toggle--active', b === btn));
    el.onlineFields.hidden = state.engine !== 'online';
    el.engineBadge.className = 'relay-pill ' + (state.engine === 'online' ? 'relay-pill--online' : 'relay-pill--offline');
    el.engineBadge.innerHTML = state.engine === 'online'
      ? '<i class="fa-solid fa-cloud"></i> Online engine'
      : '<i class="fa-solid fa-tower-broadcast"></i> Offline engine';
  });
});

el.apiEndpoint.addEventListener('input', () => state.apiEndpoint = el.apiEndpoint.value.trim());
el.apiKey.addEventListener('input', () => state.apiKey = el.apiKey.value.trim());

el.rateSlider.addEventListener('input', () => {
  state.rate = parseFloat(el.rateSlider.value);
  el.rateValue.textContent = `${state.rate.toFixed(2)}x`;
});

el.clearChat.addEventListener('click', () => {
  el.transcript.querySelectorAll('.relay-msg').forEach(n => n.remove());
  el.transcriptEmpty.style.display = '';
  el.latencyReadout.textContent = '— ms';
  el.latencyReadout.classList.remove('good', 'warn');
});

el.unsupportedClose.addEventListener('click', () => el.unsupportedBanner.hidden = true);

/* ---------------------------------------------------------------------
   Initial support check
   --------------------------------------------------------------------- */
if (!recognitionSupported) {
  el.unsupportedBanner.hidden = false;
  el.orbHint.textContent = 'Voice input unsupported in this browser';
}
