// Texting and emailing a store its labor target. Outbound only. A store's saved
// number is not a person RC Tracker knows, so these go straight to Twilio rather
// than through RC Tracker's consent check; the first text to a number carries a
// STOP line, and Twilio itself blocks a number that opted out.

const money = n => '$' + Math.round(n).toLocaleString('en-US');

// US numbers only, stored as +1XXXXXXXXXX. Anything else is null.
function normPhone(raw) {
  const d = String(raw ?? '').replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  return ten.length === 10 && /^[2-9]/.test(ten) ? '+1' + ten : null;
}

function normEmail(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

// Plain ASCII on purpose: one character outside the basic SMS alphabet halves
// how much fits in a text.
function message({ storeName, label, range, forecast, target, sender, first }) {
  const pct = (target / forecast * 100).toFixed(1);
  let s = `${storeName} ${label} (${range}): forecast sales ${money(forecast)}. Your HotSchedules labor target is ${money(target)} (${pct}%). If you think the forecast needs to be adjusted, let me know.`;
  s += ` Text me once your schedule is finalized so I can review it. - ${sender}`;
  if (first) s += ' Reply STOP to opt out.';
  return s;
}

// Pacing for the week in progress: labor used so far plus what is still on the
// schedule, against the target. diff is target minus that, so negative is over.
function paceMessage({ storeName, label, diff, sender, first }) {
  let s = `${storeName} ${label} pacing: based on the labor you have already used and what you have left scheduled this week, `;
  s += diff < 0
    ? `you will overuse labor by ${money(-diff)}. Text me what adjustments you are making to ensure you hit labor.`
    : `you are on pace to finish ${money(diff)} under your labor target. Keep it there.`;
  s += ` - ${sender}`;
  if (first) s += ' Reply STOP to opt out.';
  return s;
}

const configured = () => ({
  sms: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER),
  email: !!process.env.VELOCITY_EMAIL_PASS,
});

// Twilio 21610: the number replied STOP. The caller marks the contact, not retries.
async function sendSms(to, body) {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  if (!configured().sms) throw new Error('Texting is not set up on the server');
  try {
    await require('twilio')(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN).messages.create({ to, from: TWILIO_FROM_NUMBER, body });
  } catch (e) {
    const err = new Error(e.code === 21610 ? 'This number opted out of texts' : (e.message || 'Text failed'));
    err.optedOut = e.code === 21610;
    throw err;
  }
}

async function sendEmail(to, subject, body) {
  if (!configured().email) throw new Error('Email is not set up on the server');
  const user = process.env.VELOCITY_EMAIL_USER || 'velocityai.reports@gmail.com';
  const transporter = require('nodemailer').createTransport({ service: 'gmail', auth: { user, pass: process.env.VELOCITY_EMAIL_PASS } });
  await transporter.sendMail({ from: `"P.AI Labor" <${user}>`, to, subject, text: body });
}

module.exports = { normPhone, normEmail, message, paceMessage, configured, sendSms, sendEmail };
