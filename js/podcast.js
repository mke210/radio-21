(function () {
  "use strict";

  const config = { url: window.SUPABASE_URL, key: window.SUPABASE_ANON_KEY };
  if (!window.supabase || !config.url || config.url.includes("PEGAR")) return;

  const db = window.supabase.createClient(config.url, config.key);

  let todosEpisodios = [];
  let categoriaActual = "Todas";
  let temporadaActual = "Todas";
  let busquedaActual = "";

  const episodiosDiv = document.getElementById("episodios");
  const destacadoSection = document.getElementById("destacadoSection");
  const destacadoContenido = document.getElementById("destacadoContenido");
  const contador = document.getElementById("contadorEpisodios");
  const inputBuscar = document.getElementById("buscar");
  const filtroTemporada = document.getElementById("filtroTemporada");
  const categoriasDiv = document.getElementById("categorias");

  // Orden preferido para las categorías fijas; cualquier categoría
  // escrita a mano (ej. "Terror") aparece después, en el orden en que
  // se encuentre.
  const CATEGORIAS_FIJAS = ["Noticias", "Entrevistas", "Cultura", "Deportes", "Ciencia", "General"];

  inputBuscar.addEventListener("input", e => {
    busquedaActual = e.target.value.toLowerCase();
    renderEpisodios();
  });

  filtroTemporada.addEventListener("change", e => {
    temporadaActual = e.target.value;
    renderEpisodios();
  });

  cargarEpisodios();

  async function cargarEpisodios() {
    episodiosDiv.innerHTML = "<p class='small'>Cargando episodios...</p>";

    const { data, error } = await db
      .from("audios")
      .select("*")
      .eq("publicado", true)
      .order("creado_en", { ascending: false });

    if (error) {
      episodiosDiv.innerHTML = "<p>Error al cargar.</p>";
      return;
    }

    todosEpisodios = data || [];

    // Llenar filtro de temporadas
    const temporadas = [...new Set(todosEpisodios.map(e => e.temporada || "Temporada 1 - 2026"))];
    filtroTemporada.innerHTML = '<option value="Todas">🗓️ Todas las temporadas</option>';
    temporadas.forEach(t => {
      filtroTemporada.innerHTML += `<option value="${t}">${t}</option>`;
    });

    actualizarBotonesCategoria();

    // Destacado
    const destacado = todosEpisodios.find(e => e.destacado);
    if (destacado) {
      destacadoSection.style.display = "block";
      destacadoContenido.innerHTML = "";
      destacadoContenido.appendChild(crearEpisodioCard(destacado));
    } else {
      destacadoSection.style.display = "none";
    }

    renderEpisodios();
    irAEpisodioCompartido();
  }

  // Si llegan desde un enlace compartido (podcast.html?ep=ID), se muestra
  // ese episodio resaltado.
  function irAEpisodioCompartido() {
    const id = new URLSearchParams(location.search).get("ep");
    if (!id) return;
    const ep = todosEpisodios.find(e => String(e.id) === id);
    if (!ep) return;
    // Quita filtros que pudieran ocultarlo
    categoriaActual = "Todas"; temporadaActual = "Todas"; busquedaActual = "";
    filtroTemporada.value = "Todas"; inputBuscar.value = "";
    actualizarBotonesCategoria();
    renderEpisodios();
    const card = episodiosDiv.querySelector(`[data-ep="${CSS.escape(String(ep.id))}"]`);
    if (card) {
      card.classList.add("episodio-compartido");
      setTimeout(() => card.scrollIntoView({ behavior: "smooth", block: "center" }), 300);
    }
  }

  function urlCompartir(ep) {
    return location.origin + "/api/ep?id=" + encodeURIComponent(ep.id);
  }

  function compartirFacebook(ep) {
    const u = "https://www.facebook.com/sharer/sharer.php?u=" + encodeURIComponent(urlCompartir(ep));
    window.open(u, "_blank", "noopener,width=640,height=560");
  }

  async function compartirOtro(ep, btn) {
    const url = urlCompartir(ep);
    if (navigator.share) {
      try { await navigator.share({ title: ep.titulo, text: "🎙️ " + ep.titulo + " — ¡Estamos estrenando un nuevo capítulo! Escúchanos en Radio 21 y déjanos tu me gusta para continuar con este proyecto.", url }); return; } catch (e) { return; }
    }
    try {
      await navigator.clipboard.writeText(url);
      const t = btn.textContent; btn.textContent = "✅ Enlace copiado";
      setTimeout(() => { btn.textContent = t; }, 1800);
    } catch (e) { prompt("Copia el enlace:", url); }
  }

  // Genera los botones de categoría a partir de lo que realmente hay en
  // los episodios — así una categoría escrita a mano en la cabina
  // (ej. "Terror" para Día de Muertos) también aparece como filtro aquí,
  // sin tener que tocar el HTML cada vez.
  function actualizarBotonesCategoria() {
    if (!categoriasDiv) return;

    const presentes = [...new Set(todosEpisodios.map(e => e.categoria || "General"))];
    const ordenadas = [
      ...CATEGORIAS_FIJAS.filter(c => presentes.includes(c)),
      ...presentes.filter(c => !CATEGORIAS_FIJAS.includes(c)).sort()
    ];

    // Si la categoría actualmente seleccionada ya no existe (por ejemplo,
    // se borró el único episodio de esa categoría), regresa a "Todas".
    if (categoriaActual !== "Todas" && !ordenadas.includes(categoriaActual)) {
      categoriaActual = "Todas";
    }

    categoriasDiv.innerHTML = '<button class="cat-btn" data-cat="Todas">Todas</button>';
    ordenadas.forEach(cat => {
      categoriasDiv.innerHTML += `<button class="cat-btn" data-cat="${cat}">${cat}</button>`;
    });

    categoriasDiv.querySelectorAll(".cat-btn").forEach(btn => {
      btn.classList.toggle("activo", btn.dataset.cat === categoriaActual);
      btn.addEventListener("click", () => {
        categoriasDiv.querySelectorAll(".cat-btn").forEach(b => b.classList.remove("activo"));
        btn.classList.add("activo");
        categoriaActual = btn.dataset.cat;
        renderEpisodios();
      });
    });
  }

  function renderEpisodios() {
    episodiosDiv.innerHTML = "";

    let filtrados = todosEpisodios;

    if (categoriaActual !== "Todas") {
      filtrados = filtrados.filter(e => (e.categoria || "General") === categoriaActual);
    }

    if (temporadaActual !== "Todas") {
      filtrados = filtrados.filter(e => (e.temporada || "Temporada 1 - 2026") === temporadaActual);
    }

    if (busquedaActual) {
      filtrados = filtrados.filter(e =>
        e.titulo.toLowerCase().includes(busquedaActual) ||
        (e.alumno || "").toLowerCase().includes(busquedaActual) ||
        (e.descripcion || "").toLowerCase().includes(busquedaActual)
      );
    }

    contador.textContent = `${filtrados.length} episodio${filtrados.length !== 1 ? "s" : ""}`;

    if (!filtrados.length) {
      episodiosDiv.innerHTML = "<p class='small'>No hay episodios que coincidan.</p>";
      return;
    }

    filtrados.forEach(ep => episodiosDiv.appendChild(crearEpisodioCard(ep)));
  }

  function crearEpisodioCard(ep) {
    const card = document.createElement("article");
    card.className = "episodio-card";
    card.dataset.ep = ep.id;

    const coverHTML = ep.imagen
      ? `<img src="${ep.imagen}" alt="${ep.titulo}" class="episodio-cover" loading="lazy" />`
      : `<div class="episodio-cover-placeholder">🎧</div>`;

    const dur = ep.duracion ? formatearDuracion(ep.duracion) : "--:--";
    const fecha = new Date(ep.creado_en).toLocaleDateString();
    const liked = localStorage.getItem(likeKey(ep.id));

    card.innerHTML = `
      ${coverHTML}
      <div class="episodio-body">
        <h3 class="episodio-titulo">${ep.titulo}</h3>
        <div class="episodio-meta">
          <span class="episodio-cat">${ep.categoria || "General"}</span>
          <span class="temporada-badge">🗓️ ${ep.temporada || "Temporada 1 - 2026"}</span>
        </div>
        <div class="episodio-meta">
          <span>⏱ ${dur}</span>
          <span>📅 ${fecha}</span>
          <span>🎤 ${ep.alumno || "Anónimo"}</span>
        </div>
        <div class="episodio-meta">
          <span>▶ ${ep.reproducciones || 0} plays</span>
        </div>
        ${ep.descripcion ? `<p class="episodio-desc">${ep.descripcion}</p>` : ""}
        <div class="episodio-acciones">
          <button class="btn-like ${liked ? "liked" : ""}" data-id="${ep.id}">
            ❤ ${ep.likes || 0}
          </button>
          <button class="btn-share btn-fb" type="button">📘 Compartir en Facebook</button>
          <button class="btn-share btn-otro" type="button">🔗 Compartir / copiar enlace</button>
        </div>
        <audio class="episodio-audio" controls preload="none" controlslist="nodownload" data-id="${ep.id}">
          <source src="${ep.url}" />
        </audio>
      </div>
    `;

    const audio = card.querySelector("audio");
    audio.addEventListener("play", () => incrementarReproduccion(ep.id), { once: true });

    const btnLike = card.querySelector(".btn-like");
    btnLike.addEventListener("click", () => toggleLike(ep, btnLike));
    card.querySelector(".btn-fb").addEventListener("click", () => compartirFacebook(ep));
    const bo = card.querySelector(".btn-otro");
    bo.addEventListener("click", () => compartirOtro(ep, bo));

    return card;
  }

  async function toggleLike(ep, btn) {
    const liked = localStorage.getItem(likeKey(ep.id));
    const delta = liked ? -1 : 1;
    const nuevo = Math.max(0, (ep.likes || 0) + delta);

    const { error } = await db.from("audios").update({ likes: nuevo }).eq("id", ep.id);
    if (error) return;

    if (liked) localStorage.removeItem(likeKey(ep.id));
    else localStorage.setItem(likeKey(ep.id), "1");

    ep.likes = nuevo;
    btn.classList.toggle("liked", !liked);
    btn.innerHTML = `❤ ${nuevo}`;
  }

  function incrementarReproduccion(id) {
    const ep = todosEpisodios.find(e => e.id === id);
    if (!ep) return;
    const nuevo = (ep.reproducciones || 0) + 1;
    ep.reproducciones = nuevo;
    db.from("audios").update({ reproducciones: nuevo }).eq("id", id);
  }

  function likeKey(id) {
    return "p21_like_" + id;
  }

  function formatearDuracion(seg) {
    const m = Math.floor(seg / 60);
    const s = seg % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  }
})();
