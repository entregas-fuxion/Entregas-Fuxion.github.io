/* Lógica del panel, sin DOM: leer filas, reconocer columnas, clasificar estados, unir cargas y cruzar.
   Se usa igual en la página y en Node (require('./core.js')).
   Guardado (db):
     config/main            {couriers:[{id,name,plazo}], estados:{textoNormalizado:estado}, alias:{textoNormalizado:courierId}, cols:{fuente:{campo:encabezado}}}
     datos/<fuente>-<NN>    {src, gz:base64(gzip(JSON de {clave:fila}))}  fuente = planta|c1|c2|c3|c4, NN = hash de la clave (32 bloques; 64 en planta y c1)
       fila planta  {p:pedido, g:[guías], c:courierId, cl:cliente, ds:destino, f:fecha de salida}
       fila courier {g:guía, p:pedido, e:estado tal como llega, f:fecha, d:detalle, h:[[fecha,estado,motivo?]...],
                     y si el archivo los trae: cl, ds, s:fecha en que el courier lo recogió, v:[[día,motivo]...] visitas fallidas, o:días en ruta, m:motorizado}
     cargas/<id>            {src, file, at, total, nuevos, cambiados, iguales, sinId}
     notas/<clave pedido>   {t:texto, at}
     verif/<clave guía>     {r:entregado|devuelto|anulado, f:fecha o '', at}  lo que averiguó la persona; vale mientras el courier no cierre la guía */
