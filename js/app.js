(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  function on(id, evento, fn) {
    const el = $(id);
    if (el) el.addEventListener(evento, fn);
  }

  const config = { url: window.SUPABASE_URL, key: window.SUPABASE_ANON_KEY };
  const configOk = config.url && !config.url.includes("PEGAR") && config.key && !config.key.includes("PEGAR");

  let db = null;
  if (!window.supabase) console.error("No se cargó Supabase.");
  else if (!configOk) console.error("Falta configurar js/config.js");
  else db = window.P21_DB || window.supabase.createClient(config.url, config.key);

  // ======================================================
  // SUBIDA Y BORRADO DE ARCHIVOS VÍA EL WORKER (BACKBLAZE B2)
  // ======================================================
  // nombreArchivo se pasa aparte porque los Blobs de grabación
  // (a diferencia de los File de un <input>) no tienen .name
  // Reduce la portada a JPG de máx. 1200 px (≈150-300 KB) para que cargue
  // rápido y las redes sociales la acepten sin problema.
  async function optimizarImagen(file) {
    try {
      if (!file || !file.type.startsWith("image/")) return file;
      const bmp = await createImageBitmap(file);
      const escala = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
      const w = Math.round(bmp.width * escala), h = Math.round(bmp.height * escala);
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      const c = cv.getContext("2d");
      c.fillStyle = "#fff"; c.fillRect(0, 0, w, h);
      c.drawImage(bmp, 0, 0, w, h);
      const blob = await new Promise(r => cv.toBlob(r, "image/jpeg", 0.85));
      if (!blob || blob.size >= file.size) return file.size > 0 && blob && blob.size < file.size ? blob : file;
      return new File([blob], (file.name || "portada").replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
    } catch (e) {
      console.warn("No se pudo optimizar la portada:", e);
      return file;
    }
  }
  window.P21_optimizarImagen = optimizarImagen;

  async function subirArchivoB2(blobOArchivo, nombreArchivo, folder) {
    if (!db) throw new Error("Falta configurar Supabase.");
    const { data: sesion } = await db.auth.getSession();
    const token = sesion && sesion.session && sesion.session.access_token;
    if (!token) throw new Error("Debes iniciar sesión para subir archivos.");

    const resp = await fetch(`${window.B2_WORKER_URL}/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": blobOArchivo.type || "application/octet-stream",
        "X-Filename": nombreArchivo,
        "X-Folder": folder,
      },
      body: blobOArchivo,
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `Error al subir archivo (${resp.status})`);
    }
    const { url } = await resp.json();
    return url;
  }

  async function borrarArchivoB2(publicUrl) {
    if (!publicUrl || !window.B2_WORKER_URL || !publicUrl.startsWith(window.B2_WORKER_URL)) return;
    if (!db) return;
    const { data: sesion } = await db.auth.getSession();
    const token = sesion && sesion.session && sesion.session.access_token;
    if (!token) return;
    const key = publicUrl.split("/file/")[1];
    if (!key) return;
    await fetch(`${window.B2_WORKER_URL}/file/${key}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }

  // Expuestos para que grabar-local.js pueda subir/borrar archivos y
  // refrescar la tabla, sin duplicar esta lógica.
  window.P21_subirArchivoB2 = subirArchivoB2;
  window.P21_borrarArchivoB2 = borrarArchivoB2;
  window.P21_refrescarTabla = () => cargarTodo();

  // ===== Claves de configuración persistente =====
  const LS = {
    loop: "p21_loop",
    sel: "p21_sel",
    last: "p21_last",
    vol: "p21_musicvol",
    duck: "p21_musicduck"
  };

  // ===== Estado general =====
  let audios = [];
  let musicas = [];
  let playlist = [];
  let indice = 0;
  let loopActivo = false;
  let iniciadoAuto = false;

  let ctx = null;

  // ===== Locutores (stream + cadena de procesamiento + analizador) =====
  const loc = {
    1: { stream: null, src: null, gain: null, gate: null, eqGraves: null, eqAgudos: null, compresor: null, limitador: null, an: null },
    2: { stream: null, src: null, gain: null, gate: null, eqGraves: null, eqAgudos: null, compresor: null, limitador: null, an: null }
  };

  // ===== Ajustes de la cadena de audio (edítalos aquí si hace falta afinar) =====
  const gananciaDB = { 1: 8, 2: 8 };  // ganancia de cada locutor en dB — la controla el fader del mezclador
  const UMBRAL_PUERTA_RUIDO = 0.02;   // ~ -34dB. Súbelo si deja pasar ruido de fondo; bájalo si corta la voz
  const PROFUNDIDAD_DUCKING = 0.08;   // cuánto volumen le queda a la música al hablar (0 = silencio total, 1 = no baja nada). 0.08 = casi inaudible.
  let workletListo = null;

  // ===== Grabación =====
  let rec = null;
  let chunks = [];
  let anMaster = null;
  let masterNode = null;
  let musicaConectada = false;
  let timerInt = null;
  let seg = 0;
  let pausado = false;

  // ===== Revisión previa =====
  let pendingBlob = null;
  let pendingDur = 0;

  // ===== Música local =====
  let musicPreview = null;
  let musicSrcNode = null;
  let musicGainNode = null;
  let musicAnalyser = null;

  // ===== Ducking =====
  let ultimaVoz = 0;

  // ======================================================
  // EVENTOS
  // ======================================================

  on("btnGrabar", "click", iniciarGrabacion);
  on("btnPausa", "click", pausarReanudar);
  on("btnDetener", "click", () => { if (rec && rec.state !== "inactive") rec.stop(); });

  on("btnGuardarPreview", "click", guardarPreview);
  on("btnDescartarPreview", "click", descartarPreview);
  on("destacadoPreview", "change", () => { $("destacado").checked = $("destacadoPreview").checked; });
  on("destacado", "change", () => { if ($("destacadoPreview")) $("destacadoPreview").checked = $("destacado").checked; });

  on("btnMusica", "click", toggleMusica);
  on("btnQuitarMusica", "click", quitarMusicaLocal);
  on("musicaFile", "change", cargarMusicaLocal);
  on("musicaLoop", "change", () => { if (musicPreview) musicPreview.loop = $("musicaLoop").checked; });
  on("musicaVol", "input", () => {
    const v = parseFloat($("musicaVol").value);
    localStorage.setItem(LS.vol, String(v));
    // El valor real del gain lo aplica aplicarDucking() en el siguiente
    // cuadro (lee este mismo slider) — así solo hay un lugar escribiendo
    // el AudioParam, sin pisarse entre sí.
  });

  on("musicaDucking", "change", () => {
    localStorage.setItem(LS.duck, $("musicaDucking").checked ? "1" : "0");
    actualizarTextoDucking();
  });
  function actualizarTextoDucking() {
    const t = $("musicaDuckingInfo");
    if (!t || !$("musicaDucking")) return;
    t.textContent = $("musicaDucking").checked
      ? "🎚️ Automático: al hablar un locutor la música baja casi al mínimo y se recupera sola."
      : "🔒 Música fija: el volumen no cambia al hablar. Ajusta el control de volumen de la música (bájalo) y sube las voces con los faders de los locutores.";
  }

  on("subirMusica", "change", subirMusicaDB);
  on("btnPlaySel", "click", reproducirSeleccion);
  on("btnLoopToggle", "click", toggleLoop);
  on("btnStop", "click", detenerReproduccion);
  on("btnActivarSonido", "click", activarSonido);
  on("btnActualizar", "click", () => cargarTodo());
  on("listaSeleccion", "change", () => { guardarSeleccionLocal(); guardarConfigRemota(); });
  on("bibliotecaMusica", "change", () => { guardarSeleccionLocal(); guardarConfigRemota(); });

  on("editForm", "submit", guardarEdicion);
  on("categoria", "change", () => {
    const otra = $("categoriaOtra");
    if (!otra) return;
    otra.style.display = $("categoria").value === "__otra__" ? "block" : "none";
    if ($("categoria").value === "__otra__") otra.focus();
  });
  on("editCategoria", "change", () => {
    const otra = $("editCategoriaOtra");
    if (!otra) return;
    otra.style.display = $("editCategoria").value === "__otra__" ? "block" : "none";
    if ($("editCategoria").value === "__otra__") otra.focus();
  });
  on("btnCancelarEditar", "click", () => $("editModal").close());
  on("reproductor", "ended", alTerminarEpisodio);

  on("loc1Activo", "change", () => toggleLocutor(1));
  on("loc2Activo", "change", () => toggleLocutor(2));
  on("mic1", "change", async () => {
    if ($("loc1Activo").checked) { detenerLocutor(1); await asegurarLocutor(1); }
  });
  on("mic2", "change", async () => {
    if ($("loc2Activo").checked) { detenerLocutor(2); await asegurarLocutor(2); }
  });

  on("efecto1", "change", () => actualizarCadenaSalida(1));
  on("efecto2", "change", () => actualizarCadenaSalida(2));
  on("btnProbar1", "click", async () => { if (!loc[1].stream) await asegurarLocutor(1); toggleProbarVoz(1); });
  on("btnProbar2", "click", async () => { if (!loc[2].stream) await asegurarLocutor(2); toggleProbarVoz(2); });

  on("fader1", "input", () => onFaderCambio(1));
  on("fader2", "input", () => onFaderCambio(2));
  onFaderCambio(1);
  onFaderCambio(2);

  // Fader del mezclador: cambia la ganancia (en vivo, si el locutor ya
  // está conectado) y actualiza la etiqueta de dB.
  function onFaderCambio(num) {
    const fader = $(`fader${num}`);
    const label = $(`dbLabel${num}`);
    if (!fader) return;
    const db = parseFloat(fader.value);
    gananciaDB[num] = db;
    if (label) label.textContent = (db >= 0 ? "+" : "") + db.toFixed(1) + " dB";
    if (loc[num] && loc[num].gain) {
      loc[num].gain.gain.value = Math.pow(10, db / 20);
    }
  }

  // Restaurar volumen de música guardado
  const volGuardado = localStorage.getItem(LS.vol);
  if (volGuardado && $("musicaVol")) $("musicaVol").value = volGuardado;

  if ($("musicaDucking")) {
    $("musicaDucking").checked = localStorage.getItem(LS.duck) !== "0";
    actualizarTextoDucking();
  }

  cargarMics();
  if (navigator.mediaDevices) navigator.mediaDevices.addEventListener("devicechange", cargarMics);
  iniciarLoopSiempre();
  cargarTodo();

  function asegurarCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    return ctx;
  }

  // Carga (una sola vez) los módulos de audio personalizados: la puerta
  // de ruido y el cambiador de tono, como AudioWorklet. Se definen como
  // texto y se convierten en Blob para no necesitar archivos .js aparte.
  function cargarWorkletsAudio() {
    if (workletListo) return workletListo;
    const codigo = `
      class NoiseGateProcessor extends AudioWorkletProcessor {
        constructor(options) {
          super();
          const opts = options.processorOptions || {};
          this.threshold = opts.threshold || 0.02;
          this.attackMs = 10;
          this.releaseMs = 150;
          this.envelope = 0;
          this.gateOpen = 0;
        }
        process(inputs, outputs) {
          const input = inputs[0];
          const output = outputs[0];
          if (!input || !input[0]) return true;
          const inCh = input[0];
          const outCh = output[0];
          const attackCoef = Math.exp(-1 / (sampleRate * (this.attackMs / 1000)));
          const releaseCoef = Math.exp(-1 / (sampleRate * (this.releaseMs / 1000)));
          for (let i = 0; i < inCh.length; i++) {
            const sample = inCh[i];
            this.envelope = Math.max(Math.abs(sample), this.envelope * 0.999);
            const target = this.envelope > this.threshold ? 1 : 0;
            const coef = target > this.gateOpen ? attackCoef : releaseCoef;
            this.gateOpen = target + (this.gateOpen - target) * coef;
            outCh[i] = sample * this.gateOpen;
          }
          return true;
        }
      }
      registerProcessor("noise-gate-processor", NoiseGateProcessor);
    `;
    const blob = new Blob([codigo], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    workletListo = ctx.audioWorklet.addModule(url);
    return workletListo;
  }

  // ======================================================
  // "SONIDO DE LOCUTOR" (opcional, "Sonido normal" por defecto)
  // ======================================================
  // Equivalente construido con Web Audio nativo al combo que da el
  // sonido profesional de radio: EQ de presencia (3-5 kHz) + saturación
  // de cinta (calidez). Los plugins de pago mencionados (iZotope Nectar,
  // Waves, VoxessoR, Slate FG-X) son software de escritorio — no pueden
  // instalarse en una página web, pero esto persigue el mismo resultado.

  // Curva de saturación tipo cinta (equivalente casero a FerricTDS):
  // satura suavemente con tanh, dando calidez sin distorsión digital dura.
  function crearCurvaSaturacion(cantidad) {
    const n = 44100;
    const curva = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curva[i] = Math.tanh(cantidad * x) / Math.tanh(cantidad);
    }
    return curva;
  }

  function crearEfectoSaturacion(ctxAudio) {
    const entrada = ctxAudio.createGain();
    entrada.gain.value = 1.8; // empuja la señal hacia la curva
    const shaper = ctxAudio.createWaveShaper();
    shaper.curve = crearCurvaSaturacion(2.5);
    shaper.oversample = "4x";
    const salida = ctxAudio.createGain();
    salida.gain.value = 0.85; // compensa el volumen extra que mete la saturación
    entrada.connect(shaper);
    shaper.connect(salida);
    return { entrada, salida, extra: [shaper] };
  }

  // EQ gráfico simple tipo "presencia de locutor" (equivalente a Voxengo
  // Marvel GEQ para este uso): realza 3.5 kHz para claridad y un poco de
  // cuerpo en graves.
  function crearEfectoEQLocutor(ctxAudio) {
    const presencia = ctxAudio.createBiquadFilter();
    presencia.type = "peaking";
    presencia.frequency.value = 3500;
    presencia.Q.value = 1;
    presencia.gain.value = 4; // dB

    const calidezGraves = ctxAudio.createBiquadFilter();
    calidezGraves.type = "lowshelf";
    calidezGraves.frequency.value = 150;
    calidezGraves.gain.value = 2;

    presencia.connect(calidezGraves);
    return { entrada: presencia, salida: calidezGraves, extra: [] };
  }

  // Sonido de radio completo: EQ de presencia + saturación de cinta,
  // en cadena — el combo "EQ + compresión + saturación" que da el
  // timbre de locutor profesional (la compresión ya la aplica el
  // compresor/limitador que corre siempre, ver asegurarLocutor).
  function crearEfectoRadioProfesional(ctxAudio) {
    const eq = crearEfectoEQLocutor(ctxAudio);
    const sat = crearEfectoSaturacion(ctxAudio);
    eq.salida.connect(sat.entrada);
    return {
      entrada: eq.entrada,
      salida: sat.salida,
      extra: [eq.entrada, eq.salida, sat.entrada, sat.salida, ...sat.extra]
    };
  }

  const EFECTOS = {
    ninguno: null,
    radio: (c) => crearEfectoRadioProfesional(c),  // EQ + saturación (recomendado)
    saturacion: (c) => crearEfectoSaturacion(c),    // solo calidez
    eq: (c) => crearEfectoEQLocutor(c)              // solo presencia
  };

  let grabando = false;
  const monitoreando = { 1: false, 2: false };

  // Reconstruye lo que va DESPUÉS del limitador de un locutor: el efecto
  // elegido (si hay) y hacia dónde se conecta la salida (visualizador
  // siempre; grabación si está grabando; audífonos si está en modo prueba).
  function actualizarCadenaSalida(num) {
    const L = loc[num];
    if (!L.limitador || !ctx) return;

    if (L.efectoNodos) {
      L.efectoNodos.forEach(n => { try { n.disconnect(); } catch (e) {} });
    }
    try { L.limitador.disconnect(); } catch (e) {}

    const sel = $(`efecto${num}`);
    const tipo = sel ? sel.value : "ninguno";

    let ultimo = L.limitador;
    let nodosEfecto = [];

    if (tipo !== "ninguno" && EFECTOS[tipo]) {
      const construido = EFECTOS[tipo](ctx);
      ultimo.connect(construido.entrada);
      ultimo = construido.salida;
      nodosEfecto = [construido.entrada, construido.salida, ...(construido.extra || [])]
        .filter((v, i, a) => a.indexOf(v) === i);
    }

    L.efectoNodos = nodosEfecto;
    L.salidaFinal = ultimo;

    ultimo.connect(L.an);
    if (grabando && masterNode) ultimo.connect(masterNode);
    if (monitoreando[num]) ultimo.connect(ctx.destination);
  }

  function toggleProbarVoz(num) {
    monitoreando[num] = !monitoreando[num];
    const btn = $(`btnProbar${num}`);
    if (btn) btn.textContent = monitoreando[num] ? "🔇 Detener prueba" : "🎧 Probar (usa audífonos)";
    actualizarCadenaSalida(num);
  }

  // ======================================================
  // PERSISTENCIA DEL PLAYER
  // ======================================================

  function leerSeleccionGuardada() {
    try {
      const arr = JSON.parse(localStorage.getItem(LS.sel));
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function guardarSeleccionLocal() {
    const marcados = [...document.querySelectorAll("#listaSeleccion input:checked, #bibliotecaMusica input:checked")].map(c => c.value);
    localStorage.setItem(LS.sel, JSON.stringify(marcados));
  }

  async function guardarConfigRemota() {
    if (!db) return;
    const sel = [...document.querySelectorAll("#listaSeleccion input:checked, #bibliotecaMusica input:checked")].map(c => c.value);
    const actual = playlist[indice];
    try {
      await db.from("config").upsert({
        id: "player",
        sel: sel,
        last: actual ? actual._tipo + ":" + actual.id : null,
        loop: loopActivo,
        actualizado_en: new Date().toISOString()
      });
    } catch (e) {
      console.error("No se pudo publicar la configuración:", e);
    }
  }

  function restaurarChecks() {
    const guardada = leerSeleccionGuardada();
    document.querySelectorAll("#listaSeleccion input, #bibliotecaMusica input[type=checkbox]").forEach(inp => {
      inp.checked = guardada.includes(inp.value);
    });
  }

  // ======================================================
  // LOCUTORES (con amplificación manual y constraints de estudio)
  // ======================================================

  async function toggleLocutor(num) {
    if ($(`loc${num}Activo`).checked) await asegurarLocutor(num);
    else detenerLocutor(num);
  }

  async function asegurarLocutor(num) {
    if (loc[num].stream) return;
    try {
      asegurarCtx();
      await cargarWorkletsAudio();

      const stream = await pedirMic($(`mic${num}`).value);
      const src = ctx.createMediaStreamSource(stream);

      // Ganancia de entrada — toda la amplificación vive aquí, ya que
      // el navegador no aplica su propio autoGainControl (ver pedirMic).
      // El valor en dB lo controla el fader del mezclador (gananciaDB).
      const gain = ctx.createGain();
      gain.gain.value = Math.pow(10, gananciaDB[num] / 20);

      // Puerta de ruido: silencia el micrófono cuando nadie habla,
      // para que no se cuele zumbido/ruido de fondo en los silencios.
      const gate = new AudioWorkletNode(ctx, "noise-gate-processor", {
        processorOptions: { threshold: UMBRAL_PUERTA_RUIDO }
      });

      // EQ ligero: un poco de cuerpo en graves y claridad en agudos.
      const eqGraves = ctx.createBiquadFilter();
      eqGraves.type = "lowshelf";
      eqGraves.frequency.value = 120;
      eqGraves.gain.value = 1;

      const eqAgudos = ctx.createBiquadFilter();
      eqAgudos.type = "highshelf";
      eqAgudos.frequency.value = 7000;
      eqAgudos.gain.value = 2;

      // Compresor: uniforma el volumen (acerca los picos altos y bajos).
      const compresor = ctx.createDynamicsCompressor();
      compresor.threshold.value = -24;
      compresor.knee.value = 30;
      compresor.ratio.value = 4;
      compresor.attack.value = 0.02;
      compresor.release.value = 0.25;

      // Limitador: tope duro contra saturación/clipping en gritos o picos.
      const limitador = ctx.createDynamicsCompressor();
      limitador.threshold.value = -3;
      limitador.knee.value = 0;
      limitador.ratio.value = 20;
      limitador.attack.value = 0.003;
      limitador.release.value = 0.1;

      const an = ctx.createAnalyser();
      an.fftSize = 512;

      src.connect(gain);
      gain.connect(gate);
      gate.connect(eqGraves);
      eqGraves.connect(eqAgudos);
      eqAgudos.connect(compresor);
      compresor.connect(limitador);
      // El final de la cadena (limitador → analizador/grabación/audífonos)
      // se conecta en actualizarCadenaSalida(), para poder insertar ahí
      // el efecto de voz elegido sin tener que reabrir el micrófono.

      loc[num] = { stream, src, gain, gate, eqGraves, eqAgudos, compresor, limitador, an, efectoNodos: [], salidaFinal: null };
      actualizarCadenaSalida(num);

      const track = stream.getAudioTracks()[0];
      const settings = track ? track.getSettings() : {};
      console.log(`Locutor ${num} conectado a:`, track && track.label, "deviceId:", settings.deviceId);
      cargarMics();
    } catch (e) {
      console.error(e);
      $(`loc${num}Activo`).checked = false;
      estadoGrabacion("No se pudo abrir el micrófono del locutor " + num + ".", true);
    }
  }

  function detenerLocutor(num) {
    const L = loc[num];
    if (L.stream) L.stream.getTracks().forEach(t => t.stop());
    try {
      if (L.src) L.src.disconnect();
      if (L.gain) L.gain.disconnect();
      if (L.gate) L.gate.disconnect();
      if (L.eqGraves) L.eqGraves.disconnect();
      if (L.eqAgudos) L.eqAgudos.disconnect();
      if (L.compresor) L.compresor.disconnect();
      if (L.limitador) L.limitador.disconnect();
      if (L.an) L.an.disconnect();
      if (L.efectoNodos) L.efectoNodos.forEach(n => { try { n.disconnect(); } catch (e) {} });
    } catch (e) {}
    monitoreando[num] = false;
    const btn = $(`btnProbar${num}`);
    if (btn) btn.textContent = "🎧 Probar (usa audífonos)";
    loc[num] = { stream: null, src: null, gain: null, gate: null, eqGraves: null, eqAgudos: null, compresor: null, limitador: null, an: null, efectoNodos: [], salidaFinal: null };
  }

  // ======================================================
  // DUCKING
  // ======================================================

  // Mide solo la banda de voz humana (300-3400Hz) en vez de todo el
  // volumen — así un ruido grave de fondo (motor de camión, tráfico)
  // no dispara el ducking como si alguien estuviera hablando.
  function nivelVozBanda(an) {
    if (!an || !ctx) return 0;
    const datos = new Uint8Array(an.frequencyBinCount);
    an.getByteFrequencyData(datos);
    const nyquist = ctx.sampleRate / 2;
    const binHz = nyquist / datos.length;
    const iMin = Math.max(0, Math.floor(300 / binHz));
    const iMax = Math.min(datos.length - 1, Math.ceil(3400 / binHz));
    let suma = 0, n = 0;
    for (let i = iMin; i <= iMax; i++) { suma += datos[i]; n++; }
    return n ? (suma / n) / 255 : 0;
  }

  const UMBRAL_DUCKING = 0.15; // qué tan fuerte debe sonar la banda de voz para bajar la música. Súbelo si un ruido fuerte (camión, golpes) sigue bajando la música sin que nadie hable.

  function aplicarDucking() {
    if (!musicGainNode || !ctx) return;
    const nivel = Math.max(nivelVozBanda(loc[1].an), nivelVozBanda(loc[2].an));
    if (nivel > UMBRAL_DUCKING) ultimaVoz = Date.now();
    const conVoz = (Date.now() - ultimaVoz) < 800;
    const base = parseFloat($("musicaVol").value) || 0.5;
    const duckingOn = !$("musicaDucking") || $("musicaDucking").checked;
    const objetivo = (duckingOn && conVoz) ? base * PROFUNDIDAD_DUCKING : base;
    musicGainNode.gain.setTargetAtTime(objetivo, ctx.currentTime, 0.15);
  }

  function iniciarLoopSiempre() {
    const paso = () => {
      requestAnimationFrame(paso);
      dibujarMedidorVertical(loc[1].an, $("eq1"));
      dibujarMedidorVertical(loc[2].an, $("eq2"));
      dibujarRetro(musicAnalyser, $("eqMusica"));
      aplicarDucking();
      if (anMaster && rec && rec.state === "recording" && !pausado) {
        dibujarBarras(anMaster, $("eqMaster"));
      }
    };
    paso();
  }

  // ======================================================
  // CARGA + AUTO-INICIO
  // ======================================================

  async function cargarTodo() {
    await Promise.all([cargarAudios(), cargarMusicaDB()]);
    renderSeleccion();
    restaurarChecks();
    if (!iniciadoAuto) {
      iniciadoAuto = true;
      autoInicio();
    }
  }

  function autoInicio() {
    if (localStorage.getItem(LS.loop) === "1") {
      loopActivo = true;
      const btn = $("btnLoopToggle");
      if (btn) {
        btn.textContent = "🔁 Loop: ON";
        btn.classList.add("btn-gold");
        btn.classList.remove("btn-ghost");
      }
    }

    const selGuardada = leerSeleccionGuardada();
    playlist = selGuardada.length
      ? selGuardada.map(resolverItem).filter(Boolean)
      : listaCompleta();

    if (!playlist.length) {
      estadoReproduccion("Sin contenido todavía. Sube música o graba episodios.");
      return;
    }

    const ultimo = localStorage.getItem(LS.last);
    const idx = playlist.findIndex(p => (p._tipo + ":" + p.id) === ultimo);
    indice = idx >= 0 ? idx : 0;

    // Ya NO se reproduce solo al abrir la cabina — solo se deja listo
    // (fuente cargada) para que el usuario presione ▶ cuando quiera.
    const r = $("reproductor");
    r.src = playlist[indice].url;
    estadoReproduccion("Listo: " + playlist[indice].titulo + " — presiona ▶ Reproducir selección para sonar.");
  }

  function activarSonido() {
    const r = $("reproductor");
    r.muted = false;
    $("avisoSonido").classList.add("oculto");
    estadoReproduccion("🔊 Sonido activado.");
  }

  // ======================================================
  // BIBLIOTECA DE MÚSICA
  // ======================================================

  async function cargarMusicaDB() {
    if (!db) return;
    const { data, error } = await db.from("musica").select("*").order("creado_en", { ascending: false });
    if (!error) musicas = data || [];
  }

  async function subirMusicaDB() {
    const files = [...$("subirMusica").files];
    if (!files.length || !db) return;

    estadoReproduccion("📤 Subiendo música a la biblioteca...");
    let primeraNueva = null;

    for (const f of files) {
      const base = f.name.replace(/\.[^.]+$/, "");
      const nombre = `${Date.now()}-${slug(base)}.${extDesdeNombre(f.name)}`;

      let urlMusica;
      try {
        urlMusica = await subirArchivoB2(f, nombre, "musica");
      } catch (errUp) {
        console.error(errUp);
        continue;
      }

      const { data: fila } = await db.from("musica").insert({
        titulo: base,
        archivo: nombre,
        url: urlMusica
      }).select().single();
      if (fila && !primeraNueva) primeraNueva = fila;
    }

    $("subirMusica").value = "";
    estadoReproduccion("✅ Música guardada. Ya no se pierde al recargar.");
    await cargarMusicaDB();
    renderSeleccion();
    restaurarChecks();
    // La primera pista subida queda lista como música de fondo
    if (primeraNueva) activarPista(primeraNueva.url, primeraNueva.titulo, primeraNueva.id);
  }

  async function borrarMusicaDB(id) {
    const item = musicas.find(m => m.id === id);
    if (!item || !confirm(`¿Eliminar "${item.titulo}" de la biblioteca?`)) return;

    if (item.url && window.B2_WORKER_URL && item.url.startsWith(window.B2_WORKER_URL)) {
      await borrarArchivoB2(item.url);
    } else if (item.archivo) {
      // Archivo viejo, subido antes de la migración a B2
      await db.storage.from("musica").remove([item.archivo]);
    }

    await db.from("musica").delete().eq("id", id);
    if (id === pistaActivaId) quitarMusicaLocal();
    await cargarMusicaDB();
    renderSeleccion();
    restaurarChecks();
    estadoReproduccion("🗑 Pista eliminada de la biblioteca.");
  }

  // ======================================================
  // SELECCIÓN MIXTA
  // ======================================================

  function renderSeleccion() {
    renderBibliotecaMusica();
    const cont = $("listaSeleccion");
    if (!cont) return;
    cont.innerHTML = "";

    const g2 = document.createElement("div");
    g2.className = "grupo-titulo";
    g2.textContent = "🎙️ Episodios";
    cont.appendChild(g2);

    if (!audios.length) cont.appendChild(pSmall("Sin episodios todavía."));
    audios.forEach(a => cont.appendChild(itemSel("e:" + a.id, a.titulo)));
  }

  function itemSel(valor, texto) {
    const label = document.createElement("label");
    label.className = "sel-item";
    label.innerHTML = `<input type="checkbox" value="${valor}" /> <span>${texto}</span>`;
    return label;
  }

  function pSmall(t) {
    const p = document.createElement("p");
    p.className = "small";
    p.style.margin = "4px 0";
    p.textContent = t;
    return p;
  }

  function resolverItem(valor) {
    const tipo = valor.slice(0, 1);
    const id = valor.slice(2);
    if (tipo === "m") {
      const m = musicas.find(x => x.id === id);
      return m ? { ...m, _tipo: "m" } : null;
    }
    const e = audios.find(x => x.id === id);
    return e ? { ...e, _tipo: "e" } : null;
  }

  function listaCompleta() {
    return [
      ...musicas.map(m => ({ ...m, _tipo: "m" })),
      ...audios.map(a => ({ ...a, _tipo: "e" }))
    ];
  }

  function reproducirSeleccion() {
    const marcados = [...document.querySelectorAll("#listaSeleccion input:checked, #bibliotecaMusica input:checked")].map(c => c.value);
    localStorage.setItem(LS.sel, JSON.stringify(marcados));

    playlist = marcados.length
      ? marcados.map(resolverItem).filter(Boolean)
      : listaCompleta();

    if (!playlist.length) { estadoReproduccion("No hay contenido para reproducir.", true); return; }

    indice = 0;
    reproducirActual();
    guardarConfigRemota();
  }

  function toggleLoop() {
    loopActivo = !loopActivo;
    localStorage.setItem(LS.loop, loopActivo ? "1" : "0");
    guardarConfigRemota();
    const btn = $("btnLoopToggle");
    btn.textContent = loopActivo ? "🔁 Loop: ON" : "🔁 Loop: OFF";
    btn.classList.toggle("btn-gold", loopActivo);
    btn.classList.toggle("btn-ghost", !loopActivo);
  }

  function alTerminarEpisodio() {
    if (!playlist.length) return;
    if (loopActivo) {
      indice = (indice + 1) % playlist.length;
      reproducirActual();
    } else if (indice < playlist.length - 1) {
      indice++;
      reproducirActual();
    } else {
      estadoReproduccion("Fin de la selección.");
    }
  }

  function reproducirActual() {
    const item = playlist[indice];
    if (!item) return;
    localStorage.setItem(LS.last, item._tipo + ":" + item.id);
    guardarConfigRemota();
    const r = $("reproductor");
    r.src = item.url;
    r.play().catch(() => {});
    estadoReproduccion(`Sonando: ${item.titulo}`);
  }

  function reproducirUno(id) {
    const item = audios.find(a => a.id === id);
    if (!item) return;
    playlist = [{ ...item, _tipo: "e" }];
    indice = 0;
    reproducirActual();
  }

  function detenerReproduccion() {
    const r = $("reproductor");
    r.pause();
    r.removeAttribute("src");
    r.load();
    estadoReproduccion("Detenido.");
  }

  // ======================================================
  // MICRÓFONOS
  // ======================================================

  async function cargarMics() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter(d => d.kind === "audioinput");
      ["mic1", "mic2"].forEach(id => {
        const sel = $(id);
        const val = sel.value;
        sel.innerHTML = '<option value="">Micrófono predeterminado</option>';
        mics.forEach((m, i) => {
          sel.innerHTML += `<option value="${m.deviceId}">${m.label || "Micrófono " + (i + 1)}</option>`;
        });
        sel.value = val;
      });
    } catch (e) { console.error(e); }
  }

  // Constraints de estudio: sin supresión de ruido, eco NI autoGainControl
  // (recortan la voz o compiten con la ganancia manual que ya aplicamos
  // más abajo con gain.gain.value). Toda la ganancia queda en un solo
  // lugar, así los dos locutores se comportan igual entre sí.
  async function pedirMic(deviceId) {
    const base = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
    };
    try {
      if (deviceId) {
        return await navigator.mediaDevices.getUserMedia({
          audio: Object.assign({ deviceId: { exact: deviceId } }, base)
        });
      }
      return await navigator.mediaDevices.getUserMedia({ audio: base });
    } catch (e) {
      console.warn("Constraints completas fallaron, reintentando simple:", e && e.name);
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
  }

  // ======================================================
  // MÚSICA LOCAL
  // ======================================================

  let pistaActivaId = null;

  function cargarMusicaLocal() {
    const f = $("musicaFile").files[0];
    if (!f) return;
    activarPista(URL.createObjectURL(f), f.name, null);
  }

  // Carga una pista (archivo local o de la biblioteca) como música de fondo
  function activarPista(src, nombre, id) {
    if (musicPreview) musicPreview.pause();
    musicPreview = new Audio();
    musicPreview.crossOrigin = "anonymous"; // necesario para mezclarla en la grabación
    musicPreview.preload = "auto";
    musicPreview.src = src;
    musicPreview.volume = 1;
    musicPreview.loop = $("musicaLoop").checked;
    musicPreview.onerror = () => estadoReproduccion("⚠️ No se pudo cargar la pista.", true);
    pistaActivaId = id;

    if (musicSrcNode) {
      try { musicSrcNode.disconnect(); musicGainNode.disconnect(); musicAnalyser.disconnect(); } catch (e) {}
      musicSrcNode = musicGainNode = musicAnalyser = null;
    }
    if (ctx) construirGraficoMusica();

    $("musicaNombre").textContent = "🎵 En uso: " + nombre;
    $("btnMusica").disabled = false;
    $("btnMusica").textContent = "▶ Música";
    $("btnQuitarMusica").disabled = false;
    renderBibliotecaMusica();
  }

  function renderBibliotecaMusica() {
    const cont = $("bibliotecaMusica");
    if (!cont) return;
    cont.innerHTML = "";
    if (!musicas.length) {
      cont.appendChild(pSmall("Aún no hay música guardada. Usa «📤 Guardar MP3 en la biblioteca»."));
      return;
    }
    musicas.forEach(m => {
      const activa = m.id === pistaActivaId;
      const fila = document.createElement("div");
      fila.className = "biblio-item" + (activa ? " activa" : "");
      const nom = document.createElement("span");
      nom.className = "biblio-nombre";
      nom.textContent = "🎵 " + m.titulo;
      fila.appendChild(nom);
      const lbl = document.createElement("label");
      lbl.className = "biblio-player";
      lbl.title = "Incluir esta pista en el Player de cabina";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.value = "m:" + m.id;
      chk.checked = leerSeleccionGuardada().includes(chk.value);
      lbl.appendChild(chk);
      lbl.appendChild(document.createTextNode(" Player"));
      fila.appendChild(lbl);
      fila.appendChild(btnMini(activa ? "✔ En uso" : "Usar", activa ? "btn-gold" : "btn-blue",
        () => activarPista(m.url || "", m.titulo, m.id)));
      fila.appendChild(btnMini("🗑", "btn-del", () => borrarMusicaDB(m.id)));
      fila.lastChild.title = "Eliminar de la biblioteca";
      cont.appendChild(fila);
    });
  }

  function construirGraficoMusica() {
    if (!ctx || !musicPreview || musicSrcNode) return;
    musicSrcNode = ctx.createMediaElementSource(musicPreview);
    musicGainNode = ctx.createGain();
    musicGainNode.gain.value = parseFloat($("musicaVol").value);
    musicAnalyser = ctx.createAnalyser();
    musicAnalyser.fftSize = 64;
    musicSrcNode.connect(musicGainNode);
    musicGainNode.connect(musicAnalyser);
    musicAnalyser.connect(ctx.destination);
  }

  function toggleMusica() {
    if (!musicPreview) return;
    if (musicPreview.paused) {
      asegurarCtx();
      construirGraficoMusica();
      musicPreview.play();
      $("btnMusica").textContent = "⏸ Música";
    } else {
      musicPreview.pause();
      $("btnMusica").textContent = "▶ Música";
    }
  }

  function quitarMusicaLocal() {
    if (musicPreview) musicPreview.pause();
    musicPreview = null;
    if (musicSrcNode) {
      try { musicSrcNode.disconnect(); musicGainNode.disconnect(); musicAnalyser.disconnect(); } catch (e) {}
      musicSrcNode = musicGainNode = musicAnalyser = null;
    }
    $("musicaFile").value = "";
    pistaActivaId = null;
    renderBibliotecaMusica();
    $("musicaNombre").textContent = "Sin pista cargada";
    $("btnMusica").disabled = true;
    $("btnMusica").textContent = "▶ Música";
    $("btnQuitarMusica").disabled = true;
  }

  // ======================================================
  // ECUALIZADORES
  // ======================================================

  function dibujarRetro(an, canvas) {
    if (!canvas) return;
    const c2 = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    c2.clearRect(0, 0, W, H);
    const bars = 20, segs = 12;
    const bw = W / bars, segH = H / segs;
    let data = null;
    if (an) {
      data = new Uint8Array(an.frequencyBinCount);
      an.getByteFrequencyData(data);
    }
    const step = data ? Math.max(1, Math.floor(data.length / bars)) : 1;
    for (let i = 0; i < bars; i++) {
      const v = data ? data[i * step] / 255 : 0;
      const lit = Math.round(v * segs);
      for (let s = 0; s < segs; s++) {
        const y = H - (s + 1) * segH;
        c2.fillStyle = s < lit
          ? (s < 6 ? "#39d353" : s < 9 ? "#ffd300" : "#ff4136")
          : "rgba(255,255,255,0.06)";
        c2.fillRect(i * bw + 2, y + 1, bw - 4, segH - 2);
      }
    }
  }

  function dibujarBarras(an, canvas) {
    if (!an || !canvas) return;
    const data = new Uint8Array(an.frequencyBinCount);
    an.getByteFrequencyData(data);
    const c2 = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    c2.clearRect(0, 0, W, H);
    const bars = 24;
    const step = Math.max(1, Math.floor(data.length / bars));
    const bw = W / bars;
    for (let i = 0; i < bars; i++) {
      const v = data[i * step] / 255;
      const h = Math.max(2, v * H);
      c2.fillStyle = v > 0.7 ? "#e05252" : "#e3b64f";
      c2.fillRect(i * bw + 1, H - h, bw - 2, h);
    }
  }

  // Medidor vertical tipo OBS (rango -60dB a 0dB, de abajo hacia arriba,
  // verde/amarillo/rojo por zona). Mide la señal YA PROCESADA (después
  // de puerta de ruido/EQ/compresor/limitador), así que también sirve
  // para confirmar visualmente que esos filtros están activos.
  function dibujarMedidorVertical(an, canvas) {
    if (!an || !canvas) return;
    const data = new Uint8Array(an.fftSize);
    an.getByteTimeDomainData(data);
    let suma = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      suma += v * v;
    }
    const rms = Math.sqrt(suma / data.length);
    const db = rms > 0 ? 20 * Math.log10(rms) : -60;
    const dbClamp = Math.max(-60, Math.min(0, db));
    const frac = (dbClamp + 60) / 60;

    const c2 = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    c2.clearRect(0, 0, W, H);
    c2.fillStyle = "rgba(255,255,255,0.06)";
    c2.fillRect(0, 0, W, H);

    const alturaLlena = frac * H;
    const paso = 3;
    for (let y = H; y > H - alturaLlena; y -= paso) {
      const dbEnY = -60 + ((H - y) / H) * 60;
      let color;
      if (dbEnY > -9) color = "#e05252";
      else if (dbEnY > -20) color = "#e3b64f";
      else color = "#39d353";
      c2.fillStyle = color;
      c2.fillRect(0, y - paso + 1, W, paso - 1);
    }
  }

  // ======================================================
  // GRABACIÓN
  // ======================================================

  async function iniciarGrabacion() {
    const titulo = $("titulo").value.trim();
    if (!titulo) { estadoGrabacion("Escribe un título.", true); return; }
    if (!db) { estadoGrabacion("Falta configurar Supabase.", true); return; }

    const loc1 = $("loc1Activo").checked;
    const loc2 = $("loc2Activo").checked;
    if (!loc1 && !loc2) { estadoGrabacion("Activa al menos un locutor.", true); return; }

    estadoGrabacion("Preparando sesión...");

    try {
      asegurarCtx();

      if (loc1) await asegurarLocutor(1);
      if (loc2) await asegurarLocutor(2);

      // Aviso si ambos locutores quedaron en el mismo micrófono
      if (loc1 && loc2 && loc[1].stream && loc[2].stream) {
        const t1 = loc[1].stream.getAudioTracks()[0];
        const t2 = loc[2].stream.getAudioTracks()[0];
        const id1 = t1 && t1.getSettings().deviceId;
        const id2 = t2 && t2.getSettings().deviceId;
        if (id1 && id1 === id2) {
          estadoGrabacion("⚠️ Ojo: los dos locutores están usando el mismo micrófono.");
        }
      }

      masterNode = ctx.createGain();
      anMaster = ctx.createAnalyser(); anMaster.fftSize = 64;
      const dest = ctx.createMediaStreamDestination();
      masterNode.connect(anMaster);
      masterNode.connect(dest);

      // Conectamos la salida YA PROCESADA (gate → EQ → compresor → limitador → efecto opcional)
      grabando = true;
      if (loc1) actualizarCadenaSalida(1);
      if (loc2) actualizarCadenaSalida(2);

      musicaConectada = false;
      if ($("musicaIncluir").checked) {
        if (!musicSrcNode && musicPreview) construirGraficoMusica();
        if (musicGainNode) {
          musicGainNode.connect(masterNode);
          musicaConectada = true;
        }
        // Bug corregido: antes la música solo sonaba si habías presionado
        // ▶ Música a mano; si solo la cargabas y dabas Grabar directo,
        // se conectaba al grafo pero nunca empezaba a reproducirse, así
        // que la grabación quedaba sin música. Ahora se auto-reproduce.
        if (musicPreview && musicPreview.paused) {
          musicPreview.play().catch(() => {});
          const btnM = $("btnMusica");
          if (btnM) btnM.textContent = "⏸ Música";
        }
      }

      chunks = [];
      rec = new MediaRecorder(dest.stream);
      rec.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
      rec.onstop = () => {
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        const dur = seg;
        limpiarSesion();
        setUIGrabacion("idle");
        mostrarPreview(blob, dur);
        estadoGrabacion("🎧 Escucha tu grabación y decide si publicarla.");
      };

      rec.start();
      seg = 0; pausado = false;
      iniciarTimer();
      setUIGrabacion("grabando");
      estadoGrabacion("Grabando sesión...");
    } catch (error) {
      console.error(error);
      limpiarSesion();
      setUIGrabacion("idle");
      estadoGrabacion(error.name === "NotAllowedError"
        ? "Permiso de micrófono denegado."
        : "Error al iniciar la sesión de grabación.", true);
    }
  }

  function pausarReanudar() {
    if (!rec) return;
    if (!pausado) {
      rec.pause();
      pausado = true;
      clearInterval(timerInt);
      $("btnPausa").textContent = "▶ Reanudar";
      estadoGrabacion("Grabación en pausa.");
    } else {
      rec.resume();
      pausado = false;
      iniciarTimer();
      $("btnPausa").textContent = "⏸ Pausa";
      estadoGrabacion("Grabando sesión...");
    }
  }

  // ======================================================
  // REVISIÓN PREVIA ANTES DE PUBLICAR
  // ======================================================

  function mostrarPreview(blob, dur) {
    if ($("postPublicar")) $("postPublicar").style.display = "none";
    pendingBlob = blob;
    pendingDur = dur;
    const bloque = $("previewPrincipal");
    const aud = $("previewAudio");
    if (!bloque || !aud) return;
    aud.src = URL.createObjectURL(blob);
    if ($("destacadoPreview")) $("destacadoPreview").checked = $("destacado").checked;
    bloque.style.display = "block";
    bloque.scrollIntoView({ behavior: "smooth", block: "center" });

    // Carga esta misma toma en las herramientas de recortar/mejorar/
    // guardar en la computadora (grabar-local.js).
    if (typeof window.P21_cargarTomaLocal === "function") {
      window.P21_cargarTomaLocal(blob);
    }
  }

  function ocultarPreview() {
    pendingBlob = null;
    pendingDur = 0;
    const bloque = $("previewPrincipal");
    const aud = $("previewAudio");
    if (aud) { aud.pause(); aud.removeAttribute("src"); aud.load(); }
    if (bloque) bloque.style.display = "none";

    if (typeof window.P21_descartarTomaLocal === "function") {
      window.P21_descartarTomaLocal();
    }
  }

  async function guardarPreview() {
    if (!pendingBlob) return;
    const blob = pendingBlob;
    const dur = pendingDur;
    ocultarPreview();
    estadoGrabacion("Subiendo y guardando episodio...");
    await subirAudio(blob, dur);
  }

  function descartarPreview() {
    ocultarPreview();
    estadoGrabacion("🗑 Grabación descartada. Puedes grabar de nuevo.");
  }

  // ======================================================
  // LIMPIEZA DE SESIÓN
  // ======================================================

  function limpiarSesion() {
    grabando = false;
    if (loc[1].stream) actualizarCadenaSalida(1);
    if (loc[2].stream) actualizarCadenaSalida(2);
    try { if (musicaConectada && musicGainNode && masterNode) musicGainNode.disconnect(masterNode); } catch (e) {}
    musicaConectada = false;

    // La música de fondo se auto-reproducía al grabar; ahora se
    // detiene sola al terminar la sesión (Detener y guardar).
    if (musicPreview && !musicPreview.paused) {
      musicPreview.pause();
      const btnM = $("btnMusica");
      if (btnM) btnM.textContent = "▶ Música";
    }

    if (timerInt) clearInterval(timerInt);
    anMaster = null;
    masterNode = null;
    const c = $("eqMaster");
    if (c) c.getContext("2d").clearRect(0, 0, c.width, c.height);
  }

  function setUIGrabacion(modo) {
    if (modo === "grabando") {
      $("btnGrabar").disabled = true;
      $("btnGrabar").classList.add("recording");
      $("btnPausa").disabled = false;
      $("btnDetener").disabled = false;
    } else {
      $("btnGrabar").disabled = false;
      $("btnGrabar").classList.remove("recording");
      $("btnPausa").disabled = true;
      $("btnPausa").textContent = "⏸ Pausa";
      $("btnDetener").disabled = true;
      $("timer").textContent = "00:00";
    }
  }

  function iniciarTimer() {
    clearInterval(timerInt);
    timerInt = setInterval(() => {
      seg++;
      const m = String(Math.floor(seg / 60)).padStart(2, "0");
      const s = String(seg % 60).padStart(2, "0");
      $("timer").textContent = `${m}:${s}`;
    }, 1000);
  }

  // ======================================================
  // COMPARTIR (Facebook) Y DESTACADO
  // ======================================================


  const ICONOS = {
    fb: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>',
    wa: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>',
    link: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 007.07 0l3-3a5 5 0 00-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 00-7.07 0l-3 3a5 5 0 007.07 7.07l1.5-1.5"/></svg>'
  };
  const TEXTO_COMPARTIR = "¡Estamos estrenando un nuevo capítulo! Escúchanos en Radio 21 y déjanos tu me gusta para continuar con este proyecto. 💛";

  function iconBtn(tipo, titulo, onclick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ibtn ibtn-" + tipo;
    b.title = titulo;
    b.setAttribute("aria-label", titulo);
    b.innerHTML = ICONOS[tipo];
    b.onclick = onclick;
    return b;
  }

  function compartirWhatsApp(item) {
    const texto = "🎙️ " + item.titulo + "\n" + TEXTO_COMPARTIR + "\n" + urlEpisodio(item.id);
    window.open("https://wa.me/?text=" + encodeURIComponent(texto), "_blank", "noopener");
  }

  function urlEpisodio(id) {
    return location.origin + "/api/ep?id=" + encodeURIComponent(id) + "&v=3";
  }

  function compartirFacebook(item) {
    const u = "https://www.facebook.com/sharer/sharer.php?u=" + encodeURIComponent(urlEpisodio(item.id));
    window.open(u, "_blank", "noopener,width=640,height=560");
  }

  async function copiarEnlaceEpisodio(item) {
    const url = urlEpisodio(item.id);
    try {
      await navigator.clipboard.writeText(url);
      estadoGrabacion("🔗 Enlace copiado: " + url);
    } catch (e) {
      prompt("Copia el enlace del episodio:", url);
    }
  }

  // Solo puede haber un episodio destacado a la vez
  async function quitarDestacados(exceptoId) {
    let q = db.from("audios").update({ destacado: false }).eq("destacado", true);
    if (exceptoId) q = q.neq("id", exceptoId);
    await q;
  }

  async function toggleDestacado(id) {
    const item = audios.find(a => a.id === id);
    if (!item) return;
    if (item.destacado) {
      await db.from("audios").update({ destacado: false }).eq("id", id);
    } else {
      await quitarDestacados(id);
      await db.from("audios").update({ destacado: true }).eq("id", id);
    }
    await cargarTodo();
  }

  // Panel que aparece justo después de publicar
  function mostrarPostPublicacion(ep) {
    const box = $("postPublicar");
    if (!box || !ep) return;
    box.style.display = "block";
    $("postPublicarTitulo").textContent = `✅ «${ep.titulo}» ya está publicado`;
    $("btnPostFacebook").innerHTML = ICONOS.fb;
    $("btnPostWhatsApp").innerHTML = ICONOS.wa;
    $("btnPostCopiar").innerHTML = ICONOS.link;
    $("btnPostFacebook").onclick = () => compartirFacebook(ep);
    $("btnPostWhatsApp").onclick = () => compartirWhatsApp(ep);
    $("btnPostCopiar").onclick = () => copiarEnlaceEpisodio(ep);
    const bd = $("btnPostDestacar");
    const pintar = () => { bd.textContent = ep.destacado ? "⭐ Es el destacado (quitar)" : "⭐ Destacar este episodio"; };
    pintar();
    bd.onclick = async () => {
      if (ep.destacado) {
        await db.from("audios").update({ destacado: false }).eq("id", ep.id);
        ep.destacado = false;
      } else {
        await quitarDestacados(ep.id);
        await db.from("audios").update({ destacado: true }).eq("id", ep.id);
        ep.destacado = true;
      }
      pintar();
      await cargarTodo();
    };
    box.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // ======================================================
  // GUARDAR EPISODIO (subida vía B2, no Supabase Storage)
  // ======================================================

  function leerCategoria(idSelect, idOtra) {
    const sel = $(idSelect);
    if (!sel) return "General";
    if (sel.value === "__otra__") {
      const otra = $(idOtra);
      return (otra && otra.value.trim()) || "General";
    }
    return sel.value || "General";
  }

  async function subirAudio(blob, duracionSeg) {
    try {
      const titulo = $("titulo").value.trim();
      const alumno = $("alumno").value.trim() || "Anónimo";
      const descripcion = $("descripcion").value.trim();
      const categoria = leerCategoria("categoria", "categoriaOtra");
      const temporada = $("temporada").value.trim() || "Temporada 1 - 2026";
      const destacado = $("destacado").checked;
      const archivoImg = $("imagen").files[0];

      const extension = extensionDesdeBlob(blob);
      const archivo = `${Date.now()}-${slug(titulo)}.${extension}`;

      let urlAudio;
      try {
        urlAudio = await subirArchivoB2(blob, archivo, "audios");
      } catch (e1) {
        estadoGrabacion("Error al subir audio: " + e1.message, true);
        return;
      }

      let urlImagen = "";
      if (archivoImg) {
        const nombreImg = `${Date.now()}-${slug(titulo)}.jpg`;
        try {
          urlImagen = await subirArchivoB2(await optimizarImagen(archivoImg), nombreImg, "portadas");
        } catch (eImg) {
          console.error("Error de portada:", eImg);
        }
      }

      if (destacado) await quitarDestacados(null);

      const { data: nuevo, error: err2 } = await db.from("audios").insert({
        titulo, alumno, descripcion, categoria, temporada, destacado,
        archivo, url: urlAudio, imagen: urlImagen,
        publicado: true, duracion: duracionSeg || 0
      }).select().single();

      if (err2) { estadoGrabacion("Error al guardar.", true); return; }

      estadoGrabacion("✅ Episodio guardado correctamente.");
      ["titulo", "alumno", "descripcion"].forEach(id => $(id).value = "");
      $("imagen").value = "";
      $("destacado").checked = false;
      if ($("destacadoPreview")) $("destacadoPreview").checked = false;

      await cargarTodo();
      mostrarPostPublicacion(nuevo);
    } catch (error) {
      console.error(error);
      estadoGrabacion("Error al guardar.", true);
    }
  }

  // ======================================================
  // TABLA / EDITAR / BORRAR
  // ======================================================

  async function cargarAudios() {
    if (!db) return;
    const { data, error } = await db.from("audios").select("*").order("creado_en", { ascending: false });
    if (error) { estadoGrabacion("Error al cargar: " + error.message, true); return; }
    audios = data || [];
    renderTabla();
  }

  const filtroEp = { q: "", estado: "todos", temporada: "todas" };
  const gruposAbiertos = new Set();
  let primeraVezEp = true;

  function renderTabla() {
    const cont = $("listaEpisodios");
    if (!cont) return;

    // llenar selector de temporadas
    const selT = $("epTemporada");
    const temporadas = [...new Set(audios.map(a => a.temporada || "Temporada 1 - 2026"))];
    if (selT) {
      const actual = filtroEp.temporada;
      selT.innerHTML = "";
      selT.appendChild(new Option("Todas las temporadas", "todas"));
      temporadas.forEach(t => selT.appendChild(new Option(t, t)));
      selT.value = temporadas.includes(actual) ? actual : "todas";
      filtroEp.temporada = selT.value;
    }

    const q = filtroEp.q.trim().toLowerCase();
    const lista = audios.filter(it => {
      const pub = it.publicado !== false;
      if (filtroEp.estado === "publicado" && !pub) return false;
      if (filtroEp.estado === "oculto" && pub) return false;
      const temp = it.temporada || "Temporada 1 - 2026";
      if (filtroEp.temporada !== "todas" && temp !== filtroEp.temporada) return false;
      if (q) {
        const texto = `${it.titulo} ${it.alumno || ""} ${it.categoria || ""}`.toLowerCase();
        if (!texto.includes(q)) return false;
      }
      return true;
    });

    if ($("epConteo")) $("epConteo").textContent = `${lista.length} de ${audios.length} episodios`;
    cont.innerHTML = "";
    if (!lista.length) {
      cont.appendChild(pSmall(audios.length ? "Ningún episodio coincide con el filtro." : "No hay episodios."));
      return;
    }

    // agrupar por temporada (en orden de aparición: lo más nuevo primero)
    const grupos = new Map();
    lista.forEach(it => {
      const t = it.temporada || "Temporada 1 - 2026";
      if (!grupos.has(t)) grupos.set(t, []);
      grupos.get(t).push(it);
    });
    if (primeraVezEp && grupos.size) { gruposAbiertos.add([...grupos.keys()][0]); primeraVezEp = false; }

    grupos.forEach((items, temp) => {
      const det = document.createElement("details");
      det.className = "ep-grupo";
      det.open = !!q || grupos.size === 1 || gruposAbiertos.has(temp);
      det.addEventListener("toggle", () => {
        if (det.open) gruposAbiertos.add(temp); else gruposAbiertos.delete(temp);
      });
      const sum = document.createElement("summary");
      sum.textContent = `🗓️ ${temp} · ${items.length}`;
      det.appendChild(sum);
      items.forEach(item => det.appendChild(filaEpisodio(item)));
      cont.appendChild(det);
    });
  }

  function filaEpisodio(item) {
    const publicado = item.publicado !== false;
    const fila = document.createElement("div");
    fila.className = "ep-fila" + (publicado ? "" : " oculto");

    const info = document.createElement("div");
    info.className = "ep-info";
    const t = document.createElement("div");
    t.className = "ep-titulo";
    t.textContent = (item.destacado ? "⭐ " : "") + item.titulo;
    const meta = document.createElement("div");
    meta.className = "ep-meta";
    const fecha = item.creado_en ? new Date(item.creado_en).toLocaleDateString("es-MX") : "";
    meta.textContent = [`👤 ${item.alumno || "Anónimo"}`, `🏷️ ${item.categoria || "General"}`, fecha && `📅 ${fecha}`]
      .filter(Boolean).join("  ·  ");
    info.appendChild(t);
    info.appendChild(meta);
    fila.appendChild(info);

    const badge = document.createElement("span");
    badge.className = "badge " + (publicado ? "badge-on" : "badge-off");
    badge.textContent = publicado ? "Publicado" : "Oculto";
    fila.appendChild(badge);

    const acc = document.createElement("div");
    acc.className = "ep-acciones";
    acc.appendChild(btnMini("▶ Escuchar", "btn-blue", () => reproducirUno(item.id)));
    acc.appendChild(btnMini("✏️ Datos", "btn-edit", () => abrirEditar(item.id)));
    if (typeof window.P21_abrirEditorEpisodio === "function") {
      acc.appendChild(btnMini("🎛️ Audio", "btn-edit", () => window.P21_abrirEditorEpisodio(item)));
    }
    const bd = btnMini(item.destacado ? "⭐" : "☆", item.destacado ? "btn-gold" : "btn-ghost", () => toggleDestacado(item.id));
    bd.title = item.destacado ? "Es el destacado (clic para quitar)" : "Destacar este episodio";
    acc.appendChild(bd);
    const ic = document.createElement("span");
    ic.className = "compartir-iconos";
    ic.appendChild(iconBtn("fb", "Compartir en Facebook", () => compartirFacebook(item)));
    ic.appendChild(iconBtn("wa", "Compartir en WhatsApp", () => compartirWhatsApp(item)));
    ic.appendChild(iconBtn("link", "Copiar enlace", () => copiarEnlaceEpisodio(item)));
    acc.appendChild(ic);
    const mas = document.createElement("details");
    mas.className = "ep-mas";
    const ms = document.createElement("summary");
    ms.textContent = "⋯";
    ms.title = "Más acciones";
    const menu = document.createElement("div");
    menu.className = "ep-menu";
    menu.appendChild(btnMini(publicado ? "🙈 Ocultar" : "👁 Publicar", publicado ? "btn-hide" : "btn-pub", () => togglePublicar(item.id)));
    menu.appendChild(btnMini("🗑 Borrar", "btn-del", () => borrarAudio(item.id)));
    mas.appendChild(ms);
    mas.appendChild(menu);
    acc.appendChild(mas);
    fila.appendChild(acc);
    return fila;
  }

  on("epBuscar", "input", () => { filtroEp.q = $("epBuscar").value; renderTabla(); });
  on("epEstado", "change", () => { filtroEp.estado = $("epEstado").value; renderTabla(); });
  on("epTemporada", "change", () => { filtroEp.temporada = $("epTemporada").value; renderTabla(); });
  document.addEventListener("click", ev => {
    document.querySelectorAll("details.ep-mas[open]").forEach(d => { if (!d.contains(ev.target)) d.open = false; });
  });

  function btnMini(texto, clase, onclick) {
    const b = document.createElement("button");
    b.textContent = texto;
    b.className = "btn btn-mini " + clase;
    b.onclick = onclick;
    return b;
  }

  const CATEGORIAS_FIJAS = ["General", "Noticias", "Entrevistas", "Cultura", "Deportes", "Ciencia"];

  function abrirEditar(id) {
    const item = audios.find(a => a.id === id);
    if (!item) return;
    $("editId").value = item.id;
    $("editTitulo").value = item.titulo;
    $("editAlumno").value = item.alumno || "";
    $("editDescripcion").value = item.descripcion || "";

    const cat = item.categoria || "General";
    const otra = $("editCategoriaOtra");
    if (CATEGORIAS_FIJAS.includes(cat)) {
      $("editCategoria").value = cat;
      if (otra) { otra.style.display = "none"; otra.value = ""; }
    } else {
      $("editCategoria").value = "__otra__";
      if (otra) { otra.style.display = "block"; otra.value = cat; }
    }

    $("editTemporada").value = item.temporada || "Temporada 1 - 2026";
    $("editModal").showModal();
  }

  async function guardarEdicion(event) {
    event.preventDefault();
    const id = $("editId").value;
    const titulo = $("editTitulo").value.trim();
    const alumno = $("editAlumno").value.trim() || "Anónimo";
    const descripcion = $("editDescripcion").value.trim();
    const categoria = leerCategoria("editCategoria", "editCategoriaOtra");
    const temporada = $("editTemporada").value.trim() || "Temporada 1 - 2026";
    const archivoImg = $("editImagen").files[0];

    if (!titulo) { alert("Título vacío."); return; }

    let urlImagen = undefined;
    if (archivoImg) {
      const nombreImg = `${Date.now()}-edit.jpg`;
      try {
        urlImagen = await subirArchivoB2(await optimizarImagen(archivoImg), nombreImg, "portadas");
      } catch (e) {
        console.error(e);
      }
    }

    const update = { titulo, alumno, descripcion, categoria, temporada };
    if (urlImagen) update.imagen = urlImagen;

    const { error } = await db.from("audios").update(update).eq("id", id);
    if (error) { alert("Error: " + error.message); return; }

    $("editModal").close();
    await cargarTodo();
  }

  async function togglePublicar(id) {
    const item = audios.find(a => a.id === id);
    if (!item) return;
    await db.from("audios").update({ publicado: !(item.publicado !== false) }).eq("id", id);
    await cargarTodo();
  }

  async function borrarAudio(id) {
    const item = audios.find(a => a.id === id);
    if (!item || !confirm(`¿Borrar "${item.titulo}"?`)) return;

    if (item.url && window.B2_WORKER_URL && item.url.startsWith(window.B2_WORKER_URL)) {
      await borrarArchivoB2(item.url);
    } else if (item.archivo) {
      // Archivo viejo, subido antes de la migración a B2
      await db.storage.from("audios").remove([item.archivo]);
    }

    await db.from("audios").delete().eq("id", id);
    detenerReproduccion();
    await cargarTodo();
  }

  // ======================================================
  // UTILIDADES
  // ======================================================

  function estadoGrabacion(t, err) {
    const el = $("estadoGrabacion");
    if (!el) return;
    el.textContent = t;
    el.classList.toggle("error", !!err);
  }

  function estadoReproduccion(t, err) {
    const el = $("estadoReproduccion");
    if (!el) return;
    el.textContent = t;
    el.classList.toggle("error", !!err);
  }

  function slug(t) {
    return t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "audio";
  }

  function extensionDesdeBlob(b) {
    if (!b || !b.type) return "webm";
    if (b.type.includes("mp4")) return "mp4";
    if (b.type.includes("ogg")) return "ogg";
    if (b.type.includes("mpeg")) return "mp3";
    return "webm";
  }

  function extDesdeNombre(n) {
    const m = n.match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toLowerCase() : "mp3";
  }
})();
