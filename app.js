const { supabaseUrl, supabaseAnonKey } = window.QUIZ_CONFIG || {};
const sb = (supabaseUrl && supabaseAnonKey && !supabaseUrl.includes('YOUR_PROJECT_REF'))
  ? window.supabase.createClient(supabaseUrl, supabaseAnonKey)
  : null;

const SESSION_STORAGE_KEY = 'pictureQuizSession';
let currentRole = null;
let activeRoomCode = null;
let myPlayerId = null;

let roomState = null;
let playersState = [];
let realtimeChannel = null;
const soundAudio = {};

let activeGridSize = 4;
let activeRevealSpeedMs = 2000;
let revealTimer = null;
let lastRenderedQuestionKey = '';
let lastPlayerQuestionKey = '';
let lastBuzzedId = null;
let noResponsePromptedKey = '';
let tvSoundEnabled = false;
let audioContext = null;
const soundBuffers = {};
const soundBufferPromises = {};
const soundTypes = ['horn', 'bell', 'boing', 'laser'];

let setupRounds = [
  { type: 'fastest', images: 2 },
  { type: 'speed', images: 2 },
  { type: 'fastest', images: 2 }
];

function requireSupabase() {
  if (!sb) {
    alert('Add your Supabase URL and anon key to config.js first.');
    return false;
  }
  return true;
}

function getSavedSession() {
  const value = sessionStorage.getItem(SESSION_STORAGE_KEY);
  if (!value) return null;
  try {
    const saved = JSON.parse(value);
    return saved && ['master', 'player', 'tv'].includes(saved.role)
      && typeof saved.roomCode === 'string' && saved.roomCode.trim()
      ? saved
      : null;
  } catch (error) {
    console.warn('Could not restore the saved quiz session.', error);
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    return null;
  }
}

function saveSession(role, roomCode, playerName = '', playerId = '') {
  sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
    role,
    roomCode,
    playerName,
    playerId
  }));
}

function getQuestionKey(room) {
  return `${room.current_round}-${room.current_question}-${room.reset_count || 0}`;
}

function getRoundConfig(room, roundNum = room.current_round) {
  const rounds = Array.isArray(room.rounds) ? room.rounds : [];
  const entry = rounds[roundNum - 1];
  if (!entry) return { type: 'fastest', images: 2 };
  if (typeof entry === 'string') return { type: entry, images: 2 };
  return { type: entry.type || 'fastest', images: Number(entry.images) || 2 };
}

function getAudioContext() {
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) return null;
  if (!audioContext) audioContext = new AudioContextConstructor();
  return audioContext;
}

function loadSoundBuffer(sound) {
  if (soundBuffers[sound]) return Promise.resolve(soundBuffers[sound]);
  if (!soundBufferPromises[sound]) {
    soundBufferPromises[sound] = fetch(`./sounds/${sound}.wav`)
      .then(response => {
        if (!response.ok) throw new Error(`Could not load ${sound} sound (${response.status}).`);
        return response.arrayBuffer();
      })
      .then(data => audioContext.decodeAudioData(data))
      .then(buffer => {
        soundBuffers[sound] = buffer;
        return buffer;
      })
      .finally(() => {
        delete soundBufferPromises[sound];
      });
  }
  return soundBufferPromises[sound];
}

function playSoundBuffer(soundBuffer) {
  const source = audioContext.createBufferSource();
  source.buffer = soundBuffer;
  source.connect(audioContext.destination);
  source.start();
}

function playSound(type) {
  const sound = soundTypes.includes(type) ? type : 'laser';
  if (currentRole === 'tv' && !tvSoundEnabled) return;

  if (currentRole === 'tv' && audioContext) {
    loadSoundBuffer(sound).then(playSoundBuffer).catch(error => {
      console.error('Could not load TV sound.', error);
    });
    return;
  }

  let audio = soundAudio[sound];
  if (!audio) {
    audio = new Audio(`./sounds/${sound}.wav`);
    audio.preload = 'auto';
    soundAudio[sound] = audio;
  }

  audio.currentTime = 0;
  const playback = audio.play();
  if (playback) playback.catch(error => {
    console.error('Could not play sound.', error);
    alert('Could not play sound. Check your device audio settings.');
  });
}

