// سكربت إعادة تعيين كلمة مرور المدير المنسية
// التشغيل: node recover-admin.js
// يعرض اسم مستخدم المدير ثم يطلب كلمة مرور جديدة (كلمات المرور لا تُخزَّن نصياً)
const path = require('path');
const crypto = require('crypto');
const readline = require('readline/promises');
const admin = require('firebase-admin');

const MIN_PASSWORD_LENGTH = 8;

const sa = require(path.join(__dirname, 'serviceAccountKey.json'));
admin.initializeApp({
  credential: admin.credential.cert(sa),
  databaseURL: 'https://alqaih-default-rtdb.europe-west1.firebasedatabase.app'
});

async function main() {
  const ref = admin.database().ref('admin');
  const data = (await ref.once('value')).val();
  if (!data || !data.username) {
    console.log('لا يوجد حساب مدير مسجل بعد.');
    return;
  }
  console.log('اسم المستخدم: ' + data.username);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const password = await rl.question('كلمة المرور الجديدة (اتركها فارغة للإلغاء): ');
  rl.close();
  if (!password) {
    console.log('أُلغيت العملية، لم يتغير شيء.');
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`كلمة المرور قصيرة جداً (${MIN_PASSWORD_LENGTH} أحرف على الأقل)`);
  }
  // نفس طريقة التشفير في server.js، و passPlain: null يحذف أي نسخة نصية قديمة
  const salt = crypto.randomBytes(16).toString('hex');
  const passHash = crypto.scryptSync(password, salt, 32).toString('hex');
  await ref.update({ salt, passHash, passPlain: null });
  console.log('تم تغيير كلمة المرور. أعد تشغيل الخادم لإنهاء الجلسات القديمة.');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('تعذرت العملية: ' + err.message);
  process.exit(1);
});
