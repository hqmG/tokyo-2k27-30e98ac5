// Läser planen från Google Sheets (fliken "Plan"). Enda datakällan: om bladet inte går att läsa visas ett felmeddelande.
// Kolumnerna matchas på rubrikraden i bladet, så kolumner kan flyttas eller läggas till utan att koden ändras.
(() => {
  const { id: SHEET_ID, name: SHEET_NAME, areas: AREAS_NAME } = window.CONFIG.sheet;   // från config.js
  const TIMEOUT_MS = 30000;
  const CALLBACK = '__onPlanData';

  const pad = n => String(n).padStart(2, '0');
  // Länkkolumner (sources) innehåller länkar avgränsade med mellanslag eller radbrytning
  const linkList = s => String(s || '').split(/\s+/).filter(Boolean);
  // Tal kan komma som text med decimalkomma (svensk locale), t.ex. "55,612013"
  // Saknade kolumner ger undefined i stället för fel, så att bladet kan sakna kolumner som en kategori inte använder
  const num = s => {
    if (s == null || s === '') return undefined;
    const n = Number(String(s).replace(',', '.'));
    return Number.isFinite(n) ? n : undefined;
  };

  // Google returnerar datum och klockslag som "Date(...)". Här görs de om till text.
  function cellText(cell) {
    const v = cell?.v;
    if (v == null) return '';
    if (typeof v === 'string' && v.startsWith('Date(')) {
      const n = v.match(/-?\d+/g).map(Number);
      return n[0] === 1899 ? `${pad(n[3])}:${pad(n[4])}` : `${n[0]}-${pad(n[1] + 1)}-${pad(n[2])}`;   // klockslag eller datum
    }
    return String(v);
  }

  // Rubrikerna kommer antingen som kolumnetiketter eller som en rad som börjar med "id"
  function headerOf(table) {
    const labels = table.cols.map(c => String(c.label ?? '').trim());
    if (labels.includes('id')) return labels;
    const row = table.rows.find(r => r.c?.[0]?.v === 'id');
    if (!row) throw new Error('rubrikraden saknas');
    return row.c.map(cell => String(cell?.v ?? '').trim());
  }

  // Bladets rader som objekt med rubrikerna som nycklar. Rubrikraden och rader utan id hoppas över.
  function recordsOf(table) {
    const header = headerOf(table);
    return table.rows.filter(r => r.c?.[0]?.v && r.c[0].v !== 'id')
      .map(r => Object.fromEntries(header.map((name, i) => [name, cellText(r.c[i])])));
  }

  // Gör om en rad i Plan till det format som index.js använder
  function toItem(f) {
    const lat = num(f.latitude), lng = num(f.longitude);
    const item = {
      id: f.id, typ: f.type, namn: f.name, status: f.status, dag: f.date,
      starttid: f.time, sluttid: f.end_time,
      utc: num(f.utc_offset) ?? 0, slututc: num(f.end_utc_offset) ?? 0,
      stad: f.city, summary: f.summary, adress: f.address,
      rating: num(f.rating), ratingCount: num(f.rating_count), pris: f.price,
      oppettider: f.opening_hours, description: f.description, review: f.review, anteckn: f.notes, googleUrl: f.google_url, bookingUrl: f.booking_url, sources: linkList(f.sources)
    };
    if (f.end_date) item.slutdag = f.end_date;
    // Transport: latitude/longitude är avreseplatsen, to_latitude/to_longitude ankomstplatsen.
    // Övriga objekt har en enda plats.
    if (f.from_code) item.fran = { kod: f.from_code, lat, lng };
    else if (lat != null && lng != null) item.plats = { lat, lng };
    if (f.to_code) item.till = { kod: f.to_code, lat: num(f.to_latitude), lng: num(f.to_longitude) };
    return item;
  }

  const gvizUrl = (sheet, callback) =>
    `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=responseHandler:${callback}&sheet=${encodeURIComponent(sheet)}`;

  function loadScript(src, onError) {
    const s = document.createElement('script');
    s.src = src;
    if (onError) s.onerror = onError;
    document.head.appendChild(s);
  }

  // Tre animerade prickar under rubriken medan planen laddas (stilen finns i index.html)
  const loader = document.createElement('div');
  loader.className = 'plan-loader';
  loader.setAttribute('role', 'status');
  loader.setAttribute('aria-label', 'Laddar planen');
  loader.innerHTML = '<span></span><span></span><span></span>';
  document.querySelector('.header').after(loader);

  let loaded = false;
  let errorEl = null;

  // Felmeddelande vid timeout eller fel. Om planen ändå kommer senare tas meddelandet bort.
  function fail(reason) {
    if (loaded || errorEl) return;
    loader.remove();
    errorEl = document.createElement('p');
    errorEl.className = 'plan-error';
    errorEl.textContent = `Planen kunde inte laddas från Google Sheets (${reason}).`;
    document.body.prepend(errorEl);
  }

  const timer = setTimeout(() => fail(`timeout efter ${TIMEOUT_MS / 1000} s`), TIMEOUT_MS);

  window[CALLBACK] = response => {
    if (loaded) return;
    clearTimeout(timer);
    try {
      window.PLAN_ITEMS = recordsOf(response.table).map(toItem);
    } catch (e) {
      fail(`kunde inte tolka svaret: ${e.message}`);
      return;
    }
    loaded = true;
    loader.remove();
    errorEl?.remove();
    loadScript('index.js');
  };

  // Områdesinformation (fliken Areas) läses för sig. Om den inte kan läsas fungerar resten av appen som vanligt.
  if (AREAS_NAME) {
    window.__onAreasData = response => {
      try {
        window.AREA_INFO = Object.fromEntries(recordsOf(response.table).map(f => [f.id, { ...f, sources: linkList(f.sources) }]));
      } catch (e) {
        console.warn('Fliken Areas kunde inte tolkas:', e.message);
        window.AREA_INFO = {};
      }
      document.dispatchEvent(new Event('areas-loaded'));
    };
    loadScript(gvizUrl(AREAS_NAME, '__onAreasData'), () => console.warn('Fliken Areas kunde inte laddas'));
  }

  // Planen hämtas med upp till tre försök. Google svarar ibland tillfälligt med fel (till exempel strax efter att bladet ändrats),
  // så ett misslyckat försök görs om efter en kort paus. Tidsstämpeln i adressen gör att webbläsaren inte återanvänder ett cachat felsvar.
  const MAX_ATTEMPTS = 3;
  function loadPlan(attempt = 1) {
    loadScript(`${gvizUrl(SHEET_NAME, CALLBACK)}&t=${Date.now()}`, () => {
      if (loaded) return;
      if (attempt < MAX_ATTEMPTS) {
        setTimeout(() => loadPlan(attempt + 1), 1500 * attempt);
      } else {
        clearTimeout(timer);
        fail(`skriptet kunde inte laddas efter ${MAX_ATTEMPTS} försök`);
      }
    });
  }
  loadPlan();
})();
