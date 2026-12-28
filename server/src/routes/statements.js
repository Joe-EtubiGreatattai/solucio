const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const Statement = require('../models/Statement');
const StatementSource = require('../models/StatementSource');
const Account = require('../models/Account');
const Income = require('../models/Income');
const Expense = require('../models/Expense');
const { authenticate, requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../utils/AppError');
const { objectId, voidBody } = require('../utils/schemas');
const { extractTransactions } = require('../services/statementParser');
const { categorizeTransactions, loadCategorizerContext, payeeOf, isBankCharge } = require('../services/statementCategorizer');
const { logAudit, logAuditBatch } = require('../services/audit');
const { reserveReceipts } = require('../services/receiptNumber');
const { classifyAgainstTree, getTree, assertValidCategory } = require('../services/categories');

const router = express.Router();
const listQuery = z.object({
  accountId: objectId.optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
});
const updateBody = z.object({
  type: z.string().trim().max(60).nullable().optional(),
  group: z.string().trim().max(60).nullable().optional(),
  item: z.string().trim().max(60).nullable().optional(),
  confidence: z.enum(['high', 'medium', 'needs-review']).optional(),
  // Lets a reviewer correct the parser's income/expense guess before approving.
  direction: z.enum(['income', 'expense']).optional(),
  // Whether this row should be imported at all when the statement is approved.
  included: z.boolean().optional(),
  // Mark a row as a transfer between Solucio's own accounts: it still posts (so balances are right)
  // but is left out of income and spending. Set by the reviewer, since the bank text alone can't tell
  // an internal transfer from a customer payment reliably.
  internalTransfer: z.boolean().optional(),
});
const includeBody = z.object({ scope: z.enum(['all', 'income', 'expense']) });

const LAGOS_OFFSET_MS = 60 * 60 * 1000; // matches utils/dates.js: UTC+1, no DST
const lagosYear = (date) => new Date(date.getTime() + LAGOS_OFFSET_MS).getUTCFullYear();

router.use(authenticate);

const present = (statement) => statement.toObject ? statement.toObject() : statement;
const REFS = [{ path: 'account', select: 'name bankName accountNumber' }, { path: 'uploadedBy', select: 'name' }, { path: 'approvedBy', select: 'name' }, { path: 'voidedBy', select: 'name' }];
// Populate the already-loaded (and just-saved) document instead of reading the whole statement back from
// the database a second time just to return it.
const presentPopulated = (statement) => statement.populate(REFS).then(present);

// A person has already decided this row, so automatic categorization must leave it alone.
const decidedByPerson = (t) => t.categorySource === 'reviewer' || (!t.categorySource && !!t.reviewedAt);
const suggestion = (r) => ({ type: r.type, group: r.group, item: r.item, confidence: r.confidence, reason: r.reason, categorySource: r.categorySource, internalTransfer: !!r.internalTransfer });

// The library only needs each statement's identity and two counts. Pulling only the two transaction
// subfields the counts need — instead of every row's narration, amount, reason, etc. — keeps this list
// small and fast even with a year of statements on file.
const summarize = (statement) => {
  const obj = present(statement);
  const transactions = obj.transactions || [];
  const transactionCount = transactions.length;
  const unresolvedCount = transactions.filter((t) => t.included !== false && t.confidence === 'needs-review').length;
  delete obj.transactions;
  return { ...obj, transactionCount, unresolvedCount };
};

router.get('/', requirePermission('statements.view'), validate(listQuery, 'query'), asyncHandler(async (req, res) => {
  const { accountId, month, page, limit } = req.validated.query;
  const filter = accountId ? { account: accountId } : {};
  if (month) {
    // Statements whose covered period overlaps the given month (so a Jan–Sep statement shows under each).
    const [y, m] = month.split('-').map(Number);
    const start = new Date(Date.UTC(y, m - 1, 1));
    const next = new Date(Date.UTC(y, m, 1));
    filter.periodStart = { $lt: next };
    filter.periodEnd = { $gte: start };
  }
  const [items, total] = await Promise.all([
    Statement.find(filter)
      .select('account fileName holderName status uploadedBy approvedBy approvedAt createdAt periodStart periodEnd transactions.included transactions.confidence')
      .sort({ periodStart: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('account', 'name bankName accountNumber')
      .populate('uploadedBy', 'name')
      .populate('approvedBy', 'name'),
    Statement.countDocuments(filter),
  ]);
  res.json({ items: items.map(summarize), total, page, limit });
}));

// Per-account month coverage: which months each bank account has a statement for, and which it is missing.
// A statement covers every month in its own start–end range, so a Jan–Sep statement fills nine months.
const COVERAGE_LAGOS = 60 * 60 * 1000; // UTC+1
const monthIndex = (date) => { const d = new Date(new Date(date).getTime() + COVERAGE_LAGOS); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
const indexToKey = (i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
router.get('/coverage', requirePermission('statements.view'), asyncHandler(async (req, res) => {
  const [accounts, statements] = await Promise.all([
    Account.find({ type: 'bank' }).select('name bankName').sort('name').lean(),
    Statement.find({ periodStart: { $ne: null }, status: { $ne: 'voided' } }).select('account periodStart periodEnd').lean(),
  ]);
  const byAccount = new Map(); // accountId -> Map(monthIndex -> { id, span })
  let min = null;
  let max = null;
  for (const s of statements) {
    const start = monthIndex(s.periodStart);
    const end = s.periodEnd ? Math.max(start, monthIndex(s.periodEnd)) : start;
    const span = end - start; // 0 for a single-month statement
    const map = byAccount.get(String(s.account)) || new Map();
    byAccount.set(String(s.account), map);
    for (let i = start; i <= end && i - start < 240; i += 1) {
      // When several statements cover the same month, link to the narrowest one (a dedicated monthly
      // statement over a broad multi-month range), so the cell opens the most relevant statement.
      const existing = map.get(i);
      if (!existing || span < existing.span) map.set(i, { id: String(s._id), span });
      if (min === null || i < min) min = i;
      if (max === null || i > max) max = i;
    }
  }
  const months = [];
  if (min !== null) for (let i = min; i <= max; i += 1) months.push(indexToKey(i));
  const accountsOut = accounts.map((a) => {
    const map = byAccount.get(String(a._id)) || new Map();
    // month key -> statement id (which statement to open for that account and month)
    const covered = Object.fromEntries([...map].map(([i, v]) => [indexToKey(i), v.id]));
    return { _id: a._id, name: a.name, bankName: a.bankName, covered };
  });
  res.json({ months, accounts: accountsOut });
}));

// One box per month: how many statements cover it and how many accounts. Empty months (gaps) are
// included with a count of 0, so the overview shows which months have nothing imported.
router.get('/months', requirePermission('statements.view'), asyncHandler(async (req, res) => {
  const statements = await Statement.find({ periodStart: { $ne: null }, status: { $ne: 'voided' } }).select('account periodStart periodEnd').lean();
  const perMonth = new Map(); // monthIndex -> { count, accounts:Set }
  let min = null;
  let max = null;
  for (const s of statements) {
    const start = monthIndex(s.periodStart);
    const end = s.periodEnd ? Math.max(start, monthIndex(s.periodEnd)) : start;
    for (let i = start; i <= end && i - start < 240; i += 1) {
      const entry = perMonth.get(i) || { count: 0, accounts: new Set() };
      entry.count += 1;
      entry.accounts.add(String(s.account));
      perMonth.set(i, entry);
      if (min === null || i < min) min = i;
      if (max === null || i > max) max = i;
    }
  }
  const months = [];
  if (min !== null) for (let i = max; i >= min; i -= 1) {
    const entry = perMonth.get(i);
    months.push({ key: indexToKey(i), statements: entry ? entry.count : 0, accounts: entry ? entry.accounts.size : 0 });
  }
  res.json({ months });
}));

router.get('/:id', requirePermission('statements.view'), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id).populate(REFS);
  if (!statement) throw new AppError(404, 'Statement not found');
  res.json(present(statement));
}));

router.post('/import', requirePermission('statements.import'), express.raw({ type: 'application/pdf', limit: '10mb' }), asyncHandler(async (req, res) => {
  const accountId = String(req.query.accountId || '');
  const fileName = String(req.query.fileName || 'statement.pdf').slice(0, 160);
  if (!objectId.safeParse(accountId).success) throw new AppError(400, 'Choose a bank account', { accountId: 'Choose a bank account' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new AppError(400, 'Choose a PDF statement', { file: 'Choose a PDF statement' });
  const account = await Account.findById(accountId);
  if (!account || !account.active || account.type !== 'bank') throw new AppError(400, 'Choose an active bank account', { accountId: 'Choose an active bank account' });

  let result;
  try {
    result = await extractTransactions(req.body);
  } catch {
    throw new AppError(422, 'We could not read this PDF. Upload a text-based bank statement or review a clearer export.');
  }
  if (result.transactions.length === 0) throw new AppError(422, 'No transaction rows were found. This statement may be scanned or use an unsupported layout.');

  const holderName = result.accountName || account.name;
  const results = categorizeTransactions(result.transactions, { ...(await loadCategorizerContext()), ownerName: holderName });
  const transactions = result.transactions.map((transaction, i) => ({ ...transaction, ...results[i] }));
  const { periodStart, periodEnd } = Statement.periodFromTransactions(transactions);
  const statement = await Statement.create({ account: account._id, fileName, holderName, uploadedBy: req.user._id, transactions, periodStart, periodEnd });
  // The raw PDF is kept out of the statement document (see StatementSource) so the statement stays small.
  await StatementSource.create({ statement: statement._id, mimeType: 'application/pdf', data: req.body });
  await logAudit({ actor: req.user._id, action: 'statement.import', targetModel: 'Statement', targetId: statement._id, details: { fileName, account: account.name, transactions: result.transactions.length, pages: result.pageCount, checksum: crypto.createHash('sha256').update(req.body).digest('hex').slice(0, 12) } });
  res.status(201).json(await presentPopulated(statement));
}));

router.patch('/:id/transactions/:transactionId', requirePermission('statements.review'), validate(updateBody), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id);
  if (!statement) throw new AppError(404, 'Statement not found');
  if (statement.status !== 'review') throw new AppError(409, 'Approved statements cannot be changed');
  const transaction = statement.transactions.id(req.params.transactionId);
  if (!transaction) throw new AppError(404, 'Transaction not found');
  const body = req.validated.body;
  Object.assign(transaction, body, { reviewedBy: req.user._id, reviewedAt: new Date() });
  // Changing a row's direction drops any category from the other ledger, which no longer applies.
  if ('direction' in body && !('type' in body)) {
    transaction.type = null;
    transaction.group = null;
    transaction.item = null;
  }
  // Marking a row an internal transfer clears its category (it is neither income nor spending) and
  // counts as a reviewer decision so re-checking won't undo it.
  if (body.internalTransfer === true) {
    transaction.type = null;
    transaction.group = null;
    transaction.item = null;
    transaction.confidence = 'high';
    transaction.categorySource = 'reviewer';
    transaction.reason = `Marked an internal transfer by ${req.user.name}`;
  }
  // A category can be set at any depth from the top, but never a deeper level without its parents
  // (no item without a group, no group without a type) — otherwise a row would be left half-categorized.
  if (['type', 'group', 'item', 'direction'].some((key) => key in body)) {
    const kind = transaction.direction === 'income' ? 'income' : 'expense';
    await assertValidCategory(transaction.type || undefined, transaction.group || undefined, transaction.item || undefined, kind);
  }
  if (['type', 'group', 'item', 'direction', 'confidence'].some((key) => key in body)) {
    transaction.categorySource = 'reviewer';
    transaction.reason = `Chosen by ${req.user.name}`;
  }

  // Confirming a category teaches every other row to the same payee that nobody has decided yet.
  let similarUpdated = 0;
  const confirmed = body.confidence === 'high' && transaction.type && transaction.group;
  const { key } = payeeOf(transaction.narration);
  if (confirmed && key && !isBankCharge(transaction.narration)) {
    for (const other of statement.transactions) {
      if (other._id.equals(transaction._id) || other.direction !== transaction.direction || decidedByPerson(other) || isBankCharge(other.narration)) continue;
      if (payeeOf(other.narration).key !== key) continue;
      const already = other.type === transaction.type && other.group === transaction.group
        && (other.item || null) === (transaction.item || null) && other.confidence === 'high';
      if (already) continue;
      Object.assign(other, {
        type: transaction.type, group: transaction.group, item: transaction.item || null,
        confidence: 'high', categorySource: 'similar', reason: 'Same payee as a transaction you reviewed',
      });
      similarUpdated += 1;
    }
  }
  await statement.save();
  await logAudit({ actor: req.user._id, action: 'statement.review', targetModel: 'Statement', targetId: statement._id, details: { fileName: statement.fileName, transaction: transaction.narration, category: [transaction.type, transaction.group, transaction.item].filter(Boolean).join(' › '), similarUpdated } });
  res.json({ ...(await presentPopulated(statement)), similarUpdated });
}));

// One click to keep only the income rows, only the expense rows, or bring everything back.
router.patch('/:id/include', requirePermission('statements.review'), validate(includeBody), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id);
  if (!statement) throw new AppError(404, 'Statement not found');
  if (statement.status !== 'review') throw new AppError(409, 'Approved statements cannot be changed');
  const { scope } = req.validated.body;
  let changed = 0;
  for (const transaction of statement.transactions) {
    const next = scope === 'all' ? true : transaction.direction === scope;
    if (transaction.included !== next) { transaction.included = next; changed += 1; }
  }
  await statement.save();
  await logAudit({ actor: req.user._id, action: 'statement.bulk-include', targetModel: 'Statement', targetId: statement._id, details: { fileName: statement.fileName, scope, changed } });
  res.json(await presentPopulated(statement));
}));

