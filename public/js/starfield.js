/**
 * PeerDrop - Celestial Starfield & Micro-Constellation Interactive Engine
 * Renders an ultra-lightweight constellation field matching the reference aesthetic
 * (5-pointed star outlines, sparkle stars, delicate dots) with dynamic mouse-hover illumination.
 * 
 * Optimized for minimal CPU/VRAM usage:
 * - Uses a single 2D Canvas with retina DPR scaling
 * - Opportunistic event loop: sleeps when mouse is idle and twinkles are static
 * - Pauses completely when document is hidden/backgrounded
 */

export class Starfield {
  constructor(canvasId = 'starfield-canvas') {
    this.canvas = document.getElementById(canvasId);
    if (!this.canvas) return;

    this.ctx = this.canvas.getContext('2d', { alpha: true });
    if (!this.ctx) return;

    this.stars = [];
    this.width = 0;
    this.height = 0;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.mouse = {
      x: -9999,
      y: -9999,
      targetX: -9999,
      targetY: -9999,
      active: false,
      lastMoveTime: 0
    };

    this.isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    this.animId = null;
    this.isSleeping = false;

    this.init();
  }

  init() {
    this.resize();
    this.createStars();
    this.bindEvents();
    this.startLoop();
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.width = w;
    this.height = h;

    this.canvas.width = Math.floor(w * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;

    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  createStars() {
    // Determine count based on screen area: ~45 on mobile, ~65 on desktop
    const area = this.width * this.height;
    const count = Math.max(36, Math.min(68, Math.floor(area / 32000)));

    this.stars = [];
    const types = ['outline-star', 'sparkle', 'dot', 'dot', 'dot', 'filled-star'];

    for (let i = 0; i < count; i++) {
      const type = types[Math.floor(Math.random() * types.length)];
      let size = 1.6;
      if (type === 'outline-star') {
        size = 6 + Math.random() * 5.5; // 6px to 11.5px
      } else if (type === 'sparkle') {
        size = 5 + Math.random() * 4.5;
      } else if (type === 'filled-star') {
        size = 4 + Math.random() * 3.5;
      } else {
        // Dot
        size = 1.2 + Math.random() * 2.2; // 1.2px to 3.4px
      }

      this.stars.push({
        x: Math.random() * this.width,
        y: Math.random() * this.height,
        origX: 0,
        origY: 0,
        type,
        size,
        rotation: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 0.004,
        twinkleSpeed: 0.0018 + Math.random() * 0.0025,
        twinklePhase: Math.random() * Math.PI * 2,
        baseAlpha: type === 'dot' ? (0.35 + Math.random() * 0.4) : (0.45 + Math.random() * 0.35),
        currentHover: 0,
        targetHover: 0
      });
    }

    // Save proportional coords
    this.stars.forEach(s => {
      s.origX = s.x / (this.width || 1);
      s.origY = s.y / (this.height || 1);
    });
  }

  bindEvents() {
    window.addEventListener('resize', () => {
      const oldW = this.width;
      const oldH = this.height;
      this.resize();
      // Reposition existing stars proportionally so they don't jump
      this.stars.forEach(s => {
        s.x = s.origX * this.width;
        s.y = s.origY * this.height;
      });
      this.wakeUp();
    }, { passive: true });

    // Track mouse / pointer movement
    const onMove = (e) => {
      this.mouse.targetX = e.clientX;
      this.mouse.targetY = e.clientY;
      this.mouse.active = true;
      this.mouse.lastMoveTime = performance.now();
      this.wakeUp();
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onMove, { passive: true });

    window.addEventListener('pointerleave', () => {
      this.mouse.active = false;
      this.mouse.targetX = -9999;
      this.mouse.targetY = -9999;
      this.wakeUp();
    }, { passive: true });

    // Theme changes
    const observer = new MutationObserver(() => {
      this.isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      this.wakeUp();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // Document visibility change (battery saving)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (this.animId) {
          cancelAnimationFrame(this.animId);
          this.animId = null;
        }
      } else {
        this.wakeUp();
      }
    });
  }

  wakeUp() {
    if (this.isSleeping) {
      this.isSleeping = false;
      this.startLoop();
    }
  }

