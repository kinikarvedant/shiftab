// Order helpers shared by Floor, Order and Kitchen.
import { useEffect, useRef } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { getMeta, setMeta, table } from '../../lib/db.ts';
import { getApp } from '../../lib/session.ts';
import { write, type Signer } from '../../lib/sync.ts';
import { uuid } from '../../lib/format.ts';
import { go } from '../../lib/router.ts';
import { toast } from '../../ui/toast.ts';
import { orderTotals, paidSum } from '../../../shared/money.ts';
import { businessDay } from '../../../shared/time.ts';
import { planSend } from '../../../shared/courses.ts';
import { DEFAULT_SETTINGS, type OrderDoc, type OrderItemDoc, type PaymentDoc, type SettingsDoc } from '../../../shared/schema.ts';

/** Short ticket number: device code + daily counter, e.g. "A-014". Unique per device per day. */
async function nextNumber() {
  const s = await table('settings').get('business');
  const day = businessDay(Date.now(), s?.timezone ?? DEFAULT_SETTINGS.timezone!, s?.dayStartHour ?? 4);
  const key = `ordno:${day}`;
  const n = ((await getMeta<number>(key)) ?? 0) + 1;
  await setMeta(key, n);
  return `${getApp().device?.code ?? 'W'}-${String(n).padStart(3, '0')}`;
}

export async function openOrder(o: { tableId: string | null; type: 'dine_in' | 'takeaway'; guests: number }) {
  const s = getApp().session!;
  const id = uuid();
  await write('orders', {
    id, number: await nextNumber(), type: o.type, tableId: o.tableId, guests: o.guests, status: 'open', discount: null, note: '',
    billRequested: false, openedBy: s.user.id, openedAt: Date.now(), closedAt: null, voidReason: '', totals: null,
  });
  return id;
}

export const pricing = (s?: SettingsDoc) => ({ taxRateBp: s?.taxRateBp ?? 0, taxInclusive: s?.taxInclusive ?? false, serviceChargeBp: s?.serviceChargeBp ?? 0 });

export function summarise(order: OrderDoc | undefined, lines: OrderItemDoc[], payments: PaymentDoc[], s?: SettingsDoc) {
  const totals = order?.totals ?? orderTotals(lines, order?.discount ?? null, pricing(s));
  const paid = paidSum(payments);
  const live = lines.filter((l) => !l.voided);
  return { totals, paid, balance: Math.max(0, totals.total - paid), count: live.reduce((a, l) => a + l.qty, 0), unsent: live.filter((l) => l.status === 'new') };
}

export function useOrder(orderId: string) {
  return useLiveQuery(async () => {
    const [order, lines, payments, settings, menu] = await Promise.all([
      table('orders').get(orderId),
      table('orderItems').where('orderId').equals(orderId).toArray(),
      table('payments').where('orderId').equals(orderId).toArray(),
      table('settings').get('business'),
      menuInfo(),
    ]);
    lines.sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
    payments.sort((a, b) => a.at - b.at);
    // courses waiting for the table's call, in course order
    const held = [...new Set(lines.filter((l) => l.status === 'held' && !l.voided).map(menu.course))].sort()
      .map((course) => ({ course, lines: lines.filter((l) => l.status === 'held' && !l.voided && menu.course(l) === course) }));
    return { order, lines, payments, settings, held, ...summarise(order, lines, payments, settings) };
  }, [orderId]);
}

/** Each line's course (from its menu category; open items cook straight away) and whether it goes to the kitchen. */
async function menuInfo() {
  const [items, cats] = await Promise.all([table('items').toArray(), table('categories').toArray()]);
  const item = new Map(items.map((i) => [i.id, i]));
  const course = new Map(cats.map((c) => [c.id, c.course ?? 1]));
  return {
    course: (l: OrderItemDoc) => course.get(item.get(l.itemId ?? '')?.categoryId ?? '') ?? 1,
    kitchen: (l: OrderItemDoc) => !(l.itemId && item.get(l.itemId)?.sendToKitchen === false),
  };
}

