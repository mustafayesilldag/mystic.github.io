(function () {
    const bgContainer = document.getElementById("bg-canvas-container");
    const docRoot = document.documentElement;
    const earthPhotoLayer = document.getElementById("earth-photo-layer");
    const earthPhotoMain = document.getElementById("earth-photo-main");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const compactScreen = window.matchMedia("(max-width: 767px), (pointer: coarse)").matches;
    const lowSpecHint = compactScreen || (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4 || !!(navigator.connection && navigator.connection.saveData);

    function setLayerOpacity(mode) {
        bgContainer.style.opacity = mode === "earth" ? "0" : "1";
        if (earthPhotoLayer) earthPhotoLayer.style.opacity = mode === "earth" ? "1" : "0";
    }

    function createRenderer() {
        if (typeof THREE === "undefined") return null;
        try {
            const r = new THREE.WebGLRenderer({
                antialias: false,
                alpha: true,
                powerPreference: "high-performance",
                failIfMajorPerformanceCaveat: true
            });
            const gl = r.getContext();
            const info = gl.getExtension("WEBGL_debug_renderer_info");
            const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
            if (/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name)) {
                r.dispose();
                return null;
            }
            return r;
        } catch (e) {
            return null;
        }
    }

    const renderer = createRenderer();

    if (!renderer) {
        docRoot.classList.add("no-webgl", "perf-lite");
        let pendingSwap = null;
        window.mysticSetScene = mode => setLayerOpacity(mode);
        window.mysticStartCameraDolly = (direction, targetMode, duration, swapFraction) => {
            clearTimeout(pendingSwap);
            pendingSwap = setTimeout(() => {
                window.mysticSetScene(targetMode);
                if (typeof window.mysticOnDollySwap === "function") window.mysticOnDollySwap(targetMode);
            }, duration * swapFraction);
        };
        window.mysticSkipTransition = () => {};
        window.mysticSetScene(document.body.dataset.theme || "earth");
        return;
    }

    const TAU = Math.PI * 2;
    const BASE_FOV = 55;
    const TIERS = [
        { ratio: .75, density: .38 },
        { ratio: 1, density: .62 },
        { ratio: 1.5, density: 1 }
    ];
    let tier = lowSpecHint ? 1 : 2;

    const rgb = hex => [ (hex >> 16 & 255) / 255, (hex >> 8 & 255) / 255, (hex & 255) / 255 ];
    const mixRgb = (a, b, t) => [ a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t ];
    const vec3 = hex => {
        const c = rgb(hex);
        return new THREE.Vector3(c[0], c[1], c[2]);
    };
    const gauss = () => (Math.random() + Math.random() + Math.random() + Math.random() - 2) / 2;
    const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
    const smooth = (a, b, v) => {
        const t = clamp01((v - a) / (b - a));
        return t * t * (3 - 2 * t);
    };
    const journeyEase = t => t * t * t * (t * (t * 6 - 15) + 10);

    const scene = new THREE.Scene;
    const camera = new THREE.PerspectiveCamera(BASE_FOV, window.innerWidth / window.innerHeight, .1, 200);
    scene.add(camera);
    bgContainer.appendChild(renderer.domElement);

    const uTime = { value: 0 };
    const uScale = { value: 1 };
    const densityTargets = [];

    let normalCameraZ = 7.5;
    let dollyState = null;
    let mode = document.body.dataset.theme || "earth";

    function updateScale() {
        uScale.value = renderer.domElement.height * .5 / Math.tan(camera.fov * Math.PI / 360);
    }

    function fitCamera() {
        const aspect = window.innerWidth / window.innerHeight;
        camera.aspect = aspect;
        if (aspect < .6) normalCameraZ = 13; else if (aspect < 1) normalCameraZ = 10.5; else if (aspect < 1.4) normalCameraZ = 9; else normalCameraZ = 7.5;
        if (!dollyState) camera.position.z = normalCameraZ;
        camera.updateProjectionMatrix();
    }

    function registerDensity(object, count, stride) {
        object.userData.count = count;
        object.userData.stride = stride || 1;
        densityTargets.push(object);
        object.geometry.setDrawRange(0, Math.floor(count * TIERS[tier].density) * object.userData.stride);
    }

    function applyTier() {
        const t = TIERS[tier];
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, t.ratio));
        renderer.setSize(window.innerWidth, window.innerHeight, false);
        densityTargets.forEach(o => o.geometry.setDrawRange(0, Math.floor(o.userData.count * t.density) * o.userData.stride));
        docRoot.classList.toggle("perf-lite", tier < 2);
        docRoot.classList.toggle("perf-min", tier < 1);
        docRoot.dataset.perf = String(tier);
        updateScale();
    }

    fitCamera();
    applyTier();

    const POINT_FRAGMENT = `
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            vec2 p = gl_PointCoord - 0.5;
            float d = dot(p, p) * 4.0;
            if (d > 1.0) discard;
            float glow = exp(-d * 2.2) * (1.0 - d * d);
            float core = exp(-d * 22.0);
            gl_FragColor = vec4(vColor + core * 0.32, vAlpha * glow);
        }
    `;

    const BILLBOARD_VERTEX = `
        uniform float uSize;
        uniform float uRot;
        varying vec2 vUv;
        varying float vNear;
        void main() {
            vUv = uv;
            float cs = cos(uRot);
            float sn = sin(uRot);
            vec2 q = vec2(position.x * cs - position.y * sn, position.x * sn + position.y * cs);
            vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
            vNear = smoothstep(0.4, 2.4, -mv.z);
            mv.xy += q * uSize;
            gl_Position = projectionMatrix * mv;
        }
    `;

    function additiveMaterial(vertexShader, fragmentShader, uniforms) {
        return new THREE.ShaderMaterial({
            uniforms: Object.assign({ uTime: uTime, uScale: uScale }, uniforms),
            vertexShader: vertexShader,
            fragmentShader: fragmentShader,
            transparent: true,
            depthWrite: false,
            depthTest: false,
            blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.SrcAlphaFactor,
            blendDst: THREE.OneFactor,
            blendEquationAlpha: THREE.AddEquation,
            blendSrcAlpha: THREE.ZeroFactor,
            blendDstAlpha: THREE.OneFactor
        });
    }

    function billboard(fragmentShader, uniforms, size) {
        const material = additiveMaterial(BILLBOARD_VERTEX, fragmentShader, Object.assign({
            uSize: { value: size },
            uRot: { value: 0 }
        }, uniforms));
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
        mesh.frustumCulled = false;
        return mesh;
    }

    function cloudTexture(blobs) {
        const size = 128;
        const c = document.createElement("canvas");
        c.width = c.height = size;
        const ctx = c.getContext("2d");
        ctx.globalCompositeOperation = "lighter";
        ctx.setTransform(1, 0, 0, .42, 0, size * .29);
        for (let i = 0; i < blobs; i++) {
            const x = size / 2 + gauss() * size * .26;
            const y = size / 2 + gauss() * size * .2;
            const rad = size * (.05 + Math.random() * .13);
            const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
            g.addColorStop(0, `rgba(255,255,255,${.1 + Math.random() * .16})`);
            g.addColorStop(1, "rgba(255,255,255,0)");
            ctx.fillStyle = g;
            ctx.fillRect(0, 0, size, size);
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = "destination-in";
        const mask = ctx.createRadialGradient(size / 2, size / 2, size * .08, size / 2, size / 2, size / 2);
        mask.addColorStop(0, "rgba(0,0,0,1)");
        mask.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = mask;
        ctx.fillRect(0, 0, size, size);
        return new THREE.CanvasTexture(c);
    }

    const STAR_VERTEX = `
        attribute vec3 aColor;
        attribute vec2 aSeed;
        uniform float uTime;
        uniform float uScale;
        uniform float uAlpha;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            gl_Position = projectionMatrix * mv;
            float s = 0.06 * aSeed.y * uScale / -mv.z;
            float tw = 0.7 + 0.3 * sin(uTime * (0.5 + fract(aSeed.x * 7.13) * 1.6) + aSeed.x);
            gl_PointSize = clamp(s, 1.0, 8.0);
            vAlpha = uAlpha * tw * clamp(s, 0.25, 1.0);
            vColor = aColor;
        }
    `;

    function buildStarfield() {
        const count = 3200;
        const pos = new Float32Array(count * 3);
        const col = new Float32Array(count * 3);
        const seed = new Float32Array(count * 2);
        const tints = [ 0xffffff, 0xd6e8ff, 0xffe6c9, 0xf1d9ff, 0xa9d6ff, 0xffc2e4 ].map(rgb);
        for (let i = 0; i < count; i++) {
            const r = 24 + Math.random() * 36;
            const th = Math.random() * TAU;
            const ph = Math.acos(Math.random() * 2 - 1);
            pos[i * 3] = r * Math.sin(ph) * Math.cos(th);
            pos[i * 3 + 1] = r * Math.sin(ph) * Math.sin(th);
            pos[i * 3 + 2] = r * Math.cos(ph);
            const c = tints[Math.floor(Math.random() * tints.length)];
            const b = .35 + Math.pow(Math.random(), 2.2) * .75;
            col[i * 3] = c[0] * b;
            col[i * 3 + 1] = c[1] * b;
            col[i * 3 + 2] = c[2] * b;
            seed[i * 2] = Math.random() * TAU;
            seed[i * 2 + 1] = Math.random() < .04 ? 2.4 + Math.random() : .7 + Math.random() * .9;
        }
        const geo = new THREE.BufferGeometry;
        geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        geo.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
        geo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 2));
        const points = new THREE.Points(geo, additiveMaterial(STAR_VERTEX, POINT_FRAGMENT, {
            uAlpha: { value: .9 }
        }));
        points.frustumCulled = false;
        registerDensity(points, count);
        points.visible = false;
        return points;
    }

    const DISC_WIND = .38;
    const DISC_FLAT = .72;
    const DISC_TILT = .3;

    const TILE_BAKE = `
        varying vec2 vUv;
        float hash(vec2 p) {
            vec3 q = fract(vec3(p.xyx) * 0.1031);
            q += dot(q, q.yzx + 33.33);
            return fract((q.x + q.y) * q.z);
        }
        float noise(vec2 p, float period) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            vec2 a = mod(i, period);
            vec2 b = mod(i + 1.0, period);
            return mix(mix(hash(a), hash(vec2(b.x, a.y)), f.x), mix(hash(vec2(a.x, b.y)), hash(b), f.x), f.y);
        }
        float fbm(vec2 uv, float period) {
            float v = 0.0;
            float a = 0.5;
            for (int i = 0; i < 6; i++) {
                v += a * noise(uv * period + float(i) * 3.0, period);
                period *= 2.0;
                a *= 0.5;
            }
            return v;
        }
        void main() {
            vec2 w = vec2(fbm(vUv + 0.31, 4.0), fbm(vUv + 0.67, 4.0)) - 0.5;
            float big = fbm(vUv + w * 0.34, 4.0);
            float fine = fbm(vUv + w * 0.22 + 0.43, 9.0);
            float wisp = 1.0 - abs(fbm(vUv + w * 0.42 + 0.19, 6.0) * 2.0 - 1.0);
            gl_FragColor = vec4(big, fine, wisp, 1.0);
        }
    `;

    const DISC_FRAGMENT = `
        uniform sampler2D uMap;
        uniform float uTime;
        uniform float uAlpha;
        uniform float uZoom;
        uniform float uHole;
        uniform float uSpin;
        uniform vec2 uView;
        uniform vec2 uCenter;
        uniform vec2 uSun;
        uniform float uTrip;
        uniform float uSunAlpha;
        varying vec2 vUv;
        void main() {
            vec2 p = (vUv - 0.5) * vec2(uView.x / uView.y, 1.0) - uCenter;
            float cs = cos(${DISC_TILT.toFixed(3)});
            float sn = sin(${DISC_TILT.toFixed(3)});
            vec2 q = vec2(p.x * cs + p.y * sn, p.y * cs - p.x * sn) / (uZoom * uHole);
            float s = length(q);
            vec2 d = vec2(q.x, q.y / ${DISC_FLAT.toFixed(3)});
            float r = length(d);
            float l = log(max(r, 0.05));
            float a = atan(d.y, d.x) / 6.2831853;
            float u = a + l * ${DISC_WIND.toFixed(3)} - uSpin;
            float flow = uTime * 0.004;
            vec2 w = texture2D(uMap, vec2(u, l * 0.17 + flow)).rg - 0.5;
            float big = texture2D(uMap, vec2(u * 2.0, l * 0.48 + flow) + w * 0.24).r;
            float fine = texture2D(uMap, vec2(u * 4.0 + 0.2, l * 0.95 + flow * 2.0) + w * 0.36).g;
            float wisp = texture2D(uMap, vec2(u * 3.0 + 0.6, l * 0.80 + flow * 1.5) + w * 0.40).b;
            float arm = 0.5 + 0.5 * cos(12.5663706 * u + w.x * 7.0);
            arm = mix(0.16, 1.0, smoothstep(0.10, 0.95, arm));
            float cloud = smoothstep(0.34, 0.70, big * 0.62 + fine * 0.42);
            float inner = smoothstep(1.28, 2.05, r);
            float fall = exp(-max(r - 1.7, 0.0) * 0.46) * 0.92 + 0.07;
            float body = cloud * arm;

            vec3 c = mix(vec3(0.10, 0.03, 0.36), vec3(0.46, 0.12, 0.98), body);
            c = mix(c, vec3(0.04, 0.62, 1.0), smoothstep(0.46, 0.66, fine) * smoothstep(0.40, 0.62, big) * 0.85);
            c = mix(c, vec3(0.84, 0.16, 0.92), smoothstep(0.55, 0.80, w.y + 0.5 + body * 0.18) * 0.38);
            float light = (body * 1.05 + 0.10 * arm) * fall;
            c *= light;
            c += vec3(0.46, 0.50, 1.0) * pow(wisp, 8.0) * body * fall * 0.55;

            float lean = 0.62 + 0.38 * sin(6.2831853 * a + 2.5);
            float heat = exp(-pow((r - 1.95) / 0.42, 2.0));
            c += mix(vec3(0.46, 0.20, 1.0), vec3(0.50, 0.82, 1.0), lean) * heat * (0.14 + body * 0.62 + pow(wisp, 5.0) * 0.30) * (0.45 + lean * 0.55);
            c *= inner;
            float tilt5 = 1.12 + 0.20 * sin(uTime * 0.19) + 0.06 * sin(uTime * 0.53);
            vec2 ax = vec2(cos(tilt5), sin(tilt5));
            float along = dot(q, ax);
            float side = dot(q, vec2(-ax.y, ax.x));
            float throb = 0.86 + 0.14 * sin(uTime * 1.6);
            float bw = 0.035 + 0.10 * abs(along);
            float beam = exp(-side * side / (bw * bw)) * exp(-abs(along) * 0.30) * smoothstep(0.08, 0.6, abs(along));
            float beamCore = exp(-side * side / (bw * bw * 0.12)) * exp(-abs(along) * 0.55) * smoothstep(0.08, 0.4, abs(along));
            float sin2 = side * side / max(s * s, 1e-4);
            float shell = s / max(sin2, 0.03);
            float loops = 0.0;
            for (int n = 0; n < 3; n++) {
                float L = 1.15 + float(n) * 0.95;
                loops += exp(-abs(shell - L) * 14.0 / L) * (0.9 - float(n) * 0.22);
            }
            loops *= smoothstep(0.18, 0.45, s) * exp(-s * 0.45) * smoothstep(0.02, 0.35, sin2);
            float torus = exp(-pow((length(vec2(along * 2.6, side)) - 0.92) / 0.10, 2.0));
            vec3 star = vec3(0.92, 0.95, 1.0) * exp(-s * s * 26.0) * 1.15;
            star += vec3(0.50, 0.62, 1.0) * exp(-s * 3.0) * 0.42;
            star += mix(vec3(0.42, 0.30, 1.0), vec3(0.58, 0.82, 1.0), 0.6) * beam * throb * 0.55;
            star += vec3(0.80, 0.90, 1.0) * beamCore * throb * 0.45;
            star += vec3(0.56, 0.36, 1.0) * loops * 0.22;
            star += vec3(0.40, 0.68, 1.0) * torus * (0.20 + 0.10 * sin(uTime * 0.7 + atan(side, along) * 2.0));
            c += star;
            float heatGlow = max(max(star.r, star.g), star.b);
            vec2 sunQ = q - uSun;
            float sd = length(sunQ);
            float sunLit = mix(0.35, 1.0, smoothstep(0.0, 0.25, uTrip));
            vec3 sun = vec3(1.0, 0.86, 0.62) * exp(-sd * sd / 0.0009) * 1.1;
            sun += vec3(1.0, 0.66, 0.30) * exp(-sd / 0.035) * 0.55;
            sun += vec3(0.98, 0.52, 0.24) * exp(-sd / 0.12) * 0.22 * smoothstep(0.1, 0.6, uTrip);
            float rays = pow(abs(cos(atan(sunQ.y, sunQ.x) * 3.0 + uTime * 0.05)), 18.0) * exp(-sd / 0.09);
            sun += vec3(1.0, 0.74, 0.42) * rays * 0.18;
            sun += vec3(1.0, 0.70, 0.40) * exp(-sd / 0.06) * 0.30 * smoothstep(0.02, 0.2, uTrip);
            float streak = exp(-abs(sunQ.y) / 0.004) * exp(-abs(sunQ.x) / 0.35);
            sun += vec3(1.0, 0.78, 0.55) * streak * 0.22 * smoothstep(0.05, 0.3, uTrip) * (1.0 - smoothstep(0.7, 1.0, uTrip));
            sun *= sunLit;
            float hole = 0.0;
            c = c / (1.0 + max(max(c.r, c.g), c.b) * 0.16);
            float cover = clamp(max(hole, light * inner * 1.5 + heat * 0.6 + heatGlow * 0.6), 0.0, 1.0);
            float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
            sun = sun / (1.0 + max(max(sun.r, sun.g), sun.b) * 0.35);
            float sunCover = clamp(max(max(sun.r, sun.g), sun.b), 0.0, 1.0) * uSunAlpha;
            gl_FragColor = vec4(max(c + grain * 0.008, 0.0), cover) * uAlpha + vec4(sun * uSunAlpha, sunCover) * (1.0 - cover * uAlpha * 0.5);
            return;
            gl_FragColor = vec4(max(c + grain * 0.008, 0.0), cover) * uAlpha;
        }
    `;

    const DISC_STAR_VERTEX = `
        attribute vec4 aOrbit;
        attribute vec2 aTone;
        uniform float uTime;
        uniform float uAlpha;
        uniform float uZoom;
        uniform float uHole;
        uniform float uSpin;
        uniform float uPixel;
        uniform vec2 uView;
        uniform vec2 uCenter;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            float a = (aOrbit.y + uSpin) * 6.2831853;
            vec2 d = vec2(cos(a), sin(a) * ${DISC_FLAT.toFixed(3)}) * aOrbit.x;
            d.y += aOrbit.z;
            float cs = cos(${DISC_TILT.toFixed(3)});
            float sn = sin(${DISC_TILT.toFixed(3)});
            vec2 p = vec2(d.x * cs - d.y * sn, d.x * sn + d.y * cs) * uZoom * uHole + uCenter;
            gl_Position = vec4(p.x * 2.0 * uView.y / uView.x, p.y * 2.0, 0.0, 1.0);
            gl_PointSize = clamp(aOrbit.w * uPixel * pow(uZoom, 0.6), 1.0, 34.0);
            float blink = 0.74 + 0.26 * sin(uTime * (0.5 + aTone.y) + aTone.x * 40.0);
            vAlpha = uAlpha * blink * exp(-max(aOrbit.x - 2.0, 0.0) * 0.16) * min(1.0, uZoom * uZoom * 2.0 + 0.04);
            vColor = mix(mix(vec3(0.62, 0.84, 1.0), vec3(0.66, 0.36, 1.0), step(0.40, aTone.x)), vec3(0.94, 0.46, 0.94), step(0.88, aTone.x));
        }
    `;

    function buildGalaxy() {
        const group = new THREE.Group;
        const shared = {
            uAlpha: { value: 1 },
            uZoom: { value: 1 },
            uHole: { value: .215 },
            uSpin: { value: 0 },
            uView: { value: new THREE.Vector2(1, 1) },
            uCenter: { value: new THREE.Vector2 },
            uSun: { value: new THREE.Vector2 },
            uTrip: { value: 0 },
            uSunAlpha: { value: 1 },
            uPixel: { value: 1 }
        };
        const tile = compactScreen ? 512 : 1024;
        const disc = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), overMaterial(SKY_VERTEX, DISC_FRAGMENT, Object.assign({
            uMap: { value: bakeTexture(TILE_BAKE, tile, tile, THREE.RepeatWrapping) }
        }, shared)));
        disc.frustumCulled = false;
        disc.renderOrder = 5;
        group.add(disc);

        const count = compactScreen ? 900 : 2600;
        const orbit = new Float32Array(count * 4);
        const tone = new Float32Array(count * 2);
        for (let i = 0; i < count; i++) {
            const radius = 1.6 + Math.pow(Math.random(), 1.5) * 7.4;
            const loose = Math.random() < .3;
            const turn = loose ? Math.random() : Math.floor(Math.random() * 2) / 2 + gauss() * .26;
            const large = Math.random() < .035;
            orbit.set([ radius, turn - Math.log(radius) * DISC_WIND, gauss() * .12, large ? 7 + Math.random() * 7 : 1.3 + Math.pow(Math.random(), 3) * 3 ], i * 4);
            tone.set([ Math.random(), Math.random() ], i * 2);
        }
        const geo = new THREE.BufferGeometry;
        geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
        geo.setAttribute("aOrbit", new THREE.BufferAttribute(orbit, 4));
        geo.setAttribute("aTone", new THREE.BufferAttribute(tone, 2));
        const stars = new THREE.Points(geo, additiveMaterial(DISC_STAR_VERTEX, POINT_FRAGMENT, shared));
        stars.frustumCulled = false;
        stars.renderOrder = 6;
        registerDensity(stars, count);
        group.add(stars);
        group.visible = false;
        const anchor = new THREE.Vector3;

        return {
            group: group,
            update(t, zoom, alpha, lift, trip, sunAlpha) {
                const aspect = camera.aspect;
                anchor.set(0, lift, 0).project(camera);
                const hole = Math.min(.215, aspect * .3);
                const spin = t * .0075;
                const turn = (spin - Math.log(3.4) * DISC_WIND + .5) * TAU;
                const qx = 3.4 * Math.cos(turn);
                const qy = 3.4 * Math.sin(turn) * DISC_FLAT;
                shared.uSun.value.set(qx, qy);
                const cs = Math.cos(DISC_TILT);
                const sn = Math.sin(DISC_TILT);
                const k = smooth(0, .4, trip);
                const ax = anchor.x * aspect / 2;
                const ay = anchor.y / 2;
                const tx = -(qx * cs - qy * sn) * zoom * hole;
                const ty = .096 - (qx * sn + qy * cs) * zoom * hole;
                shared.uCenter.value.set(ax + (tx - ax) * k, ay + (ty - ay) * k);
                shared.uTrip.value = trip;
                shared.uSunAlpha.value = sunAlpha;
                shared.uView.value.set(window.innerWidth, window.innerHeight);
                shared.uAlpha.value = alpha;
                shared.uZoom.value = zoom;
                shared.uHole.value = Math.min(.215, aspect * .3);
                shared.uSpin.value = t * .0075;
                shared.uPixel.value = renderer.getPixelRatio();
            }
        };
    }

    const LOOP_A = 5;
    const LOOP_TALL = 1.14;

    const LOOP_CHUNK = `
        vec2 loopAt(float t) {
            float s = sin(t);
            float c = cos(t);
            return vec2(c, s * c * ${LOOP_TALL}) * ${LOOP_A.toFixed(1)} / (1.0 + s * s);
        }
    `;

    const RIBBON_VERTEX = LOOP_CHUNK + `
        attribute vec3 aPath;
        attribute vec4 aStrand;
        attribute vec2 aKind;
        uniform float uTime;
        uniform float uAlpha;
        varying vec3 vColor;
        varying float vSide;
        varying float vGlow;
        void main() {
            float t = aPath.x;
            vec2 p = loopAt(t);
            vec2 q = loopAt(t + 0.01);
            vec2 n = normalize(vec2(p.y - q.y, q.x - p.x));
            float open = smoothstep(0.0, 3.4, abs(p.x));
            float sway = sin(t * aStrand.w + aStrand.x + uTime * 0.16) * 0.65 + sin(t * 2.0 - aStrand.x * 1.7 - uTime * 0.11) * 0.35;
            float offset = (aStrand.y * 0.55 + sway * aStrand.z) * (0.05 + 0.95 * open) * -sign(p.x);
            float width = aPath.z * (0.45 + 0.55 * open);
            vec3 world = vec3(p + n * (offset + aPath.y * width), sin(t * 2.0 + aStrand.x) * aStrand.z * open * 0.9);
            vec4 mv = modelViewMatrix * vec4(world, 1.0);
            gl_Position = projectionMatrix * mv;
            float pinkZone = 0.5 + 0.5 * cos(t * 2.0 + (aStrand.x - 3.14) * 0.14 + sin(uTime * 0.09) * 0.2);
            float pink = smoothstep(0.40, 0.78, pinkZone) * mix(0.62, 1.0, fract(aStrand.x * 5.31));
            vec3 cool = mix(vec3(0.0, 0.30, 1.0), vec3(0.0, 0.78, 1.0), fract(aStrand.x * 3.17));
            vec3 violet = mix(vec3(0.42, 0.02, 1.0), vec3(0.64, 0.02, 1.0), smoothstep(0.35, 1.0, fract(aStrand.x * 7.77)));
            vColor = mix(cool, violet, pink);
            vColor = mix(vColor, vec3(0.70, 0.04, 1.0), aKind.y * 0.8);
            float flow = 0.62 + 0.38 * sin(t * 4.0 - uTime * 0.55 + aStrand.x * 4.0);
            float gate = mix(1.0, pow(0.5 + 0.5 * cos(t * 2.0 + (aStrand.x - 3.14) * 0.5 + sin(uTime * 0.07 + aStrand.x) * 0.5), 4.0), aKind.y);
            vGlow = uAlpha * aKind.x * flow * gate * smoothstep(0.3, 2.4, -mv.z);
            vSide = aPath.y;
        }
    `;

    const RIBBON_FRAGMENT = `
        varying vec3 vColor;
        varying float vSide;
        varying float vGlow;
        void main() {
            float d = abs(vSide);
            float soft = exp(-d * d * 5.5) * (1.0 - smoothstep(0.75, 1.0, d));
            float core = exp(-d * d * 70.0);
            gl_FragColor = vec4((vColor * (soft * 0.50 + core * 0.72) + mix(vColor, vec3(0.70, 0.72, 1.0), 0.22) * core * 0.12) * vGlow, 1.0);
        }
    `;

    const SPARK_VERTEX = LOOP_CHUNK + `
        attribute vec4 aSeed;
        attribute float aTone;
        uniform float uTime;
        uniform float uScale;
        uniform float uAlpha;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            float t = aSeed.x + uTime * 0.03 * (0.6 + aSeed.z);
            vec2 p = loopAt(t);
            vec2 q = loopAt(t + 0.01);
            vec2 n = normalize(vec2(p.y - q.y, q.x - p.x));
            float open = smoothstep(0.0, 3.0, abs(p.x));
            float off = aSeed.y * (0.12 + 0.88 * open) + sin(uTime * 0.2 + aSeed.x * 9.0) * 0.06;
            vec4 mv = modelViewMatrix * vec4(p + n * off, aSeed.z - 0.5, 1.0);
            gl_Position = projectionMatrix * mv;
            float s = aSeed.w * uScale / -mv.z;
            gl_PointSize = clamp(s, 1.0, 30.0);
            vAlpha = uAlpha * (0.55 + 0.45 * sin(uTime * (0.6 + aSeed.z) + aSeed.x * 20.0)) * clamp(s * s, 0.1, 1.0) * smoothstep(0.3, 2.4, -mv.z);
            vColor = mix(mix(vec3(0.45, 0.80, 1.0), vec3(0.70, 0.28, 1.0), step(0.35, aTone)), vec3(0.95, 0.50, 0.90), step(0.90, aTone));
        }
    `;

    const NOISE_CHUNK = `
        float hash(vec2 p) {
            vec3 q = fract(vec3(p.xyx) * 0.1031);
            q += dot(q, q.yzx + 33.33);
            return fract((q.x + q.y) * q.z);
        }
        float noise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float fbm(vec2 p) {
            float v = 0.0;
            float a = 0.5;
            for (int i = 0; i < 6; i++) {
                v += a * noise(p);
                p = mat2(1.62, 1.18, -1.18, 1.62) * p + 7.3;
                a *= 0.5;
            }
            return v;
        }
    `;

    const CLOUD_BAKE = NOISE_CHUNK + `
        varying vec2 vUv;
        void main() {
            vec2 p = (vUv - 0.5) * vec2(12.0, 6.0);
            vec2 w = vec2(fbm(p * 0.75 + 3.1), fbm(p * 0.75 + 18.4)) - 0.5;
            float big = fbm(p * 0.9 + w * 2.6);
            float fine = fbm(p * 2.1 + w * 4.2 + 9.0);
            float wisps = 1.0 - abs(fbm(p * 1.5 + w * 3.4 + 31.0) * 2.0 - 1.0);
            float cloud = smoothstep(0.34, 0.72, big * 0.65 + fine * 0.42);
            vec3 c = mix(vec3(0.018, 0.012, 0.075), vec3(0.17, 0.04, 0.52), smoothstep(0.30, 0.56, big));
            c = mix(c, vec3(0.46, 0.14, 0.98), cloud * 0.85);
            c = mix(c, vec3(0.04, 0.66, 1.0), smoothstep(0.48, 0.70, fine) * cloud * 0.85);
            c += vec3(0.40, 0.50, 0.95) * pow(wisps, 9.0) * (0.10 + cloud * 0.42);
            c = mix(c, vec3(0.018, 0.030, 0.100), smoothstep(0.50, 0.36, fbm(p * 0.8 + vec2(41.0, 7.0))) * 0.75);
            c += vec3(0.62, 0.04, 0.72) * smoothstep(0.56, 0.74, fbm(p * 1.1 + vec2(77.0, 21.0))) * 0.5;
            vec2 g = p * 9.0;
            vec2 id = floor(g);
            vec2 f = fract(g) - 0.5 - (vec2(hash(id + 4.0), hash(id + 9.0)) - 0.5) * 0.7;
            float star = step(0.86, hash(id)) * smoothstep(0.11, 0.0, length(f)) * (0.35 + hash(id + 2.0) * 0.65);
            c += vec3(0.80, 0.92, 1.0) * star;
            gl_FragColor = vec4(c, 1.0);
        }
    `;

    const PORTAL_VERTEX = `
        varying vec2 vPlane;
        void main() {
            vPlane = position.xy;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `;

    const PORTAL_FRAGMENT = `
        uniform sampler2D uMap;
        uniform float uTime;
        uniform float uAlpha;
        uniform vec2 uDrift;
        varying vec2 vPlane;
        void main() {
            vec2 k = vec2(vPlane.x, vPlane.y / ${LOOP_TALL}) / ${LOOP_A.toFixed(1)};
            float q = dot(k, k);
            float f = q * q - (k.x * k.x - k.y * k.y);
            float body = smoothstep(0.012, -0.060, f);
            if (body < 0.004) discard;
            vec2 side = vPlane * (vPlane.x < 0.0 ? -1.0 : 1.0);
            vec2 uv = side / vec2(12.0, 6.0) + 0.5;
            vec2 wave = vec2(sin(uTime * 0.11 + side.y * 1.3), cos(uTime * 0.09 + side.x * 1.1)) * 0.006;
            vec3 far = texture2D(uMap, uv * 0.82 + 0.09 + uDrift * 0.030 + wave).rgb;
            vec3 near = texture2D(uMap, uv * 0.60 + vec2(0.31, 0.17) + uDrift * 0.014 - wave).rgb;
            float rim = smoothstep(-0.20, 0.0, f);
            vec3 c = far * 0.92 + near * near * 0.45 + vec3(0.04, 0.16, 0.42) * rim * 0.7;
            gl_FragColor = vec4(c * body, body * 0.92) * uAlpha;
        }
    `;

    const FLARE_FRAGMENT = `
        uniform float uAlpha;
        uniform float uTime;
        varying vec2 vUv;
        varying float vNear;
        void main() {
            vec2 p = (vUv - 0.5) * 2.0;
            vec2 r = vec2(p.x * 0.423 - p.y * 0.906, p.x * 0.906 + p.y * 0.423);
            float edge = 1.0 - smoothstep(0.55, 1.0, length(p));
            float beam = exp(-abs(r.y) * 95.0) * exp(-abs(r.x) * 2.6) * 0.50 + exp(-abs(r.y) * 26.0) * exp(-abs(r.x) * 3.4) * 0.16;
            float d = length(p);
            float core = exp(-d * 26.0) * 0.55 + exp(-d * 8.0) * 0.20;
            vec3 c = vec3(0.16, 0.52, 1.0) * beam + vec3(0.34, 0.70, 1.0) * core;
            gl_FragColor = vec4(c * edge * uAlpha * vNear * (0.94 + 0.06 * sin(uTime * 0.7)), 1.0);
        }
    `;

    const SKY_VERTEX = `
        varying vec2 vUv;
        void main() {
            vUv = uv;
            gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
        }
    `;

    const SKY_FRAGMENT = `
        uniform sampler2D uMap;
        uniform float uAlpha;
        uniform float uZoom;
        uniform vec2 uView;
        uniform vec2 uDrift;
        uniform vec2 uLobe;
        uniform vec2 uCenter;
        varying vec2 vUv;
        void main() {
            vec2 p = (vUv - vec2(0.5, 0.5)) * vec2(uView.x / uView.y, 1.0) - uCenter;
            float d = length(p * vec2(0.82, 1.0));
            vec3 c = mix(vec3(0.034, 0.018, 0.140), vec3(0.008, 0.006, 0.050), smoothstep(0.05, 0.95, d));
            float far = pow(uZoom, -0.22);
            vec2 q = p * far * 0.52 + 0.5 + uDrift * 0.006;
            vec3 dust = texture2D(uMap, q).rgb;
            vec3 deep = texture2D(uMap, q.yx * 0.63 + 0.17 + uDrift * 0.003).rgb;
            float across = dot(p, vec2(0.80, 0.60)) + (deep.b - 0.4) * 0.22;
            float band = exp(-across * across * 9.0);
            c += dust * (0.05 + band * 0.40) * smoothstep(0.04, 0.50, d);
            c += deep * deep * vec3(0.12, 0.09, 0.15);
            vec2 a = p - uLobe;
            vec2 b = p + uLobe;
            float reach = dot(uLobe, uLobe) * 1.5;
            c += vec3(0.078, 0.028, 0.215) * exp(-dot(a, a) / reach) * (0.65 + dust.b * 0.7);
            c += vec3(0.078, 0.028, 0.215) * exp(-dot(b, b) / reach) * (0.65 + dust.b * 0.7);
            float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
            gl_FragColor = vec4((c + grain * 0.010) * uAlpha, 1.0);
        }
    `;

    const DUST_BAKE = NOISE_CHUNK + `
        varying vec2 vUv;
        void main() {
            vec2 p = vUv * 7.0;
            vec2 w = vec2(fbm(p * 0.7 + 5.2), fbm(p * 0.7 + 27.9)) - 0.5;
            float big = fbm(p * 0.8 + w * 3.0);
            float fine = fbm(p * 2.3 + w * 4.5 + 13.0);
            float body = smoothstep(0.36, 0.74, big * 0.72 + fine * 0.34);
            float lane = smoothstep(0.40, 0.58, fbm(p * 1.3 + w * 3.6 + 51.0));
            vec3 c = mix(vec3(0.10, 0.04, 0.42), vec3(0.42, 0.10, 0.86), smoothstep(0.35, 0.70, fbm(p * 0.5 + 63.0)));
            c = mix(c, vec3(0.05, 0.42, 0.86), smoothstep(0.50, 0.68, fbm(p * 0.6 + 88.0)) * 0.8);
            c *= body * (0.30 + 0.70 * lane);
            c += vec3(0.30, 0.34, 0.62) * pow(body * fine, 3.0);
            gl_FragColor = vec4(c, 1.0);
        }
    `;

    const FAR_VERTEX = `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform float uZoom;
        uniform float uAlpha;
        uniform float uPixel;
        uniform vec2 uDrift;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            float depth = 0.06 + aSeed.z * 0.34;
            vec2 p = position.xy * pow(uZoom, depth) - uDrift * depth * 0.05;
            gl_Position = vec4(p, 0.0, 1.0);
            gl_PointSize = aSeed.w * uPixel;
            float blink = 0.72 + 0.28 * sin(uTime * (0.35 + aSeed.x * 0.9) + aSeed.y * 6.283);
            vAlpha = uAlpha * blink * (0.30 + 0.70 * aSeed.z);
            vColor = mix(vec3(0.66, 0.82, 1.0), vec3(0.80, 0.56, 1.0), step(0.62, aSeed.y));
        }
    `;

    function softAdd(material) {
        material.blendSrc = THREE.OneMinusDstColorFactor;
        return material;
    }

    function overMaterial(vertexShader, fragmentShader, uniforms) {
        const material = additiveMaterial(vertexShader, fragmentShader, uniforms);
        material.blendSrc = THREE.OneFactor;
        material.blendDst = THREE.OneMinusSrcAlphaFactor;
        return material;
    }

    function bakeTexture(fragment, w, h, wrap) {
        const target = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false });
        target.texture.wrapS = target.texture.wrapT = wrap || THREE.MirroredRepeatWrapping;
        const bakeScene = new THREE.Scene;
        const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
            vertexShader: SKY_VERTEX,
            fragmentShader: fragment,
            depthTest: false,
            depthWrite: false
        }));
        plane.frustumCulled = false;
        bakeScene.add(plane);
        renderer.setRenderTarget(target);
        renderer.render(bakeScene, camera);
        renderer.setRenderTarget(null);
        plane.geometry.dispose();
        plane.material.dispose();
        return target.texture;
    }

    function buildUniverse() {
        const group = new THREE.Group;
        const uAlpha = { value: 1 };
        const uFlare = { value: 1 };
        const uDrift = { value: new THREE.Vector2 };
        const uView = { value: new THREE.Vector2(1, 1) };
        const uSparkScale = { value: 1 };
        const uZoom = { value: 1 };
        const uPixel = { value: 1 };
        const uLobe = { value: new THREE.Vector2(.5, .1) };
        const uCenter = { value: new THREE.Vector2 };

        const sky = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), additiveMaterial(SKY_VERTEX, SKY_FRAGMENT, {
            uMap: { value: bakeTexture(DUST_BAKE, compactScreen ? 512 : 1024, compactScreen ? 512 : 1024) },
            uAlpha: uAlpha,
            uView: uView,
            uZoom: uZoom,
            uDrift: uDrift,
            uLobe: uLobe,
            uCenter: uCenter
        }));
        sky.material.blendSrc = THREE.OneFactor;
        sky.frustumCulled = false;
        sky.renderOrder = -2;
        group.add(sky);

        const farCount = compactScreen ? 240 : 620;
        const farPosition = new Float32Array(farCount * 3);
        const farSeed = new Float32Array(farCount * 4);
        for (let i = 0; i < farCount; i++) {
            const along = (Math.random() * 2 - 1) * 1.3;
            const inBand = Math.random() < .45;
            const x = inBand ? along * .75 + gauss() * .42 : Math.random() * 2.2 - 1.1;
            const y = inBand ? -along + gauss() * .42 : Math.random() * 2.2 - 1.1;
            const near = Math.pow(Math.random(), 3.2);
            farPosition.set([ x, y, 0 ], i * 3);
            farSeed.set([ Math.random(), Math.random(), near, 1.5 + near * 5.5 ], i * 4);
        }
        const farGeo = new THREE.BufferGeometry;
        farGeo.setAttribute("position", new THREE.BufferAttribute(farPosition, 3));
        farGeo.setAttribute("aSeed", new THREE.BufferAttribute(farSeed, 4));
        const farStars = new THREE.Points(farGeo, additiveMaterial(FAR_VERTEX, POINT_FRAGMENT, { uAlpha: uAlpha, uZoom: uZoom, uPixel: uPixel, uDrift: uDrift }));
        farStars.frustumCulled = false;
        farStars.renderOrder = -1;
        registerDensity(farStars, farCount);
        group.add(farStars);

        const portal = new THREE.Mesh(new THREE.PlaneGeometry(10.4, 5.2), overMaterial(PORTAL_VERTEX, PORTAL_FRAGMENT, {
            uMap: { value: bakeTexture(CLOUD_BAKE, compactScreen ? 1024 : 2048, compactScreen ? 512 : 1024) },
            uAlpha: uAlpha,
            uDrift: uDrift
        }));
        portal.frustumCulled = false;
        portal.renderOrder = 1;
        group.add(portal);

        const strands = [];
        const fine = compactScreen ? 18 : 30;
        for (let i = 0; i < fine; i++) strands.push({ spread: gauss() * .9, sway: .12 + Math.random() * .24, width: .035 + Math.random() * .07, glow: .5 + Math.random() * .4, wisp: 0 });
        for (let i = 0; i < 6; i++) strands.push({ spread: (i / 5 - .5) * .8, sway: .12, width: .42 + Math.random() * .26, glow: .72, wisp: 0 });
        for (let i = 0; i < (compactScreen ? 5 : 9); i++) strands.push({ spread: .75 + Math.random() * .9, sway: .3 + Math.random() * .3, width: .07 + Math.random() * .12, glow: .75, wisp: 1 });
        const steps = compactScreen ? 150 : 240;
        const vertexCount = strands.length * (steps + 1) * 2;
        const path = new Float32Array(vertexCount * 3);
        const strand = new Float32Array(vertexCount * 4);
        const kind = new Float32Array(vertexCount * 2);
        const index = [];
        let v = 0;
        strands.forEach(s => {
            const phase = Math.random() * TAU;
            const bend = Math.random() < .7 ? 2 : 4;
            for (let i = 0; i <= steps; i++) {
                for (let side = -1; side <= 1; side += 2) {
                    path.set([ i / steps * TAU, side, s.width ], v * 3);
                    strand.set([ phase, s.spread, s.sway, bend ], v * 4);
                    kind.set([ s.glow, s.wisp ], v * 2);
                    v++;
                }
                if (i < steps) index.push(v - 2, v - 1, v, v - 1, v + 1, v);
            }
        });
        const ribbonGeo = new THREE.BufferGeometry;
        ribbonGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3));
        ribbonGeo.setAttribute("aPath", new THREE.BufferAttribute(path, 3));
        ribbonGeo.setAttribute("aStrand", new THREE.BufferAttribute(strand, 4));
        ribbonGeo.setAttribute("aKind", new THREE.BufferAttribute(kind, 2));
        ribbonGeo.setIndex(index);
        const ribbonMaterial = softAdd(additiveMaterial(RIBBON_VERTEX, RIBBON_FRAGMENT, { uAlpha: uAlpha }));
        ribbonMaterial.blendDst = THREE.OneFactor;
        ribbonMaterial.side = THREE.DoubleSide;
        const ribbons = new THREE.Mesh(ribbonGeo, ribbonMaterial);
        ribbons.frustumCulled = false;
        ribbons.renderOrder = 2;
        group.add(ribbons);

        const sparkCount = compactScreen ? 170 : 320;
        const sparkSeed = new Float32Array(sparkCount * 4);
        const sparkTone = new Float32Array(sparkCount);
        for (let i = 0; i < sparkCount; i++) {
            const large = Math.random() < .16;
            sparkSeed.set([ Math.random() * TAU, gauss() * 1.25 + .1, Math.random(), large ? .13 + Math.random() * .12 : .025 + Math.random() * .04 ], i * 4);
            sparkTone[i] = Math.random();
        }
        const sparkGeo = new THREE.BufferGeometry;
        sparkGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(sparkCount * 3), 3));
        sparkGeo.setAttribute("aSeed", new THREE.BufferAttribute(sparkSeed, 4));
        sparkGeo.setAttribute("aTone", new THREE.BufferAttribute(sparkTone, 1));
        const sparks = new THREE.Points(sparkGeo, additiveMaterial(SPARK_VERTEX, POINT_FRAGMENT, { uAlpha: uAlpha, uScale: uSparkScale }));
        sparks.frustumCulled = false;
        sparks.renderOrder = 3;
        registerDensity(sparks, sparkCount);
        group.add(sparks);

        const flare = billboard(FLARE_FRAGMENT, { uAlpha: uFlare }, 11);
        softAdd(flare.material);
        flare.renderOrder = 4;
        group.add(flare);
        group.visible = false;

        return {
            group: group,
            update(t, zoom, alpha, arrive) {
                const aspect = camera.aspect;
                const halfW = Math.tan(BASE_FOV * Math.PI / 360) * normalCameraZ * aspect;
                const tall = 1 - clamp01((aspect - .6) / .6);
                const tilt = .27 + tall * .2;
                const fit = Math.min(.92, halfW * .97 / (Math.cos(tilt) * LOOP_A + .75));
                group.scale.set(zoom * fit, zoom * fit * (1 + tall * .25), zoom * fit);
                group.position.y = heroLift;
                group.quaternion.copy(camera.quaternion);
                group.rotateZ(tilt + Math.sin(t * .07) * .018);
                uAlpha.value = alpha;
                uFlare.value = alpha * arrive;
                uSparkScale.value = uScale.value * zoom * fit;
                uDrift.value.set(camX, camY);
                uZoom.value = zoom;
                uPixel.value = renderer.getPixelRatio();
                const unit = fit * LOOP_A * .62 * Math.sqrt(zoom) / (2 * halfW / aspect);
                uLobe.value.set(Math.cos(tilt) * unit, Math.sin(tilt) * unit);
                uCenter.value.set(0, group.position.y / (2 * halfW / aspect));
                uView.value.set(window.innerWidth, window.innerHeight);
                flare.material.uniforms.uSize.value = 11 * fit * Math.min(zoom, 4);
            }
        };
    }

    const PLANET_FRAGMENT = `
        uniform sampler2D uMap;
        uniform vec2 uView;
        uniform float uZoom;
        uniform float uAlpha;
        varying vec2 vUv;
        void main() {
            vec2 s = vec2(vUv.x, 1.0 - vUv.y);
            vec2 focus = vec2(0.5, 0.404);
            s = focus + (s - focus) / uZoom;
            float aspect = uView.x / uView.y;
            vec2 m = (s - focus) * vec2(min(aspect, 1.6), 1.0);
            float grown = smoothstep(0.45, 1.0, uZoom);
            float mask = mix(1.0 - smoothstep(0.10, 0.36, length(m)), 1.0, grown);
            vec2 q = vec2((s.x - 0.5) / 1.18 + 0.5, (s.y - 1.0) / 1.18 + 1.0);
            float photo = 1472.0 / 720.0;
            vec2 k = aspect > photo ? vec2(1.0, photo / aspect) : vec2(aspect / photo, 1.0);
            q = (q - 0.5) * k + 0.5;
            vec2 inside = step(vec2(0.0), q) * step(q, vec2(1.0));
            vec3 c = texture2D(uMap, vec2(q.x, 1.0 - q.y)).rgb * 0.88;
            c = mix(vec3(dot(c, vec3(0.213, 0.715, 0.072))), c, 1.05);
            float settle = smoothstep(0.90, 0.998, uZoom);
            float fade = (1.0 - smoothstep(0.62, 0.97, s.y)) * smoothstep(0.0, 0.26, s.x) * (1.0 - smoothstep(0.74, 1.0, s.x)) * smoothstep(0.0, 0.20, s.y);
            float a = mask * mix(fade, 1.0, settle) * inside.x * inside.y * uAlpha;
            gl_FragColor = vec4(c * a, a);
        }
    `;

    function buildPlanet() {
        const photo = document.createElement("canvas");
        photo.width = earthPhotoMain.naturalWidth;
        photo.height = earthPhotoMain.naturalHeight;
        photo.getContext("2d").drawImage(earthPhotoMain, 0, 0);
        const texture = new THREE.CanvasTexture(photo);
        texture.generateMipmaps = true;
        texture.minFilter = THREE.LinearMipmapLinearFilter;
        texture.needsUpdate = true;
        const uniforms = {
            uMap: { value: texture },
            uView: { value: new THREE.Vector2(1, 1) },
            uZoom: { value: 1 },
            uAlpha: { value: 0 }
        };
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), overMaterial(SKY_VERTEX, PLANET_FRAGMENT, uniforms));
        mesh.frustumCulled = false;
        mesh.renderOrder = 10;
        mesh.visible = false;
        if (renderer.initTexture) renderer.initTexture(texture);
        return { mesh: mesh, uniforms: uniforms };
    }

    const LINE_FRAGMENT = `
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            gl_FragColor = vec4(vColor, vAlpha);
        }
    `;

    const WARP_VERTEX = `
        attribute vec4 aSeed;
        attribute float aEnd;
        uniform float uTravel;
        uniform float uStretch;
        uniform float uAlpha;
        uniform vec3 uColorA;
        uniform vec3 uColorB;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
            float head = mod(aSeed.z + uTravel, 60.0) - 60.0;
            float z = head - (1.0 - aEnd) * aSeed.w * uStretch;
            vec3 p = vec3(cos(aSeed.x) * aSeed.y, sin(aSeed.x) * aSeed.y, z);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
            float depth = smoothstep(-60.0, -38.0, head) * (1.0 - smoothstep(-2.0, -0.4, head));
            vAlpha = uAlpha * aEnd * depth;
            vColor = mix(uColorA, uColorB, fract(aSeed.x * 3.7));
        }
    `;

    const WARP_COLORS = {
        earth: [ 0x7fd8ff, 0xf5b75c ],
        galaxy: [ 0xffd9a0, 0x7fb4ff ],
        universe: [ 0x5fc4ff, 0x9a4dff ]
    };

    function buildWarp() {
        const count = compactScreen ? 240 : 460;
        const seed = new Float32Array(count * 8);
        const end = new Float32Array(count * 2);
        for (let i = 0; i < count; i++) {
            const s = [ Math.random() * TAU, .5 + Math.pow(Math.random(), .7) * 7, Math.random() * 60, 1.5 + Math.random() * 4 ];
            seed.set(s, i * 8);
            seed.set(s, i * 8 + 4);
            end[i * 2] = 0;
            end[i * 2 + 1] = 1;
        }
        const geo = new THREE.BufferGeometry;
        geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 6), 3));
        geo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 4));
        geo.setAttribute("aEnd", new THREE.BufferAttribute(end, 1));
        const material = additiveMaterial(WARP_VERTEX, LINE_FRAGMENT, {
            uTravel: { value: 0 },
            uStretch: { value: 1 },
            uAlpha: { value: 0 },
            uColorA: { value: new THREE.Vector3 },
            uColorB: { value: new THREE.Vector3 }
        });
        const lines = new THREE.LineSegments(geo, material);
        lines.frustumCulled = false;
        lines.visible = false;
        registerDensity(lines, count, 2);
        camera.add(lines);
        return lines;
    }

    const ZOOM = 26;
    const LEVEL = { universe: 0, galaxy: 1, earth: 2 };

    let starfield = null;
    let galaxy = null;
    let universe = null;
    let planet = null;
    let warp = null;
    let position = LEVEL[mode];
    let heroLift = 0;

    function precompile(object) {
        const wasVisible = object.visible;
        object.visible = true;
        try {
            if (renderer.compileAsync) renderer.compileAsync(scene, camera).catch(() => {}); else renderer.compile(scene, camera);
        } catch (e) {}
        object.visible = wasVisible;
    }

    function ensureStarfield() {
        if (!starfield) {
            starfield = buildStarfield();
            starfield.renderOrder = -1;
            scene.add(starfield);
            precompile(starfield);
        }
        return starfield;
    }

    function ensureGalaxy() {
        if (!galaxy) {
            galaxy = buildGalaxy();
            scene.add(galaxy.group);
            precompile(galaxy.group);
        }
        return galaxy;
    }

    function ensureUniverse() {
        if (!universe) {
            universe = buildUniverse();
            scene.add(universe.group);
            precompile(universe.group);
        }
        return universe;
    }

    function ensurePlanet() {
        if (!planet && earthPhotoMain && earthPhotoMain.complete && earthPhotoMain.naturalWidth) {
            try {
                planet = buildPlanet();
                scene.add(planet.mesh);
                precompile(planet.mesh);
            } catch (e) {
                planet = null;
            }
        }
        return planet;
    }

    function ensureWarp() {
        if (!warp) {
            warp = buildWarp();
            warp.renderOrder = 12;
            precompile(warp);
        }
        return warp;
    }

    function ensureMode(name) {
        if (name === "galaxy") ensureGalaxy();
        if (name === "universe") ensureUniverse();
        if (name === "earth") ensurePlanet();
    }

    function measureHero() {
        const title = document.querySelector(".hero-title");
        if (!title) return;
        let y = title.offsetHeight / 2;
        for (let node = title; node; node = node.offsetParent) y += node.offsetTop;
        const h = window.innerHeight;
        const shift = Math.max(0, Math.min(h * .5 - y, h * .12));
        docRoot.style.setProperty("--hero-shift", `${Math.round(Math.max(0, shift - h * .09))}px`);
        const half = Math.tan(BASE_FOV * Math.PI / 360);
        heroLift = Math.tan(Math.atan((1 - 2 * (y + shift) / h) * half) - Math.atan(.1)) * normalCameraZ;
    }

    function ensureLoop() {
        if (looping) return;
        looping = true;
        lastNow = performance.now();
        requestAnimationFrame(frame);
    }

    function placeWorlds(t) {
        if (universe) {
            const alpha = 1 - smooth(.42, .86, position);
            universe.group.visible = alpha > .003;
            if (universe.group.visible) universe.update(t, Math.pow(ZOOM, position), alpha, 1 - smooth(.04, .34, position));
        }
        if (galaxy) {
            const alpha = smooth(.06, .5, position) * (1 - smooth(1.45, 1.8, position));
            const sunAlpha = smooth(.3, .6, position) * (1 - smooth(1.86, 1.99, position));
            galaxy.group.visible = alpha > .003 || sunAlpha > .003;
            if (galaxy.group.visible) galaxy.update(t, Math.pow(ZOOM, position - 1), alpha, heroLift, Math.max(0, Math.min(1, position - 1)), sunAlpha);
        }
        if (planet) {
            const u = planet.uniforms;
            u.uAlpha.value = smooth(1.62, 1.9, position);
            planet.mesh.visible = u.uAlpha.value > .003;
            u.uZoom.value = Math.pow(ZOOM, position - 2);
            u.uView.value.set(window.innerWidth, window.innerHeight);
        }
    }

    window.mysticSetScene = function (next) {
        mode = next;
        ensureMode(next);
        if (next !== "earth") ensureStarfield().visible = true;
        if (!dollyState) {
            position = LEVEL[next];
            setLayerOpacity(next);
            if (starfield && next === "earth") starfield.visible = false;
        }
        needsRender = true;
        ensureLoop();
    };

    window.mysticStartCameraDolly = function (direction, targetMode, duration, swapFraction) {
        measureHero();
        ensureWarp();
        ensureStarfield().visible = true;
        ensureMode(mode);
        ensureMode(targetMode);
        const from = rgb(WARP_COLORS[mode][0]);
        const to = rgb(WARP_COLORS[targetMode][1]);
        warp.material.uniforms.uColorA.value.set(from[0], from[1], from[2]);
        warp.material.uniforms.uColorB.value.set(to[0], to[1], to[2]);
        dollyState = {
            startTime: performance.now(),
            duration: duration,
            swapFraction: swapFraction,
            swapped: false,
            targetMode: targetMode,
            from: position,
            to: LEVEL[targetMode]
        };
        ensureLoop();
    };

    window.mysticSkipTransition = function () {
        if (dollyState) dollyState.startTime -= dollyState.duration;
    };

    window.mysticFinishDolly = function () {
        if (!dollyState) return;
        const target = dollyState.targetMode;
        dollyState = null;
        warp.visible = false;
        warp.material.uniforms.uAlpha.value = 0;
        window.mysticSetScene(target);
    };

    let pointerX = 0;
    let pointerY = 0;
    let camX = 0;
    let camY = 0;
    let warpTravel = 0;
    let elapsed = 0;
    let lastNow = performance.now();
    let needsRender = true;
    let deepScroll = false;
    let lastWidth = window.innerWidth;
    let lastHeight = window.innerHeight;
    let resizeQueued = false;
    let looping = false;
    const governor = { ema: 1 / 60, slow: 0, frames: 0 };
    const lookTarget = new THREE.Vector3;

    window.addEventListener("pointermove", e => {
        pointerX = (e.clientX / window.innerWidth - .5) * 2;
        pointerY = (e.clientY / window.innerHeight - .5) * 2;
    }, { passive: true });

    window.addEventListener("scroll", () => {
        const wasDeep = deepScroll;
        deepScroll = window.scrollY > window.innerHeight * 1.1;
        if (wasDeep && !deepScroll) ensureLoop();
    }, { passive: true });

    window.addEventListener("resize", () => {
        if (resizeQueued) return;
        resizeQueued = true;
        requestAnimationFrame(() => {
            resizeQueued = false;
            const w = window.innerWidth;
            const h = window.innerHeight;
            if (compactScreen && w === lastWidth && Math.abs(h - lastHeight) < 160) return;
            lastWidth = w;
            lastHeight = h;
            fitCamera();
            measureHero();
            renderer.setSize(w, h, false);
            updateScale();
            needsRender = true;
            ensureLoop();
        });
    });

    function govern(dt) {
        governor.frames++;
        governor.ema += (dt - governor.ema) * .06;
        if (governor.frames < 90) return;
        if (governor.ema > 1 / 42) governor.slow += dt; else governor.slow = Math.max(0, governor.slow - dt * .5);
        if (governor.slow > 2.2 && tier > 0) {
            tier--;
            applyTier();
            governor.slow = 0;
            governor.frames = 0;
            governor.ema = 1 / 60;
        }
    }

    function stepDolly(now, dt) {
        const d = dollyState;
        const progress = Math.min((now - d.startTime) / d.duration, 1);
        position = d.from + (d.to - d.from) * journeyEase(progress);
        if (!d.swapped && progress >= d.swapFraction) {
            d.swapped = true;
            mode = d.targetMode;
            if (typeof window.mysticOnDollySwap === "function") window.mysticOnDollySwap(d.targetMode);
        }
        const speed = Math.pow(Math.sin(Math.PI * progress), 2);
        warp.visible = true;
        warpTravel += dt * speed * 60 * Math.sign(d.to - d.from);
        const wu = warp.material.uniforms;
        wu.uTravel.value = warpTravel;
        wu.uStretch.value = .3 + speed * 1.6;
        wu.uAlpha.value = speed * .32;
        bgContainer.style.opacity = "1";
        if (earthPhotoLayer) earthPhotoLayer.style.opacity = String(planet ? smooth(1.955, 1.998, position) : smooth(1.5, 1.95, position));
        if (progress >= 1) window.mysticFinishDolly();
    }

    function frame(now) {
        const raw = Math.min(Math.max((now - lastNow) / 1e3, 0), .1);
        lastNow = now;
        if (!dollyState && (mode === "earth" || (deepScroll || reducedMotion) && !needsRender)) {
            looping = false;
            return;
        }
        requestAnimationFrame(frame);
        if (document.hidden) return;
        const dt = raw;
        if (!deepScroll) govern(raw);
        if (!reducedMotion) elapsed += dt;
        uTime.value = elapsed;
        if (dollyState) stepDolly(now, dt);
        if (starfield && starfield.visible) starfield.rotation.y = -elapsed * .006;
        placeWorlds(elapsed);
        if (!reducedMotion) {
            const follow = 1 - Math.exp(-dt * 1.1);
            camX += (Math.sin(elapsed * .05) * .6 + pointerX * .5 - camX) * follow;
            camY += (Math.cos(elapsed * .04) * .3 - pointerY * .35 - camY) * follow;
        }
        camera.position.x = camX;
        camera.position.y = camY;
        lookTarget.set(0, -camera.position.z * .1, 0);
        camera.lookAt(lookTarget);
        renderer.render(scene, camera);
        needsRender = false;
    }

    const whenIdle = window.requestIdleCallback ? cb => window.requestIdleCallback(cb, { timeout: 2e3 }) : cb => setTimeout(cb, 500);

    function warmUp() {
        measureHero();
        const steps = [ ensureStarfield, ensureWarp, ensureGalaxy, ensureUniverse, ensurePlanet ];
        const next = () => {
            const step = steps.shift();
            if (!step) return;
            step();
            whenIdle(next);
        };
        whenIdle(next);
    }

    if (document.readyState === "complete") warmUp(); else window.addEventListener("load", warmUp, { once: true });

    measureHero();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(measureHero);
    window.mysticSetScene(mode);
})();
