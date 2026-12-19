// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Hidden sound window: the Mac → PC receiver (answers dir 'm2w') and the PC → Mac sender
// (offers dir 'w2m' with the system sound from WASAPI loopback). Audio-only, Opus stereo.
'use strict';

const T = window.MacShareProtocol.T;
const api = window.sound;
// Another computer's sound: on the speakers its route names, each at its volume (shared/sound-outs.js).
const outs = window.SoundOuts.create(() => report());

let recv = null; // {pc, session, pending}
let send = null; // {pc, session, stream, pending}
let error = '';

// Lossless (PC ↔ PC on a direct link): beside the Opus track the sender opens an unreliable, unordered
// data channel 'pcm' and, once the receiver says 'lossless', sends the helper's 48 kHz float32 frames over
// it untouched (≈3 Mb/s) and stops the Opus track. Each message: u32 sequence, then interleaved stereo.
// Older TwinDesks and the Mac never answer on the channel, so they keep Opus.
let bufferMs = 0; // Quality › Buffer: 0 = Auto (starts at 40 ms, grows after a dropout), else fixed
const target = () => (bufferMs ? bufferMs * 48 : 1920); // frames
function setBuffer(ms) {
  const v = [0, 10, 20, 40, 80].includes(ms) ? ms : 0;
  if (v === bufferMs) return;
  bufferMs = v;
  if (recv && recv.node) recv.node.port.postMessage({ target: target(), grow: !bufferMs });
}
const CHUNK = 480; // frames per message (10 ms, 3.8 KB)

function report() {
  api.state({ receiving: !!(recv && recv.playing), sending: !!(send && send.connected), error, info: outs.info(),
    lossless: { in: !!(recv && recv.lossless), out: !!(send && send.lossless) }, buffer: recv && recv.stats ? { ...recv.stats, rates: recv.rates || [] } : null });
}

// Opus at 128 kbps stereo, in an SDP we set as the remote description (the encoder reads it there).
function opusStereo(sdp) {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
  if (!m) return sdp;
  const pt = m[1];
  const re = new RegExp('a=fmtp:' + pt + ' ([^\\r\\n]*)');
  const extra = 'stereo=1;sprop-stereo=1;maxaveragebitrate=128000';
  return re.test(sdp) ? sdp.replace(re, (all, p) => 'a=fmtp:' + pt + ' ' + p.split(';').filter((x) => !/^(stereo|sprop-stereo|maxaveragebitrate)=/.test(x)).concat(extra).join(';'))
    : sdp.replace(m[0], m[0] + '\r\na=fmtp:' + pt + ' ' + extra);
}

// ---- Mac → PC ----

async function onOffer(m) {
  closeRecv();
  const pc = new RTCPeerConnection(m.ice || { iceServers: [] });
  const me = (recv = { pc, session: m.session, pending: [], playing: false });
  pc.ondatachannel = (e) => { if (e.channel.label === 'pcm') lossless(me, e.channel); };
  pc.ontrack = (e) => {
    if (recv !== me || me.lossless) return;
    outs.play(new MediaStream([e.track]), e.receiver, pc); // the jitter buffer: as small as it can, or Keep speakers in sync's
    me.playing = true;
    report();
  };
  pc.onicecandidate = (e) => e.candidate && recv === me && api.send({ t: T.AUDIO_ICE, dir: 'm2w', session: m.session, candidate: e.candidate.toJSON() });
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
    if (recv !== me) return;
    const answer = await pc.createAnswer();
    if (recv !== me) return;
    await pc.setLocalDescription(answer);
    if (recv === me) api.send({ t: T.AUDIO_ANSWER, dir: 'm2w', session: m.session, sdp: pc.localDescription.sdp });
  } catch (e) {
    if (recv !== me) return;
    closeRecv();
    error = 'Mac sound: ' + e.message;
    report();
  }
}

