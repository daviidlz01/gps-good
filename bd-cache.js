/* Caché local de `servicios` (IndexedDB): la primera vez baja todo,
   después solo las filas nuevas o modificadas (columna updated_at). */
(function () {
  const COLS = 'id,servic,calle,num_domic,nombres,tarifa,lat,long,ruta,folio,seta,updated_at';
  const PAGE = 1000, BASE = '2000-01-01T00:00:00Z';

  function idb(mode, fn) {
    return new Promise((ok, fail) => {
      const open = indexedDB.open('bd-servicios', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('kv');
      open.onerror = () => fail(open.error);
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction('kv', mode);
        const req = fn(tx.objectStore('kv'));
        tx.oncomplete = () => { db.close(); ok(req.result); };
        tx.onerror = tx.onabort = () => { db.close(); fail(tx.error); };
      };
    });
  }

  async function page(query) {
    const { data, error } = await query;
    if (error) throw error;
    return data;
  }

  async function full(sb, progress) {
    const { count, error } = await sb.from('servicios').select('id', { count: 'exact', head: true });
    if (error) throw error;
    let rows = [];
    for (let from = 0; from < count; from += PAGE * 6) {
      const lotes = [];
      for (let f = from; f < Math.min(count, from + PAGE * 6); f += PAGE)
        lotes.push(page(sb.from('servicios').select(COLS).order('id').range(f, f + PAGE - 1)));
      (await Promise.all(lotes)).forEach(d => { rows = rows.concat(d); });
      progress(rows.length, count);
    }
    return rows;
  }

  async function load(sb, progress) {
    let saved = null;
    try { saved = await idb('readonly', s => s.get('servicios')); } catch (e) { console.warn(e); }
    let rows, changed = true;

    if (saved) {
      try {
        // 10 min de margen por escrituras en curso, sin volver a pedir las filas originales
        const since = new Date(Math.max(Date.parse(saved.cursor) - 600000, Date.parse(BASE) + 1000)).toISOString();
        const map = new Map(saved.rows.map(r => [r.id, r]));
        changed = false;
        for (let from = 0; ; from += PAGE) {
          const d = await page(sb.from('servicios').select(COLS).gt('updated_at', since)
            .order('updated_at').order('id').range(from, from + PAGE - 1));
          d.forEach(r => {
            if (map.get(r.id)?.updated_at !== r.updated_at) { map.set(r.id, r); changed = true; }
          });
          if (d.length < PAGE) break;
        }
        rows = [...map.values()];
        // Si se borraron filas en el servidor, se baja todo de nuevo
        const { count, error } = await sb.from('servicios').select('id', { count: 'exact', head: true });
        if (!error && count < rows.length) { rows = await full(sb, progress); changed = true; }
      } catch (e) {
        console.warn('Sin sincronizar, uso la copia local', e);
        return saved.rows;
      }
    } else {
      rows = await full(sb, progress);
    }

    if (changed && rows.length) {
      const cursor = rows.reduce((m, r) => Date.parse(r.updated_at) > Date.parse(m) ? r.updated_at : m, BASE);
      try { await idb('readwrite', s => s.put({ rows, cursor }, 'servicios')); } catch (e) { console.warn(e); }
    }
    return rows;
  }

  const toMap = rows => Object.fromEntries(rows.map(r => [String(r.servic), r]));
  let running = null;

  if (typeof window.loadBDFromSupabase === 'function') {          // escritorio
    window.loadBDFromSupabase = function () {
      return running || (running = (async () => {
        try {
          const { data: { session } } = await sbClient.auth.getSession();
          if (!session) return;                                   // no bajar nada antes del login
          setBDStatus(false, 0, 'Cargando...');
          const rows = await load(sbClient, (n, t) => setBDStatus(false, n, `Cargando... ${n} / ${t}`));
          bdMap = toMap(rows);
          buildRutaIndex();
          setBDStatus(rows.length > 0, rows.length);
        } catch (e) {
          console.error(e); setBDStatus(false, 0, 'Error de conexión');
        } finally { running = null; }
      })());
    };
    const original = window.afterLogin;
    window.afterLogin = async function (user) {
      await original(user);
      await loadBDFromSupabase();
      if (incRows.length) applyCol();
    };
  } else if (typeof window.loadBD === 'function') {               // celular
    window.loadBD = async function () {
      try {
        const rows = await load(sb, (n, t) => setLoading(`Cargando... ${n} / ${t}`));
        bdMap = toMap(rows);
        buildRutaIndex();
        document.getElementById('bd-badge').textContent = rows.length.toLocaleString() + ' servicios';
      } catch (e) {
        console.error(e); document.getElementById('bd-badge').textContent = 'Error de conexión';
      }
    };
  }
})();
