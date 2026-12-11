// ============================================================
// PODCAST 21 · Enlace compartible por episodio
// Ruta: /api/ep?id=<id del episodio>
// - Para Facebook / WhatsApp / etc. devuelve una página con la
//   portada, el título y el texto del episodio (Open Graph).
// - Para una persona real redirige a podcast.html?ep=<id>.
// ============================================================

const SUPABASE_URL = process.env.SUPABASE_URL || "https://kcynhfufhrkbuleapfro.supabase.co";
// La anon key es pública (la misma de js/config.js); solo permite leer lo que tus políticas RLS permiten.
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtjeW5oZnVmaHJrYnVsZWFwZnJvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU5NzA3MjEsImV4cCI6MjEwMTU0NjcyMX0.49_qsBBjorhYMqovo2OBTRZ9BB_Wl-OdFS-MEjBJSOs";

const BOTS = /facebookexternalhit|facebot|whatsapp|twitterbot|telegrambot|linkedinbot|slackbot|discordbot|pinterest|skypeuripreview|bot|crawler|spider/i;

const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

module.exports = async (req, res) => {
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const origin = `https://${host}`;
  const id = String((req.query && req.query.id) || "");

  if (!/^[\w-]{1,64}$/.test(id)) {
    res.statusCode = 302; res.setHeader("Location", `${origin}/podcast.html`); return res.end();
  }

  const destino = `${origin}/podcast.html?ep=${encodeURIComponent(id)}`;
  const ua = req.headers["user-agent"] || "";

  // Personas: directo a la página
  const depurar = !!(req.query && req.query.debug);
  if (!depurar && !BOTS.test(ua)) {
    res.statusCode = 302; res.setHeader("Location", destino); return res.end();
  }

  // Buscar el episodio (solo si está publicado)
  let ep = null;
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/audios?id=eq.${encodeURIComponent(id)}&publicado=eq.true` +
      `&select=titulo,alumno,descripcion,categoria,temporada,imagen&limit=1`,
      { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` } }
    );
    const rows = await r.json();
    ep = Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch (e) { /* se usa el texto genérico */ }

  const titulo = ep ? `🎙️ ${ep.titulo}` : "🎙️ Podcast 21 · Secundaria 21 de Noviembre";
  const resto = ep
    ? [ep.descripcion, `🎤 ${ep.alumno || "Anónimo"}`, ep.categoria && `🏷️ ${ep.categoria}`].filter(Boolean).join(" · ")
    : "Voces de los alumnos de la Secundaria 21 de Noviembre.";
  const descripcion =
    "¡Estamos estrenando un nuevo capítulo! Escúchanos en Radio 21 y déjanos tu me gusta para continuar con este proyecto. 💛 " + resto;
  // La portada se sirve por /api/img para que siempre tenga un tipo de imagen válido
// El "h" cambia cuando cambias la portada, así Facebook no reutiliza una imagen vieja.
  const hash = s => { let n = 0; for (const c of String(s)) n = (n * 31 + c.charCodeAt(0)) >>> 0; return n.toString(36); };
  const imagen = (ep && ep.imagen) ? `${origin}/api/img?id=${encodeURIComponent(id)}&h=${hash(ep.imagen)}` : `${origin}/img/logo-podcast21.png`;
  const v = String((req.query && req.query.v) || "").replace(/[^\w-]/g, "").slice(0, 12);
  const urlPropia = `${origin}/api/ep?id=${encodeURIComponent(id)}` + (v ? `&v=${v}` : "");

  const html = `<!DOCTYPE html>
<html lang="es"><head>
<meta charset="utf-8" />
<title>${esc(titulo)}</title>
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Radio 21 · Podcast 21" />
<meta property="og:locale" content="es_MX" />
<meta property="og:title" content="${esc(titulo)}" />
<meta property="og:description" content="${esc(descripcion)}" />
<meta property="og:image" content="${esc(imagen)}" />
<meta property="og:image:secure_url" content="${esc(imagen)}" />
<meta property="og:image:alt" content="${esc(ep ? ep.titulo : "Podcast 21")}" />
<meta property="og:url" content="${esc(urlPropia)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(titulo)}" />
<meta name="twitter:description" content="${esc(descripcion)}" />
<meta name="twitter:image" content="${esc(imagen)}" />
</head><body><a href="${esc(destino)}">Escuchar el episodio</a>
${depurar ? "" : `<script>location.replace(${JSON.stringify(destino).replace(/</g, "\\u003c")});</script>`}
</body></html>`;

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=120");
  res.end(html);
};
