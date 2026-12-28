import { useState } from 'react';
import { api } from '../api';

// Voids every entry an approved statement posted. Asks for a reason and a second click.
export default function VoidStatement({ statement, onVoided }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onVoided(await api.post(`/statements/${statement._id}/void`, { reason }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  if (!open) return <button type="button" className="secondary" onClick={() => setOpen(true)}>Void statement</button>;
  return (
    <form className="statement-table-actions" onSubmit={submit}>
      <input aria-label="Reason for voiding" placeholder="Why is it being voided?" required minLength={3} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      <button type="submit" className="danger" disabled={busy}>{busy ? 'Voiding…' : `Void all ${statement.transactions.filter((t) => t.postedId).length} entries`}</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
      {error && <span className="error" role="alert">{error}</span>}
    </form>
  );
}
