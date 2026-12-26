const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pdfParse = require('pdf-parse');
const multer = require('multer');
const { readEjarContract } = require('./ejar');
const settlementCalc = require('./public/settlement.js');
const https = require('https');
const admin = require('firebase-admin');

const app = express();
// خلف وسيط الاستضافة (Railway / Render) يؤخذ عنوان الزائر الحقيقي من آخر وسيط فقط
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN || '';

// --- إعداد Firebase (قاعدة بيانات سحابية مشتركة) ---
// الأولوية: متغير بيئة FIREBASE_SERVICE_ACCOUNT (للاستضافة السحابية) ثم ملف serviceAccountKey.json (محلياً)
function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  }
  const serviceAccountPath = path.join(__dirname, 'serviceAccountKey.json');
  if (!fs.existsSync(serviceAccountPath)) {
    console.error('❌ مفتاح Firebase غير موجود!');
    console.error('ضع ملف serviceAccountKey.json بجانب server.js، أو ضع محتواه في متغير FIREBASE_SERVICE_ACCOUNT');
    process.exit(1);
  }
  return require(serviceAccountPath);
}
admin.initializeApp({
  credential: admin.credential.cert(loadServiceAccount()),
  databaseURL: 'https://alqaih-default-rtdb.europe-west1.firebasedatabase.app'
});
const rtdb = admin.database();
const contractsRef = rtdb.ref('contracts');
const settingsRef = rtdb.ref('settings');
const usersRef = rtdb.ref('users');
const adminRef = rtdb.ref('admin');
const propertiesRef = rtdb.ref('properties');

// --- نظام الحسابات (جلسات في الذاكرة) ---
const sessions = new Map(); // token -> { username, role, expires }
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 يوم

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

const MIN_PASSWORD_LENGTH = 8;

// يعيد رسالة خطأ إن كانت كلمة المرور الجديدة غير مقبولة، وإلا نصاً فارغاً
function passwordError(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `كلمة المرور قصيرة جداً (${MIN_PASSWORD_LENGTH} أحرف على الأقل)`;
  }
  return '';
}

// --- تحديد محاولات الدخول الفاشلة (في الذاكرة) ---
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 دقيقة
const LOGIN_MAX_PER_IP = 5; // لكل حساب من نفس العنوان
const LOGIN_MAX_PER_USER = 20; // لكل حساب من كل العناوين مجتمعة
const loginAttempts = new Map(); // key -> { count, resetAt }

// يحجز محاولة قبل فحص كلمة المرور حتى لا تتجاوز الطلبات المتزامنة الحد
// يعيد عدد الثواني المتبقية إن كان الدخول محظوراً، وإلا 0
function reserveLoginAttempt(keys) {
  const now = Date.now();
  for (const { key, max } of keys) {
    const entry = loginAttempts.get(key);
    if (entry && entry.resetAt > now && entry.count >= max) return Math.ceil((entry.resetAt - now) / 1000);
  }
  for (const { key } of keys) {
    const entry = loginAttempts.get(key);
    if (entry && entry.resetAt > now) entry.count++;
    else loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  }
  return 0;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of loginAttempts) if (entry.resetAt <= now) loginAttempts.delete(key);
}, LOGIN_WINDOW_MS).unref();

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

function newSessionToken(username, role) {
  const token = randomToken();
  sessions.set(token, { username, role: role || 'user', expires: Date.now() + SESSION_TTL_MS });
  return token;
}

// وسيط يمنع الوصول لمسارات API بدون تسجيل دخول
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً' });
  const sess = sessions.get(token);
  if (!sess || sess.expires < Date.now()) {
    sessions.delete(token);
    return res.status(401).json({ error: 'انتهت الجلسة، سجّل الدخول مجدداً' });
  }
  req.user = sess.username;
  req.isAdmin = sess.role === 'admin';
  next();
}

// وسيط يمنع الوصول لمسارات الإدارة إلا للمدير فقط
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.isAdmin) return res.status(403).json({ error: 'غير مصرح — هذا الإجراء للمدير فقط' });
    next();
  });
}

// --- إعداد Multer لرفع ملفات PDF ---
// يُقرأ الملف من الذاكرة فقط ولا يُحفظ على القرص، فلا تبقى نسخة منه بعد الاستخراج
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('يُسمح فقط بملفات PDF'));
  }
});

// --- Middleware ---
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- أدوات مساعدة ---
async function getContractsFull(owner) {
  const snap = await contractsRef.once('value');
  const data = snap.val() || {};
  const list = Object.entries(data)
    .filter(([id, c]) => c.owner === owner)
    .map(([id, c]) => ({
    id,
    propertyName: c.propertyName || '',
    tenantName: c.tenantName || '',
    tenantPhone: c.tenantPhone || '',
    tenantRepresentative: c.tenantRepresentative || '',
    cancelled: !!c.cancelled,
    startDate: c.startDate || '',
    endDate: c.endDate || '',
    totalValue: c.totalValue || 0,
    hasTax: c.hasTax !== undefined ? !!c.hasTax : true,
    taxRate: c.taxRate || 15,
    paymentFrequency: c.paymentFrequency || 'custom',
    createdAt: c.createdAt || 0,
    endReminderSent: c.endReminderSent || false,
    payments: Object.values(c.payments || {}).map((p) => ({
      label: p.label || '',
      date: p.date || '',
      status: p.status || 'unpaid',
      amount: p.amount || 0,
      paidAmount: p.paidAmount || 0,
      reminderSent: p.reminderSent || false,
      receipts: cleanReceipts(p.receipts),
    })),
  }));
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

// --- سجل السداد: كل مبلغ مستلم على الدفعة { id, date, amount, method, ref } ---
const RECEIPT_METHODS = ['transfer', 'cash', 'ejar', 'check', 'other'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const receiptsTotal = (list) => round2(list.reduce((sum, r) => sum + r.amount, 0));

function cleanReceipts(list) {
  return Object.values(list || {})
    .filter((r) => r && Number(r.amount) > 0)
    .slice(0, 200)
    .map((r) => ({
      id: String(r.id || newId()).slice(0, 40),
      date: /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? r.date : '',
      amount: round2(r.amount),
      method: RECEIPT_METHODS.includes(r.method) ? r.method : 'other',
      ref: String(r.ref || '').slice(0, 100),
    }));
}

function newId() {
  return 'c_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

// --- مسارات المصادقة ---

// إنشاء حساب جديد (يتطلب جلسة مدير)
app.post('/api/auth/register', requireAdmin, async (req, res) => {
  const { username, password } = req.body;
  try {
    const name = String(username || '').trim();
    if (name.length < 3) return res.status(400).json({ error: 'اسم المستخدم قصير جداً (3 أحرف على الأقل)' });
    const passErr = passwordError(password);
    if (passErr) return res.status(400).json({ error: passErr });

    const existing = await usersRef.child(name).once('value');
    if (existing.exists()) return res.status(409).json({ error: 'اسم المستخدم موجود مسبقاً' });

    const salt = crypto.randomBytes(16).toString('hex');
    await usersRef.child(name).set({
      salt,
      passHash: hashPassword(password, salt),
      createdAt: Date.now()
    });
    res.status(201).json({ ok: true, username: name });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر إنشاء الحساب' });
  }
});

// إنشاء حساب المدير (يُستخدم مرة واحدة فقط عند أول تشغيل)
app.post('/api/auth/setup', async (req, res) => {
  const { username, password } = req.body;
  try {
    const name = String(username || '').trim();
    if (name.length < 3) return res.status(400).json({ error: 'اسم المستخدم قصير جداً (3 أحرف على الأقل)' });
    const passErr = passwordError(password);
    if (passErr) return res.status(400).json({ error: passErr });

    const adminSnap = await adminRef.once('value');
    if (adminSnap.exists()) return res.status(403).json({ error: 'حساب المدير موجود مسبقاً' });

    const salt = crypto.randomBytes(16).toString('hex');
    await adminRef.set({
      username: name,
      salt,
      passHash: hashPassword(password, salt),
      createdAt: Date.now()
    });

    // أول حساب (المدير) يستلم العقود القديمة التي لا تملك مالكاً
    const contractsSnap = await contractsRef.once('value');
    const all = contractsSnap.val() || {};
    const updates = {};
    Object.entries(all).forEach(([id, c]) => {
      if (!c.owner) updates[id] = { ...c, owner: name };
    });
    if (Object.keys(updates).length) await contractsRef.update(updates);

    res.status(201).json({ token: newSessionToken(name, 'admin'), username: name, isAdmin: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر إنشاء حساب المدير' });
  }
});

// تسجيل الدخول
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const name = String(username || '').trim();
    const userKey = 'user:' + name.slice(0, 100);
    const ipKey = 'ip:' + req.ip + '|' + userKey;
    const waitSeconds = reserveLoginAttempt([
      { key: ipKey, max: LOGIN_MAX_PER_IP },
      { key: userKey, max: LOGIN_MAX_PER_USER },
    ]);
    if (waitSeconds) {
      res.setHeader('Retry-After', String(waitSeconds));
      return res.status(429).json({ error: `محاولات دخول كثيرة، حاول بعد ${Math.ceil(waitSeconds / 60)} دقيقة` });
    }
    const clearAttempts = () => { loginAttempts.delete(ipKey); loginAttempts.delete(userKey); };
    // دخول المدير
    const adminSnap = await adminRef.once('value');
    const adminAcc = adminSnap.val();
    if (adminAcc && name === adminAcc.username) {
      if (hashPassword(password || '', adminAcc.salt) !== adminAcc.passHash) {
        return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
      }
      clearAttempts();
      return res.json({ token: newSessionToken(name, 'admin'), username: name, isAdmin: true });
    }
    // دخول مستخدم عادي
    const snap = await usersRef.child(name).once('value');
    const user = snap.val();
    if (!user || hashPassword(password || '', user.salt) !== user.passHash) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }
    clearAttempts();
    res.json({ token: newSessionToken(name, 'user'), username: name, isAdmin: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تسجيل الدخول' });
  }
});

// تسجيل الخروج
app.post('/api/auth/logout', requireAuth, (req, res) => {
  const token = (req.headers.authorization || '').slice(7);
  sessions.delete(token);
  res.json({ ok: true });
});

// التحقق من الجلسة الحالية
app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ username: req.user, isAdmin: req.isAdmin });
});