async function enableTVSound() {
  const button = document.getElementById('tv-sound-btn');
  try {
    const context = getAudioContext();
    if (!context) {
      tvSoundEnabled = true;
      button.innerText = '🔊 TV Sound On — tap to test';
      playSound('bell');
      return;
    }

    await context.resume();
    if (context.state !== 'running') throw new Error('The audio context did not start.');

    const silentSource = context.createBufferSource();
    silentSource.buffer = context.createBuffer(1, 1, context.sampleRate);
    silentSource.connect(context.destination);
    silentSource.start();

    const bell = await loadSoundBuffer('bell');
    tvSoundEnabled = true;
    button.innerText = '🔊 TV Sound On — tap to test';
    playSoundBuffer(bell);
    soundTypes.filter(sound => sound !== 'bell').forEach(sound => {
      loadSoundBuffer(sound).catch(error => console.error('Could not preload TV sound.', error));
    });
  } catch (error) {
    console.error('Could not enable TV sound.', error);
    button.innerText = '🔊 Enable TV Sound';
    alert('Could not enable TV sound. Check your device audio settings and try again.');
  }
}

window.onload = async () => {
  const params = new URLSearchParams(window.location.search);
  const requestedRole = params.get('role');
  const saved = getSavedSession();
  const role = ['master', 'player', 'tv'].includes(requestedRole) ? requestedRole : saved?.role;
  if (role) {
    selectRole(role);
    initSetupRounds();

    const savedForRole = saved?.role === role ? saved : null;
    const room = (params.get('room') || savedForRole?.roomCode || '').toUpperCase();
    if (role === 'master') {
      document.getElementById('master-room-input').value = room;
      if (room) await connectMaster();
    } else if (role === 'tv') {
      document.getElementById('tv-room-input').value = room;
      if (room) await connectTV();
    } else {
      document.getElementById('player-room-input').value = room;
      if (savedForRole && savedForRole.roomCode === room) {
        document.getElementById('player-name-input').value = savedForRole.playerName || '';
        if (savedForRole.playerName) await joinGame();
      }
    }
  } else {
    initSetupRounds();
  }
};

function selectRole(role) {
  currentRole = role;
  document.getElementById('role-picker').classList.add('hidden');
  document.getElementById(role + '-view').classList.remove('hidden');
}

