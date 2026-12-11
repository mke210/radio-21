// ============================================================
// PODCAST 21 · Portada del episodio para redes sociales
// Ruta: /api/img?id=<id del episodio>
// Entrega la imagen del episodio con un tipo de archivo válido
// (Facebook/WhatsApp rechazan imágenes con tipo incorrecto).
// ============================================================

const SUPABASE_URL = process.env.SUPABASE_URL || "https://kcynhfufhrkbuleapfro.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtjeW5oZnVmaHJrYnVsZWFwZnJvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU5NzA3MjEsImV4cCI6MjEwMTU0NjcyMX0.49_qsBBjorhYMqovo2OBTRZ9BB_Wl-OdFS-MEjBJSOs";

function tipoPorBytes(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57) return "image/webp";
  return null;
}

module.exports = async (req, res) => {
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const logo = `https://${host}/img/logo-podcast21.png`;
  const id = String((req.query && req.query.id) || "");
  const depurar = !!(req.query && req.query.debug);
  const volverLogo = (motivo) => {
    if (depurar) { res.statusCode = 200; res.setHeader("Content-Type", "text/plain; charset=utf-8"); return res.end("Se usaría el logo. Motivo: " + motivo); }
    res.statusCode = 302; res.setHeader("Location", logo); res.end();
  };

  if (!/^[\w-]{1,64}$/.test(id)) return volverLogo("id no válido");

  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/audios?id=eq.${encodeURIComponent(id)}&publicado=eq.true&select=imagen&limit=1`,
      { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` } }
    );
    const rows = await r.json();
    const url = Array.isArray(rows) && rows[0] && rows[0].imagen;
    if (!url) return volverLogo("el episodio no tiene portada o no está publicado");

    const img = await fetch(url);
    if (!img.ok) return volverLogo("la portada no se pudo descargar (" + img.status + ") desde " + url);
    const buf = Buffer.from(await img.arrayBuffer());
    const tipo = tipoPorBytes(buf);
    if (!tipo) return volverLogo("el archivo no es JPG/PNG/GIF/WEBP válido (" + buf.length + " bytes)");

    // Vercel limita la respuesta a ~4.5 MB: si es más grande, se usa el original
    if (buf.length > 4 * 1024 * 1024) { res.statusCode = 302; res.setHeader("Location", url); return res.end(); }

    res.statusCode = 200;
    res.setHeader("Content-Type", tipo);
    res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
    res.end(buf);
  } catch (e) {
    volverLogo("error: " + (e && e.message));
  }
};