// حالة النظام: هل يوجد حساب مدير؟
app.get('/api/auth/status', async (req, res) => {
  try {
    const adminSnap = await adminRef.once('value');
    res.json({ hasAdmin: adminSnap.exists() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر جلب الحالة' });
  }
});

// إدارة الحسابات (للمدير فقط)

// جلب قائمة الحسابات (للمدير فقط)
app.get('/api/auth/users', requireAdmin, async (req, res) => {
  try {
    const adminAcc = (await adminRef.once('value')).val() || {};
    const list = [];
    if (adminAcc.username) {
      list.push({ name: adminAcc.username, createdAt: adminAcc.createdAt || 0, contractsCount: 0, isAdmin: true });
    }
    const snap = await usersRef.once('value');
    const data = snap.val() || {};
    Object.entries(data).forEach(([name, u]) => {
      list.push({ name, createdAt: u.createdAt || 0, contractsCount: 0, isAdmin: false });
    });
    const contractsSnap = await contractsRef.once('value');
    const contracts = contractsSnap.val() || {};
    list.forEach((u) => {
      u.contractsCount = Object.values(contracts).filter((c) => c.owner === u.name).length;
    });
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    res.json(list);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر جلب الحسابات' });
  }
});

// حذف حساب (للمدير فقط)
app.delete('/api/auth/users/:name', requireAdmin, async (req, res) => {
  const name = String(req.params.name || '').trim();
  try {
    const existing = await usersRef.child(name).once('value');
    if (!existing.exists()) return res.status(404).json({ error: 'الحساب غير موجود' });
    const adminAcc = (await adminRef.once('value')).val();
    if (adminAcc && name === adminAcc.username) return res.status(400).json({ error: 'لا يمكن حذف حساب المدير' });
    // عقود الحساب المحذوف تنتقل إلى المدير حتى لا تختفي
    const contractsSnap = await contractsRef.once('value');
    const contracts = contractsSnap.val() || {};
    const updates = {};
    Object.entries(contracts).forEach(([id, c]) => {
      if (c.owner === name) updates[id] = { ...c, owner: adminAcc && adminAcc.username ? adminAcc.username : '' };
    });
    if (Object.keys(updates).length) await contractsRef.update(updates);
    // وعقاراته تنتقل معها
    const moved = (await propertiesRef.child(name).once('value')).val();
    if (moved && adminAcc && adminAcc.username) {
      const propUpdates = { [name]: null };
      [...Object.keys(PROPERTY_KINDS), 'links', 'money', 'offers'].forEach((kind) => Object.entries(moved[kind] || {}).forEach(([id, v]) => {
        propUpdates[`${adminAcc.username}/${kind}/${id}`] = v;
      }));
      await propertiesRef.update(propUpdates);
    }
    await usersRef.child(name).remove();
    // إلغاء جلسات الحساب المحذوف
    for (const [token, sess] of sessions) {
      if (sess.username === name) sessions.delete(token);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر حذف الحساب' });
  }
});

// تعديل كلمة مرور حساب (للمدير فقط)
app.put('/api/auth/users/:name/password', requireAdmin, async (req, res) => {
  const name = String(req.params.name || '').trim();
  const { password } = req.body;
  const passErr = passwordError(password);
  if (passErr) return res.status(400).json({ error: passErr });
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    // passPlain: null يحذف أي نسخة نصية قديمة من كلمة المرور
    const adminAcc = (await adminRef.once('value')).val() || {};
    if (adminAcc.username && name === adminAcc.username) {
      await adminRef.update({ salt, passHash: hashPassword(password, salt), passPlain: null });
    } else {
      const existing = await usersRef.child(name).once('value');
      if (!existing.exists()) return res.status(404).json({ error: 'الحساب غير موجود' });
      await usersRef.child(name).update({ salt, passHash: hashPassword(password, salt), passPlain: null });
    }
    // إنهاء جلسات الحساب الأخرى ليُسجّل دخوله بكلمة المرور الجديدة
    const currentToken = (req.headers.authorization || '').slice(7);
    for (const [token, sess] of sessions) {
      if (sess.username === name && token !== currentToken) sessions.delete(token);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تعديل كلمة المرور' });
  }
});

// --- مسارات API ---

// جلب كل العقود (عقود الحساب فقط)
app.get('/api/contracts', requireAuth, async (req, res) => {
  try {
    res.json(await getContractsFull(req.user));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر جلب العقود' });
  }
});

// الربط بالوحدة يُحفظ خارج العقد. undefined تعني أن الصفحة لم ترسل وحدة
// يعيد رسالة خطأ إذا كانت الوحدة غير موجودة أو عليها عقد آخر في نفس المدة
async function unitError(unitId, contract, contractId, user) {
  if (!unitId) return '';
  const props = await getProperties(user);
  if (!Object.hasOwn(props.units, String(unitId))) return 'الوحدة غير موجودة، حدّث الصفحة';
  return clashError(String(unitId), contract, contractId, props.links, await getContractsFull(user));
}
// العقد الذي ينتهي في نفس يوم بداية التالي لا يُعد تداخلاً
function clashError(unitId, c, contractId, links, contracts) {
  if (c.cancelled || !c.startDate || !c.endDate) return '';
  const x = contracts.find((o) => o.id !== contractId && !o.cancelled && links[o.id] === unitId && o.startDate && o.endDate && c.startDate < o.endDate && o.startDate < c.endDate);
  return x ? `الوحدة عليها عقد آخر في نفس المدة: ${x.tenantName || x.propertyName || 'بدون اسم'}، من ${x.startDate} إلى ${x.endDate}` : '';
}
async function saveUnitLink(unitId, contractId, user, money) {
  const updates = {};
  if (unitId !== undefined) updates['links/' + contractId] = unitId ? String(unitId) : null;
  Object.entries(cleanMoney(money)).forEach(([k, v]) => { updates[`money/${contractId}/${k}`] = v || null; });
  if (!Object.keys(updates).length) return true;
  try {
    await propertiesRef.child(user).update(updates);
    return true;
  } catch (err) { // العقد محفوظ، فلا نعيد خطأ يجعل المستخدم يضيفه مرتين
    console.error(err);
    return false;
  }
}

async function insertContractFn(c, id, owner) {
  await contractsRef.child(id).set({
    owner,
    propertyName: c.propertyName || '',
    tenantName: c.tenantName || '',
    tenantPhone: c.tenantPhone || '',
    tenantRepresentative: c.tenantRepresentative || '',
    cancelled: !!c.cancelled,
    startDate: c.startDate || '',
    endDate: c.endDate || '',
    totalValue: c.totalValue || 0,
    hasTax: c.hasTax !== undefined ? !!c.hasTax : true,
    taxRate: c.taxRate || 15,
    paymentFrequency: c.paymentFrequency || 'custom',
    createdAt: admin.database.ServerValue.TIMESTAMP,
    payments: (c.payments || []).map((p) => ({
      label: p.label || '',
      date: p.date || '',
      status: p.status || 'unpaid',
      amount: p.amount || 0,
      paidAmount: p.paidAmount || 0,
      reminderSent: p.reminderSent || false,
      receipts: cleanReceipts(p.receipts),
    })),
  });
}

// إضافة عقد جديد
app.post('/api/contracts', requireAuth, async (req, res) => {
  const c = req.body;
  const id = newId();

  try {
    const existing = await getContractsFull(req.user);
    const duplicate = existing.find((x) =>
      x.propertyName === (c.propertyName || '') &&
      x.tenantName === (c.tenantName || '') &&
      x.startDate === (c.startDate || '') &&
      x.endDate === (c.endDate || '') &&
      x.totalValue === (c.totalValue || 0)
    );

    if (duplicate) {
      return res.status(409).json({ error: 'هذا العقد موجود مسبقاً', duplicateId: duplicate.id });
    }

    const badUnit = await unitError(c.unitId, c, id, req.user);
    if (badUnit) return res.status(400).json({ error: badUnit });
    await insertContractFn(c, id, req.user);
    const unitSaved = await saveUnitLink(c.unitId, id, req.user, c.money);
    res.status(201).json({ id, unitSaved });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: 'تعذر إنشاء العقد' });
  }
});

// إضافة عقد جديد بدون فحص تكرار
app.post('/api/contracts/force', requireAuth, async (req, res) => {
  try {
    const id = newId();
    const badUnit = await unitError(req.body.unitId, req.body, id, req.user);
    if (badUnit) return res.status(400).json({ error: badUnit });
    await insertContractFn(req.body, id, req.user);
    const unitSaved = await saveUnitLink(req.body.unitId, id, req.user, req.body.money);
    res.status(201).json({ id, unitSaved });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: 'تعذر إنشاء العقد' });
  }
});

