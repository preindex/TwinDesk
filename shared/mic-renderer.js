// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Hidden microphone window (shared/mic.js): sends this computer's microphone (offers `mic.offer`),
// and plays the other computer's into the output apps take as a microphone (the TwinDesk
// Microphone on Linux, a virtual cable elsewhere, else the speakers). Opus mono, voice settings on.
'use strict';

const T = window.MacShareProtocol.T;
const api = window.mic;
const player = document.getElementById('play');
const CABLE = /CABLE Input|VB-Audio|BlackHole|Loopback Audio|Soundflower|Virtual Cable/i;

let recv = null; // {pc, session, pending, playing}
let send = null; // {pc, session, stream, pending, connected}
let error = '';
let want = { input: '', output: '', virtual: '' }; // devices picked (ids), the Linux microphone's name
let into = '';
let outError = ''; // the output picked couldn't be used: said until it can
let devices = { inputs: [], outputs: [] };

function report() {
  api.state({ sending: !!(send && send.connected), receiving: !!(recv && recv.playing), error: error || outError, outError, into, ...devices, lossless: { in: !!(recv && recv.lossless), out: !!(send && send.lossless) } });
}

async function listDevices() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const pick = (kind) => all.filter((d) => d.kind === kind && d.deviceId !== 'communications').map((d) => ({ id: d.deviceId, label: d.label || (kind === 'audioinput' ? 'Microphone' : 'Speaker') }));
    devices = { inputs: pick('audioinput'), outputs: pick('audiooutput') };
  } catch (_) { /* keep the last */ }
  return devices;
}

// Where the other computer's microphone plays: the output picked, else the TwinDesk Microphone's
// sink (Linux), else a virtual cable, else the default output.
let routing = 0; // the last routeOutput
async function routeOutput() {
  const { outputs } = await listDevices();
  let d = want.output && outputs.find((o) => o.id === want.output);
  if (!d && want.virtual) d = outputs.find((o) => /TwinDesk.Microphone.output/i.test(o.label));
  if (!d) d = outputs.find((o) => CABLE.test(o.label));
  const turn = ++routing;
  // Said to play there only once it does: a refused output left it on the default one, under the cable's name (#492).
  let failed = '';
  for (let go = 0; go < 3 && typeof player.setSinkId === 'function'; go++) {
    failed = await player.setSinkId(d ? d.id : '').then(() => '', (e) => e.message || e.name || 'refused');
    if (!failed || turn !== routing) break;
    await new Promise((r) => setTimeout(r, 300)); // a device just back, or busy
  }
  if (turn !== routing) return; // picked again meanwhile
  into = d && !failed ? d.label : '';
  outError = d && failed ? `Output ${d.label}: ${failed}` : '';
  report();
}

function lowLatency(receiver) {
  if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
  else receiver.playoutDelayHint = 0;
}

// ---- Lossless microphone (as windows/sound-renderer.js): an unordered data channel 'pcm' beside the Opus
// track; once the receiver says 'lossless', 48 kHz float32 stereo (u32 sequence, then interleaved, 10 ms a
// message) and the Opus track stops. A receiver that never answers (older, the Mac's) keeps Opus.

function losslessSend(me, pc, tx, track) {
  if (typeof MediaStreamTrackProcessor === 'undefined') return;
  const dc = (me.dc = pc.createDataChannel('pcm', { ordered: false, maxRetransmits: 0 }));
  let seq = 0;
  dc.onmessage = async (e) => {
    if (e.data !== 'lossless' || send !== me || me.pcmReader) return;
    const src = (me.pcmTrack = track.clone());
    const reader = (me.pcmReader = new MediaStreamTrackProcessor({ track: src }).readable.getReader());
    me.lossless = true;
    tx.sender.replaceTrack(null).catch(() => {});
    report();
    const pend = [];
    try {
      for (;;) {
        const { value: ad, done } = await reader.read();
        if (done || send !== me) break;
        if (ad.sampleRate !== 48000) { ad.close(); continue; }
        const n = ad.numberOfFrames, ch = ad.numberOfChannels;
        const L = new Float32Array(n), R = new Float32Array(n);
        ad.copyTo(L, { planeIndex: 0, format: 'f32-planar' });
        if (ch > 1) ad.copyTo(R, { planeIndex: 1, format: 'f32-planar' }); else R.set(L);
        ad.close();
        for (let i = 0; i < n; i++) pend.push(L[i], R[i]);
        while (pend.length >= 960) {
          const part = pend.splice(0, 960);
          if (dc.readyState !== 'open' || dc.bufferedAmount > 256 * 1024) continue;
          const out = new ArrayBuffer(4 + 960 * 4);
          new DataView(out).setUint32(0, seq++ >>> 0);
          new Float32Array(out, 4).set(part);
          dc.send(out);
        }
      }
    } catch (_) { /* stopped */ }
  };
  dc.onclose = () => {
    if (send !== me || !me.pcmReader) return;
    me.pcmReader.cancel().catch(() => {});
    me.pcmReader = null;
    me.lossless = false;
    tx.sender.replaceTrack(track).catch(() => {}); // back to Opus
  };
}

async function losslessRecv(me, dc) {
  dc.binaryType = 'arraybuffer';
  try {
    const actx = (me.actx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }));
    await actx.audioWorklet.addModule('pcm-lossless-worklet.js');
    const node = new AudioWorkletNode(actx, 'pcm-lossless', { outputChannelCount: [2], processorOptions: { target: 1920 } }); // Auto: 40 ms, grows after a dropout
    const dest = actx.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    await actx.resume();
    if (recv !== me) return;
    let last = -1;
    dc.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 12) return;
      const seq = new DataView(e.data).getUint32(0);
      if (last >= 0 && ((seq - last) | 0) <= 0) return;
      last = seq;
      node.port.postMessage(new Float32Array(e.data, 4), [e.data]);
    };
    me.lossless = true;
    player.srcObject = dest.stream; // the same <audio>: into the cable or output it routes to
    routeOutput().then(() => player.play().catch(() => {}));
    me.playing = true;
    report();
    const say = () => dc.send('lossless');
    if (dc.readyState === 'open') say(); else dc.onopen = say;
  } catch (e) {
    console.warn('lossless microphone:', e && e.message); // Opus keeps playing
  }
}

