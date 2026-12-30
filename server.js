const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const db = require('./db');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const JWT_SECRET = process.env.JWT_SECRET || 'korapay_jwt_super_secret_2026';
const ORDER_LOCK_MS = 10 * 60 * 1000; // 10 minutes countdown like reference app

const MILESTONES = [
  { target: 2000, reward: 10, label: '2K' },
  { target: 5000, reward: 17, label: '5K' },
  { target: 10000, reward: 57, label: '10K' },
  { target: 20000, reward: 97, label: '20K' },
  { target: 50000, reward: 197, label: '50K' }
];

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function isToday(isoStr) {
  return Boolean(isoStr && isoStr.slice(0, 10) === todayKey());
}

function isYesterday(isoStr) {
  if (!isoStr) return false;
  const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  return isoStr.slice(0, 10) === y;
}

function withinDays(isoStr, days) {
  if (!isoStr) return false;
  return (Date.now() - new Date(isoStr).getTime()) <= days * 86400000;
}

function detectSlab(amount) {
  if (amount <= 200) return { slab: '100-200', pct: 4.0, bonus: 2.0 };
  if (amount <= 500) return { slab: '200-500', pct: 4.0, bonus: 2.0 };
  if (amount <= 1000) return { slab: '500-1000', pct: 4.0, bonus: 0.0 };
  if (amount <= 2000) return { slab: '1000-2000', pct: 3.5, bonus: 0.0 };
  return { slab: '2000-3000', pct: 3.5, bonus: 0.0 };
}

function releaseExpiredOrders() {
  const now = Date.now();
  let changed = false;
  for (const o of db.state.orders) {
    if (o.status === 'LOCKED' && o.locked_until && o.locked_until < now) {
      const user = db.state.users.find(u => u.id === o.claimed_by);
      if (user) {
        user.pending_balance = round2(Math.max(0, user.pending_balance - o.amount));
      }
      o.status = 'OPEN';
      o.claimed_by = null;
      o.locked_until = null;
      o.payer_provider = null;
      o.payer_vpa = null;
      o.payer_card_id = null;
      changed = true;
    }
  }
  if (changed) db.save();
}

function addTx(userId, type, amount, note, status = 'SUCCESS', extra = {}) {
  const tx = {
    id: db.nextId('transactions'),
    user_id: userId,
    type,
    amount: round2(amount),
    note,
    status,
    ...extra,
    created_at: new Date().toISOString()
  };
  db.state.transactions.push(tx);
  return tx;
}

function completeOrder(orderId) {
  const order = db.state.orders.find(o => o.id === Number(orderId));
  if (!order || !['SUBMITTED', 'ABNORMAL'].includes(order.status)) {
    throw new Error('Order current state me complete nahi ho sakta');
  }
  const user = db.state.users.find(u => u.id === order.claimed_by);
  if (!user) throw new Error('Claimed user not found');

  const teamPct = parseFloat(db.state.settings.team_commission_pct || '0.4');
  const commission = round2((order.amount * order.commission_pct) / 100);
  const bonus = round2(order.activity_bonus || 0);
  const totalCredit = round2(order.amount + commission + bonus);

  order.status = 'COMPLETED';
  order.abnormal_reason = null;
  order.completed_at = new Date().toISOString();

  user.balance = round2(user.balance + totalCredit);
  user.locking_balance = round2(Math.max(0, user.locking_balance - order.amount));
  user.total_deposit = round2(user.total_deposit + order.amount);
  user.total_earnings = round2(user.total_earnings + commission);
  user.total_bonus = round2(user.total_bonus + bonus);
  user.performance_quota = Math.min(user.performance_target, round2(user.performance_quota + order.amount));

  addTx(user.id, 'ORDER_CREDIT', order.amount, `Order ${order.order_code} principal`);
  addTx(user.id, 'COMMISSION', commission, `Order ${order.order_code} (${order.commission_pct}%)`);
  if (bonus > 0) {
    addTx(user.id, 'BONUS', bonus, `Activity bonus ${order.order_code}`);
  }

  // Upline Team Commission (Level A)
  if (user.referred_by) {
    const upline = db.state.users.find(u => u.id === user.referred_by);
    const teamComm = round2((order.amount * teamPct) / 100);
    if (upline && teamComm > 0) {
      upline.balance = round2(upline.balance + teamComm);
      upline.total_earnings = round2(upline.total_earnings + teamComm);
      addTx(upline.id, 'TEAM_COMMISSION', teamComm, `Subline ID ${user.uid} order ${order.order_code}`);
    }
  }

  db.save();
  return { order_code: order.order_code, totalCredit, commission, bonus };
}

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Login required' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Session expired. Dobara login karein.' });
  }
}

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

