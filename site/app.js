'use strict';

// The cassette, the fader and the popup are one instrument. The fader pushes
// its value into the popup's own speed slider, so the popup stays the single
// source of truth; whatever the popup applies drives the loop, the reels and
// the headline.

(function () {
  const frame = document.getElementById('popup');
  const play = document.getElementById('play');
  const speed = document.getElementById('speed');
  const speedOut = document.getElementById('speed-out');
  const label = document.getElementById('label-speed');
  const playError = document.getElementById('play-error');
  const reels = [
    [document.getElementById('reel-left'), 250],
    [document.getElementById('reel-right'), 470]
  ];

  const DEGREES_PER_SECOND = 110;
  const PLAY_ERRORS = {
    blocked: 'Your browser blocked the sound. Press play again.',
    failed: 'The demo song couldn\'t play in this browser.'
  };
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const spins = [];
  let rate = 0.8;
  let lifted = false;

  function show(settings, enabled) {
    rate = enabled ? settings.speed : 1;
    speedOut.textContent = `${rate.toFixed(2)}×`;
    if (Math.abs(Number(speed.value) - rate) > 0.001) speed.value = String(rate);
    speed.setAttribute('aria-valuetext', `${rate.toFixed(2)}×`);
    label.textContent = `speed ${rate.toFixed(2)}×`;
    for (const spin of spins) spin.updatePlaybackRate(rate);
  }

  // At the first play the reels move into a drawing of their own over the
  // cassette, and the browser turns them there by itself: no script runs for a
  // frame, and the cassette, its shadow and the glow behind it aren't drawn
  // again.
  function liftReels() {
    lifted = true;
    const layer = reels[0][0].ownerSVGElement.cloneNode(false);
    layer.classList.add('reels');
    document.querySelector('.cassette').append(layer);
    for (const [reel, cx] of reels) {
      layer.append(reel);
      reel.style.transformOrigin = `${cx}px 214px`;
      const spin = reel.animate(
        { transform: ['rotate(0deg)', 'rotate(360deg)'] },
        { duration: 360000 / DEGREES_PER_SECOND, iterations: Infinity }
      );
      spin.updatePlaybackRate(rate);
      spins.push(spin);
    }
  }

  function turnReels(playing) {
    if (playing && !lifted && !reduceMotion) {
      try {
        liftReels();
      } catch { /* A browser that can't turn them: they stand still, and the song plays. */ }
    }
    for (const spin of spins) {
      if (playing) spin.play();
      else spin.pause();
    }
  }

  const popup = SRPopupEmbed(frame, {
    onSettings: (settings, enabled) => {
      SRDemo.apply(settings, enabled);
      show(settings, enabled);
    }
  });

  speed.addEventListener('input', () => {
    // Prefer the popup's slider so its UI, presets and readout stay in step.
    if (!popup.setControl('speed-slider', speed.value)) {
      SRDemo.apply({ ...SRDemo.state.settings, speed: Number(speed.value) }, true);
      show(SRDemo.state.settings, true);
    }
  });

  SRDemo.subscribe((state) => {
    const on = state.playing || state.waiting;
    play.setAttribute('aria-pressed', String(on));
    // Not `disabled`: that would take the keyboard's focus off the button.
    play.setAttribute('aria-disabled', String(state.loading));
    // Not `aria-busy`: a screen reader may leave out what is busy.
    play.classList.toggle('waiting', state.waiting);
    play.setAttribute('aria-label', on ? 'Pause the demo song' : 'Play the demo song');
    playError.textContent = PLAY_ERRORS[state.error] || '';
    playError.hidden = !state.error;
    turnReels(state.playing);
  });
  play.addEventListener('click', () => { if (!SRDemo.state.loading) SRDemo.toggle(); });

  show({ speed: 0.8 }, true);
}());