// The sender's lossless channel: our own buffer (pcm-lossless-worklet.js) instead of WebRTC's jitter
// buffer and Opus; then 'lossless' to it, and it stops the Opus track.
async function lossless(me, dc) {
  dc.binaryType = 'arraybuffer';
  try {
    const actx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    me.actx = actx;
    await actx.audioWorklet.addModule('../shared/pcm-lossless-worklet.js');
    const node = new AudioWorkletNode(actx, 'pcm-lossless', { outputChannelCount: [2], processorOptions: { target: target(), grow: !bufferMs } });
    me.node = node;
    node.port.onmessage = (e) => { // dropouts and the buffer they grew it to, to the log when they change
      const st = e.data || {};
      if (recv !== me) return;
      if (st.under !== (me.lastUnder | 0)) console.warn('[lossless] dropout', st); // the rate around it
      me.rates = [...(me.rates || []).slice(-29), st.inRate]; // the last minute
      me.lastUnder = st.under;
      if (me.stats && me.stats.under === st.under && me.stats.skips === st.skips && me.stats.gaps === st.gaps) { me.stats = st; return; }
      me.stats = st;
      report();
    };
    const dest = actx.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    await actx.resume();
    if (recv !== me) return actx.close().catch(() => {});
    let last = -1;
    dc.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 12) return;
      const seq = new DataView(e.data).getUint32(0);
      if (last >= 0 && ((seq - last) | 0) <= 0) return; // late (unordered): already played past it
      last = seq;
      const f = new Float32Array(e.data, 4);
      node.port.postMessage(f, [e.data]);
    };
    const send = () => dc.send('lossless');
    if (dc.readyState === 'open') send(); else dc.onopen = send;
    dc.onclose = () => { if (recv === me) { me.lossless = false; closeRecv(); } };
    me.lossless = true;
    outs.play(dest.stream, null, me.pc); // the speakers, volumes and delays as before; no WebRTC buffer to hold
    me.playing = true;
    report();
  } catch (e) {
    console.error('lossless sound:', e && e.message); // Opus keeps playing
  }
}

function closeRecv() {
  if (recv) { recv.pc.close(); if (recv.actx) recv.actx.close().catch(() => {}); }
  recv = null;
  outs.stop(true);
  report();
}

// ---- PC → Mac ----

// The helper's capture (syscapture.js: TwinDesk's own playback left out): its frames through a small
// jitter buffer (pcm-worklet.js) into a track. → {stream, track, actx, player}
async function helperSound() {
  const actx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  await actx.audioWorklet.addModule('pcm-worklet.js');
  const player = new AudioWorkletNode(actx, 'pcm-player', { outputChannelCount: [2] });
  const dest = actx.createMediaStreamDestination();
  dest.channelCount = 2;
  player.connect(dest);
  await actx.resume();
  return { stream: dest.stream, track: dest.stream.getAudioTracks()[0], actx, player };
}

