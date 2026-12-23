(() => {
  const CONFIG = {
    levelUrl: (n) => `levels/level${n}.html`,
    maxLevels: 100,
    substeps: 4,
    friction: 0.985,
    bounce: 0.25,
    maxSpeed: 560,
    maxTiltDeg: 35,
    deadzone: 0.04,
  };

  // DOM references
  const canvas = document.getElementById('game-canvas');
  const ctx = canvas.getContext('2d');
  const elTitle = document.getElementById('level-title');
  const elTimer = document.getElementById('level-timer');
  const elTiltDot = document.getElementById('tilt-dot');
  const elLevelList = document.getElementById('level-list');
  const elWinStats = document.getElementById('win-stats');
  const elErrorMsg = document.getElementById('error-msg');

  const overlays = {
    start: document.getElementById('overlay-start'),
    win: document.getElementById('overlay-win'),
    levels: document.getElementById('overlay-levels'),
    error: document.getElementById('overlay-error'),
  };

  // Game state
  const state = {
    levels: [],
    currentIndex: 0,
    level: null,
    ball: { x: 0, y: 0, vx: 0, vy: 0, r: 12 },
    running: false,
    won: false,
    elapsed: 0,
    lastFrame: 0,
    lastVibe: 0,
    scale: 1,

    // Input state
    gyroEnabled: false,
    rawBeta: 0,
    rawGamma: 0,
    calBeta: 0,
    calGamma: 0,
    needsCalibration: false,
    tiltX: 0,
    tiltY: 0,
    keys: new Set(),
    dragOrigin: null,
    dragTiltX: 0,
    dragTiltY: 0,
  };

  // ---------------------------------------------------------
  // 1. AUTO-DISCOVER LEVEL HTML FILES
  // ---------------------------------------------------------
  async function discoverLevels() {
    const found = [];
    for (let n = 1; n <= CONFIG.maxLevels; n++) {
      const url = CONFIG.levelUrl(n);
      try {
        const res = await fetch(url);
        if (!res.ok) break;

        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const root = doc.querySelector('[data-maze-level]');
        // Stop if host returned a generic 404 HTML page without our marker
        if (!root) break;

        found.push({
          number: n,
          url,
          title: root.dataset.title || `Level ${n}`,
          subtitle: root.dataset.subtitle || '',
          html,
        });
      } catch {
        break;
      }
    }
    return found;
  }

  // ---------------------------------------------------------
  // 2. PARSE LEVEL HTML (Supports ASCII Grid & SVG)
  // ---------------------------------------------------------
  function parseLevelHTML(html, fallbackTitle) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const root = doc.querySelector('[data-maze-level]');
    if (!root) throw new Error('Missing [data-maze-level] container.');

    const theme = {
      accent: root.dataset.accent || '#38bdf8',
      wall: root.dataset.wallColor || '#1e293b',
      wallStroke: root.dataset.wallStroke || '#334155',
      floor: root.dataset.floorColor || '#07090d',
      goal: root.dataset.goalColor || '#22c55e',
    };
    const gravity = parseFloat(root.dataset.gravity) || 1400;
    const title = root.dataset.title || fallbackTitle;

    const gridEl = root.querySelector('pre.maze-grid');
    const svgEl = root.querySelector('svg.maze-svg');

    if (gridEl) {
      return parseAsciiGrid(gridEl.textContent, { title, gravity, theme });
    }
    if (svgEl) {
      return parseSvgMaze(svgEl, root, { title, gravity, theme });
    }
    throw new Error('Level must contain <pre class="maze-grid"> or <svg class="maze-svg">.');
  }

  function parseAsciiGrid(rawText, meta) {
    const lines = rawText
      .replace(/\r/g, '')
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);

    const rows = lines.length;
    const cols = Math.max(...lines.map((l) => l.length));
    const cell = 40;
    const grid = lines.map((l) => l.padEnd(cols, ' ').split(''));

    const walls = [];
    const holes = [];
    let start = { x: cell * 1.5, y: cell * 1.5 };
    let goal = { x: (cols - 1.5) * cell, y: (rows - 1.5) * cell, r: cell * 0.38 };

    // Extract entities
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const ch = grid[r][c];
        const cx = (c + 0.5) * cell;
        const cy = (r + 0.5) * cell;
        if (ch === 'S') start = { x: cx, y: cy };
        else if (ch === 'G') goal = { x: cx, y: cy, r: cell * 0.38 };
        else if (ch === 'O') holes.push({ x: cx, y: cy, r: cell * 0.35 });
      }
    }

    // Merge contiguous '#' cells into smooth rectangles to avoid internal corner snags
    const visited = Array.from({ length: rows }, () => Array(cols).fill(false));
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (grid[r][c] === '#' && !visited[r][c]) {
          let w = 1;
          while (c + w < cols && grid[r][c + w] === '#' && !visited[r][c + w]) w++;
          let h = 1;
          outer: while (r + h < rows) {
            for (let x = c; x < c + w; x++) {
              if (grid[r + h][x] !== '#' || visited[r + h][x]) break outer;
            }
            h++;
          }
          for (let y = r; y < r + h; y++) {
            for (let x = c; x < c + w; x++) visited[y][x] = true;
          }
          walls.push({ x: c * cell, y: r * cell, w: w * cell, h: h * cell });
        }
      }
    }

    return {
      ...meta,
      width: cols * cell,
      height: rows * cell,
      ballRadius: cell * 0.33,
      walls,
      holes,
      start,
      goal,
    };
  }

  function parseSvgMaze(svg, root, meta) {
    const vb = (svg.getAttribute('viewBox') || '0 0 400 600').trim().split(/[\s,]+/).map(Number);
    const width = vb[2] || 400;
    const height = vb[3] || 600;
    const ballRadius = parseFloat(root.dataset.ballRadius) || 13;

    const num = (el, attr, def = 0) => parseFloat(el.getAttribute(attr)) || def;

    const walls = [...svg.querySelectorAll('rect.wall')].map((el) => ({
      x: num(el, 'x'),
      y: num(el, 'y'),
      w: num(el, 'width'),
      h: num(el, 'height'),
    }));

    const holes = [...svg.querySelectorAll('circle.hole')].map((el) => ({
      x: num(el, 'cx'),
      y: num(el, 'cy'),
      r: num(el, 'r', 16),
    }));

    const startEl = svg.querySelector('circle.start');
    const goalEl = svg.querySelector('circle.goal');

    const start = startEl
      ? { x: num(startEl, 'cx'), y: num(startEl, 'cy') }
      : { x: 40, y: 40 };

    const goal = goalEl
      ? { x: num(goalEl, 'cx'), y: num(goalEl, 'cy'), r: num(goalEl, 'r', 20) }
      : { x: width - 40, y: height - 40, r: 20 };

    return { ...meta, width, height, ballRadius, walls, holes, start, goal };
  }

  // ---------------------------------------------------------
  // 3. LEVEL LOADING & SIZING
  // ---------------------------------------------------------
  function loadLevel(index) {
    state.currentIndex = index;
    const meta = state.levels[index];
    state.level = parseLevelHTML(meta.html, meta.title);

    document.documentElement.style.setProperty('--accent', state.level.theme.accent);
    elTitle.textContent = `${meta.number}. ${state.level.title}`;

    resetBall(true);
    resizeCanvas();
    renderLevelList();
    overlays.win.classList.add('hidden');
  }

  function resetBall(resetTimer = false) {
    const lv = state.level;
    state.ball = {
      x: lv.start.x,
      y: lv.start.y,
      vx: 0,
      vy: 0,
      r: lv.ballRadius,
    };
    state.won = false;
    if (resetTimer) {
      state.elapsed = 0;
      elTimer.textContent = '00.0s';
    }
  }

  function resizeCanvas() {
    if (!state.level) return;
    const stage = canvas.parentElement;
    const availW = stage.clientWidth - 24;
    const availH = stage.clientHeight - 24;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const scale = Math.min(availW / state.level.width, availH / state.level.height);
    state.scale = scale;

    const cssW = Math.floor(state.level.width * scale);
    const cssH = Math.floor(state.level.height * scale);

    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.width = Math.floor(cssW * dpr);
    canvas.height = Math.floor(cssH * dpr);

    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
  }

  // ---------------------------------------------------------
  // 4. GYRO, KEYBOARD & DRAG INPUT
  // ---------------------------------------------------------
  async function enableGyro() {
    if (typeof DeviceOrientationEvent === 'undefined') {
      return false;
    }
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const perm = await DeviceOrientationEvent.requestPermission();
        if (perm !== 'granted') return false;
      } catch {
        return false;
      }
    }
    window.addEventListener('deviceorientation', onDeviceOrientation, true);
    state.gyroEnabled = true;
    state.needsCalibration = true;
    return true;
  }

  function onDeviceOrientation(e) {
    if (e.beta === null || e.gamma === null) return;
    state.rawBeta = e.beta;
    state.rawGamma = e.gamma;

    if (state.needsCalibration) {
      calibrateGyro();
      state.needsCalibration = false;
    }
  }

  function calibrateGyro() {
    state.calBeta = state.rawBeta;
    state.calGamma = state.rawGamma;
    vibrate(15);
  }

  function computeInputVector() {
    let tx = 0;
    let ty = 0;

    if (state.gyroEnabled) {
      const db = state.rawBeta - state.calBeta;
      const dg = state.rawGamma - state.calGamma;
      const angle = (screen.orientation && screen.orientation.angle) ?? window.orientation ?? 0;

      if (angle === 90) {
        tx = db;
        ty = -dg;
      } else if (angle === -90 || angle === 270) {
        tx = -db;
        ty = dg;
      } else if (angle === 180) {
        tx = -dg;
        ty = -db;
      } else {
        tx = dg;
        ty = db;
      }

      tx = clamp(tx / CONFIG.maxTiltDeg, -1, 1);
      ty = clamp(ty / CONFIG.maxTiltDeg, -1, 1);

      if (Math.abs(tx) < CONFIG.deadzone) tx = 0;
      if (Math.abs(ty) < CONFIG.deadzone) ty = 0;
    }

    // Keyboard override/addition (desktop testing)
    if (state.keys.has('ArrowLeft') || state.keys.has('KeyA')) tx -= 0.85;
    if (state.keys.has('ArrowRight') || state.keys.has('KeyD')) tx += 0.85;
    if (state.keys.has('ArrowUp') || state.keys.has('KeyW')) ty -= 0.85;
    if (state.keys.has('ArrowDown') || state.keys.has('KeyS')) ty += 0.85;

    // Pointer/touch drag fallback
    if (state.dragOrigin) {
      tx += state.dragTiltX;
      ty += state.dragTiltY;
    }

    state.tiltX = clamp(tx, -1, 1);
    state.tiltY = clamp(ty, -1, 1);

    // Update live tilt gauge
    elTiltDot.style.transform = `translate(calc(-50% + ${state.tiltX * 11}px), calc(-50% + ${state.tiltY * 11}px))`;
  }

  // ---------------------------------------------------------
  // 5. PHYSICS & COLLISION
  // ---------------------------------------------------------
  function stepPhysics(dt) {
    const lv = state.level;
    const b = state.ball;
    const subDt = dt / CONFIG.substeps;

    for (let s = 0; s < CONFIG.substeps; s++) {
      b.vx += state.tiltX * lv.gravity * subDt;
      b.vy += state.tiltY * lv.gravity * subDt;

      const damp = Math.pow(CONFIG.friction, subDt * 60);
      b.vx *= damp;
      b.vy *= damp;

      const speed = Math.hypot(b.vx, b.vy);
      if (speed > CONFIG.maxSpeed) {
        const k = CONFIG.maxSpeed / speed;
        b.vx *= k;
        b.vy *= k;
      }

      b.x += b.vx * subDt;
      b.y += b.vy * subDt;

      // World boundary safety clamp
      if (b.x < b.r) { b.x = b.r; b.vx = Math.abs(b.vx) * CONFIG.bounce; }
      if (b.x > lv.width - b.r) { b.x = lv.width - b.r; b.vx = -Math.abs(b.vx) * CONFIG.bounce; }
      if (b.y < b.r) { b.y = b.r; b.vy = Math.abs(b.vy) * CONFIG.bounce; }
      if (b.y > lv.height - b.r) { b.y = lv.height - b.r; b.vy = -Math.abs(b.vy) * CONFIG.bounce; }

      // Wall collisions
      for (const wall of lv.walls) {
        const impact = resolveWallCollision(b, wall, CONFIG.bounce);
        if (impact > 150) vibrateThrottled(10);
      }

      // Trap hole checks
      for (const hole of lv.holes) {
        const d = Math.hypot(b.x - hole.x, b.y - hole.y);
        if (d < hole.r * 0.82) {
          vibrate(60);
          resetBall(false);
          return;
        }
      }

      // Goal check
      const distToGoal = Math.hypot(b.x - lv.goal.x, b.y - lv.goal.y);
      if (distToGoal < lv.goal.r * 0.85) {
        handleWin();
        return;
      }
    }
  }

  function resolveWallCollision(ball, wall, bounce) {
    const closestX = clamp(ball.x, wall.x, wall.x + wall.w);
    const closestY = clamp(ball.y, wall.y, wall.y + wall.h);
    const dx = ball.x - closestX;
    const dy = ball.y - closestY;
    const distSq = dx * dx + dy * dy;

    if (distSq >= ball.r * ball.r) return 0;

    let nx, ny, overlap;
    if (distSq === 0) {
      const left = ball.x - wall.x;
      const right = wall.x + wall.w - ball.x;
      const top = ball.y - wall.y;
      const bottom = wall.y + wall.h - ball.y;
      const min = Math.min(left, right, top, bottom);
      if (min === left) { nx = -1; ny = 0; overlap = left + ball.r; }
      else if (min === right) { nx = 1; ny = 0; overlap = right + ball.r; }
      else if (min === top) { nx = 0; ny = -1; overlap = top + ball.r; }
      else { nx = 0; ny = 1; overlap = bottom + ball.r; }
    } else {
      const dist = Math.sqrt(distSq);
      nx = dx / dist;
      ny = dy / dist;
      overlap = ball.r - dist;
    }

    ball.x += nx * overlap;
    ball.y += ny * overlap;

    const vn = ball.vx * nx + ball.vy * ny;
    if (vn < 0) {
      ball.vx -= (1 + bounce) * vn * nx;
      ball.vy -= (1 + bounce) * vn * ny;
      return Math.abs(vn);
    }
    return 0;
  }

  function handleWin() {
    state.won = true;
    vibrate([30, 50, 80]);
    const isLast = state.currentIndex >= state.levels.length - 1;
    elWinStats.textContent = `Completed in ${state.elapsed.toFixed(1)}s`;
    document.getElementById('btn-next-level').textContent = isLast
      ? 'Play Again from Level 1'
      : `Next: Level ${state.currentIndex + 2}`;
    overlays.win.classList.remove('hidden');
  }

  // ---------------------------------------------------------
  // 6. RENDERING
  // ---------------------------------------------------------
  function draw(now) {
    const lv = state.level;
    if (!lv) return;

    // Floor
    ctx.fillStyle = lv.theme.floor;
    ctx.fillRect(0, 0, lv.width, lv.height);

    // Subtle start pad
    ctx.beginPath();
    ctx.arc(lv.start.x, lv.start.y, lv.ballRadius * 1.15, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Trap holes
    for (const h of lv.holes) {
      const g = ctx.createRadialGradient(h.x, h.y, h.r * 0.2, h.x, h.y, h.r);
      g.addColorStop(0, '#000000');
      g.addColorStop(0.75, '#090d14');
      g.addColorStop(1, '#ef4444');
      ctx.beginPath();
      ctx.arc(h.x, h.y, h.r, 0, Math.PI * 2);
      ctx.fillStyle = g;
      ctx.fill();
    }

    // Pulsing Goal Portal
    const pulse = 0.88 + Math.sin(now * 0.005) * 0.12;
    const goalGrad = ctx.createRadialGradient(
      lv.goal.x, lv.goal.y, 2,
      lv.goal.x, lv.goal.y, lv.goal.r * 1.25
    );
    goalGrad.addColorStop(0, '#ffffff');
    goalGrad.addColorStop(0.35, lv.theme.goal);
    goalGrad.addColorStop(1, 'rgba(34, 197, 94, 0)');
    ctx.beginPath();
    ctx.arc(lv.goal.x, lv.goal.y, lv.goal.r * 1.25 * pulse, 0, Math.PI * 2);
    ctx.fillStyle = goalGrad;
    ctx.fill();

    // Walls
    ctx.fillStyle = lv.theme.wall;
    ctx.strokeStyle = lv.theme.wallStroke;
    ctx.lineWidth = 1.5;
    for (const w of lv.walls) {
      ctx.fillRect(w.x, w.y, w.w, w.h);
      ctx.strokeRect(w.x + 0.75, w.y + 0.75, w.w - 1.5, w.h - 1.5);
    }

    // Ball with metallic sheen
    const b = state.ball;
    const ballGrad = ctx.createRadialGradient(
      b.x - b.r * 0.35, b.y - b.r * 0.35, b.r * 0.15,
      b.x, b.y, b.r
    );
    ballGrad.addColorStop(0, '#ffffff');
    ballGrad.addColorStop(0.45, lv.theme.accent);
    ballGrad.addColorStop(1, '#0f172a');

    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    ctx.fillStyle = ballGrad;
    ctx.fill();
  }

  function loop(now) {
    const dt = state.lastFrame ? Math.min((now - state.lastFrame) / 1000, 0.033) : 0;
    state.lastFrame = now;

    if (state.running && !state.won && state.level) {
      computeInputVector();
      stepPhysics(dt);
      state.elapsed += dt;
      elTimer.textContent = `${state.elapsed.toFixed(1).padStart(4, '0')}s`;
    }

    draw(now);
    requestAnimationFrame(loop);
  }

  // ---------------------------------------------------------
  // 7. UI & EVENTS
  // ---------------------------------------------------------
  function renderLevelList() {
    elLevelList.innerHTML = '';
    state.levels.forEach((lv, idx) => {
      const btn = document.createElement('button');
      btn.className = `level-item${idx === state.currentIndex ? ' active' : ''}`;
      btn.innerHTML = `
        <div>
          <strong>${lv.number}. ${lv.title}</strong>
          ${lv.subtitle ? `<small>${lv.subtitle}</small>` : ''}
        </div>
        <span>${idx === state.currentIndex ? '●' : '→'}</span>
      `;
      btn.onclick = () => {
        loadLevel(idx);
        overlays.levels.classList.add('hidden');
      };
      elLevelList.appendChild(btn);
    });
  }

  function bindEvents() {
    window.addEventListener('resize', resizeCanvas);

    window.addEventListener('keydown', (e) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
      }
      state.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => state.keys.delete(e.code));

    // Pointer / touch drag fallback directly on canvas
    canvas.addEventListener('pointerdown', (e) => {
      state.dragOrigin = { x: e.clientX, y: e.clientY };
      state.dragTiltX = 0;
      state.dragTiltY = 0;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!state.dragOrigin) return;
      state.dragTiltX = clamp((e.clientX - state.dragOrigin.x) / 60, -1, 1);
      state.dragTiltY = clamp((e.clientY - state.dragOrigin.y) / 60, -1, 1);
    });
    const endDrag = () => {
      state.dragOrigin = null;
      state.dragTiltX = 0;
      state.dragTiltY = 0;
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    // Buttons
    document.getElementById('btn-start-gyro').onclick = async () => {
      await enableGyro();
      overlays.start.classList.add('hidden');
      state.running = true;
    };

    document.getElementById('btn-start-fallback').onclick = () => {
      overlays.start.classList.add('hidden');
      state.running = true;
    };

    document.getElementById('btn-calibrate').onclick = calibrateGyro;
    document.getElementById('btn-restart').onclick = () => resetBall(true);

    document.getElementById('btn-levels').onclick = () => {
      renderLevelList();
      overlays.levels.classList.remove('hidden');
    };
    document.getElementById('btn-close-levels').onclick = () => {
      overlays.levels.classList.add('hidden');
    };

    document.getElementById('btn-replay-level').onclick = () => {
      overlays.win.classList.add('hidden');
      resetBall(true);
    };

    document.getElementById('btn-next-level').onclick = () => {
      const next = (state.currentIndex + 1) % state.levels.length;
      loadLevel(next);
    };
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function vibrate(pattern) {
    if (navigator.vibrate) navigator.vibrate(pattern);
  }

  function vibrateThrottled(ms) {
    const now = performance.now();
    if (now - state.lastVibe > 120) {
      state.lastVibe = now;
      vibrate(ms);
    }
  }
function setupPWA() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      });
    }

    let deferredPrompt = null;
    const btnHud = document.getElementById('btn-install-hud');
    const btnStart = document.getElementById('btn-install-start');
    const iosHint = document.getElementById('ios-install-hint');

    const toggleInstallButtons = (show) => {
      btnHud?.classList.toggle('hidden', !show);
      btnStart?.classList.toggle('hidden', !show);
    };

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      toggleInstallButtons(true);
    });

    const triggerInstall = async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        deferredPrompt = null;
        toggleInstallButtons(false);
      }
    };

    btnHud?.addEventListener('click', triggerInstall);
    btnStart?.addEventListener('click', triggerInstall);

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      toggleInstallButtons(false);
    });

    // iOS Safari does not fire beforeinstallprompt
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (isIOS && !isStandalone) {
      iosHint?.classList.remove('hidden');
    }
  }function setupPWA() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      });
    }

    let deferredPrompt = null;
    const btnHud = document.getElementById('btn-install-hud');
    const btnStart = document.getElementById('btn-install-start');
    const iosHint = document.getElementById('ios-install-hint');

    const toggleInstallButtons = (show) => {
      btnHud?.classList.toggle('hidden', !show);
      btnStart?.classList.toggle('hidden', !show);
    };

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      toggleInstallButtons(true);
    });

    const triggerInstall = async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        deferredPrompt = null;
        toggleInstallButtons(false);
      }
    };

    btnHud?.addEventListener('click', triggerInstall);
    btnStart?.addEventListener('click', triggerInstall);

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      toggleInstallButtons(false);
    });

    // iOS Safari does not fire beforeinstallprompt
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (isIOS && !isStandalone) {
      iosHint?.classList.remove('hidden');
    }
  }
  // ---------------------------------------------------------
  // 8. BOOTSTRAP
  // ---------------------------------------------------------
  async function init() {
    bindEvents();
    state.levels = await discoverLevels();

    if (state.levels.length === 0) {
      overlays.start.classList.add('hidden');
      overlays.error.classList.remove('hidden');
      elErrorMsg.textContent =
        'No level files found in levels/level1.html. Make sure you are running this via a local server or HTTPS host (browsers block fetch() on file:// URLs).';
      return;
    }

    loadLevel(0);
    requestAnimationFrame(loop);
  }

  init();
})();