// Re-run categorization on rows nobody has decided yet, using the current category tree and everything
// reviewers have taught it since the statement was imported.
router.post('/:id/recategorize', requirePermission('statements.review'), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id);
  if (!statement) throw new AppError(404, 'Statement not found');
  if (statement.status !== 'review') throw new AppError(409, 'Approved statements cannot be changed');
  const account = await Account.findById(statement.account).lean();
  const targets = statement.transactions.filter((transaction) => !decidedByPerson(transaction));
  const results = categorizeTransactions(targets, { ...(await loadCategorizerContext()), ownerName: statement.holderName || account?.name });

  let changed = 0;
  targets.forEach((transaction, i) => {
    const next = suggestion(results[i]);
    if (results[i].included === false) next.included = false;
    const differs = ['type', 'group', 'item', 'confidence'].some((key) => (transaction[key] || null) !== (next[key] || null)) || (next.included === false && transaction.included !== false);
    if (differs) changed += 1;
    Object.assign(transaction, next);
  });
  await statement.save();
  const needReview = statement.transactions.filter((transaction) => transaction.included !== false && transaction.confidence === 'needs-review').length;
  const recategorized = { checked: targets.length, changed, needReview };
  await logAudit({ actor: req.user._id, action: 'statement.recategorize', targetModel: 'Statement', targetId: statement._id, details: { fileName: statement.fileName, ...recategorized } });
  res.json({ ...(await presentPopulated(statement)), recategorized });
}));

