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
     verif/<clave guía>     {r:entregado|devuelto|anulado|pordevolver, f:fecha o '', dv?:fecha en que pasó a devolución, at}  lo que averiguó la persona; vale mientras el courier no cierre la guía */
const Core = (() => {
  const SHARDS = { planta: 64, c1: 64 },  COURIERS = ['c1', 'c2', 'c3', 'c4'];
  const ESTADOS = {
    entregado: 'Entregado', ruta: 'En ruta', courier: 'En almacén del courier', incidencia: 'Incidencia',
    devuelto: 'Devuelto', anulado: 'Anulado', sinreporte: 'Sin reporte', sinotra: 'Salió con otra guía', sinarchivo: 'Esperando reporte del courier', sinclas: 'Por clasificar'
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
    ['incidencia', /^rezagad/],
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
  // Reporte de H&R con estado: solo trae el día, sin hora, y a veces ni eso (hr: 2). Un entregado cierra la guía; en el mismo día vale el estado nuevo.
  function comparaHR(v, n, c) {
    if (final(n.e) !== final(v.e)) return final(n.e) ? 1 : -1;
    if (n.hr === 2) return RANGO.indexOf(n.e) > RANGO.indexOf(v.e) && RANGO.includes(v.e) ? 1 : -1;
    return cmp(n.f, v.f.slice(0, 10)) || (n.e === v.e && (n.d || '') === (v.d || '') || RANGO.indexOf(n.e) < RANGO.indexOf(v.e) && n.e !== 'Por devolver' ? -1 : 1);
  }
  function unirCourier(v, n, mismoArchivo) {
    let c = cmp(n.f, v.f);
    if (mismoArchivo && c === 0) c = final(v.e) && !final(n.e) ? -1 : 1;
    if (n.hr) c = comparaHR(v, n, c);
    const gana = c >= 0 && n.e, h = [...(v.h || [])];
    for (const x of n.h || [[n.f, n.e, ...(n.d ? [n.d] : [])]]) if (x[1] && !(n.hr && h.some(y => y[1] === x[1] && (y[2] || '') === (x[2] || '') && (!x[0] || y[0].slice(0, 10) === x[0]))) && !h.some(y => y[0] === x[0] && y[1] === x[1]) && !(!x[0] && h.at(-1)?.[1] === x[1])) h.push(x);
    h.sort((a, b) => a[0] && b[0] ? cmp(a[0], b[0]) : 0);
    const r = gana ? { g: n.g || v.g, p: n.p || v.p, e: n.e, f: n.hr === 2 ? v.f : n.f || (n.e === v.e ? v.f : ''), d: n.d, h: h.slice(-10) }
      : { ...v, g: v.g || n.g, p: v.p || n.p, h: h.slice(-10) };
    for (const k of ['cl', 'ds', 's', 'm', 'o', 'rt', 'dv']) { const x = gana && !(n.hr && k === 's') ? n[k] || v[k] : v[k] || n[k]; if (x) r[k] = x; }
    if (n.hr && r.e === 'Entregado') r.h = r.h.filter(x => x[1] !== 'Entregado' || x[0] === r.f); // H&R corrigió la fecha de entrega: vale una sola
    const vis = [...(v.v || [])]; for (const x of n.v || []) if (!vis.some(y => y[0] === x[0])) vis.push(x);
    if (vis.length) r.v = vis.sort((a, b) => a[0] < b[0] ? -1 : 1);
    return r;
  }
  const unirPlanta = (v, n) => {
    const g = [...(v.g || [])]; for (const x of n.g) if (!g.some(y => clave(y) === clave(x))) g.push(x);
    return { p: n.p, g, c: n.c || v.c || '', cl: n.cl || v.cl || '', ds: n.ds || v.ds || '', f: n.f || v.f || '', ...(n.z || v.z ? { z: n.z || v.z } : {}), ...(n.ant ? { ant: n.ant } : {}) };
  };
  /* Une una carga con lo guardado. actuales = {'<fuente>-NN': {clave: fila}}. Devuelve solo los bloques que cambian. */
  function unir(src, nuevas, actuales) {
    const cambios = {}; let nuevos = 0, cambiados = 0, iguales = 0, fuera = 0, porRt = null;
    for (let [k, n] of Object.entries(nuevas)) {
      if (n.vh) { // viene con la guía de planta: se busca la guía del courier que la tiene
        if (!porRt) { porRt = {}; for (const id in actuales) if (id.startsWith(src + '-')) for (const [q, x] of Object.entries(actuales[id])) if (x.rt) porRt[clave(x.rt)] = q; }
        if (!(k = porRt[k])) { fuera++; continue; }
      }
      const id = src + '-' + shard(k, src), base = cambios[id] || actuales[id] || {}, v = base[k];
      const r = n.vh ? unirVisitas(v, n) : !v ? (n.hr ? (({ hr, ...x }) => x)(n) : n) : src === 'planta' ? unirPlanta(v, n) : n.x ? n : unirCourier(v, n);
      if (v && JSON.stringify(v) === JSON.stringify(r)) { iguales++; continue; }
      v ? cambiados++ : nuevos++;
      (cambios[id] ||= { ...base })[k] = r;
    }
    return { cambios, nuevos, cambiados, iguales, fuera };
  }

  // R1, R2…: el courier cambia de aliado o de transporte. Es interno y no cuenta como visita.
  const motivo = d => {
    const t = String(d ?? '').trim(), n = norm(t);
    return /^r\d$/.test(n) ? `Cambio de transporte del courier (${t.toUpperCase()})` : /^f ?r$/.test(n) ? 'Fuera de ruta, error del courier (FR)' : /^z ?p$/.test(n) ? 'Zona peligrosa (ZP)' : t;
  };

  /* ---------- plazo prometido por distrito ----------
     SCHARFF (archivo «zonificacion_lima», 27/12/2026): días hábiles, sin contar el día en que sale; las playas, 2 días.
     Hábil: de lunes a sábado sin feriados nacionales. Si el sábado no contara, poner sab: false.
     Feriados según la ley vigente a diciembre de 2026: hay un proyecto para pasar algunos de 2027 a los lunes. */
  const PLAZOS = { c2: { sab: true, txt: '1 o 2 días hábiles en Lima y Callao y 3 o 4 en provincia', deps: { ica: ['Ica', 3], lambayeque: ['Chiclayo', 4], huanuco: ['Huánuco', 4] }, zonas: [ // deps: salidas a provincia por error, solo SCHARFF
    ['Lima Urbana', 1, 'San Miguel,Pueblo Libre,Magdalena del Mar,Magdalena,Jesus Maria,Lince,San Isidro,Miraflores,Barranco,Surco,Santiago de Surco,Surquillo,San Borja,Chorrillos,Cercado de Lima,Lima,Breña,La Victoria,San Luis,Ate,Villa Maria del Triunfo,San Juan de Miraflores,Villa el Salvador,SJL,San Juan de Lurigancho,Rimac,El Agustino,Santa Anita,La Molina,Callao,Bellavista,La Perla,La Punta,Carmen de la Legua,Carmen de la Legua Reynoso,San Martin de Porres,Los Olivos,Carabayllo,Comas,Independencia'],
    ['Periferia', 2, 'Puente Piedra,Ancon,Ventanilla,Santa Rosa,Mi Peru,Chosica,Huaycan,Chaclacayo,Lurigancho,Manchay,Santa Clara,Pachacamac,Cieneguilla'],
    ['Playas', 2, 'Pucusana,Punta Hermosa,Punta Negra,San Bartolo,Santa Maria del Mar,Lurin']] },
    c4: { sab: true, txt: '1 día hábil', todo: ['', 1], zonas: [] },
    // URBANO (archivo «tiempo de ntrega urbano», 27/12/2026), solo para lo que entrega URBANO. A es aéreo. ret: el retorno (logística inversa) tiene el doble de días en las 1,859 filas.
    // Iquitos venía con 2 días: Guiuliano lo cambió a 4 y 8 de retorno (27/12/2026).
    // pr: distritos con el mismo nombre en dos provincias del departamento y distinto plazo; leerPlanta guarda la provincia en z. Sin provincia vale el de dd.
    c1: { sab: true, txt: '1 a 7 días hábiles según el distrito', zonas: [], ret: 2, pr: { 'miraflores|lima|yauyos': 'R3', 'san luis|lima|canete': 'P3', 'laraos|lima|huarochiri': 'R2', 'salitral|piura|sullana': 'R4', 'santa rosa|puno|melgar': 'R4' }, dd: {
      'amazonas': { R4: 'asuncion,chuquibamba,magdalena,mariscal castilla,olleros,bagua,aramango,copallin,el parco,imaza,la peca,balsas,cheto,chiliquin,granada,huancas,la jalca,leimebamba,levanto,molinopampa,montevideo,quinjalca,san francisco de daguas,san isidro de maino,sonche', R5: 'san nicolas,huambo,nieva,el cenepa,rio santiago,san cristobal,san jeronimo,santo tomas,santa rosa,vista alegre,bagua grande,cajaruro,cumba,el milagro,jamalca,lonya grande,yamon,soloco,lamud,camporredondo,colcamar,inguilpata,longuita,lonya chico,luya viejo,maria,ocalli,san juan de lopecancha,chirimoto,cochamal,limabamba,longar,mariscal benavides,milpuc,jumbilla,chisquilla,churuja,corosha,cuispes,florida,jazan,recta,san carlos,shipasbamba,valera,yambrasbamba,cocabamba,conila,luya,ocumal,pisuquia,providencia,san francisco del yeso,santa catalina,tingo,trita,omia,totora', U4: 'chachapoyas' },
      'ancash': { U2: 'huaraz,independencia,la libertad', R4: 'cochabamba,colcabamba,pampas,aija,la merced,succha,llamellin,aczo,chaccho,chingas,mirgas,san juan de rontoy,chacas,chiquian,abelardo pardo lezameta,antonio raymondi,aquia,cajacay,huallanca,huasta,san miguel de corpanqui,ticllos,anta,marcara,pariahuanca,shilla,tinco,san luis,aco,san marcos,llama,lucma,ocros,cochas,santiago de chilcas,cabana,bolognesi,conchucos,huacaschuque,huandoval,lacabamba,llapo,pallasca,santa rosa,tauca,pomabamba,catac,cotaparaco,huayllapampa,pampas chico,pararin,caceres del peru,sihuas,cashapampa,chingalpo,huayllabamba,san juan,sicsibamba,yungay,cascapara,mancos,matacoto,quillo,shupluy,yanama', P3: 'huanchay,jangas,olleros,pariacoto,pira,tarica,acochaca,santa cruz,acas,cajamarquilla,carhuapampa,congas,llipa,san cristobal de rajan,san pedro,huayllan,parobamba,quinuabamba,recuay,llacllin,marca,tapacocha,ticapampa', R3: 'coris,huacllan,canis,colquioc,huayllacayan,la primavera,mangas,pacllon,carhuaz,acopampa,amashca,ataquero,san miguel de aco,yungar,san nicolas,yauya,buena vista alta,comandante noel,yautan,corongo,bambas,cusca,la pampa,yanac,yupan,huari,anra,cajay,chavin de huantar,huacachi,huacchis,huachis,huantar,masin,paucas,ponto,rahuapampa,rapayan,san pedro de chana,uco,cochapeti,culebras,huayan,malvas,caraz,huata,huaylas,mato,pamparomas,pueblo libre,santo toribio,yuracmarca,piscobamba,casca,eleazar guzman barron,fidel olivas escudero,llumpa,musga,macate,moro,nepena,samanco,acobamba,alfonso ugarte,quiches,ragash,ranrahirca', R2: 'casma,huarmey', U1: 'chimbote,nuevo chimbote', P2: 'coishco,santa' },
      'apurimac': { U3: 'abancay', R6: 'chacoche,circa,curahuasi,huanipaca,lambrama,pichirhua,san pedro de cachora,tamburco,andarapa,chiara,huancarama,huancaray,huayana,kishuara,pacobamba,pacucha,pomacocha,san antonio de cachi,san miguel de chaccrampa,tumay huaraca,turpo,kaquiabamba,antabamba,el oro,huaquirca,juan espinoza medrano,pachaconas,sabaino,capaya,caraybamba,colcabamba,cotaruse,huayllo,justo apu sahuaraura,pocohuanca,san juan de chacna,sanayca,soraya,tapairihua,tintay,toraya,yanaca,tambobamba,cotabambas,coyllurqui,haquira,mara,curpahuasi,gamarra,huayllati,mamara,micaela bastidas,pataypampa,progreso,turpay,virundo,curasco', R5: 'andahuaylas,pampachiri,san jeronimo,santa maria de chicmo,oropesa,chapimarca,lucre,chincheros,anco huallo,cocharcas,huaccana,ongoy,uranmarca,ranracancha,chuquibambilla,san antonio', R4: 'talavera,chalhuanca,challhuahuacho,santa rosa', R3: 'jose maria arguedas', R7: 'ocobamba,vilcabamba' },
      'arequipa': { U2: 'arequipa,alto selva alegre,cayma,cerro colorado,jacobo hunter,mariano melgar,miraflores,paucarpata,sachaca,socabaya,tiabaya,yanahuara,jose luis bustamante y rivero', P3: 'characato,sabandia', R3: 'chiguata,uchumayo,yura', R4: 'la joya,mollebaya,pocsi,polobaya,quequena,san juan de siguas,san juan de tarucani,santa isabel de siguas,santa rita de siguas,vitor,yarabamba,camana,majes,mollendo', R5: 'jose maria quimper,mariano nicolas valcarcel,mariscal caceres,nicolas de pierola,ocona,quilca,samuel pastor,caraveli,aplao,chilcaymarca,huancarqui,orcopampa,chivay,cabanaconde,iray,cocachacra,dean valdivia,islay,mejia,punta de bombon', R7: 'acari,atico,atiquipa,bella union,cahuacho,chala,chaparra,huanuhuanu,jaqui,lomas,quicacha,yauca,andagua,ayo,chachas,choco,machaguay,tipan,unon,uraca,andaray,yanaquihua,cotahuasi,alca,charcana,huaynacotas,pampamarca,puyca,quechualla,sayla,tauria,tomepampa,toro', R6: 'pampacolca,viraco,achoma,callalli,caylloma,coporaque,huambo,huanca,ichupampa,lari,lluta,maca,madrigal,san antonio de chuca,sibayo,tapay,tisco,tuti,yanque,chuquibamba,cayarani,chichas,rio grande,salamanca' },
      'ayacucho': { U2: 'ayacucho', R4: 'acocro,acos vinchos,chiara,ocros,san jose de ticllas,los morochucos,maria parado de bellido,totos,sancos,carapo,sacsamarca,santiago de lucanamarca,ayahuanco,huamanguilla,iguain,luricocha,santillana,sivia,llochegua,canayre,uchuraccay,anco,chilcas,chungui,luis carranza,santa rosa,samugari,anchihuay,puquio,aucara,cabana,carmen salcedo,chavina,chipao,huac huas,laramate,leoncio prado,llauta,lucanas,ocana,otoca,saisa,san cristobal,san juan,san pedro de palco,santa ana de huaycahuacho,santa lucia,coracora,chumpi,coronel castaneda,pacapausa,pullo,puyusca,san francisco de ravacayco,upahuacho,pausa,colta,corculla,lampa,marcabamba,oyolo,pararca,san javier de alpabamba,san jose de ushua,sara sara,querobamba,chalcos,chilcayoc,huacana,morcolla,paico,san pedro de larcay,san salvador de quije,santiago de paucaray,soras,huancapi,alcamenca,apongo,asquipata,canaria,cayara,colca,huamanquiquia,huancaraylla,huaya,sarhua,vilcanchos,vilcas huaman,accomarca,carhuanca,huambalpa,saurama,vischongo', P3: 'carmen alto,san juan bautista,jesus nazareno,cangallo,huanta,san miguel,ayna,tambo', R3: 'pacaycasa,quinua,santiago de pischa,socos,tambillo,vinchos,andres avelino caceres dorregaray,chuschi,paras,san pedro,belen,concepcion,independencia' },
      'cajamarca': { U2: 'cajamarca,los banos del inca', R4: 'asuncion,chetilla,cospan,encanada,jesus,llacanora,matara,namora,chota,jaen,bellavista,chontali,colasay,huabal,las pirias,pomahuaca,pucara,sallique,san felipe,san jose del alto,chancay', U3: 'magdalena', R5: 'san juan,cajabamba,cachachi,condebamba,sitacocha,celendin,chumuch,cortegana,huasmin,jorge chavez,jose galvez,miguel iglesias,oxamarca,sorochuco,sucre,utco,la libertad de pallan,anguia,chadin,chiguirip,chimban,choropampa,cochabamba,conchan,huambos,lajas,llama,miracosta,paccha,pion,querocoto,san juan de licupis,tacabamba,tocmoche,chalamarca,contumaza,chilete,cupisnique,guzmango,san benito,santa cruz,tantarica,yonan,cutervo,callayuc,choros,cujillo,la ramada,pimpingos,querocotillo,san andres de cutervo,san juan de cutervo,san luis de lucma,santo domingo de la capilla,santo tomas,socota,toribio casanova,bambamarca,chugur,hualgayoc,santa rosa,san ignacio,chirinos,huarango,la coipa,namballe,san jose de lourdes,tabaconas,pedro galvez,eduardo villanueva,gregorio pita,ichocan,jose manuel quiroz,jose sabogal,san miguel,bolivar,calquis,catilluc,el prado,la florida,llapa,nanchoc,niepos,san gregorio,san silvestre de cochan,tongod,union agua blanca,san pablo,san bernardino,san luis,tumbaden,andabamba,catache,chancaybanos,la esperanza,ninabamba,pulan,saucepampa,sexi,uticyacu,yauyucan,santa cruz de toled' },
      'ica': { U3: 'santa cruz,nazca,changuillo,el ingenio,marcona,vista alegre,palpa,llipata,rio grande', U1: 'ica,la tinguina,chincha alta', P2: 'los aquijes,ocucaje,pachacutec,parcona,pueblo nuevo,salas,san jose de los molinos,san juan bautista,santiago,tate,yauca del rosario,alto laran,chavin,chincha baja,el carmen,grocio prado,sunampe,tambo de mora,huancano,independencia,paracas,san andres,san clemente,tupac amaru inca', P1: 'subtanjalla,pisco', R4: 'san juan de yanac,san pedro de huacarpana,tibillo', R3: 'humay' },
      'lima': { U1: 'callao,bellavista,carmen de la legua reynoso,la perla,la punta,ventanilla,lima,ate,barranco,brena,carabayllo,chorrillos,comas,el agustino,independencia,jesus maria,la molina,la victoria,lince,los olivos,magdalena del mar,pueblo libre,miraflores,rimac,san borja,san isidro,san juan de lurigancho,san juan de miraflores,san luis,san martin de porres,san miguel,santa anita,santiago de surco,surquillo,villa el salvador,villa maria del triunfo,barranca,san vicente de canete,huaral,chancay,huacho,hualmay,huaura', U2: 'mi peru', R4: 'santa cruz de andamarca,cajatambo,copa,gorgor,huancapon,manas,atavillos alto,atavillos bajo,aucallama,ihuari,lampian,pacaraos,san miguel de acos,sumbilca,veintisiete de noviembre,laraos,ambar,checras,leoncio prado,paccho,santa leonor,andajes,caujul,cochamarca,navan,pachangara,alis,ayauca,ayaviri,azangaro,cacra,carania,catahuasi,chocos,cochas,colonia,hongos,huampara,huancaya,huangascar,huantan,huanec,lincha,madean,omas,putinza,quinches,quinocay,san joaquin,san pedro de pilas,tanta,tauripampa,tomas,tupe,vinac,vitis', P2: 'ancon,cieneguilla,lurin,pachacamac,pucusana,punta hermosa,punta negra,san bartolo,santa maria del mar,santa rosa,paramonga,pativilca,supe,supe puerto,asia,cerro azul,chilca,imperial,mala,nuevo imperial,quilmana,san antonio,santa cruz de flores', P3: 'chaclacayo,lurigancho,caleta de carquin,santa maria,sayan,vegueta', P1: 'puente piedra', R2: 'canta,arahuay,huamantanga,huaros,lachaqui,san buenaventura,santa rosa de quives,santa cruz de cocachacra,matucana,antioquia,callahuanca,carampoma,chicla,cuenca,huachupampa,huanza,huarochiri,lahuaytambo,langa,mariatana,ricardo palma,san andres de tupicocha,san bartolome,san damian,san juan de iris,san juan de tantaranche,san lorenzo de quinti,san mateo,san mateo de otao,san pedro de casta,san pedro de huancayre,sangallaya,santa eulalia,santiago de anchucaya,santiago de tuna,santo domingo de los olleros,surco', R3: 'calango,coayllo,lunahuana,pacaran,zuniga,oyon,yauyos' },
      'callao': { U1: 'callao,bellavista,carmen de la legua reynoso,la perla,la punta,ventanilla', U2: 'mi peru' },
      'cusco': { U2: 'cusco', R5: 'ccorca,poroy,saylla,anta,ancahuasi,cachimayo,chinchaypujio,huarocondo,limatambo,mollepata,pucyura,zurite,calca,coya,lamay,lares,pisac,san salvador,taray,checacupe,combapata,pitumarca,san pablo,tinta,santo tomas,espinar,urcos,andahuaylillas,huaro,lucre,oropesa,urubamba,chinchero,huayllabamba,machupicchu,maras,ollantaytambo,yucay', U3: 'san jeronimo,san sebastian,santiago,wanchaq', R6: 'acomayo,acopia,acos,mosoc llacta,pomacanchi,rondocan,sangarara,yanatile,yanaoca,sicuani,marangani,san pedro,capacmarca,chamaca,livitaca,llusco,quinota,velille,coporaque,paruro,accha,ccapi,colcha,huanoquite,paccaritambo,paucartambo,caicay,challabamba,colquepata,huancarani,ccarhuayo,ccatca,cusipata,ocongate,quiquijana', R7: 'checca,kunturkanki,langui,layo,pampamarca,quehue,tupac amaru,colquemarca,condoroma,ocoruro,pallpata,pichigua,suyckutambo,alto pichigua,santa ana,echarate,huayopata,maranura,ocobamba,quellouno,kimbiri,santa teresa,vilcabamba,pichari,inkawasi,villa virgen,omacha,pillpinto,yaurisque,kosnipata,camanti,marcapata' },
      'huancavelica': { U2: 'huancavelica', R5: 'acobambilla,conayca,cuenca,huachocolpa,huayllahuara,laria,manta,mariscal caceres,moya,nuevo occoro,pilchaca,vilca,ascension,huando,andabamba,caja,marcas,pomacocha,rosario,anchonga,callanmarca,ccochaccasa,chincho,congalla,huanca huanca,huayllay grande,julcamarca,san antonio de antaparco,santo tomas de pata,secclla,castrovirreyna,arma,aurahua,capillas,chupamarca,cocas,huachos,huamatambo,mollepampa,santa ana,tantara,ticrapo,chinchihuasi,la merced,locroja,paucarbamba,san miguel de mayocc,san pedro de coris,pachamarca,cosme,ayavi,cordova,huayacundo arma,laramarca,ocoyo,pilpichaca,querco,quito arma,san antonio de cusicancha,san francisco de sangayaico,santiago de chocorvos,santiago de quirahuara,santo domingo de capillas,acostambo,acraquia,ahuaycha,colcabamba,daniel hernandez,huaribamba,nahuimpuquio,pazos,quishuar,salcabamba,salcahuasi,san marcos de rocchac,surcubamba,tintay puncu,quichuas,andaymarca', R4: 'acoria,izcuchaca,palca,anta,paucara,lircay,san juan,churcampa,anco,el carmen,huaytara,san isidro,tambo,pampas', R3: 'yauli,acobamba' },
      'huanuco': { U2: 'huanuco,amarilis', P3: 'chinchao,ambo,san rafael,tomay kichwa,la union,jesus', R4: 'churubamba,margos,quisqui,san francisco de cayran,san pedro de chaulan,santa maria del valle,yarumayo,pillco marca,yacus,cayna,colpas,conchamarca,huacar,san francisco,chuquis,marias,pachas,quivilla,ripan,shunqui,sillapata,yanas,huacaybamba,canchabamba,cochabamba,pinra,llata,arancay,chavin de pariarca,jacas grande,jircan,monzon,punchao,punos,singa,tantamayo,daniel alomia robles,hermilio valdizan,luyando,mariano damaso beraun,huacrachuco,cholon,san buenaventura,panao,chaglla,molino,umari,banos,jivia,queropalca,rondos,san francisco de asis,san miguel de cauri,chavinillo,cahuac,chacabamba,aparicio pomares,jacas chico,obas,pampamarca,choras', R3: 'miraflores,rupa rupa,jose crespo y castillo', R6: 'puerto inca,codo del pozuzo,honoria,tournavista,yuyapichis' },
      'loreto': { R5: 'santa cruz,yurimaguas,ramon castilla,pebas', R4: 'alto nanay,fernando lores,indiana,mazan,napo,lagunas,parinari,urarinas,yavari,san pablo,requena,alto tapiche,capelo,emilio san martin,maquia,puinahua,saquena,soplin,tapiche,jenaro herrera,yaquerana,contamana,inahuaya,padre marquez,pampa hermosa,sarayacu,vargas guerra', R6: 'las amazonas,putumayo,teniente manuel clavero,balsapuerto,jeberos,teniente cesar lopez rojas,tigre,trompeteros,barranca,cahuapanas,manseriche,morona,pastaza,andoas,rosa panduro,yaguas', A4: 'iquitos,punchana,belen,san juan bautista', R3: 'torres causana,nauta' },
      'junin': { U1: 'huancayo,chilca,el tambo', R4: 'carhuacallanga,chacapampa,chicche,chongos alto,colca,huasicancha,pariahuanca,pucara,santo domingo de acobamba,aco,andamarca,chambara,cochas,heroinas toledo,manzanares,mariscal castilla,nueve de julio,san jose de quero,san luis de shuaro,vitoc,llocllapampa,masma,masma chicche,molinos,monobamba,paccha,ondores,ulcumayo,coviriali,llaylla,pampa hermosa,pangoa,rio negro,huaricolca,palcamayo,tapo,chacapalpa,huay huay,marcapomacocha,santa barbara de carhuacayan,suitucancha,huachac,san juan de iscos,san juan de jarpa', P3: 'chupuro,hualhuas,huancan,huayucachi,ingenio,pilcomayo,quilcas,san agustin,san jeronimo de tunan,sano,sapallanga,sicaya,viques,concepcion,matahuasi,orcotuna,santa rosa de ocopa,jauja,acolla,apata,ataura,canchayllo,curicaca,el mantaro,huamali,huaripampa,huertas,janjaillo,julcan,leonor ordonez,marco,muqui,muquiyauyo,paca,pancan,parco,pomacancha,ricran,san lorenzo,san pedro de chunan,sausa,sincos,tunan marca,junin,carhuamayo,satipo,la oroya,morococha,santa rosa de sacco,chupaca,ahuac,chongos bajo,huamancaca chico,tres de diciembre', R3: 'cullhuas,huacrapuquio,quichuay,comas,mito,chanchamayo,perene,pichanaqui,yauli,yauyos,mazamari,mazamari pangoa,rio tambo,acobamba,huasahuasi,la union,palca,san pedro de cajas,yanacancha', P2: 'san ramon', U2: 'tarma' },
      'la libertad': { U1: 'trujillo,el porvenir,florencia de mora,la esperanza,victor larco herrera,buenos aires', P1: 'huanchaco', P2: 'laredo,moche,salaverry', R3: 'poroto,simbal', P3: 'ascope,chicama,chocope,magdalena de cao,paijan,razuri,santiago de cao,casa grande,chepen,pacanga,pueblo nuevo,san pedro de lloc,guadalupe,jequetepeque,pacasmayo,san jose,viru,chao,guadalupito', R4: 'bolivar,bambamarca,condormarca,longotea,uchumarca,ucuncha,julcan,calamarca,carabamba,huaso,otuzco,agallpampa,charat,huaranchal,la cuesta,mache,paranday,salpo,sinsicap,usquil,huamachuco,chugay,cochorco,curgos,marcabal,sanagoran,sarin,sartimbamba,santiago de chuco,angasmarca,cachicadan,mollebamba,mollepata,quiruvilca,sitabamba,cascas,lucma,marmot,sayapullo,santa cruz de chuca', R6: 'tayabamba,buldibuyo,chillia,huancaspata,huaylillas,huayo,ongon,parcoy,pataz,pias,santiago de challas,taurija,urpay' },
      'lambayeque': { U2: 'chiclayo,jose leonardo ortiz,la victoria', P3: 'chongoyape,eten,eten puerto,lagunas,monsefu,picsi,pimentel,reque,pomalca,ferrenafe,lambayeque,morrope,san jose', R3: 'nueva arica,oyotun,sana,cayalti,patapo,pucala,tuman,manuel antonio mesones muro,pueblo nuevo,illimo,jayanca,mochumi,pacora,salas,tucume', R4: 'santa rosa,canaris,incahuasi,pitipo,chochope,motupe,olmos' },
      'madre de dios': { U2: 'tambopata', R5: 'inambari', R4: 'las piedras,laberinto,manu,fitzcarrald,madre de dios,huepetuhe,iberia,tahuamanu', R6: 'inapari' },
      'moquegua': { U3: 'moquegua,ilo', R4: 'carumas,cuchumbaya,san cristobal', P5: 'samegua,el algarrobal', R5: 'torata,omate,chojata,coalaque,ichuna,la capilla,lloque,matalaque,puquina,quinistaquillas,ubinas,yunga', P6: 'pacocha' },
      'pasco': { P3: 'chaupimarca,huayllay,ninacaca,simon bolivar,ticlacayan,yanahuanca,oxapampa,chontabamba,huancabamba,villa rica', R4: 'huachon,huariaca,san fco de asis de yarusyacan,tinyahuarco,vicco,chacayan,goyllarisquizga,paucar,san pedro de pillao,santa ana de tusi,tapuc,palcazu,pozuzo,puerto bermudez,constitucion,san francisco de asis de yarusyacan', R3: 'pallanchacra,paucartambo,yanacancha,vilcabamba' },
      'piura': { U2: 'piura,castilla,parinas', P3: 'catacaos,paita,sullana', R4: 'cura mori,el tallan,la arena,la union,las lomas,tambo grande,lagunas,chulucanas,buenos aires,la matanza,morropon,amotape,arenal,colan,la huaca,tamarindo,vichayal,bellavista,ignacio escudero,lancones,marcavelica,miguel checa,querecotillo,el alto,la brea,lobitos,los organos,mancora,sechura,bellavista de la union,bernal,cristo nos valga,vice,rinconada llicuar', U4: 'veintiseis de octubre', R5: 'ayabaca,frias,jilili,montero,pacaipampa,paimas,sapillica,sicchez,suyo,huancabamba,canchaque,el carmen de la frontera,huarmaca,lalaquiz,san miguel de el faique,sondor,sondorillo,chalaco,salitral,san juan de bigote,santa catalina de mossa,santo domingo,yamango' },
      'puno': { R4: 'san antonio,azangaro,achaya,arapa,asillo,chupa,jose domingo choquehuanca,munani,san anton,san jose,tirapata,caminaca,potoni,saman,san juan de salinas,santiago de pupuja,lampa,cabanilla,calapuja,nicasio,ocuviri,paratia,pucara,santa lucia,vilavila,cabana,cabanillas,san miguel', R5: 'vilque,santa rosa,palca,acora,amantani,atuncolla,capachica,chucuito,coata,huata,manazo,paucarcolla,pichacani,plateria,tiquillaca,macusani,ajoyani,ayapata,coasa,corani,crucero,ituata,ollachea,san gaban,usicayos,juli,desaguadero,huacullani,kelluyo,pisacoma,pomata,zepita,ilave,capazo,pilcuyo,conduriri,huancane,cojata,huatasani,inchupalla,pusi,rosaspata,taraco,vilque chico,ayaviri,antauta,cupi,llalli,macari,nunoa,orurillo,umachiri,moho,conima,huayrapata,tilali,putina,ananea,pedro vilca apaza,quilcapuncu,sina,sandia,cuyocuyo,limbani,patambuco,phara,quiaca,san juan del oro,yanahuaya,alto inambari,san pedro de putina punco,yunguyo,anapia,copani,cuturapi,ollaraya,tinicachi,unicachi', U3: 'puno', U2: 'juliaca', P3: 'caracoto' },
      'tacna': { U3: 'tacna', P3: 'alto de la alianza,pocollay,coronel gregorio albarracin lanchipa', R4: 'calana,inclan,pachia', R3: 'ciudad nueva', R5: 'palca,sama,yarada los palos,candarave,cairani,camilaca,curibaya,huanuara,quilahuani,locumba,ilabaya,ite,toquepala,tarata,estique,sitajara,susapaya,tarucachi,ticaco', R6: 'chucatamani,estique pampa' },
      'san martin': { R4: 'moyobamba,bellavista,buenos aires,el porvenir,juan guerra,tocache', R5: 'calzada,habana,jepelacio,soritor,yantalo,alto biavo,bajo biavo,huallaga,san pablo,san rafael,santa rosa,saposoa,alto saposoa,el eslabon,piscoyacu,sacanche,tingo de saposoa,lamas,cunumbuqui,pinto recodo,rumisapa,juanjui,campanilla,huicungo,picota,caspisapa,pucacaca,san cristobal,san hilarion,rioja,awajun,elias soplin vargas,nueva cajamarca,pardo miguel,posic,cacatachi', R6: 'san jose de sisa,agua blanca,san martin,shatoja,alonso de alvarado,barranquita,caynarachi,san roque de cumbaza,shanao,tabalosos,zapatero,pachiza,pajarillo,pilluana,shamboyacu,tingo de ponasa,tres unidos,san fernando,yorongos,yuracyacu,alberto leveau,chazuta,chipurana,huimbayoc,papaplaya,san antonio,sauce,shapaja,nuevo progreso,polvora,shunte,uchiza', U2: 'tarapoto', U4: 'la banda de shilcayo,morales' },
      'tumbes': { U2: 'tumbes', P3: 'corrales', R4: 'la cruz,pampas de hospital,san jacinto,san juan de la virgen,zorritos,zarumilla,aguas verdes', R5: 'casitas,canoas de punta sal,matapalo,papayal' },
      'ucayali': { U2: 'calleria', R4: 'campoverde,iparia,nueva requena,padre abad,irazola,curimana,neshuya,alexander von humboldt', R6: 'masisea,raymondi,sepahua,tahuania,yurua,purus', P3: 'yarinacocha,manantay' } } },
    // H&R (archivo «PLAZOS HR», 27/12/2026): por departamento y distrito. La letra es la zona (U urbano, P periférico, R rural) y el número, los días hábiles.
    // El archivo trae dos veces Sullana y Castilla, con 4 y con 3 días: vale la primera fila, 4.
    c3: { sab: true, txt: '2 a 5 días hábiles según el distrito', zonas: [], ret: 2,
      // Tras el guion bajo, los días de retorno del archivo completo (27/12/2026). Los 7 de Zarumilla y Contralmirante Villar vienen en blanco: el doble (ret), igual que Lima.
      // H&R no informa devoluciones: se anotan a mano en verif (dv y f).
      // Lo que el archivo no trae (Guiuliano, 27/12/2026): el plazo más común de su provincia; Huarmey como Casma y Mancos (Yungay) como la sierra de Áncash, que es Independencia; Lima y Callao, como SCHARFF.
      prov: { '4': 'zarumilla|tumbes', '5': 'contralmirante villar|tumbes', '2_6': 'trujillo|la libertad', '3_8': 'paita|piura,sullana|piura,santa|ancash,huarmey|ancash', '4_8': 'piura|piura,casma|ancash,sanchez carrion|la libertad,sechura|piura', '4_6': 'tumbes|tumbes,ascope|la libertad,viru|la libertad,chepen|la libertad,pacasmayo|la libertad,chiclayo|lambayeque,lambayeque|lambayeque', '5_8': 'talara|piura,ferrenafe|lambayeque,otuzco|la libertad,santiago de chuco|la libertad,bolivar|la libertad,julcan|la libertad,gran chimu|la libertad,ayabaca|piura,morropon|piura,huancabamba|piura,yungay|ancash', '5_12': 'pataz|la libertad' }, dd: {
      'piura': { P4_6: 'catacaos,paita,sullana', U4_6: 'castilla,parinas,piura,veintiseis de octubre', R3_8: 'amotape,arenal,colan,cura mori,ignacio escudero,la arena,la huaca,la union,lancones,las lomas,marcavelica,miguel checa,morropon,querecotillo,tamarindo,tambo grande,vichayal', R5_8: 'ayabaca,bellavista,bellavista de la union,canchaque,chalaco,el tallan,frias,huancabamba,huarmaca,jilili,lagunas,lalaquiz,lobitos,los organos,mancora,montero,pacaipampa,paimas,salitral,san juan de bigote,san miguel de el faique,santa catalina de mossa,santo domingo,sapillica,sechura,sicchez,sondor,sondorillo,suyo,yamango', R4_8: 'bernal,buenos aires,chulucanas,cristo nos valga,el alto,el carmen de la frontera,la brea,la matanza,rinconada llicuar,vice' },
      'tumbes': { P4_6: 'corrales', U4_6: 'tumbes', R4: 'aguas verdes,matapalo,papayal,zarumilla', R5: 'canoas de punta sal,casitas,zorritos', R4_6: 'la cruz,pampas de hospital,san jacinto,san juan de la virgen' },
      'ancash': { P4_6: 'coishco,santa', U2_6: 'chimbote,nuevo chimbote', R3_8: 'caceres del peru,casma,moro,nepena,huarmey', R5_8: 'macate,independencia,mancos', R4_8: 'yautan' },
      'la libertad': { P4_6: 'ascope,casa grande,chao,chepen,chicama,chocope,guadalupe,guadalupito,jequetepeque,magdalena de cao,pacanga,pacasmayo,paijan,pueblo nuevo,razuri,san jose,san pedro de lloc,santiago de cao,viru', P2_2: 'huanchaco', P3_4: 'laredo,moche,salaverry', R4_6: 'buenos aires', U2_6: 'el porvenir,florencia de mora,la esperanza,trujillo,victor larco herrera', R5_8: 'agallpampa,angasmarca,bambamarca,bolivar,cachicadan,calamarca,carabamba,cascas,charat,condormarca,huaranchal,huaso,la cuesta,lucma,mache,marmot,mollebamba,mollepata,paranday,salpo,santa cruz de chuca,sarin,sartimbamba,sayapullo,sinsicap,sitabamba,uchumarca,ucuncha', R5_12: 'buldibuyo,huaylillas,huayo,ongon,pias,santiago de challas,taurija,urpay', R3_12: 'chillia,huancaspata,parcoy,pataz,tayabamba', R4_8: 'chugay,cochorco,curgos,huamachuco,julcan,marcabal,otuzco,sanagoran,usquil,victor larco', R3_8: 'longotea,quiruvilca,santiago de chuco', R5_6: 'poroto', R3_6: 'simbal' },
      'lambayeque': { P4_6: 'chongoyape,eten,eten puerto,ferrenafe,lagunas,lambayeque,monsefu,morrope,picsi,pimentel,pomalca,reque,san jose,pueblo nuevo', U2_4: 'chiclayo,jose leonardo ortiz,la victoria', R5_8: 'canaris,incahuasi', R4_6: 'cayalti,illimo,jayanca,mochumi,nueva arica,oyotun,pacora,patapo,pucala,salas,sana,tucume,tuman', R4_8: 'chochope,motupe,olmos,santa rosa', R5_6: 'manuel antonio mesones muro', P4_8: 'pitipo' } } } }; // SERGIO: 1 día para todos sus destinos (27/12/2026)
  const AMB = k => [{ U: 'Urbano', P: 'Periférico', R: 'Rural', A: 'Aéreo' }[k[0]], +k[1], ...(k[3] ? [+k.slice(3)] : [])]; // zona, días de entrega y, si el archivo lo trae, días de retorno
  for (const c of Object.values(PLAZOS)) { c.de = {}; for (const [z, n, l] of c.zonas) for (const d of l.split(',')) c.de[norm(d)] = [z, n];
    for (const [dep, g] of Object.entries(c.dd || {})) for (const [k, l] of Object.entries(g)) for (const d of l.split(',')) c.de[d + '|' + dep] = AMB(k);
    for (const [k, v] of Object.entries(c.pr || {})) c.de[k] = AMB(v);
    for (const [n, l] of Object.entries(c.prov || {})) for (const p of l.split(',')) c.de['*' + p] = ['', ...n.split('_').map(Number)]; }
  // El distrito Ate mezcla dos zonas: Huaycán y Santa Clara son periferia y solo se reconocen por la dirección.
  const subzona = (dis, dir) => norm(dis) !== 'ate' ? '' : /\bhuaycan\b/.test(norm(dir)) ? 'Huaycan' : /\b(santa|sta) clara\b/.test(norm(dir)) ? 'Santa Clara' : '';
  const plazoDe = (c, ds, z) => {
    const P = PLAZOS[c]; if (!P) return null; if (P.todo) return P.todo; if (z && P.de[norm(z)]) return P.de[norm(z)];
    const q = String(ds || '').split(','), dep = q.length > 1 ? norm(q.at(-1)) : '', d = norm(q[0]);
    if (P.dd) return P.de[`${d}|${dep}|${norm(z)}`] || P.de[d + '|' + dep] || (P.prov && (/^(lima|callao)$/.test(dep) ? plazoDe('c2', ds, z) : P.de[`*${norm(z)}|${dep}`])) || null;
    return dep && dep !== 'lima' && dep !== 'callao' ? P.deps[dep] || null : P.de[d] || P.de[d.replace(/ lima$/, '')] || null;
  };
  const mas = (f, n) => new Date(Date.parse(f.slice(0, 10)) + n * 864e5).toISOString().slice(0, 10), FER = {};
  const feriado = f => {
    const y = +f.slice(0, 4); if (!FER[y]) {
      const a = y % 19, b = Math.floor(y / 100), c = y % 100, h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30, l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), t = h + l - 7 * m + 114;
      const pas = `${y}-${p2(Math.floor(t / 31))}-${p2(t % 31 + 1)}`;
      FER[y] = new Set([...'01-01 05-01 06-07 06-29 07-23 07-28 07-29 08-06 08-30 10-08 11-01 12-08 12-09 12-25'.split(' ').map(x => `${y}-${x}`), mas(pas, -3), mas(pas, -2)]);
    }
    return FER[y].has(f);
  };
  const habil = (f, sab = true) => { const d = new Date(f + 'T00:00:00Z').getUTCDay(); return d !== 0 && (sab || d !== 6) && !feriado(f); };
  // Último día del plazo: n días hábiles después de la salida (la salida es el día 0).
  const vence = (f, n, sab) => { let d = f.slice(0, 10); while (n > 0) { d = mas(d, 1); if (habil(d, sab)) n--; } return d; };

  // Plazo de retorno: corre desde que el envío queda en devolución (s) hasta que la caja vuelve al almacén (f). No toca el OTD.
  const retorno = (c, ds, z, s, f, dia) => {
    const P = PLAZOS[c], pz = P?.ret && s && plazoDe(c, ds, z); if (!pz) return null;
    const n = pz[2] ?? pz[1] * P.ret, vt = vence(s, n, P.sab); return { s: s.slice(0, 10), n, vt, f: f ? f.slice(0, 10) : '', ok: f ? f.slice(0, 10) <= vt : vt >= dia ? null : false };
  };

  // Resumen de retornos de un courier, una vez por guía: n con plazo ya resuelto o vencido, ok volvieron a tiempo, venc siguen fuera y ya vencieron.
  const retornos = (c, pedidos) => {
    const m = new Map(); for (const p of pedidos) { if (p.c === c && p.ret) m.set(p.k, p.ret); for (const r of p.inv || []) if (r.src === c && r.ret) m.set('i' + clave(r.g), r.ret); }
    const l = [...m.values()].filter(r => r.ok !== null); return { n: l.length, ok: l.filter(r => r.ok).length, venc: l.filter(r => !r.f).length };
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
      sal.forEach((g, i) => g.forEach(p => { p.sal = sal; p.ns = i + 1; if (i < sal.length - 1) { p.sig = sal.at(-1); p.tarde = p.vence = false; p.quieto = 0;
        // La guía quedó sin movimientos porque el pedido salió con otra: no es «Sin reporte». sa: el archivo del courier aún no la cubría, no entra al cumplimiento.
        if (/^sin(reporte|archivo)$/.test(p.st)) { p.sa = p.st === 'sinarchivo'; p.st = 'sinotra'; } } }));
    }
  }
  // Por qué salió otra vez. casos: {pedido: [[tipo, fecha del reclamo, guía nueva]]}, del Cuadro de Atención.
  // rz = [tipo, fecha]. Primero el caso registrado: 'errado', 'faltante' o 'falla', y luego la guía anotada en REPROGRAMACIONES ('repro'). Si no hay y la salida anterior ya estaba entregada,
  // 'producto' (faltante o cambio de mano a mano); si no, 'repro'. Otra guía de la misma salida no es un reenvío y no lleva motivo.
  // Un caso con fecha imposible solo se usa si hubo un único reenvío, y sin su fecha.
  const TIPOS = ['errado', 'faltante', 'falla'];
  function motivar(pedidos, casos) {
    // Guía anotada en REPROGRAMACIONES. H&R y SCHARFF la reportan con otro número, así que esas van por pedido y fecha.
    const anotada = p => (casos[clave(p.p)] || []).find(x => x[0] === 'repro' && p.f && (p.g.some(g => clave(g) === clave(x[2])) || /^(HR|SCH)/.test(x[2]) && p.c === (x[2][0] === 'H' ? 'c3' : 'c2') && dias(x[1], p.f.slice(0, 10)) >= -1 && dias(x[1], p.f.slice(0, 10)) <= 10));
    const rev = new Set((casos.revisados || []).map(x => clave(x[2]))); // guías que Guiuliano ya revisó y saca de «No figuran en planta»
    for (const p of pedidos) {
      if (p.sinPlanta && CERRADOS.includes(p.st) && p.g.some(g => rev.has(clave(g)))) p.rev = true;
      const an = anotada(p); if (p.sinPlanta && (an || (casos[clave(p.p)] || []).some(x => TIPOS.includes(x[0]) && x[1] && dias(x[1], p.f.slice(0, 10)) >= -1))) p.re = true; // salió la primera vez antes de lo que cubre planta
      if ((p.sal?.length || 1) < 2 && (casos[clave(p.p)] || []).some(x => x[0] === 'espera')) p.esp = true; // espera guía para volver a salir
      const i = (p.ns || 1) - 1; if (!i && !p.re) continue;
      const ant = i ? p.sal[i - 1] : [], d0 = i ? ant[0].f.slice(0, 10) : p.ant?.[1] || '', f = p.f.slice(0, 10), l = casos[clave(p.p)] || [], q = l.filter(c => TIPOS.includes(c[0])), mia = x => x[2] && p.g.some(g => clave(g) === clave(x[2]));
      const c = q.find(mia) || q.find(x => x[1] && x[1] >= d0 && dias(x[1], f) >= -1) || an;
      p.rz = c ? [c[0], c[0] === 'repro' ? '' : c[1]] : q.length && (p.sal?.length || 1) <= 2 ? [q[0][0], ''] : i && p.sal[i - 1].every(x => x.st === 'entregado') ? ['producto', ''] : i || p.ant ? ['repro', ''] : null;
    }
  }
  function cruzar(datos, cfg, dia = hoy(), verif = {}) {
    const planta = {}, rep = [], corte = {}, desde = {}, ultS = {}, inv = new Map(), porR = new Map(), porG = new Map(), porP = new Map();
    const add = (m, k, x) => { if (k) m.has(k) ? m.get(k).push(x) : m.set(k, [x]); };
    for (const [id, rows] of Object.entries(datos)) {
      const src = id.split('-')[0];
      if (src === 'casos') continue;
      if (src === 'planta') Object.assign(planta, rows);
      else for (const r of Object.values(rows)) { if (r.li) { add(inv, clave(r.p), { ...r, src }); continue; } const x = { ...r, src, st: clasificar(r.e, cfg.estados), usado: false }; rep.push(x); add(porG, clave(r.g), x); if (r.rt) add(porR, clave(r.rt), x); if (r.f && r.f.slice(0, 10) > (corte[src] || '')) corte[src] = r.f.slice(0, 10); const ini = (r.s || r.f || '').slice(0, 10); if (ini && ini < (desde[src] || '9')) desde[src] = ini; if (r.x && r.s.slice(0, 10) > (ultS[src] || '')) ultS[src] = r.s.slice(0, 10); add(porP, clave(r.p), x); }
    }
    const cour = Object.fromEntries(cfg.couriers.map(c => [c.id, c])), pedidos = [];
    const armarPedido = (k, o, l, falta, sinPlanta) => {
      l.sort((a, b) => PEOR.indexOf(a.st) - PEOR.indexOf(b.st) || cmp(b.f, a.f));
      const x = l[0]; let st = x ? x.st : 'sinreporte'; if (falta && PEOR.indexOf(st) > 3) st = 'sinreporte';
      // Sin reporte solo cuenta si el archivo del courier ya cubre esa salida: hasta 2 días antes de su último movimiento y no después de la última salida que registró.
      if (!x && o.c && (!corte[o.c] || (o.f && (dias(o.f, corte[o.c]) < 2 || o.f < desde[o.c] || o.f > (ultS[o.c] || '9'))))) st = 'sinarchivo';
      const rk = clave(o.g?.[0] || x?.g) || k, vf = !CERRADOS.includes(st) && CERRADOS.includes(verif[rk]?.r) ? verif[rk] : null; if (vf) st = vf.r;
      const vd = verif[rk], pd = vd?.r === 'pordevolver' && !CERRADOS.includes(st); if (pd) st = 'incidencia'; // en devolución, anotado a mano
      const c = x ? x.src : o.c || '', cerrado = CERRADOS.includes(st), f = o.f || x?.s || '';
      const pz = plazoDe(c, o.ds || x?.ds, o.z), plazo = pz ? pz[1] : cour[c]?.plazo ?? 3, vt = !f ? '' : pz ? vence(f, plazo, PLAZOS[c].sab) : mas(f, plazo);
      const fe = pd ? vd.dv || '' : vf ? vf.f || '' : st === 'entregado' ? l.map(y => y.f).sort().at(-1) : x?.f || '';
      const dd = !f ? null : cerrado ? (fe ? Math.max(0, dias(f, fe)) : null) : dias(f, dia);
      pedidos.push({ k, rk, man: !!vf || pd, dv: vd?.dv && (pd || st === 'devuelto') ? vd.dv : '', dvf: st === 'devuelto' ? vd?.f || fe : '', nk: clave(o.p) || k, p: o.p || x?.p || x?.g || '', g: o.g?.length ? o.g : x?.g ? [x.g] : [], cl: o.cl || x?.cl || '', ds: o.ds || x?.ds || '', z: o.z || '', f, c,
        otro: !!(x && o.c && x.src !== o.c), ca: o.c, st, e: pd ? 'Por devolver' : x?.e || '', d: pd ? '' : motivo(x?.d), m: x?.m || '', fe, dd, plazo, zn: pz?.[0] || '', hb: !!pz, vt, qd: vt ? dias(dia, vt) : null, vis: x?.v?.length || 0, sinPlanta: !!sinPlanta, ant: o.ant || null, can: !!o.can,
        quieto: !cerrado && x?.f ? dias(x.f, dia) : 0, tarde: !cerrado && st !== 'sinarchivo' && dd != null && vt < dia,
        vence: !cerrado && st !== 'sinarchivo' && dd != null && vt >= dia && dias(dia, vt) <= 1, aTiempo: st === 'entregado' && dd != null ? fe.slice(0, 10) <= vt : null, rep: l });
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
    for (const p of pedidos) { const l = inv.get(clave(p.p)); if (l) p.inv = l.map(r => ({ ...r, ret: r.e === 'Anulado' ? null : retorno(r.src, p.ds, p.z, r.s, r.e === 'Entregado' ? r.f : '', dia) }));
      if (p.dv) p.ret = retorno(p.c, p.ds, p.z, p.dv, p.dvf, dia); const y = !p.dv && (p.st === 'devuelto' || p.e === 'Por devolver') && p.rep.find(r => r.dv); if (y) p.ret = retorno(p.c, p.ds, p.z, y.dv, p.st === 'devuelto' ? p.fe : '', dia); }
    // Reenvío: la guía no está en el archivo de planta, pero su pedido sí, con otra guía.
    const enPl = new Set(pedidos.filter(p => !p.sinPlanta).map(p => clave(p.p))); for (const p of pedidos) if (p.ant || p.sinPlanta && enPl.has(clave(p.p))) p.re = true;
    enlazar(pedidos); motivar(pedidos, datos['casos-00'] || {});
    return { pedidos, corte, hayPlanta: Object.keys(planta).length > 0 };
  }

  /* Cumplimiento: de los pedidos cuyo plazo ya terminó, cuántos se entregaron dentro de él. Los que siguen abiertos cuentan
     como incumplidos; devueltos, anulados y sin clasificar no entran. semanas: por lunes de la semana de salida. */
  function eficiencia(l, dia = hoy()) {
    const sem = {}, ds = []; let ok = 0, n = 0;
    for (const p of l) {
      if (p.st === 'entregado' && p.dd != null) ds.push(p.dd);
      if (!p.f || p.sa || ['sinarchivo', 'devuelto', 'anulado', 'sinclas'].includes(p.st) || (p.st === 'entregado' && p.dd == null) || p.vt >= dia) continue;
      const bien = p.st === 'entregado' && p.fe.slice(0, 10) <= p.vt, d = new Date(p.f.slice(0, 10) + 'T00:00:00Z');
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
  const PASO = { ruta: 'En ruta, sin otro motivo', courier: 'En almacén del courier', incidencia: 'Incidencia sin detalle', sinclas: 'Por clasificar', sinreporte: 'El courier nunca lo registró', sinotra: 'Salió con otra guía' };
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
  /* ---------- reporte de H&R con estado (desde el 29/12/2026): una fila por guía con su último estado y el día ----------
     REZAGADO: visita fallida o devolución; si sigue sin entregarse, está por devolver (Guiuliano, 29/12/2026).
     Una dirección con «;» corre las columnas: por eso las 12 últimas se leen desde el final. */
  const RANGO = ['Recolectado en planta', 'Admitido en almacén del courier', 'Despachado a destino', 'Arribado a la ciudad de destino', 'En ruta', 'Entregado'];
  const HR_EST = { 'despachado a destino': RANGO[2], 'arribado en destino': RANGO[3], 'salio a ruta': RANGO[4], 'entregado': RANGO[5] };
  const HR_COL = ['n guia', 'n pedido', 'remito', 'estado', 'fecha estado', 'fecha recepcion', 'on time'];
  const cab = h => norm(h).replace(/[^a-z ]/g, '').replace(/ +/g, ' ').trim();
  const esEstadoHR = t => { const h = t.slice(0, 2000).split(/\r?\n/)[0].replace(/^\ufeff/, '').split(/[;,\t]/).map(cab); return HR_COL.every(c => h.includes(c)); };
  function estadoHR(t) {
    const li = t.replace(/^\ufeff/, '').split(/\r?\n/), d = li[0].includes(';') ? ';' : li[0].includes('\t') ? '\t' : ',';
    const filas = d === ',' ? csv(t.replace(/^\ufeff/, '')) : li.map(l => l.split(d)), H = filas[0].map(cab), n = H.length, evs = [], rows = {}; let partidas = 0, sinId = 0, internos = 0;
    for (const f of filas.slice(1)) {
      if (!f.some(c => c.trim())) continue;
      if (/^\d{6,}$/.test(f[0].trim())) evs.push([...f]);
      else if (evs.length && evs.at(-1).length < n) { const u = evs.at(-1); u.push(u.pop() + f[0], ...f.slice(1)); partidas++; } // dirección cortada en dos filas
      else sinId++;
    }
    for (const f of evs) {
      const v = c => { const i = H.indexOf(c); return texto(f[i > 8 ? f.length - (n - i) : i]).replace(/^"|"$/g, ''); }, g = v('n guia');
      if (/^pedido/i.test(v('n pedido'))) { internos++; continue; } // fila de plantilla
      const cr = v('estado'), z = /^rezagad/.test(norm(cr)), e = z ? 'Por devolver' : HR_EST[norm(cr)] || cr, de = z ? 'Rezagado: visita fallida o devolución' : '', s = fecha(v('fecha recepcion')).slice(0, 10), fe = fecha(v('fecha estado')).slice(0, 10);
      rows[clave(g)] = { g, p: /^\d+$/.test(v('n pedido')) ? v('n pedido') : '', e, f: fe || s, d: de, h: [...(s ? [[s, RANGO[0]]] : []), [fe, e, ...(de ? [de] : [])]], cl: v('destino').replace(/\s+/g, ' ').slice(0, 80), ds: [v('distrito'), v('departamento')].filter(Boolean).join(', ').slice(0, 60), s, m: '', rt: v('remito'), ...(z && fe ? { dv: fe } : {}), hr: fe ? 1 : 2 };
    }
    return { rows, total: evs.length, internos, partidas, sinId, sinFecha: 0 };
  }
  /* ---------- reporte de visitas de H&R (desde el 30/12/2026): una fila por guía de planta, con hasta tres visitas ----------
     Trae la guía de planta (HR-…), no la del courier: por eso solo completa guías ya cargadas (vh) y no crea nuevas. */
  const VHR_COL = ['guia', 'estado actual', 'fecha estado', 'nro visitas', 'primera visita', 'resultado visita 1', 'pedido nro'];
  const cabV = h => norm(h).replace(/[^a-z0-9 ]/g, '').trim(), esVisitasHR = t => { const h = t.slice(0, 2000).split(/\r?\n/)[0].replace(/^\ufeff/, '').split(/[;,\t]/).map(cabV); return VHR_COL.every(c => h.includes(c)); };
  const VHR_OK = /^(titular|familiar|contado|empleado|hijo|otros)$/; // quién recibió: esa visita fue la entrega
  const VHR_MOT = [[/viaje/, 'Cliente de viaje'], [/direccion incompleta|damos con (la|su) direccion/, 'Dirección incompleta'], [/no (la|lo) conoce/, 'Cliente desconocido en la dirección'], [/otra direccion|no vive/, 'Cliente cambió de dirección'], [/peligros/, 'Zona peligrosa'], [/no hacer|no (la )?realizo|no hizo/, 'Cliente no reconoce el pedido'], [/no permite/, 'Rechazado por el cliente'],
    [/ausente|encuentr|encontr|encotr|nadi|no esta|no contest|no contet|no conteda|no estaba|no estar|esta en|evento|cerrado|repro|respond/, 'Cliente ausente']];
  function visitasHR(t) {
    t = t.replace(/^\ufeff/, ''); const filas = csv(t), H = {}, rows = {}; let total = 0, sinId = 0, internos = 0;
    filas[0].forEach((h, i) => H[cabV(h)] = i);
    for (const f of filas.slice(1)) {
      if (!f.some(c => texto(c))) continue; total++;
      const v = c => texto(f[H[c]]), D = c => fecha(v(c)).slice(0, 10), g = v('guia');
      if (/^pedido/i.test(v('pedido nro'))) { internos++; continue; } if (!g) { sinId++; continue; }
      const cr = norm(v('estado actual')), z = /^rezagad/.test(cr), e = z ? 'Por devolver' : HR_EST[cr] || v('estado actual'), fe = D('fecha estado'), de = z ? 'Rezagado: visita fallida o devolución' : '', vis = [];
      const L = [['primera visita', 'resultado visita 1'], ['segunda visita', 'resultado visita 2'], ['tercera visita', 'resultado visita 3']].map(([a, b]) => [D(a), norm(v(b)).replace(/_/g, ' ')]).filter(x => x[0]);
      if (e === 'Entregado') L.pop(); // la última visita es la entrega
      for (const [x, n] of L) if (n && !VHR_OK.test(n) && !vis.some(y => y[0] === x)) vis.push([x, VHR_MOT.find(m => m[0].test(n))?.[1] || 'Cliente no disponible']);
      rows[clave(g)] = { g: '', p: '', e, f: fe, d: de, h: fe ? [[fe, e, ...(de ? [de] : [])]] : [], ...(z && fe ? { dv: fe } : {}), hr: fe ? 1 : 2, vh: vis };
    }
    return { rows, total, internos, partidas: 0, sinId, sinFecha: 0 };
  }
  function unirVisitas(v, { vh, ...n }) {
    const r = final(v.e) || !n.f ? { ...v } : unirCourier(v, n); if (!vh.length) return r;
    const vis = [...(r.v || [])], h = [...(r.h || [])];
    for (const [x, m] of vh) {
      if (!vis.some(y => y[0] === x)) vis.push([x, m]);
      if (h.some(y => y[1] === 'Incidencia' && y[0].slice(0, 10) === x)) continue;
      const i = h.findIndex(y => y[0].slice(0, 10) > x || y[0].slice(0, 10) === x && ['Entregado', 'Por devolver'].includes(y[1])); h.splice(i < 0 ? h.length : i, 0, [x, 'Incidencia', m]);
    }
    r.v = vis.sort((a, b) => a[0] < b[0] ? -1 : 1); r.h = h.slice(-10); return r;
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
      rows[clave(g)] = { p: v('pedido exigo'), g: [g], c: PREF[pre] || '', cl: v('destinatario').slice(0, 60), ds: [v('distrito'), v('departamento')].filter(Boolean).join(', ').slice(0, 50), f: fecha(f[H['fecha courier']]).slice(0, 10) }; const pr = norm(v('provincia')), z = PREF[pre] === 'c2' ? subzona(v('distrito'), v('direccion entrega') + ' ' + v('referencia')) : PLAZOS[PREF[pre]]?.pr?.[`${norm(v('distrito'))}|${norm(v('departamento'))}|${pr}`] || (PLAZOS[PREF[pre]]?.prov && !plazoDe(PREF[pre], v('distrito') + ', ' + v('departamento'))) ? pr : ''; if (z) rows[clave(g)].z = z;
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
    'mal ruteo': 'Incidencia', 'visitado sin entrega': 'Incidencia', 'incidencia en ruta': 'Incidencia', 'devolucion al shipper': 'Devuelto', 'ge cancelada': 'Anulado', 'envio siniestrado': 'Envío siniestrado', 'entrega parcial': 'Entrega parcial', 'reingreso': 'Reingreso al almacén del courier' };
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
      if (e === 'Incidencia') d = ea === 'mal ruteo' ? 'Error de ruta del courier' : mot(det);
      if (/^dv /.test(norm(v('motivo gest'))) && !CERRADOS.includes(clasificar(e))) { const y = D('fecha gest'); e = 'Por devolver'; if (y > fe && y <= dia) u = y; }
      const dv = /^dv /.test(norm(v('motivo gest'))) && ['Por devolver', 'Devuelto'].includes(e) ? D('fecha gest') : '';
      if (fe > dia) { if (e === 'En ruta') e = lleg; prog = fe; u = h.map(y => y[0]).sort().at(-1) || s; } // el courier ya anotó un reparto futuro: todavía no sale
      if (prog && !CERRADOS.includes(clasificar(e))) d = d || `Reparto programado para el ${prog.slice(8)}/${prog.slice(5, 7)}`;
      const ya = h.some(y => y[0].slice(0, 10) === u.slice(0, 10) && y[1] === e && e !== 'Entregado'); if (!ya) pon(u, e, d);
      h.sort((a, b) => cmp(a[0], b[0]));
      const r = rows[clave(g)] = { g, p, e, f: u, d, h, cl: v('destintario').slice(0, 60), ds: [v('distrito'), v('departamento')].filter(Boolean).join(', ').slice(0, 50), s }; for (const q of ['cl', 'ds', 's']) if (!r[q]) delete r[q]; if (vis.length) r.v = vis; if (dv && dv <= dia) r.dv = dv;
    }
    return { rows, total, sinId, sinIngreso, inversa, sinFecha: 0 };
  }

  const reconoce = t => esMoova(t) || esHitos(t) || esEstadoHR(t) || esVisitasHR(t), leerFormato = t => esMoova(t) ? moova(t) : esVisitasHR(t) ? visitasHR(t) : esEstadoHR(t) ? estadoHR(t) : hitos(t);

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
  return { PLAZOS, retorno, retornos, plazoDe, subzona, habil, vence, crearAcceso, cifrar, descifrar, SHARDS, COURIERS, ESTADOS, CONFIG, norm, clave, texto, shard, fecha, dias, hoy, campos, mapear, filaEncabezado, clasificar, leer, unir, cruzar, eficiencia, grupo, zona, motivo, esPlanta, leerPlanta, esSergio, leerSergio, esUrbano, leerUrbano, csv, reconoce, leerFormato, comprimir, abrir, CERRADOS };
})();
if (typeof module !== 'undefined') module.exports = Core;
