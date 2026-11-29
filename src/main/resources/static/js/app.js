import { calibrationApi, deviceApi } from './api.js';
import { attachDrag, clamp, CROP_RATIOS, cropRatioLabel, cropRegion, MAX_ZOOM, MIN_ZOOM, positionRegion, renderCrop } from './crop.js';
import { cameraCenterTarget, isSpokenShutter, parseCommand, spokenPitchDirection, spokenPitchThenYaw, spokenYawDirection } from './commands.js';
import { capturePositionHint, COMPOSITION_X, composeAdvice, compositionRegions, cropVisionFrame, fitFrame, liveCompositionCue, MAX_FRAME_AGE, pendingPersonTarget,
  referencePersonBox, referencePositionCue, startVision } from './vision.js';
import { gridLabel } from './grid.js';
import { cameraFramingRequested, isAiCommand, setupAi } from './ai.js';
import { createVoiceGuide } from './voice.js';
import { setupSettings } from './settings.js';
import { setupCloudSpeech } from './cloud-speech.js';
import { isCloudTts, LOCAL_ASR_MODEL } from './model-presets.js';
import { createLocalSpeechInput } from './local-speech.js';
import { openWristCamera } from './wrist-camera.js';

const $ = id => document.getElementById(id);
const preview = $('preview');
const ctx = preview.getContext('2d');
const video = $('camera-video');
const stopButtons = document.querySelectorAll('[data-stop]');
const state = {
  device: null, online: false, stopped: false, stopPhase: null, stopIssue: '', stopResetConfirmed: false,
  deviceAction: null, capturePending: false, releasePending: false,
  calibration: null, calibrationPending: false, neutralRevision: null, armError: '', armPending: false, wristCamera: '',
  epoch: 0, timer: null, stream: null, cameraPending: false, cameraRequest: 0, cameraError: '', animation: null,
  page: null, captureMode: 'assisted',
  composition: 'center', framing: 'any', sceneTarget: null,
  crop: { ratio: '3:4', zoom: 1.15, cx: .5, cy: .48 },
  photos: [], selected: null, draft: null, undo: [],
  guide: -1, guidePending: false, guidanceRequested: false, vision: null, stopVision: null,
  selectedPerson: null, peopleTargets: new Map(), autoCenter: null, pendingFraming: null, referenceGuide: null,
};
const positionLabels = { center: '居中', left: '左三分', right: '右三分' };
const framingLabels = { any: '不限景别', half: '半身', full: '全身' };
function cameraCropSource() {
  if (!state.stream || video.readyState < 2 || !video.videoWidth) return null;
  const crop = liveCropRegion();
  return { source: video, x: crop.x * video.videoWidth, y: crop.y * video.videoHeight,
    width: crop.width * video.videoWidth, height: crop.height * video.videoHeight };
}
const ai = setupAi(cameraCropSource, receiveAdvice, {
  describePlan: describeReferencePlan, applyPlan: applyReferencePlan, clearPlan: endReferenceGuide,
  onAnalyzeGoal: routeCameraGoal,
});
const cloud = setupCloudSpeech();
const speechHandlers = {
  onState: showMicrophoneStatus,
  onText: text => { $('command-input').value = text; },
  onCommand: text => runCommand(text, 'voice'),
};
const localSpeech = createLocalSpeechInput({ ...speechHandlers,
  audioOptions: () => ({ deviceId: $('settings-mic-device').value, processing: $('settings-mic-processing').checked }),
  onDeviceReady: () => settings.refreshMicrophones(),
});
const speech = localSpeech;
const voice = createVoiceGuide({
  synthesis: window.speechSynthesis, Utterance: window.SpeechSynthesisUtterance,
  useCloud: () => isCloudTts($('settings-tts-model').value),
  synthesize: cloud.synthesize,
  onError: error => notify(error?.message || '语音播报失败，请查看文字提示或稍后重试。', true),
  onPlayback: speech.playback,
  onStatus: (phase, message) => {
    const busy = phase === 'loading' || phase === 'playing';
    $('settings-voice-preview').textContent = busy ? '取消试听' : '试听播报';
    $('settings-voice-preview').setAttribute('aria-busy', String(busy));
    const cloudTts = isCloudTts($('settings-tts-model').value);
    const messages = {
      loading: cloudTts ? '正在请求云端合成，可能需要等待约 60 秒；可点击取消，请勿重复提交。' : '正在启动浏览器播报…',
      playing: '正在播放；如听不到声音，请检查系统音量、标签页静音和音频输出设备。',
      ended: '播报已结束。', cancelled: message || '',
    };
    $('settings-voice-preview-status').textContent = phase === 'error' ? `试听失败：${message}` : messages[phase] || '';
    if (state.page === 'studio') {
      const studioMessages = {
        loading: cloudTts ? '正在合成语音…' : '正在启动语音播报…',
        playing: '正在朗读回答…', ended: '播报已结束。', cancelled: message || '',
      };
      showVoiceStatus(phase === 'error' ? `语音播报失败：${message}` : studioMessages[phase] || '');
    }
  },
});
const settings = setupSettings({
  onChange: applyPreferences,
  onPreviewVoice: () => {
    if (voice.busy) { voice.cancel('试听已停止。'); return; }
    setVoiceEnabled(true);
    voice.speak('你好，我是灵眸。请看向镜头，放松肩膀。');
  },
  voiceAvailable: () => voice.available, speechAvailable: () => speech.available,
  onSpeechChange: () => { speech.stop(); setVoiceEnabled(false); },
});
let toastTimer;
let polling = false;
const stopLabels = {
  ready: '停止', stopping: '正在停止', resetting: '已停止，复位中', stopped: '已停止', restored: '已停止，已复位',
};