// Discard a statement that is still in review (a wrong file, a duplicate upload). Approved statements stay:
// their rows are already income and expense records, which are corrected by voiding, never by deleting.
router.delete('/:id', requirePermission('statements.approve'), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id).populate('account', 'name');
  if (!statement) throw new AppError(404, 'Statement not found');
  if (statement.status !== 'review') {
    throw new AppError(409, 'Approved statements cannot be deleted because their transactions are already in your records. Void those records instead.');
  }
  await statement.deleteOne();
  await StatementSource.deleteOne({ statement: statement._id });
  await logAudit({
    actor: req.user._id, action: 'statement.delete', targetModel: 'Statement', targetId: statement._id,
    details: { fileName: statement.fileName, account: statement.account?.name, transactions: statement.transactions.length },
  });
  res.json({ deleted: true });
}));

router.post('/:id/approve', requirePermission('statements.approve'), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id);
  if (!statement) throw new AppError(404, 'Statement not found');
  if (statement.status === 'voided') throw new AppError(409, 'This statement was voided. Import it again if it is needed.');
  if (statement.status === 'approved') throw new AppError(409, 'This statement is already approved');

  // Excluded rows are left out entirely: they don't need review and they never become records.
  const included = statement.transactions.filter((transaction) => transaction.included !== false);
  if (included.length === 0) throw new AppError(400, 'Choose at least one transaction to import');
  const unresolved = included.filter((transaction) => transaction.confidence === 'needs-review');
  if (unresolved.length) throw new AppError(409, `${unresolved.length} transaction${unresolved.length === 1 ? '' : 's'} still need review`);

  // Check every included expense against the current category tree before posting anything,
  // so a half-imported statement can never happen.
  const [expenseTree, incomeTree] = await Promise.all([
    getTree({ kind: 'expense', includeInactive: true }),
    getTree({ kind: 'income', includeInactive: true }),
  ]);
  const blockers = [];
  for (const transaction of included) {
    // Internal transfers between Solucio's own accounts aren't income or spending, so they don't need
    // a category — they're posted with a reserved 'Internal transfer' type and left out of reports.
    if (transaction.internalTransfer) continue;
    const ledger = transaction.direction === 'income' ? 'income' : 'expense';
    const addBlocker = (action, create) => blockers.push({
      transactionId: String(transaction._id), narration: transaction.narration, kind: ledger,
      path: [transaction.type, transaction.group, transaction.item].filter(Boolean).join(' › '),
      action, ...(create && { create }),
    });
    if (!transaction.type) {
      // Income may be left uncategorized, but an expense needs at least a type (the Expense model
      // requires one), so flag it instead of crashing mid-import.
      if (ledger === 'expense') addBlocker('choose');
      continue;
    }
    const issue = classifyAgainstTree(ledger === 'income' ? incomeTree : expenseTree, transaction.type, transaction.group, transaction.item);
    if (issue) addBlocker(issue.action, issue.create);
  }
  if (blockers.length) {
    const n = blockers.length;
    throw new AppError(409, `${n} transaction${n === 1 ? '' : 's'} use a category that isn't fully set up. Create the missing categories, or choose one on each, then approve.`, undefined, { blockers });
  }

  const account = await Account.findById(statement.account);
  if (!account || !account.active) throw new AppError(400, 'The account for this statement is no longer active.');

  // Post every included row in a few batched writes rather than thousands of sequential ones. A statement
  // can carry thousands of transactions; creating each record, its receipt number and its audit entry one
  // at a time ran for over a minute and the gateway timed out (504). We reserve receipt numbers a year's
  // worth at a time, bulk-insert the income and expense records, then write their audit entries in one go.
  const incomeTx = included.filter((transaction) => transaction.direction === 'income');
  const expenseTx = included.filter((transaction) => transaction.direction !== 'income');
  // Deterministic, uniquely-indexed reference tying each posted record to its statement row. This makes
  // posting idempotent: if a previous approval posted the records but then timed out (a 504 on a large
  // statement) before the statement was marked approved, retrying must re-link to those existing records
  // instead of posting a second copy. Each posted row carries externalRef `stmt:<transactionId>`.
  const refOf = (transaction) => `stmt:${transaction._id}`;
  const [postedIncome, postedExpense] = await Promise.all([
    Income.find({ externalRef: { $in: incomeTx.map(refOf) } }).select('_id externalRef'),
    Expense.find({ externalRef: { $in: expenseTx.map(refOf) } }).select('_id externalRef'),
  ]);
  const incomeByRef = new Map(postedIncome.map((d) => [d.externalRef, d]));
  const expenseByRef = new Map(postedExpense.map((d) => [d.externalRef, d]));

  // Only post rows that aren't already in the books from an earlier (interrupted) approval.
  const incomeToPost = incomeTx.filter((transaction) => !incomeByRef.has(refOf(transaction)));
  const expenseToPost = expenseTx.filter((transaction) => !expenseByRef.has(refOf(transaction)));

  // Reserve a block of receipt numbers for each year the income rows fall in (usually just one), then
  // hand them out in order. Reserve only for rows actually being posted now, so retries don't burn numbers.
  const countByYear = new Map();
  for (const transaction of incomeToPost) {
    const year = String(lagosYear(transaction.date));
    countByYear.set(year, (countByYear.get(year) || 0) + 1);
  }
  const receiptsByYear = new Map();
  for (const [year, count] of countByYear) {
    receiptsByYear.set(year, { numbers: await reserveReceipts(year, count), next: 0 });
  }

  const incomeDocs = incomeToPost.map((transaction) => {
    const slot = receiptsByYear.get(String(lagosYear(transaction.date)));
    const receiptNumber = slot.numbers[slot.next];
    slot.next += 1;
    return {
      amount: transaction.amount, date: transaction.date, method: 'transfer', account: account._id,
      receiptNumber, recordedBy: req.user._id, externalRef: refOf(transaction),
      internalTransfer: !!transaction.internalTransfer,
      type: transaction.internalTransfer ? (transaction.type || 'Internal transfer') : (transaction.type || null),
      group: transaction.group || null, item: transaction.item || null,
    };
  });
  const expenseDocs = expenseToPost.map((transaction) => ({
    amount: transaction.amount, date: transaction.date, account: account._id,
    internalTransfer: !!transaction.internalTransfer,
    type: transaction.internalTransfer ? (transaction.type || 'Internal transfer') : transaction.type,
    group: transaction.group, item: transaction.item || null,
    note: `Imported from ${statement.fileName}`, recordedBy: req.user._id, externalRef: refOf(transaction),
  }));

  // Insert with ordered:false and tolerate duplicate-key (11000) errors, in case a concurrent approval of
  // the same statement posted a row first; those rows are then picked up by the re-query below.
  const dupTolerantInsert = async (Model, docs) => {
    if (!docs.length) return [];
    try { return await Model.insertMany(docs, { ordered: false }); }
    catch (err) {
      const errors = err.writeErrors || err.result?.result?.writeErrors || [];
      if (err.code === 11000 || (errors.length && errors.every((e) => (e.code || e.err?.code) === 11000))) {
        return err.insertedDocs || [];
      }
      throw err;
    }
  };
  const [createdIncome, createdExpense] = await Promise.all([
    dupTolerantInsert(Income, incomeDocs),
    dupTolerantInsert(Expense, expenseDocs),
  ]);
  createdIncome.forEach((d) => incomeByRef.set(d.externalRef, d));
  createdExpense.forEach((d) => expenseByRef.set(d.externalRef, d));

  // Fill any row still unmapped because a concurrent approval inserted it (dup-key above skipped it).
  const missingInc = incomeTx.map(refOf).filter((ref) => !incomeByRef.has(ref));
  if (missingInc.length) (await Income.find({ externalRef: { $in: missingInc } }).select('_id externalRef')).forEach((d) => incomeByRef.set(d.externalRef, d));
  const missingExp = expenseTx.map(refOf).filter((ref) => !expenseByRef.has(ref));
  if (missingExp.length) (await Expense.find({ externalRef: { $in: missingExp } }).select('_id externalRef')).forEach((d) => expenseByRef.set(d.externalRef, d));

  // Link every row to its record — the one just created, or the one a prior/concurrent approval posted.
  incomeTx.forEach((transaction) => { transaction.postedModel = 'Income'; transaction.postedId = incomeByRef.get(refOf(transaction))._id; });
  expenseTx.forEach((transaction) => { transaction.postedModel = 'Expense'; transaction.postedId = expenseByRef.get(refOf(transaction))._id; });

  await logAuditBatch([
    ...createdIncome.map((income) => ({
      actor: req.user._id, action: 'income.create', targetModel: 'Income', targetId: income._id,
      details: { receiptNumber: income.receiptNumber, amount: income.amount, source: 'statement', fileName: statement.fileName },
    })),
    ...createdExpense.map((expense) => ({
      actor: req.user._id, action: 'expense.create', targetModel: 'Expense', targetId: expense._id,
      details: { amount: expense.amount, type: expense.type, group: expense.group, item: expense.item || null, source: 'statement', fileName: statement.fileName },
    })),
  ]);

  statement.status = 'approved';
  statement.approvedBy = req.user._id;
  statement.approvedAt = new Date();
  await statement.save();
  await logAudit({
    actor: req.user._id, action: 'statement.approve', targetModel: 'Statement', targetId: statement._id,
    details: { fileName: statement.fileName, transactions: statement.transactions.length, posted: included.length },
  });
  res.json(await presentPopulated(statement));
}));

