/**
 * Built-in WebGL Transparent MP4 Previewer
 * Decodes side-by-side / top-bottom RGB+Alpha MP4 in real time using a fragment shader
 * with exact normalized rgbFrame & aFrame rects (supporting 1:1 & 1/2 Alpha + 16px padding).
 */
(function (global) {
  'use strict';

  const VERT_SRC = `
    attribute vec2 a_pos;
    attribute vec2 a_uv;
    varying vec2 v_uv;
    void main() {
      gl_Position = vec4(a_pos, 0.0, 1.0);
      v_uv = a_uv;
    }
  `;

  const FRAG_SRC = `
    precision mediump float;
    uniform sampler2D u_tex;
    uniform vec4 u_rgbRect;
    uniform vec4 u_alphaRect;
    varying vec2 v_uv;
    void main() {
      vec2 rgbUv = u_rgbRect.xy + v_uv * u_rgbRect.zw;
      vec2 alphaUv = u_alphaRect.xy + v_uv * u_alphaRect.zw;
      vec3 rgb = texture2D(u_tex, rgbUv).rgb;
      vec3 aSample = texture2D(u_tex, alphaUv).rgb;
      float alpha = (aSample.r + aSample.g + aSample.b) / 3.0;
      gl_FragColor = vec4(rgb, alpha);
    }
  `;

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('Shader compile failed: ' + log);
    }
    return sh;
  }

  function createProgram(gl) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error('Program link failed: ' + log);
    }
    return prog;
  }

  class AlphaMp4WebGLPreview {
    constructor(canvasEl, videoEl, onError) {
      this.canvas = canvasEl;
      this.video = videoEl;
      this.onError = onError || function () {};
      this.rafId = null;
      this.gl = null;
      this.program = null;
      this.texture = null;
      this.geometry = null;
      this._initGL();
    }

    _initGL() {
      const gl = this.canvas.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: false,
        antialias: true
      });
      if (!gl) {
        this.onError('当前 CEP 环境不支持 WebGL 上下文');
        return;
      }
      this.gl = gl;
      this.program = createProgram(gl);
      gl.useProgram(this.program);

      // Fullscreen quad (pos x,y + uv u,v with v=0 at top for video)
      const verts = new Float32Array([
        -1, -1, 0, 1,
         1, -1, 1, 1,
        -1,  1, 0, 0,
         1,  1, 1, 0
      ]);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

      const posLoc = gl.getAttribLocation(this.program, 'a_pos');
      const uvLoc = gl.getAttribLocation(this.program, 'a_uv');
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(uvLoc);
      gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8);

      this.uRgbRect = gl.getUniformLocation(this.program, 'u_rgbRect');
      this.uAlphaRect = gl.getUniformLocation(this.program, 'u_alphaRect');

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.texture = tex;

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
    }

    load(filePath, geometry) {
      this.stop();
      this.geometry = geometry;

      const dW = geometry.displayW || 320;
      const dH = geometry.displayH || 320;
      this.canvas.width = dW;
      this.canvas.height = dH;

      if (this.gl) {
        this.gl.viewport(0, 0, dW, dH);
        const vW = geometry.videoW || dW * 2;
        const vH = geometry.videoH || dH;
        const r = geometry.rgbFrame;
        const a = geometry.aFrame;
        this.gl.useProgram(this.program);
        this.gl.uniform4f(this.uRgbRect, r[0] / vW, r[1] / vH, r[2] / vW, r[3] / vH);
        this.gl.uniform4f(this.uAlphaRect, a[0] / vW, a[1] / vH, a[2] / vW, a[3] / vH);
      }

      // Safely encode local file path (handles #, %, ?, spaces on both macOS and Windows)
      const normalized = String(filePath || '').replace(/\\/g, '/');
      const encoded = normalized
        .split('/')
        .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
        .join('/');
      const url = encoded.startsWith('/') ? 'file://' + encoded : 'file:///' + encoded;

      this.video.loop = true;
      this.video.muted = true;
      this.video.playsInline = true;
      this.video.src = url + '?t=' + Date.now();
      this.video.load();
      this.video.play().catch(() => {
        // Autoplay or codec decode failure handled by video error listener
      });

      this._startLoop();
    }

    _startLoop() {
      const render = () => {
        if (this.gl && this.video.readyState >= 2) {
          const gl = this.gl;
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.bindTexture(gl.TEXTURE_2D, this.texture);
          try {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          } catch (e) {}
        }
        this.rafId = requestAnimationFrame(render);
      };
      this.rafId = requestAnimationFrame(render);
    }

    stop() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      try {
        this.video.pause();
        this.video.removeAttribute('src');
        this.video.load();
      } catch (e) {}
    }
  }

  global.AlphaMp4WebGLPreview = AlphaMp4WebGLPreview;
})(typeof window !== 'undefined' ? window : globalThis);