async function startSend(session, ice, pcm, allowLossless) {
  stopSend();
  const me = (send = { session, pending: [], connected: false });
  try {
    let stream, track;
    if (pcm) {
      const h = await helperSound();
      if (send !== me) return h.actx.close();
      Object.assign(me, { actx: h.actx, player: h.player });
      ({ stream, track } = h);
    } else {
      // Electron answers this with the screen + WASAPI loopback; only the sound is kept.
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
      });
      stream.getVideoTracks().forEach((t) => t.stop());
      track = stream.getAudioTracks()[0];
    }
    if (send !== me) { if (me.actx) me.actx.close().catch(() => {}); return stream.getTracks().forEach((t) => t.stop()); }
    if (!track) throw new Error('Windows gave no system sound');
    me.stream = stream;
    const pc = (me.pc = new RTCPeerConnection(ice || { iceServers: [] }));
    const tx = pc.addTransceiver(track, { direction: 'sendonly' });
    if (allowLossless && pcm && !ice) { // Lossless sound on, the helper's frames, a direct link (not a relay): offer it too
      const dc = (me.dc = pc.createDataChannel('pcm', { ordered: false, maxRetransmits: 0 }));
      me.seq = 0;
      dc.onmessage = (e) => {
        if (e.data !== 'lossless' || send !== me) return;
        me.lossless = true;
        tx.sender.replaceTrack(null).catch(() => {}); // Opus off: nothing but the lossless frames
        report();
      };
      dc.onclose = () => {
        if (send !== me || !me.lossless) return;
        me.lossless = false;
        tx.sender.replaceTrack(track).catch(() => {}); // back to Opus
      };
    }
    pc.onicecandidate = (e) => e.candidate && send === me && api.send({ t: T.AUDIO_ICE, dir: 'w2m', session, candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => { if (send === me) { me.connected = pc.connectionState === 'connected'; report(); } };
    const offer = await pc.createOffer();
    if (send !== me) return;
    await pc.setLocalDescription(offer);
    if (send !== me) return;
    api.send({ t: T.AUDIO_OFFER, dir: 'w2m', session, sdp: pc.localDescription.sdp });
    error = '';
  } catch (e) {
    if (send !== me) return;
    stopSend();
    error = 'Sending this PC’s sound: ' + e.message;
  }
  report();
}

async function onAnswer(m) {
  const me = send;
  if (!me || !me.pc || m.session !== me.session) return;
  try {
    await me.pc.setRemoteDescription({ type: 'answer', sdp: opusStereo(m.sdp) });
    if (send !== me || !me.pending) return;
    const queue = me.pending;
    me.pending = null;
    for (const c of queue) {
      if (send !== me) return;
      await me.pc.addIceCandidate(c).catch(() => {});
    }
  } catch (e) {
    if (send !== me) return;
    error = 'Sending this PC’s sound: ' + e.message;
    report();
  }
}

function stopSend() {
  if (send) {
    if (send.pc) send.pc.close();
    if (send.stream) send.stream.getTracks().forEach((t) => t.stop());
    if (send.actx) send.actx.close().catch(() => {});
  }
  send = null;
  report();
}

function onIce(m) {
  const s = m.dir === 'm2w' ? recv : send;
  if (!s || m.session !== s.session || !m.candidate) return;
  if (s.pending) s.pending.push(m.candidate);
  else if (s.pc) s.pc.addIceCandidate(m.candidate).catch(() => {});
}

api.on((m) => {
  switch (m.t) {
    case T.AUDIO_OFFER: onOffer(m); break;
    case T.AUDIO_ANSWER: onAnswer(m); break;
    case T.AUDIO_ICE: onIce(m); break;
    case T.AUDIO_STOP: closeRecv(); break;
    case 'start-send': startSend(m.session, m.ice, m.pcm, m.lossless); outs.watch(); break;
    case 'stop-send': stopSend(); break;
    case 'stop-all': closeRecv(); stopSend(); break;
    case 'volume': outs.volume(m.volume); setBuffer(m.buffer); break;
    case 'route': outs.route(m); break; // its speakers and sync (shared/sound-route.js)
  }
});
if (api.pcm) api.pcm((buf) => { // the helper's capture (syscapture.js)
  if (!send) return;
  if (send.lossless) return sendLossless(send, buf);
  if (!send.player) return;
  const copy = new Float32Array(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength >> 2));
  send.player.port.postMessage(copy, [copy.buffer]);
});
api.ready();

function sendLossless(me, buf) {
  const dc = me.dc;
  if (!dc || dc.readyState !== 'open') return;
  if (dc.bufferedAmount > 256 * 1024) return; // the link can't keep up: drop rather than fall behind
  const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength >> 2);
  for (let i = 0; i < all.length; i += CHUNK * 2) {
    const part = all.subarray(i, Math.min(all.length, i + CHUNK * 2));
    const out = new ArrayBuffer(4 + part.byteLength);
    new DataView(out).setUint32(0, me.seq++ >>> 0);
    new Float32Array(out, 4).set(part);
    dc.send(out);
  }
}