async function subscribeToRoom(code) {
  if (!requireSupabase()) return;
  activeRoomCode = code;
  if (realtimeChannel) {
    await sb.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }

  await refreshRoomAndPlayers();

  realtimeChannel = sb
    .channel(`quiz-${code}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'quiz_rooms', filter: `room_code=eq.${code}` }, async () => {
      await refreshRoomAndPlayers();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'quiz_players', filter: `room_code=eq.${code}` }, async () => {
      await refreshRoomAndPlayers();
    })
    .subscribe();
}

async function refreshRoomAndPlayers() {
  if (!sb || !activeRoomCode) return;
  const [{ data: room }, { data: players }] = await Promise.all([
    sb.from('quiz_rooms').select('*').eq('room_code', activeRoomCode).single(),
    sb.from('quiz_players').select('*').eq('room_code', activeRoomCode).order('joined_at', { ascending: true })
  ]);
  if (room) roomState = room;
  if (players) playersState = players;
  renderAll();
}

async function updateRoom(patch) {
  if (!sb || !activeRoomCode) return;
  const { error } = await sb
    .from('quiz_rooms')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('room_code', activeRoomCode);
  if (error) console.error(error);
  await refreshRoomAndPlayers();
}

async function updatePlayer(playerId, patch) {
  if (!sb || !activeRoomCode) return;
  const { error } = await sb
    .from('quiz_players')
    .update(patch)
    .eq('id', playerId)
    .eq('room_code', activeRoomCode);
  if (error) console.error(error);
  await refreshRoomAndPlayers();
}

/* --- MODAL HELPERS --- */
function openModal(title, body, confirmLabel, onConfirm, cancelLabel = 'Cancel', onCancel = closeModal) {
  document.getElementById('modal-title').innerText = title;
  document.getElementById('modal-body').innerText = body;
  const cancelBtn = document.getElementById('modal-cancel-btn');
  cancelBtn.innerText = cancelLabel;
  cancelBtn.onclick = () => { closeModal(); onCancel(); };
  const btn = document.getElementById('modal-confirm-btn');
  btn.innerText = confirmLabel;
  btn.onclick = () => { closeModal(); onConfirm(); };
  document.getElementById('master-modal').classList.remove('hidden');
}
function closeModal() {
  document.getElementById('master-modal').classList.add('hidden');
}

function showNoResponseModal(questionKey) {
  if (noResponsePromptedKey === questionKey || !roomState || roomState.round_exhausted) return;
  noResponsePromptedKey = questionKey;
  const roundCfg = getRoundConfig(roomState);
  const canAdvance = roomState.current_question < roundCfg.images;

  openModal(
    'No Responses Given',
    canAdvance
      ? `The reveal finished for Round ${roomState.current_round}, Q${roomState.current_question} with no answers or buzzes. Try again or move on?`
      : `The reveal finished for the final picture of Round ${roomState.current_round}. Try again or finish the round?`,
    canAdvance ? 'Move On' : 'End Round',
    () => canAdvance ? resetQuestionState(true) : finishRound(),
    'Try Again',
    () => resetQuestionState(false)
  );
}

/* --- SCORING --- */
function getAwardPoints(room, player) {
  const mode = getRoundConfig(room).type;
  if (mode === 'fastest') {
    return (room.buzzed_player_id || room.question_buzzer_id) === player.id ? 5 : 0;
  }
  if (typeof player.answer_time_ms !== 'number') return 1;

  const revealDurationMs = (room.grid_size || 4) ** 2 * (room.reveal_speed_ms || 2000);
  const progress = player.answer_time_ms / revealDurationMs;
  return Math.max(1, Math.ceil(5 * (1 - progress)));
}

/* --- MASTER SETUP & CONTROLS --- */
function adjustRoundCount(delta) {
  const next = Math.max(1, Math.min(10, setupRounds.length + delta));
  while (setupRounds.length < next) setupRounds.push({ type: 'fastest', images: 2 });
  while (setupRounds.length > next) setupRounds.pop();
  initSetupRounds();
}

function initSetupRounds() {
  document.getElementById('setup-round-count').innerText = setupRounds.length;
  document.getElementById('setup-rounds-list').innerHTML = setupRounds.map((cfg, i) => `
    <div class="round-setup-row">
      <strong>Round ${i + 1}</strong>
      <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
        <select style="width:auto; margin:0; padding:8px 12px;" onchange="setupRounds[${i}].type = this.value">
          <option value="fastest" ${cfg.type === 'fastest' ? 'selected' : ''}>⚡ Fastest Finger</option>
          <option value="speed" ${cfg.type === 'speed' ? 'selected' : ''}>⏱️ Speed Round</option>
        </select>
        <label style="color:var(--muted); font-size:0.95rem;">Pictures:</label>
        <select style="width:auto; margin:0; padding:8px 12px;" onchange="setupRounds[${i}].images = Number(this.value)">
          ${[1,2,3,4,5,6,7,8,9,10].map(n => `<option value="${n}" ${cfg.images === n ? 'selected' : ''}>${n}</option>`).join('')}
        </select>
      </div>
    </div>
  `).join('');
}

async function createGame() {
  if (!requireSupabase()) return;
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];

  const newRoom = {
    room_code: code,
    rounds: setupRounds.map(r => ({ type: r.type, images: Number(r.images) || 2 })),
    current_round: 1,
    current_question: 1,
    status: 'lobby',
    grid_size: 4,
    reveal_speed_ms: 2000,
    buzzed_player_id: null,
    question_buzzer_id: null,
    question_started_at: Date.now(),
    reset_count: 0,
    round_exhausted: false,
    quiz_finished: false
  };

  const { error } = await sb.from('quiz_rooms').insert(newRoom);
  if (error) return alert('Could not create room: ' + error.message);

  saveSession('master', code);
  document.getElementById('master-setup').classList.add('hidden');
  document.getElementById('master-controls').classList.remove('hidden');
  await subscribeToRoom(code);
}

async function connectMaster() {
  if (!requireSupabase()) return;
  const code = document.getElementById('master-room-input').value.trim().toUpperCase();
  if (!code) return alert('Enter a Room Code.');
  const { data } = await sb.from('quiz_rooms').select('room_code').eq('room_code', code).single();
  if (!data) return alert('Room not found!');

  saveSession('master', code);
  document.getElementById('master-setup').classList.add('hidden');
  document.getElementById('master-controls').classList.remove('hidden');
  await subscribeToRoom(code);
}

async function startQuiz() {
  await updateRoom({
    status: 'playing',
    buzzed_player_id: null,
    question_buzzer_id: null,
    question_started_at: Date.now(),
    round_exhausted: false,
    quiz_finished: false
  });
}

async function toggleMasterPause() {
  if (!roomState || roomState.status === 'lobby' || roomState.status === 'revealed' || roomState.round_exhausted) return;
  const nextStatus = roomState.status === 'paused' ? 'playing' : 'paused';
  await updateRoom({
    status: nextStatus,
    buzzed_player_id: nextStatus === 'playing' ? null : roomState.buzzed_player_id
  });
}

async function onGridSliderChange(val) {
  await updateRoom({ grid_size: Number(val) });
}

async function onSpeedSliderChange(val) {
  await updateRoom({ reveal_speed_ms: Number(val) });
}

function normalizePlayer(p, currentQKey) {
  const hasCurrentAnswer = Boolean(p.current_answer && (!currentQKey || p.answer_question_key === currentQKey));
  return {
    ...p,
    current_answer: hasCurrentAnswer ? p.current_answer : '',
    answer_question_key: hasCurrentAnswer ? p.answer_question_key : null,
    graded: Boolean(p.graded),
    last_correct: Boolean(p.last_correct),
    locked_out: Boolean(p.locked_out),
    answer_time_ms: hasCurrentAnswer && typeof p.answer_time_ms === 'number' ? p.answer_time_ms : null
  };
}

async function finishRound() {
  await updateRoom({ round_exhausted: true, status: 'paused', buzzed_player_id: null });
}

async function resetQuestionState(advanceQuestion) {
  if (!roomState) return;
  const roundCfg = getRoundConfig(roomState);
  let nextQ = roomState.current_question;
  if (advanceQuestion) {
    if (roomState.current_question >= roundCfg.images) {
      await finishRound();
      return;
    }
    nextQ += 1;
  }
  const nextResetCount = (roomState.reset_count || 0) + 1;

  await sb.from('quiz_players').update({
    current_answer: '',
    answer_question_key: null,
    answer_time_ms: null,
    graded: false,
    last_correct: false,
    locked_out: false
  }).eq('room_code', activeRoomCode);

  await updateRoom({
    current_question: nextQ,
    status: 'playing',
    buzzed_player_id: null,
    question_buzzer_id: null,
    question_started_at: Date.now(),
    reset_count: nextResetCount,
    round_exhausted: false
  });
}

async function requestNextQuestion() {
  if (!roomState || roomState.round_exhausted) return;
  const roundCfg = getRoundConfig(roomState);
  const qKey = getQuestionKey(roomState);
  const mode = roundCfg.type;
  const scorerId = roomState.buzzed_player_id || roomState.question_buzzer_id;
  const ungraded = mode === 'fastest'
    ? playersState.filter(p => p.id === scorerId && !p.graded)
    : playersState.filter(p => {
        const norm = normalizePlayer(p, qKey);
        return Boolean(norm.current_answer) && !norm.graded;
      });
  const atRoundEnd = roomState.current_question >= roundCfg.images;

  if (ungraded.length > 0) {
    const names = ungraded.map(p => p.team_name).join(', ');
    openModal(
      'Ungraded Teams Remaining',
      `Ungraded: ${names}. ${atRoundEnd ? 'Finish this round anyway?' : 'Advance anyway?'}`,
      atRoundEnd ? 'Finish Round' : 'Advance Anyway',
      () => atRoundEnd ? finishRound() : resetQuestionState(true)
    );
    return;
  }
  if (atRoundEnd) {
    await finishRound();
    return;
  }
  await resetQuestionState(true);
}

async function markWrongAndLock(playerId) {
  const target = playersState.find(p => p.id === playerId);
  if (!target || target.graded) return;
  await updatePlayer(playerId, { graded: true, last_correct: false, locked_out: true });
  if (roomState.buzzed_player_id === playerId) {
    await updateRoom({ buzzed_player_id: null, question_buzzer_id: null, status: 'playing' });
  }
}

async function nextRound() {
  if (!roomState || !roomState.round_exhausted) return;
  if (roomState.current_round < roomState.rounds.length) {
    await sb.from('quiz_players').update({
      current_answer: '',
      answer_question_key: null,
      answer_time_ms: null,
      graded: false,
      last_correct: false,
      locked_out: false
    }).eq('room_code', activeRoomCode);

    await updateRoom({
      current_round: roomState.current_round + 1,
      current_question: 1,
      status: 'playing',
      buzzed_player_id: null,
      question_buzzer_id: null,
      question_started_at: Date.now(),
      reset_count: (roomState.reset_count || 0) + 1,
      round_exhausted: false
    });
  } else {
    await updateRoom({ quiz_finished: true });
  }
}

async function gradePlayer(playerId, isCorrect) {
  if (!roomState) return;
  const qKey = getQuestionKey(roomState);
  const p = playersState.find(x => x.id === playerId);
  if (!p) return;
  const norm = normalizePlayer(p, qKey);
  if (norm.graded) return;

  const pts = isCorrect ? getAwardPoints(roomState, norm) : 0;
  await updatePlayer(playerId, {
    score: p.score + pts,
    graded: true,
    last_correct: isCorrect
  });

  if (isCorrect) {
    await updateRoom({
      question_buzzer_id: roomState.buzzed_player_id || roomState.question_buzzer_id,
      buzzed_player_id: null,
      status: 'revealed'
    });
  }
}

/* --- TV VIEW --- */
async function connectTV() {
  if (!requireSupabase()) return;
  const code = document.getElementById('tv-room-input').value.trim().toUpperCase();
  const { data } = await sb.from('quiz_rooms').select('room_code').eq('room_code', code).single();
  if (!data) return alert('Room not found!');

  saveSession('tv', code);
  document.getElementById('tv-connect').classList.add('hidden');
  document.getElementById('tv-board').classList.remove('hidden');
  document.getElementById('tv-code').innerText = code;

  const qrContainer = document.getElementById('qrcode');
  qrContainer.innerHTML = '';
  const joinUrl = `${window.location.origin}${window.location.pathname}?role=player&room=${code}`;
  new QRCode(qrContainer, { text: joinUrl, width: 140, height: 140 });

  await subscribeToRoom(code);
}

function restartRevealTimer(speedMs) {
  activeRevealSpeedMs = speedMs || 2000;
  clearInterval(revealTimer);
  const grid = document.getElementById('tv-grid');
  revealTimer = setInterval(() => {
    if (!roomState || roomState.status !== 'playing' || roomState.round_exhausted || roomState.quiz_finished) return;
    const hiddenTiles = Array.from(grid.querySelectorAll('.grid-tile:not(.revealed)'));
    if (hiddenTiles.length > 0) {
      const pick = hiddenTiles[Math.floor(Math.random() * hiddenTiles.length)];
      pick.classList.add('revealed');
    } else {
      const qKey = getQuestionKey(roomState);
      const mode = getRoundConfig(roomState).type;
      const anyResponse = mode === 'fastest'
        ? Boolean(roomState.buzzed_player_id || roomState.question_buzzer_id)
        : playersState.some(p => Boolean(normalizePlayer(p, qKey).current_answer));
      if (!anyResponse && currentRole === 'master') showNoResponseModal(qKey);
    }
  }, activeRevealSpeedMs);
}

function rebuildTVGrid(gridSize, preserveRatio) {
  const grid = document.getElementById('tv-grid');
  const oldTiles = Array.from(grid.querySelectorAll('.grid-tile'));
  const oldRatio = preserveRatio && oldTiles.length
    ? oldTiles.filter(t => t.classList.contains('revealed')).length / oldTiles.length
    : 0;

  grid.style.gridTemplateColumns = `repeat(${gridSize}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${gridSize}, 1fr)`;
  grid.innerHTML = '';

  for (let i = 0; i < gridSize * gridSize; i++) {
    const tile = document.createElement('div');
    tile.className = 'grid-tile';
    grid.appendChild(tile);
  }

  if (roomState && roomState.status === 'revealed') {
    grid.querySelectorAll('.grid-tile').forEach(t => t.classList.add('revealed'));
  } else if (preserveRatio && oldRatio > 0) {
    const newTiles = Array.from(grid.querySelectorAll('.grid-tile'));
    newTiles.slice(0, Math.round(oldRatio * newTiles.length)).forEach(t => t.classList.add('revealed'));
  }
}

function setupTVStage(room) {
  const roundCfg = getRoundConfig(room);
  const targetGridSize = room.grid_size || 4;
  const targetSpeedMs = room.reveal_speed_ms || 2000;
  const questionKey = `${getQuestionKey(room)}-${roundCfg.images}`;

  if (questionKey !== lastRenderedQuestionKey) {
    lastRenderedQuestionKey = questionKey;
    activeGridSize = targetGridSize;

    const img = document.getElementById('tv-image');
    const clampedQ = Math.min(room.current_question, roundCfg.images);
    const candidates = [
      `./images/round${room.current_round}/${clampedQ}.jpg`,
      `./images/round${room.current_round}/${clampedQ}.png`,
      `./images/round${room.current_round}/${clampedQ}.webp`,
      `./images/round${room.current_round}/${clampedQ}.jpeg`
    ];
    let idx = 0;
    img.onerror = () => {
      idx += 1;
      if (idx < candidates.length) img.src = candidates[idx];
      else img.onerror = null;
    };
    img.src = candidates[0];

    rebuildTVGrid(activeGridSize, false);
    restartRevealTimer(targetSpeedMs);
    return;
  }

  if (targetGridSize !== activeGridSize) {
    activeGridSize = targetGridSize;
    rebuildTVGrid(activeGridSize, true);
  }
  if (targetSpeedMs !== activeRevealSpeedMs) {
    restartRevealTimer(targetSpeedMs);
  }
}

/* --- PLAYER VIEW --- */
async function joinGame() {
  if (!requireSupabase()) return;
  const code = document.getElementById('player-room-input').value.trim().toUpperCase();
  const name = document.getElementById('player-name-input').value.trim();
  const sound = document.getElementById('player-sound-select').value;
  if (!code || !name) return alert('Enter both Room Code and Team Name.');

  const { data: room } = await sb.from('quiz_rooms').select('room_code').eq('room_code', code).single();
  if (!room) return alert('Room not found!');

  const saved = getSavedSession();
  let existingPlayer = null;
  if (saved?.role === 'player' && saved.roomCode === code && saved.playerName === name && saved.playerId) {
    const { data } = await sb.from('quiz_players').select('id').eq('id', saved.playerId).eq('room_code', code).eq('team_name', name).maybeSingle();
    existingPlayer = data;
  }
  if (!existingPlayer) {
    const { data } = await sb.from('quiz_players').select('id').eq('room_code', code).eq('team_name', name).order('joined_at', { ascending: true }).limit(1).maybeSingle();
    existingPlayer = data;
  }

  myPlayerId = existingPlayer?.id || 'p_' + Math.random().toString(36).slice(2, 11);
  if (existingPlayer) {
    const { error } = await sb.from('quiz_players').update({ buzz_sound: sound }).eq('id', myPlayerId).eq('room_code', code);
    if (error) return alert('Could not reconnect: ' + error.message);
  } else {
    const { error } = await sb.from('quiz_players').insert({
      id: myPlayerId,
      room_code: code,
      team_name: name,
      buzz_sound: sound,
      score: 0
    });
    if (error) return alert('Could not join: ' + error.message);
  }

  saveSession('player', code, name, myPlayerId);
  document.getElementById('player-join').classList.add('hidden');
  document.getElementById('player-pad').classList.remove('hidden');
  document.getElementById('p-team-display').innerText = name;
  await subscribeToRoom(code);
}

async function pressBuzzer() {
  if (!roomState || roomState.buzzed_player_id || roomState.status !== 'playing' || roomState.round_exhausted || roomState.quiz_finished) return;
  const me = playersState.find(p => p.id === myPlayerId);
  if (!me || me.locked_out) return;
  await updateRoom({ buzzed_player_id: myPlayerId, question_buzzer_id: myPlayerId, status: 'paused' });
}

async function submitAnswer() {
  const input = document.getElementById('p-answer-input');
  const text = input.value.trim();
  if (!text || !roomState || roomState.status === 'lobby' || roomState.round_exhausted || roomState.quiz_finished) return;

  const qKey = getQuestionKey(roomState);
  const me = playersState.find(p => p.id === myPlayerId);
  const norm = me ? normalizePlayer(me, qKey) : null;
  if (!norm || norm.current_answer) return;

  await updatePlayer(myPlayerId, {
    current_answer: text,
    answer_question_key: qKey,
    answer_time_ms: Math.max(0, Date.now() - (roomState.question_started_at || Date.now()))
  });
}

/* --- RENDER --- */
function renderAll() {
  if (!roomState) return;
  const roundCfg = getRoundConfig(roomState);
  const mode = roundCfg.type;
  const qKey = getQuestionKey(roomState);
  const hasMoreRounds = roomState.current_round < roomState.rounds.length;

  if (currentRole === 'tv') {
    document.getElementById('tv-round-info').innerText = `Round ${roomState.current_round}/${roomState.rounds.length} • Q${roomState.current_question}/${roundCfg.images}`;
    document.getElementById('tv-mode-badge').innerText = mode === 'fastest' ? '⚡ Fastest Finger' : '⏱️ Speed Round';
    setupTVStage(roomState);

    document.getElementById('tv-lobby-overlay').classList.toggle('hidden', roomState.status !== 'lobby');
    if (roomState.status === 'revealed') {
      document.querySelectorAll('.grid-tile').forEach(t => t.classList.add('revealed'));
    }

    const showEndBanner = Boolean(roomState.round_exhausted || roomState.quiz_finished);
    document.getElementById('tv-exhausted-overlay').classList.toggle('hidden', !showEndBanner);

    const sorted = [...playersState].sort((a, b) => b.score - a.score);
    if (roomState.quiz_finished) {
      const winner = sorted[0];
      document.getElementById('tv-exhausted-title').innerText = '🏆 Final Results!';
      document.getElementById('tv-exhausted-sub').innerText = winner ? `Winner: ${winner.team_name} (${winner.score} pts)` : 'Quiz complete!';
    } else {
      document.getElementById('tv-exhausted-title').innerText = `🏁 End of Round ${roomState.current_round}`;
      document.getElementById('tv-exhausted-sub').innerText = hasMoreRounds
        ? `Click Next Round for Round ${roomState.current_round + 1}.`
        : 'Click Final Results to crown the winner.';
    }

    const tvNextBtn = document.getElementById('tv-next-round-btn');
    tvNextBtn.classList.toggle('hidden', !roomState.round_exhausted || Boolean(roomState.quiz_finished));
    tvNextBtn.innerText = hasMoreRounds ? '⏭️ Next Round' : '🏆 Show Final Results';

    const buzzOverlay = document.getElementById('tv-buzz-overlay');
    if (roomState.buzzed_player_id && roomState.status !== 'revealed' && !showEndBanner) {
      const buzzer = playersState.find(p => p.id === roomState.buzzed_player_id);
      buzzOverlay.classList.remove('hidden');
      document.getElementById('tv-buzzed-name').innerText = buzzer ? buzzer.team_name : '';
      if (lastBuzzedId !== roomState.buzzed_player_id && buzzer) playSound(buzzer.buzz_sound);
    } else {
      buzzOverlay.classList.add('hidden');
    }
    lastBuzzedId = roomState.buzzed_player_id;

    document.getElementById('tv-scores').innerHTML = sorted.map((p, idx) => `
      <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid #334155; font-size:1.15rem;">
        <span>${idx === 0 && roomState.quiz_finished ? '👑 ' : ''}${p.team_name}</span>
        <strong>${p.score}</strong>
      </div>
    `).join('');
  }

  if (currentRole === 'master') {
    document.getElementById('master-code').innerText = roomState.room_code;
    document.getElementById('master-round-label').innerText = `Round ${roomState.current_round}/${roomState.rounds.length} • Q${roomState.current_question}/${roundCfg.images}`;
    document.getElementById('master-mode-label').innerText = mode === 'fastest' ? '⚡ Fastest Finger' : '⏱️ Speed Round';

    const nextRoundBtn = document.getElementById('master-next-round-btn');
    nextRoundBtn.classList.toggle('hidden', !roomState.round_exhausted || Boolean(roomState.quiz_finished));
    nextRoundBtn.innerText = hasMoreRounds ? `⏭️ Advance to Round ${roomState.current_round + 1}` : '🏆 Finish Quiz & Show Winner';

    const nextQBtn = document.getElementById('master-next-q-btn');
    nextQBtn.disabled = Boolean(roomState.round_exhausted || roomState.quiz_finished);
    nextQBtn.innerText = roomState.current_question >= roundCfg.images ? '🏁 Finish Round' : '➡️ Next Question';

    document.getElementById('master-start-quiz-btn').classList.toggle('hidden', roomState.status !== 'lobby');

    const pauseBtn = document.getElementById('master-pause-btn');
    pauseBtn.disabled = roomState.status === 'lobby' || roomState.status === 'revealed' || Boolean(roomState.round_exhausted) || Boolean(roomState.quiz_finished);
    pauseBtn.innerText = roomState.status === 'paused' ? '▶️ Resume Reveal' : '⏸️ Pause Reveal';

    const gridVal = roomState.grid_size || 4;
    const speedVal = roomState.reveal_speed_ms || 2000;
    const gridSlider = document.getElementById('master-grid-slider');
    const speedSlider = document.getElementById('master-speed-slider');
    if (document.activeElement !== gridSlider) gridSlider.value = gridVal;
    if (document.activeElement !== speedSlider) speedSlider.value = speedVal;
    document.getElementById('master-grid-label').innerText = `${gridVal} × ${gridVal}`;
    document.getElementById('master-speed-label').innerText = `${(speedVal / 1000).toFixed(1)}s`;

    const scorerId = roomState.buzzed_player_id || roomState.question_buzzer_id;
    const list = document.getElementById('master-players-list');
    if (playersState.length === 0) {
      list.innerHTML = `<p style="color:var(--muted);">Waiting for players to join...</p>`;
    } else {
      list.innerHTML = playersState.map(rawP => {
        const p = normalizePlayer(rawP, qKey);
        const isBuzzed = scorerId === p.id;
        const hasSubmitted = Boolean(p.current_answer);
        const speedSec = typeof p.answer_time_ms === 'number' ? (p.answer_time_ms / 1000).toFixed(1) + 's' : '';
        const ptsAward = getAwardPoints(roomState, p);
        const showButtons = mode === 'fastest' ? isBuzzed : hasSubmitted;

        let statusPill = '';
        if (p.graded) {
          statusPill = p.last_correct ? `<span class="pill pill-ok">Marked Correct</span>` : `<span class="pill pill-no">Marked Wrong</span>`;
        } else if (showButtons) {
          statusPill = `<span class="pill pill-wait">Ungraded</span>`;
        }
        const lockPill = p.locked_out ? `<span class="pill pill-no">Locked Out</span>` : '';

        return `
          <div class="player-row" style="${roomState.buzzed_player_id === p.id ? 'border: 2px solid var(--danger);' : ''}">
            <div>
              <div style="font-weight:800; font-size:1.15rem;">
                ${isBuzzed ? '🚨 ' : ''}${p.team_name} <span style="color:var(--muted); font-size:0.95rem;">(${p.score} pts)</span>
                ${statusPill}${lockPill}
              </div>
              <div style="color:#93c5fd; margin-top:4px; font-size:1.1rem;">
                ${mode === 'speed' && !hasSubmitted
                  ? `<span style="color:var(--muted);">Waiting for Q${roomState.current_question} answer...</span>`
                  : `Answer: <strong>${p.current_answer || '—'}</strong> ${speedSec ? `(${speedSec})` : ''}`}
              </div>
            </div>
            ${showButtons ? `
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button class="btn-success" style="padding:10px 14px;" ${p.graded ? 'disabled' : ''} onclick="gradePlayer('${p.id}', true)">✅ +${ptsAward}</button>
                <button class="btn-danger" style="padding:10px 14px;" ${p.graded ? 'disabled' : ''} onclick="${mode === 'fastest' ? `markWrongAndLock('${p.id}')` : `gradePlayer('${p.id}', false)`}">❌</button>
              </div>
            ` : `<span style="color:var(--muted); font-size:0.9rem;">${mode === 'fastest' ? 'Waiting for buzz' : 'Pending'}</span>`}
          </div>
        `;
      }).join('');
    }
  }

  if (currentRole === 'player' && myPlayerId) {
    const rawMe = playersState.find(p => p.id === myPlayerId);
    if (!rawMe) return;
    const me = normalizePlayer(rawMe, qKey);
    document.getElementById('p-score-display').innerText = `${me.score} pts`;
    document.getElementById('p-round-status').innerText = roomState.quiz_finished
      ? '🏆 Quiz Complete!'
      : `Round ${roomState.current_round} • Q${roomState.current_question}/${roundCfg.images} (${mode === 'fastest' ? 'Fastest Finger' : 'Speed Round'})`;

    const fastestArea = document.getElementById('p-fastest-area');
    const buzzBtn = document.getElementById('p-buzz-btn');
    const buzzMsg = document.getElementById('p-buzz-msg');

    if (mode === 'fastest') {
      fastestArea.classList.remove('hidden');
      if (roomState.quiz_finished) {
        buzzBtn.disabled = true;
        buzzMsg.innerText = 'Quiz finished! Look at the TV for final scores.';
      } else if (roomState.round_exhausted) {
        buzzBtn.disabled = true;
        buzzMsg.innerText = 'Round complete. Waiting for Next Round...';
      } else if (roomState.status === 'lobby') {
        buzzBtn.disabled = true;
        buzzMsg.innerText = 'Waiting for Master to start the quiz...';
      } else if (me.locked_out) {
        buzzBtn.disabled = true;
        buzzMsg.innerText = '🚫 Locked out for this question.';
      } else if (!roomState.buzzed_player_id && roomState.status === 'playing') {
        buzzBtn.disabled = false;
        buzzMsg.innerText = 'Tap BUZZ as soon as you know it!';
      } else if (roomState.buzzed_player_id === myPlayerId) {
        buzzBtn.disabled = true;
        buzzMsg.innerText = '🚨 YOU BUZZED FIRST! Type your answer below.';
      } else {
        const other = playersState.find(p => p.id === roomState.buzzed_player_id);
        buzzBtn.disabled = true;
        buzzMsg.innerText = other ? `Locked! ${other.team_name} buzzed first.` : 'Reveal paused by Master.';
      }
    } else {
      fastestArea.classList.add('hidden');
    }

    const input = document.getElementById('p-answer-input');
    const submitBtn = document.getElementById('p-submit-btn');
    const answerMsg = document.getElementById('p-answer-msg');

    if (qKey !== lastPlayerQuestionKey) {
      lastPlayerQuestionKey = qKey;
      if (!me.current_answer) input.value = '';
    }

    if (me.current_answer) {
      input.value = me.current_answer;
      input.disabled = true;
      submitBtn.disabled = true;
      const sec = typeof me.answer_time_ms === 'number' ? (me.answer_time_ms / 1000).toFixed(1) + 's' : '';
      answerMsg.innerText = `Submitted "${me.current_answer}"${sec ? ` in ${sec}` : ''}.`;
    } else {
      const locked = roomState.status === 'lobby' || Boolean(roomState.round_exhausted) || Boolean(roomState.quiz_finished);
      input.disabled = locked;
      submitBtn.disabled = locked;
      answerMsg.innerText = roomState.quiz_finished
        ? 'Quiz complete!'
        : roomState.round_exhausted
          ? 'Round complete. Waiting for Next Round...'
          : roomState.status === 'lobby' ? 'Waiting for Master to start...' : '';
    }
  }
}