// تحديث عقد
app.put('/api/contracts/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  const c = req.body;

  try {
    const ref = contractsRef.child(id);
    const snap = await ref.once('value');
    const cur = snap.val();
    if (!cur || cur.owner !== req.user) return res.status(404).json({ error: 'العقد غير موجود' });

    // تداخل قديم لا يمنع تعديل اسم أو دفعة، فالفحص عند تغيير الوحدة أو المدة أو الإلغاء فقط
    const oldUnit = (await getProperties(req.user)).links[id] || '', unit = c.unitId === undefined ? oldUnit : c.unitId || '';
    const moved = unit !== oldUnit || (c.startDate || '') !== (cur.startDate || '') || (c.endDate || '') !== (cur.endDate || '') || (cur.cancelled && !c.cancelled);
    const badUnit = moved && !(c.unitId === undefined && !unit) ? await unitError(unit, c, id, req.user) : '';
    if (badUnit) return res.status(400).json({ error: badUnit });
    const oldPayments = Object.values(cur.payments || {});
    await ref.set({
      owner: req.user,
      propertyName: c.propertyName || '',
      tenantName: c.tenantName || '',
      tenantPhone: c.tenantPhone || '',
      tenantRepresentative: c.tenantRepresentative || '',
      cancelled: !!c.cancelled,
      startDate: c.startDate || '',
      endDate: c.endDate || '',
      totalValue: c.totalValue || 0,
      hasTax: c.hasTax !== undefined ? !!c.hasTax : true,
      taxRate: c.taxRate || 15,
      paymentFrequency: c.paymentFrequency || 'custom',
      createdAt: cur.createdAt || admin.database.ServerValue.TIMESTAMP,
      endReminderSent: cur.endReminderSent || false,
      payments: (c.payments || []).map((p, i) => ({
        label: p.label || '',
        date: p.date || '',
        status: p.status || 'unpaid',
        amount: p.amount || 0,
        paidAmount: p.paidAmount || 0,
        reminderSent: p.reminderSent || false,
        // صفحة قديمة مفتوحة لا ترسل السجل، فيبقى المحفوظ كما هو
        receipts: cleanReceipts(p.receipts === undefined && p.paidAmount > 0 ? (oldPayments[i] || {}).receipts : p.receipts),
      })),
    });
    const unitSaved = await saveUnitLink(c.unitId, id, req.user, c.money);
    res.json({ ok: true, unitSaved });
  } catch (err) {
    console.error(err);
    res.status(404).json({ error: 'العقد غير موجود' });
  }
});

// تحديث حقل على العقد (مثل تذكير انتهاء العقد)
app.patch('/api/contracts/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  const fields = {};
  if (req.body.endReminderSent !== undefined) fields.endReminderSent = !!req.body.endReminderSent;
  try {
    const ref = contractsRef.child(id);
    const snap = await ref.once('value');
    const cur = snap.val();
    if (!cur || cur.owner !== req.user) return res.status(404).json({ error: 'العقد غير موجود' });
    await ref.update(fields);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تحديث العقد' });
  }
});

// تبديل حالة سداد دفعة واحدة
app.patch('/api/contracts/:id/payments/:index', requireAuth, async (req, res) => {
  const { id, index } = req.params;
  const { status, paidAmount, reminderSent } = req.body;
  try {
    const ref = contractsRef.child(id);
    const snap = await ref.once('value');
    const c = snap.val();
    if (!c || c.owner !== req.user) return res.status(404).json({ error: 'الدفعة غير موجودة' });
    const payments = Object.values(c.payments || {}).map((p) => ({ ...p }));
    const target = payments[Number(index)];
    if (!target) return res.status(404).json({ error: 'الدفعة غير موجودة' });
    const updated = { ...target };
    if (status !== undefined) updated.status = status;
    if (paidAmount !== undefined) {
      updated.paidAmount = Math.max(0, Number(paidAmount) || 0);
      // تقليل المدفوع عن مجموع السجل يعني إلغاء السداد، فيُمسح السجل معه
      if (receiptsTotal(cleanReceipts(target.receipts)) > updated.paidAmount) updated.receipts = [];
    }
    if (reminderSent !== undefined) updated.reminderSent = !!reminderSent;
    payments[Number(index)] = updated;
    await ref.update({ payments });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تحديث الدفعة' });
  }
});

// يقرأ الدفعة ويطبّق عليها تعديلاً ثم يحفظها. يعيد { code, error } أو { payment }
async function changePayment(req, change) {
  const ref = contractsRef.child(req.params.id);
  const c = (await ref.once('value')).val();
  const payments = c && c.owner === req.user ? Object.values(c.payments || {}).map((p) => ({ ...p })) : [];
  const payment = payments[Number(req.params.index)];
  if (!payment) return { code: 404, error: 'الدفعة غير موجودة' };
  payment.receipts = cleanReceipts(payment.receipts);
  // الدفعات القديمة المسددة قد لا تحمل paidAmount
  payment.paidAmount = payment.status === 'paid' ? round2(payment.amount) : round2(payment.paidAmount);
  const error = change(payment);
  if (error) return { code: 400, error };
  payment.status = payment.paidAmount > 0 && payment.paidAmount >= round2(payment.amount) ? 'paid' : 'unpaid';
  await ref.update({ payments });
  return { payment };
}

