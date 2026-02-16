// ============================================================
// Hand Synth — Gesture-controlled synthesizer
// ============================================================

(function () {
    "use strict";

    // ---- DOM refs ----
    const video = document.getElementById("video");
    const overlayCanvas = document.getElementById("overlay");
    const overlayCtx = overlayCanvas.getContext("2d");
    const waveformCanvas = document.getElementById("waveform");
    const waveformCtx = waveformCanvas.getContext("2d");
    const startOverlay = document.getElementById("start-overlay");
    const startBtn = document.getElementById("start-btn");

    const paramEls = {
        cutoff: document.querySelector("#param-cutoff .param-value"),
        peak: document.querySelector("#param-peak .param-value"),
        lfo: document.querySelector("#param-lfo .param-value"),
        attack: document.querySelector("#param-attack .param-value"),
    };

    // ---- Constants ----
    // MediaPipe landmark indices
    const INDEX_TIP = 8;
    const THUMB_TIP = 4;

    // Synth parameter ranges
    const CUTOFF_MIN = 80;
    const CUTOFF_MAX = 12000;
    const PEAK_MIN = 0.1;
    const PEAK_MAX = 25;
    const LFO_MIN = 0.1;
    const LFO_MAX = 20;
    const ATTACK_MIN = 5;
    const ATTACK_MAX = 2000;

    // ---- State ----
    let audioCtx = null;
    let synthNodes = null;
    let analyser = null;
    let isPlaying = false;
    let handsDetector = null;

    // Current finger positions (normalised 0-1, mirrored for display)
    let fingers = {
        rightIndex: null,  // { x, y }
        rightThumb: null,
        leftIndex: null,
        leftThumb: null,
    };

    // Smoothed synth params
    let smoothed = { cutoff: 500, peak: 1, lfo: 1, attack: 100 };
    const SMOOTH = 0.25; // lerp factor per frame

    // ============================================================
    // Audio engine
    // ============================================================

    function createSynthEngine(ctx) {
        // Oscillators → filter → gain → analyser → destination
        //   LFO modulates filter frequency

        // Main oscillator (sawtooth for rich harmonics)
        const osc = ctx.createOscillator();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(110, ctx.currentTime); // base A2

        // Sub oscillator one octave below
        const subOsc = ctx.createOscillator();
        subOsc.type = "sine";
        subOsc.frequency.setValueAtTime(55, ctx.currentTime);

        // Filter
        const filter = ctx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.setValueAtTime(500, ctx.currentTime);
        filter.Q.setValueAtTime(1, ctx.currentTime);

        // LFO → filter frequency
        const lfo = ctx.createOscillator();
        lfo.type = "sine";
        lfo.frequency.setValueAtTime(1, ctx.currentTime);
        const lfoGain = ctx.createGain();
        lfoGain.gain.setValueAtTime(400, ctx.currentTime);
        lfo.connect(lfoGain);
        lfoGain.connect(filter.frequency);

        // Main gain (envelope target)
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0, ctx.currentTime);

        // Analyser for waveform
        const analyserNode = ctx.createAnalyser();
        analyserNode.fftSize = 2048;

        // Connections
        osc.connect(filter);
        subOsc.connect(filter);
        filter.connect(gain);
        gain.connect(analyserNode);
        analyserNode.connect(ctx.destination);

        osc.start();
        subOsc.start();
        lfo.start();

        return { osc, subOsc, filter, lfo, lfoGain, gain, analyser: analyserNode };
    }

    function startAudio() {
        if (audioCtx) return;
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        synthNodes = createSynthEngine(audioCtx);
        analyser = synthNodes.analyser;
    }

    // Trigger envelope (attack phase)
    function triggerAttack(attackMs) {
        if (!synthNodes) return;
        const now = audioCtx.currentTime;
        const g = synthNodes.gain.gain;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0.35, now + attackMs / 1000);
    }

    // Release envelope
    function triggerRelease() {
        if (!synthNodes) return;
        const now = audioCtx.currentTime;
        const g = synthNodes.gain.gain;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0, now + 0.3);
    }

    // Update synth parameters in real time
    function updateSynthParams(cutoff, peak, lfoRate, attackMs) {
        if (!synthNodes) return;
        const now = audioCtx.currentTime;
        synthNodes.filter.frequency.setTargetAtTime(cutoff, now, 0.05);
        synthNodes.filter.Q.setTargetAtTime(peak, now, 0.05);
        synthNodes.lfo.frequency.setTargetAtTime(lfoRate, now, 0.05);
        synthNodes.lfoGain.gain.setTargetAtTime(cutoff * 0.3, now, 0.05);

        // Derive base pitch from the area-ish combination
        const freq = 55 + (cutoff / CUTOFF_MAX) * 165; // A1 to ~E3
        synthNodes.osc.frequency.setTargetAtTime(freq, now, 0.05);
        synthNodes.subOsc.frequency.setTargetAtTime(freq / 2, now, 0.05);
    }

    // ============================================================
    // Hand tracking (MediaPipe Hands)
    // ============================================================

    function initHandTracking() {
        const hands = new Hands({
            locateFile: (file) =>
                `https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/${file}`,
        });

        hands.setOptions({
            maxNumHands: 2,
            modelComplexity: 1,
            minDetectionConfidence: 0.7,
            minTrackingConfidence: 0.6,
        });

        hands.onResults(onHandResults);
        handsDetector = hands;

        const camera = new Camera(video, {
            onFrame: async () => {
                await handsDetector.send({ image: video });
            },
            width: 1280,
            height: 720,
        });
        camera.start();
    }

    function classifyHand(landmarks, handedness) {
        // MediaPipe "Right" label = user's right hand (mirrored in camera)
        return handedness;
    }

    function onHandResults(results) {
        // Reset
        fingers.rightIndex = null;
        fingers.rightThumb = null;
        fingers.leftIndex = null;
        fingers.leftThumb = null;

        if (results.multiHandLandmarks && results.multiHandedness) {
            for (let i = 0; i < results.multiHandLandmarks.length; i++) {
                const lm = results.multiHandLandmarks[i];
                const label = results.multiHandedness[i].label; // "Left" or "Right"

                // MediaPipe labels are from the subject's perspective
                // In mirrored video: subject's Right appears on left side of screen
                if (label === "Right") {
                    fingers.rightIndex = { x: lm[INDEX_TIP].x, y: lm[INDEX_TIP].y };
                    fingers.rightThumb = { x: lm[THUMB_TIP].x, y: lm[THUMB_TIP].y };
                } else {
                    fingers.leftIndex = { x: lm[INDEX_TIP].x, y: lm[INDEX_TIP].y };
                    fingers.leftThumb = { x: lm[THUMB_TIP].x, y: lm[THUMB_TIP].y };
                }
            }
        }

        updateFrame();
    }

    // ============================================================
    // Geometry helpers
    // ============================================================

    function dist(a, b) {
        const dx = (a.x - b.x);
        const dy = (a.y - b.y);
        return Math.sqrt(dx * dx + dy * dy);
    }

    // Shoelace formula for quadrilateral area (normalised coords)
    function quadArea(p0, p1, p2, p3) {
        const pts = [p0, p1, p2, p3];
        let area = 0;
        for (let i = 0; i < 4; i++) {
            const j = (i + 1) % 4;
            area += pts[i].x * pts[j].y;
            area -= pts[j].x * pts[i].y;
        }
        return Math.abs(area) / 2;
    }

    function lerp(a, b, t) {
        return a + (b - a) * t;
    }

    function mapRange(val, inMin, inMax, outMin, outMax) {
        const t = Math.max(0, Math.min(1, (val - inMin) / (inMax - inMin)));
        return outMin + t * (outMax - outMin);
    }

    // ============================================================
    // Main render / update loop
    // ============================================================

    function updateFrame() {
        resizeCanvas(overlayCanvas);
        const W = overlayCanvas.width;
        const H = overlayCanvas.height;
        overlayCtx.clearRect(0, 0, W, H);

        const allPresent =
            fingers.rightIndex && fingers.rightThumb &&
            fingers.leftIndex && fingers.leftThumb;

        if (allPresent) {
            // Convert normalised → pixel coords
            const pts = [
                { x: fingers.rightIndex.x * W, y: fingers.rightIndex.y * H },   // 0 - right index
                { x: fingers.rightThumb.x * W, y: fingers.rightThumb.y * H },   // 1 - right thumb
                { x: fingers.leftThumb.x * W, y: fingers.leftThumb.y * H },     // 2 - left thumb
                { x: fingers.leftIndex.x * W, y: fingers.leftIndex.y * H },     // 3 - left index
            ];

            // ---- Compute distances (normalised) ----
            // Right hand: index ↔ thumb  → CUT-OFF
            const rightSpread = dist(fingers.rightIndex, fingers.rightThumb);
            // Left hand: index ↔ thumb   → PEAK (resonance)
            const leftSpread = dist(fingers.leftIndex, fingers.leftThumb);
            // Top side: right index ↔ left index → LFO RATE
            const topSide = dist(fingers.rightIndex, fingers.leftIndex);
            // Bottom side: right thumb ↔ left thumb → ATTACK
            const bottomSide = dist(fingers.rightThumb, fingers.leftThumb);

            // Map to synth ranges
            const targetCutoff = mapRange(rightSpread, 0.02, 0.45, CUTOFF_MIN, CUTOFF_MAX);
            const targetPeak = mapRange(leftSpread, 0.02, 0.45, PEAK_MIN, PEAK_MAX);
            const targetLfo = mapRange(topSide, 0.05, 0.8, LFO_MIN, LFO_MAX);
            const targetAttack = mapRange(bottomSide, 0.05, 0.8, ATTACK_MIN, ATTACK_MAX);

            // Smooth
            smoothed.cutoff = lerp(smoothed.cutoff, targetCutoff, SMOOTH);
            smoothed.peak = lerp(smoothed.peak, targetPeak, SMOOTH);
            smoothed.lfo = lerp(smoothed.lfo, targetLfo, SMOOTH);
            smoothed.attack = lerp(smoothed.attack, targetAttack, SMOOTH);

            // Update audio
            updateSynthParams(smoothed.cutoff, smoothed.peak, smoothed.lfo, smoothed.attack);

            if (!isPlaying) {
                triggerAttack(smoothed.attack);
                isPlaying = true;
            }

            // Update UI values
            paramEls.cutoff.textContent = Math.round(smoothed.cutoff);
            paramEls.peak.textContent = smoothed.peak.toFixed(1);
            paramEls.lfo.textContent = smoothed.lfo.toFixed(1);
            paramEls.attack.textContent = Math.round(smoothed.attack);

            // ---- Draw quadrilateral ----
            drawQuadrilateral(pts, W, H);
            drawFingerPoints(pts);

        } else {
            if (isPlaying) {
                triggerRelease();
                isPlaying = false;
            }
        }

        // Waveform always draws
        drawWaveform();
    }

    // ============================================================
    // Drawing
    // ============================================================

    function drawQuadrilateral(pts) {
        const ctx = overlayCtx;

        // Filled semi-transparent quad
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.closePath();
        ctx.fillStyle = "rgba(0, 255, 170, 0.10)";
        ctx.fill();

        // Edges with glow
        ctx.save();
        ctx.shadowColor = "#00ffaa";
        ctx.shadowBlur = 12;
        ctx.strokeStyle = "#00ffaa";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.closePath();
        ctx.stroke();
        ctx.restore();

        // Draw edge labels
        const labels = ["CUT-OFF", "PEAK", "ATTACK", "LFO"];
        const edges = [[0, 1], [2, 3], [1, 2], [0, 3]];
        ctx.font = "bold 11px 'Courier New', monospace";
        ctx.textAlign = "center";

        edges.forEach(([a, b], i) => {
            const mx = (pts[a].x + pts[b].x) / 2;
            const my = (pts[a].y + pts[b].y) / 2;
            const offset = (i < 2) ? -12 : 14;

            ctx.fillStyle = "rgba(0,0,0,0.6)";
            const tw = ctx.measureText(labels[i]).width;
            ctx.fillRect(mx - tw / 2 - 4, my + offset - 10, tw + 8, 14);
            ctx.fillStyle = "#00ffaa";
            ctx.fillText(labels[i], mx, my + offset);
        });
    }

    function drawFingerPoints(pts) {
        const ctx = overlayCtx;
        const names = ["R.Idx", "R.Thb", "L.Thb", "L.Idx"];
        const colors = ["#ff6688", "#ffaa44", "#44aaff", "#aa66ff"];

        pts.forEach((p, i) => {
            // Outer glow
            ctx.beginPath();
            ctx.arc(p.x, p.y, 14, 0, Math.PI * 2);
            ctx.fillStyle = colors[i] + "40";
            ctx.fill();

            // Inner dot
            ctx.beginPath();
            ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
            ctx.fillStyle = colors[i];
            ctx.fill();

            // Label
            ctx.fillStyle = "#fff";
            ctx.font = "bold 10px 'Courier New', monospace";
            ctx.textAlign = "center";
            ctx.fillText(names[i], p.x, p.y - 20);
        });
    }

    function drawWaveform() {
        resizeCanvas(waveformCanvas);
        const W = waveformCanvas.width;
        const H = waveformCanvas.height;
        const ctx = waveformCtx;

        // Background
        ctx.fillStyle = "#0d0d14";
        ctx.fillRect(0, 0, W, H);

        // Grid lines
        ctx.strokeStyle = "rgba(0, 255, 170, 0.07)";
        ctx.lineWidth = 1;
        for (let y = 0; y < H; y += 20) {
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(W, y);
            ctx.stroke();
        }
        for (let x = 0; x < W; x += 40) {
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, H);
            ctx.stroke();
        }

        // Centre line
        ctx.strokeStyle = "rgba(0, 255, 170, 0.15)";
        ctx.beginPath();
        ctx.moveTo(0, H / 2);
        ctx.lineTo(W, H / 2);
        ctx.stroke();

        if (!analyser) return;

        const bufferLength = analyser.fftSize;
        const dataArray = new Float32Array(bufferLength);
        analyser.getFloatTimeDomainData(dataArray);

        // Draw waveform
        ctx.save();
        ctx.shadowColor = "#00ffaa";
        ctx.shadowBlur = 6;
        ctx.strokeStyle = "#00ffaa";
        ctx.lineWidth = 2;
        ctx.beginPath();

        const sliceWidth = W / bufferLength;
        let x = 0;
        for (let i = 0; i < bufferLength; i++) {
            const v = dataArray[i];
            const y = (1 - v) * H / 2;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
            x += sliceWidth;
        }
        ctx.stroke();
        ctx.restore();

        // Label
        ctx.fillStyle = "rgba(0, 255, 170, 0.4)";
        ctx.font = "10px 'Courier New', monospace";
        ctx.textAlign = "left";
        ctx.fillText("WAVEFORM OUTPUT", 10, 16);
    }

    // ============================================================
    // Canvas sizing
    // ============================================================

    let canvasSizes = new WeakMap();

    function resizeCanvas(canvas) {
        const rect = canvas.parentElement.getBoundingClientRect();
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        const prev = canvasSizes.get(canvas);
        if (prev && prev.w === w && prev.h === h) return;
        canvas.width = w;
        canvas.height = h;
        canvasSizes.set(canvas, { w, h });
    }

    // ============================================================
    // Init
    // ============================================================

    startBtn.addEventListener("click", () => {
        startOverlay.classList.add("hidden");
        startAudio();
        initHandTracking();

        // Keep waveform drawing when no hand results are coming
        function animLoop() {
            drawWaveform();
            requestAnimationFrame(animLoop);
        }
        requestAnimationFrame(animLoop);
    });
})();
