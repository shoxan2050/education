'use client';

import { formatCardNumber } from '@/lib/card';

// Markaz to'lov kartasi maydonlari: direktor (Moliya) va superadmin (markazni tahrirlash) oynalarida bir xil
export default function PaymentCardFields({
  number,
  holder,
  onNumberChange,
  onHolderChange,
}: {
  number: string;
  holder: string;
  onNumberChange: (value: string) => void;
  onHolderChange: (value: string) => void;
}) {
  const inputClass = 'w-full h-11 px-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900';
  return (
    <div className="space-y-3">
      <label className="block">
        <span className="block text-xs font-medium text-slate-500 mb-1">To‘lov kartasi raqami</span>
        <input
          value={number}
          onChange={(e) => onNumberChange(formatCardNumber(e.target.value))}
          inputMode="numeric"
          autoComplete="off"
          placeholder="16 ta raqam"
          className={`${inputClass} font-mono tracking-wider`}
        />
      </label>
      <label className="block">
        <span className="block text-xs font-medium text-slate-500 mb-1">Karta egasi (ixtiyoriy)</span>
        <input
          value={holder}
          onChange={(e) => onHolderChange(e.target.value)}
          maxLength={100}
          autoComplete="off"
          className={inputClass}
        />
      </label>
      <p className="text-[11px] text-slate-500">
        Ota-onalar portalda shu kartani ko‘radi va unga pul o‘tkazadi. Bo‘sh qoldirilsa, karta ko‘rsatilmaydi.
      </p>
    </div>
  );
}