function verifyGatewaySig(req, res, next) {
  const secret = db.state.settings.gateway_secret || 'KORA_GATEWAY_SECRET_2026';
  const sig = req.headers['x-signature'];
  const directKey = req.headers['x-gateway-key'];
  const expected = crypto.createHmac('sha256', secret)
    .update(JSON.stringify(req.body))
    .digest('hex');
  if (sig === expected || directKey === secret) return next();
  return res.status(401).json({ error: 'Invalid gateway signature/key' });
}

app.get('/health', (req, res) => res.json({ status: 'ok', app: db.state.settings.app_name }));

// ==================== AUTH ====================
app.post('/api/auth/register', (req, res) => {
  const phone = String(req.body.phone || '').trim();
  const password = String(req.body.password || '');
  const referralCode = String(req.body.referral_code || '').trim().toUpperCase();

  if (phone.length < 10 || password.length < 4) {
    return res.status(400).json({ error: 'Valid 10-digit mobile number aur min 4-char password dalein' });
  }
  if (db.state.users.some(u => u.phone === phone)) {
    return res.status(400).json({ error: 'Ye mobile number pehle se registered hai' });
  }

  let referrer = null;
  if (referralCode) {
    referrer = db.state.users.find(u => u.referral_code === referralCode) || null;
  }

  const uid = String(Math.floor(100000 + Math.random() * 900000));
  const myRef = 'KP' + uid.slice(-4);
  const newUser = {
    id: db.nextId('users'),
    uid,
    phone,
    password_hash: bcrypt.hashSync(password, 10),
    secondary_pin_hash: null,
    role: 'user',
    referral_code: myRef,
    referred_by: referrer ? referrer.id : null,
    balance: 0,
    pending_balance: 0,
    locking_balance: 0,
    total_earnings: 0,
    total_bonus: 0,
    total_deposit: 0,
    total_withdrawal: 0,
    performance_quota: 0,
    performance_target: 300,
    upi_task_claimed: 0,
    claimed_milestones: [],
    created_at: new Date().toISOString()
  };

  db.state.users.push(newUser);
  db.save();

  const token = jwt.sign({ id: newUser.id, role: newUser.role }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, uid, referral_code: myRef });
});

app.post('/api/auth/login', (req, res) => {
  const phone = String(req.body.phone || '').trim();
  const password = String(req.body.password || '');
  const user = db.state.users.find(u => u.phone === phone);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Mobile number ya password galat hai' });
  }
  const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, role: user.role, uid: user.uid });
});

app.post('/api/auth/password', auth, (req, res) => {
  const { type, oldValue, newValue } = req.body;
  const user = db.state.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!newValue || String(newValue).length < 4) {
    return res.status(400).json({ error: 'Minimum 4 characters required' });
  }

  if (type === 'secondary') {
    if (user.secondary_pin_hash && !bcrypt.compareSync(String(oldValue || ''), user.secondary_pin_hash)) {
      return res.status(400).json({ error: 'Purana Secondary Password galat hai' });
    }
    user.secondary_pin_hash = bcrypt.hashSync(String(newValue), 10);
    db.save();
    return res.json({ message: 'Secondary Password update ho gaya' });
  }

  if (!bcrypt.compareSync(String(oldValue || ''), user.password_hash)) {
    return res.status(400).json({ error: 'Purana Login Password galat hai' });
  }
  user.password_hash = bcrypt.hashSync(String(newValue), 10);
  db.save();
  res.json({ message: 'Login Password update ho gaya' });
});

