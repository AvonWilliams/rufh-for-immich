(function () {
  'use strict';

  var root = document.documentElement;
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* Theme ---------------------------------------------------------------- */

  var themeToggle = document.getElementById('theme-toggle');
  var themeMeta = document.getElementById('theme-color');
  var themeColors = { dark: '#151619', light: '#F4F2EE' };

  function storedTheme() {
    try {
      return window.localStorage.getItem('rufh-theme');
    } catch (error) {
      return null;
    }
  }

  function applyTheme(theme, persist) {
    root.setAttribute('data-theme', theme);
    if (themeToggle) {
      themeToggle.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    }
    if (themeMeta) {
      themeMeta.setAttribute('content', themeColors[theme]);
    }
    if (persist) {
      try {
        window.localStorage.setItem('rufh-theme', theme);
      } catch (error) {
        /* storage can be unavailable; the theme still applies for this page */
      }
    }
  }

  applyTheme(root.getAttribute('data-theme') === 'light' ? 'light' : 'dark', false);

  if (themeToggle) {
    themeToggle.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      applyTheme(next, true);
    });
  }

  if (window.matchMedia) {
    var lightPreference = window.matchMedia('(prefers-color-scheme: light)');
    var onPreferenceChange = function (event) {
      if (!storedTheme()) {
        applyTheme(event.matches ? 'light' : 'dark', false);
      }
    };
    if (lightPreference.addEventListener) {
      lightPreference.addEventListener('change', onPreferenceChange);
    }
  }

  /* Upload trace --------------------------------------------------------- */

  var trace = document.getElementById('trace');

  if (trace) {
    var stateEl = trace.querySelector('[data-state]');
    var offsetEl = trace.querySelector('[data-offset]');
    var replayButton = trace.querySelector('[data-replay]');
    var timers = [];
    var hasRun = false;

    var cues = [
      [0, 'Transferring', '0 B'],
      [350, 'Transferring', '820 MB'],
      [700, 'Connection lost', '1.14 GB'],
      [1500, 'Offset confirmed', '1.14 GB'],
      [1800, 'Resuming', '1.14 GB'],
      [2600, 'Complete', '1.84 GB']
    ];

    function clearTimers() {
      timers.forEach(window.clearTimeout);
      timers = [];
    }

    function showFinalState() {
      clearTimers();
      trace.removeAttribute('data-run');
      trace.removeAttribute('data-phase');
      trace.setAttribute('data-complete', '1');
      if (stateEl) stateEl.textContent = 'Complete';
      if (offsetEl) offsetEl.textContent = '1.84 GB';
    }

    function playTrace() {
      if (reduceMotion.matches) {
        showFinalState();
        return;
      }
      clearTimers();
      trace.removeAttribute('data-run');
      trace.removeAttribute('data-phase');
      trace.removeAttribute('data-complete');
      void trace.offsetWidth;
      if (stateEl) stateEl.textContent = 'Transferring';
      if (offsetEl) offsetEl.textContent = '0 B';
      trace.setAttribute('data-run', 'play');
      cues.forEach(function (cue) {
        timers.push(window.setTimeout(function () {
          if (stateEl) stateEl.textContent = cue[1];
          if (offsetEl) offsetEl.textContent = cue[2];
          if (cue[1] === 'Connection lost') trace.setAttribute('data-phase', 'cut');
          if (cue[1] === 'Resuming') trace.setAttribute('data-phase', 'resume');
          if (cue[1] === 'Complete') trace.setAttribute('data-complete', '1');
        }, cue[0]));
      });
    }

    if (replayButton) {
      replayButton.addEventListener('click', playTrace);
    }

    if ('IntersectionObserver' in window && !reduceMotion.matches) {
      var observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting && !hasRun) {
            hasRun = true;
            observer.disconnect();
            window.setTimeout(playTrace, 350);
          }
        });
      }, { threshold: 0.35 });
      observer.observe(trace);
    } else {
      showFinalState();
    }

    if (reduceMotion.addEventListener) {
      reduceMotion.addEventListener('change', function (event) {
        if (event.matches) showFinalState();
      });
    }
  }

  /* Resumable upload stepper --------------------------------------------- */

  var demo = document.querySelector('[data-demo]');

  if (demo) {
    var stepButtons = Array.prototype.slice.call(demo.querySelectorAll('[data-step-button]'));
    var stepPanels = Array.prototype.slice.call(demo.querySelectorAll('.step-panel'));
    var segments = Array.prototype.slice.call(demo.querySelectorAll('.seg[data-seg]'));
    var cutChunk = demo.querySelector('[data-cut]');
    var pause = demo.querySelector('[data-pause]');
    var stepStates = {
      '1': { ok: [], cut: false, pause: false, probe: false },
      '2': { ok: [0, 1, 2, 3, 4, 5, 6, 7], cut: false, pause: false, probe: false },
      '3': { ok: [0, 1, 2, 3, 4, 5, 6, 7], cut: true, pause: true, probe: false },
      '4': { ok: [0, 1, 2, 3, 4, 5, 6, 7], cut: true, pause: true, probe: true },
      '5': { ok: [0, 1, 2, 3, 4, 5, 6, 7, 8], cut: true, pause: true, probe: false },
      '6': { ok: 'all', cut: false, pause: false, probe: false }
    };

    function selectStep(step) {
      var state = stepStates[step];
      demo.setAttribute('data-step', step);

      stepButtons.forEach(function (button) {
        if (button.getAttribute('data-step-button') === step) {
          button.setAttribute('aria-current', 'step');
        } else {
          button.removeAttribute('aria-current');
        }
      });

      stepPanels.forEach(function (panel) {
        panel.hidden = panel.id !== 'step-' + step;
      });

      segments.forEach(function (segment) {
        var index = Number(segment.getAttribute('data-seg'));
        var confirmed = state.ok === 'all' || state.ok.indexOf(index) !== -1;
        segment.classList.toggle('seg--ok', confirmed);
        segment.classList.toggle('seg--pending', !confirmed);
      });

      if (cutChunk) {
        cutChunk.classList.toggle('seg--cut', state.cut);
        cutChunk.classList.toggle('seg--ok', !state.cut && step === '6');
        cutChunk.classList.toggle('seg--pending', !state.cut && step !== '6');
      }

      if (pause) {
        pause.classList.toggle('is-visible', state.pause);
        pause.classList.toggle('is-probe', state.probe);
      }
    }

    stepButtons.forEach(function (button, index) {
      button.addEventListener('click', function () {
        selectStep(button.getAttribute('data-step-button'));
      });

      button.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        var direction = event.key === 'ArrowRight' ? 1 : -1;
        var next = (index + direction + stepButtons.length) % stepButtons.length;
        stepButtons[next].focus();
        selectStep(stepButtons[next].getAttribute('data-step-button'));
      });
    });

    selectStep('1');
  }

  /* Copy install command ------------------------------------------------- */

  var copyButtons = Array.prototype.slice.call(document.querySelectorAll('[data-copy]'));
  var copyStatus = document.getElementById('copy-status');

  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
    } catch (error) {
      /* the button still reports what happened below */
    }
    area.remove();
  }

  copyButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      var target = document.getElementById(button.getAttribute('data-copy'));
      if (!target) return;
      var text = target.innerText;
      var label = button.textContent;

      function confirm() {
        button.textContent = 'Copied';
        button.disabled = true;
        if (copyStatus) copyStatus.textContent = 'Install commands copied to the clipboard.';
        window.setTimeout(function () {
          button.textContent = label;
          button.disabled = false;
          if (copyStatus) copyStatus.textContent = '';
        }, 1600);
      }

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(confirm, function () {
          legacyCopy(text);
          confirm();
        });
      } else {
        legacyCopy(text);
        confirm();
      }
    });
  });
})();