  startLoop() {
    if (this.animId) return;

    const render = (timestamp) => {
      this.draw(timestamp);

      // Check if we can sleep to save battery:
      // If mouse inactive for > 2 seconds and all star hover glows are virtually 0
      const now = performance.now();
      const isMouseQuiet = (now - this.mouse.lastMoveTime) > 2200;
      let hasActiveGlow = false;

      for (let i = 0; i < this.stars.length; i++) {
        if (this.stars[i].currentHover > 0.005) {
          hasActiveGlow = true;
          break;
        }
      }

      if (isMouseQuiet && !hasActiveGlow && !this.mouse.active) {
        // Render one crisp resting frame and sleep
        this.isSleeping = true;
        this.animId = null;
        return;
      }

      this.animId = requestAnimationFrame(render);
    };

    this.animId = requestAnimationFrame(render);
  }

  draw(timestamp) {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);

    // Smooth mouse position interpolation
    if (this.mouse.active) {
      this.mouse.x += (this.mouse.targetX - this.mouse.x) * 0.2;
      this.mouse.y += (this.mouse.targetY - this.mouse.y) * 0.2;
    } else {
      this.mouse.x = -9999;
      this.mouse.y = -9999;
    }

    const hoverRadius = 145; // Interactive glowing range
    const isDark = this.isDark;

    // Palette definition
    // Light mode: refined dark slate/charcoal outlines & dots matching uploaded reference
    // Hover: celestial electric blue glow
    const strokeColorLight = 'rgba(50, 58, 72, 0.48)';
    const dotColorLight = 'rgba(40, 48, 62, 0.65)';
    const glowColorLight = 'rgba(0, 113, 227, 0.85)';
    const haloGlowLight = 'rgba(0, 113, 227, 0.22)';

    // Dark mode: moonlight silver/white
    // Hover: brilliant cyan/azure bloom
    const strokeColorDark = 'rgba(235, 245, 255, 0.55)';
    const dotColorDark = 'rgba(255, 255, 255, 0.75)';
    const glowColorDark = 'rgba(147, 197, 253, 0.95)';
    const haloGlowDark = 'rgba(96, 165, 250, 0.28)';

    const activeHoveredStars = [];