// ==================== DASHBOARD, MILESTONES & UPI ====================
app.get('/api/dashboard', auth, (req, res) => {
  releaseExpiredOrders();
  const user = db.state.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const myTxToday = db.state.transactions.filter(t => t.user_id === user.id && isToday(t.created_at));
  const todayDeposit = round2(myTxToday.filter(t => t.type === 'ORDER_CREDIT').reduce((s, t) => s + t.amount, 0));
  const today = {
    today_deposit: todayDeposit,
    today_withdrawal: round2(myTxToday.filter(t => t.type === 'WITHDRAWAL' && t.status !== 'REJECTED').reduce((s, t) => s + t.amount, 0)),
    today_earnings: round2(myTxToday.filter(t => t.type === 'COMMISSION').reduce((s, t) => s + t.amount, 0)),
    team_commission: round2(myTxToday.filter(t => t.type === 'TEAM_COMMISSION').reduce((s, t) => s + t.amount, 0)),
    today_bonus: round2(myTxToday.filter(t => t.type === 'BONUS').reduce((s, t) => s + t.amount, 0))
  };

  const claimedList = Array.isArray(user.claimed_milestones) ? user.claimed_milestones : [];
  const prefix = todayKey() + ':';
  const milestones = MILESTONES.map(m => ({
    ...m,
    claimed: claimedList.includes(prefix + m.target),
    eligible: todayDeposit >= m.target
  }));

  const paymentMethods = db.state.payment_methods.filter(m => m.user_id === user.id).reverse();
  const sublinesCount = db.state.users.filter(u => u.referred_by === user.id).length;
  const abnormalCount = db.state.orders.filter(o => o.claimed_by === user.id && o.status === 'ABNORMAL').length;
  const activeOrder = db.state.orders.find(o => o.claimed_by === user.id && o.status === 'LOCKED') || null;
  const pendingWithdrawal = round2(
    db.state.transactions
      .filter(t => t.user_id === user.id && t.type === 'WITHDRAWAL' && t.status === 'PENDING')
      .reduce((s, t) => s + t.amount, 0)
  );

  const safeUser = {
    id: user.id,
    uid: user.uid,
    phone: user.phone,
    role: user.role,
    referral_code: user.referral_code,
    balance: user.balance,
    pending_balance: user.pending_balance,
    locking_balance: user.locking_balance,
    pending_withdrawal: pendingWithdrawal,
    total_earnings: user.total_earnings,
    total_bonus: user.total_bonus,
    total_deposit: user.total_deposit,
    total_withdrawal: user.total_withdrawal,
    performance_quota: user.performance_quota,
    performance_target: user.performance_target,
    upi_task_claimed: user.upi_task_claimed,
    has_secondary_pin: Boolean(user.secondary_pin_hash)
  };

  const publicSettings = { ...db.state.settings };
  delete publicSettings.gateway_secret;

  res.json({
    user: safeUser,
    today,
    milestones,
    active_order: activeOrder,
    payment_methods: paymentMethods,
    sublines_count: sublinesCount,
    abnormal_count: abnormalCount,
    settings: publicSettings
  });
});

app.post('/api/rewards/claim-milestone', auth, (req, res) => {
  const target = Number(req.body.target);
  const milestone = MILESTONES.find(m => m.target === target);
  if (!milestone) return res.status(400).json({ error: 'Invalid milestone' });

  const user = db.state.users.find(u => u.id === req.user.id);
  const todayDeposit = round2(
    db.state.transactions
      .filter(t => t.user_id === user.id && t.type === 'ORDER_CREDIT' && isToday(t.created_at))
      .reduce((s, t) => s + t.amount, 0)
  );

  if (todayDeposit < milestone.target) {
    return res.status(400).json({ error: `Pehle ₹${milestone.target} daily quota complete karein` });
  }

  user.claimed_milestones = Array.isArray(user.claimed_milestones) ? user.claimed_milestones : [];
  const key = `${todayKey()}:${milestone.target}`;
  if (user.claimed_milestones.includes(key)) {
    return res.status(400).json({ error: 'Ye reward aaj ke liye pehle hi claim ho chuka hai' });
  }

  user.claimed_milestones.push(key);
  user.balance = round2(user.balance + milestone.reward);
  user.total_bonus = round2(user.total_bonus + milestone.reward);
  addTx(user.id, 'BONUS', milestone.reward, `Daily Quota Reward (${milestone.label})`);
  db.save();

  res.json({ message: `₹${milestone.reward} Reward wallet me credit ho gaya!` });
});

