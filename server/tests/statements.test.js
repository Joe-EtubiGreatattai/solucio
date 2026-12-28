const request = require('supertest');
const app = require('../src/app');
const Statement = require('../src/models/Statement');
const AuditLog = require('../src/models/AuditLog');
const Income = require('../src/models/Income');
const Expense = require('../src/models/Expense');
const { createUser, auth, makeAccount } = require('./helpers');

let admin;
let accountant;
let account;

beforeEach(async () => {
  admin = await createUser('admin');
  accountant = await createUser('accountant');
  account = await makeAccount();
});

async function makeStatement(transactions) {
  return Statement.create({
    account: account._id,
    fileName: 'july-statement.pdf',
    uploadedBy: admin.user._id,
    transactions: transactions || [{
      date: new Date('2026-07-15T00:00:00Z'), narration: 'IBEDC PREPAID METER', amount: 975000,
      direction: 'expense', type: 'Recurrent', group: 'Servicing & Maintenance', item: 'Electricity', confidence: 'needs-review',
    }],
  });
}
const expenseRow = (overrides = {}) => ({
  date: new Date('2026-07-15T00:00:00Z'), narration: 'IBEDC PREPAID METER', amount: 975000,
  direction: 'expense', type: 'Recurrent', group: 'Servicing & Maintenance', item: 'Electricity', confidence: 'high', ...overrides,
});
const incomeRow = (overrides = {}) => ({
  date: new Date('2026-07-16T00:00:00Z'), narration: 'NIP TFR FROM PATIENT', amount: 500000,
  direction: 'income', confidence: 'high', ...overrides,
});

test('a learned category source is valid on a statement transaction', async () => {
  // The categorizer tags rows matched by a learned purpose word with categorySource 'learned';
  // the Statement model must accept it, or importing such a statement fails to save.
  const statement = await makeStatement([expenseRow({ categorySource: 'learned' })]);
  expect(statement.transactions[0].categorySource).toBe('learned');
});

test('lists statements for people with statement access', async () => {
  await makeStatement([expenseRow()]);
  const res = await request(app).get('/api/statements').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ total: 1, page: 1 });
  expect(res.body.items[0]).toMatchObject({ fileName: 'july-statement.pdf', account: { name: 'Main Account' } });
});

test('the statements list is slim: counts only, not every transaction', async () => {
  // The library page only needs how many rows a statement has and how many still need review.
  // Shipping every transaction of every statement is the main thing that made this page slow.
  await makeStatement([
    expenseRow({ confidence: 'needs-review', included: true }),
    expenseRow({ confidence: 'needs-review', included: false }),
    incomeRow({ confidence: 'high' }),
  ]);
  const res = await request(app).get('/api/statements').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body.items[0]).toMatchObject({ transactionCount: 3, unresolvedCount: 1 });
  // The heavy per-row payload must not be sent to the list.
  expect(res.body.items[0].transactions).toBeUndefined();
});

test('the statements list is paginated, one page at a time', async () => {
  for (let i = 0; i < 3; i += 1) await makeStatement([expenseRow()]);
  const res = await request(app).get('/api/statements?page=2&limit=2').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ total: 3, page: 2, limit: 2 });
  expect(res.body.items).toHaveLength(1);
});

test('periodFromTransactions returns the earliest and latest transaction dates', () => {
  const { periodStart, periodEnd } = Statement.periodFromTransactions([
    { date: new Date('2026-05-10') }, { date: new Date('2026-05-02') }, { date: new Date('2026-05-28') },
    { date: 'not a date' }, {},
  ]);
  expect(periodStart.toISOString().slice(0, 10)).toBe('2026-05-02');
  expect(periodEnd.toISOString().slice(0, 10)).toBe('2026-05-28');
});

test('the statements list is ordered by the month covered (newest first) and returns the period', async () => {
  const base = { account: account._id, uploadedBy: admin.user._id, transactions: [expenseRow()] };
  await Statement.create({ ...base, fileName: 'may.pdf', periodStart: new Date('2026-05-01'), periodEnd: new Date('2026-05-31') });
  await Statement.create({ ...base, fileName: 'july.pdf', periodStart: new Date('2026-07-01'), periodEnd: new Date('2026-07-31') });
  await Statement.create({ ...base, fileName: 'march.pdf', periodStart: new Date('2026-03-01'), periodEnd: new Date('2026-03-31') });
  const res = await request(app).get('/api/statements').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body.items.map((s) => s.fileName)).toEqual(['july.pdf', 'may.pdf', 'march.pdf']);
  expect(res.body.items[0].periodStart).toBeTruthy();
  expect(res.body.items[0].periodEnd).toBeTruthy();
});

