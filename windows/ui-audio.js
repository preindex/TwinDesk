// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Audio tab: sound both ways, each its own stream: play the Mac's sound (Mac → PC)
// and send this PC's sound (PC → Mac). Screen sound lives in Display.
'use strict';

UI.tab({
  id: 'audio',
  wifiOnly: true, // over Bluetooth it can't work and doesn't move the session onto Wi-Fi: says so, with Connect with Wi-Fi Direct
  order: 70,
  title: I18n.t('Audio'),
  color: 'linear-gradient(#ff6482, #ff2d55)',
  desc: I18n.t('Hear one computer on the other.'),
  // Multi-device: on opens the page with no device ticked; off turns sound off with all (shared/ui-sound-mix.js).
  master: {
    get: (s) => (UI.soundMaster ? UI.soundMaster.get(s, (s) => s.audio.send || s.audio.receive) : ((s) => s.audio.send || s.audio.receive)(s)),
    set: (v) => (UI.soundMaster ? UI.soundMaster.set(v, UI.state, (x) => UI.api.setAudio({ send: x, receive: x })) : UI.api.setAudio({ send: v, receive: v })),
  },
  badge: (s) => (s.audio.receiving || s.audio.sending || (s.audio && s.audio.own && s.audio.own.playing) ? 'on' : ''),
  build(body, page) {
    const { api } = UI;
    const set = (partial) => api.setAudio(partial);
    const volume = UI.slider({ min: 0, max: 1, step: 0.05, format: (v) => Math.round(v * 100) + '%' }, (v) => set({ volume: v }));
    const mute = UI.switch((v) => set({ muteLocal: v }), { label: I18n.t('Mute {me} while sending') });
    const lossless = UI.switch((v) => set({ lossless: v }), { label: I18n.t('Lossless sound') });
    const buffer = UI.select([
      { value: 0, label: I18n.t('Auto (40 ms, grows if it crackles)') },
      { value: 10, label: I18n.t('10 ms') },
      { value: 20, label: I18n.t('20 ms') },
      { value: 40, label: I18n.t('40 ms') },
      { value: 80, label: I18n.t('80 ms') },
    ], (v) => set({ losslessBuffer: Number(v) }));
    const recvState = UI.row('', '', [], { literal: true });
    const sendState = UI.row('', '', [], { literal: true });
    const pair = UI.dirCards(
      { on: { get: (s) => s.audio.receive, set: (v) => set({ receive: v }) }, label: I18n.t('Play {name}’s sound on {me}'), rows: [
        UI.row(I18n.t('Volume'), '', [volume]),
        recvState,
      ] },
      { on: { get: (s) => s.audio.send, set: (v) => set({ send: v }) }, label: I18n.t('Share {me}’s sound with {name}'), rows: [
        UI.row(I18n.t('Mute {me} while sending'), '', [mute]),
        sendState,
      ] },
    );
    // Its own card: the mixer (computers) hides the pair above, and this is for computers.
    const losslessCard = UI.card(I18n.t('Quality'), [UI.row(I18n.t('Lossless sound'), I18n.t('Uncompressed, about 3 Mbps, when {me} sends its sound to another PC on a wired network. On Wi-Fi it can drop out.'), [lossless]),
      UI.row(I18n.t('Buffer'), I18n.t('For lossless sound played on {me}. Smaller is less delay; if it crackles, make it bigger'), [buffer])]);
    const phoneCard = UI.phoneAudioCard(); // a phone: its sound here over Bluetooth, its media controls
    const micCard = UI.micCard ? UI.micCard() : null; // Microphone, each way (shared/ui-mic.js)
    const cap = UI.audioCaptureCard ? UI.audioCaptureCard({ mute: false }) : null; // engine and mute (shared/ui-web.js)
    const airplay = UI.airplayPlaying ? UI.airplayPlaying() : null; // music an iPhone plays here (AirPlay)
    const mix = UI.soundMixer ? UI.soundMixer(page) : null; // computers: several, their speakers, a volume each (shared/ui-sound-mix.js)
    body.append(
      ...(airplay ? [airplay.el] : []),
      ...(mix ? [mix.el] : []),
      pair.el,
      losslessCard,
      ...(cap ? [cap.el] : []),
      ...(micCard ? [micCard.el] : []),
      phoneCard.el,
    );
    return (s) => {
      if (airplay) airplay.update(s);
      phoneCard.update(s);
      if (cap) cap.update(s);
      if (micCard) { micCard.update(s); }
      const a = s.audio;
      const connected = s.link.state === 'connected';
      // A computer: the mixer; a phone: its sound here and ours there, as before.
      if (mix) mix.update(s); // computers, phones and TVs alike (shared/ui-sound-mix.js)
      pair.el.hidden = !!mix;
      pair.update(s);
      volume.set(a.volume);
      mute.set(a.muteLocal);
      lossless.set(!!a.lossless);
      buffer.set(a.losslessBuffer || 0);
      recvState.hidden = !a.receive;
      const nm = UI.peer(s).name;
      const phone = UI.phoneSound && UI.phoneSound(s);
      recvState.label.textContent = phone != null ? phone : a.receiving ? I18n.t('Playing {device}', { device: nm }) : connected ? I18n.t('Turned off on {device}', { device: nm }) : I18n.t('Waiting for {device}', { device: nm });
      sendState.hidden = !a.send && !a.error;
      sendState.label.textContent = a.sending ? I18n.t('Playing on {device}', { device: nm }) : !connected ? I18n.t('Waiting for {device}', { device: nm }) : !a.macAccepts ? I18n.t('Turned off on {device}', { device: nm }) : I18n.t('Connecting…');
      sendState.setHint(I18n.t(a.error || ''));
    };
  },
});