app.post('/api/upi/bind', auth, (req, res) => {
  const { provider, type, upi_id, account_name, account_no, ifsc } = req.body;
  if (!upi_id && !account_no) {
    return res.status(400).json({ error: 'UPI ID ya Bank Account Number zaroori hai' });
  }
  const user = db.state.users.find(u => u.id === req.user.id);
  const reward = parseFloat(db.state.settings.bind_upi_reward || '20');

  db.state.payment_methods.push({
    id: db.nextId('payment_methods'),
    user_id: user.id,
    provider: String(provider || 'PhonePe').trim(),
    type: type || (upi_id ? 'UPI' : 'BANK'),
    upi_id: String(upi_id || '').trim(),
    account_name: String(account_name || '').trim(),
    account_no: String(account_no || '').trim(),
    ifsc: String(ifsc || '').trim().toUpperCase(),
    is_active: 1,
    created_at: new Date().toISOString()
  });

  let bonusAwarded = 0;
  if (user.upi_task_claimed === 0) {
    bonusAwarded = reward;
    user.upi_task_claimed = 1;
    user.balance = round2(user.balance + reward);
    user.total_bonus = round2(user.total_bonus + reward);
    addTx(user.id, 'BONUS', reward, 'Bind UPI Task Reward');
  }

  db.save();
  res.json({ message: `${provider || 'UPI'} tool add ho gaya!`, bonus_awarded: bonusAwarded });
});

// ==================== ORDER MATCHING POOL ====================
app.get('/api/orders/market', auth, (req, res) => {
  releaseExpiredOrders();
  const channel = req.query.channel === 'USDT' ? 'USDT' : 'BANK';
  const min = parseFloat(req.query.min) || 0;
  const max = parseFloat(req.query.max) || 99999999;
  const sort = req.query.sort === 'desc' ? 'desc' : 'asc';

  const openOrders = db.state.orders.filter(
    o => o.status === 'OPEN' && o.channel === channel && o.amount >= min && o.amount <= max
  );

  const slabMap = {};
  for (const o of openOrders) {
    if (!slabMap[o.slab]) {
      slabMap[o.slab] = {
        slab: o.slab,
        available_count: 0,
        sample_amount: o.amount,
        commission_pct: o.commission_pct,
        activity_bonus: o.activity_bonus,
        sample_quota: o.quota_credit
      };
    }
    slabMap[o.slab].available_count += 1;
    if (o.amount < slabMap[o.slab].sample_amount) {
      slabMap[o.slab].sample_amount = o.amount;
      slabMap[o.slab].sample_quota = o.quota_credit;
    }
  }

  const slabs = Object.values(slabMap).sort((a, b) =>
    sort === 'asc' ? a.sample_amount - b.sample_amount : b.sample_amount - a.sample_amount
  );

  const activeOrder = db.state.orders.find(o => o.claimed_by === req.user.id && o.status === 'LOCKED') || null;
  const myOrders = db.state.orders
    .filter(o => o.claimed_by === req.user.id)
    .sort((a, b) => b.id - a.id)
    .slice(0, 30);

  res.json({ slabs, active_order: activeOrder, my_orders: myOrders });
});

app.post('/api/orders/claim', auth, (req, res) => {
  releaseExpiredOrders();
  const { slab, channel, payment_method_id } = req.body;
  const ch = channel === 'USDT' ? 'USDT' : 'BANK';

  const existingLock = db.state.orders.find(o => o.claimed_by === req.user.id && o.status === 'LOCKED');
  if (existingLock) {
    return res.status(400).json({ error: 'Aapka ek order pehle se pending hai. Upar pending banner par tap karein.' });
  }

  const order = db.state.orders.find(o => o.status === 'OPEN' && o.slab === slab && o.channel === ch);
  if (!order) {
    return res.status(400).json({ error: 'Is slab me abhi koi order available nahi hai.' });
  }

  const user = db.state.users.find(u => u.id === req.user.id);
  const pm = db.state.payment_methods.find(m => m.id === Number(payment_method_id) && m.user_id === user.id)
    || db.state.payment_methods.find(m => m.user_id === user.id);

  order.status = 'LOCKED';
  order.claimed_by = user.id;
  order.locked_until = Date.now() + ORDER_LOCK_MS;
  order.payer_provider = pm ? (pm.provider || pm.type) : 'UPI';
  order.payer_vpa = pm ? (pm.upi_id || pm.account_no) : 'Not Bound';
  order.payer_card_id = `${user.uid}_${Date.now()}`;
  user.pending_balance = round2(user.pending_balance + order.amount);

  db.save();
  res.json({ order });
});

