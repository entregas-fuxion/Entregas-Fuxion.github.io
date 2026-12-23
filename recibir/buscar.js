/* Busca una caja por lo que lee la pistola. Se usa igual en la página y en Node.
   Fila del índice: [k, pedido, [otras claves], courier, estado, fecha, cliente, destino, detalle, retorno]
     k = clave de la primera guía de planta (la misma de verif/<k> del panel); en logística inversa, 'LI-'+guía.
     estado = pd (por devolver), li (logística inversa abierta), lix (logística inversa ya cerrada) o el del panel.
     estado ant = primera salida de un pedido que volvió a salir (el detalle dice con qué guía).
     cliente y destino solo van en lo que sigue abierto.
   recibidos/<k>  {k, c:lo que leyó la pistola, p, g, co, st:estado al recibir, fe, cl, at, por}   si no se identificó: k '' e id 'SIN-'+código */
const Buscar = (() => {
  const COU = { c1: 'URBANO', c2: 'SCHARFF', c3: 'H&R', c4: 'SERGIO' };
  const ESTADO = { pd: 'Por devolver', li: 'Logística inversa', lix: 'Logística inversa, ya cerrada', entregado: 'Entregado', ruta: 'En ruta', courier: 'En almacén del courier', incidencia: 'Incidencia', devuelto: 'Devuelto', anulado: 'Anulado', sinreporte: 'Sin reporte', sinotra: 'Salió con otra guía', sinarchivo: 'Esperando reporte del courier', sinclas: 'Por clasificar', ant: 'Primera salida', viejo: 'Salió antes de noviembre' };
  const RANGO = ['pd', 'li', 'incidencia', 'devuelto', 'ant', 'ruta', 'courier', 'sinclas', 'sinreporte', 'sinarchivo', 'sinotra', 'anulado', 'lix', 'entregado'];
  const CO = { WYB: 'c1', SCH: 'c2', HR: 'c3', ESP: 'c4' };
  const clave = s => String(s ?? '').normalize('NFD').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=.)/, '');
  const guia = k => String(k).replace(/^LI-/, '').replace(/^(HR|SCH|ESP)(R?\d+)$/, '$1-$2');
  function indice(bloques) {
    const m = new Map(), add = (k, f) => { if (!k) return; const l = m.get(k); l ? l.includes(f) || l.push(f) : m.set(k, [f]); };
    for (const filas of bloques) for (const f of filas) { add(f[0].replace(/^LI-/, ''), f); add(clave(f[1]), f); for (const x of f[2]) add(x, f); }
    return m;
  }
  // Primero el código completo; si no está, los números de guía o pedido que traiga dentro (códigos con número de bulto, QR con link).
  function buscar(m, codigo) {
    const k = clave(codigo); let l = m.get(k);
    if (!l) { const s = new Set(), t = String(codigo).toUpperCase().replace(/['´`¿?_]/g, '-');
      for (const re of [/WYB\d{9}/g, /(?:SCH|HR|ESP)[^A-Z0-9]?R?\d{4,7}/g, /(?<!\d)\d{10}(?!\d)/g, /(?<!\d)\d{8}(?!\d)/g]) for (const x of t.match(re) || []) for (const f of m.get(clave(x)) || []) s.add(f);
      if (!s.size && /^\d{7}$/.test(k)) for (const p of ['HR', 'SCH', 'ESP']) for (const f of m.get(p + k) || []) s.add(f);
      l = [...s]; }
    return [...l].sort((a, b) => RANGO.indexOf(a[4]) - RANGO.indexOf(b[4]) || (a[5] < b[5] ? 1 : -1));
  }
  // Guías de salidas anteriores a las que están cargadas (desde el 31/10/2026): se reciben, pero no hay pedido que mostrar.
  function vieja(codigo) {
    const x = String(codigo).toUpperCase().match(/(WYB)(\d{9})|(HR|SCH|ESP)[^A-Z0-9]?(\d{7})(?!\d)/); if (!x) return null;
    const pre = x[1] || x[3], n = +(x[2] || x[4]); return n < (x[1] ? 478420000 : 2904153) ? { g: x[1] ? pre + x[2] : pre + '-' + x[4], co: CO[pre] } : null;
  }
  // Lo que merece atención al recibir: el courier lo da por entregado o todavía no lo reporta como devolución.
  const alerta = st => st === 'entregado' ? 'dice que lo entregó' : ['pd', 'devuelto', 'li', 'lix', 'anulado', 'sinotra', 'ant', 'viejo'].includes(st) ? '' : 'todavía no lo marca como devolución';
  return { COU, ESTADO, clave, CO, guia, indice, buscar, vieja, alerta };
})();
if (typeof module !== 'undefined') module.exports = Buscar;