/** Kitchen food on this order that hasn't come off the pass yet (the same lines the kitchen display shows as to-do). */
export async function foodStillComing(lines: OrderItemDoc[]) {
  const { kitchen } = await menuInfo();
  return lines.some((l) => !l.voided && l.status !== 'ready' && l.status !== 'served' && kitchen(l));
}

/** Close a fully paid order. The server re-checks that it's paid in full. */
export const closeOrder = (order: OrderDoc) => write('orders', { ...order, status: 'paid', billRequested: false, closedAt: Date.now() });

/** Front of house took these dishes from the pass: they leave the table's "Food ready" state. */
export async function markServed(lines: OrderItemDoc[]) {
  for (const l of lines) if (l.status === 'ready' && !l.voided) await write('orderItems', { ...l, status: 'served' });
}

/**
 * Front of house hears when the kitchen bumps food: a chime, a buzz and a toast that opens the order.
 * Only dishes that turn ready while this screen is open, so signing in doesn't replay the backlog.
 */
export function useReadyAlerts(on: boolean) {
  const ready = useLiveQuery(() => (on ? table('orderItems').where('status').equals('ready').toArray() : []), [on]);
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const before = seen.current;
    seen.current = new Set(ready.map((l) => l.id));
    if (!on) { seen.current = null; return; }
    const fresh = before ? ready.filter((l) => !before.has(l.id) && !l.voided) : [];
    if (!fresh.length) return;
    void (async () => {
      for (const oid of new Set(fresh.map((l) => l.orderId))) {
        const o = await table('orders').get(oid);
        if (!o || o.status === 'void') continue;
        const t = o.tableId ? await table('tables').get(o.tableId) : undefined;
        const dishes = fresh.filter((l) => l.orderId === oid).map((l) => `${l.qty}× ${l.name}`).join(', ');
        toast(`${t ? `Table ${t.name}` : `Takeaway ${o.number}`}: ${dishes} ready`, 'success', { label: 'Open', run: () => go(`order/${oid}`) });
      }
      chime();
      navigator.vibrate?.([60, 40, 60]);
    })();
  }, [ready, on]);
}

export function chime() {
  try {
    const a = new AudioContext(), o = a.createOscillator(), g = a.createGain();
    o.frequency.setValueAtTime(880, a.currentTime);
    o.frequency.setValueAtTime(1320, a.currentTime + 0.12);
    g.gain.setValueAtTime(0.12, a.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.45);
    o.connect(g).connect(a.destination);
    o.start(); o.stop(a.currentTime + 0.45);
    o.onended = () => void a.close();
  } catch { /* no audio: the toast and buzz still show */ }
}

/** Send every unsent line. At a table, later courses wait on hold while an earlier one is still to come (shared/courses.ts). */
export async function sendLines(order: OrderDoc, lines: OrderItemDoc[], signer?: Signer) {
  const { course, kitchen } = await menuInfo();
  let held = 0;
  for (const { line, hold: h } of planSend(lines, course, kitchen)) {
    const hold = h && !!order.tableId; // takeaway food all goes together
    held += hold ? line.qty : 0;
    await write('orderItems', hold ? { ...line, status: 'held' } : { ...line, status: 'sent', sentAt: Date.now() }, signer);
  }
  return held;
}

/** "Ready for mains / dessert": the kitchen is told (and chimes), and any of that course on hold starts cooking now. */
export async function callCourse(order: OrderDoc, lines: OrderItemDoc[], courseNo: number) {
  const at = Date.now();
  await write('orders', { ...order, call: { course: courseNo, at, seen: false } });
  const { course } = await menuInfo();
  for (const l of lines) if (l.status === 'held' && !l.voided && course(l) === courseNo) await write('orderItems', { ...l, status: 'sent', sentAt: at });
}