app.post('/api/orders/cancel', auth, (req, res) => {
  const orderId = Number(req.body.order_id);
  const order = db.state.orders.find(o => o.id === orderId && o.claimed_by === req.user.id && o.status === 'LOCKED');
  if (!order) return res.status(400).json({ error: 'Active pending order nahi mila' });

  const user = db.state.users.find(u => u.id === req.user.id);
  if (user) user.pending_balance = round2(Math.max(0, user.pending_balance - order.amount));

  order.status = 'OPEN';
  order.claimed_by = null;
  order.locked_until = null;
  order.payer_provider = null;
  order.payer_vpa = null;
  order.payer_card_id = null;

  db.save();
  res.json({ message: 'Order cancel karke pool me wapas release kar diya gaya' });
});

app.post('/api/orders/submit-utr', auth, (req, res) => {
  const orderId = Number(req.body.order_id);
  const utr = String(req.body.utr || '').trim();
  if (!/^[a-zA-Z0-9]{10,64}$/.test(utr)) {
    return res.status(400).json({ error: 'Valid 12-digit UTR / Tx Hash enter karein' });
  }

  const order = db.state.orders.find(o => o.id === orderId && o.claimed_by === req.user.id && o.status === 'LOCKED');
  if (!order) return res.status(400).json({ error: 'Active locked order nahi mila' });

  if (db.state.orders.some(o => o.utr === utr)) {
    return res.status(400).json({ error: 'Ye UTR pehle hi submit ho chuka hai' });
  }

  const user = db.state.users.find(u => u.id === req.user.id);
  order.status = 'SUBMITTED';
  order.utr = utr;
  order.locked_until = null;
  user.pending_balance = round2(Math.max(0, user.pending_balance - order.amount));
  user.locking_balance = round2(user.locking_balance + order.amount);

  db.save();
  res.json({ message: 'UTR submit ho gaya! Verification ke baad balance & commission credit ho jayega.' });
});

// ==================== USDT DEPOSIT SUBMISSION ====================
app.post('/api/usdt/deposit', auth, (req, res) => {
  const network = req.body.network === 'BEP20' ? 'BEP20' : 'TRC20';
  const usdtAmt = round2(parseFloat(req.body.usdt_amount));
  const txHash = String(req.body.tx_hash || '').trim();
  if (!usdtAmt || usdtAmt < 10) return res.status(400).json({ error: 'Minimum deposit 10 USDT hai' });
  if (txHash.length < 10) return res.status(400).json({ error: 'Valid TX Hash enter karein' });

  const rate = parseFloat(db.state.settings.usdt_rate || '110');
  const inrAmt = round2(usdtAmt * rate);
  const user = db.state.users.find(u => u.id === req.user.id);

  const order = {
    id: db.nextId('orders'),
    task_id: `usdt_${user.uid}_${Date.now()}`,
    order_code: `USDT${String(Date.now()).slice(-7)}`,
    merchant_ref: network,
    channel: 'USDT',
    slab: network,
    amount: inrAmt,
    commission_pct: 0,
    activity_bonus: 0,
    quota_credit: inrAmt,
    receiver_upi: network === 'BEP20' ? db.state.settings.usdt_bep20_address : db.state.settings.usdt_trc20_address,
    receiver_name: `USDT ${network}`,
    payee_account: network,
    payee_ifsc: `${usdtAmt} USDT`,
    payer_provider: network,
    payer_vpa: txHash,
    payer_card_id: user.uid,
    status: 'SUBMITTED',
    claimed_by: user.id,
    locked_until: null,
    utr: txHash,
    abnormal_reason: null,
    created_at: new Date().toISOString(),
    completed_at: null
  };

  db.state.orders.push(order);
  user.locking_balance = round2(user.locking_balance + inrAmt);
  db.save();

  res.json({ message: `USDT (${network}) deposit submit ho gaya! Admin approval par ₹${inrAmt} credit hoga.` });
});

