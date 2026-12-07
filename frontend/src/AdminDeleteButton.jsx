// AdminDeleteButton.jsx — the one "Delete listing" control used everywhere a
// listing is shown (homepage cards, region pages, thrift directory, map
// popups, the listing detail page, and the admin dashboard table).
//
// Renders nothing unless the signed-in user is an admin, so callers can drop
// it in unconditionally. Clicking it opens a confirmation dialog; on success
// it calls onDeleted(id) so the caller can remove the listing from its own
// list. The backend enforces admin-only access regardless (requireAdmin).
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Trash2 } from 'lucide-react';
import { API_URL } from './shared.js';
import { useAuth } from './AuthContext.jsx';

// The toast lives on document.body outside React, because the card that
// triggered it unmounts as soon as onDeleted removes the listing (and the
// detail page navigates away), which would take a React-owned toast with it.
export function showAdminToast(ok, text) {
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.textContent = text;
  Object.assign(el.style, {
    position: 'fixed', bottom: '24px', left: '50%', transform: 'translateX(-50%)', zIndex: '2000',
    padding: '12px 18px', borderRadius: '10px', fontSize: '14px', fontWeight: '600',
    fontFamily: "'Nunito', system-ui, sans-serif", maxWidth: 'calc(100vw - 32px)',
    color: '#FFFCF6', background: ok ? '#5A6E50' : '#8C3A2A',
    boxShadow: '0 8px 24px rgba(44, 31, 23, 0.25)',
  });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

const VARIANT_STYLES = {
  // Matches the admin dashboard table's small tinted action buttons.
  compact: {
    padding: '4px 10px', borderRadius: '6px', border: 'none',
    background: '#B3261E22', color: '#B3261E', fontSize: '12px', fontWeight: 700,
  },
  // Matches the "Details" / "Open in Maps" buttons on public cards.
  card: {
    display: 'inline-flex', alignItems: 'center', gap: '5px',
    padding: '8px 12px', borderRadius: '10px', border: '1px solid #E5B9B3',
    background: '#FDF1EF', color: '#B3261E', fontSize: '13px', fontWeight: 700,
  },
  small: {
    display: 'inline-flex', alignItems: 'center', gap: '4px',
    padding: '6px 10px', borderRadius: '8px', border: '1px solid #E5B9B3',
    background: '#FDF1EF', color: '#B3261E', fontSize: '12px', fontWeight: 700,
  },
};

export default function AdminDeleteButton({ sale, onDeleted, variant = 'card', style }) {
  const { user } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (user?.role !== 'admin' || !sale?.id) return null;

  const close = () => { if (!deleting) setConfirming(false); };

  const doDelete = async () => {
    setDeleting(true);
    let ok = false;
    try {
      const res = await fetch(`${API_URL}/admin/listings/${sale.id}`, { method: 'DELETE', credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || `Error ${res.status}`);
      ok = true;
      showAdminToast(true, `Deleted "${sale.title}".`);
    } catch (err) {
      showAdminToast(false, `Delete failed: ${err.message}`);
    }
    setDeleting(false);
    setConfirming(false);
    if (ok) onDeleted?.(sale.id);
  };

  // Stop clicks from reaching whatever the button sits inside (a card, a
  // Leaflet popup, the admin modal's click-outside-to-close backdrop). React
  // bubbles portal events through the React tree, so the dialog needs it too.
  const stop = (e) => { e.stopPropagation(); };

  return (
    <>
      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setConfirming(true); }}
        aria-label={`Delete listing: ${sale.title}`}
        title="Admin: delete this listing"
        style={{ fontFamily: 'inherit', cursor: 'pointer', ...VARIANT_STYLES[variant], ...style }}
      >
        {variant !== 'compact' && <Trash2 size={variant === 'small' ? 12 : 14} />} Delete
      </button>

      {confirming && createPortal(
        <div onClick={(e) => { stop(e); close(); }} style={{
          position: 'fixed', inset: 0, background: 'rgba(44, 31, 23, 0.5)', zIndex: 1900,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px',
          fontFamily: "'Nunito', system-ui, sans-serif",
        }}>
          <div role="dialog" aria-modal="true" aria-labelledby="admin-delete-title" onClick={stop} style={{
            background: '#FFFCF6', borderRadius: '16px', padding: '24px', maxWidth: '420px', width: '100%',
            boxShadow: '0 20px 60px rgba(44, 31, 23, 0.3)', textAlign: 'left',
          }}>
            <p id="admin-delete-title" style={{ margin: '0 0 6px', fontSize: '16px', fontWeight: 700, color: '#2C1F17' }}>
              Delete this listing? This cannot be undone.
            </p>
            <p style={{ margin: '0 0 20px', fontSize: '13px', color: '#6B5444' }}>
              {sale.title} · {sale.city}, {sale.state}{sale.source ? ` · ${sale.source}` : ''}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button type="button" onClick={close} disabled={deleting} autoFocus style={{
                padding: '8px 16px', borderRadius: '8px', border: '1px solid #E8DCC8', background: '#FBF5EC',
                color: '#6B5444', fontWeight: 600, fontFamily: 'inherit', fontSize: '14px', cursor: 'pointer',
              }}>Cancel</button>
              <button type="button" onClick={doDelete} disabled={deleting} style={{
                padding: '8px 16px', borderRadius: '8px', border: 'none', background: '#B3261E',
                color: '#FFFCF6', fontWeight: 700, fontFamily: 'inherit', fontSize: '14px',
                cursor: deleting ? 'wait' : 'pointer',
              }}>{deleting ? 'Deleting…' : 'Confirm'}</button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
