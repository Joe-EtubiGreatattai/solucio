const mongoose = require('mongoose');
const { Schema } = mongoose;

const transactionSchema = new Schema(
  {
    date: { type: Date, required: true },
    narration: { type: String, required: true, trim: true },
    reference: { type: String, trim: true },
    amount: { type: Number, required: true, min: 1 },
    direction: { type: String, enum: ['income', 'expense'], required: true },
    type: { type: String, trim: true },
    group: { type: String, trim: true },
    item: { type: String, trim: true, default: null },
    confidence: { type: String, enum: ['high', 'medium', 'needs-review'], default: 'needs-review' },
    // Why the category was suggested, in plain words, and where the suggestion came from. A reviewer's
    // own choice ('reviewer') is never overwritten by re-running categorization.
    reason: { type: String, trim: true },
    categorySource: { type: String, enum: ['rule', 'memory', 'learned', 'reviewer', 'similar'] },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    // Whether this row is brought into the books when the statement is approved. Lets someone
    // import only the income rows from a statement, or only the expenses, and leave the rest out.
    included: { type: Boolean, default: true },
    // A transfer between two Solucio-owned accounts (e.g. moving money to fund salaries). It is still
    // posted so each account's balance is right, but it is flagged so reports don't count it as
    // income or spending, and it doesn't need a category.
    internalTransfer: { type: Boolean, default: false },
    // Which real record this row became once the statement was approved (for traceability only).
    postedModel: { type: String, enum: ['Income', 'Expense'] },
    postedId: { type: Schema.Types.ObjectId },
  },
  { timestamps: false }
);

const statementSchema = new Schema(
  {
    account: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    fileName: { type: String, required: true, trim: true },
    // The account holder's name as printed on the statement, used to spot transfers between their own accounts.
    holderName: { type: String, trim: true },
    // The raw uploaded PDF is kept in the StatementSource collection, not here, so this document stays
    // small and cheap to read and re-save on every review action.
    // 'voided': an approved statement whose entries have all been voided. It stays on file as a record.
    status: { type: String, enum: ['review', 'approved', 'voided'], default: 'review' },
    voidReason: String,
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    voidedAt: Date,
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    // The period the statement covers, derived from the earliest and latest transaction dates. Lets the
    // library sort and group statements by the months they cover (not the date they were imported).
    periodStart: { type: Date },
    periodEnd: { type: Date },
    transactions: { type: [transactionSchema], default: [] },
  },
  { timestamps: true }
);

statementSchema.index({ account: 1, createdAt: -1 });
statementSchema.index({ periodStart: -1 });

// Earliest and latest transaction dates — the period the statement covers.
function periodFromTransactions(transactions = []) {
  let periodStart = null;
  let periodEnd = null;
  for (const t of transactions) {
    const d = t && t.date ? new Date(t.date) : null;
    if (!d || Number.isNaN(d.getTime())) continue;
    if (!periodStart || d < periodStart) periodStart = d;
    if (!periodEnd || d > periodEnd) periodEnd = d;
  }
  return { periodStart, periodEnd };
}

const Statement = mongoose.model('Statement', statementSchema);
Statement.periodFromTransactions = periodFromTransactions;
module.exports = Statement;