// ==================== WALLET & TEAMS ====================
app.post('/api/wallet/withdraw', auth, (req, res) => {
  const amt = round2(parseFloat(req.body.amount));
  const upiId = String(req.body.upi_id || '').trim();
  const pin = String(req.body.secondary_pin || '');

  if (!amt || amt < 100) return res.status(400).json({ error: 'Minimum withdrawal ₹100 hai' });
  if (!upiId) return res.status(400).json({ error: 'Receiving UPI ID enter karein' });

  const user = db.state.users.find(u => u.id === req.user.id);
  if (user.secondary_pin_hash && !bcrypt.compareSync(pin, user.secondary_pin_hash)) {
    return res.status(400).json({ error: 'Secondary Password galat hai' });
  }
  if (user.balance < amt) return res.status(400).json({ error: 'Wallet me sufficient balance nahi hai' });

  user.balance = round2(user.balance - amt);
  user.total_withdrawal = round2(user.total_withdrawal + amt);
  addTx(user.id, 'WITHDRAWAL', amt, `Payout to ${upiId}`, 'PENDING', { upi_id: upiId });

  db.save();
  res.json({ message: 'Withdrawal request submit ho gayi hai!' });
});

app.get('/api/wallet/history', auth, (req, res) => {
  const list = db.state.transactions
    .filter(t => t.user_id === req.user.id)
    .sort((a, b) => b.id - a.id)
    .slice(0, 60);
  res.json({ transactions: list });
});

app.get('/api/teams', auth, (req, res) => {
  const levelA = db.state.users.filter(u => u.referred_by === req.user.id);
  const levelAIds = new Set(levelA.map(u => u.id));
  const levelB = db.state.users.filter(u => u.referred_by && levelAIds.has(u.referred_by));
  const allTeam = [...levelA, ...levelB];
  const allTeamIds = new Set(allTeam.map(u => u.id));

  const teamOrders = db.state.orders.filter(o => o.claimed_by && allTeamIds.has(o.claimed_by) && o.status === 'COMPLETED');
  const myCommTx = db.state.transactions.filter(t => t.user_id === req.user.id && t.type === 'TEAM_COMMISSION');

  function calcPeriod(fn) {
    const pOrders = teamOrders.filter(o => fn(o.completed_at || o.created_at));
    const pComm = myCommTx.filter(t => fn(t.created_at));
    const pUsers = allTeam.filter(u => fn(u.created_at));
    const activeIds = new Set(pOrders.map(o => o.claimed_by));
    return {
      deposit: round2(pOrders.reduce((s, o) => s + o.amount, 0)),
      commission: round2(pComm.reduce((s, t) => s + t.amount, 0)),
      orders: pOrders.length,
      active_users: activeIds.size || pUsers.length,
      new_users: pUsers.length
    };
  }

  const totalDeposit = round2(allTeam.reduce((s, u) => s + u.total_deposit, 0));
  const totalCommission = round2(myCommTx.reduce((s, t) => s + t.amount, 0));

  res.json({
    summary: {
      total_deposit: totalDeposit,
      team_commission: totalCommission,
      total_success_order: teamOrders.length,
      total_user: allTeam.length
    },
    periods: {
      today: calcPeriod(isToday),
      yesterday: calcPeriod(isYesterday),
      weekly: calcPeriod(d => withinDays(d, 7)),
      monthly: calcPeriod(d => withinDays(d, 30))
    },
    levels: [
      { name: 'Level A', number: levelA.length, proportion: `${db.state.settings.team_commission_pct || '0.4'}%`, earn: totalCommission },
      { name: 'Level B', number: levelB.length, proportion: '0.2%', earn: 0 }
    ],
    sublines: levelA.map(u => ({ uid: u.uid, phone: u.phone, total_deposit: u.total_deposit, created_at: u.created_at })).reverse(),
    commissions: myCommTx.sort((a, b) => b.id - a.id).slice(0, 30)
  });
});