// تسجيل مبلغ مستلم على دفعة
app.post('/api/contracts/:id/payments/:index/receipts', requireAuth, async (req, res) => {
  const amount = round2(req.body.amount);
  const date = String(req.body.date || '');
  if (!(amount > 0)) return res.status(400).json({ error: 'أدخل مبلغاً صحيحاً' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date))) return res.status(400).json({ error: 'أدخل تاريخ السداد' });
  try {
    const result = await changePayment(req, (p) => {
      const remaining = round2((p.amount || 0) - p.paidAmount);
      if (amount > remaining) return 'المبلغ أكبر من المتبقي (' + remaining + ')';
      p.receipts = p.receipts.concat(cleanReceipts([{ ...req.body, id: newId(), date, amount }]));
      p.paidAmount = round2(p.paidAmount + amount);
    });
    if (result.error) return res.status(result.code).json({ error: result.error });
    res.status(201).json(result.payment);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تسجيل السداد' });
  }
});

// حذف مبلغ مسجّل بالخطأ
app.delete('/api/contracts/:id/payments/:index/receipts/:receiptId', requireAuth, async (req, res) => {
  try {
    const result = await changePayment(req, (p) => {
      const receipt = p.receipts.find((r) => r.id === req.params.receiptId);
      if (!receipt) return 'هذا السداد غير موجود، حدّث الصفحة';
      p.receipts = p.receipts.filter((r) => r !== receipt);
      p.paidAmount = Math.max(0, round2(p.paidAmount - receipt.amount));
    });
    if (result.error) return res.status(result.code).json({ error: result.error });
    res.json(result.payment);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر حذف السداد' });
  }
});

// حذف عقد
app.delete('/api/contracts/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  try {
    const snap = await contractsRef.child(id).once('value');
    const cur = snap.val();
    if (!cur || cur.owner !== req.user) return res.status(404).json({ error: 'العقد غير موجود' });
    const props = await getProperties(req.user);
    if (Object.values(props.cases).some((k) => k.contractId === id)) return res.status(409).json({ error: 'على هذا العقد قضية مسجلة. احذفها أولاً من الشؤون القانونية.' });
    await contractsRef.child(id).remove();
    try { await propertiesRef.child(req.user).update({ ['links/' + id]: null, ['money/' + id]: null }); } catch (err) { console.error(err); }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر حذف العقد' });
  }
});

// --- العقارات: الملاك والمباني والوحدات والمستأجرون ---
// تُحفظ في مسار مستقل عن العقود: properties/<الحساب>، وربط العقد بوحدته في links/<العقد>
// حتى لا يمسحها أي تعديل على العقد نفسه
const BUILDING_TYPES = ['res', 'com', 'mix', 'land', 'other'];
const cleanText = (v, max = 120) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);
const cleanNumber = (v, max = 1e12) => Math.min(max, Math.max(0, round2(v)));
const cleanDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v)) ? v : '');
const oneOf = (v, list, or) => (list.includes(v) ? v : or);
const nameKey = (v) => cleanText(v, 200).toLowerCase()
  .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
  .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\s،,.\-_]+/g, ' ').trim();
const newPropertyId = () => newId().replace('c_', 'p_');

const PROPERTY_KINDS = {
  owners: (b) => ({ name: cleanText(b.name), phone: cleanText(b.phone, 30), fee: cleanNumber(b.fee, 100) }),
  buildings: (b) => ({
    name: cleanText(b.name), city: cleanText(b.city, 60), area: cleanText(b.area, 60),
    type: BUILDING_TYPES.includes(b.type) ? b.type : '', ownerId: cleanText(b.ownerId, 60), deed: cleanText(b.deed, 60),
  }),
  units: (b) => ({
    buildingId: cleanText(b.buildingId, 60), name: cleanText(b.name), size: cleanNumber(b.size),
    rent: cleanNumber(b.rent), maintenance: b.maintenance === true,
  }),
  tenants: (b) => ({ name: cleanText(b.name), phone: cleanText(b.phone, 30), representative: cleanText(b.representative) }),
  maintenance: (b) => ({
    title: cleanText(b.title), unitId: cleanText(b.unitId, 60), pri: oneOf(b.pri, ['high', 'mid', 'low'], 'mid'), st: oneOf(b.st, ['open', 'work', 'done'], 'open'),
    date: cleanDate(b.date), doneDate: b.st === 'done' ? cleanDate(b.doneDate) || cleanDate(b.date) : '', cost: cleanNumber(b.cost), note: cleanText(b.note, 1000),
  }),
  cases: (b) => ({
    contractId: cleanText(b.contractId, 80), type: cleanText(b.type, 60), number: cleanText(b.number, 60), amount: cleanNumber(b.amount),
    court: cleanText(b.court), next: cleanDate(b.next), st: oneOf(b.st, ['open', 'closed'], 'open'),
  }),
  settlements: (b) => ({ ownerId: cleanText(b.ownerId, 60), from: cleanDate(b.from), to: cleanDate(b.to), paid: false }),
};

// التأمين والعمولة ورقم عقد إيجار: يُحفظ ما أُرسل منها فقط
function cleanMoney(m) {
  const out = {}, src = m && typeof m === 'object' ? m : {};
  const take = { ejar: (v) => cleanText(v, 60), deposit: cleanNumber, commission: cleanNumber, depositBack: cleanNumber, depositDate: cleanDate, depositState: (v) => oneOf(v, ['held', 'back'], ''), commissionPaid: (v) => v === true };
  Object.keys(take).forEach((k) => { if (src[k] !== undefined) out[k] = take[k](src[k]); });
  return out;
}

async function getProperties(user) {
  const data = (await propertiesRef.child(user).once('value')).val() || {};
  return {
    owners: data.owners || {}, buildings: data.buildings || {}, units: data.units || {},
    tenants: data.tenants || {}, links: data.links || {}, logo: data.logo || '',
    maintenance: data.maintenance || {}, cases: data.cases || {}, settlements: data.settlements || {}, money: data.money || {}, offers: data.offers || {},
  };
}

// يعيد رسالة خطأ إن كانت البيانات لا تصلح للحفظ
function propertyError(kind, item, props, id) {
  if (kind === 'maintenance') {
    if (!item.title) return 'اكتب المشكلة';
    if (!Object.hasOwn(props.units, item.unitId)) return 'اختر الوحدة';
    if (!item.date) return 'أدخل تاريخ البلاغ';
    return item.st === 'done' && item.doneDate < item.date ? 'تاريخ الإنجاز قبل تاريخ البلاغ' : '';
  }
  if (kind === 'cases') return item.type ? '' : 'اختر نوع القضية';
  if (kind === 'settlements') {
    if (!Object.hasOwn(props.owners, item.ownerId)) return 'اختر المالك';
    if (!item.from || !item.to) return 'أدخل بداية الفترة ونهايتها';
    if (item.from > item.to) return 'تاريخ البداية بعد النهاية';
    return Object.values(props.settlements).some((s) => s.ownerId === item.ownerId && s.from <= item.to && item.from <= s.to) ? 'توجد تسوية لهذا المالك تشمل بعض هذه الأيام' : '';
  }
  if (!item.name) return 'اكتب الاسم';
  if (kind === 'buildings') {
    if (item.ownerId && !Object.hasOwn(props.owners, item.ownerId)) return 'المالك غير موجود، حدّث الصفحة';
    if (Object.entries(props.buildings).some(([k, b]) => k !== id && nameKey(b.name) === nameKey(item.name))) return 'يوجد مبنى بنفس الاسم';
  }
  if (kind === 'units') {
    if (!Object.hasOwn(props.buildings, item.buildingId)) return 'اختر المبنى';
    if (Object.entries(props.units).some(([k, u]) => k !== id && u.buildingId === item.buildingId && nameKey(u.name) === nameKey(item.name))) return 'توجد وحدة بنفس الاسم في هذا المبنى';
  }
  return '';
}

