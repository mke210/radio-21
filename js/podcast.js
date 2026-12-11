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


  const ICONOS = {
    fb: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>',
    wa: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>',
    link: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 007.07 0l3-3a5 5 0 00-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 00-7.07 0l-3 3a5 5 0 007.07 7.07l1.5-1.5"/></svg>'
  };
  const TEXTO_COMPARTIR = "¡Estamos estrenando un nuevo capítulo! Escúchanos en Radio 21 y déjanos tu me gusta para continuar con este proyecto. 💛";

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
    return location.origin + "/api/ep?id=" + encodeURIComponent(ep.id) + "&v=2";
  }

  function compartirFacebook(ep) {
    const u = "https://www.facebook.com/sharer/sharer.php?u=" + encodeURIComponent(urlCompartir(ep));
    window.open(u, "_blank", "noopener,width=640,height=560");
  }

  function compartirWhatsApp(ep) {
    const texto = "🎙️ " + ep.titulo + "\n" + TEXTO_COMPARTIR + "\n" + urlCompartir(ep);
    window.open("https://wa.me/?text=" + encodeURIComponent(texto), "_blank", "noopener");
  }

  async function compartirOtro(ep, btn) {
    const url = urlCompartir(ep);
    try {
      await navigator.clipboard.writeText(url);
      btn.classList.add("copiado");
      btn.title = "¡Enlace copiado!";
      setTimeout(() => { btn.classList.remove("copiado"); btn.title = "Copiar enlace"; }, 1800);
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
          <span class="compartir-iconos">
            <button class="ibtn ibtn-fb btn-fb" type="button" title="Compartir en Facebook" aria-label="Compartir en Facebook">${ICONOS.fb}</button>
            <button class="ibtn ibtn-wa btn-wa" type="button" title="Compartir en WhatsApp" aria-label="Compartir en WhatsApp">${ICONOS.wa}</button>
            <button class="ibtn ibtn-link btn-otro" type="button" title="Copiar enlace" aria-label="Copiar enlace">${ICONOS.link}</button>
          </span>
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
    card.querySelector(".btn-wa").addEventListener("click", () => compartirWhatsApp(ep));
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