// ==================== GATEWAY & WEBHOOKS ====================
app.post('/api/gateway/merchant-order', verifyGatewaySig, (req, res) => {
  const { merchant_ref, amount, receiver_upi, receiver_name, channel, payee_account, payee_ifsc } = req.body;
  const amt = round2(parseFloat(amount));
  if (!amt || !receiver_upi) return res.status(400).json({ error: 'amount & receiver_upi required' });

  const meta = detectSlab(amt);
  const quota = round2(amt + (amt * meta.pct) / 100 + meta.bonus);
  const order = {
    id: db.nextId('orders'),
    task_id: `po_gw_${Date.now()}`,
    order_code: 'GW' + String(Date.now()).slice(-7) + Math.floor(10 + Math.random() * 89),
    merchant_ref: merchant_ref || null,
    channel: channel === 'USDT' ? 'USDT' : 'BANK',
    slab: meta.slab,
    amount: amt,
    commission_pct: meta.pct,
    activity_bonus: meta.bonus,
    quota_credit: quota,
    receiver_upi,
    receiver_name: receiver_name || 'Merchant Payout',
    payee_account: payee_account || '****' + String(Math.floor(1000 + Math.random() * 9000)),
    payee_ifsc: payee_ifsc || '****' + String(Math.floor(1000 + Math.random() * 9000)),
    payer_provider: null,
    payer_vpa: null,
    payer_card_id: null,
    status: 'OPEN',
    claimed_by: null,
    locked_until: null,
    utr: null,
    abnormal_reason: null,
    created_at: new Date().toISOString(),
    completed_at: null
  };

  db.state.orders.push(order);
  db.save();
  res.json({ status: 'QUEUED', order_code: order.order_code, slab: order.slab });
});

