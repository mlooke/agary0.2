// حساب تسوية المالك. ملف واحد يستخدمه الخادم والصفحة حتى لا يختلف الرقم بينهما
(function (root) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const sum = (list, fn) => round2(list.reduce((t, x) => t + fn(x), 0));

  // s: { ownerId, from, to } — props: قوائم owners و buildings و units و maintenance، و links
  function settlementCalc(s, props, contracts) {
    const inside = (d) => !!d && d >= s.from && d <= s.to;
    const mine = new Set(props.buildings.filter((b) => b.ownerId === s.ownerId).map((b) => b.id));
    const units = new Map(props.units.filter((u) => mine.has(u.buildingId)).map((u) => [u.id, u]));
    const rows = [];
    contracts.filter((c) => units.has(props.links[c.id])).forEach((c) => (c.payments || []).forEach((p) => {
      const add = (date, amount, undated) => {
        if (amount > 0 && inside(date)) rows.push({ contractId: c.id, property: c.propertyName, tenant: c.tenantName, label: p.label, date, amount: round2(amount), undated, tax: c.hasTax ? round2(amount - amount / (1 + (Number(c.taxRate) || 0) / 100)) : 0 });
      };
      const receipts = p.receipts || [];
      receipts.forEach((r) => add(r.date || p.date, r.amount, !r.date));
      // سداد قديم بلا تاريخ مسجل يُحسب بتاريخ استحقاق الدفعة
      const paid = p.status === 'paid' ? round2(p.amount) : Math.min(round2(p.amount), round2(p.paidAmount));
      add(p.date, round2(paid - sum(receipts, (r) => r.amount)), true);
    }));
    rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    // تكلفة الصيانة تُخصم مرة واحدة، في فترة إنجاز الطلب
    const works = props.maintenance.filter((m) => m.st === 'done' && m.cost > 0 && units.has(m.unitId) && inside(m.doneDate || m.date))
      .map((m) => ({ title: m.title, unitId: m.unitId, date: m.doneDate || m.date, cost: m.cost }));
    const owner = props.owners.find((o) => o.id === s.ownerId);
    const rate = Number(owner && owner.fee) || 0;
    const collected = sum(rows, (r) => r.amount), cost = sum(works, (w) => w.cost), fee = round2(collected * rate / 100);
    return { collected, tax: sum(rows, (r) => r.tax), rate, fee, cost, net: round2(collected - fee - cost), rows, works };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = settlementCalc;
  else root.settlementCalc = settlementCalc;
})(this);