// Undo an approved statement: void every income and expense entry it posted. Entries are never deleted.
// Safe to run again if it is interrupted: already-void entries are skipped, and the statement is only
// marked voided once they all are.
router.post('/:id/void', requirePermission('statements.approve'), requirePermission('income.void'), requirePermission('expenses.void'), validate(voidBody), asyncHandler(async (req, res) => {
  const statement = await Statement.findById(req.params.id);
  if (!statement) throw new AppError(404, 'Statement not found');
  if (statement.status !== 'approved') throw new AppError(409, statement.status === 'voided' ? 'This statement is already void' : 'Only approved statements can be voided. Delete this one instead.');
  const { reason } = req.validated.body;
  const stamp = { voided: true, voidReason: reason, voidedBy: req.user._id, voidedAt: new Date() };

  const voidPosted = async (Model, action) => {
    const ids = statement.transactions.filter((t) => t.postedModel === Model.modelName && t.postedId).map((t) => t.postedId);
    const entries = await Model.find({ _id: { $in: ids }, voided: false }).select('amount receiptNumber type group item').lean();
    if (!entries.length) return 0;
    await Model.updateMany({ _id: { $in: entries.map((e) => e._id) }, voided: false }, { $set: stamp });
    await logAuditBatch(entries.map((e) => ({
      actor: req.user._id, action, targetModel: Model.modelName, targetId: e._id,
      details: { reason, amount: e.amount, fileName: statement.fileName, ...(e.receiptNumber ? { receiptNumber: e.receiptNumber } : { type: e.type, group: e.group, item: e.item }) },
    })));
    return entries.length;
  };
  const voided = { income: await voidPosted(Income, 'income.void'), expense: await voidPosted(Expense, 'expense.void') };

  statement.status = 'voided';
  statement.voidReason = reason;
  statement.voidedBy = req.user._id;
  statement.voidedAt = stamp.voidedAt;
  await statement.save();
  await logAudit({ actor: req.user._id, action: 'statement.void', targetModel: 'Statement', targetId: statement._id, details: { fileName: statement.fileName, reason, ...voided } });
  res.json({ ...(await presentPopulated(statement)), voided });
}));

module.exports = router;
