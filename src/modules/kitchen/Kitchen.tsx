// Kitchen display (KDS): tickets oldest-first, readable from across the room on a TV.
// Each Send is its own ticket, so a dessert round doesn't reopen the mains. Tap a dish to bump it on its own;
// "Bump" readies the whole ticket. Either way the front of house is told. Ages: 8 min warning, 12 min late.
// Mains and desserts held for the table's call show in "Waiting for the table"; once called they arrive as a new
// ticket with a chime, timed from the call. Front of house's "Ready for mains / dessert" shows at the top until seen.
// Who sees what: someone on a kitchen station (Staff → Roles → Kitchen stations, e.g. Tandoor) sees that
// station's dishes wherever they sign in, and can switch to "Whole order" for context (other dishes dimmed).
// Anyone else picks course tabs, kept per device.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { BellRing, ChefHat, Clock, RotateCcw, Check, Hourglass, ShoppingBag } from 'lucide-react';
import { table } from '../../lib/db.ts';
import { write } from '../../lib/sync.ts';
import { errorText } from '../../lib/api.ts';
import { prefs, setPref, WALL_SCALES } from '../../lib/display.ts';
import { useNow } from '../../lib/format.ts';
import { Empty, toast } from '../../ui/index.tsx';
import { useApp } from '../../lib/session.ts';
import { chime } from '../order/lib.ts';
import { COURSE_CALL, COURSE_NAME } from '../../../shared/courses.ts';
import type { Doc, OrderItemDoc } from '../../../shared/schema.ts';
import type { ModuleProps } from '../index.ts';
import './kitchen.css';

const WARN = 8 * 60_000, LATE = 12 * 60_000, KEEP_DONE = 15 * 60_000, ROUND = 2 * 60_000; // sends this close together share a ticket
const STATION_KEY = 'p0.kds.categories';
const loadStation = (): string[] => { try { return JSON.parse(localStorage.getItem(STATION_KEY) ?? '[]'); } catch { return []; } };
const mmss = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