// ---- the other computer's microphone, here ----

async function onOffer(m) {
  closeRecv();
  const pc = new RTCPeerConnection(m.ice || { iceServers: [] });
  const me = (recv = { pc, session: m.session, pending: [], playing: false });
  pc.ondatachannel = (e) => { if (e.channel.label === 'pcm' && recv === me) losslessRecv(me, e.channel); };
  pc.ontrack = (e) => {
    if (recv !== me || me.lossless) return;
    lowLatency(e.receiver);
    player.srcObject = new MediaStream([e.track]);
    routeOutput().then(() => player.play().catch(() => {}));
    me.playing = true;
    report();
  };
  pc.onicecandidate = (e) => e.candidate && recv === me && api.send({ t: T.MIC_ICE, session: m.session, to: 'send', candidate: e.candidate.toJSON() });
  pc.onconnectionstatechange = () => { if (recv === me && /failed|closed/.test(pc.connectionState)) { me.playing = false; report(); } };
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
    if (recv !== me) return;
    const queue = me.pending;
    me.pending = null;
    for (const c of queue) {
      if (recv !== me) return;
      await pc.addIceCandidate(c).catch(() => {});
    }
    const answer = await pc.createAnswer();
    if (recv !== me) return;
    await pc.setLocalDescription(answer);
    if (recv === me) api.send({ t: T.MIC_ANSWER, session: m.session, sdp: pc.localDescription.sdp });
    error = '';
  } catch (e) {
    if (recv !== me) return;
    closeRecv();
    error = 'The other microphone: ' + e.message;
  }
  report();
}

function closeRecv() {
  if (recv) { recv.pc.close(); if (recv.actx) recv.actx.close().catch(() => {}); }
  recv = null;
  player.srcObject = null;
  report();
}

// ---- this computer's microphone, there ----

async function startSend(session, device, ice, lossless) {
  stopSend();
  const me = (send = { session, pending: [], connected: false });
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      // Lossless microphone: as the microphone gives it (stereo when it has it), none of Chromium's voice processing.
      audio: { ...(device ? { deviceId: { exact: device } } : {}), ...(lossless
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: 48000 }
        : { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }) },
      video: false,
    });
    if (send !== me) return stream.getTracks().forEach((t) => t.stop());
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('no microphone');
    me.stream = stream;
    await listDevices(); // with the permission, the names show
    const pc = (me.pc = new RTCPeerConnection(ice || { iceServers: [] }));
    const tx = pc.addTransceiver(track, { direction: 'sendonly' });
    if (lossless && !ice) losslessSend(me, pc, tx, track); // a direct link: offered beside the Opus track
    pc.onicecandidate = (e) => e.candidate && send === me && api.send({ t: T.MIC_ICE, session, to: 'recv', candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => { if (send === me) { me.connected = pc.connectionState === 'connected'; report(); } };
    const offer = await pc.createOffer();
    if (send !== me) return;
    await pc.setLocalDescription(offer);
    if (send !== me) return;
    api.send({ t: T.MIC_OFFER, session, sdp: pc.localDescription.sdp });
    error = '';
  } catch (e) {
    if (send !== me) return;
    stopSend();
    error = 'This microphone: ' + (e.name === 'NotAllowedError' ? 'not allowed' : e.message);
  }
  report();
}

async function onAnswer(m) {
  const me = send;
  if (!me || !me.pc || m.session !== me.session) return;
  try {
    await me.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
    if (send !== me || !me.pending) return;
    const queue = me.pending;
    me.pending = null;
    for (const c of queue) {
      if (send !== me) return;
      await me.pc.addIceCandidate(c).catch(() => {});
    }
  } catch (e) {
    if (send !== me) return;
    error = 'This microphone: ' + e.message;
    report();
  }
}

function stopSend() {
  if (send) {
    if (send.pcmReader) send.pcmReader.cancel().catch(() => {});
    if (send.pcmTrack) send.pcmTrack.stop();
    if (send.pc) send.pc.close();
    if (send.stream) send.stream.getTracks().forEach((t) => t.stop());
  }
  send = null;
  report();
}

// A candidate names the side it is for: `to: 'recv'` from a sender, `to: 'send'` from a receiver.
function onIce(m) {
  const s = m.to === 'recv' ? recv : send;
  if (!s || m.session !== s.session || !m.candidate) return;
  if (s.pending) s.pending.push(m.candidate);
  else if (s.pc) s.pc.addIceCandidate(m.candidate).catch(() => {});
}

navigator.mediaDevices.addEventListener('devicechange', () => { if (recv) routeOutput(); else listDevices().then(report); });

api.on((m) => {
  switch (m.t) {
    case T.MIC_OFFER: onOffer(m); break;
    case T.MIC_ANSWER: onAnswer(m); break;
    case T.MIC_ICE: onIce(m); break;
    case 'stop-recv': closeRecv(); break;
    case 'start-send': startSend(m.session, m.device, m.ice, m.lossless === true); break;
    case 'stop-send': stopSend(); break;
    case 'devices':
      want = { input: m.input || '', output: m.output || '', virtual: m.virtual || '' };
      if (recv) routeOutput(); else listDevices().then(report);
      break;
  }
});
api.ready();
