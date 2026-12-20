// Tiny synthesized UI sounds (no audio files needed).
(function () {
  let ctx;
  let enabled = true;
  const ac = () => (ctx = ctx || new AudioContext());

  function tone(freq, start, dur, gain = 0.08, type = 'sine') {
    const c = ac();
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, c.currentTime + start);
    g.gain.setValueAtTime(0, c.currentTime + start);
    g.gain.linearRampToValueAtTime(gain, c.currentTime + start + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + start + dur);
    o.connect(g).connect(c.destination);
    o.start(c.currentTime + start);
    o.stop(c.currentTime + start + dur + 0.05);
  }

  const play = {
    wake() { tone(880, 0, 0.18); tone(1318.5, 0.09, 0.28); },
    send() { tone(660, 0, 0.12, 0.05); },
    done() { tone(1046.5, 0, 0.2, 0.05); tone(1568, 0.08, 0.3, 0.04); },
    error() { tone(330, 0, 0.22, 0.07, 'triangle'); tone(247, 0.14, 0.3, 0.07, 'triangle'); },
    timer() { for (let i = 0; i < 3; i++) { tone(1174.7, i * 0.42, 0.2, 0.09); tone(1568, i * 0.42 + 0.1, 0.25, 0.08); } },
    pop() { tone(520, 0, 0.08, 0.04); },
    stow() { tone(784, 0, 0.1, 0.035); tone(523.3, 0.07, 0.16, 0.03); },
    unstow() { tone(523.3, 0, 0.1, 0.03); tone(784, 0.07, 0.18, 0.035); },
  };

  window.Sounds = {
    setEnabled(v) { enabled = !!v; },
    play(name) { if (enabled && play[name]) { try { play[name](); } catch { /* audio unavailable */ } } },
  };
})();