export default function Kitchen(_: ModuleProps) {
  const now = useNow(1_000);
  const me = useApp().session?.user.id;
  const [station, setStation] = useState(loadStation);
  const [whole, setWhole] = useState(false);
  useEffect(() => { try { localStorage.setItem(STATION_KEY, JSON.stringify(station)); } catch { /* storage blocked */ } }, [station]);
  const data = useLiveQuery(async () => {
    const [lines, items, tables, categories, stations, open] = await Promise.all([
      table('orderItems').where('status').anyOf('held', 'sent', 'ready').toArray(), table('items').toArray(), table('tables').toArray(),
      table('categories').orderBy('sort').toArray(), table('stations').toArray(), table('orders').where('status').equals('open').toArray(),
    ]);
    const orders = await table('orders').bulkGet([...new Set(lines.map((l) => l.orderId))]);
    return { lines, items, tables, categories, stations, open, orders: orders.filter(Boolean) as NonNullable<(typeof orders)[number]>[] };
  }, []);

  const tickets = useMemo(() => {
    const none = { active: [], finished: [], held: [], calls: [], courses: [], sel: [] as string[], catOf: (_: OrderItemDoc): Doc<'categories'> | undefined => undefined,
      isMine: (_: OrderItemDoc) => true, mine: '' };
    if (!data) return none;
    const itemById = new Map(data.items.map((i) => [i.id, i]));
    const catById = new Map(data.categories.map((c) => [c.id, c]));
    const catOf = (l: OrderItemDoc) => catById.get(itemById.get(l.itemId ?? '')?.categoryId ?? '');
    const kitchenLines = data.lines.filter((l) => !l.voided && !(l.itemId && itemById.get(l.itemId)?.sendToKitchen === false));
    // course tabs: categories that have kitchen items, each with how many are still to make
    const courses = data.categories.filter((c) => data.items.some((i) => i.categoryId === c.id && i.sendToKitchen !== false))
      .map((c) => ({ c, open: kitchenLines.filter((l) => l.status === 'sent' && catOf(l)?.id === c.id).length }));
    // the signed-in person's stations win over this screen's course tabs
    const myStations = data.stations.filter((s) => !!me && s.userIds.includes(me));
    const sel = (myStations.length ? [...new Set(myStations.flatMap((s) => s.categoryIds))] : station).filter((id) => catById.has(id));
    // lines with no menu category (open items) show on every station so nothing is missed
    const isMine = (l: OrderItemDoc) => { const c = catOf(l); return !sel.length || !c || sel.includes(c.id); };
    const visible = whole ? kitchenLines : kitchenLines.filter(isMine);
    const shown = visible.filter((l) => l.status !== 'held');
    const whereOf = (o: { tableId: string | null; number: string }) => (o.tableId ? data.tables.find((t) => t.id === o.tableId)?.name ?? '?' : null);
    const orderById = new Map(data.orders.map((o) => [o.id, o]));
    const sent = (l: OrderItemDoc) => l.sentAt ?? l.updatedAt;
    const rounds: OrderItemDoc[][] = []; // one ticket per Send of each order
    for (const l of [...shown].sort((a, b) => a.orderId.localeCompare(b.orderId) || sent(a) - sent(b))) {
      const cur = rounds.at(-1), last = cur?.at(-1);
      if (cur && last!.orderId === l.orderId && sent(l) - sent(last!) <= ROUND) cur.push(l); else rounds.push([l]);
    }
    const course = (l: OrderItemDoc) => catOf(l)?.sort ?? Number.MAX_SAFE_INTEGER;
    const all = rounds.flatMap((lines) => {
      const key = lines[0].id; // the round's first dish: stays the same as later dishes join it
      const o = orderById.get(lines[0].orderId);
      if (!o || o.status === 'void') return [];
      lines.sort((a, b) => course(a) - course(b) || a.addedAt - b.addedAt); // courses in menu order
      const my = lines.filter(isMine); // timers, Bump and recall only ever touch this screen's own dishes
      if (!my.length) return [];
      const pending = my.filter((l) => l.status === 'sent');
      const firstSent = Math.min(...(pending.length ? pending : my).map(sent)); // a recalled dish doesn't make the ticket look late
      const lastReady = Math.max(...my.map((l) => l.updatedAt));
      return [{ key, o, lines, my, firstSent, pending, lastReady, where: whereOf(o) }];
    });
    // courses waiting for the table's call, per order and course, oldest order first
    const heldBy = new Map<string, OrderItemDoc[]>();
    for (const l of visible) if (l.status === 'held') { const k = `${l.orderId}:${catOf(l)?.course ?? 1}`; heldBy.set(k, [...(heldBy.get(k) ?? []), l]); }
    const held = [...heldBy].flatMap(([k, lines]) => {
      const o = orderById.get(lines[0].orderId);
      return o && o.status !== 'void' ? [{ key: k, o, lines, course: catOf(lines[0])?.course ?? 1, where: whereOf(o) }] : [];
    }).sort((a, b) => a.o.openedAt - b.o.openedAt || a.course - b.course);
    return {
      active: all.filter((t) => t.pending.length > 0).sort((a, b) => a.firstSent - b.firstSent),
      finished: all.filter((t) => t.pending.length === 0).sort((a, b) => b.lastReady - a.lastReady),
      held,
      // tables front of house says are ready for mains / dessert: a station sees calls for the courses it cooks
      // (everyone sees them while the menu has no category set to that course)
      calls: data.open.filter((o) => o.call && !o.call.seen && (whole || !sel.length
        || !data.categories.some((c) => c.course === o.call!.course) || sel.some((id) => catById.get(id)?.course === o.call!.course)))
        .sort((a, b) => a.call!.at - b.call!.at).map((o) => ({ o, call: o.call!, where: whereOf(o) })),
      courses, sel, catOf, isMine, mine: myStations.map((s) => s.name).join(' + '),
    };
  }, [data, station, whole, me]); // not `now`: regrouping every ticket each second is wasted work on a TV stick
  const done = tickets.finished.filter((t) => now - t.lastReady < KEEP_DONE).slice(0, 8);
  // chime when a ticket or a table's call arrives, not for what was here on opening
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!data) return;
    const keys = new Set([...tickets.active.map((t) => t.key), ...tickets.calls.map((c) => `${c.o.id}:${c.call.at}`)]);
    if (known.current && [...keys].some((k) => !known.current!.has(k))) chime();
    known.current = keys;
  }, [data, tickets]);
  const toggle = (id: string) => setStation((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const stationName = tickets.mine || tickets.courses.filter((x) => tickets.sel.includes(x.c.id)).map((x) => x.c.name).join(' + ');

  const set = (l: OrderItemDoc, status: 'sent' | 'ready') => write('orderItems', { ...l, status }).catch((e) => toast(errorText(e), 'error'));

  return (
    <div className="kds">
      <div className="kds-head">
        <h1 className="row nowrap"><ChefHat aria-hidden="true" /> {stationName || 'Kitchen'} <span className="pill accent">{tickets.active.length} open</span></h1>
        <div className="seg" role="group" aria-label="Screen size">
          {WALL_SCALES.map((s) => <button key={s.label} aria-pressed={prefs.wallScale() === s.value} onClick={() => setPref('wallScale', s.value)}>{s.label}</button>)}
        </div>
      </div>
      {tickets.mine ? (
        <div className="seg kds-scope" role="group" aria-label="What to show">
          <button aria-pressed={!whole} onClick={() => setWhole(false)}>My station</button>
          <button aria-pressed={whole} onClick={() => setWhole(true)}>Whole order</button>
        </div>
      ) : tickets.courses.length > 1 && (
        <div className="kds-courses" role="group" aria-label="Courses shown on this screen">
          <button className="chip" aria-pressed={tickets.sel.length === 0} onClick={() => setStation([])}>All</button>
          {tickets.courses.map(({ c, open }) => (
            <button key={c.id} className="chip" style={{ ['--cat' as string]: c.color }} aria-pressed={tickets.sel.includes(c.id)} onClick={() => toggle(c.id)}>
              {c.name}<span className="kds-count" aria-label={`${open} to make`}>{open}</span>
            </button>
          ))}
        </div>
      )}
      {tickets.calls.length > 0 && (
        <div className="kds-calls" role="group" aria-label="Tables ready for their next course">
          {tickets.calls.map(({ o, call, where }) => (
            <button key={o.id} className="kds-call" onClick={() => void write('orders', { ...o, call: { ...call, seen: true } }).catch((e) => toast(errorText(e), 'error'))}
              aria-label={`${where ? `Table ${where}` : o.number} ${COURSE_CALL[call.course].toLowerCase()}. Tap when seen.`}>
              <BellRing aria-hidden="true" /> <strong>{where ?? o.number}</strong> {COURSE_CALL[call.course].toLowerCase()}
              <span className="kds-call-age">{mmss(now - call.at)}</span><span className="kds-call-seen">Tap when seen</span>
            </button>
          ))}
        </div>
      )}
      {tickets.active.length === 0 ? (
        <Empty icon={<ChefHat />} title="All caught up">{stationName ? `New ${stationName} tickets` : 'New tickets'} appear here the moment they are sent.</Empty>
      ) : (<>
        <p className="kds-hint muted">Tap a dish to bump it on its own · <strong>Bump</strong> clears the ticket · the floor hears about both</p>
        <div className="kds-grid">
          {tickets.active.map((t) => {
            const age = now - t.firstSent;
            const level = age >= LATE ? 'late' : age >= WARN ? 'warn' : '';
            return (
              <article key={t.key} className={`kds-ticket ${level}`} aria-label={`${t.where ? `Table ${t.where}` : 'Takeaway'}, ${mmss(age)}`}>
                <header>
                  <span className="kds-where">{t.where ?? <><ShoppingBag aria-hidden="true" /> {t.o.number}</>}</span>
                  <span className="kds-age"><Clock aria-hidden="true" />{mmss(age)}{level === 'late' && <strong> LATE</strong>}</span>
                </header>
                <ul>
                  {t.lines.map((l) => {
                    const other = !tickets.isMine(l); // whole-order view: another station's dish, shown for context only
                    return (
                    <li key={l.id}>
                      <button className={`kds-line${l.status === 'ready' ? ' ready' : ''}${other ? ' other' : ''}`} style={{ ['--cat' as string]: tickets.catOf(l)?.color }}
                        disabled={other} onClick={() => void set(l, l.status === 'ready' ? 'sent' : 'ready')}
                        aria-pressed={l.status === 'ready'} aria-label={`${l.qty} ${l.name}${l.status === 'ready' ? ', ready' : ''}${other ? ', another station' : ''}`}>
                        <span className="kds-qty">{l.qty}×</span>
                        <span className="kds-name">{l.name}{l.note && <span className={`kds-note${/allerg/i.test(l.note) ? ' allergy' : ''}`}>{l.note}</span>}</span>
                        {l.status === 'ready' && <Check aria-hidden="true" />}
                      </button>
                    </li>
                    );
                  })}
                </ul>
                <footer>
                  <span className="muted">{t.o.number}{t.o.guests ? ` · ${t.o.guests} guests` : ''}</span>
                  <button className="btn success" onClick={() => t.pending.forEach((l) => void set(l, 'ready'))}><Check /> Bump</button>
                </footer>
              </article>
            );
          })}
        </div>
      </>)}
      {tickets.held.length > 0 && (
        <section className="kds-done kds-held" aria-label="Waiting for the table">
          <span className="muted"><Hourglass aria-hidden="true" /> Waiting for the table:</span>
          {tickets.held.map((h) => (
            <span key={h.key} className="chip" title="Front of house calls this course when the table is ready">
              <strong>{h.where ?? h.o.number}</strong> {COURSE_NAME[h.course]}: {h.lines.map((l) => `${l.qty}× ${l.name}`).join(', ')}
            </span>
          ))}
        </section>
      )}
      {done.length > 0 && (
        <section className="kds-done" aria-label="Recently completed">
          <span className="muted">Done:</span>
          {done.map((t) => (
            <button key={t.key} className="chip" onClick={() => t.my.forEach((l) => void set(l, 'sent'))} aria-label={`Recall ${t.where ?? t.o.number}`}>
              <RotateCcw aria-hidden="true" /> {t.where ?? t.o.number}
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
