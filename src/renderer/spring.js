// iOS-style spring curves rendered as CSS linear() easing functions.
(function () {
  function springEasing({ stiffness = 170, damping = 18, mass = 1, velocity = 0, samples = 64 } = {}) {
    const w0 = Math.sqrt(stiffness / mass);
    const zeta = damping / (2 * Math.sqrt(stiffness * mass));
    const pos = (t) => {
      if (zeta < 1) {
        const wd = w0 * Math.sqrt(1 - zeta * zeta);
        return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0 - velocity) / wd) * Math.sin(wd * t));
      }
      return 1 - Math.exp(-w0 * t) * (1 + (w0 - velocity) * t);
    };
    // Find the time when the spring settles within 0.1%.
    let settle = 0;
    for (let t = 0; t < 10; t += 0.005) {
      if (Math.abs(pos(t) - 1) > 0.001) settle = t;
    }
    settle = Math.max(settle, 0.2);
    const pts = [];
    for (let i = 0; i <= samples; i++) pts.push(+pos((i / samples) * settle).toFixed(4));
    pts[pts.length - 1] = 1;
    return { easing: `linear(${pts.join(', ')})`, duration: Math.round(settle * 1000) };
  }

  const presets = {
    // Dynamic Island morph: lively with a soft overshoot.
    island: springEasing({ stiffness: 230, damping: 22 }),
    // Content fade/scale: snappy, nearly critically damped.
    snappy: springEasing({ stiffness: 380, damping: 34 }),
    // Panels dropping in.
    bouncy: springEasing({ stiffness: 200, damping: 17 }),
    gentle: springEasing({ stiffness: 120, damping: 20 }),
  };

  const root = document.documentElement.style;
  for (const [name, s] of Object.entries(presets)) {
    root.setProperty(`--spring-${name}`, s.easing);
    root.setProperty(`--spring-${name}-dur`, `${s.duration}ms`);
  }
  window.Spring = { springEasing, presets };
})();