const Core = (() => {
  const SHARDS = { planta: 64, c1: 64 },  COURIERS = ['c1', 'c2', 'c3', 'c4'];
  const ESTADOS = {
    entregado: 'Entregado', ruta: 'En ruta', courier: 'En almacén del courier', incidencia: 'Incidencia',
    devuelto: 'Devuelto', anulado: 'Anulado', sinreporte: 'Sin reporte', sinarchivo: 'Esperando reporte del courier', sinclas: 'Por clasificar'
  };
  const CONFIG = {
    couriers: COURIERS.map((id, i) => ({ id, name: ['URBANO', 'SCHARFF', 'H&R', 'SERGIO'][i], plazo: 3 })),
    estados: {}, alias: {}, cols: {}
  };
  const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const clave = s => String(s ?? '').normalize('NFD').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=.)/, '');
  const texto = v => v == null ? '' : typeof v === 'number' ? (Number.isInteger(v) ? v.toFixed(0) : String(v)) : String(v).replace(/\s+/g, ' ').trim();
  const shard = (k, src) => { let h = 7; for (const c of k) h = (h * 31 + c.charCodeAt(0)) >>> 0; return String(h % (SHARDS[src] || 32)).padStart(2, '0'); };

  /* ---------- fechas: se guardan como AAAA-MM-DD o AAAA-MM-DDTHH:MM, hora local ---------- */
  const p2 = n => String(n).padStart(2, '0');
  const armar = (y, m, d, H, M) => {
    if (y < 100) y += 2000;
    const t = new Date(Date.UTC(y, m - 1, d));
    if (y < 2000 || y > 2100 || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return '';
    return `${y}-${p2(m)}-${p2(d)}` + (H == null ? '' : `T${p2(H)}:${p2(M)}`);
  };
  const MES = { ene: 1, jan: 1, feb: 2, mar: 3, abr: 4, apr: 4, may: 5, jun: 6, jul: 7, ago: 8, aug: 8, set: 9, sep: 9, oct: 10, nov: 11, dic: 12, dec: 12 };
  const hora = s => {
    const m = /(\d{1,2}):(\d{2})(?::\d{2})?(?:\.\d+)?\s*([ap])?/i.exec(s);
    if (!m) return [];
    let H = +m[1]; const ap = (m[3] || '').toLowerCase();
    if (ap === 'p' && H < 12) H += 12; if (ap === 'a' && H === 12) H = 0;
    return H < 24 && +m[2] < 60 ? [H, +m[2]] : [];
  };
  function fecha(v, mesPrimero) {
    if (v == null || v === '') return '';
    if (typeof v === 'number' || /^\d{5}(\.\d+)?$/.test(v)) {
      const n = +v; if (n < 36526 || n > 73415) return '';
      const t = new Date(Math.round((n - 25569) * 1440) * 60000);
      return armar(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), ...(n % 1 ? [t.getUTCHours(), t.getUTCMinutes()] : []));
    }
    const s = String(v).trim(); let m;
    if (m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(.*)$/.exec(s)) return armar(+m[1], +m[2], +m[3], ...hora(m[4]));
    if (m = /^(\d{4})(\d{2})(\d{2})$/.exec(s)) return armar(+m[1], +m[2], +m[3]);
    if (m = /^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4}|\d{2})(?!\d)(.*)$/.exec(s))
      return mesPrimero ? armar(+m[3], +m[1], +m[2], ...hora(m[4])) : armar(+m[3], +m[2], +m[1], ...hora(m[4]));
    if (m = /^(\d{1,2})[-\/. ]+(?:de )?([a-z]{3})[a-z]*\.?[-\/. ]+(?:de[l]? )?(\d{4}|\d{2})(?!\d)(.*)$/i.exec(s)) return armar(+m[3], MES[m[2].toLowerCase()] || 0, +m[1], ...hora(m[4]));
    return '';
  }
  /* Perú usa día/mes; solo se lee mes/día si la columna lo demuestra (segundo número > 12 y ningún primero > 12). */
  const esMesPrimero = vals => {
    let a = 0, b = 0;
    for (const v of vals) { const m = /^(\d{1,2})[-\/.](\d{1,2})[-\/.]\d{2,4}/.exec(String(v ?? '').trim()); if (m) { if (+m[1] > 12) a++; if (+m[2] > 12) b++; } }
    return b > 0 && a === 0;
  };
  const dias = (a, b) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 864e5);
  const hoy = (t = new Date()) => `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}`;

  /* ---------- columnas ---------- */
  const NOID = /fecha|hora|estado|status|cantidad|total|monto|tipo|bulto|peso|cliente$/;
  const GUIA = [/^(n |nro |num |numero |no |cod |codigo )?(de )?(guia|tracking|rastreo)/, /guia|tracking|rastreo|remito|awb|etiqueta|^gre?$/];
  const PEDIDO = [/^(n |nro |num |numero |no |cod |codigo |id )?(de )?pedido$/, /pedido/, /orden|^order|^oc$|^os$/, /referencia|^ref/, /factura|boleta|documento/];
  const CAMPOS = {
    planta: [
      { id: 'pedido', t: 'N.º de pedido', req: 1, re: PEDIDO, no: NOID },
      { id: 'guia', t: 'Guía o tracking', re: GUIA, no: NOID },
      { id: 'courier', t: 'Courier', re: [/courier/, /transportista|operador|empresa (de )?transporte|agencia/], no: /guia|tracking|fecha|estado|status/ },
      { id: 'fecha', t: 'Fecha de salida', re: [/fecha.*(salida|despacho|envio|picking|picado)/, /salida|despacho|picado/, /fecha/], no: /entrega|estimad|promes/ },
      { id: 'cliente', t: 'Cliente', re: [/^(nombre )?(del? )?cliente$/, /destinatario|consignatario|razon social/, /cliente|nombre/], no: /cod|dni|ruc|telef|direcc|correo|mail|id|fecha|courier|producto|articulo/ },
      { id: 'destino', t: 'Destino', re: [/distrito/, /destino|ciudad|provincia|departamento|zona/, /direccion/], no: /cod|ubigeo|fecha|origen/ }
    ],
    courier: [
      { id: 'guia', t: 'Guía o tracking', re: GUIA, no: NOID },
      { id: 'pedido', t: 'N.º de pedido', re: PEDIDO, no: NOID },
      { id: 'estado', t: 'Estado', req: 1, re: [/^(ultimo |utlimo )?(estado|status|estatus|situacion)/, /estado|status|estatus|situacion/], no: /fecha|hora|cod/ },
      { id: 'fecha', t: 'Fecha del estado', re: [/fecha.*(estado|status|evento|ultim|actualiz|gestion|visita)/, /fecha.*entrega/, /ultim.*(actualiz|movim)/, /fecha/], no: /estimad|promes|compromis|programad|limite/ },
      { id: 'detalle', t: 'Motivo u observación', re: [/motivo/, /observacion|comentario|detalle|incidencia|descripcion/], no: /producto|articulo|cod/ }
    ]
  };
  const campos = src => CAMPOS[src === 'planta' ? 'planta' : 'courier'];
  function mapear(src, heads, guardado = {}) {
    const hs = heads.map(norm), usado = new Set(), out = {};
    for (const f of campos(src)) { const i = guardado[f.id] ? hs.indexOf(guardado[f.id]) : -1; if (i >= 0 && !usado.has(i)) { out[f.id] = i; usado.add(i); } }
    for (const f of campos(src)) {
      if (f.id in out) continue;
      if (guardado[f.id] === '') { out[f.id] = -1; continue; } // la persona la dejó vacía antes
      out[f.id] = -1;
      for (const re of f.re) { const i = hs.findIndex((h, i) => h && !usado.has(i) && re.test(h) && !f.no.test(h)); if (i >= 0) { out[f.id] = i; usado.add(i); break; } }
    }
    return out;
  }
  function filaEncabezado(src, aoa) {
    let mejor = 0, pts = -1;
    aoa.slice(0, 25).forEach((r, i) => {
      const m = mapear(src, (r || []).map(texto)), n = Object.values(m).filter(x => x >= 0).length;
      const p = n * 10 + Math.min(9, (r || []).filter(c => typeof c === 'string' && c.trim()).length);
      if (n && p > pts) { pts = p; mejor = i; }
    });
    return mejor;
  }

  /* ---------- estados ---------- */
  const REGLAS = [
    ['sinclas', /^guia sin fechas de movimiento$/],
    ['ruta', /^recogido por el motorizado$/],
    ['incidencia', /por devolver|^incidencia/],
    ['anulado', /^(pedido |envio |orden )?(cancelad|anulad|canceled|cancelled)/],
    ['courier', /entregad\w* (al?|en|por) (el )?(courier|agencia|almacen|transport\w*|operador|base|planta|remitente)/],
    ['devuelto', /devuel|devoluc|retorn|return/],
    ['incidencia', /\bno (se )?(pudo |fue |ha sido )?(entreg|recib|ubic|conform|contest|respon|exist|atend|quis|habid)|inconform|parcial|ausent|rechaz|motivad|fallid|frustrad|inciden|siniestr|perdid|robo|robad|extravi|observad|danad|averiad|reprogram|cancel|anulad|errad|incorrect|peligros|intento|visita|cerrado|failed|exception/],
    ['ruta', /en (proceso de |curso de )?(ruta|reparto|entrega|camino|transito|distribucion|viaje|traslado)|(sal\w+|listo|pendiente|programad\w*|proxim\w*) (a|para|de|en|por) (la |su )?(entrega|reparto|ruta|entregar)|por entregar|transito|reparto|despachad|out for delivery|transit/],
    ['entregado', /entregad|entrega (exitosa|efectiva|realizada|conforme|ok|completa)|^entrega$|delivered|completad|finalizad|conforme|^ok$/],
    ['courier', /recib|recep|admitid|ingres|almacen|agencia|clasific|recolect|recog|recoj|registr|program|pendient|cread|generad|solicit|en base|hub|asignad|espera|preparac|custodia|proceso|origen|destino/]
  ];
  const memo = new Map();
  function clasificar(txt, propios = {}) {
    const n = norm(txt);
    if (!n) return 'sinclas';
    if (propios[n]) return propios[n];
    if (!memo.has(n)) memo.set(n, (REGLAS.find(([, re]) => re.test(n)) || ['sinclas'])[0]);
    return memo.get(n);
  }
  const CERRADOS = ['entregado', 'devuelto', 'anulado'];

  /* ---------- filas del archivo → registros ---------- */
  function leer(src, aoa, hi, map, alias = {}) {
    const rows = aoa.slice(hi + 1).filter(r => r && r.some(c => texto(c))), val = (r, f) => map[f] >= 0 ? r[map[f]] : undefined;
    const mp = map.fecha >= 0 && esMesPrimero(rows.map(r => r[map.fecha]));
    const out = {}; let sinId = 0, sinFecha = 0;
    for (const r of rows) {
      const p = texto(val(r, 'pedido')), g = texto(val(r, 'guia')), f = fecha(val(r, 'fecha'), mp);
      const kp = clave(p), kg = clave(g);
      if (src === 'planta' ? !kp : !(kp || kg)) { sinId++; continue; }
      if (!f) sinFecha++;
      if (src === 'planta') {
        const a = out[kp], n = { p, g: kg ? [g] : [], c: alias[norm(val(r, 'courier'))] || '', cl: texto(val(r, 'cliente')).slice(0, 120), ds: texto(val(r, 'destino')).slice(0, 120), f };
        if (!a) out[kp] = n;
        else { if (kg && !a.g.some(x => clave(x) === kg)) a.g.push(g); for (const k of ['c', 'cl', 'ds', 'f']) a[k] ||= n[k]; }
      } else {
        const k = kg || kp, n = { g, p, e: texto(val(r, 'estado')).slice(0, 160), f, d: texto(val(r, 'detalle')).slice(0, 240) };
        out[k] = out[k] ? unirCourier(out[k], n, true) : { ...n, h: [[f, n.e, ...(n.d ? [n.d] : [])]] };
      }
    }
    return { rows: out, total: rows.length, sinId, sinFecha };
  }
  const cmp = (a, b) => { // fechas; si alguna no trae hora, solo se compara el día
    if (!a || !b) return 0;
    const n = a.length > 10 && b.length > 10 ? 16 : 10, x = a.slice(0, n), y = b.slice(0, n);
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const final = e => { const x = clasificar(e); return CERRADOS.includes(x); };
  function unirCourier(v, n, mismoArchivo) {
    let c = cmp(n.f, v.f);
    if (mismoArchivo && c === 0) c = final(v.e) && !final(n.e) ? -1 : 1;
    const gana = c >= 0 && n.e, h = [...(v.h || [])];
    for (const x of n.h || [[n.f, n.e, ...(n.d ? [n.d] : [])]]) if (x[1] && !h.some(y => y[0] === x[0] && y[1] === x[1]) && !(!x[0] && h.at(-1)?.[1] === x[1])) h.push(x);
    h.sort((a, b) => a[0] && b[0] ? cmp(a[0], b[0]) : 0);
    const r = gana ? { g: n.g || v.g, p: n.p || v.p, e: n.e, f: n.f || (n.e === v.e ? v.f : ''), d: n.d, h: h.slice(-10) }
      : { ...v, g: v.g || n.g, p: v.p || n.p, h: h.slice(-10) };
    for (const k of ['cl', 'ds', 's', 'm', 'o', 'rt']) { const x = gana ? n[k] || v[k] : v[k] || n[k]; if (x) r[k] = x; }
    const vis = [...(v.v || [])]; for (const x of n.v || []) if (!vis.some(y => y[0] === x[0])) vis.push(x);
    if (vis.length) r.v = vis.sort((a, b) => a[0] < b[0] ? -1 : 1);
    return r;
  }
  const unirPlanta = (v, n) => {
    const g = [...(v.g || [])]; for (const x of n.g) if (!g.some(y => clave(y) === clave(x))) g.push(x);
    return { p: n.p, g, c: n.c || v.c || '', cl: n.cl || v.cl || '', ds: n.ds || v.ds || '', f: n.f || v.f || '' };
  };
  /* Une una carga con lo guardado. actuales = {'<fuente>-NN': {clave: fila}}. Devuelve solo los bloques que cambian. */
  function unir(src, nuevas, actuales) {
    const cambios = {}; let nuevos = 0, cambiados = 0, iguales = 0;
    for (const [k, n] of Object.entries(nuevas)) {
      const id = src + '-' + shard(k, src), base = cambios[id] || actuales[id] || {}, v = base[k];
      const r = !v ? n : src === 'planta' ? unirPlanta(v, n) : n.x ? n : unirCourier(v, n);
      if (v && JSON.stringify(v) === JSON.stringify(r)) { iguales++; continue; }
      v ? cambiados++ : nuevos++;
      (cambios[id] ||= { ...base })[k] = r;
    }
    return { cambios, nuevos, cambiados, iguales };
  }

  // R1, R2…: el courier cambia de aliado o de transporte. Es interno y no cuenta como visita.
  const motivo = d => {
    const t = String(d ?? '').trim(), n = norm(t);
    return /^r\d$/.test(n) ? `Cambio de transporte del courier (${t.toUpperCase()})` : /^f ?r$/.test(n) ? 'Fuera de ruta, error del courier (FR)' : /^z ?p$/.test(n) ? 'Zona peligrosa (ZP)' : t;
  };

  /* ---------- cruce ---------- */
  const PEOR = ['incidencia', 'sinclas', 'sinreporte', 'sinarchivo', 'courier', 'ruta', 'anulado', 'devuelto', 'entregado'];
  // Un pedido que regresó al almacén puede salir otra vez con otra guía. Las guías del mismo pedido se agrupan por salida:
  // las que salieron con menos de 2 días de diferencia son bultos de la misma salida; las posteriores, un reenvío.
  // sal: todas las salidas, de la primera a la última. ns: número de salida de esta guía. sig: guías de la última salida, si esta ya fue reemplazada.
  function enlazar(pedidos) {
    const m = new Map(), dia = p => p.f.slice(0, 10);
    for (const p of pedidos) { const k = clave(p.p); if (k.length >= 5 && p.f && !p.g.some(g => clave(g) === k)) m.has(k) ? m.get(k).push(p) : m.set(k, [p]); }
    for (const l of m.values()) {
      if (l.length < 2) continue; l.sort((a, b) => cmp(a.f, b.f)); const sal = [[l[0]]];
      for (const p of l.slice(1)) { const g = sal.at(-1); dias(dia(g[0]), dia(p)) >= (g.every(x => x.st === 'devuelto') || p.inv?.some(r => r.s >= dia(g[0]) && r.s <= dia(p)) ? 1 : 2) ? sal.push([p]) : g.push(p); }
      if (sal.length === 1) { l.forEach(p => p.sal = sal); continue; }
      sal.forEach((g, i) => g.forEach(p => { p.sal = sal; p.ns = i + 1; if (i < sal.length - 1) { p.sig = sal.at(-1); p.tarde = p.vence = false; p.quieto = 0; } }));
    }
  }
  function cruzar(datos, cfg, dia = hoy(), verif = {}) {
    const planta = {}, rep = [], corte = {}, desde = {}, ultS = {}, inv = new Map(), porR = new Map(), porG = new Map(), porP = new Map();
    const add = (m, k, x) => { if (k) m.has(k) ? m.get(k).push(x) : m.set(k, [x]); };
    for (const [id, rows] of Object.entries(datos)) {
      const src = id.split('-')[0];
      if (src === 'planta') Object.assign(planta, rows);
      else for (const r of Object.values(rows)) { if (r.li) { add(inv, clave(r.p), r); continue; } const x = { ...r, src, st: clasificar(r.e, cfg.estados), usado: false }; rep.push(x); add(porG, clave(r.g), x); if (r.rt) add(porR, clave(r.rt), x); if (r.f && r.f.slice(0, 10) > (corte[src] || '')) corte[src] = r.f.slice(0, 10); const ini = (r.s || r.f || '').slice(0, 10); if (ini && ini < (desde[src] || '9')) desde[src] = ini; if (r.x && r.s.slice(0, 10) > (ultS[src] || '')) ultS[src] = r.s.slice(0, 10); add(porP, clave(r.p), x); }
    }
    const cour = Object.fromEntries(cfg.couriers.map(c => [c.id, c])), pedidos = [];
    const armarPedido = (k, o, l, falta, sinPlanta) => {
      l.sort((a, b) => PEOR.indexOf(a.st) - PEOR.indexOf(b.st) || cmp(b.f, a.f));
      const x = l[0]; let st = x ? x.st : 'sinreporte'; if (falta && PEOR.indexOf(st) > 3) st = 'sinreporte';
      // Sin reporte solo cuenta si el archivo del courier ya cubre esa salida: hasta 2 días antes de su último movimiento y no después de la última salida que registró.
      if (!x && o.c && (!corte[o.c] || (o.f && (dias(o.f, corte[o.c]) < 2 || o.f < desde[o.c] || o.f > (ultS[o.c] || '9'))))) st = 'sinarchivo';
      const rk = clave(o.g?.[0] || x?.g) || k, vf = !CERRADOS.includes(st) && CERRADOS.includes(verif[rk]?.r) ? verif[rk] : null; if (vf) st = vf.r;
      const c = x ? x.src : o.c || '', plazo = cour[c]?.plazo ?? 3, cerrado = CERRADOS.includes(st), f = o.f || x?.s || '';
      const fe = vf ? vf.f || '' : st === 'entregado' ? l.map(y => y.f).sort().at(-1) : x?.f || '';
      const dd = !f ? null : cerrado ? (fe ? Math.max(0, dias(f, fe)) : null) : dias(f, dia);
      pedidos.push({ k, rk, man: !!vf, nk: clave(o.p) || k, p: o.p || x?.p || x?.g || '', g: o.g?.length ? o.g : x?.g ? [x.g] : [], cl: o.cl || x?.cl || '', ds: o.ds || x?.ds || '', f, c,
        otro: !!(x && o.c && x.src !== o.c), ca: o.c, st, e: x?.e || '', d: motivo(x?.d), m: x?.m || '', fe, dd, plazo, vis: x?.v?.length || 0, sinPlanta: !!sinPlanta,
        quieto: !cerrado && x?.f ? dias(x.f, dia) : 0, tarde: !cerrado && st !== 'sinarchivo' && dd != null && dd > plazo,
        vence: !cerrado && st !== 'sinarchivo' && dd != null && dd <= plazo && plazo - dd <= 1, aTiempo: st === 'entregado' && dd != null ? dd <= plazo : null, rep: l });
    };
    // 1) Coincidencia exacta por remito o guía (y por pedido si planta no trae guía). 2) Lo que quede, por pedido entre guías aún libres.
    const faltan = [];
    for (const [k, o] of Object.entries(planta)) {
      const gs = (o.g || []).map(clave), hall = new Set(), porRemito = gs[0] === k;
      const tomar = l => (l || []).forEach(x => hall.add(x));
      gs.forEach(g => { tomar(porG.get(g)); tomar(porR.get(g)); });
      if (!porRemito) { tomar(porP.get(k)); if (!hall.size) { tomar(porG.get(k)); gs.forEach(g => tomar(porP.get(g))); } }
      if (!hall.size) { faltan.push([k, o]); continue; }
      let l = [...hall]; l.forEach(x => x.usado = true);
      const propios = l.filter(x => x.src === o.c); if (propios.length) l = propios; // manda el courier asignado
      const cubiertas = gs.filter(g => l.some(x => clave(x.g) === g || clave(x.rt) === g || clave(x.p) === g)).length;
      armarPedido(k, o, l, gs.length > 1 && cubiertas < gs.length && !l.some(y => clave(y.p) === k));
    }
    for (const [k, o] of faltan) {
      const l = (porP.get(clave(o.p)) || []).filter(x => !x.usado && (!o.c || x.src === o.c) && !(o.f && x.s && dias(o.f, x.s) >= 2)).slice(0, 1); l.forEach(x => x.usado = true);
      armarPedido(k, o, l, false);
    }
    // Lo que el courier reporta y planta no tiene también se sigue, una fila por guía.
    for (const x of rep) if (!x.usado) armarPedido(x.src + (clave(x.g) || clave(x.p)), { p: x.p }, [x], false, true);
    for (const p of pedidos) { const l = inv.get(clave(p.p)); if (l) p.inv = l; }
    enlazar(pedidos);
    return { pedidos, corte, hayPlanta: Object.keys(planta).length > 0 };
  }

  /* Cumplimiento: de los pedidos cuyo plazo ya terminó, cuántos se entregaron dentro de él. Los que siguen abiertos cuentan
     como incumplidos; devueltos, anulados y sin clasificar no entran. semanas: por lunes de la semana de salida. */
  function eficiencia(l, dia = hoy()) {
    const sem = {}, ds = []; let ok = 0, n = 0;
    for (const p of l) {
      if (p.st === 'entregado' && p.dd != null) ds.push(p.dd);
      if (!p.f || ['sinarchivo', 'devuelto', 'anulado', 'sinclas'].includes(p.st) || (p.st === 'entregado' && p.dd == null) || dias(p.f, dia) <= p.plazo) continue;
      const bien = p.st === 'entregado' && p.dd <= p.plazo, d = new Date(p.f.slice(0, 10) + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
      const w = sem[d.toISOString().slice(0, 10)] ??= { ok: 0, n: 0 };
      w.n++; n++; if (bien) { w.ok++; ok++; }
    }
    ds.sort((a, b) => a - b);
    return { ok, n, prom: ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : null, p90: ds.length ? ds[Math.ceil(ds.length * .9) - 1] : null, semanas: Object.entries(sem).sort().map(([s, w]) => ({ s, ...w })) };
  }

  /* Por qué sigue pendiente un pedido: primero el motivo que dio el courier y, si no hay, en qué paso está. */
  const GRUPOS = [[/devolver/, 'Por devolver'], [/ausente|no contesta|de viaje|no disponible|la cita/, 'Cliente ausente o no contesta'], [/direccion/, 'Dirección incorrecta o incompleta'], [/no reconoce/, 'Cliente no reconoce el pedido'], [/rechaz/, 'Rechazado por el cliente'],
    [/reparto programado/, 'Reparto programado'], [/repro/, 'Reprogramado'], [/zona/, 'Zona peligrosa o inaccesible'], [/retenido|destino incorrecto|alcanzo el tiempo/, 'Demora interna del courier'], [/fuera de ruta/, 'Fuera de ruta, error del courier'], [/cambio de transporte|reasignar/, 'Cambio de transporte del courier']];
  const PASO = { ruta: 'En ruta, sin otro motivo', courier: 'En almacén del courier', incidencia: 'Incidencia sin detalle', sinclas: 'Por clasificar', sinreporte: 'El courier nunca lo registró' };
  const grupo = p => { const t = norm(p.e === 'Por devolver' ? p.e : p.d); return GRUPOS.find(g => g[0].test(t))?.[1] || PASO[p.st] || 'Otro'; };
  const zona = ds => { const z = String(ds || '').split(','); return z.length > 1 ? z.at(-1).trim().toUpperCase() : ''; };

  /* ---------- CSV ---------- */
  function csv(t) {
    const l1 = t.slice(0, 5000), d = [';', ',', '\t', '|'].reduce((a, b) => l1.split(b).length > l1.split(a).length ? b : a);
    const out = []; let row = [], c = '', q = false, ini = true;
    for (let i = 0; i < t.length; i++) {
      const x = t[i];
      if (q) { if (x === '"') { if (t[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += x; continue; }
      if (x === '"' && ini) { q = true; ini = false; continue; }
      if (x === d) { row.push(c); c = ''; ini = true; }
      else if (x === '\n') { row.push(c); out.push(row); row = []; c = ''; ini = true; }
      else if (x !== '\r') { c += x; ini = false; }
    }
    if (c || row.length) { row.push(c); out.push(row); }
    return out;
  }

  /* ---------- exportación de Moova (SCHARFF): una fila por movimiento ----------
     La primera fila de cada envío es el resumen (trae "incidences") y las demás son sus movimientos, del último al primero.
     Los textos con saltos de línea llegan partidos en varias filas: se vuelven a unir y se ubican por company_id y currency. */
  const MOOVA = ['shipping_id', 'shipping_client_id', 'order_id', 'status', 'incidences_reasons', 'date', 'company_id'];
  const esMoova = t => { const h = t.slice(0, 2000).split(/\r?\n/)[0].replace(/^\ufeff/, '').toLowerCase(); return MOOVA.every(c => h.includes(c)); };
  const M_EST = { DELIVERED: 'Entregado', INTRANSIT: 'En ruta', PICKEDUP: 'Recogido por el motorizado', ATPICKUPPOINT: 'Motorizado en punto de recojo', CONFIRMED: 'Asignado a motorizado', READY: 'Listo en almacén', DRAFT: 'Registrado', WAITING: 'En espera', RETURNED: 'Devuelto', TOBERETURNED: 'Por devolver', CANCELED: 'Anulado', INCIDENCE: 'Incidencia' };
  const M_MOT = { absent_client: 'Cliente ausente', unrecognized: 'Cliente no reconoce el pedido', incorrect_address: 'Dirección incorrecta', rejected: 'Rechazado por el cliente', max_retries_reached: 'Máximo de visitas alcanzado', cancelation: 'Cancelación', technical_issue: 'Problema técnico', unavailable_product: 'Producto no disponible', fraud_risk: 'Riesgo de fraude', created_by_mistake: 'Creado por error', error: 'Error', other: '' };
  const FR = /^f ?r$|^fuera de ruta/;
  const ZONA = /^z ?p$|^zona (peligrosa|inaccesible)/; // igual deben llegar: si no llegan, es visita fallida
  const VISITA = /ausente|no reconoce|direccion incorrecta|rechazado|no contesta/;
  function moova(t) {
    const li = t.replace(/^\ufeff/, '').split(/\r?\n/), d = li[0].includes(';') ? ';' : li[0].includes('\t') ? '\t' : ',', H = {};
    const filas = d === ',' ? csv(t.replace(/^\ufeff/, '')) : li.map(l => l.split(d));
    filas[0].forEach((h, i) => H[h.trim().toLowerCase()] = i);
    const U = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}$/, evs = []; let partidas = 0;
    for (const f of filas.slice(1)) {
      if (U.test(f[0])) evs.push(f);
      else if (evs.length && f.some(c => c.trim())) { const u = evs.at(-1); while (u.length && !u.at(-1).trim()) u.pop(); u.push(...f); partidas++; }
    }
    const cta = {}; for (const f of evs) if (f[H.currency] === 'PEN') cta[f[H.company_id]] = (cta[f[H.company_id]] || 0) + 1;
    const emp = Object.entries(cta).sort((a, b) => b[1] - a[1])[0]?.[0];
    const val = (f, c) => {
      const i = H[c]; if (i == null) return ''; if (i <= H.status) return texto(f[i]);
      let j = i; const a = f[H.company_id] === emp ? H.company_id : f.indexOf(emp);
      if (i >= H.currency) { const z = f[H.currency] === 'PEN' ? H.currency : f.lastIndexOf('PEN'); if (z < 0) return ''; j = i + z - H.currency; }
      else { if (a < 0) return ''; j = i + a - H.company_id; }
      return texto(f[j]).replace(/^"|"$/g, '');
    };
    const env = new Map(); for (const f of evs) env.has(f[0]) ? env.get(f[0]).push(f) : env.set(f[0], [f]);
    const rows = {}; let internos = 0;
    const mot = s => { const r = texto(s).replace(/"/g, ''), k = r.toLowerCase(); return k in M_MOT ? M_MOT[k] : /^rescheduled at/i.test(r) ? '' : r.slice(0, 120); };
    for (const l of env.values()) {
      const g = texto(l[0][H.shipping_client_id]), p = texto(l[0][H.order_id]), tipo = val(l[0], 'type');
      if (!g || (!p && /E\+\d+$/i.test(g)) || /^(pickup|return)$/i.test(tipo)) { internos++; continue; } // traslados internos
      const res = l.filter(f => texto(f[H.incidences]) !== '' && f === l[0])[0], mv = [];
      for (const f of l) {
        if (f === res && l.length > 1) continue;
        const [s, sub] = texto(f[H.status]).split(/ - /), m = sub ? mot(sub) || mot(val(f, 'last_incidence_reason')) : '';
        mv.unshift([fecha(val(f, 'date')), M_EST[s] || s, m, val(f, 'courier_name')]);
      }
      const u = mv.at(-1), est = M_EST[texto(l[0][H.status]).split(' - ')[0]] || texto(l[0][H.status]);
      // Visita fallida: una por salida a ruta. Cuenta si trae motivo del cliente, o si justo después de salir a ruta queda en «Repro» (regla confirmada el 23/12/2026).
      const vis = [], errada = new Set(); let sal = '';
      mv.forEach((x, i) => {
        if (x[1] === 'En ruta' && x[0]) sal = x[0].slice(0, 10);
        if (x[1] !== 'Incidencia' || !x[0]) return;
        const n = norm(x[2]); if (FR.test(n)) { errada.add(sal); const i = vis.findIndex(y => y[0] === sal && /^Reprog/.test(y[1])); if (i >= 0) vis.splice(i, 1); return; } // fuera de ruta: error del courier, no es visita
        const cli = VISITA.test(n) || (sal && ZONA.test(n)), rep = /^repr/.test(n) && mv[i - 1]?.[1] === 'En ruta' && !errada.has(sal); if (!cli && !rep) return;
        const dia = sal || x[0].slice(0, 10), y = vis.find(y => y[0] === dia), t = cli ? x[2] : 'Reprogramado sin motivo';
        if (!y) vis.push([dia, t]); else if (cli && /^Reprog/.test(y[1])) y[1] = t;
      });
      const ruta = new Set(mv.filter(x => x[1] === 'En ruta' && x[0]).map(x => x[0].slice(0, 10))).size;
      // Historial corto: sin repetidos seguidos ni pasos internos.
      const h = mv.filter((x, i) => i === mv.length - 1 || !/^(Asignado|Motorizado|Recogido|Listo|Registrado)/.test(x[1])).filter((x, i, a) => !i || x[1] !== a[i - 1][1] || x[2] !== a[i - 1][2] || x[0].slice(0, 10) !== a[i - 1][0].slice(0, 10));
      const uno = c => { for (const f of l) { const x = val(f, c); if (x) return x; } return ''; };
      let cl = uno('to_contact'); const w = cl.split(' '); // el nombre suele venir repetido y cortado: «Ana Ruiz Ana Ru»
      for (let i = Math.max(2, Math.ceil(w.length / 2)); i < w.length; i++) { const a = w.slice(0, i).join(' '), b = w.slice(i).join(' '); if (norm(b).length > 3 && norm(a).startsWith(norm(b))) { cl = a; break; } }
      const inc = mv.filter(x => x[2]).at(-1), r = { g, p, e: est, f: (est === 'Entregado' && fecha(uno('delivery_date'))) || fecha(val(l[0], 'date')) || mv.map(x => x[0]).filter(Boolean).at(-1) || '', d: est === 'Entregado' || !inc ? '' : inc[2], h: h.slice(-8).map(x => x[2] ? x.slice(0, 3) : x.slice(0, 2)) };
      // Salida: la fecha de recojo en planta; si falta o es posterior al primer reparto, la de creación o el primer movimiento.
      const pr = mv.find(x => x[0])?.[0] || '', r1 = mv.find(x => x[1] === 'En ruta' && x[0])?.[0] || '9';
      const s = [fecha(uno('pickup_shipping_date')), fecha(uno('created_date')), pr].find(x => x && x <= r1) || pr;
      Object.assign(r, { cl: cl.slice(0, 80), ds: uno('to_extra').slice(0, 60), s, m: u?.[3] || '' }); if (vis.length) r.v = vis; if (ruta) r.o = ruta;
      const k = clave(g); rows[k] = rows[k] ? unirCourier(rows[k], r, true) : r;
    }
    return { rows, total: evs.length, internos, partidas, sinId: 0, sinFecha: 0 };
  }

  /* ---------- reporte por hitos (H&R): una fila por guía y una columna de fecha por etapa ----------
     No trae estado ni incidencias: el estado es la última etapa con fecha. */
  const HITOS = [['fecha recolectado', 'Recolectado en planta'], ['fecha admitido hub', 'Admitido en almacén del courier'], ['fecha despachado', 'Despachado a destino'], ['fecha arribado', 'Arribado a la ciudad de destino'], ['fecha en ruta', 'En ruta'], ['fecha entregado', 'Entregado']];
  const esHitos = t => { const h = t.slice(0, 2000).split(/\r?\n/)[0].replace(/^\ufeff/, '').split(/[;,\t]/).map(norm); return h.includes('numero guia') && h.includes('fecha entregado') && HITOS.filter(x => h.includes(x[0])).length >= 3; };
  function hitos(t) {
    t = t.replace(/^\ufeff/, ''); const li = t.split(/\r?\n/), d = li[0].includes(';') ? ';' : li[0].includes('\t') ? '\t' : ',', H = {};
    const filas = d === ',' ? csv(t) : li.map(l => l.split(d)), evs = []; let partidas = 0, sinId = 0;
    filas[0].forEach((h, i) => H[norm(h)] = i);
    for (const f of filas.slice(1)) {
      if (!f.some(c => c.trim())) continue;
      if (/^\d{6,}$/.test(f[0].trim())) evs.push([...f]);
      else if (evs.length && fecha(f[1])) { const u = evs.at(-1); while (!u.at(-1).trim()) u.pop(); u.push(u.pop() + f[0], ...f.slice(1)); partidas++; } // dirección cortada en dos filas
      else sinId++;
    }
    const rows = {}; let internos = 0;
    for (const f of evs) {
      const v = c => H[c] == null ? '' : texto(f[H[c]]).replace(/^"|"$/g, ''), g = v('numero guia'), p = /^\d+$/.test(v('pedido')) ? v('pedido') : '';
      if (/^pedido/i.test(v('pedido'))) { internos++; continue; } // fila de plantilla
      const h = HITOS.map(([c, n]) => [fecha(v(c)), n]).filter(x => x[0]), u = h.at(-1) || ['', 'Guía sin fechas de movimiento'];
      const dep = v('departamento'), dis = v('distrito');
      rows[clave(g)] = { g, p, e: u[1], f: u[0], d: '', h: h.length ? h : [['', u[1]]], cl: v('destinatario').slice(0, 80), ds: [dis, dep].filter(Boolean).join(', ').slice(0, 60), s: h[0]?.[0] || '', m: '', rt: v('remito') };
    }
    return { rows, total: evs.length, internos, partidas, sinId, sinFecha: 0 };
  }
  /* ---------- pedidos picados de planta: una fila por remito; el prefijo dice el courier ---------- */
  const PREF = { WYB: 'c1', SCH: 'c2', HR: 'c3', ESP: 'c4' };
  const esPlanta = f => { const h = (f || []).map(norm); return ['remito', 'pedido exigo', 'fecha courier', 'destinatario'].every(c => h.includes(c)); };
  function leerPlanta(aoa) {
    const H = {}; aoa[0].forEach((h, i) => H[norm(h)] = i);
    const rows = {}, otros = {}; let internos = 0, sinId = 0, total = 0;
    for (const f of aoa.slice(1)) {
      const v = c => texto(f?.[H[c]]), g = v('remito'); if (!f || !f.some(c => texto(c))) continue; total++;
      const pre = (/^[A-Za-z]+/.exec(g) || [''])[0].toUpperCase();
      if (!g) { sinId++; continue; }
      if (pre === 'S') { internos++; continue; } // S-: retenidos, no van a ningún courier
      if (!PREF[pre]) otros[pre || '?'] = (otros[pre || '?'] || 0) + 1;
      rows[clave(g)] = { p: v('pedido exigo'), g: [g], c: PREF[pre] || '', cl: v('destinatario').slice(0, 60), ds: [v('distrito'), v('departamento')].filter(Boolean).join(', ').slice(0, 50), f: fecha(f[H['fecha courier']]).slice(0, 10) };
    }
    return { rows, total, internos, otros, sinId, sinFecha: 0 };
  }

  /* ---------- hoja compartida de SERGIO: una fila por envío, con el estado y la fecha que escribe el courier ----------
     Se lee por posición, porque sus encabezados no siempre llegan completos. Cada lectura es la foto completa (x: 1). */
  const esSergio = a => a.slice(0, 8).filter(f => /^ESP-R?\d+$/i.test(texto(f?.[0])) && f.length > 24).length > 1;
  function leerSergio(aoa, desde = '', dia = hoy()) {
    const rows = {}, corregidas = []; let total = 0, sinId = 0, sinFecha = 0;
    for (const f of aoa) {
      const v = i => texto(f?.[i]), g = v(0).toUpperCase(); if (!/^[A-Z]+-R?\d+$/.test(g)) continue;
      const s = fecha(f[4]).slice(0, 10); if (!s || s < desde) continue; total++;
      const n = norm(v(24)), e = /^ent/.test(n) ? 'Entregado' : n === 'devolver' ? 'Por devolver' : /^dev|^retorn/.test(n) ? 'Devuelto' : n === 'en ruta' ? 'En ruta' : n === 'fallido' ? 'Visita fallida' : v(24);
      const t = v(25), m = /^(\d{1,2})[- ]([a-z]{3})[a-z]*$/i.exec(t);
      let x = (m ? fecha(`${t} ${s.slice(0, 4)}`) : fecha(f[25])).slice(0, 10), d = '';
      if (m && x && dias(s, x) < -200) x = `${+x.slice(0, 4) + 1}${x.slice(4)}`; // salió en diciembre y llegó en enero
      if (x && (dias(s, x) < 0 || x > dia)) { // el mes no puede ser: se usa el de la salida o el siguiente
        const mes = [0, 1].map(k => { const y = new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1 + k, 1)); return y.toISOString().slice(0, 8) + x.slice(8); }).find(y => dias(s, y) >= 0 && dias(s, y) <= 10 && y <= dia);
        d = `Fecha corregida: el archivo dice ${t || x}`; if (mes) corregidas.push(g); x = mes || '';
      }
      if (!x) { if (e === 'Entregado') sinFecha++; else if (e !== 'Devuelto') x = s; }
      const q = norm(v(26)); if (e === 'Entregado' && q && !d) d = `Recibió: ${/^recep/.test(q) ? 'recepción' : q}`;
      rows[clave(g)] = { g, p: v(2), e, f: x, d, h: [[x, e, ...(d ? [d] : [])]], s, x: 1 };
    }
    return { rows, total, sinId, sinFecha, corregidas };
  }

  /* ---------- reporte de URBANO: una fila por guía, con el estado actual y hasta tres visitas ----------
     Sirve igual para envíos normales y puntos de recojo. La logística inversa (el cliente devuelve al almacén) se marca con li: no es una entrega. */
  const esUrbano = f => { const h = (f || []).map(norm); return ['guia', 'codigo referencia', 'estado actual', 'fecha ss', 'arribo destino'].every(c => h.includes(c)); };
  const U_EST = { 'entregado': 'Entregado', 'despachado a destino': 'Despachado a destino', 'arribado en destino': 'Arribado a la ciudad de destino', 'admitido en hub': 'Admitido en almacén del courier', 'recolectado': 'Recolectado en planta', 'salio a ruta': 'En ruta',
    'visitado sin entrega': 'Incidencia', 'incidencia en ruta': 'Incidencia', 'devolucion al shipper': 'Devuelto', 'ge cancelada': 'Anulado', 'envio siniestrado': 'Envío siniestrado', 'entrega parcial': 'Entrega parcial', 'reingreso': 'Reingreso al almacén del courier' };
  // Los motivos de las visitas llegan cortados a 30 letras; por eso se comparan solo por el inicio.
  const U_MOT = [[/^no hay/, 'Cliente ausente'], [/^direcci(on)? insuf/, 'Dirección incompleta'], [/^direcci/, 'Dirección incorrecta'], [/^cliente no/, 'Cliente no respetó la cita'], [/^cliente de/, 'Cliente de viaje'], [/^cliente/, 'Cliente no disponible'], [/^descono/, 'Cliente desconocido en la dirección'], [/^no cobe/, 'Zona inaccesible o sin cobertura'], [/^zona/, 'Zona peligrosa'], [/^no dese/, 'Rechazado por el cliente'], [/^no hizo/, 'Cliente no reconoce el pedido'], [/^cambio/, 'Cliente cambió de dirección'], [/^mercad/, 'Problema con la mercadería'], [/^anula/, 'Anulado por el cliente'], [/^no hubo/, 'No le alcanzó el tiempo al courier'], [/^retenid/, 'Retenido por el courier'], [/^destino/, 'Destino incorrecto']];
  const U_NOVIS = /^(retenid|destino|no hubo)/; // los causa el courier: no son visitas al cliente
  const U_REC = [[/titular/, 'el titular'], [/familiar/, 'un familiar'], [/tercero|poder/, 'un tercero'], [/vigilancia/, 'vigilancia'], [/recepcion/, 'recepción']];
  function leerUrbano(aoa, dia = hoy()) {
    const H = {}; aoa[0].forEach((h, i) => H[norm(h)] ??= i);
    const rows = {}; let total = 0, sinId = 0, sinIngreso = 0, inversa = 0;
    for (const f of aoa.slice(1)) {
      const v = c => texto(f?.[H[c]]), D = c => fecha(f[H[c]]).slice(0, 10), g = v('guia'); if (!f || !f.some(c => texto(c))) continue; total++;
      if (!g) { sinId++; continue; }
      const ea = norm(v('estado actual')), det = norm(v('detalle estado')), p = v('codigo referencia'), s = D('fecha ss'), fe = D('fecha estado'), li = norm(v('servicio')).includes('inversa');
      const mot = t => { const n = norm(t); return U_MOT.find(m => m[0].test(n))?.[1] || texto(t); };
      if (li) { inversa++; rows[clave(g)] = { g, p, li: 1, x: 1, e: ea === 'solicitud de servicio' ? 'Recojo solicitado' : U_EST[ea] || v('estado actual'), f: fe > dia ? dia : fe, s, d: v('contenido').replace(/\s*\(produc[^)]*\)?/gi, '').slice(0, 120), h: [] }; continue; }
      if (ea === 'solicitud de servicio') { sinIngreso++; continue; } // solo es el pedido de servicio: URBANO todavía no lo tiene
      const lima = /^(lima|callao)$/.test(norm(v('departamento'))), lleg = lima ? 'Listo en almacén' : 'Arribado a la ciudad de destino', h = [], vis = []; let prog = '';
      const pon = (x, e, d) => { if (x && x.slice(0, 10) <= dia && !h.some(y => y[0].slice(0, 10) === x.slice(0, 10) && y[1] === e && (y[2] || '') === (d || ''))) h.push(d ? [x, e, d] : [x, e]); };
      pon(D('fecha ao'), 'Admitido en almacén del courier'); if (!lima) pon(D('arribo destino'), lleg);
      const hr = /^\d{1,2}:\d{2}/.test(v('hora 1ra visita')) && !/^0?0:00/.test(v('hora 1ra visita')) ? 'T' + v('hora 1ra visita').slice(0, 5).padStart(5, '0') : '';
      [['primera visita', 'resultado visita 1'], ['segunda visita', 'resultado visita 2'], ['tercera visita', 'resultado visita 3']].forEach(([a, b], i) => {
        const x = D(a), t = v(b), n = norm(t); if (!x) return; if (x > dia) { prog = x; return; }
        if (/^salio/.test(n)) return pon(x, 'En ruta'); const m = /^visitado sin entrega\W*(.*)$/i.exec(t); if (!m) return;
        const mm = norm(m[1]), d = mot(ea === 'visitado sin entrega' && x === fe && det.startsWith(mm) ? det : m[1]);
        pon(x + (i ? '' : hr), 'Incidencia', d); if (!U_NOVIS.test(mm) && !vis.some(y => y[0] === x)) vis.push([x, d]);
      });
      let e = U_EST[ea] || v('estado actual'), d = '', u = fe;
      if (e === 'Arribado a la ciudad de destino') e = lleg;
      if (e === 'Entregado') { const q = U_REC.find(m => m[0].test(det)); if (q) d = 'Recibió ' + q[1]; if (hr && D('primera visita') === fe && /^entregado/.test(norm(v('resultado visita 1')))) u += hr; }
      if (e === 'Incidencia') d = mot(det);
      if (/^dv /.test(norm(v('motivo gest'))) && !CERRADOS.includes(clasificar(e))) { const y = D('fecha gest'); e = 'Por devolver'; if (y > fe && y <= dia) u = y; }
      if (fe > dia) { if (e === 'En ruta') e = lleg; prog = fe; u = h.map(y => y[0]).sort().at(-1) || s; } // el courier ya anotó un reparto futuro: todavía no sale
      if (prog && !CERRADOS.includes(clasificar(e))) d = d || `Reparto programado para el ${prog.slice(8)}/${prog.slice(5, 7)}`;
      const ya = h.some(y => y[0].slice(0, 10) === u.slice(0, 10) && y[1] === e && e !== 'Entregado'); if (!ya) pon(u, e, d);
      h.sort((a, b) => cmp(a[0], b[0]));
      const r = rows[clave(g)] = { g, p, e, f: u, d, h, cl: v('destintario').slice(0, 60), ds: [v('distrito'), v('departamento')].filter(Boolean).join(', ').slice(0, 50), s }; for (const q of ['cl', 'ds', 's']) if (!r[q]) delete r[q]; if (vis.length) r.v = vis;
    }
    return { rows, total, sinId, sinIngreso, inversa, sinFecha: 0 };
  }

  const reconoce = t => esMoova(t) || esHitos(t), leerFormato = t => esMoova(t) ? moova(t) : hitos(t);

  /* ---------- compresión de los bloques ---------- */
  async function comprimir(o) {
    const b = new Uint8Array(await new Response(new Blob([JSON.stringify(o)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s);
  }
  async function abrir(z) {
    const b = Uint8Array.from(atob(z), c => c.charCodeAt(0));
    return JSON.parse(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
  }
  /* ---------- copia con contraseña ----------
     La contraseña solo la conoce el dueño. Al ponerla se crea un par de llaves: la pública queda a la vista y permite
     cifrar datos nuevos; la privada se guarda cifrada con la contraseña y es la única que los abre. */
  const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' }, VUELTAS = 600000;
  const b64 = u => { u = new Uint8Array(u); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); };
  const de64 = t => Uint8Array.from(atob(t), c => c.charCodeAt(0)), azar = n => crypto.getRandomValues(new Uint8Array(n));
  async function llave(pw, salt, iterations) {
    const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw.trim().normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function crearAcceso(pw) {
    const par = await crypto.subtle.generateKey({ ...RSA, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt']);
    const salt = azar(16), iv = azar(12), k = await llave(pw, salt, VUELTAS);
    return { pub: b64(await crypto.subtle.exportKey('spki', par.publicKey)), priv: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, await crypto.subtle.exportKey('pkcs8', par.privateKey))), salt: b64(salt), iv: b64(iv), vueltas: VUELTAS };
  }
  async function cifrar(acceso, o) {
    const pub = await crypto.subtle.importKey('spki', de64(acceso.pub), RSA, false, ['encrypt']), k = azar(32), iv = azar(12);
    const aes = await crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['encrypt']), { priv, salt, iv: ivp, vueltas } = acceso;
    return { a: { priv, salt, iv: ivp, vueltas }, k: b64(await crypto.subtle.encrypt(RSA, pub, k)), iv: b64(iv), d: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, de64(await comprimir(o)))) };
  }
  async function descifrar(X, pw) {
    const priv = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: de64(X.a.iv) }, await llave(pw, de64(X.a.salt), X.a.vueltas), de64(X.a.priv));
    const k = await crypto.subtle.decrypt(RSA, await crypto.subtle.importKey('pkcs8', priv, RSA, false, ['decrypt']), de64(X.k));
    return abrir(b64(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: de64(X.iv) }, await crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['decrypt']), de64(X.d))));
  }
  return { crearAcceso, cifrar, descifrar, SHARDS, COURIERS, ESTADOS, CONFIG, norm, clave, texto, shard, fecha, dias, hoy, campos, mapear, filaEncabezado, clasificar, leer, unir, cruzar, eficiencia, grupo, zona, motivo, esPlanta, leerPlanta, esSergio, leerSergio, esUrbano, leerUrbano, csv, reconoce, leerFormato, comprimir, abrir, CERRADOS };
})();
if (typeof module !== 'undefined') module.exports = Core;