test('coverage reports which months each account has and where the gaps are', async () => {
  const other = await makeAccount({ name: 'Zenith', accountNumber: '9988776655' });
  const base = { uploadedBy: admin.user._id, transactions: [expenseRow()] };
  const may = await Statement.create({ ...base, account: account._id, fileName: 'may.pdf', periodStart: new Date('2026-05-01'), periodEnd: new Date('2026-05-31') });
  const jul = await Statement.create({ ...base, account: account._id, fileName: 'jul.pdf', periodStart: new Date('2026-07-01'), periodEnd: new Date('2026-07-31') });
  const range = await Statement.create({ ...base, account: other._id, fileName: 'range.pdf', periodStart: new Date('2026-01-01'), periodEnd: new Date('2026-07-31') });

  const res = await request(app).get('/api/statements/coverage').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body.months).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07']);
  const main = res.body.accounts.find((a) => a.name === 'Main Account');
  const zen = res.body.accounts.find((a) => a.name === 'Zenith');
  // Each covered month maps to the statement a cell should open; June is a gap for Main.
  expect(Object.keys(main.covered).sort()).toEqual(['2026-05', '2026-07']);
  expect(main.covered['2026-05']).toBe(String(may._id));
  expect(main.covered['2026-07']).toBe(String(jul._id));
  // The range statement fills every month for Zenith, each linking to it.
  expect(Object.keys(zen.covered).sort()).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07']);
  expect(zen.covered['2026-03']).toBe(String(range._id));
});

test('the months overview counts statements per month and includes empty months as gaps', async () => {
  const base = { account: account._id, uploadedBy: admin.user._id, transactions: [expenseRow()] };
  await Statement.create({ ...base, fileName: 'may.pdf', periodStart: new Date('2026-05-01'), periodEnd: new Date('2026-05-31') });
  await Statement.create({ ...base, fileName: 'jul.pdf', periodStart: new Date('2026-07-01'), periodEnd: new Date('2026-07-31') });
  const res = await request(app).get('/api/statements/months').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body.months.map((m) => m.key)).toEqual(['2026-07', '2026-06', '2026-05']); // newest first, June is a gap
  expect(res.body.months.find((m) => m.key === '2026-06').statements).toBe(0);
  expect(res.body.months.find((m) => m.key === '2026-05')).toMatchObject({ statements: 1, accounts: 1 });
});