app.post('/api/gateway/sms-callback', verifyGatewaySig, (req, res) => {
  const utr = String(req.body.utr || '').trim();
  const amount = round2(parseFloat(req.body.amount));
  const order = db.state.orders.find(o => o.utr === utr && o.amount === amount && o.status === 'SUBMITTED');
  if (!order) return res.status(404).json({ error: 'Matching submitted order not found' });

  try {
    const result = completeOrder(order.id);
    res.json({ status: 'AUTO_COMPLETED', ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/gateway/usdt-webhook', verifyGatewaySig, (req, res) => {
  const { uid, usdt_amount, tx_hash } = req.body;
  const user = db.state.users.find(u => u.uid === String(uid));
  if (!user) return res.status(404).json({ error: 'User not found' });

  const rate = parseFloat(db.state.settings.usdt_rate || '110');
  const inrCredit = round2(parseFloat(usdt_amount) * rate);
  user.balance = round2(user.balance + inrCredit);
  user.total_deposit = round2(user.total_deposit + inrCredit);
  addTx(user.id, 'DEPOSIT', inrCredit, `USDT Deposit (${usdt_amount} USDT @ ₹${rate}) TX:${tx_hash || 'AUTO'}`);
  db.save();

  res.json({ status: 'CREDITED', inr_credit: inrCredit });
});

// ==================== ADMIN PANEL APIs ====================
app.get('/api/admin/overview', auth, adminOnly, (req, res) => {
  releaseExpiredOrders();
  const userMap = Object.fromEntries(db.state.users.map(u => [u.id, u]));

  const orders = [...db.state.orders]
    .sort((a, b) => b.id - a.id)
    .slice(0, 120)
    .map(o => ({
      ...o,
      user_uid: o.claimed_by && userMap[o.claimed_by] ? userMap[o.claimed_by].uid : null,
      user_phone: o.claimed_by && userMap[o.claimed_by] ? userMap[o.claimed_by].phone : null
    }));

  const withdrawals = db.state.transactions
    .filter(t => t.type === 'WITHDRAWAL')
    .sort((a, b) => b.id - a.id)
    .slice(0, 60)
    .map(w => ({
      ...w,
      user_uid: userMap[w.user_id] ? userMap[w.user_id].uid : '-',
      user_phone: userMap[w.user_id] ? userMap[w.user_id].phone : '-'
    }));

  const users = [...db.state.users]
    .sort((a, b) => b.id - a.id)
    .map(u => ({
      id: u.id,
      uid: u.uid,
      phone: u.phone,
      role: u.role,
      balance: u.balance,
      total_deposit: u.total_deposit,
      total_withdrawal: u.total_withdrawal,
      created_at: u.created_at
    }));

  res.json({ settings: db.state.settings, orders, withdrawals, users });
});

app.post('/api/admin/settings', auth, adminOnly, (req, res) => {
  for (const [k, v] of Object.entries(req.body)) {
    db.state.settings[k] = String(v);
  }
  db.save();
  res.json({ message: 'Settings saved!', settings: db.state.settings });
});

app.post('/api/admin/orders/create', auth, adminOnly, (req, res) => {
  const { channel, amount, receiver_upi, receiver_name, count } = req.body;
  const amt = round2(parseFloat(amount));
  const qty = Math.min(50, Math.max(1, parseInt(count, 10) || 1));
  if (!amt || !receiver_upi) return res.status(400).json({ error: 'Amount & Receiver UPI required' });

  const meta = detectSlab(amt);
  const quota = round2(amt + (amt * meta.pct) / 100 + meta.bonus);

  for (let i = 0; i < qty; i++) {
    db.state.orders.push({
      id: db.nextId('orders'),
      task_id: `po_${Date.now()}${i}`,
      order_code: 'KP' + String(Date.now()).slice(-6) + Math.floor(10 + Math.random() * 89),
      merchant_ref: null,
      channel: channel === 'USDT' ? 'USDT' : 'BANK',
      slab: meta.slab,
      amount: amt,
      commission_pct: meta.pct,
      activity_bonus: meta.bonus,
      quota_credit: quota,
      receiver_upi: String(receiver_upi).trim(),
      receiver_name: String(receiver_name || 'Verified Merchant').trim(),
      payee_account: '****' + String(Math.floor(1000 + Math.random() * 9000)),
      payee_ifsc: '****' + String(Math.floor(1000 + Math.random() * 9000)),
      payer_provider: null,
      payer_vpa: null,
      payer_card_id: null,
      status: 'OPEN',
      claimed_by: null,
      locked_until: null,
      utr: null,
      abnormal_reason: null,
      created_at: new Date().toISOString(),
      completed_at: null
    });
  }
  db.save();
  res.json({ message: `${qty} order(s) pool me add ho gaye!` });
});

app.post('/api/admin/orders/:id/approve', auth, adminOnly, (req, res) => {
  try {
    const result = completeOrder(req.params.id);
    res.json({ message: 'Order approved & credited', ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/orders/:id/abnormal', auth, adminOnly, (req, res) => {
  const order = db.state.orders.find(o => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  order.status = 'ABNORMAL';
  order.abnormal_reason = req.body.reason || 'UTR mismatch / payment not received';
  db.save();
  res.json({ message: 'Order marked as Abnormal' });
});

app.post('/api/admin/withdrawals/:id/:action', auth, adminOnly, (req, res) => {
  const tx = db.state.transactions.find(t => t.id === Number(req.params.id) && t.type === 'WITHDRAWAL');
  if (!tx || tx.status !== 'PENDING') return res.status(400).json({ error: 'Pending withdrawal not found' });

  if (req.params.action === 'approve') {
    tx.status = 'SUCCESS';
  } else if (req.params.action === 'reject') {
    tx.status = 'REJECTED';
    const user = db.state.users.find(u => u.id === tx.user_id);
    if (user) {
      user.balance = round2(user.balance + tx.amount);
      user.total_withdrawal = round2(Math.max(0, user.total_withdrawal - tx.amount));
    }
  } else {
    return res.status(400).json({ error: 'Invalid action' });
  }

  db.save();
  res.json({ message: `Withdrawal ${tx.status}` });
});

app.post('/api/admin/users/:id/balance', auth, adminOnly, (req, res) => {
  const user = db.state.users.find(u => u.id === Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'User not found' });
  const delta = round2(parseFloat(req.body.delta));
  if (!delta) return res.status(400).json({ error: 'Valid amount required' });

  user.balance = round2(Math.max(0, user.balance + delta));
  addTx(user.id, delta > 0 ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT', Math.abs(delta), req.body.note || 'Admin adjustment');
  db.save();
  res.json({ message: 'Balance updated', balance: user.balance });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`KoraPay v2 server running on port ${PORT}`));