const listOf = (o) => Object.entries(o).map(([id, v]) => ({ ...v, id }));
const propertyLists = (p) => Object.fromEntries(Object.keys(PROPERTY_KINDS).map((kind) => [kind, listOf(p[kind])]));

async function ownContract(id, user) {
  if (!/^[\w-]{1,80}$/.test(String(id || ''))) return null;
  const c = (await contractsRef.child(id).once('value')).val();
  return c && c.owner === user ? c : null;
}

app.get('/api/properties', requireAuth, async (req, res) => {
  try {
    const p = await getProperties(req.user);
    const lists = propertyLists(p);
    lists.cases.forEach((k) => { k.notes = listOf(k.notes || {}); });
    res.json({ ...lists, links: p.links, logo: p.logo, money: p.money, offers: p.offers });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر جلب العقارات' });
  }
});

// شعار الشركة: صورة صغيرة يصغّرها المتصفح قبل الإرسال
app.put('/api/properties/logo', requireAuth, async (req, res) => {
  const logo = String(req.body.logo || '');
  if (logo && (logo.length > 90000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(logo))) return res.status(400).json({ error: 'الصورة غير مناسبة، جرّب صورة أصغر' });
  try {
    await propertiesRef.child(req.user).update({ logo: logo || null });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر حفظ الشعار' });
  }
});

// ربط مجموعة عقود بوحداتها بعد مراجعة المستخدم، ويُنشأ ما لم يكن موجوداً من المباني والوحدات
// يُحفظ كل شيء دفعة واحدة: إما ينجح كله أو لا يُحفظ منه شيء
app.post('/api/properties/link', requireAuth, async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length || items.length > 500) return res.status(400).json({ error: 'اختر عقداً واحداً على الأقل' });
  try {
    const props = await getProperties(req.user);
    const contracts = await getContractsFull(req.user);
    const mine = new Set(contracts.map((c) => c.id));
    const updates = {};
    for (const item of items) {
      const contractId = String(item.contractId || ''), buildingName = cleanText(item.building), unitName = cleanText(item.unit);
      if (!mine.has(contractId)) return res.status(404).json({ error: 'أحد العقود غير موجود، حدّث الصفحة' });
      if (!buildingName || !unitName) return res.status(400).json({ error: 'اكتب اسم المبنى والوحدة لكل عقد مختار' });
      let buildingId = Object.keys(props.buildings).find((k) => nameKey(props.buildings[k].name) === nameKey(buildingName));
      if (!buildingId) {
        buildingId = newPropertyId();
        updates['buildings/' + buildingId] = props.buildings[buildingId] = PROPERTY_KINDS.buildings({ name: buildingName });
      }
      let unitId = Object.keys(props.units).find((k) => props.units[k].buildingId === buildingId && nameKey(props.units[k].name) === nameKey(unitName));
      if (!unitId) {
        unitId = newPropertyId();
        updates['units/' + unitId] = props.units[unitId] = PROPERTY_KINDS.units({ name: unitName, buildingId });
      }
      const contract = contracts.find((c) => c.id === contractId), clash = clashError(unitId, contract, contractId, props.links, contracts);
      if (clash) return res.status(409).json({ error: `لم يُربط شيء. عقد «${contract.tenantName || contract.propertyName}» على ${buildingName}، ${unitName}: ${clash}` });
      updates['links/' + contractId] = props.links[contractId] = unitId;
    }
    await propertiesRef.child(req.user).update(updates);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الربط، ولم يُحفظ شيء' });
  }
});

// تغيير وحدة عقد واحد، أو فك ربطه إذا كانت الوحدة فارغة
app.put('/api/contracts/:id/unit', requireAuth, async (req, res) => {
  const unitId = cleanText(req.body.unitId, 60);
  try {
    const contract = await ownContract(req.params.id, req.user);
    if (!contract) return res.status(404).json({ error: 'العقد غير موجود' });
    const badUnit = await unitError(unitId, contract, req.params.id, req.user);
    if (badUnit) return res.status(400).json({ error: badUnit });
    await propertiesRef.child(req.user).update({ ['links/' + req.params.id]: unitId || null });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تغيير الوحدة' });
  }
});

// التأمين والعمولة ورقم عقد إيجار
app.put('/api/contracts/:id/money', requireAuth, async (req, res) => {
  try {
    if (!(await ownContract(req.params.id, req.user))) return res.status(404).json({ error: 'العقد غير موجود' });
    const money = cleanMoney(req.body);
    const old = (await getProperties(req.user)).money[req.params.id] || {}, all = { ...old, ...money };
    if ((all.depositBack || 0) > (all.deposit || 0)) return res.status(400).json({ error: 'المبلغ المُعاد أكبر من مبلغ التأمين' });
    if (!(await saveUnitLink(undefined, req.params.id, req.user, money))) throw new Error('money not saved');
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحفظ' });
  }
});

// دفع التسوية للمالك يثبّت أرقامها، وإرجاعها يعيدها محسوبة من السداد المسجل
app.put('/api/settlements/:id/paid', requireAuth, async (req, res) => {
  try {
    const props = await getProperties(req.user), id = req.params.id;
    if (!Object.hasOwn(props.settlements, id)) return res.status(404).json({ error: 'التسوية غير موجودة، حدّث الصفحة' });
    const { ownerId, from, to } = props.settlements[id], item = { ownerId, from, to, paid: req.body.paid === true };
    if (item.paid) {
      item.paidDate = cleanDate(req.body.date);
      if (!item.paidDate) return res.status(400).json({ error: 'أدخل تاريخ الدفع' });
      const { collected, tax, rate, fee, cost, net } = settlementCalc(item, { ...propertyLists(props), links: props.links }, await getContractsFull(req.user));
      if (req.body.net !== undefined && round2(req.body.net) !== net) return res.status(409).json({ error: 'تغيّرت أرقام التسوية. حدّث الصفحة وراجعها قبل تسجيل الدفع.' });
      item.totals = { collected, tax, rate, fee, cost, net };
    }
    await propertiesRef.child(req.user).child('settlements').child(id).set(item);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحفظ' });
  }
});

// ملاحظات القضية
app.post('/api/cases/:id/notes', requireAuth, async (req, res) => {
  const note = { text: cleanText(req.body.text, 1000), date: cleanDate(req.body.date) };
  if (!note.text) return res.status(400).json({ error: 'اكتب الملاحظة' });
  if (!note.date) return res.status(400).json({ error: 'أدخل التاريخ' });
  try {
    if (!Object.hasOwn((await getProperties(req.user)).cases, req.params.id)) return res.status(404).json({ error: 'القضية غير موجودة، حدّث الصفحة' });
    await propertiesRef.child(req.user).update({ [`cases/${req.params.id}/notes/${newPropertyId()}`]: note });
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحفظ' });
  }
});
app.delete('/api/cases/:id/notes/:note', requireAuth, async (req, res) => {
  try {
    const { cases } = await getProperties(req.user), { id, note } = req.params;
    if (!Object.hasOwn(cases, id) || !Object.hasOwn(cases[id].notes || {}, note)) return res.status(404).json({ error: 'الملاحظة غير موجودة، حدّث الصفحة' });
    await propertiesRef.child(req.user).update({ [`cases/${id}/notes/${note}`]: null });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحذف' });
  }
});

// عرض تأجير الوحدة
app.put('/api/offers/:unitId', requireAuth, async (req, res) => {
  const offer = { title: cleanText(req.body.title), price: cleanNumber(req.body.price), text: cleanText(req.body.text, 2000), phone: cleanText(req.body.phone, 30) };
  if (!offer.title) return res.status(400).json({ error: 'اكتب عنوان العرض' });
  try {
    if (!Object.hasOwn((await getProperties(req.user)).units, req.params.unitId)) return res.status(404).json({ error: 'الوحدة غير موجودة، حدّث الصفحة' });
    await propertiesRef.child(req.user).update({ ['offers/' + req.params.unitId]: offer });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر حفظ العرض' });
  }
});