test('the list can be filtered to one month, including statements whose range overlaps it', async () => {
  const base = { account: account._id, uploadedBy: admin.user._id, transactions: [expenseRow()] };
  await Statement.create({ ...base, fileName: 'may.pdf', periodStart: new Date('2026-05-01'), periodEnd: new Date('2026-05-31') });
  await Statement.create({ ...base, fileName: 'range.pdf', periodStart: new Date('2026-01-01'), periodEnd: new Date('2026-09-30') });
  await Statement.create({ ...base, fileName: 'dec.pdf', periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-31') });
  const res = await request(app).get('/api/statements?month=2026-05').set(auth(accountant.token));
  expect(res.status).toBe(200);
  expect(res.body.items.map((s) => s.fileName).sort()).toEqual(['may.pdf', 'range.pdf']); // December excluded
});

test('a reviewer can correct a transaction and approval remains blocked until it is reviewed', async () => {
  const statement = await makeStatement([expenseRow({ confidence: 'needs-review' })]);
  const transactionId = statement.transactions[0]._id;
  const blocked = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
  expect(blocked.status).toBe(409);

  const changed = await request(app).patch(`/api/statements/${statement.id}/transactions/${transactionId}`)
    .set(auth(accountant.token))
    .send({ type: 'Recurrent', group: 'Servicing & Maintenance', item: 'Electricity', confidence: 'high' });
  expect(changed.status).toBe(200);
  expect(changed.body.transactions[0]).toMatchObject({ confidence: 'high', reviewedBy: accountant.user.id });

  const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
  expect(approved.status).toBe(200);
  expect(approved.body).toMatchObject({ status: 'approved', approvedBy: { _id: admin.user.id } });
  expect(await AuditLog.findOne({ action: 'statement.approve' })).toBeTruthy();
});

test('a reviewer cannot save an item without its type and group', async () => {
  const statement = await makeStatement([expenseRow({ type: null, group: null, item: null, confidence: 'needs-review' })]);
  const id = statement.transactions[0]._id;
  const bad = await request(app).patch(`/api/statements/${statement.id}/transactions/${id}`)
    .set(auth(accountant.token)).send({ item: 'Electricity', confidence: 'needs-review' });
  expect(bad.status).toBe(400);
  // the full path is accepted
  const ok = await request(app).patch(`/api/statements/${statement.id}/transactions/${id}`)
    .set(auth(accountant.token)).send({ type: 'Recurrent', group: 'Servicing & Maintenance', item: 'Electricity', confidence: 'high' });
  expect(ok.status).toBe(200);
  expect(ok.body.transactions[0]).toMatchObject({ type: 'Recurrent', group: 'Servicing & Maintenance', item: 'Electricity' });
});

test('approved statements cannot be changed', async () => {
  const statement = await makeStatement([expenseRow()]);
  await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
  const res = await request(app).patch(`/api/statements/${statement.id}/transactions/${statement.transactions[0]._id}`)
    .set(auth(accountant.token)).send({ confidence: 'medium' });
  expect(res.status).toBe(409);
});

test('an import request without a PDF is rejected before processing', async () => {
  const res = await request(app).post(`/api/statements/import?accountId=${account.id}&fileName=empty.pdf`).set(auth(admin.token));
  expect(res.status).toBe(400);
  expect(res.body.message).toMatch(/PDF statement/i);
});

describe('approving posts real records', () => {
  test('an included expense row becomes an Expense, with the statement noted', async () => {
    const statement = await makeStatement([expenseRow()]);
    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200);
    expect(approved.body.transactions[0]).toMatchObject({ postedModel: 'Expense' });

    const expenses = await Expense.find();
    expect(expenses).toHaveLength(1);
    expect(expenses[0]).toMatchObject({
      amount: 975000, type: 'Recurrent', group: 'Servicing & Maintenance', item: 'Electricity',
      account: account._id, recordedBy: admin.user._id, voided: false,
    });
    expect(expenses[0].note).toMatch(/july-statement\.pdf/);
    expect(String(expenses[0]._id)).toBe(String(approved.body.transactions[0].postedId));
    expect(await AuditLog.findOne({ action: 'expense.create', targetId: expenses[0]._id })).toBeTruthy();
  });

  test('an included income row becomes an Income, with its own receipt number', async () => {
    const statement = await makeStatement([incomeRow()]);
    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200);

    const incomes = await Income.find();
    expect(incomes).toHaveLength(1);
    expect(incomes[0]).toMatchObject({ amount: 500000, method: 'transfer', account: account._id, recordedBy: admin.user._id, voided: false });
    expect(incomes[0].receiptNumber).toMatch(/^RCP-2026-\d{4}$/);
    expect(approved.body.transactions[0].postedModel).toBe('Income');
    expect(await AuditLog.findOne({ action: 'income.create', targetId: incomes[0]._id })).toBeTruthy();
  });

  test('a large statement approves in a few batched writes, with unique receipts per year', async () => {
    // Approving used to post every row with its own sequential receipt bump, insert and audit write,
    // so a statement with thousands of rows ran for over a minute and the gateway timed out (504).
    // Batching must still produce exactly one record per row, unique sequential receipts namespaced by
    // the transaction's year, and one audit entry per created record.
    const rows = [];
    for (let i = 0; i < 6; i += 1) rows.push(incomeRow({ amount: 100000 + i, date: new Date('2026-03-10T00:00:00Z') }));
    for (let i = 0; i < 4; i += 1) rows.push(incomeRow({ amount: 200000 + i, date: new Date('2025-11-10T00:00:00Z') }));
    for (let i = 0; i < 5; i += 1) rows.push(expenseRow({ amount: 300000 + i }));
    const statement = await makeStatement(rows);

    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200);
    expect(await Income.countDocuments()).toBe(10);
    expect(await Expense.countDocuments()).toBe(5);

    // Every posted transaction carries the id of the record it created.
    expect(approved.body.transactions.filter((t) => t.postedId)).toHaveLength(15);

    const receipts = (await Income.find()).map((i) => i.receiptNumber);
    expect(new Set(receipts).size).toBe(10); // all unique
    expect(receipts.filter((r) => /^RCP-2026-\d{4}$/.test(r))).toHaveLength(6);
    expect(receipts.filter((r) => /^RCP-2025-\d{4}$/.test(r))).toHaveLength(4);

    // A per-record audit entry still survives the batching.
    expect(await AuditLog.countDocuments({ action: 'income.create' })).toBe(10);
    expect(await AuditLog.countDocuments({ action: 'expense.create' })).toBe(5);
  });

  test('re-approving after an interrupted approval does not double-post (idempotent)', async () => {
    // A large statement once posted all its records but then timed out (504) before the statement was
    // marked approved, so the accountant retried the import and every row was posted a second time.
    // Posting must be idempotent: a retry links to the records already posted instead of duplicating them.
    const statement = await makeStatement([expenseRow(), incomeRow()]);
    const first = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(first.status).toBe(200);
    expect(await Expense.countDocuments()).toBe(1);
    expect(await Income.countDocuments()).toBe(1);

    // Simulate the interrupted approval: records are in the books, but the statement never got marked
    // approved and its postedId links never saved.
    await Statement.findByIdAndUpdate(statement.id, {
      status: 'review',
      $unset: { 'transactions.$[].postedId': '', 'transactions.$[].postedModel': '' },
    });

    const retry = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('approved');
    expect(await Expense.countDocuments()).toBe(1); // no duplicate
    expect(await Income.countDocuments()).toBe(1); // no duplicate
    expect(retry.body.transactions.filter((t) => t.postedId)).toHaveLength(2);
    // The retry re-linked to the originals rather than creating and auditing new records.
    expect(await AuditLog.countDocuments({ action: 'expense.create' })).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'income.create' })).toBe(1);
  });

  test('a reviewer can mark a needs-review row an internal transfer; it then approves and posts flagged', async () => {
    const statement = await makeStatement([expenseRow({ narration: 'TRF TO SOLUCIO CLINICS FUND SALARIES', confidence: 'needs-review', type: null, group: null, item: null })]);
    const id = statement.transactions[0]._id;
    const marked = await request(app).patch(`/api/statements/${statement.id}/transactions/${id}`).set(auth(accountant.token)).send({ internalTransfer: true });
    expect(marked.status).toBe(200);
    expect(marked.body.transactions[0]).toMatchObject({ internalTransfer: true, confidence: 'high', type: null, categorySource: 'reviewer' });

    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200); // no category needed
    const expenses = await Expense.find();
    expect(expenses).toHaveLength(1);
    expect(expenses[0]).toMatchObject({ internalTransfer: true, type: 'Internal transfer' });
  });

  test('an internal-transfer row posts without a category and is flagged on the record', async () => {
    const statement = await makeStatement([
      { date: new Date('2026-07-15T00:00:00Z'), narration: 'TRF TO SOLUCIO CLINICS - OWN ACCOUNT', amount: 2000000, direction: 'expense', internalTransfer: true, confidence: 'high' },
    ]);
    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200);
    const expenses = await Expense.find();
    expect(expenses).toHaveLength(1);
    expect(expenses[0]).toMatchObject({ internalTransfer: true, type: 'Internal transfer', amount: 2000000 });
    expect(approved.body.transactions[0].postedModel).toBe('Expense');
  });

  test('an excluded row is skipped: no record, no review requirement, does not block approval', async () => {
    const statement = await makeStatement([
      expenseRow({ included: false, confidence: 'needs-review', type: undefined, group: undefined, item: undefined }),
      incomeRow(),
    ]);
    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200);
    expect(await Expense.countDocuments()).toBe(0);
    expect(await Income.countDocuments()).toBe(1);
    expect(approved.body.transactions[0].postedModel).toBeUndefined();
  });

  test('a statement with everything excluded cannot be approved', async () => {
    const statement = await makeStatement([expenseRow({ included: false })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/at least one/i);
    expect(await Expense.countDocuments()).toBe(0);
  });

  test('an expense whose category no longer exists blocks approval, and nothing else in the statement is posted either', async () => {
    const statement = await makeStatement([
      expenseRow({ type: 'Recurrent', group: 'Made Up Group', item: null }),
      incomeRow(),
    ]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(409);
    expect(res.body.blockers).toHaveLength(1);
    expect(res.body.blockers[0]).toMatchObject({ action: 'create', kind: 'expense', create: { type: 'Recurrent', group: 'Made Up Group' } });
    expect(await Expense.countDocuments()).toBe(0);
    expect(await Income.countDocuments()).toBe(0);
    expect((await Statement.findById(statement.id)).status).toBe('review');
  });

  test('an included expense with no category blocks approval instead of crashing, and posts nothing', async () => {
    const statement = await makeStatement([
      expenseRow({ type: null, group: null, item: null }),
      incomeRow(),
    ]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(409);
    expect(res.body.blockers).toHaveLength(1);
    expect(res.body.blockers[0]).toMatchObject({ kind: 'expense', action: 'choose' });
    expect(await Expense.countDocuments()).toBe(0);
    expect(await Income.countDocuments()).toBe(0);
    expect((await Statement.findById(statement.id)).status).toBe('review');
  });

  test('an included income with no category still approves (income may stay uncategorized)', async () => {
    const statement = await makeStatement([incomeRow({ type: null, group: null, item: null })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(200);
    expect(await Income.countDocuments()).toBe(1);
  });
});

describe('choosing which rows to import', () => {
  test('a reviewer can change a row from expense to income, or back', async () => {
    const statement = await makeStatement([expenseRow()]);
    const id = statement.transactions[0]._id;
    const res = await request(app).patch(`/api/statements/${statement.id}/transactions/${id}`)
      .set(auth(accountant.token)).send({ direction: 'income' });
    expect(res.status).toBe(200);
    expect(res.body.transactions[0].direction).toBe('income');

    const approved = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(approved.status).toBe(200);
    expect(await Income.countDocuments()).toBe(1);
    expect(await Expense.countDocuments()).toBe(0);
  });

  test('a row can be excluded and re-included', async () => {
    const statement = await makeStatement([expenseRow()]);
    const id = statement.transactions[0]._id;
    const off = await request(app).patch(`/api/statements/${statement.id}/transactions/${id}`)
      .set(auth(accountant.token)).send({ included: false });
    expect(off.body.transactions[0].included).toBe(false);
    const on = await request(app).patch(`/api/statements/${statement.id}/transactions/${id}`)
      .set(auth(accountant.token)).send({ included: true });
    expect(on.body.transactions[0].included).toBe(true);
  });

  test('a bulk scope keeps only income rows, only expense rows, or everything', async () => {
    const statement = await makeStatement([expenseRow(), incomeRow()]);

    const onlyIncome = await request(app).patch(`/api/statements/${statement.id}/include`).set(auth(accountant.token)).send({ scope: 'income' });
    expect(onlyIncome.status).toBe(200);
    const [exp1, inc1] = onlyIncome.body.transactions;
    expect(exp1.included).toBe(false);
    expect(inc1.included).toBe(true);

    const onlyExpense = await request(app).patch(`/api/statements/${statement.id}/include`).set(auth(accountant.token)).send({ scope: 'expense' });
    const [exp2, inc2] = onlyExpense.body.transactions;
    expect(exp2.included).toBe(true);
    expect(inc2.included).toBe(false);

    const all = await request(app).patch(`/api/statements/${statement.id}/include`).set(auth(accountant.token)).send({ scope: 'all' });
    expect(all.body.transactions.every((t) => t.included)).toBe(true);
    expect(await AuditLog.findOne({ action: 'statement.bulk-include' })).toBeTruthy();
  });

  test('bulk include is refused on an approved statement, and to someone without review access', async () => {
    const statement = await makeStatement([expenseRow()]);
    const cashier = await createUser('cashier');
    const denied = await request(app).patch(`/api/statements/${statement.id}/include`).set(auth(cashier.token)).send({ scope: 'all' });
    expect(denied.status).toBe(403);

    await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    const res = await request(app).patch(`/api/statements/${statement.id}/include`).set(auth(accountant.token)).send({ scope: 'all' });
    expect(res.status).toBe(409);
  });
});

describe('smarter categorization', () => {
  const payTo = (name, overrides = {}) => expenseRow({ narration: `MOBILE TRF TO PAY/ /${name}`, type: undefined, group: undefined, item: null, confidence: 'needs-review', ...overrides });
  const patch = (statement, id, body) => request(app).patch(`/api/statements/${statement.id}/transactions/${id}`).set(auth(accountant.token)).send(body);

  test('marking a row reviewed teaches every unreviewed row to the same payee in the statement', async () => {
    const statement = await makeStatement([
      payTo('ZAINAB LADIDI SHAIBU', { type: 'Recurrent', group: 'Staff Wages' }),
      payTo('ZAINAB LADIDI SHAIBU'),
      expenseRow({ narration: 'MOBILE TRF TO GTB/ ZAINAB LADIDI SHAIBU', type: undefined, group: undefined, item: null, confidence: 'needs-review' }),
      payTo('SOMEONE ELSE'),
      expenseRow({ narration: 'COMMISSION MOBILE TRF TO PAY/ /ZAINAB LADIDI SHAIBU', type: 'Recurrent', group: 'Tax and Dues', item: 'Others', confidence: 'high' }),
      payTo('ZAINAB LADIDI SHAIBU', { type: 'Recurrent', group: 'Charity', confidence: 'high', categorySource: 'reviewer' }),
    ]);
    const res = await patch(statement, statement.transactions[0]._id, { confidence: 'high' });
    expect(res.status).toBe(200);
    expect(res.body.similarUpdated).toBe(2);
    const [chosen, same, otherBank, someoneElse, charge, decidedBefore] = res.body.transactions;
    expect(chosen).toMatchObject({ categorySource: 'reviewer', group: 'Staff Wages' });
    for (const row of [same, otherBank]) expect(row).toMatchObject({ group: 'Staff Wages', confidence: 'high', categorySource: 'similar', reason: expect.stringMatching(/same payee/i) });
    expect(someoneElse.confidence).toBe('needs-review');
    expect(charge.group).toBe('Tax and Dues'); // the bank's fee on a transfer to Zainab is not Zainab
    expect(decidedBefore.group).toBe('Charity'); // another reviewer's choice is never overwritten
  });

  test('editing a category without confirming it does not spread to other rows', async () => {
    const statement = await makeStatement([payTo('ADA OKON'), payTo('ADA OKON')]);
    const res = await patch(statement, statement.transactions[0]._id, { type: 'Recurrent', group: 'Staff Wages', item: null, confidence: 'needs-review' });
    expect(res.body.similarUpdated).toBe(0);
    expect(res.body.transactions[1].group).toBeFalsy();
  });

  test('re-checking a statement recategorizes unreviewed rows and learns from other statements', async () => {
    await Statement.create({
      account: account._id, fileName: 'june.pdf', uploadedBy: admin.user._id, status: 'review',
      transactions: [payTo('ADA OKON', { type: 'Recurrent', group: 'Staff Wages', confidence: 'high', categorySource: 'reviewer' })],
    });
    const statement = await makeStatement([
      payTo('ADA OKON'),
      expenseRow({ narration: 'MOBILE BILLS PYMT/ AIRTEL DATA/0911', type: undefined, group: undefined, item: null, confidence: 'needs-review' }),
      payTo('KEPT AS IS', { type: 'Recurrent', group: 'Charity', confidence: 'high', categorySource: 'reviewer' }),
    ]);
    const res = await request(app).post(`/api/statements/${statement.id}/recategorize`).set(auth(accountant.token));
    expect(res.status).toBe(200);
    const [ada, airtel, kept] = res.body.transactions;
    expect(ada).toMatchObject({ group: 'Staff Wages', categorySource: 'memory', confidence: 'high' });
    expect(airtel).toMatchObject({ group: 'Servicing & Maintenance', item: 'Data & Airtime', categorySource: 'rule', reason: expect.stringMatching(/AIRTEL/) });
    expect(kept).toMatchObject({ group: 'Charity', categorySource: 'reviewer' });
    expect(res.body.recategorized).toMatchObject({ checked: 2, changed: 2, needReview: 0 });
    expect(await AuditLog.findOne({ action: 'statement.recategorize' })).toBeTruthy();
  });

  test('re-checking uses the account holder named on the statement to spot own-account transfers', async () => {
    const statement = await Statement.create({
      account: account._id, fileName: 'zenith.pdf', uploadedBy: admin.user._id, holderName: 'SOLUCIO CLINICS',
      transactions: [incomeRow({ narration: 'NIP CR/MOB/SOLUCIO CLINICS LIMITED/ROLEZ/Moniepoint active', confidence: 'medium' })],
    });
    const res = await request(app).post(`/api/statements/${statement.id}/recategorize`).set(auth(accountant.token));
    expect(res.body.transactions[0]).toMatchObject({ confidence: 'needs-review', reason: expect.stringMatching(/own account/) });
  });

  test('approved statements cannot be re-checked', async () => {
    const statement = await makeStatement([expenseRow()]);
    await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    const res = await request(app).post(`/api/statements/${statement.id}/recategorize`).set(auth(accountant.token));
    expect(res.status).toBe(409);
  });
});

describe('income categories on import', () => {
  const Income = require('../src/models/Income');
  const incomeRowCat = (overrides = {}) => incomeRow({ type: 'Diagnostics', group: 'Laboratory', item: null, confidence: 'high', ...overrides });

  test('an approved income row posts an Income with its income category', async () => {
    const statement = await makeStatement([incomeRowCat()]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(200);
    const income = await Income.findOne({});
    expect(income).toMatchObject({ type: 'Diagnostics', group: 'Laboratory', item: null });
  });

  test('income with no category still imports, just uncategorized', async () => {
    const statement = await makeStatement([incomeRow({ confidence: 'high' })]);
    await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    const income = await Income.findOne({});
    expect(income.type).toBeNull();
  });

  test('an income category that no longer exists blocks approval, naming what to create', async () => {
    const statement = await makeStatement([incomeRowCat({ group: 'Gone' })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(409);
    expect(res.body.blockers[0]).toMatchObject({ action: 'create', kind: 'income', create: { type: 'Diagnostics', group: 'Gone' } });
    expect(await Income.countDocuments()).toBe(0);
  });

  test('income stopping at a type that has groups still imports at that level', async () => {
    // Diagnostics (income) has groups, but a row is not forced to drill down; it imports as-is.
    const statement = await makeStatement([incomeRow({ type: 'Diagnostics', group: null, item: null, confidence: 'high' })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(200);
    const income = await Income.findOne({});
    expect(income).toMatchObject({ type: 'Diagnostics', group: null, item: null });
  });

  test('an expense stopping at a group that has sub-items still imports at the group level', async () => {
    // Hospital Consumables has sub-items, but the row is not forced to pick one.
    const statement = await makeStatement([expenseRow({ type: 'Recurrent', group: 'Hospital Consumables', item: null, confidence: 'high' })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(200);
    const expense = await Expense.findOne({});
    expect(expense).toMatchObject({ type: 'Recurrent', group: 'Hospital Consumables', item: null });
  });

  test('an expense with a type but no group imports at the type level', async () => {
    const statement = await makeStatement([expenseRow({ type: 'Recurrent', group: null, item: null, confidence: 'high' })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(200);
    const expense = await Expense.findOne({});
    expect(expense).toMatchObject({ type: 'Recurrent', group: null, item: null });
  });

  test('an expense with no type at all still blocks (it cannot be posted uncategorized)', async () => {
    const statement = await makeStatement([expenseRow({ type: null, group: null, item: null, confidence: 'high' })]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(409);
    expect(res.body.blockers[0]).toMatchObject({ kind: 'expense', action: 'choose' });
    expect(await Expense.countDocuments()).toBe(0);
  });

  test('confirming an income category spreads to other income rows from the same payee', async () => {
    const statement = await makeStatement([
      incomeRow({ narration: 'NIP CR/MOB/PATIENT ADA/GTB', confidence: 'needs-review' }),
      incomeRow({ narration: 'NIP CR/MOB/PATIENT ADA/GTB', confidence: 'needs-review' }),
      incomeRow({ narration: 'NIP CR/MOB/SOMEONE ELSE/GTB', confidence: 'needs-review' }),
    ]);
    const res = await request(app).patch(`/api/statements/${statement.id}/transactions/${statement.transactions[0]._id}`)
      .set(auth(accountant.token)).send({ type: 'Diagnostics', group: 'Laboratory', item: null, confidence: 'high' });
    expect(res.body.similarUpdated).toBe(1);
    expect(res.body.transactions[1]).toMatchObject({ group: 'Laboratory', categorySource: 'similar' });
    expect(res.body.transactions[2].group).toBeFalsy();
  });
});

describe('deleting a statement', () => {
  const del = (token, statement) => request(app).delete(`/api/statements/${statement.id}`).set(auth(token));

  test('an admin can delete a statement still in review, and it is audited', async () => {
    const statement = await makeStatement([expenseRow(), incomeRow()]);
    const res = await del(admin.token, statement);
    expect(res.status).toBe(200);
    expect(await Statement.findById(statement.id)).toBeNull();
    const log = await AuditLog.findOne({ action: 'statement.delete' }).lean();
    expect(log.details).toMatchObject({ fileName: 'july-statement.pdf', transactions: 2 });
  });

  test('an approved statement cannot be deleted, because its rows are already records', async () => {
    const statement = await makeStatement([expenseRow()]);
    await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    const res = await del(admin.token, statement);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/void/i);
    expect(await Statement.findById(statement.id)).toBeTruthy();
    expect(await Expense.countDocuments()).toBe(1);
  });

  test('only admins can delete, and an unknown statement is 404', async () => {
    const statement = await makeStatement([expenseRow()]);
    expect((await del(accountant.token, statement)).status).toBe(403);
    expect((await request(app).delete('/api/statements/64b7f0000000000000000000').set(auth(admin.token))).status).toBe(404);
  });
});

describe('voiding an approved statement', () => {
  const approvedStatement = async () => {
    const statement = await makeStatement([expenseRow(), incomeRow()]);
    const res = await request(app).post(`/api/statements/${statement.id}/approve`).set(auth(admin.token));
    expect(res.status).toBe(200);
    return statement;
  };
  const voidIt = (statement, token = admin.token, body = { reason: 'Imported twice' }) =>
    request(app).post(`/api/statements/${statement.id}/void`).set(auth(token)).send(body);

  test('voids every entry it posted, and nothing else', async () => {
    const keep = await approvedStatement();
    const statement = await approvedStatement();
    const res = await voidIt(statement);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'voided', voidReason: 'Imported twice' });
    expect(res.body.voided).toEqual({ income: 1, expense: 1 });
    const mine = (await Statement.findById(statement.id)).transactions.map((t) => t.postedId);
    const others = (await Statement.findById(keep.id)).transactions.map((t) => t.postedId);
    for (const Model of [Income, Expense]) {
      expect(await Model.countDocuments({ _id: { $in: mine }, voided: true })).toBe(1);
      expect(await Model.countDocuments({ _id: { $in: others }, voided: false })).toBe(1);
    }
    expect(await AuditLog.countDocuments({ action: 'statement.void' })).toBe(1);
    expect(await AuditLog.countDocuments({ action: { $in: ['income.void', 'expense.void'] } })).toBe(2);
  });

  test('a voided statement cannot be voided, changed, deleted or approved again', async () => {
    const statement = await approvedStatement();
    await voidIt(statement);
    const row = (await Statement.findById(statement.id)).transactions[0].id;
    const url = `/api/statements/${statement.id}`;
    expect((await voidIt(statement)).status).toBe(409);
    expect((await request(app).post(`${url}/approve`).set(auth(admin.token))).status).toBe(409);
    expect((await request(app).delete(url).set(auth(admin.token))).status).toBe(409);
    expect((await request(app).patch(`${url}/transactions/${row}`).set(auth(admin.token)).send({ included: false })).status).toBe(409);
    expect((await request(app).patch(`${url}/include`).set(auth(admin.token)).send({ scope: 'income' })).status).toBe(409);
    expect((await request(app).post(`${url}/recategorize`).set(auth(admin.token))).status).toBe(409);
  });

  test('needs a reason, permission, and an approved statement', async () => {
    const statement = await approvedStatement();
    expect((await voidIt(statement, admin.token, {})).status).toBe(400);
    expect((await voidIt(statement, accountant.token)).status).toBe(403);
    const draft = await makeStatement([expenseRow()]);
    expect((await voidIt(draft)).status).toBe(409);
  });

  test('no longer counts towards month coverage', async () => {
    const statement = await approvedStatement();
    await Statement.updateOne({ _id: statement.id }, { periodStart: new Date('2026-07-15T00:00:00Z'), periodEnd: new Date('2026-07-16T00:00:00Z') });
    expect((await request(app).get('/api/statements/months').set(auth(admin.token))).body.months).toHaveLength(1);
    await voidIt(statement);
    const res = await request(app).get('/api/statements/months').set(auth(admin.token));
    expect(res.body.months).toEqual([]);
  });
});
