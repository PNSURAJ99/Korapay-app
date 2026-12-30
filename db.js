const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'korapay-db.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function createInitialData() {
  const adminHash = bcrypt.hashSync('admin123', 10);
  const userHash = bcrypt.hashSync('123456', 10);
  const pinHash = bcrypt.hashSync('1234', 10);
  const nowIso = new Date().toISOString();

  const seedOrdersRaw = [
    ['BANK', '100-200', 100, 4.0, 2.0, 'merchant1@ybl', 'Rohan Traders'],
    ['BANK', '100-200', 150, 4.0, 2.0, 'merchant2@oksbi', 'Apex Retail'],
    ['BANK', '100-200', 200, 4.0, 2.0, 'merchant11@ybl', 'Sagar Mart'],
    ['BANK', '200-500', 200, 4.0, 2.0, 'merchant3@paytm', 'Vikas Store'],
    ['BANK', '200-500', 400, 4.0, 2.0, 'merchant4@ybl', 'Neha Mart'],
    ['BANK', '500-1000', 500, 4.0, 0.0, 'merchant5@okicici', 'Kiran Logistics'],
    ['BANK', '500-1000', 800, 4.0, 0.0, 'merchant6@ybl', 'Global Hub'],
    ['BANK', '1000-2000', 1000, 3.5, 0.0, 'merchant7@oksbi', 'Metro Pay'],
    ['BANK', '1000-2000', 1500, 3.5, 0.0, 'merchant12@ybl', 'City Express'],
    ['BANK', '2000-3000', 2000, 3.5, 0.0, 'merchant8@paytm', 'Prime Solutions'],
    ['USDT', '1000-2000', 1100, 4.0, 0.0, 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE', 'USDT TRC20 Pool'],
    ['USDT', '2000-3000', 2200, 4.0, 0.0, 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE', 'USDT TRC20 Pool']
  ];

  const orders = seedOrdersRaw.map((o, i) => {
    const quota = Number((o[2] + (o[2] * o[3]) / 100 + o[4]).toFixed(2));
    return {
      id: i + 1,
      order_code: `KP${String(Date.now()).slice(-6)}${10 + i}`,
      merchant_ref: null,
      channel: o[0],
      slab: o[1],
      amount: o[2],
      commission_pct: o[3],
      activity_bonus: o[4],
      quota_credit: quota,
      receiver_upi: o[5],
      receiver_name: o[6],
      status: 'OPEN',
      claimed_by: null,
      locked_until: null,
      utr: null,
      abnormal_reason: null,
      created_at: nowIso,
      completed_at: null
    };
  });

  return {
    counters: {
      users: 2,
      payment_methods: 1,
      orders: orders.length,
      transactions: 2
    },
    settings: {
      app_name: 'KoraPay',
      usdt_rate: '110',
      inr_bonus_ratio: '4',
      team_commission_pct: '0.5',
      bind_upi_reward: '20',
      gateway_secret: 'KORA_GATEWAY_SECRET_2026',
      support_whatsapp: 'https://wa.me/919999999999',
      support_telegram: 'https://t.me/korapay_support'
    },
    users: [
      {
        id: 1,
        uid: '100001',
        phone: '9999999999',
        password_hash: adminHash,
        secondary_pin_hash: pinHash,
        role: 'admin',
        referral_code: 'ADMIN01',
        referred_by: null,
        balance: 100000,
        pending_balance: 0,
        locking_balance: 0,
        total_earnings: 0,
        total_bonus: 0,
        total_deposit: 0,
        total_withdrawal: 0,
        performance_quota: 300,
        performance_target: 300,
        upi_task_claimed: 1,
        created_at: nowIso
      },
      {
        id: 2,
        uid: '786213',
        phone: '9900004907',
        password_hash: userHash,
        secondary_pin_hash: pinHash,
        role: 'user',
        referral_code: 'KP7862',
        referred_by: 1,
        balance: 78.27,
        pending_balance: 0,
        locking_balance: 0,
        total_earnings: 2875.37,
        total_bonus: 563,
        total_deposit: 72301,
        total_withdrawal: 77200,
        performance_quota: 300,
        performance_target: 300,
        upi_task_claimed: 1,
        created_at: nowIso
      }
    ],
    payment_methods: [
      {
        id: 1,
        user_id: 2,
        type: 'UPI',
        upi_id: 'demo7862@ybl',
        account_name: 'Demo User',
        account_no: '',
        ifsc: '',
        is_active: 1,
        created_at: nowIso
      }
    ],
    orders,
    transactions: [
      {
        id: 1,
        user_id: 2,
        type: 'ORDER_CREDIT',
        amount: 1300,
        note: 'Initial demo deposit',
        status: 'SUCCESS',
        created_at: nowIso
      },
      {
        id: 2,
        user_id: 2,
        type: 'COMMISSION',
        amount: 54,
        note: 'Initial demo commission',
        status: 'SUCCESS',
        created_at: nowIso
      }
    ]
  };
}

let state;
if (fs.existsSync(DB_FILE)) {
  try {
    state = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (err) {
    state = createInitialData();
    save();
  }
} else {
  state = createInitialData();
  save();
}

function save() {
  const tmpFile = DB_FILE + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, DB_FILE);
}

function nextId(table) {
  state.counters[table] = (state.counters[table] || 0) + 1;
  return state.counters[table];
}

module.exports = {
  get state() {
    return state;
  },
  save,
  nextId
};
