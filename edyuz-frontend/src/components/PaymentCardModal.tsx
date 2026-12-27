'use client';

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { formatCardNumber, isCardNumberValid } from '@/lib/card';
import PaymentCardFields from '@/components/PaymentCardFields';

// Direktor o'z markazining to'lov kartasini kiritadi (ota-onalar portalida ko'rinadi)
export default function PaymentCardModal({ centerId, onClose }: { centerId: string; onClose: () => void }) {
  const [number, setNumber] = useState('');
  const [holder, setHolder] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    apiFetch(`/centers/${centerId}`)
      .then((center) => {
        if (cancelled) return;
        setNumber(formatCardNumber(center?.paymentCardNumber || ''));
        setHolder(center?.paymentCardHolder || '');
        setLoaded(true);
      })
      .catch((err: any) => !cancelled && setError(err?.message || 'Karta ma’lumotini yuklab bo‘lmadi'));
    return () => {
      cancelled = true;
    };
  }, [centerId]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!isCardNumberValid(number)) return setError('Karta raqami 16 ta raqamdan iborat bo‘lsin');
    setBusy(true);
    setError('');
    try {
      await apiFetch(`/centers/${centerId}`, {
        method: 'PATCH',
        body: JSON.stringify({ paymentCardNumber: number || null, paymentCardHolder: holder.trim() || null }),
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Saqlab bo‘lmadi');
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        onSubmit={save}
        role="dialog"
        aria-modal="true"
        aria-label="Markazning to‘lov kartasi"
        className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-xl p-6 space-y-5"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-bold text-slate-900">Markazning to‘lov kartasi</h2>
          <button type="button" onClick={onClose} aria-label="Yopish" className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100">
            <X size={18} />
          </button>
        </div>

        {loaded ? (
          <PaymentCardFields number={number} holder={holder} onNumberChange={setNumber} onHolderChange={setHolder} />
        ) : (
          !error && <p className="text-sm text-slate-500">Yuklanmoqda…</p>
        )}

        {error && <p className="text-sm text-rose-600">{error}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-10 px-4 rounded-xl border border-slate-200 text-sm font-semibold text-slate-700 hover:bg-slate-50">
            Bekor qilish
          </button>
          <button type="submit" disabled={busy || !loaded} className="h-10 px-5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold disabled:opacity-60">
            {busy ? 'Saqlanmoqda…' : 'Saqlash'}
          </button>
        </div>
      </form>
    </div>
  );
}