    // 1. Calculate hover & render glowing halos
    for (let i = 0; i < this.stars.length; i++) {
      const star = this.stars[i];

      // Subtle slow rotation
      star.rotation += star.rotSpeed;

      // Distance to mouse cursor
      const dx = star.x - this.mouse.x;
      const dy = star.y - this.mouse.y;
      const dist = Math.hypot(dx, dy);

      if (dist < hoverRadius && this.mouse.active) {
        star.targetHover = Math.pow(1 - (dist / hoverRadius), 1.6);
      } else {
        star.targetHover = 0;
      }

      // Smooth hover easing
      star.currentHover += (star.targetHover - star.currentHover) * 0.14;

      if (star.currentHover > 0.08) {
        activeHoveredStars.push(star);

        // Draw luminous radial bloom halo around hovered star
        const bloomRadius = star.size * (2.8 + star.currentHover * 3.5);
        const grad = ctx.createRadialGradient(star.x, star.y, 0, star.x, star.y, bloomRadius);
        grad.addColorStop(0, isDark ? haloGlowDark : haloGlowLight);
        grad.addColorStop(1, 'rgba(0, 113, 227, 0)');

        ctx.save();
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(star.x, star.y, bloomRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 2. Draw faint celestial constellation lines between stars near the cursor
    if (activeHoveredStars.length > 1) {
      ctx.save();
      for (let i = 0; i < activeHoveredStars.length; i++) {
        for (let j = i + 1; j < activeHoveredStars.length; j++) {
          const s1 = activeHoveredStars[i];
          const s2 = activeHoveredStars[j];
          const dist = Math.hypot(s1.x - s2.x, s1.y - s2.y);
          if (dist < 130) {
            const lineAlpha = (1 - dist / 130) * Math.min(s1.currentHover, s2.currentHover) * 0.4;
            ctx.strokeStyle = isDark 
              ? `rgba(147, 197, 253, ${lineAlpha})`
              : `rgba(0, 113, 227, ${lineAlpha})`;
            ctx.lineWidth = 0.9;
            ctx.setLineDash([2, 4]); // Delicate dashed constellation link
            ctx.beginPath();
            ctx.moveTo(s1.x, s1.y);
            ctx.lineTo(s2.x, s2.y);
            ctx.stroke();
          }
        }
      }
      ctx.restore();
    }

    // 3. Draw Stars & Dots
    for (let i = 0; i < this.stars.length; i++) {
      const star = this.stars[i];
      const h = star.currentHover;

      // Resting twinkle factor
      const twinkle = Math.sin(star.twinklePhase + timestamp * star.twinkleSpeed) * 0.2 + 0.8;
      const alpha = Math.min(1, star.baseAlpha * twinkle + h * 0.65);
      const scale = 1 + h * 0.35; // Expand slightly when glowing
      const size = star.size * scale;

      ctx.save();
      ctx.translate(star.x, star.y);
      ctx.rotate(star.rotation);

      if (star.type === 'outline-star') {
        // 5-Pointed Outline Star (Exact match to reference)
        this.draw5PointStar(ctx, 0, 0, 5, size, size * 0.44);
        ctx.lineWidth = 1.1 + h * 0.6;
        ctx.strokeStyle = h > 0.1 
          ? (isDark ? glowColorDark : glowColorLight)
          : (isDark ? strokeColorDark : strokeColorLight);
        ctx.globalAlpha = alpha;
        ctx.stroke();

        if (h > 0.15) {
          // Subtle inner glow
          ctx.fillStyle = isDark ? 'rgba(191, 219, 254, 0.25)' : 'rgba(0, 113, 227, 0.15)';
          ctx.fill();
        }
      } else if (star.type === 'filled-star') {
        // Small 5-pointed solid star
        this.draw5PointStar(ctx, 0, 0, 5, size, size * 0.44);
        ctx.fillStyle = h > 0.1 
          ? (isDark ? glowColorDark : glowColorLight)
          : (isDark ? strokeColorDark : strokeColorLight);
        ctx.globalAlpha = alpha;
        ctx.fill();
      } else if (star.type === 'sparkle') {
        // 4-Pointed Sparkle / Diamond Star
        this.drawSparkle(ctx, 0, 0, size);
        ctx.lineWidth = 1.0 + h * 0.5;
        ctx.strokeStyle = h > 0.1 
          ? (isDark ? glowColorDark : glowColorLight)
          : (isDark ? strokeColorDark : strokeColorLight);
        ctx.globalAlpha = alpha;
        ctx.stroke();
      } else {
        // Crisp Dot / Particle
        ctx.beginPath();
        ctx.arc(0, 0, size, 0, Math.PI * 2);
        ctx.fillStyle = h > 0.1 
          ? (isDark ? glowColorDark : glowColorLight)
          : (isDark ? dotColorDark : dotColorLight);
        ctx.globalAlpha = alpha;
        ctx.fill();
      }

      ctx.restore();
    }
  }

  draw5PointStar(ctx, cx, cy, spikes, outerRadius, innerRadius) {
    let rot = (Math.PI / 2) * 3;
    let x = cx;
    let y = cy;
    const step = Math.PI / spikes;

    ctx.beginPath();
    ctx.moveTo(cx, cy - outerRadius);
    for (let i = 0; i < spikes; i++) {
      x = cx + Math.cos(rot) * outerRadius;
      y = cy + Math.sin(rot) * outerRadius;
      ctx.lineTo(x, y);
      rot += step;

      x = cx + Math.cos(rot) * innerRadius;
      y = cy + Math.sin(rot) * innerRadius;
      ctx.lineTo(x, y);
      rot += step;
    }
    ctx.lineTo(cx, cy - outerRadius);
    ctx.closePath();
  }

  drawSparkle(ctx, cx, cy, size) {
    ctx.beginPath();
    ctx.moveTo(cx, cy - size);
    ctx.quadraticCurveTo(cx, cy, cx + size, cy);
    ctx.quadraticCurveTo(cx, cy, cx, cy + size);
    ctx.quadraticCurveTo(cx, cy, cx - size, cy);
    ctx.quadraticCurveTo(cx, cy, cx, cy - size);
    ctx.closePath();
  }
}