// تعديل بيانات مستأجر في كل عقوده دفعة واحدة
app.put('/api/tenants', requireAuth, async (req, res) => {
  const t = PROPERTY_KINDS.tenants(req.body), ids = Array.isArray(req.body.contractIds) ? req.body.contractIds.slice(0, 500) : [];
  if (!t.name) return res.status(400).json({ error: 'اكتب الاسم' });
  if (!ids.length) return res.status(400).json({ error: 'لا توجد عقود لهذا المستأجر' });
  try {
    const mine = new Set((await getContractsFull(req.user)).map((c) => c.id));
    const updates = {};
    for (const id of ids) {
      if (!mine.has(id)) return res.status(404).json({ error: 'أحد العقود غير موجود، حدّث الصفحة' });
      updates[id + '/tenantName'] = t.name;
      updates[id + '/tenantPhone'] = t.phone;
      updates[id + '/tenantRepresentative'] = t.representative;
    }
    await contractsRef.update(updates);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تعديل المستأجر' });
  }
});

app.post('/api/properties/:kind', requireAuth, async (req, res) => {
  const { kind } = req.params;
  if (!Object.hasOwn(PROPERTY_KINDS, kind)) return res.status(404).json({ error: 'غير موجود' });
  try {
    const item = PROPERTY_KINDS[kind](req.body);
    const error = kind === 'cases' && !(await ownContract(item.contractId, req.user)) ? 'اختر العقد' : propertyError(kind, item, await getProperties(req.user), '');
    if (error) return res.status(400).json({ error });
    const id = newPropertyId();
    await propertiesRef.child(req.user).child(kind).child(id).set(item);
    res.status(201).json({ ...item, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحفظ' });
  }
});

app.put('/api/properties/:kind/:id', requireAuth, async (req, res) => {
  const { kind, id } = req.params;
  if (!Object.hasOwn(PROPERTY_KINDS, kind) || kind === 'settlements') return res.status(404).json({ error: 'غير موجود' });
  try {
    const props = await getProperties(req.user);
    if (!Object.hasOwn(props[kind], id)) return res.status(404).json({ error: 'غير موجود، حدّث الصفحة' });
    const item = PROPERTY_KINDS[kind](req.body);
    const error = kind === 'cases' && !(await ownContract(item.contractId, req.user)) ? 'اختر العقد' : propertyError(kind, item, props, id);
    if (error) return res.status(400).json({ error });
    if (kind === 'cases') item.notes = props.cases[id].notes || {};
    await propertiesRef.child(req.user).child(kind).child(id).set(item);
    res.json({ ...item, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحفظ' });
  }
});

app.delete('/api/properties/:kind/:id', requireAuth, async (req, res) => {
  const { kind, id } = req.params;
  if (!Object.hasOwn(PROPERTY_KINDS, kind)) return res.status(404).json({ error: 'غير موجود' });
  try {
    const props = await getProperties(req.user);
    if (!Object.hasOwn(props[kind], id)) return res.status(404).json({ error: 'غير موجود، حدّث الصفحة' });
    const updates = { [kind + '/' + id]: null };
    if (kind === 'owners' && Object.values(props.buildings).some((b) => b.ownerId === id)) return res.status(409).json({ error: 'لهذا المالك مبانٍ. غيّر مالكها أولاً.' });
    if (kind === 'buildings' && Object.values(props.units).some((u) => u.buildingId === id)) return res.status(409).json({ error: 'في هذا المبنى وحدات. احذفها أولاً.' });
    if (kind === 'owners' && Object.values(props.settlements).some((s) => s.ownerId === id)) return res.status(409).json({ error: 'لهذا المالك تسويات مسجلة. احذفها أولاً.' });
    if (kind === 'settlements' && props.settlements[id].paid) return res.status(409).json({ error: 'هذه التسوية مدفوعة. أرجعها غير مدفوعة قبل حذفها.' });
    if (kind === 'units') {
      if (Object.values(props.maintenance).some((m) => m.unitId === id)) return res.status(409).json({ error: 'على هذه الوحدة طلبات صيانة مسجلة. احذفها أولاً.' });
      updates['offers/' + id] = null;
      const mine = new Set((await getContractsFull(req.user)).map((c) => c.id));
      const linked = Object.keys(props.links).filter((c) => props.links[c] === id);
      if (linked.some((c) => mine.has(c))) return res.status(409).json({ error: 'على هذه الوحدة عقود مربوطة. غيّر وحدتها أولاً.' });
      linked.forEach((c) => { updates['links/' + c] = null; }); // روابط عقود حُذفت من قبل
    }
    await propertiesRef.child(req.user).update(updates);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر الحذف' });
  }
});

// حالة كل وحدة الآن، ليجيب المساعد عن الشاغر والمؤجر
function summarizeUnits(props, contracts) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return Object.entries(props.units).map(([id, u]) => {
    const mine = contracts.filter((c) => !c.cancelled && props.links[c.id] === id);
    const current = mine.find((c) => new Date(c.startDate) <= today && today <= new Date(c.endDate));
    const status = current ? 'مؤجرة' : u.maintenance ? 'تحت الصيانة' : mine.some((c) => new Date(c.startDate) > today) ? 'محجوزة لعقد قادم' : 'شاغرة';
    return { unit: u.name, building: (props.buildings[u.buildingId] || {}).name || '', status, tenant: current ? current.tenantName : '', contractId: current ? current.id : '' };
  });
}

// مسح ملف PDF: عقود «إيجار» تُقرأ داخل الخادم، وغيرها عبر DeepSeek AI
app.post('/api/contracts/scan-pdf', requireAuth, upload.single('pdf'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'لم يتم رفع ملف PDF' });
  let text;
  try {
    text = (await pdfParse(req.file.buffer)).text || '';
  } catch (err) {
    console.error('PDF parse error:', err.message);
    return res.status(500).json({ error: 'تعذر قراءة ملف PDF' });
  }
  if (!text.trim()) return res.status(422).json({ error: 'الملف صورة بدون نص، فلا يمكن قراءته. اكتب بيانات العقد يدوياً.' });

  const ejar = readEjarContract(text);
  if (ejar) {
    applyPropertyNameRule(ejar.extracted);
    return res.json({ extracted: ejar.extracted, warnings: ejar.warnings, source: 'ejar' });
  }
  try {
    const extracted = await callDeepSeek(text);
    applyPropertyNameRule(extracted);
    res.json({ extracted, warnings: [], source: 'ai' });
  } catch (aiErr) {
    console.log('تعذرت قراءة العقد بالذكاء الاصطناعي:', aiErr.message);
    res.status(502).json({ error: 'هذا الملف ليس على نموذج «إيجار»، وتعذرت قراءته بالذكاء الاصطناعي. اكتب بيانات العقد يدوياً.' });
  }
});

// اسم العقار يُجعل مطابقاً لاسم المستأجر تلقائياً بعد الاستخراج
function applyPropertyNameRule(extracted) {
  if (extracted && extracted.tenantName) extracted.propertyName = extracted.tenantName;
  return extracted;
}

// --- المساعد الشخصي الذكي ---

const ASSIST_MAX_HISTORY = 10; // آخر 10 رسائل (5 تبادلات) تُحفظ في ذاكرة المحادثة

// يحوّل عقود المستخدم إلى ملخص نصي يوضح للذكاء الاصطناعي بياناته فقط
function summarizeContracts(list) {
  return list.map((c) => {
    const paid = c.payments.filter((p) => p.status === 'paid' || p.paidAmount >= (p.amount || 0));
    const partial = c.payments.filter((p) => p.status !== 'paid' && p.paidAmount > 0);
    const overdue = c.payments.filter((p) => p.status !== 'paid' && p.paidAmount < (p.amount || 0) && new Date(p.date) < new Date());
    return {
      id: c.id,
      propertyName: c.propertyName,
      tenantName: c.tenantName,
      tenantPhone: c.tenantPhone,
      startDate: c.startDate,
      endDate: c.endDate,
      totalValue: c.totalValue,
      hasTax: c.hasTax,
      taxRate: c.taxRate,
      paymentFrequency: c.paymentFrequency,
      cancelled: c.cancelled,
      payments: c.payments.map((p) => ({
        label: p.label,
        date: p.date,
        amount: p.amount,
        paidAmount: p.paidAmount || 0,
        status: p.status,
      })),
      counts: { paid: paid.length, partial: partial.length, overdue: overdue.length, total: c.payments.length },
    };
  });
}

// إجماليات محسوبة على الخادم من دفعات المستخدم — يعتمد عليها الذكاء دون إعادة حساب
function computeAssistantTotals(list, alertDays, endAlertDays) {
  const totals = {
    active: 0, upcoming: 0, expired: 0, cancelled: 0,
    paidCount: 0, paidTotal: 0,
    unpaidCount: 0, unpaidTotal: 0,
    overdueCount: 0, overdueTotal: 0,
    dueSoonCount: 0, dueSoonTotal: 0,
    partialCount: 0, partialRemaining: 0,
    endingCount: 0, endingContractIds: [],
  };
  const today = new Date(); today.setHours(0, 0, 0, 0);
  list.forEach((c) => {
    if (c.cancelled) { totals.cancelled++; return; }
    const s = new Date(c.startDate), e = new Date(c.endDate);
    if (today < s) totals.upcoming++;
    else if (today > e) totals.expired++;
    else totals.active++;
    if (!isNaN(e) && today <= e) {
      const endDiff = Math.round((e - today) / 86400000);
      if (endDiff >= 0 && endDiff <= endAlertDays) { totals.endingCount++; totals.endingContractIds.push(c.id); }
    }
    (c.payments || []).forEach((p) => {
      const amount = p.amount || 0;
      const paid = p.paidAmount || 0;
      const remaining = Math.max(0, amount - paid);
      if (p.status === 'paid' || paid >= amount) { totals.paidCount++; totals.paidTotal += amount; return; }
      totals.unpaidCount++; totals.unpaidTotal += remaining;
      if (paid > 0) { totals.partialCount++; totals.partialRemaining += remaining; }
      const due = new Date(p.date);
      const diff = Math.round((due - today) / 86400000);
      if (diff < 0) { totals.overdueCount++; totals.overdueTotal += remaining; }
      else if (diff <= alertDays) { totals.dueSoonCount++; totals.dueSoonTotal += remaining; }
    });
  });
  return totals;
}

function sseEvent(obj) { return 'data: ' + JSON.stringify(obj) + '\n\n'; }

// مساعد ذكي يجيب عن أسئلة المستخدم بناءً على عقوده فقط، مع ذاكرة محادثة وتدفق
app.post('/api/assistant', requireAuth, async (req, res) => {
  const question = String(req.body.question || '').trim();
  if (!question) return res.status(400).json({ error: 'اكتب سؤالك أولاً' });
  const isStream = req.body.stream === true;
  if (!DEEPSEEK_API_KEY) return res.status(500).json({ error: 'DEEPSEEK_API_KEY غير مضبوط — أضفه في متغيرات البيئة' });
  const token = (req.headers.authorization || '').slice(7);
  const sess = sessions.get(token);
  const history = sess && Array.isArray(sess.history) ? sess.history : [];

  try {
    const list = await getContractsFull(req.user);
    const settingsSnap = await settingsRef.child(req.user).once('value');
    const s = settingsSnap.val() || {};
    const alertDays = Number(s.paymentAlertDays) || 7;
    const endAlertDays = Number(s.endAlertDays) || 30;
    const totals = computeAssistantTotals(list, alertDays, endAlertDays);
    const props = await getProperties(req.user);
    const units = summarizeUnits(props, list), unitName = (id) => { const u = props.units[id]; return u ? `${(props.buildings[u.buildingId] || {}).name || ''}، ${u.name}` : ''; };
    const maintenance = Object.values(props.maintenance).filter((m) => m.st !== 'done').slice(0, 100).map((m) => ({ problem: m.title, unit: unitName(m.unitId), urgent: m.pri === 'high', status: m.st === 'work' ? 'قيد العمل' : 'جديد', date: m.date }));
    const cases = Object.values(props.cases).filter((k) => k.st === 'open').slice(0, 100).map((k) => ({ type: k.type, tenant: (list.find((c) => c.id === k.contractId) || {}).tenantName || '', amount: k.amount, court: k.court, nextDate: k.next }));
    totals.unitsCount = units.length;
    totals.vacantUnitsCount = units.filter((u) => u.status === 'شاغرة').length;
    const now = new Date();
    const nowInfo = {
      iso: now.toISOString(),
      date: now.toLocaleDateString('en-CA'),
      weekday: now.toLocaleDateString('ar-SA', { weekday: 'long' }),
    };
    const context = JSON.stringify({ user: req.user, now: nowInfo, totals, units, maintenance, cases, contracts: summarizeContracts(list) });

    const prompt = `أنت مساعد شخصي خبير بمتابعة عقود الإيجار داخل تطبيق لإدارة العقود.

المستخدم: ${req.user}
التاريخ والوقت الحاليان الآن: ${nowInfo.iso} (${nowInfo.date} — ${nowInfo.weekday})
بيانات عقود المستخدم (JSON فقط — لا تعتمد على أي معلومات خارجها):
${context}

مهمتك: الإجابة عن سؤال المستخدم الحالي باللغة العربية، معتمدا فقط على بياناته أعلاه وعلى سياق المحادثة السابقة.

قواعد:
- كن مختصراً جداً: أجب بجملة أو جملتين، واذكر الأرقام والأسماء فقط دون شرح طويل.
- لا تكرر الأسئلة ولا تفتح بمقدمات مثل "بالتأكيد" أو "سأساعدك".
- ابدأ بالإجابة مباشرة، ثم إن لزم سطر واحد للتفصيل.
- إذا كان السؤال عن مبلغ متأخر أو قادم أو مدفوع، استخدم حقل totals المحسوب بدقة على الخادم واذكر النتيجة مباشرة دون إعادة الحساب.
- اعتمد على "now" في البيانات لتحديد الوقت الحالي، واحسب المدد والتواريخ (كم تبقى، كم مضى) من التاريخ الحالي الفعلي لا من أي تخمين.
- اذكر اسم العقار واسم المستأجر عند ذكر تفاصيل.
- للسؤال عن الوحدات الشاغرة أو المؤجرة استخدم حقل units، وعددها في totals. إذا كان فارغاً فالمستخدم لم يضف وحداته بعد.
- للسؤال عن الصيانة المفتوحة استخدم maintenance، وعن القضايا المفتوحة استخدم cases. إذا كان الحقل فارغاً فلا يوجد شيء مفتوح.
- إذا كانت البيانات لا تكفي للإجابة، اذكر ذلك بصراحة.
- لا تفصح عن أي معلومات لأي مستخدم آخر غير المستخدم أعلاه.
- إذا طلب إنشاء شيء منفصل عن متابعة العقود (كقصيدة أو وصفة أو برمجة)، اعتذر بلطف وذكّره أن مهمتك متابعة عقود الإيجار فقط، واعرض عليه المساعدة في استفسارات عقوده.

سياق المحادثة السابقة (آخر ${ASSIST_MAX_HISTORY} رسالة):
${history.length ? history.map((m) => (m.role === 'user' ? 'سؤال المستخدم: ' : 'إجابتك: ') + m.content).join('\n\n') : 'لا يوجد'}

سؤال المستخدم الحالي: ${question}`;

    const body = JSON.stringify({
      model: 'deepseek-chat',
      messages: [
        { role: 'system', content: 'أنت مساعد عقارات ذكي مختصر: أجيب مباشرة بجملة أو جملتين بالعربية، بأرقام واضحة، دون مقدمات أو شرح.' },
        { role: 'user', content: prompt }
      ],
      temperature: 0.3,
      max_tokens: 1200,
      stream: isStream
    });

    const options = {
      hostname: 'api.deepseek.com',
      path: '/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + DEEPSEEK_API_KEY,
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 90000
    };

    function saveToHistory(answerText) {
      if (!sess) return;
      sess.history = sess.history || [];
      sess.history.push({ role: 'user', content: question });
      sess.history.push({ role: 'assistant', content: answerText });
      if (sess.history.length > ASSIST_MAX_HISTORY) sess.history = sess.history.slice(-ASSIST_MAX_HISTORY);
    }

    if (isStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      let ended = false;
      const send = (evt) => { if (ended) return; res.write(sseEvent(evt)); };
      const end = (evt) => { if (ended) return; ended = true; if (evt) res.write(sseEvent(evt)); res.end(); };
      let answer = '';
      const httpReq = https.request(options, (response) => {
        if (response.statusCode !== 200) {
          let d = '';
          response.on('data', (chunk) => d += chunk);
          response.on('end', () => {
            let msg = 'تعذر استدعاء الذكاء الاصطناعي';
            try { const j = JSON.parse(d); if (j.error && j.error.message) msg += ': ' + j.error.message; } catch (e) {}
            end({ error: msg });
          });
          return;
        }
        response.setEncoding('utf8');
        let buffer = '';
        response.on('data', (chunk) => {
          buffer += chunk;
          let nl;
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;
            try {
              const j = JSON.parse(payload);
              const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
              if (delta) { answer += delta; send({ delta }); }
            } catch (e) {}
          }
        });
        response.on('end', () => {
          saveToHistory(answer.trim());
          end({ done: true });
        });
        response.on('error', (e) => end({ error: 'انقطع الاتصال بالذكاء الاصطناعي: ' + e.message }));
      });
      httpReq.on('error', (e) => end({ error: 'تعذر الاتصال بالذكاء الاصطناعي: ' + e.message }));
      httpReq.on('timeout', () => { httpReq.destroy(); end({ error: 'انتهت مهلة الذكاء الاصطناعي' }); });
      httpReq.write(body);
      httpReq.end();
      return;
    }

    const httpReq = https.request(options, (response) => {
      let data = '';
      response.on('data', (chunk) => data += chunk);
      response.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.error) return res.status(502).json({ error: 'تعذر استدعاء الذكاء الاصطناعي: ' + json.error.message });
          const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
          if (!content) return res.status(502).json({ error: 'رد فارغ من الذكاء الاصطناعي' });
          saveToHistory(content.trim());
          res.json({ answer: content.trim() });
        } catch (e) {
          res.status(502).json({ error: 'فشل تحليل رد الذكاء الاصطناعي' });
        }
      });
    });
    httpReq.on('error', (e) => res.status(502).json({ error: 'تعذر الاتصال بالذكاء الاصطناعي: ' + e.message }));
    httpReq.on('timeout', () => { httpReq.destroy(); res.status(502).json({ error: 'انتهت مهلة الذكاء الاصطناعي' }); });
    httpReq.write(body);
    httpReq.end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تجهيز بيانات المساعد' });
  }
});