function notify(message, error = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

function showPage(focus = true) {
  const requested = location.hash.slice(1);
  const [route, section, voiceSection] = requested.split('/');
  const page = route === 'settings' ? route : ['studio', 'gallery'].includes(requested) ? requested : 'home';
  const settingsChanged = page === 'settings' && settings.selectSection(section, voiceSection);
  if (page === state.page) {
    if (settingsChanged && focus) window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }
  const leavingStudio = state.page === 'studio';
  const leavingSettings = state.page === 'settings';
  const keepWristCamera = Boolean(state.wristCamera) && (
    (leavingStudio && page === 'settings') || (leavingSettings && page === 'studio'));
  if (leavingSettings) { ai.clearKey(); cloud.clearKey(); setVoiceEnabled(false); }
  state.page = page;
  if (page !== 'gallery') $('photo-dialog').close();
  if (leavingStudio) {
    if (state.autoCenter) stopAll();
    cancelCapture();
    speech.stop();
    setVoiceEnabled(false);
    ai.cancel('已离开拍摄页，停止等待模型回复。');
    endReferenceGuide();
    clearGuide();
    if (keepWristCamera && ['IDLE', 'MOVING'].includes(state.device?.state) && !state.stopped) stopAll();
  }
  if ((leavingStudio || leavingSettings) && !keepWristCamera && (state.stream || state.cameraPending)) {
    releaseCamera();
  }
  for (const section of document.querySelectorAll('[data-page]')) section.hidden = section.id !== page;
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('stop-button').hidden = $('help-stop').hidden = page !== 'studio' && page !== 'settings';
  document.title = `${$(`${page}-title`).textContent} · 灵眸 LensMind`;
  if (page === 'gallery') {
    setText($('review-copy'), leavingStudio ? '拍摄已结束。点成片查看、调整裁剪或下载。' : '点成片可以查看大图、调整裁剪或下载。');
  }
  if (page === 'studio') openCamera();
  if (page === 'settings') { settings.refresh(); ai.refreshConnection(); cloud.refresh(); }
  syncVoicePreference();
  updateAvailability();
  if (focus) {
    $(`${page}-title`).focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}

function setCaptureMode(mode) {
  if (mode === state.captureMode || state.capturePending) return;
  state.captureMode = mode;
  $('studio').dataset.captureMode = mode;
  for (const button of document.querySelectorAll('button[data-capture-mode]')) {
    button.setAttribute('aria-pressed', button.dataset.captureMode === mode);
  }
  const manual = mode === 'manual';
  if (manual) { endReferenceGuide(); clearGuide(); }
  voice.reset();
  updateAvailability();
}

async function loadDeviceImage(src) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

async function syncDevice(device, epoch) {
  if (epoch !== state.epoch) return false;
  const views = [
    [$('so101-wrist-image'), device.so101 ? device.frame?.src : null],
    [$('so101-arm-image'), device.so101?.armView],
  ];
  const loaded = await Promise.all(views.map(([element, source]) =>
    source && source !== element.getAttribute('src') ? loadDeviceImage(source) : null));
  if (epoch !== state.epoch) return false;
  views.forEach(([element, source], index) => {
    if (loaded[index]) element.src = loaded[index].src;
    if (!source) element.removeAttribute('src');
    element.hidden = !source;
  });
  updateDevice(device);
  return true;
}

function updateDevice(device) {
  state.device = device;
  state.online = device.connected;
  if (!state.online) state.stopResetConfirmed = false;
  // 停止保持锁定，直到收到复位确认。
  state.stopped = state.stopped || device.state === 'STOPPED';
  $('service-status').textContent = state.stopIssue || (device.mode === 'SO101' ? device.message
    : state.online ? (state.stopped ? '已停止' : '模拟控制服务已连接') : '设备已断开');
  $('service-dot').classList.toggle('offline', !state.online || state.stopped);
  const so101 = device.so101;
  const deviceTools = $('device-tools');
  if (so101 && !deviceTools.hasAttribute('data-so101')) deviceTools.open = true;
  deviceTools.toggleAttribute('data-so101', Boolean(so101));
  $('so101-view').hidden = !so101;
  $('camera-adjustments').hidden = !so101;
  for (const [id, normal, simulation, label] of [
    ['move-top', 'UP', 'FORWARD', '镜头前进'], ['move-bottom', 'DOWN', 'BACKWARD', '镜头后退'],
  ]) {
    const button = $(id);
    button.dataset.direction = so101 ? simulation : normal;
    button.setAttribute('aria-label', so101 ? label : normal === 'UP' ? '相机向上' : '相机向下');
  }
  $('position-label').textContent = so101
    ? `转向 ${Math.round(so101.cameraYawDegrees)}° · 前后 ${so101.cameraTravelMillimeters} mm · 高度 ${so101.cameraElevationMillimeters} mm · 俯仰 ${Math.round(so101.cameraPitchDegrees)}°`
    : `X ${device.x} · Y ${device.y}`;
  if (state.stopped || !state.online) {
    endReferenceGuide();
    cancelCapture();
    $('preview-state').textContent = state.stopped ? '已停止' : '连接中断';
  }
  updateAvailability();
}

function updateAvailability() {
  renderStopButtons();
  settings.updateDevice(state.device, state.online);
  const captureBlocked = state.page !== 'studio' || !state.online || Boolean(state.stopped || state.stopPhase || state.deviceAction || state.capturePending || state.cameraPending || state.autoCenter);
  const blocked = captureBlocked || state.guidePending || Boolean(state.referenceGuide);
  document.querySelectorAll('[data-direction]').forEach(button => { button.disabled = blocked; });
  document.querySelectorAll('button[data-capture-mode]').forEach(button => { button.disabled = state.capturePending; });
  const calibrationHint = calibrationCaptureHint();
  const cameraUnavailable = !state.stream || video.readyState < 2;
  const cameraHint = cameraUnavailable ? '请等待摄像头就绪。' : '';
  const armHint = realCaptureHint();
  const referenceHint = state.capturePending ? '' : referenceCaptureHint();
  $('capture-button').disabled = captureBlocked || state.calibrationPending || Boolean(calibrationHint || cameraHint || armHint || referenceHint);
  $('calibration-start').disabled = state.calibrationPending || state.capturePending;
  $('calibration-verify').disabled = state.calibrationPending || state.capturePending;
  $('neutral-position-confirm').disabled = state.calibrationPending || state.capturePending;
  const realState = state.device?.mode === 'SO101' ? state.device.state : null;
  $('so101-cancel').disabled = Boolean(state.stopPhase) || state.releasePending;
  const realConfigured = Boolean(state.calibration?.required || state.wristCamera || realState);
  setText($('so101-settings-state'), realConfigured
    ? state.online && realState ? '实机控制服务已连接。' : '等待实机控制服务连接。'
    : state.calibration?.phase === 'DISABLED'
      ? '当前未开启实机模式。请使用「LensMind SO-101 实机」启动项启用校准和操控。'
      : '等待网页服务返回机械臂配置。');
  $('so101-settings-camera').hidden = !state.wristCamera;
  $('so101-settings-camera-open').disabled = state.cameraPending || !cameraUnavailable;
  setText($('so101-settings-camera-status'), state.cameraPending ? '正在开启腕部摄像头…'
    : cameraUnavailable ? state.cameraError || '请开启腕部摄像头后再接管。'
    : '腕部摄像头已就绪，返回拍摄页可取景。');
  $('so101-torque-controls').hidden = realState === null;
  const torqueHeld = state.device?.torqueHeld;
  $('so101-release').disabled = !state.online || realState !== 'STOPPED' || torqueHeld !== true
    || Boolean(state.stopPhase || state.deviceAction || state.releasePending);
  setText($('so101-torque-status'), state.releasePending ? '正在核验六轴卸力状态，请继续托稳。'
    : realState === 'STOPPED' && torqueHeld === true ? '已停止，至少一轴仍有保持力。托稳后可以卸力。'
    : realState === 'STOPPED' && torqueHeld === false ? '已停止，舵机已卸力。'
    : realState === 'STOPPED' ? '已锁定，暂未读到六轴保持力。'
    : realState === 'FAULT' ? '实机故障，保持力尚未确认。请托稳并取消操控。'
    : !state.online ? '暂未确认实机状态。'
    : '请先取消操控，等机械臂停稳。');
  $('so101-arm').hidden = !state.wristCamera || !['UNARMED', 'STOPPED'].includes(realState);
  $('so101-arm').disabled = !state.online || torqueHeld == null
    || (torqueHeld === true && state.device?.torqueOwned === false) || cameraUnavailable || state.calibrationPending
    || Boolean(state.deviceAction || state.stopPhase || state.capturePending || state.releasePending);
  $('so101-voice-status').hidden = !state.wristCamera;
  const armStatus = realState === 'FAULT' ? state.device.message || '实机控制端报告故障。'
    : state.armError || (!state.online || !realState ? '等待实机控制服务连接。'
    : realState === 'IDLE' ? (state.neutralRevision
      ? state.device.directions?.includes('PITCH_UP')
        ? '返回拍摄并打开麦克风。可以说「镜头左转」「镜头右转」「镜头抬头」或「镜头低头」。'
        : '返回拍摄，打开麦克风后说「相机向左转一点」或「相机向右转一点」。'
      : '机械臂已由控制端接管，请先停止后重新确认。')
    : ['UNARMED', 'STOPPED'].includes(realState) ? (cameraUnavailable
      ? '请先开启腕部摄像头。'
      : '托稳机械臂并保持中立位，点击确认。等舵机进入保持状态后再松手。')
    : state.device.message || '');
  setText($('so101-voice-status'), armStatus);
  $('home-button').disabled = !state.online || Boolean(state.stopPhase || state.deviceAction || state.capturePending || state.guidePending || state.referenceGuide || state.autoCenter);
  const hint = state.stopPhase === 'stopping' ? '正在停止并取消本次拍摄。'
    : state.stopPhase === 'resetting' ? '模拟机位正在复位，完成后可以继续拍。'
    : state.stopIssue ? `${state.stopIssue}。请检查控制服务，再点右上角的按钮重试。`
    : state.stopped ? (state.device?.mode === 'MOCK' ? '模拟机位已停止。点击「停止」可重新复位。' : '语音移动已锁定，可在「设置 → SO-101 机械臂」重新启用。')
    : realState === 'FAULT' ? state.device.message || '实机控制端报告故障。'
    : !state.online ? '等控制服务连接后可拍摄。'
    : calibrationHint || cameraHint || armHint || referenceHint;
  setText($('capture-hint'), hint);
  $('capture-hint').classList.toggle('stop-hint', state.stopped || Boolean(state.stopPhase));
  $('capture-hint').hidden = !hint;
}

function realCaptureHint(device = state.device) {
  if (device?.mode !== 'SO101') return '';
  if (device.state !== 'IDLE') return '请先在「设置 → SO-101 机械臂」启用实机语音控制，并等待机械臂停稳。';
  return '';
}

function calibrationCaptureHint() {
  if (!state.calibration) return '正在确认校准要求，请稍后再试。';
  if (!state.calibration.ready) return '请先在「设置 → SO-101 机械臂」完成并核验校准。';
  if (state.calibration.required && !state.neutralRevision) {
    return state.wristCamera ? '请先在「设置 → SO-101 机械臂」确认中立位并启用语音控制。'
      : '请先在「设置 → SO-101 机械臂」点击「已保持中立位」。';
  }
  return '';
}

function showCalibration(status) {
  const wasConfigured = Boolean(state.calibration);
  const previousCamera = state.wristCamera;
  if (status) state.wristCamera = status.wristCamera || '';
  if (status?.revision !== state.calibration?.revision || status?.phase !== 'VERIFIED') state.armError = '';
  state.calibration = status;
  const phase = status?.phase;
  if (phase !== 'VERIFIED' || state.neutralRevision !== status.revision) state.neutralRevision = null;
  $('calibration-task').hidden = !status?.required;
  $('calibration-start').hidden = phase !== 'REQUIRED' && phase !== 'VERIFIED';
  setText($('calibration-start'), phase === 'VERIFIED' ? '重新校准' : '开始校准');
  $('calibration-steps').hidden = phase !== 'PENDING';
  $('neutral-position').hidden = phase !== 'VERIFIED';
  $('neutral-position-confirm').hidden = Boolean(state.wristCamera || state.neutralRevision);
  setText($('neutral-position-status'), state.neutralRevision
    ? '已确认中立位。调整好机位后，等机械臂停稳再拍摄。'
    : state.wristCamera ? '准备接管时，请将机械臂托稳在采样中立位。'
    : '请手动将机械臂摆到中立位并保持。');
  setText($('calibration-status'), status?.message || '');
  setText($('calibration-command'), phase === 'PENDING' ? status.command : '');
  if (state.wristCamera !== previousCamera) {
    $('device-tools').hidden = Boolean(state.wristCamera);
    if (wasConfigured && (state.stream || state.cameraPending)) {
      cancelCapture();
      releaseCamera();
      if (state.page === 'studio') openCamera();
    }
  }
  updateAvailability();
}

let calibrationRequest;
function refreshCalibration() {
  if (!calibrationRequest) {
    calibrationRequest = calibrationApi.status().then(status => {
      showCalibration(status);
      return status;
    }).catch(error => {
      showCalibration(null);
      throw error;
    }).finally(() => { calibrationRequest = null; });
  }
  return calibrationRequest;
}

async function requireCalibration() {
  await refreshCalibration();
  const hint = calibrationCaptureHint();
  if (hint) throw new Error(hint);
}

async function runCalibrationAction(action) {
  if (state.capturePending || state.calibrationPending) return;
  state.calibrationPending = true;
  updateAvailability();
  try {
    showCalibration(await action());
  } catch (error) {
    notify(error.message, true);
  } finally {
    state.calibrationPending = false;
    updateAvailability();
  }
}

function renderStopButtons() {
  const status = state.stopPhase || (state.stopIssue ? 'failed'
    : state.online && state.stopped ? 'stopped' : state.online && state.stopResetConfirmed ? 'restored' : 'ready');
  const label = state.stopIssue || stopLabels[status];
  for (const button of stopButtons) {
    const text = button.querySelector('[data-stop-label]');
    if (button.dataset.stop === status && text.textContent === label) continue;
    button.dataset.stop = status;
    setText(text, label);
    setText(button.querySelector('[data-stop-icon]'), status === 'restored' || status === 'stopped' ? '✓' : status === 'failed' ? '!' : '■');
    if (state.stopPhase) button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
    const action = status === 'failed' ? '点击重试'
      : status === 'stopped' && state.device?.mode === 'SO101' ? '查看语音恢复入口' : '停止当前操作';
    button.title = state.stopPhase ? label : action;
    button.setAttribute('aria-label', status === 'ready' || state.stopPhase ? label : `${label}。${action}`);
  }
}

function handleStopButton() {
  if (state.device?.mode === 'SO101' && state.device.state === 'STOPPED' && !state.stopPhase && !state.stopIssue) {
    location.hash = 'settings/device';
    showPage(false);
    $('so101-settings').scrollIntoView({ block: 'start' });
    const next = ['neutral-position-confirm', 'so101-arm', 'so101-settings-camera-open']
      .map(id => $(id)).find(button => !button.closest('[hidden]') && !button.disabled);
    next?.focus({ preventScroll: true });
    notify('语音移动已锁定。请在「SO-101 机械臂」设置中重新启用。');
    return;
  }
  stopAll();
}

function liveCropRegion() {
  return cropRegion(preview.width, preview.height, state.crop);
}

function positionOptions() {
  const target = state.sceneTarget;
  return { headTarget: target?.part === 'head' ? target : null, bodyTarget: target?.part !== 'head' ? target : null,
    framing: state.framing, skipPosition: state.captureMode === 'manual' };
}

function currentPositionHint(analysis = cropVisionFrame(state.vision, liveCropRegion())) {
  if (state.referenceGuide) return referencePositionCue(analysis, state.referenceGuide.personId, state.referenceGuide.box);
  return state.stream ? capturePositionHint(analysis, state.composition, state.peopleTargets, positionOptions()) : '';
}

function referenceCaptureHint() {
  if (!state.referenceGuide) return '';
  return state.guidePending ? '请先确认已完成动作指导。' : currentPositionHint();
}

const visiblePeople = () => state.vision?.people ?? [];
const personName = id => `人物 ${id}`;
const percent = n => `${Math.round(n * 100)}%`;
const targetName = target => target?.cells?.length ? gridLabel(target.cells) : positionLabels[target?.composition];
const targetLabel = target => target?.part === 'head' ? `头部 · ${targetName(target)}` : targetName(target);

function missingTargets() {
  return [...state.peopleTargets.keys()].filter(id => !visiblePeople().some(person => person.id === id));
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function updatePeopleList(container, ids, create, update) {
  const existing = new Map([...container.children].map(node => [Number(node.dataset.personId), node]));
  for (const [index, id] of ids.entries()) {
    const node = existing.get(id) ?? create(id);
    node.dataset.personId = id;
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] ?? null);
    update(node, id);
    existing.delete(id);
  }
  existing.forEach(node => node.remove());
}

function personButton(id, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.addEventListener('click', () => selectPerson(id));
  return button;
}

function selectPerson(id) {
  if (state.referenceGuide && id !== state.referenceGuide.personId) {
    if (state.referenceGuide.poseShown) clearGuide();
    state.referenceGuide.personId = id;
    state.referenceGuide.poseShown = false;
    voice.reset();
  }
  state.selectedPerson = id;
  renderPeople();
  updateAvailability();
}

function setPersonPositions(targets, framing) {
  if (!state.stream) { notify('请先打开电脑摄像头，再选择画面中的人物。'); return false; }
  if (targets.some(target => targetName(target) && !visiblePeople().some(person => person.id === target.id))) {
    notify('请使用画面上当前可见的人物编号。');
    return false;
  }
  state.sceneTarget = null;
  for (const { id, ...target } of targets) {
    if (targetName(target)) state.peopleTargets.set(id, target);
    else state.peopleTargets.delete(id);
  }
  state.selectedPerson = targets[0].id;
  updateGoal(framing);
  notify([targets.map(target => `${personName(target.id)} ${targetLabel(target) ?? '已清除目标'}`).join('、'), framingLabels[framing]].filter(Boolean).join(' · '));
  return true;
}

function setSceneTarget(target, framing) {
  const inCrop = cropVisionFrame(state.vision, liveCropRegion())?.people?.filter(person => person.person) ?? [];
  if (target && inCrop.length > 1) {
    if (!inCrop.some(person => person.id === state.selectedPerson)) {
      notify('请先选择裁剪框内的人物，或在指令中说出人物编号。');
      return false;
    }
    return setPersonPositions([{ id: state.selectedPerson, ...target }], framing);
  }
  if (target) state.peopleTargets.clear();
  state.sceneTarget = target;
  updateGoal(framing);
  notify(target ? `已设置${[targetLabel(target), framingLabels[framing]].filter(Boolean).join(' · ')}` : '已清除画面目标。');
  return true;
}

function togglePersonCell(cell) {
  const id = state.selectedPerson;
  const target = state.peopleTargets.get(id) ?? state.sceneTarget;
  const cells = new Set(target?.cells);
  if (!cells.delete(cell)) cells.add(cell);
  setPersonPositions([{ id, part: target?.part, cells: [...cells].sort((a, b) => a - b) }]);
}

function renderTarget(frame, target, personId) {
  const line = $('person-target-line');
  line.hidden = !target?.composition;
  if (!line.hidden) {
    line.style.left = `${(frame.x + COMPOSITION_X[target.composition] * frame.width) * 100}%`;
    line.style.top = `${frame.y * 100}%`;
    line.style.height = `${frame.height * 100}%`;
  }
  const area = $('person-target-area');
  const regions = target ? compositionRegions(target) : [];
  area.hidden = regions.length === 0;
  updatePeopleList(area, target?.cells ?? regions.map(() => -1), () => document.createElement('div'), (node, cell) => {
    const bounds = regions[target?.cells?.indexOf(cell) ?? 0];
    positionRegion(node, { x: frame.x + bounds.x * frame.width, y: frame.y + bounds.y * frame.height,
      width: bounds.width * frame.width, height: bounds.height * frame.height });
    const cells = target.cells ?? [];
    node.style.setProperty('--top', cells.includes(cell - 3) ? '0' : '2px');
    node.style.setProperty('--right', cell % 3 < 2 && cells.includes(cell + 1) ? '0' : '2px');
    node.style.setProperty('--bottom', cells.includes(cell + 3) ? '0' : '2px');
    node.style.setProperty('--left', cell % 3 > 0 && cells.includes(cell - 1) ? '0' : '2px');
  });
  const goal = $('composition-goal');
  const label = [personId && personName(personId), targetLabel(target), state.framing !== 'any' && framingLabels[state.framing]].filter(Boolean).join(' · ');
  goal.hidden = !label;
  if (label) {
    positionRegion(goal, frame);
    setText(goal.firstElementChild, `目标 · ${label}`);
  }
}

function renderPeople() {
  const analysis = state.vision;
  const region = liveCropRegion();
  const cropped = cropVisionFrame(analysis, region);
  const people = visiblePeople();
  const visible = new Map(people.map(person => [person.id, person]));
  const occluded = new Set(analysis?.occluded);
  const guideId = state.referenceGuide?.personId;
  const knownIds = guideId === null || guideId === undefined ? [] : [guideId];
  const ids = [...new Set([...visible.keys(), ...occluded, ...state.peopleTargets.keys(), ...knownIds])].sort((a, b) => a - b);
  if (!ids.includes(state.selectedPerson)) state.selectedPerson = people[0]?.id ?? ids[0] ?? null;
  const selected = visible.get(state.selectedPerson);
  const inCrop = new Map(cropped?.people?.filter(person => person.person).map(person => [person.id, person]));
  const selectedInCrop = inCrop.get(state.selectedPerson);
  if (state.referenceGuide && state.referenceGuide.personId === null && selectedInCrop) state.referenceGuide.personId = state.selectedPerson;
  const target = state.peopleTargets.get(state.selectedPerson);
  const { headTarget } = positionOptions();
  const faces = analysis?.faces ?? [];
  const peopleList = $('vision-people');
  peopleList.hidden = ids.length === 0;
  updatePeopleList(peopleList, ids, id => personButton(id, 'vision-person'), (node, id) => {
    const position = targetLabel(state.peopleTargets.get(id));
    const presence = visible.has(id) ? (inCrop.has(id) ? null : '画幅外') : occluded.has(id) ? '暂未看清' : '已离开';
    setText(node, [personName(id), position, presence].filter(Boolean).join(' · '));
    node.setAttribute('aria-pressed', id === state.selectedPerson);
  });

  updatePeopleList($('person-overlays'), people.map(person => person.id), id => {
    const box = document.createElement('div');
    box.className = 'person-box';
    const button = personButton(id, 'person-box-label');
    button.textContent = personName(id);
    box.append(button);
    return box;
  }, (box, id) => {
    const { person } = visible.get(id);
    box.classList.toggle('is-selected', id === state.selectedPerson);
    box.firstElementChild.setAttribute('aria-pressed', id === state.selectedPerson);
    positionRegion(box, person);
  });

  const showFaces = headTarget || [...state.peopleTargets.values()].some(goal => goal.part === 'head');
  updatePeopleList($('head-overlays'), showFaces ? faces.map((_, index) => index) : [], () => {
    const marker = document.createElement('div');
    marker.className = 'head-box';
    return marker;
  }, (node, index) => positionRegion(node, faces[index]));
  const speakingTarget = state.guidanceRequested && state.captureMode === 'assisted' && cropped
    ? pendingPersonTarget(cropped, state.peopleTargets) : null;
  const paintedTarget = state.sceneTarget ?? speakingTarget?.target ?? target
    ?? (state.captureMode === 'assisted' && state.stream && !state.peopleTargets.size ? { composition: state.composition } : null);
  renderTarget(region, paintedTarget, speakingTarget?.id ?? (target ? state.selectedPerson : null));
  renderReferenceGuide(region, cropped);

  $('vision-head-target').hidden = !state.sceneTarget;
  setText($('vision-head-label'), state.sceneTarget ? `目标 · ${targetLabel(state.sceneTarget)}` : '');
  $('vision-positions').hidden = state.selectedPerson === null;
  const editorTarget = target ?? state.sceneTarget;
  setText($('vision-selected'), state.sceneTarget ? '画面构图位置' : state.selectedPerson === null ? ''
    : `${personName(state.selectedPerson)}的${target?.part === 'head' ? '头部' : '构图'}位置`);
  for (const button of $('vision-positions').querySelectorAll('[data-person-position]')) {
    const position = button.dataset.personPosition;
    button.disabled = position ? !selected : !target;
    if (position) button.setAttribute('aria-pressed', position === editorTarget?.composition);
  }
  for (const button of $('vision-positions').querySelectorAll('[data-person-cell]')) {
    button.disabled = !selected;
    button.setAttribute('aria-pressed', Boolean(editorTarget?.cells?.includes(Number(button.dataset.personCell))));
  }
  const metrics = selectedInCrop ? `画幅内中心 ${percent(selectedInCrop.position.x)} / ${percent(selectedInCrop.position.y)} · 面积占比 ${percent(selectedInCrop.occupancy)}` : '';
  setText($('vision-metrics'), metrics);
  let advice = analysis?.message || '';
  if (headTarget || target?.part === 'head') {
    advice = advice || (currentPositionHint(cropped) ? '头部位置按裁剪框内的脸部中心判断。' : '头部目标已达成，可以开始拍摄。');
  } else if (selectedInCrop && (target || inCrop.size === 1)) {
    const description = composeAdvice({ ...cropped, person: selectedInCrop.person }, {
      composition: state.composition, framing: state.framing, ...state.sceneTarget, ...target,
    });
    advice = [description.horizontal, description.framing, description.adjustment?.text].filter(Boolean).join(' · ');
  } else if (selected && !selectedInCrop) {
    advice = `${personName(selected.id)}在裁剪框外，可以移动裁剪框或调整取景。`;
  } else if (selected) {
    advice = `为${personName(selected.id)}选一个位置或多选九宫格，也可以说「人物${selected.id}左下四格」。`;
  } else if (target && analysis?.status !== 'error') {
    advice = `${personName(state.selectedPerson)}暂时不在画面里。可以等人物回来，或清除目标。`;
  }
  $('vision-advice').hidden = Boolean(state.referenceGuide);
  setText($('vision-advice'), advice);
}

function showVisionReading(analysis) {
  const previousStatus = state.vision?.status;
  state.vision = analysis;
  if (state.pendingFraming && analysis?.sceneJpeg) {
    const visible = new Set(visiblePeople().map(person => person.id));
    for (const id of state.pendingFraming.validIds) if (!visible.has(id)) state.pendingFraming.validIds.delete(id);
  }
  const labels = {
    loading: '正在加载人物检测', waiting: '等待新画面', empty: '未检测到人物',
    acquiring: '正在确认人物', reacquiring: '正在重新确认人物',
    lost: '目标丢失', moving: '位置实时更新', stable: '已站稳', error: '人物检测暂不可用',
  };
  const missing = missingTargets();
  const count = visiblePeople().length;
  $('vision-summary').hidden = !analysis;
  const missingLabel = missing.length && missing.every(id => analysis?.occluded?.includes(id)) ? '暂未看清' : '不在画面中';
  const label = !analysis ? '' : count
    ? `已检测到 ${count} 人 · ${missing.length ? missing.map(personName).join('、') + missingLabel : labels[analysis.status]}`
    : positionOptions().headTarget && analysis.faces?.length ? `检测到 ${analysis.faces.length} 个头部位置` : labels[analysis.status];
  setText($('vision-status'), label);
  renderPeople();
  if (state.page === 'studio' && state.stream && state.online && !document.hidden
      && !state.stopped && !state.capturePending && !state.guidePending && !state.deviceAction && !ai.pending) {
    const cropped = cropVisionFrame(analysis, liveCropRegion());
    if (state.referenceGuide) {
      const cue = currentPositionHint(cropped);
      if (!cue && !state.referenceGuide.poseShown && !voice.busy) {
        state.referenceGuide.poseShown = true;
        showGuide(state.referenceGuide.poseTip, true);
      } else voice.observe(cropped?.detected ? cue : '');
    } else if (state.guidanceRequested) {
      voice.observe(liveCompositionCue(cropped, state.composition, state.peopleTargets, positionOptions()));
    } else voice.observe('');
  } else voice.observe('');
  if (state.autoCenter && analysis && (analysis.status === 'lost' || analysis.occluded?.includes(state.autoCenter.person))) {
    notify('自动构图暂停：指定人物已离开画面。', true);
    stopAll();
  }
  if (analysis?.status === 'lost' && previousStatus !== 'lost') {
    if (state.device?.mode === 'SO101' && state.deviceAction) stopAll();
  }
  updateAvailability();
}

async function pollStatus() {
  if (polling || state.stopPhase || state.deviceAction || state.capturePending) return;
  polling = true;
  const epoch = state.epoch;
  try {
    await syncDevice(await deviceApi.status(), epoch);
  } catch {
    if (epoch !== state.epoch) return;
    const wasOnline = state.online;
    state.online = false;
    endReferenceGuide();
    state.stopResetConfirmed = false;
    // 设备断连暂停构图与拍摄，用户问答的合成/播放继续独立完成。
    state.guidanceRequested = false;
    cancelCapture();
    $('service-status').textContent = '控制服务未连接';
    $('service-dot').classList.add('offline');
    $('preview-state').textContent = '等待控制服务';
    updateAvailability();
    if (wasOnline) notify('控制服务断开，拍摄已取消。请检查 Spring Boot 服务。', true);
  } finally {
    polling = false;
  }
}

function syncCrop() {
  const region = liveCropRegion();
  positionRegion($('live-crop'), region);
  positionRegion($('thirds-grid'), region);
  setText($('crop-zoom'), `${state.crop.zoom.toFixed(2)}×`);
  document.querySelectorAll('[data-ratio]').forEach(button => {
    button.classList.toggle('selected', button.dataset.ratio === state.crop.ratio);
    button.setAttribute('aria-pressed', button.dataset.ratio === state.crop.ratio);
  });
  for (const key of ['composition', 'framing']) {
    document.querySelectorAll(`[data-${key}]`).forEach(button => {
      button.classList.toggle('selected', button.dataset[key] === state[key]);
      button.setAttribute('aria-pressed', button.dataset[key] === state[key]);
    });
  }
  renderPeople();
  updateAvailability();
}

function changeCrop() {
  cancelCapture();
  voice.observe('');
  ai.invalidateScene();
  syncCrop();
}

function updateGoal(framing, positionRequested = false) {
  endReferenceGuide();
  if (framing) state.framing = framing;
  state.guidanceRequested = voice.enabled && (positionRequested || Boolean(state.sceneTarget)
    || state.peopleTargets.size > 0 || state.framing !== 'any');
  cancelCapture();
  voice.reset();
  syncCrop();
}

function compose(composition, framing) {
  if (composition) {
    state.composition = composition;
    state.sceneTarget = null;
    state.peopleTargets.clear();
  }
  updateGoal(framing, Boolean(composition));
  notify(`已设置${[positionLabels[composition], framingLabels[framing]].filter(Boolean).join(' · ')}。`);
}

function setRatio(ratio) {
  if (state.crop.ratio === ratio) return;
  state.crop.ratio = ratio;
  changeCrop();
}

function cancelCapture() {
  if (state.capturePending) {
    state.epoch++;
    clearTimeout(state.timer);
    state.timer = null;
    state.capturePending = false;
    $('countdown-overlay').hidden = true;
    $('preview-state').textContent = '拍摄已取消';
    updateAvailability();
  }
}

async function stopAll(cancelControl = false) {
  if (state.stopPhase) return;
  const pendingAction = state.deviceAction;
  state.autoCenter = null;
  const pendingArm = state.armPending && pendingAction;
  state.epoch++;
  state.stopPhase = 'stopping';
  state.stopIssue = '';
  state.stopResetConfirmed = false;
  state.stopped = true;
  cancelCapture();
  const epoch = state.epoch;
  ai.cancel('已停止等待 AI 分析，可在准备好后再次请求。');
  endReferenceGuide();
  clearGuide();
  speech.stop();
  if (voice.enabled) setVoiceEnabled(false, '语音指导已停止，可再次开启。');
  $('countdown-overlay').hidden = true;
  setText($('preview-state'), '正在停止');
  updateAvailability();
  // 停止请求独立直达控制端，不经过语音或构图逻辑。
  try {
    let stopped = await deviceApi.stop();
    // If the arm request completed after the first stop, lock it again.
    if (pendingArm && (await pendingArm.catch(() => null))?.state === 'IDLE') stopped = await deviceApi.stop();
    if (!stopped.connected || stopped.state !== 'STOPPED') throw new Error('控制端未返回已停止状态');
    if (!await syncDevice(stopped, epoch)) return;
    if (stopped.mode !== 'MOCK' || stopped.so101) {
      notify(cancelControl && stopped.mode === 'SO101'
        ? '已取消实机操控，机械臂保持当前位置。重新操控前请确认中立位。'
        : '已停止，倒计时和人物指导已取消。');
      return;
    }
    state.stopPhase = 'resetting';
    setText($('preview-state'), '模拟机位复位中');
    updateAvailability();
    // 等先前已发出的操作收尾，避免较晚执行的模拟微调覆盖复位。
    if (pendingAction) await pendingAction.catch(() => {});
    const restored = await deviceApi.home();
    if (restored.mode !== 'MOCK' || !restored.connected || restored.state !== 'IDLE' || restored.x !== 0 || restored.y !== 0) {
      throw new Error('控制端未确认模拟机位已回到初始位置');
    }
    state.stopped = false;
    state.stopResetConfirmed = true;
    if (!await syncDevice(restored, epoch)) return;
    setText($('preview-state'), '等待拍摄');
    notify('已取消当前操作，模拟机位已复位。可以继续拍摄。');
  } catch (error) {
    const failure = state.stopPhase === 'resetting' ? '模拟机位复位未确认' : '控制端停止未确认';
    state.stopIssue = failure;
    setText($('service-status'), failure);
    $('service-dot').classList.add('offline');
    setText($('preview-state'), failure);
    notify(`${failure}：${error.message}`, true);
  } finally {
    state.stopPhase = null;
    updateAvailability();
  }
}

async function move(direction, source) {
  if (state.referenceGuide) return notify('请先结束参考图指导，再调整机位。');
  if (state.wristCamera) {
    if (source !== 'voice') return notify('机位调整使用语音指令。', true);
    if (!state.neutralRevision || !state.stream) return notify('请先确认中立位并开启腕部摄像头。', true);
    if (state.device?.mode !== 'SO101') return notify('实机控制端尚未接入，语音指令未执行。', true);
    if (state.device.state !== 'IDLE') return notify('请先启用实机语音控制并等待机械臂停稳。', true);
    if (direction.startsWith('PITCH_') && !state.device.directions?.includes(direction)) return notify('当前采样尚未开启腕部俯仰。', true);
  }
  if (!state.online || state.stopped || state.deviceAction || state.capturePending || state.guidePending || state.autoCenter) {
    notify('当前不能调整机位，请等待拍摄、指导或复位完成。', true);
    return;
  }
  const epoch = ++state.epoch;
  voice.cancel();
  if (state.wristCamera) ai.cancel('已收到机位微调口令。');
  state.stopResetConfirmed = false;
  const action = state.deviceAction = deviceApi.move(direction, 1, source);
  updateAvailability();
  $('preview-state').textContent = state.wristCamera ? '实机机位调整' : '模拟机位调整';
  try {
    const device = await action;
    if (epoch !== state.epoch) return;
    if (!await syncDevice(device, epoch)) return;
    $('preview-state').textContent = device.so101 || device.mode === 'SO101' ? device.message : '模拟微调完成';
    if (device.mode === 'SO101' && device.state === 'IDLE') {
      const label = { LEFT: '左转', RIGHT: '右转', PITCH_UP: '抬头', PITCH_DOWN: '低头' }[direction];
      notify(`已${label}微调一步。请看取景画面，确认构图后再说「拍照」。`);
      return true;
    }
  } catch (error) {
    if (epoch === state.epoch) { $('preview-state').textContent = '调整暂停'; notify(error.message, true); }
  } finally {
    state.deviceAction = null;
    updateAvailability();
  }
}

async function armAtNeutral() {
  const calibration = state.calibration;
  if (state.page !== 'settings' || calibration?.phase !== 'VERIFIED' || !calibration.revision
      || $('so101-arm').hidden || $('so101-arm').disabled) return;
  state.armError = '';
  const epoch = ++state.epoch;
  state.armPending = true;
  const action = state.deviceAction = deviceApi.arm();
  updateAvailability();
  try {
    const device = await action;
    if (epoch !== state.epoch) return;
    if (!device.connected || device.mode !== 'SO101' || device.state !== 'IDLE' || device.torqueHeld !== true) {
      throw new Error(device.message || '未确认舵机已保持，请继续托稳机械臂。');
    }
    state.neutralRevision = calibration.revision;
    state.stopped = false;
    state.stopIssue = '';
    if (await syncDevice(device, epoch)) {
      showCalibration(state.calibration);
      notify('舵机已确认保持，语音控制已启用。返回拍摄页后打开麦克风。');
    }
  } catch (error) {
    if (epoch === state.epoch) {
      state.armError = error.message;
      notify(error.message, true);
    }
  } finally {
    state.armPending = false;
    state.deviceAction = null;
    updateAvailability();
  }
}

async function releaseRealTorque() {
  if (!state.online || state.device?.mode !== 'SO101' || state.device.state !== 'STOPPED'
      || state.device.torqueHeld !== true || state.stopPhase || state.deviceAction || state.releasePending) return;
  if (!window.confirm('请先用稳固支撑物托住机械臂，手指避开关节和夹爪。确认已支撑好并可安全卸力？')) return;
  state.releasePending = true;
  speech.stop();
  setVoiceEnabled(false);
  cancelCapture();
  const epoch = ++state.epoch;
  state.neutralRevision = null;
  showCalibration(state.calibration);
  const action = state.deviceAction = deviceApi.release();
  updateAvailability();
  try {
    const device = await action;
    if (epoch !== state.epoch) return;
    if (device.state !== 'STOPPED' || device.torqueHeld !== false) throw new Error('控制端未确认六轴卸力');
    if (await syncDevice(device, epoch)) notify('已结束操控，六轴均已卸力。');
  } catch (error) {
    if (epoch === state.epoch) notify(`${error.message}。请继续托稳机械臂。`, true);
  } finally {
    state.releasePending = false;
    state.deviceAction = null;
    updateAvailability();
  }
}

async function home() {
  if (state.referenceGuide) return notify('请先结束参考图指导，再调整机位。');
  if (state.wristCamera) return notify('实机回中立位需要现场确认。', true);
  if (state.stopPhase || state.deviceAction || state.guidePending) return notify('请等待当前操作完成。');
  cancelCapture();
  const epoch = ++state.epoch;
  state.stopResetConfirmed = false;
  const action = state.deviceAction = deviceApi.home();
  updateAvailability();
  try {
    const device = await action;
    if (epoch !== state.epoch) return;
    state.stopped = false;
    state.stopIssue = '';
    if (!await syncDevice(device, epoch)) return;
    $('preview-state').textContent = '等待拍摄';
    notify(device.message);
  } catch (error) { if (epoch === state.epoch) notify(error.message, true); }
  finally { state.deviceAction = null; updateAvailability(); }
}

async function capture() {
  if (state.page !== 'studio') return;
  if (state.calibrationPending) return notify('请等待校准任务更新。', true);
  if (!state.online || state.stopped || state.deviceAction || state.capturePending || state.cameraPending || !state.stream || video.readyState < 2) {
    notify('暂时无法拍摄，请检查控制服务或等待当前操作完成。', true);
    return;
  }
  const referenceHint = referenceCaptureHint();
  if (referenceHint) return notify(referenceHint, true);
  if (state.photos.length >= 12) return notify('本次最多保留 12 张。请先下载，刷新页面后开启新一轮拍摄。');
  clearGuide();
  voice.cancel();
  ai.cancel('已开始拍摄，可在下一次取景时重新分析。');
  state.stopResetConfirmed = false;
  state.capturePending = true;
  const epoch = ++state.epoch;
  updateAvailability();
  try {
    await requireCalibration();
    if (state.wristCamera && !state.stream) throw new Error('腕部摄像头画面不可用');
    if (epoch !== state.epoch) return;
    const device = await deviceApi.status();
    if (epoch !== state.epoch) return;
    if (!device.connected || device.state !== 'IDLE') throw new Error('控制端尚未就绪，拍摄已取消');
    const armHint = realCaptureHint(device);
    if (armHint) throw new Error(armHint);
    if (!await syncDevice(device, epoch)) return;
    const deadline = performance.now() + Number($('delay').value) * 1000;
    const tick = async () => {
      if (epoch !== state.epoch) return;
      const timeLeft = deadline - performance.now();
      if (timeLeft > 0) {
        const remaining = Math.ceil(timeLeft / 1000);
        $('countdown-overlay').textContent = remaining;
        $('countdown-overlay').hidden = false;
        $('preview-state').textContent = '拍摄倒计时';
        state.timer = setTimeout(tick, timeLeft - (remaining - 1) * 1000);
        return;
      }
      try {
        await requireCalibration();
        if (state.wristCamera && !state.stream) throw new Error('腕部摄像头画面不可用');
        if (epoch !== state.epoch) return;
        const current = await deviceApi.status();
        if (epoch !== state.epoch) return;
        if (!current.connected || current.state !== 'IDLE') throw new Error('控制端状态变化，已取消拍摄');
        const armHint = realCaptureHint(current);
        if (armHint) throw new Error(armHint);
        if (!state.stream || video.readyState < 2) throw new Error('摄像头画面不可用，已取消拍摄');
        $('countdown-overlay').hidden = true;
        const original = document.createElement('canvas');
        original.width = preview.width;
        original.height = preview.height;
        const context = original.getContext('2d');
        drawCameraFrame(context);
        const photo = { id: Date.now(), original, crop: { ...state.crop } };
        state.photos.unshift(photo);
        renderGallery();
        $('preview-state').textContent = '已拍摄';
        notify('已拍摄。可以继续拍，或点「完成拍摄」去选片。');
      } catch (error) {
        if (epoch === state.epoch) { $('preview-state').textContent = '拍摄暂停'; notify(error.message, true); }
      }
      finally {
        if (epoch === state.epoch) {
          state.capturePending = false;
          state.timer = null;
          $('countdown-overlay').hidden = true;
          updateAvailability();
        }
      }
    };
    tick();
  } catch (error) { if (epoch === state.epoch) { cancelCapture(); notify(error.message, true); } }
}

function retake() {
  $('photo-dialog').close();
  capture();
}

function renderGallery() {
  $('gallery-empty').hidden = state.photos.length > 0;
  $('photo-count').textContent = state.photos.length;
  $('gallery-count').textContent = String(state.photos.length).padStart(2, '0');
  setText($('shot-count'), `本次已拍 ${state.photos.length} 张`);
  $('photo-list').replaceChildren();
  state.photos.forEach((photo, index) => {
    const number = state.photos.length - index;
    const card = document.createElement('article');
    card.className = 'photo-card';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'photo-card-preview';
    button.setAttribute('aria-label', `查看第 ${number} 张成片`);
    const img = document.createElement('img');
    img.id = `photo-thumbnail-${photo.id}`;
    img.src = renderCrop(photo.original, photo.crop).toDataURL('image/jpeg', .85);
    img.alt = `第 ${number} 张裁剪成片`;
    button.append(img);
    button.addEventListener('click', () => openPhoto(photo));
    const label = document.createElement('div');
    label.className = 'photo-card-info';
    const name = document.createElement('span');
    name.textContent = `作品 ${String(number).padStart(2, '0')}`;
    const viewOriginal = document.createElement('button');
    viewOriginal.type = 'button';
    viewOriginal.setAttribute('aria-label', `查看原片，作品 ${number}`);
    viewOriginal.textContent = '查看原片';
    viewOriginal.addEventListener('click', () => openPhoto(photo, 'original'));
    label.append(name, viewOriginal);
    card.append(button, label);
    $('photo-list').append(card);
  });
}

function openPhoto(photo, view = 'crop') {
  state.selected = photo;
  state.draft = { ...photo.crop };
  state.undo = [];
  const canvas = $('editor-canvas');
  canvas.width = photo.original.width;
  canvas.height = photo.original.height;
  $('editor-stage').style.setProperty('--photo-ratio', canvas.width / canvas.height);
  canvas.getContext('2d').drawImage(photo.original, 0, 0);
  showPhotoView(view);
  $('photo-dialog').showModal();
  document.querySelector(`[data-photo-view="${view}"]`).focus();
}

function photoCrop() {
  return $('photo-dialog').dataset.view === 'edit' ? state.draft : state.selected.crop;
}

function showPhotoView(view) {
  $('photo-dialog').dataset.view = view;
  for (const button of document.querySelectorAll('[data-photo-view]')) {
    button.setAttribute('aria-pressed', button.dataset.photoView === view);
  }
  const editing = view === 'edit';
  $('photo-source').hidden = view === 'crop';
  $('photo-crop-preview').hidden = view === 'original';
  $('editor-crop').hidden = !editing;
  $('editor-grid').hidden = !editing || !$('grid-toggle').checked;
  $('editor-controls').hidden = !editing;
  $('download-original').hidden = view !== 'original';
  $('download-crop').hidden = view === 'original';
  setText($('photo-status'), '');
  syncEditor();
}

function syncEditor() {
  if (!state.selected) return;
  const { original } = state.selected;
  const view = $('photo-dialog').dataset.view;
  if (view === 'edit') {
    const region = cropRegion(original.width, original.height, state.draft);
    positionRegion($('editor-crop'), region);
    positionRegion($('editor-grid'), region);
    $('editor-ratio').value = state.draft.ratio;
    $('editor-zoom').value = state.draft.zoom;
    $('undo-crop').disabled = state.undo.length === 0;
  }
  const displayed = view === 'original' ? original : renderCrop(original, photoCrop(), $('cropped-canvas'));
  if (view !== 'original') displayed.style.setProperty('--crop-ratio', displayed.width / displayed.height);
  const title = { crop: '裁剪成片', edit: '调整裁剪', original: '原片' }[view];
  setText($('photo-title'), `${title} · ${displayed.width} × ${displayed.height}`);
}

function rememberCrop() { state.undo.push({ ...state.draft }); if (state.undo.length > 30) state.undo.shift(); }

function saveCrop() {
  const { id } = state.selected;
  state.selected.crop = { ...state.draft };
  state.undo = [];
  showPhotoView('crop');
  $(`photo-thumbnail-${id}`).src = $('cropped-canvas').toDataURL('image/jpeg', .85);
  setText($('photo-status'), '已更新「本次拍摄」里的成片。请点「下载成片」保存到本机。');
  document.querySelector('[data-photo-view="crop"]').focus();
}

function download(canvas, kind) {
  const photoId = state.selected.id;
  canvas.toBlob(blob => {
    if (!blob) return setText($('photo-status'), '导出失败，请重试。');
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `LensMind-${photoId}-${kind}.jpg`;
    anchor.click();
    if (state.selected?.id === photoId) setText($('photo-status'), '已发起下载，可在浏览器的下载记录中查看文件位置。');
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }, 'image/jpeg', .95);
}

const guides = ['请看向镜头，轻轻放松肩膀。', '请将你的右肩稍稍向后转。', '请稍微抬起下巴，保持自然微笑。'];

function clearGuide() {
  if (state.guidePending) {
    voice.cancel();
    setText($('preview-state'), '等待拍摄');
  }
  state.guidePending = false;
  $('guide-done').hidden = true;
  $('guide-panel').hidden = true;
}

function showGuide(text, fromModel = false) {
  state.stopResetConfirmed = false;
  state.guidePending = true;
  $('guide-panel').hidden = false;
  setText($('guide-text'), `${fromModel ? '模型建议' : '动作建议'} · ${text}`);
  $('guide-done').hidden = false;
  $('preview-state').textContent = '人物指导 · 机位保持静止';
  updateAvailability();
  voice.speak(text);
}

function guide(text) {
  if (state.referenceGuide) return notify('请跟随当前的参考图指导。');
  if (state.stopped || state.deviceAction || state.capturePending) return notify('请等待拍摄或复位完成。');
  if (state.guidePending) return notify('完成当前建议后，可以说「已完成」或点「已完成，继续」。');
  state.guide = (state.guide + 1) % guides.length;
  showGuide(guides[state.guide]);
}

function completeGuide() {
  if (!state.guidePending) return notify('当前没有待确认的动作建议。');
  clearGuide();
  updateAvailability();
  notify('已完成动作指导，请继续取景。');
  const ready = state.referenceGuide && !$('capture-button').disabled;
  voice.speak(ready ? '站位符合要求。准备好后可以说「拍摄」。' : '收到，动作指导完成。');
}

function describeReferencePlan(plan) {
  if (!plan || !CROP_RATIOS.includes(plan.ratio) || !Object.hasOwn(framingLabels, plan.framing)
      || !Array.isArray(plan.cells) || plan.cells.length > 9
      || plan.cells.some(cell => !Number.isInteger(cell) || cell < 0 || cell > 8)
      || (plan.cells.length ? plan.composition !== null : !Object.hasOwn(positionLabels, plan.composition))
      || typeof plan.poseTip !== 'string' || !plan.poseTip.trim()) return '';
  return [cropRatioLabel(plan.ratio), framingLabels[plan.framing], targetLabel(plan)].join(' · ');
}

function applyReferencePlan(plan) {
  if (state.page !== 'studio' || document.hidden || !cameraCropSource()) return notify('请先开启摄像头，再应用拍摄方案。', true);
  if (!state.online || state.stopped || state.stopPhase || state.capturePending || state.deviceAction
      || state.device?.state === 'MOVING' || state.autoCenter || (state.guidePending && !state.referenceGuide)) {
    return notify('请等机位和当前拍摄操作就绪，再应用方案。', true);
  }
  ai.cancel('');
  endReferenceGuide();
  setCaptureMode('assisted');
  const target = plan.cells.length ? { cells: plan.cells } : { composition: plan.composition };
  state.peopleTargets.clear();
  state.sceneTarget = target;
  if (plan.composition) state.composition = plan.composition;
  state.framing = plan.framing;
  state.crop.ratio = plan.ratio;
  state.guidanceRequested = false;
  state.referenceGuide = { box: referencePersonBox(plan), poseTip: plan.poseTip, poseShown: false, personId: state.selectedPerson };
  $('live-crop').hidden = false;
  changeCrop();
  syncVoicePreference();
  voice.reset();
  if (voice.enabled) voice.speak('拍摄方案已应用，请对准虚线人物框。');
  else showVoiceStatus('语音播报已关闭，可在「设置 → 语音服务」开启。');
  notify(`已应用 ${describeReferencePlan(plan)}`);
}

function renderReferenceGuide(region, cropped) {
  const guide = state.referenceGuide;
  const marker = $('reference-person-frame');
  marker.hidden = $('reference-guide').hidden = !guide;
  if (!guide) return;
  const { x, y, width, height } = guide.box;
  positionRegion(marker, { x: region.x + x * region.width, y: region.y + y * region.height,
    width: width * region.width, height: height * region.height });
  const cue = currentPositionHint(cropped);
  marker.classList.toggle('is-aligned', !cue);
  setText(marker.firstElementChild, cue ? '人物站位' : '站位已对齐');
  setText($('reference-guide-cue'), cue || (state.guidePending ? guide.poseTip
    : guide.poseShown ? '站位已对齐。准备好后可以说「拍摄」。' : '站位已对齐，即将给出动作提示。'));
}

function endReferenceGuide() {
  if (!state.referenceGuide) return;
  if (state.referenceGuide.poseShown) clearGuide();
  state.referenceGuide = null;
  $('live-crop').hidden = !settings.preferences.frame;
  voice.reset();
  renderPeople();
  updateAvailability();
}

function applyAssistantSettings(settings, cropChanged) {
  if (!settings) return '';
  const framing = Object.hasOwn(framingLabels, settings.framing) ? settings.framing : undefined;
  const composition = Object.hasOwn(positionLabels, settings.composition) ? settings.composition : undefined;
  const cells = Array.isArray(settings.cells) && settings.cells.length > 0 && settings.cells.length <= 9
    && settings.cells.every(cell => Number.isInteger(cell) && cell >= 0 && cell <= 8) ? [...new Set(settings.cells)] : null;
  const part = settings.part === 'head' ? 'head' : undefined;
  const applied = [];
  if (!cropChanged && CROP_RATIOS.includes(settings.ratio)) {
    setRatio(settings.ratio);
    applied.push(`${cropRatioLabel(state.crop.ratio)}画幅`);
  }
  if (cells || (part && composition)) {
    const target = cells ? { cells, part } : { composition, part };
    if (setSceneTarget(target, framing)) applied.push(targetLabel(target), framingLabels[framing]);
  } else if (composition || framing) {
    compose(composition, framing);
    applied.push(positionLabels[composition], framingLabels[framing]);
  }
  if (!cropChanged && (settings.zoom === 'in' || settings.zoom === 'out') && zoomCrop(settings.zoom === 'in' ? .15 : -.15)) {
    applied.push(`${state.crop.zoom.toFixed(2)} 倍数字裁剪`);
  }
  return applied.filter(Boolean).join(' · ');
}

function receiveAdvice(result, { pose, applySettings, cropChanged, sceneChanged }) {
  const canReply = state.page === 'studio' && !document.hidden;
  if (!canReply) return null;
  const canApply = !state.stopped && !state.capturePending && !state.deviceAction;
  const confirmation = applySettings && result.settings
    ? (canApply ? applyAssistantSettings(result.settings, cropChanged) : '') : null;
  if (confirmation !== null) {
    const summary = confirmation ? `当前设置：${confirmation}。` : cropChanged ? '取景已手动调整，继续使用当前设置。' : '当前画幅和构图设置保持原样。';
    voice.speak(result.feedback || summary);
    return summary;
  }
  if (sceneChanged) return null;
  const text = result.feedback || result.steps[0] || result.summary;
  if (pose && canApply && !state.guidePending && !state.referenceGuide) showGuide(text, true);
  else if (!state.guidePending || result.feedback) {
    const hint = /(?:现在|可以|直接|开始)\s*拍(?:照|摄|了)/.test(result.summary) ? currentPositionHint() : '';
    voice.speak(result.feedback || hint || result.summary);
  }
  return null;
}

function zoomCrop(delta) {
  const zoom = clamp(state.crop.zoom + delta, MIN_ZOOM, MAX_ZOOM);
  if (zoom === state.crop.zoom) {
    notify(delta > 0 ? '数字裁剪已放到最大。' : '数字裁剪已缩到最小。');
    return false;
  }
  state.crop.zoom = zoom;
  changeCrop();
  notify('已调整数字裁剪，未移动机位。');
  return true;
}

function cameraCenterReading(goal) {
  const frame = state.vision;
  if (!state.stream || !frame?.sceneJpeg || Date.now() - frame.timestamp > MAX_FRAME_AGE) {
    throw new Error('等待腕部取景和人物检测更新后再试。');
  }
  const people = visiblePeople();
  if (goal.id === null && people.length > 1) throw new Error('画面里有多个人，请指定人物编号。');
  const person = goal.id === null ? people[0] : people.find(person => person.id === goal.id);
  if (!person) throw new Error('取景中暂未检测到指定人物。');
  const crop = liveCropRegion();
  // Use the unclipped detection centre relative to the selected crop.
  const position = { x: (person.position.x - crop.x) / crop.width, y: (person.position.y - crop.y) / crop.height };
  if (!(position.x >= 0 && position.x <= 1 && position.y >= 0 && position.y <= 1)) {
    throw new Error('指定人物的中心在当前裁剪框外，请扩大取景范围再试。');
  }
  return { frame, person: person.id, position };
}

async function planCameraCenter(goal) {
  if (state.referenceGuide) return notify('请先结束参考图指导，再调整机位。');
  if (state.autoCenter) return notify('正在自动构图。说「停止」可取消。');
  let run;
  let yawSteps = 0;
  const maxYawSteps = 30;
  try {
    let reading = cameraCenterReading(goal);
    if (state.device?.mode !== 'SO101') return ai.planCenter(reading.frame, reading.position, goal.composition);
    if (!state.online || state.stopped || !state.neutralRevision || state.device.state !== 'IDLE'
        || !state.device.torqueHeld || !state.device.motionRevision || state.stopPhase
        || state.deviceAction || state.capturePending || state.guidePending || document.hidden) {
      return notify('请先在设置启用实机操控，等机械臂停稳后再试。');
    }
    // Pin this tracked subject and crop for the duration of the request.
    run = state.autoCenter = { person: reading.person, crop: liveCropRegion() };
    voice.cancel();
    updateAvailability();
    const maxSteps = 240;
    const deadline = Date.now() + 300000;
    const target = COMPOSITION_X[goal.composition ?? 'center'];
    let noProgress = 0;
    let yawOnly = true;
    for (let step = 0; step < maxSteps && Date.now() < deadline; step++) {
      if (state.autoCenter !== run) return;
      const crop = liveCropRegion();
      if (Object.keys(run.crop).some(key => run.crop[key] !== crop[key])) throw new Error('画幅已变更，请重新下达构图指令。');
      const distance = Math.hypot(reading.position.x - target, reading.position.y - .5);
      const proposal = await ai.planCenter(reading.frame, reading.position, goal.composition, true);
      if (!proposal || state.autoCenter !== run) return;
      const { plan } = proposal.controlPlan;
      if (!plan.actions.length) return notify(proposal.feedback);
      const direction = plan.actions[0].direction;
      const isYaw = direction === 'LEFT' || direction === 'RIGHT';
      if (isYaw && yawSteps >= maxYawSteps) return notify('本次自动构图已完成 30 步左右微调。');
      // The controller checks the frame age and motion revision again before moving.
      const action = state.deviceAction = ai.executeCenter(plan.planId);
      let result;
      try { result = await action; }
      finally { if (state.deviceAction === action) state.deviceAction = null; }
      if (state.autoCenter !== run) return;
      const stoppedAt = Date.now();
      await syncDevice(result.device, state.epoch);
      if (state.autoCenter !== run) return;
      ai.showCenterExecution(result);
      if (isYaw) yawSteps += 1;
      const frameDeadline = Math.min(deadline, stoppedAt + 2300);
      while (state.autoCenter === run && !(state.vision?.timestamp > stoppedAt) && Date.now() < frameDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (state.autoCenter !== run) return;
      if (!(state.vision?.timestamp > stoppedAt)) throw new Error('动作后未收到新取景，自动构图已结束。');
      reading = cameraCenterReading({ id: run.person });
      const nextDistance = Math.hypot(reading.position.x - target, reading.position.y - .5);
      if (nextDistance < distance - .001) {
        noProgress = 0;
        yawOnly = true;
        continue;
      }
      noProgress += 1;
      yawOnly = yawOnly && isYaw;
      if (!yawOnly && noProgress >= 4) {
        throw new Error(`含俯仰的连续 4 步微调未改善构图，已结束自动调整。`);
      }
    }
    notify(Date.now() >= deadline ? '本次自动构图已达 5 分钟时限。' : '本次自动构图已达 240 步上限。');
  } catch (error) {
    if (!run || state.autoCenter === run) {
      if (run && error.status !== 409) await stopAll();
      const message = yawSteps ? '已完成 ' + yawSteps + ' 步左右微调。' + error.message : error.message;
      notify(message, true);
    }
  } finally {
    if (run && state.autoCenter === run) {
      state.autoCenter = null;
      updateAvailability();
    }
  }
}

async function planCameraFromPrompt(text, fallback) {
  if (state.pendingFraming || state.autoCenter) {
    return notify('正在处理构图需求。可以说「停止」取消。');
  }
  const frame = state.vision;
  if (!state.stream || !frame?.sceneJpeg || Date.now() - frame.timestamp > MAX_FRAME_AGE) {
    return notify('正在等待实时取景和人物检测，请等人物框出现后重试。');
  }
  if (!ai.connected) {
    if (fallback) return planCameraCenter(fallback);
    return notify('请在设置连接摄影模型，以识别这条构图需求。');
  }
  const people = visiblePeople().map(({ id, person }) => ({
    id, x: person.x, y: person.y, width: person.width, height: person.height,
  }));
  if (!people.length) return notify('取景中暂未检测到人物。');
  const epoch = state.epoch;
  const cameraRequest = state.cameraRequest;
  const pinnedIds = people.map(person => person.id);
  const pending = state.pendingFraming = { pinnedIds, validIds: new Set(pinnedIds) };
  try {
    const goal = await ai.resolveFraming(text, frame, people);
    if (goal === undefined || state.epoch !== epoch || state.cameraRequest !== cameraRequest || state.page !== 'studio' || document.hidden) return;
    if (!goal) return notify('还不能确认要拍的人物或构图位置。');
    if (!pending.validIds.has(goal.id)) return notify('要拍的人已离开取景，请重新下达构图需求。');
    return planCameraCenter(goal);
  } catch (error) {
    if (state.epoch === epoch && state.page === 'studio') notify(error.message, true);
  } finally {
    if (state.pendingFraming === pending) state.pendingFraming = null;
  }
}

function routeCameraGoal(text) {
  if (state.page !== 'studio' || !(state.wristCamera || state.device?.so101)) return false;
  const localGoal = cameraCenterTarget(text);
  if (!localGoal && !cameraFramingRequested(text)) return false;
  void planCameraFromPrompt(text, localGoal);
  return true;
}

function runCommand(text, source) {
  if (state.page !== 'studio' || !text.trim()) return;
  syncVoicePreference();
  if (source === 'voice' && state.wristCamera) {
    const sequence = spokenPitchThenYaw(text);
    if (sequence) {
      const firstEpoch = state.epoch + 1;
      return move(sequence[0], source).then(stopped => {
        if (stopped && state.epoch === firstEpoch && state.page === 'studio' && !document.hidden) {
          return move(sequence[1], source);
        }
      });
    }
    const direction = spokenYawDirection(text) || spokenPitchDirection(text);
    if (direction) return move(direction, source);
  }
  const command = parseCommand(text, { depthMovement: Boolean(state.device?.so101 || state.wristCamera) });
  const directShutter = isSpokenShutter(text) && (command.type === 'CAPTURE' || command.type === 'RETAKE');
  const question = /[?？]|怎么|如何|能不能|为什么|什么时候|什么样|是什么/.test(text);
  const directControl = directShutter || command.type === 'GUIDE_DONE' || (!question && (command.type === 'STOP' || !ai.connected && ['MOVE', 'HOME', 'CAMERA_DISTANCE'].includes(command.type)));
  if (directControl) return executeCommand(command, text, source);
  if (!question && /参考[图照]|示例[图照]/.test(text) && /模仿|仿照|照着|照.{0,6}拍|一样|对照|看看|分析|方案/.test(text)) {
    return ai.command(text, { plan: true });
  }
  if (routeCameraGoal(text)) return;
  const localRequest = !question && !cameraFramingRequested(text) && !isAiCommand(text, command.type) && ['POSITION_PEOPLE', 'POSITION_BODY',
    'POSITION_HEAD', 'POSITION_SELECTED', 'SELECT_PERSON', 'CLEAR_HEAD_TARGET', 'ZOOM', 'COMPOSE', 'RATIO'].includes(command.type);
  if (ai.connected && !(command.type === 'GUIDE' && /预设|本地/.test(text))) {
    if (localRequest) executeCommand(command, text);
    const pose = command.type === 'GUIDE' && !/参考图|示例图/.test(text) && !state.guidePending && !state.capturePending;
    return ai.command(text, { assistant: true, pose, localRequest });
  }
  if (isAiCommand(text, command.type)) return ai.command(text);
  if (command.type === 'CAPTURE' || command.type === 'RETAKE') return notify('准备好时请直接说「拍摄」或「重拍」。');
  if (command.type === 'STOP') return notify('需要取消倒计时时，可以直接说「停止」。');
  executeCommand(command, text);
}

function executeCommand(command, text, source) {
  if (command.ratio) setRatio(command.ratio);
  switch (command.type) {
    case 'STOP': stopAll(); break;
    case 'HOME': home(); break;
    case 'CAPTURE': capture(); break;
    case 'RETAKE': retake(); break;
    case 'MOVE':
      if (state.wristCamera) return notify('请用麦克风说「相机向左转一点」或「相机向右转一点」。');
      move(command.direction, source);
      break;
    case 'CAMERA_DISTANCE': notify(`已理解相机需要${command.direction === 'NEARER' ? '靠近' : '远离'}，当前演示只支持上下左右微调。`); break;
    case 'SELECT_PERSON':
      if (visiblePeople().some(person => person.id === command.id)) selectPerson(command.id);
      else notify('请使用画面上当前可见的人物编号。');
      break;
    case 'POSITION_PEOPLE': setPersonPositions(command.targets, command.framing); break;
    case 'POSITION_HEAD': {
      const { type, framing, ratio, ...target } = command;
      setSceneTarget(target, framing);
      break;
    }
    case 'POSITION_BODY': setSceneTarget({ cells: command.cells }, command.framing); break;
    case 'CLEAR_HEAD_TARGET':
      if (state.sceneTarget?.part === 'head') setSceneTarget(null);
      else if (state.peopleTargets.get(state.selectedPerson)?.part === 'head') setPersonPositions([{ id: state.selectedPerson }]);
      else notify('当前没有选中的头部目标。');
      break;
    case 'POSITION_SELECTED':
      if (state.selectedPerson === null) setSceneTarget({ cells: command.cells });
      else setPersonPositions([{ id: state.selectedPerson, cells: command.cells }]);
      break;
    case 'GUIDE': guide(text); break;
    case 'GUIDE_DONE': completeGuide(); break;
    case 'ZOOM': zoomCrop(command.delta); break;
    case 'COMPOSE': compose(command.composition, command.framing); break;
    case 'RATIO': notify(`当前画幅为 ${cropRatioLabel(state.crop.ratio)}。`); break;
    default: notify(command.message); break;
  }
  if (command.ratio) voice.speak(`当前画幅为 ${cropRatioLabel(state.crop.ratio).replace(':', ' 比 ')}。`);
}

function showVoiceStatus(message) {
  setText($('voice-status'), message);
  $('voice-status').hidden = !message;
}

function setVoiceEnabled(enabled, message = '') {
  state.guidanceRequested = false;
  voice.setEnabled(enabled);
  showVoiceStatus(message);
}

function syncVoicePreference(preferences = settings.preferences) {
  const enabled = state.page === 'studio' && !document.hidden && preferences.voiceEnabled;
  if (voice.enabled !== enabled) setVoiceEnabled(enabled);
}

function applyPreferences(preferences) {
  $('thirds-grid').hidden = !preferences.grid;
  $('editor-grid').hidden = !preferences.grid || $('photo-dialog').dataset.view !== 'edit';
  $('live-crop').hidden = !preferences.frame && !state.referenceGuide;
  voice.configure({ rate: preferences.voiceRate, volume: preferences.voiceVolume });
  $('mic-button').disabled = !speech.available;
  syncVoicePreference(preferences);
  cancelCapture();
}

function showMicrophoneStatus({ handsFree, listening, message }) {
  const mic = $('mic-button');
  const micLabel = handsFree ? '关闭语音' : '开启语音';
  mic.classList.toggle('listening', listening);
  mic.setAttribute('aria-label', micLabel);
  mic.title = micLabel;
  mic.setAttribute('aria-pressed', handsFree);
  const provider = $('settings-asr-model').value === LOCAL_ASR_MODEL ? '本地' : $('settings-asr-model').value === 'browser' ? '浏览器' : '云端';
  const status = message || (handsFree ? (listening ? `${provider}正在听，可以说「拍摄」「停止」或「清空」。` : '正在开启麦克风…') : '');
  setText($('mic-status'), status);
  $('mic-status').hidden = !status;
}

function setupVoice() {
  const mic = $('mic-button');
  if (!voice.available) {
    setVoiceEnabled(false, '当前浏览器不支持语音播报，可以查看文字提示。');
  }
  if (!speech.available) {
    mic.disabled = true;
    speech.stop('当前浏览器不支持语音识别，可以使用文字输入。');
  }
  mic.addEventListener('click', () => {
    syncVoicePreference();
    speech.toggleHandsFree();
  });
}

function setPreviewSize(width, height) {
  if (width === preview.width && height === preview.height) return;
  preview.width = width;
  preview.height = height;
  $('viewfinder').style.aspectRatio = `${width} / ${height}`;
  setText($('resolution'), `${width} × ${height}`);
  ai.invalidateScene();
  syncCrop();
}

function fitCameraPreview() {
  if (!state.stream || !video.videoWidth || !video.videoHeight) return;
  const { width, height } = fitFrame(video.videoWidth, video.videoHeight,
    Math.min(1200, video.videoWidth), Math.min(1200, video.videoHeight));
  setPreviewSize(Math.round(width), Math.round(height));
}

function drawCameraFrame(context) {
  context.drawImage(video, 0, 0, context.canvas.width, context.canvas.height);
}

function showCameraPlaceholder(message, showRetry = false) {
  setText($('camera-status'), message);
  $('camera-placeholder').hidden = false;
  $('viewfinder').setAttribute('data-camera-waiting', '');
  $('camera-retry').hidden = !showRetry;
}
async function openCamera() {
  const cameraAllowed = state.page === 'studio' || (state.page === 'settings' && state.wristCamera);
  if (!cameraAllowed || state.cameraPending || state.stream) return;
  state.cameraError = '';
  cancelCapture();
  if (!navigator.mediaDevices?.getUserMedia) {
    state.cameraError = '请通过 localhost 或 HTTPS 打开页面后再启用摄像头。';
    showCameraPlaceholder(state.cameraError);
    updateAvailability();
    return;
  }

  const request = ++state.cameraRequest;
  state.cameraPending = true;
  showCameraPlaceholder('正在开启摄像头。如出现权限提示，请点击允许。');
  updateAvailability();
  try {
    let configuration;
    try {
      configuration = state.calibration ?? await refreshCalibration();
    } catch {
      if (request === state.cameraRequest) releaseCamera('无法读取摄像头配置，请确认控制服务已连接后重试。');
      return;
    }
    if (request !== state.cameraRequest) return;
    const wristCamera = configuration.wristCamera;
    const stream = wristCamera ? await openWristCamera(navigator.mediaDevices, wristCamera)
      : await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1200 }, height: { ideal: 800 } }, audio: false });
    if (request !== state.cameraRequest) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    state.stream = stream;
    video.srcObject = stream;
    stream.getVideoTracks().forEach(track => track.addEventListener('ended', () => {
      if (state.stream !== stream) return;
      cancelCapture();
      releaseCamera('摄像头已断开，请重新开启。');
    }));
    await video.play();
    if (request !== state.cameraRequest) return;
    fitCameraPreview();
    const draw = () => {
      if (state.stream !== stream) return;
      if (video.readyState >= 2) {
        drawCameraFrame(ctx);
        if (state.cameraPending) {
          state.cameraPending = false;
          $('camera-placeholder').hidden = true;
          $('viewfinder').removeAttribute('data-camera-waiting');
          $('source-label').textContent = wristCamera ? '◉ SO-101 腕部摄像头' : '◉ 电脑摄像头';
          preview.setAttribute('aria-label', wristCamera ? 'SO-101 腕部摄像头取景画布' : '电脑摄像头取景画布');
          updateAvailability();
        }
      }
      state.animation = requestAnimationFrame(draw);
    };
    showVisionReading({ status: 'loading', stable: false });
    state.stopVision = startVision(video, () => ({
      composition: state.composition, framing: state.framing,
      pinnedIds: new Set([
        ...state.peopleTargets.keys(),
        ...(state.pendingFraming?.pinnedIds ?? []),
        ...(state.autoCenter ? [state.autoCenter.person] : []),
        ...(state.referenceGuide?.personId ? [state.referenceGuide.personId] : []),
      ]),
      detectHeads: state.sceneTarget?.part === 'head' || [...state.peopleTargets.values()].some(target => target.part === 'head'),
    }), showVisionReading);
    draw();
  } catch (error) {
    if (request !== state.cameraRequest) return;
    const messages = {
      NotAllowedError: '摄像头权限未开启。请在浏览器中允许访问，再点「重试摄像头」。',
      NotFoundError: '未找到可用的摄像头。请检查设备连接后重试。',
      NotReadableError: '摄像头无法读取，可能被其他应用占用。请关闭占用摄像头的应用后重试。',
    };
    releaseCamera(messages[error.name] ?? (error.name === 'Error' && state.wristCamera ? error.message : '摄像头开启失败，请检查权限和设备后重试。'));
  }
}

