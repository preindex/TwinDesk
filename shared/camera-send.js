// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The hidden sender (camera-send.html): this computer's camera, while the other computer's
// window is open, as one WebRTC video track (we offer, the viewer answers recvonly). 1280 × 720 at
// 30 fps when the camera has it, up to 4 Mb/s. The camera goes off with 'stop' or when the window
// closes (camshare.js).
'use strict';

const api = window.cam;
const MBPS = 4;
const HQ_MBPS = 80; // Camera › High quality (up to 4K)
let me = null; // {pc, stream, pending}

const status = (s, error = '') => api.send({ t: 'status', status: s, error });

async function start(deviceId, ice, hq) { // ice: everything through one port (oneport.js), or nothing
  stop();
  const cur = (me = { pc: null, stream: null, pending: [] });
  const alive = () => me === cur;
  const t0 = performance.now();
  try {
    // High quality: the camera's own modes only (no crop-and-scale: Chromium would cut a 4K frame out of another mode), up to 60 fps.
    const video = hq ? { width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 60, max: 60 }, resizeMode: 'none' } : { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
    if (deviceId) video.deviceId = { exact: deviceId };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    } catch (e) {
      if (!deviceId || e.name !== 'OverconstrainedError') throw e;
      delete video.deviceId; // the chosen camera is gone: the default one
      stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    }
    if (!alive()) return stream.getTracks().forEach((t) => t.stop());
    cur.stream = stream;
    { const st = stream.getVideoTracks()[0].getSettings(); api.send({ t: 'info', text: `camera ${st.width}x${st.height}@${Math.round(st.frameRate || 0)} ${hq ? 'high quality' : 'standard'}` }); }
    const track = stream.getVideoTracks()[0];
    track.contentHint = 'motion';
    track.onended = () => { if (alive()) { status('failed', 'the camera went away'); stop(); } };
    const pc = (cur.pc = new RTCPeerConnection(ice || { iceServers: [] }));
    const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    if (typeof tr.setCodecPreferences === 'function' && RTCRtpSender.getCapabilities) {
      const caps = RTCRtpSender.getCapabilities('video');
      if (caps && Array.isArray(caps.codecs)) {
        const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
        const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
        if (h264.length) {
          try { tr.setCodecPreferences([...h264, ...rest]); } catch (_) {}
        }
      }
    }
    cur.hq = hq;
    pc.onicecandidate = (e) => e.candidate && alive() && api.send({ t: 'ice', candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => {
      if (!alive()) return;
      if (pc.connectionState === 'connected') status('live');
      else if (pc.connectionState === 'failed') status('failed', 'no network path to the other computer');
    };
    const offer = await pc.createOffer();
    if (!alive()) return;
    await pc.setLocalDescription(offer);
    if (!alive()) return;
    api.send({ t: 'offer', sdp: pc.localDescription.sdp }); // before its candidates
    const p = tr.sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    Object.assign(p.encodings[0], { maxBitrate: (hq ? HQ_MBPS : MBPS) * 1e6, maxFramerate: hq ? 60 : 30 });
    p.degradationPreference = hq ? 'maintain-resolution' : 'balanced'; // High quality: keep the 4K, drop frames before pixels
    await tr.sender.setParameters(p).catch(() => {});
    setTimeout(async () => { // what actually goes out, once it has settled
      if (!alive()) return;
      try {
        let o = null;
        (await pc.getStats()).forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'video') o = r; });
        if (o) api.send({ t: 'info', text: `sent ${o.frameWidth}x${o.frameHeight}@${Math.round(o.framesPerSecond || 0)}, ${Math.round((o.bytesSent * 8) / 1e6 / Math.max(1, (performance.now() - t0) / 1000))} Mb/s avg, limit ${o.qualityLimitationReason}, ${o.encoderImplementation || ''}` });
      } catch (_) { /* closed */ }
    }, 8000);
    devices(); // with the camera allowed, its names are known now
  } catch (e) {
    if (!alive()) return;
    const why = e.name === 'NotAllowedError' ? 'the camera isn’t allowed for TwinDesk'
      : e.name === 'NotFoundError' ? 'this computer has no camera'
        : e.name === 'NotReadableError' ? 'another app is using the camera' : e.message;
    status('failed', why);
    stop();
  }
}

// High quality: start near the limit instead of WebRTC's slow climb from a few hundred kb/s (as withBitrate
// in windows/sender-renderer.js), on every video codec's fmtp line.
function fastStart(sdp) {
  const max = HQ_MBPS * 1000;
  const extra = `x-google-start-bitrate=${Math.round(max * 0.6)};x-google-min-bitrate=${Math.round(max * 0.1)};x-google-max-bitrate=${max}`;
  let inVideo = false;
  return sdp.split('\r\n').map((l) => {
    if (l.startsWith('m=')) inVideo = l.startsWith('m=video');
    const m = inVideo && /^a=fmtp:(\d+) (.*)$/.exec(l);
    if (!m || /apt=/.test(m[2])) return l;
    return `a=fmtp:${m[1]} ${[...m[2].split(';').filter((x) => x && !x.startsWith('x-google-')), extra].join(';')}`;
  }).join('\r\n');
}

async function answer(sdp) {
  const cur = me;
  if (!cur || !cur.pc) return;
  try {
    await cur.pc.setRemoteDescription({ type: 'answer', sdp: cur.hq ? fastStart(sdp) : sdp });
    if (me !== cur || !cur.pending) return;
    const queue = cur.pending;
    cur.pending = null;
    for (const c of queue) {
      if (me !== cur) return;
      await cur.pc.addIceCandidate(c).catch(() => {});
    }
  } catch (e) {
    if (me === cur) status('failed', e.message);
  }
}

function ice(c) {
  if (!me) return;
  if (me.pending) me.pending.push(c);
  else if (me.pc) me.pc.addIceCandidate(c).catch(() => {});
}

function stop() {
  const cur = me;
  me = null;
  if (!cur) return;
  if (cur.pc) cur.pc.close();
  if (cur.stream) cur.stream.getTracks().forEach((t) => t.stop());
}

async function devices() {
  try {
    const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    api.send({ t: 'devices', list: list.map((d) => ({ id: d.deviceId, label: d.label })) });
  } catch (_) { /* none */ }
}

api.on((m) => {
  if (!m) return;
  if (m.t === 'start') start(m.deviceId || '', m.ice, m.hq === true);
  else if (m.t === 'answer') answer(m.sdp);
  else if (m.t === 'ice') ice(m.candidate);
  else if (m.t === 'stop') stop();
  else if (m.t === 'devices') devices();
});
navigator.mediaDevices.addEventListener('devicechange', devices);
api.send({ t: 'ready' });
