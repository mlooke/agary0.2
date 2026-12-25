// قارئ عقود «إيجار» الموحدة: يقرأ النص المستخرج من PDF داخل الخادم، بدون إرساله لأي خدمة خارجية.
// يعتمد على عناوين الأقسام والخانات الإنجليزية الثابتة في النموذج، وما لا يجده يتركه فارغاً.

const HEADINGS = ['Contract Data', 'Lessor Data', 'Lessor Representative Data', 'Tenant Data', 'Tenant Representative Data',
  'Brokerage Entity and Broker Data', 'Title Deeds Data', 'Property Data', 'Rental Units Data', 'Tenant Commercial Activities',
  'Financial Data', 'Rent Payments Schedule', 'Parties Obligations', 'Contract Terms'];

// رقم الصفحة ونسخة النموذج في أسفل كل صفحة قد يقعان وسط أي قسم أو جدول
const isPageMark = (line) => /^(\d{1,3}|V\d+(\.\d+)*)$/.test(line);

function splitSections(text) {
  const sections = {};
  let name = '';
  text.split('\n').map((l) => l.trim()).filter(Boolean).forEach((line) => {
    const heading = HEADINGS.find((h) => line.startsWith(h));
    if (heading && !(heading in sections)) { name = heading; sections[name] = []; return; }
    if (name) sections[name].push(line);
  });
  return sections;
}

const DATE = String.raw`\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4}`;
const AMOUNT = String.raw`\d[\d,]*\.\d{2}`;
const toNumber = (s) => parseFloat(String(s).replace(/,/g, '')) || 0;
const cents = (n) => Math.round(n * 100) / 100;

function toISO(str) {
  const p = str.split(/[-/]/);
  const [y, m, d] = p[0].length === 4 ? p : p.reverse();
  return `${y}-${m}-${d}`;
}
// التاريخ الهجري سنته 14xx، فلا يؤخذ مكان الميلادي
const isGregorian = (iso) => Number(iso.slice(0, 4)) >= 1900 && !isNaN(new Date(iso));

function dateAfter(body, label) {
  const m = body.match(new RegExp(label + String.raw`\s*(` + DATE + ')'));
  const iso = m ? toISO(m[1]) : '';
  return iso && isGregorian(iso) ? iso : '';
}

function amountAfter(body, label) {
  const m = body.match(new RegExp(label + String.raw`[^\d]{0,40}(` + AMOUNT + ')'));
  return m ? toNumber(m[1]) : 0;
}

function cleanName(raw) {
  const name = raw.split('\n').filter((l) => !isPageMark(l)).join(' ').replace(/\s+/g, ' ').trim();
  return /^-*$/.test(name) || name.length > 150 ? '' : name;
}
function personName(body) {
  const m = body.match(/(?:^|\n)Name\s*([\s\S]*?)الاسم/);
  return m ? cleanName(m[1]) : '';
}
function companyName(body) {
  const m = body.match(/Company\s*name\s*\/\s*Founder\s*([\s\S]*?)(?:سة\s*:|اسم الش)/);
  return m ? cleanName(m[1]) : '';
}
function mobile(body) {
  const m = body.match(/Mobile No\.?\s*:?\s*(\+?\d{9,14})/);
  if (!m) return '';
  const digits = m[1].replace(/\D/g, '').replace(/^00/, '');
  if (/^966\d{9}$/.test(digits)) return '0' + digits.slice(3);
  return /^5\d{8}$/.test(digits) ? '0' + digits : digits;
}

// كل صف: تواريخ (هجري وميلادي، استحقاق وإصدار) ومبالغ (إجمالي، خدمات، ضريبة، إيجار)، متلاصقة أو على أسطر
function readPayments(lines) {
  const body = lines.filter((l) => !isPageMark(l)).join('\n');
  const rows = [];
  let row = null, last = '', first = '';
  for (const [token] of body.matchAll(new RegExp(`${DATE}|${AMOUNT}`, 'g'))) {
    const kind = /[-/]/.test(token) ? 'dates' : 'amounts';
    if (!first) first = kind;
    if (!row || (kind === first && last !== first)) rows.push(row = { dates: [], amounts: [] });
    row[kind].push(kind === 'dates' ? toISO(token) : toNumber(token));
    last = kind;
  }
  return rows.map(({ dates, amounts }) => {
    const total = Math.max(0, ...amounts);
    return {
      // الاستحقاق هو آخر تاريخ ميلادي في الصف، والإصدار قبله
      date: dates.filter(isGregorian).sort().pop() || '',
      amount: total,
      // «إيجار» يقرّب بعض الدفعات إلى ريال كامل
      ok: amounts.length < 3 || Math.abs(amounts.reduce((s, a) => s + a, 0) - 2 * total) <= 1,
    };
  });
}

function readEjarContract(text) {
  const sections = splitSections(text || '');
  if (!sections['Contract Data'] || !sections['Tenant Data']) return null;
  const body = (name) => (sections[name] || []).join('\n');
  const contract = body('Contract Data'), tenant = body('Tenant Data'), rep = body('Tenant Representative Data');
  const finance = body('Financial Data');

  const tenantName = companyName(tenant) || personName(tenant);
  const payments = readPayments(sections['Rent Payments Schedule'] || []);
  const totalValue = amountAfter(finance, 'Total Contract value');
  const vat = amountAfter(finance, 'VAT on rental value');
  const hasVat = /VAT on rental value/.test(finance);
  const net = totalValue - vat;

  const extracted = {
    propertyName: '',
    tenantName,
    tenantRepresentative: personName(rep),
    selfRepresented: /represented by himself/.test(rep.replace(/\s+/g, ' ')),
    tenantPhone: mobile(tenant) || mobile(rep),
    startDate: dateAfter(contract, 'Tenancy Start Date'),
    endDate: dateAfter(contract, 'Tenancy End Date'),
    totalValue,
    payments: payments.map((p, i) => ({ label: 'دفعة ' + (i + 1), date: p.date, amount: p.amount, status: 'unpaid' })),
  };
  if (hasVat) {
    extracted.hasTax = vat > 0;
    if (vat > 0 && net > 0) extracted.taxRate = Math.round((vat / net) * 1000) / 10;
  }

  const warnings = [];
  const count = Number((finance.match(/Number of Rent\s*Payments:?\s*(\d+)/) || [])[1]) || 0;
  const sum = cents(payments.reduce((s, p) => s + p.amount, 0));
  if (payments.length) {
    if (count && count !== payments.length) warnings.push(`العقد يذكر ${count} دفعة، وقُرئ منها ${payments.length}.`);
    if (totalValue && Math.abs(sum - totalValue) >= 0.05) warnings.push(`مجموع الدفعات ${sum} لا يساوي قيمة العقد ${totalValue}.`);
    if (payments.some((p) => !p.ok || !p.date || !p.amount)) warnings.push('بعض صفوف الدفعات غير واضحة.');
  }
  return { extracted, warnings };
}

module.exports = { readEjarContract };