// --- إعدادات التنبيهات (مخزنة في Realtime Database) ---
app.get('/api/settings', requireAuth, async (req, res) => {
  try {
    const snap = await settingsRef.child(req.user).once('value');
    const data = snap.val() || {};
    res.json({
      paymentAlertDays: Number(data.paymentAlertDays) || 7,
      endAlertDays: Number(data.endAlertDays) || 30,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر جلب الإعدادات' });
  }
});

app.put('/api/settings', requireAuth, async (req, res) => {
  const { paymentAlertDays, endAlertDays } = req.body;
  try {
    await settingsRef.child(req.user).set({
      paymentAlertDays: Number(paymentAlertDays) || 7,
      endAlertDays: Number(endAlertDays) || 30,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر حفظ الإعدادات' });
  }
});

function callDeepSeek(text) {
  return new Promise((resolve, reject) => {
    if(!DEEPSEEK_API_KEY){ reject(new Error('DEEPSEEK_API_KEY غير مضبوط — أضفه في متغيرات البيئة')); return; }
    const prompt = `استخرج بيانات عقد الإيجار هذا وأرجع JSON فقط

الحقول المطلوبة:
- propertyName: اسم العقار (نص)
- tenantName: اسم المستأجر (نص)
- tenantPhone: رقم جوال المستأجر (نص)
- tenantRepresentative: مندوب المستأجر أو الممثل (نص)
- startDate: تاريخ بداية العقد (YYYY-MM-DD)
- endDate: تاريخ نهاية العقد (YYYY-MM-DD)
- totalValue: قيمة العقد الإجمالية بالأرقام فقط
- vatInclusive: هل القيمة شامل الضريبة؟ (true/false)
- vatRate: نسبة الضريبة بالأرقام (مثلاً 15)
- payments: مصفوفة من الدفعات، كل دفعة فيها:
  - label: اسم الدفعة أو رقمها
  - date: تاريخ استحقاق الدفعة (YYYY-MM-DD)
  - amount: مبلغ الدفعة بالأرقام
  - status: الحالة (paid أو unpaid)

ملاحظات مهمة:
- إذا العقد يذكر ضريبة 15% فـ vatInclusive = true
- إذا العقد لا يذكر ضريبة فـ vatInclusive = false
- استخرج كل الدفعات الموجودة في العقد بمواعيدها
- إذا ما في دفعات محددة، اجعل payments مصفوفة فاضية

العقد:
${text}`;

    const body = JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
      temperature: 0.1,
      max_tokens: 4096
    });

    const options = {
      hostname: 'api.deepseek.com',
      path: '/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + DEEPSEEK_API_KEY,
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 30000
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.error) return reject(new Error(json.error.message));
          const content = json.choices[0].message.content;
          const clean = content.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
          const result = JSON.parse(clean);
          // تحويل رقم الهاتف: +9665xxxxxxx → 05xxxxxxxx
          let phone = (result.tenantPhone || '').replace(/[^0-9+]/g, '');
          if (phone.startsWith('+966')) phone = '0' + phone.slice(4);
          else if (phone.startsWith('966') && phone.length > 3) phone = '0' + phone.slice(3);

          resolve({
            propertyName: result.propertyName || '',
            tenantName: result.tenantName || '',
            tenantPhone: phone,
            tenantRepresentative: result.tenantRepresentative || '',
            startDate: result.startDate || '',
            endDate: result.endDate || '',
            totalValue: parseFloat(result.totalValue) || 0,
            hasTax: result.vatInclusive !== undefined ? result.vatInclusive : (result.hasTax !== undefined ? result.hasTax : true),
            taxRate: parseFloat(result.vatRate || result.taxRate) || 15,
            payments: (result.payments || []).map(p => ({
              label: p.label || 'دفعة',
              date: p.date || '',
              status: p.status || 'unpaid',
              amount: parseFloat(p.amount) || 0
            }))
          });
        } catch (e) {
          reject(new Error('فشل تحليل رد الذكاء الاصطناعي'));
        }
      });
    });

    req.on('error', (e) => reject(new Error(e.message)));
    req.on('timeout', () => { req.destroy(); reject(new Error('انتهت المهلة')); });
    req.write(body);
    req.end();
  });
}

app.get('/webhook/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === WA_VERIFY_TOKEN) return res.status(200).send(challenge);
  res.sendStatus(403);
});

app.post('/webhook/whatsapp', (req, res) => {
  const entry = req.body && req.body.entry;
  if (entry && entry[0] && entry[0].changes) {
    entry[0].changes.forEach((ch) => {
      const v = ch.value || {};
      (v.statuses || []).forEach((s) => {
        console.log('[WA] رسالة ' + s.id + ' → ' + s.status + ' (' + s.recipient_id + ')');
      });
      (v.messages || []).forEach((m) => {
        console.log('[WA] واردة من ' + m.from + ': ' + (m.text ? m.text.body : 'غير نصية'));
      });
    });
  }
  res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`✅ الخادم يعمل على http://localhost:${PORT}`);
  console.log('☁️ قاعدة البيانات: Firebase Realtime Database (سحابية مشتركة)');
});