function releaseCamera(cameraMessage = '') {
  if (state.autoCenter || state.armPending || (state.stream && state.device?.mode === 'SO101'
      && ['IDLE', 'MOVING'].includes(state.device.state) && !state.stopped)) {
    stopAll();
  }
  state.cameraRequest++;
  state.cameraPending = false;
  voice.reset();
  endReferenceGuide();
  clearGuide();
  ai.cancel('摄像头已关闭，已停止等待 AI 分析。');
  ai.invalidateScene();
  state.stopVision?.();
  state.stopVision = null;
  state.stream?.getTracks().forEach(track => track.stop());
  state.stream = null;
  cancelAnimationFrame(state.animation);
  video.srcObject = null;
  state.peopleTargets.clear();
  state.selectedPerson = null;
  showVisionReading(null);
  setPreviewSize(1200, 800);
  state.cameraError = cameraMessage;
  showCameraPlaceholder(cameraMessage || '正在开启摄像头…', Boolean(cameraMessage));
  updateAvailability();
}

// A 成员：页面事件与照片管理；B 成员替换 commands.js 和指导/视觉数据源。
document.querySelectorAll('button[data-capture-mode]').forEach(button => {
  button.addEventListener('click', () => setCaptureMode(button.dataset.captureMode));
});
document.querySelectorAll('[data-composition]').forEach(button => button.addEventListener('click', () => compose(button.dataset.composition)));
document.querySelectorAll('[data-framing]').forEach(button => button.addEventListener('click', () => compose(undefined, button.dataset.framing)));
document.querySelectorAll('[data-person-position]').forEach(button => button.addEventListener('click', () => {
  setPersonPositions([{ id: state.selectedPerson, composition: button.dataset.personPosition, part: state.peopleTargets.get(state.selectedPerson)?.part }]);
}));
document.querySelectorAll('[data-person-cell]').forEach(button => button.addEventListener('click', () => {
  togglePersonCell(Number(button.dataset.personCell));
}));
document.querySelectorAll('[data-ratio]').forEach(button => button.addEventListener('click', () => setRatio(button.dataset.ratio)));
document.querySelectorAll('[data-direction]').forEach(button => button.addEventListener('click', () => move(button.dataset.direction)));
document.querySelectorAll('[data-command]').forEach(button => button.addEventListener('click', () => { $('command-input').value = button.dataset.command; runCommand(button.dataset.command); }));
$('capture-button').addEventListener('click', capture);
$('clear-head-target').addEventListener('click', () => setSceneTarget(null));
stopButtons.forEach(button => button.addEventListener('click', handleStopButton));
$('home-button').addEventListener('click', home);
$('camera-retry').addEventListener('click', openCamera);
$('so101-settings-camera-open').addEventListener('click', openCamera);
$('command-clear').addEventListener('click', () => {
  const input = $('command-input');
  input.value = '';
  input.focus();
});
$('command-form').addEventListener('submit', event => { event.preventDefault(); runCommand($('command-input').value); });
$('guide-done').addEventListener('click', completeGuide);
$('end-reference-guide').addEventListener('click', endReferenceGuide);
$('help-button').addEventListener('click', () => $('help-dialog').showModal());
$('help-start').addEventListener('click', () => $('help-dialog').close());
$('close-help').addEventListener('click', () => $('help-dialog').close());
$('close-photo').addEventListener('click', () => $('photo-dialog').close());
document.querySelectorAll('[data-photo-view]').forEach(button => {
  button.addEventListener('click', () => showPhotoView(button.dataset.photoView));
});
$('save-crop').addEventListener('click', saveCrop);
$('editor-ratio').addEventListener('change', event => { rememberCrop(); state.draft.ratio = event.target.value; syncEditor(); });
$('editor-zoom').addEventListener('pointerdown', rememberCrop);
$('editor-zoom').addEventListener('keydown', rememberCrop);
$('editor-zoom').addEventListener('input', event => { state.draft.zoom = Number(event.target.value); syncEditor(); });
$('undo-crop').addEventListener('click', () => { if (state.undo.length) { state.draft = state.undo.pop(); syncEditor(); } });
$('download-original').addEventListener('click', () => download(state.selected.original, 'original'));
$('download-crop').addEventListener('click', () => download(renderCrop(state.selected.original, photoCrop()), 'crop'));
$('retake').addEventListener('click', () => { $('photo-dialog').close(); location.hash = 'studio'; });
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !['studio', 'settings'].includes(state.page)) return;
  event.preventDefault();
  if (event.repeat) return;
  $('help-dialog').close();
  stopAll();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { syncVoicePreference(); return; }
  if (state.autoCenter || state.armPending || (state.device?.mode === 'SO101'
      && ['IDLE', 'MOVING'].includes(state.device.state) && !state.stopped)) stopAll();
  cancelCapture();
  endReferenceGuide();
  const hadHandsFree = speech.handsFree;
  speech.stop(hadHandsFree ? '切到后台时已关闭语音。' : '');
  setVoiceEnabled(false);
});
window.addEventListener('pagehide', () => { ai.clearKey(); cloud.clearKey(); speech.stop(); setVoiceEnabled(false); releaseCamera(); });
window.addEventListener('pageshow', event => {
  if (event.persisted && state.page === 'studio') openCamera();
});
video.addEventListener('resize', fitCameraPreview);
attachDrag($('live-crop'), () => state.crop, () => ({ width: preview.width, height: preview.height }), changeCrop);
attachDrag($('editor-crop'), () => state.draft, () => ({ width: state.selected.original.width, height: state.selected.original.height }), syncEditor, rememberCrop);
syncCrop();
$('calibration-start').addEventListener('click', () => runCalibrationAction(calibrationApi.start));
$('calibration-verify').addEventListener('click', () => runCalibrationAction(calibrationApi.verify));
$('so101-arm').addEventListener('click', armAtNeutral);
$('so101-release').addEventListener('click', releaseRealTorque);
$('so101-cancel').addEventListener('click', () => {
  state.neutralRevision = null;
  showCalibration(state.calibration);
  stopAll(true);
});
$('neutral-position-confirm').addEventListener('click', () => runCalibrationAction(async () => {
  const status = await calibrationApi.status();
  if (status.phase === 'VERIFIED' && status.revision) state.neutralRevision = status.revision;
  return status;
}));
$('calibration-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('calibration-command').textContent);
    notify('已复制校准命令。');
  } catch {
    notify('请手动选中并复制校准命令。');
  }
});
setupVoice();
applyPreferences(settings.preferences);
cloud.refresh();
window.addEventListener('hashchange', () => showPage());
showPage(false);
updateAvailability();
pollStatus();
refreshCalibration().catch(error => notify(error.message, true));
setInterval(pollStatus, 4000);
